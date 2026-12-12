import { z } from 'zod';
import { readAuditTrail, verifyAuditTrail } from '../../audit-trail.js';
import { type App, metaOf, type Services, sessionOf } from '../context.js';
import { Email, Empty, errors, iso, isoOrNull, OrgParams, Reason, RoleName, Timestamp } from '../schemas.js';

const access = { access: 'session' } as const;
const base = '/organisations/:orgId';

export async function organisationRoutes(app: App, services: Services): Promise<void> {
  memberRoutes(app, services);
  controlRoutes(app, services);
  credentialRoutes(app, services);
  auditRoutes(app, services);
}

function memberRoutes(app: App, { organisations, signInRateLimit }: Services): void {
  const tags = ['Organisations'];
  const Organisation = z.object({ id: z.uuid(), name: z.string(), role: RoleName });
  const OrganisationListed = Organisation.extend({ status: z.enum(['active', 'suspended']) });
  const Member = z.object({ userId: z.uuid(), email: z.string(), displayName: z.string(), role: RoleName, joinedAt: Timestamp });
  const Invitation = z.object({ id: z.uuid(), email: z.string(), role: RoleName, token: z.string(), expiresAt: Timestamp });
  const MemberParams = OrgParams.extend({ userId: z.uuid() });

  app.post(
    '/organisations',
    {
      config: access,
      schema: { tags, summary: 'Create an organisation', body: z.strictObject({ name: z.string().trim().min(1).max(120) }), response: { 201: Organisation, ...errors } },
    },
    async (req, reply) => reply.status(201).send(await organisations.create(sessionOf(req), req.body.name, metaOf(req))),
  );

  app.get(
    '/organisations',
    { config: access, schema: { tags, summary: 'List your organisations', response: { 200: z.object({ organisations: z.array(OrganisationListed) }), ...errors } } },
    async (req) => ({ organisations: await organisations.list(sessionOf(req)) }),
  );

  app.get(
    `${base}/members`,
    { config: access, schema: { tags, summary: 'List members', params: OrgParams, response: { 200: z.object({ members: z.array(Member) }), ...errors } } },
    async (req) => {
      const members = await organisations.members(sessionOf(req), req.params.orgId);
      return { members: members.map((m) => ({ ...m, joinedAt: iso(m.joinedAt) })) };
    },
  );

  app.patch(
    `${base}/members/:userId`,
    { config: access, schema: { tags, summary: "Change a member's role", params: MemberParams, body: z.strictObject({ role: RoleName }), response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await organisations.changeRole(sessionOf(req), req.params.orgId, req.params.userId, req.body.role, metaOf(req));
      return reply.status(204).send(null);
    },
  );

  app.delete(
    `${base}/members/:userId`,
    { config: access, schema: { tags, summary: 'Remove a member', params: MemberParams, response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await organisations.removeMember(sessionOf(req), req.params.orgId, req.params.userId, metaOf(req));
      return reply.status(204).send(null);
    },
  );

  app.post(
    `${base}/invitations`,
    {
      config: access,
      schema: {
        tags,
        summary: 'Invite someone; the token is shown once',
        params: OrgParams,
        body: z.strictObject({ email: Email, role: RoleName }),
        response: { 201: Invitation, ...errors },
      },
    },
    async (req, reply) => {
      const invitation = await organisations.invite(sessionOf(req), req.params.orgId, req.body.email, req.body.role, metaOf(req));
      return reply.status(201).send({ ...invitation, expiresAt: iso(invitation.expiresAt) });
    },
  );

  app.delete(
    `${base}/invitations/:invitationId`,
    { config: access, schema: { tags, summary: 'Revoke an invitation', params: OrgParams.extend({ invitationId: z.uuid() }), response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await organisations.revokeInvitation(sessionOf(req), req.params.orgId, req.params.invitationId, metaOf(req));
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/invitations/accept',
    {
      config: { ...access, rateLimit: { max: signInRateLimit, timeWindow: '1 minute' } },
      schema: {
        tags,
        summary: 'Accept an invitation',
        body: z.strictObject({ token: z.string().min(20).max(100) }),
        response: { 200: z.object({ organisationId: z.uuid(), role: RoleName }), ...errors },
      },
    },
    async (req) => organisations.acceptInvitation(sessionOf(req), req.body.token, metaOf(req)),
  );
}

function controlRoutes(app: App, { controls }: Services): void {
  const tags = ['Emergency controls'];
  const Scope = z.enum(['organisation', 'provider', 'account', 'agent']);
  const Freeze = z.object({ id: z.uuid(), scope: Scope, targetId: z.string().nullable(), reason: z.string(), activatedBy: z.uuid(), activatedAt: Timestamp });
  const Status = z.object({
    platform: z.object({ globalFreeze: z.boolean(), readOnly: z.boolean() }),
    organisationFrozen: z.boolean(),
    executionBlocked: z.boolean(),
    freezes: z.array(Freeze),
  });
  const NewFreeze = z
    .strictObject({ scope: Scope, targetId: z.string().trim().min(1).max(200).optional(), reason: Reason })
    .refine((b) => (b.scope === 'organisation') === (b.targetId === undefined), {
      path: ['targetId'],
      message: 'Give targetId for every scope except organisation',
    });

  app.get(`${base}/controls`, { config: access, schema: { tags, summary: 'Show what is frozen', params: OrgParams, response: { 200: Status, ...errors } } }, async (req) => {
    const status = await controls.status(sessionOf(req), req.params.orgId);
    return { ...status, freezes: status.freezes.map((f) => ({ ...f, activatedAt: iso(f.activatedAt) })) };
  });

  app.post(
    `${base}/freezes`,
    {
      config: { ...access, allowInReadOnly: true },
      schema: { tags, summary: 'Freeze an organisation, provider, account or agent', params: OrgParams, body: NewFreeze, response: { 201: z.object({ id: z.uuid() }), ...errors } },
    },
    async (req, reply) => reply.status(201).send(await controls.freeze(sessionOf(req), req.params.orgId, req.body, metaOf(req))),
  );

  app.post(
    `${base}/freezes/:freezeId/lift`,
    {
      config: access,
      schema: { tags, summary: 'Lift a freeze', params: OrgParams.extend({ freezeId: z.uuid() }), body: z.strictObject({ reason: Reason }), response: { 204: Empty, ...errors } },
    },
    async (req, reply) => {
      await controls.lift(sessionOf(req), req.params.orgId, req.params.freezeId, req.body.reason, metaOf(req));
      return reply.status(204).send(null);
    },
  );
}

function credentialRoutes(app: App, { credentials }: Services): void {
  const tags = ['Credentials'];
  const Kind = z.enum(['ai_provider', 'financial_provider']);
  const Secret = z.string().min(8).max(8192).describe('Encrypted on arrival and never returned');
  const Credential = z.object({
    id: z.uuid(),
    kind: Kind,
    provider: z.string(),
    label: z.string(),
    hint: z.string().describe('Last characters only'),
    createdAt: Timestamp,
    rotatedAt: Timestamp.nullable(),
  });
  const NewCredential = z.strictObject({ kind: Kind, provider: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), label: z.string().trim().min(1).max(100), secret: Secret });
  const CredentialParams = OrgParams.extend({ credentialId: z.uuid() });

  app.get(
    `${base}/credentials`,
    {
      config: access,
      schema: { tags, summary: 'List stored credentials, without their values', params: OrgParams, response: { 200: z.object({ credentials: z.array(Credential) }), ...errors } },
    },
    async (req) => {
      const list = await credentials.list(sessionOf(req), req.params.orgId);
      return { credentials: list.map((c) => ({ ...c, createdAt: iso(c.createdAt), rotatedAt: isoOrNull(c.rotatedAt) })) };
    },
  );

  app.post(
    `${base}/credentials`,
    { config: access, schema: { tags, summary: 'Store a credential', params: OrgParams, body: NewCredential, response: { 201: Credential, ...errors } } },
    async (req, reply) => {
      const c = await credentials.create(sessionOf(req), req.params.orgId, req.body, metaOf(req));
      return reply.status(201).send({ ...c, createdAt: iso(c.createdAt), rotatedAt: isoOrNull(c.rotatedAt) });
    },
  );

  app.put(
    `${base}/credentials/:credentialId/secret`,
    {
      config: access,
      schema: { tags, summary: "Replace a credential's value", params: CredentialParams, body: z.strictObject({ secret: Secret }), response: { 204: Empty, ...errors } },
    },
    async (req, reply) => {
      await credentials.rotate(sessionOf(req), req.params.orgId, req.params.credentialId, req.body.secret, metaOf(req));
      return reply.status(204).send(null);
    },
  );

  app.delete(
    `${base}/credentials/:credentialId`,
    { config: access, schema: { tags, summary: 'Revoke a credential and erase its value', params: CredentialParams, response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await credentials.revoke(sessionOf(req), req.params.orgId, req.params.credentialId, metaOf(req));
      return reply.status(204).send(null);
    },
  );
}

function auditRoutes(app: App, services: Services): void {
  const tags = ['Audit'];
  const Event = z.object({
    seq: z.number().int(),
    occurredAt: Timestamp,
    actorType: z.string(),
    actorId: z.string(),
    action: z.string(),
    targetType: z.string().nullable(),
    targetId: z.string().nullable(),
    detail: z.record(z.string(), z.unknown()),
    requestId: z.string().nullable(),
    hash: z.string(),
  });
  const Page = z.object({ events: z.array(Event), nextBefore: z.number().int().nullable() });
  const Verification = z.object({ intact: z.boolean(), events: z.number().int(), firstProblem: z.object({ seq: z.number().int(), problem: z.string() }).nullable() });
  const Query = z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });

  app.get(
    `${base}/audit`,
    { config: access, schema: { tags, summary: 'Read the audit trail, newest first', params: OrgParams, querystring: Query, response: { 200: Page, ...errors } } },
    async (req) => {
      const page = await readAuditTrail(services, sessionOf(req), req.params.orgId, req.query);
      return { ...page, events: page.events.map((e) => ({ ...e, occurredAt: iso(e.occurredAt) })) };
    },
  );

  app.get(
    `${base}/audit/verification`,
    { config: access, schema: { tags, summary: 'Check that the audit trail has not been altered', params: OrgParams, response: { 200: Verification, ...errors } } },
    async (req) => verifyAuditTrail(services, sessionOf(req), req.params.orgId),
  );
}
