import { randomUUID } from 'node:crypto';
import { getCurrency, money, parseMoney, toDTO } from '@solven/core';
import { audit, type RequestMeta } from '../audit.js';
import type { Session } from '../auth/service.js';
import { networkForCurrency, parseAddress } from '../bitcoin/network.js';
import { violatedConstraint } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { type AccessDeps, inOrganisation } from '../organisations/access.js';
import { envelopeKeyId, type Keyring, seal, secretContext } from '../security/envelope.js';

export interface LimitInput {
  readonly currency: string;
  readonly perTransactionMax: string;
  readonly dailyMax: string;
  readonly autoApproveMax: string;
  readonly dualApprovalMin: string;
}

/** Who may be paid, and how much may move. Both need a recent second factor to change. */
export class PaymentSettings {
  readonly #deps: AccessDeps;
  readonly #keyring: Keyring;

  constructor(deps: AccessDeps, keyring: Keyring) {
    this.#deps = deps;
    this.#keyring = keyring;
  }

  async limits(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'transactions:read', async (tx) => {
      const { rows } = await tx.query<{
        currency: string;
        version: number;
        per_transaction_max: string;
        daily_max: string;
        auto_approve_max: string;
        dual_approval_min: string;
        set_by: string;
        set_at: Date;
      }>(
        `select distinct on (l.currency) l.currency, l.version, l.per_transaction_max::text, l.daily_max::text, l.auto_approve_max::text, l.dual_approval_min::text, u.display_name as set_by, l.set_at
         from transfer_limits l join users u on u.id = l.set_by where l.org_id = $1 order by l.currency, l.version desc`,
        [orgId],
      );
      return rows.map((r) => {
        const view = (v: string) => toDTO(money(BigInt(v), r.currency));
        return {
          currency: r.currency,
          version: r.version,
          perTransactionMax: view(r.per_transaction_max),
          dailyMax: view(r.daily_max),
          autoApproveMax: view(r.auto_approve_max),
          dualApprovalMin: view(r.dual_approval_min),
          setBy: r.set_by,
          setAt: r.set_at.toISOString(),
        };
      });
    });
  }

  async setLimits(session: Session, orgId: string, input: LimitInput, meta: RequestMeta): Promise<{ version: number }> {
    const amount = (v: string) => parseMoney(v, input.currency).amount;
    const l = { one: amount(input.perTransactionMax), day: amount(input.dailyMax), auto: amount(input.autoApproveMax), dual: amount(input.dualApprovalMin) };
    if (l.one < 0n || l.auto < 0n || l.dual <= 0n || l.day < l.one || l.auto >= l.dual) {
      throw new AppError(422, 'LIMITS_INCONSISTENT', 'The daily limit must be at least the single limit, and automatic approval must stay below the two-person amount.');
    }
    return inOrganisation(this.#deps, session, orgId, 'policies:manage', async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('limits:' || $1, 0))`, [orgId]);
      const { rows } = await tx.query<{ version: number }>(
        `insert into transfer_limits (org_id, currency, version, per_transaction_max, daily_max, auto_approve_max, dual_approval_min, set_by)
         select $1, $2, coalesce(max(version), 0) + 1, $3, $4, $5, $6, $7 from transfer_limits where org_id = $1 and currency = $2 returning version`,
        [orgId, input.currency, l.one.toString(), l.day.toString(), l.auto.toString(), l.dual.toString(), session.userId],
      );
      const { version } = rows[0] as { version: number };
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'policy.limits_set',
        targetType: 'transfer_limits',
        targetId: `${input.currency}/${version}`,
        detail: { ...input },
      });
      return { version };
    });
  }

  async beneficiaries(session: Session, orgId: string) {
    return inOrganisation(this.#deps, session, orgId, 'transactions:read', async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        name: string;
        country: string;
        currency: string;
        account_hint: string;
        status: 'active' | 'disabled';
        created_at: Date;
        details_changed_at: Date | null;
      }>('select id, name, country, currency, account_hint, status, created_at, details_changed_at from beneficiaries where org_id = $1 order by name limit 1000', [orgId]);
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        country: r.country,
        currency: r.currency,
        accountHint: r.account_hint,
        status: r.status,
        createdAt: r.created_at.toISOString(),
        detailsChangedAt: r.details_changed_at?.toISOString() ?? null,
      }));
    });
  }

  async addBeneficiary(session: Session, orgId: string, b: { name: string; country: string; currency: string; accountNumber: string }, meta: RequestMeta): Promise<{ id: string }> {
    const accountNumber = checkedAccount(b.currency, b.accountNumber);
    const id = randomUUID();
    const envelope = seal(this.#keyring, accountNumber, secretContext.beneficiary(orgId, id));
    try {
      return await inOrganisation(this.#deps, session, orgId, 'beneficiaries:manage', async (tx) => {
        await tx.query(
          'insert into beneficiaries (id, org_id, name, country, currency, details_envelope, key_id, account_hint, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [id, orgId, b.name.trim(), b.country, b.currency, envelope, envelopeKeyId(envelope), hint(accountNumber), session.userId],
        );
        await audit(tx, meta, {
          orgId,
          userId: session.userId,
          action: 'beneficiary.added',
          targetType: 'beneficiary',
          targetId: id,
          detail: { name: b.name.trim(), country: b.country, currency: b.currency, account: hint(accountNumber) },
        });
        return { id };
      });
    } catch (err) {
      if (violatedConstraint(err) === 'beneficiaries_org_id_name_key') throw new AppError(409, 'NAME_IN_USE', 'You already have a recipient with this name.');
      throw err;
    }
  }

  /** Changed bank details are a classic sign of invoice fraud, so this raises the risk score for 72 hours. */
  async changeAccount(session: Session, orgId: string, id: string, newAccount: string, meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'beneficiaries:manage', async (tx) => {
      const found = await tx.query<{ currency: string }>('select currency from beneficiaries where org_id = $1 and id = $2', [orgId, id]);
      if (!found.rows[0]) throw notFound('Recipient');
      const accountNumber = checkedAccount(found.rows[0].currency, newAccount);
      const envelope = seal(this.#keyring, accountNumber, secretContext.beneficiary(orgId, id));
      const { rowCount } = await tx.query(
        'update beneficiaries set details_envelope = $3, key_id = $4, account_hint = $5, details_changed_at = now() where org_id = $1 and id = $2',
        [orgId, id, envelope, envelopeKeyId(envelope), hint(accountNumber)],
      );
      if (!rowCount) throw notFound('Recipient');
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: 'beneficiary.account_changed',
        targetType: 'beneficiary',
        targetId: id,
        detail: { account: hint(accountNumber) },
      });
    });
  }

  async setStatus(session: Session, orgId: string, id: string, status: 'active' | 'disabled', meta: RequestMeta): Promise<void> {
    await inOrganisation(this.#deps, session, orgId, 'beneficiaries:manage', async (tx) => {
      const { rowCount } = await tx.query('update beneficiaries set status = $3 where org_id = $1 and id = $2', [orgId, id, status]);
      if (!rowCount) throw notFound('Recipient');
      await audit(tx, meta, {
        orgId,
        userId: session.userId,
        action: status === 'active' ? 'beneficiary.enabled' : 'beneficiary.disabled',
        targetType: 'beneficiary',
        targetId: id,
      });
    });
  }
}

const hint = (accountNumber: string) => `…${accountNumber.slice(-4)}`;

/** Bitcoin recipients need a real address on the right network; others a plain account number. */
function checkedAccount(currency: string, text: string): string {
  getCurrency(currency);
  const network = networkForCurrency(currency);
  if (network) return parseAddress(network, text).address;
  if (!/^[A-Z0-9]{6,34}$/.test(text)) throw new AppError(422, 'INVALID_ACCOUNT_NUMBER', 'Use 6 to 34 capital letters and digits, with no spaces.');
  return text;
}
