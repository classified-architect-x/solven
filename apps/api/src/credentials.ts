import { randomUUID } from 'node:crypto';
import { audit, type RequestMeta } from './audit.js';
import type { Session } from './auth/service.js';
import { violatedConstraint } from './db.js';
import { AppError, notFound } from './errors.js';
import { type AccessDeps, inOrganisation } from './organisations/access.js';
import { envelopeKeyId, type Keyring, seal, secretContext } from './security/envelope.js';

export type CredentialKind = 'ai_provider' | 'financial_provider';

export interface CredentialView {
  readonly id: string;
  readonly kind: CredentialKind;
  readonly provider: string;
  readonly label: string;
  /** Last characters only, so people can tell keys apart. */
  readonly hint: string;
  readonly createdAt: Date;
  readonly rotatedAt: Date | null;
}

const hintFor = (secret: string) => (secret.length >= 16 ? `…${secret.slice(-4)}` : '…');

/**
 * Stores provider credentials for an organisation. There is intentionally no
 * method here that returns a stored secret.
 */
export class CredentialService {
  readonly #deps: AccessDeps;
  readonly #keyring: Keyring;

  constructor(deps: AccessDeps, keyring: Keyring) {
    this.#deps = deps;
    this.#keyring = keyring;
  }

  async list(session: Session, orgId: string): Promise<CredentialView[]> {
    return inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const { rows } = await tx.query<{ id: string; kind: CredentialKind; provider: string; label: string; hint: string; created_at: Date; rotated_at: Date | null }>(
        'select id, kind, provider, label, hint, created_at, rotated_at from encrypted_credentials where org_id = $1 and revoked_at is null order by created_at desc limit 500',
        [orgId],
      );
      return rows.map((r) => ({ id: r.id, kind: r.kind, provider: r.provider, label: r.label, hint: r.hint, createdAt: r.created_at, rotatedAt: r.rotated_at }));
    });
  }

  async create(session: Session, orgId: string, input: { kind: CredentialKind; provider: string; label: string; secret: string }, meta: RequestMeta): Promise<CredentialView> {
    const id = randomUUID();
    try {
      return await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
        const envelope = seal(this.#keyring, input.secret, secretContext.credential(orgId, id));
        const hint = hintFor(input.secret);
        const label = input.label.trim();
        const { rows } = await tx.query<{ created_at: Date }>(
          `insert into encrypted_credentials (id, org_id, kind, provider, label, envelope, key_id, hint, created_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning created_at`,
          [id, orgId, input.kind, input.provider, label, envelope, envelopeKeyId(envelope), hint, session.userId],
        );
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'credential.created',
          targetType: 'credential',
          targetId: id,
          detail: { kind: input.kind, provider: input.provider, label },
        });
        return { id, kind: input.kind, provider: input.provider, label, hint, createdAt: (rows[0] as { created_at: Date }).created_at, rotatedAt: null };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'encrypted_credentials_active_label') throw new AppError(409, 'LABEL_IN_USE', 'This provider already has a credential with that label.');
      throw err;
    }
  }

  async rotate(session: Session, orgId: string, id: string, secret: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const envelope = seal(this.#keyring, secret, secretContext.credential(orgId, id));
      const { rowCount } = await tx.query(
        'update encrypted_credentials set envelope = $3, key_id = $4, hint = $5, rotated_at = now() where org_id = $1 and id = $2 and revoked_at is null',
        [orgId, id, envelope, envelopeKeyId(envelope), hintFor(secret)],
      );
      if (!rowCount) throw notFound('Credential');
      await audit(tx, meta, { orgId, userId: session.userId, action: 'credential.rotated', targetType: 'credential', targetId: id });
    });
  }

  async revoke(session: Session, orgId: string, id: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'credentials:manage', async (tx) => {
      const { rowCount } = await tx.query(
        'update encrypted_credentials set envelope = null, key_id = null, revoked_at = now() where org_id = $1 and id = $2 and revoked_at is null',
        [orgId, id],
      );
      if (!rowCount) throw notFound('Credential');
      await audit(tx, meta, { orgId, userId: session.userId, action: 'credential.revoked', targetType: 'credential', targetId: id });
    });
  }
}
