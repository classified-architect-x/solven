import { z } from 'zod';
import { AppError } from '../../errors.js';
import { type App, clearSessionCookie, metaOf, type Services, sessionOf, setSessionCookie } from '../context.js';
import { Email, Empty, errors, iso, Password, Timestamp } from '../schemas.js';

const Me = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  mfaPending: z.boolean(),
  mfaEnabled: z.boolean(),
  sessionExpiresAt: Timestamp,
});

const SessionView = z.object({
  id: z.uuid(),
  createdAt: Timestamp,
  lastSeenAt: Timestamp,
  expiresAt: Timestamp,
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  current: z.boolean(),
});

const NewAccount = z.strictObject({ email: Email, password: Password, displayName: z.string().trim().min(1).max(100) });
const Code = z.strictObject({ code: z.string().trim().min(6).max(24) });

export async function accountRoutes(app: App, { config, auth, signInRateLimit }: Services): Promise<void> {
  const tags = ['Account'];
  const rateLimit = { max: signInRateLimit, timeWindow: '1 minute' };
  const guarded = { access: 'session', rateLimit } as const;

  app.post(
    '/auth/register',
    {
      config: { access: 'public', rateLimit },
      schema: { tags, summary: 'Create an account', body: NewAccount, response: { 201: z.object({ id: z.uuid(), email: z.string() }), ...errors } },
    },
    async (req, reply) => {
      if (!config.allowRegistration) {
        throw new AppError(403, 'REGISTRATION_CLOSED', 'New accounts are created by the operator of this installation.');
      }
      return reply.status(201).send(await auth.register(req.body));
    },
  );

  app.post(
    '/auth/sign-in',
    {
      config: { access: 'public', rateLimit, allowInReadOnly: true },
      schema: {
        tags,
        summary: 'Sign in with email and password',
        body: z.strictObject({ email: Email, password: Password }),
        response: { 200: z.object({ mfaRequired: z.boolean() }), ...errors },
      },
    },
    async (req, reply) => {
      const issued = await auth.signIn(req.body.email, req.body.password, metaOf(req));
      setSessionCookie(reply, config, issued);
      return { mfaRequired: issued.mfaRequired };
    },
  );

  app.post(
    '/auth/sign-out',
    { config: { access: 'pending', allowInReadOnly: true }, schema: { tags, summary: 'End this session', response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await auth.signOut(sessionOf(req));
      clearSessionCookie(reply, config);
      return reply.status(204).send(null);
    },
  );

  app.get('/auth/me', { config: { access: 'pending' }, schema: { tags, summary: 'Who is signed in', response: { 200: Me, ...errors } } }, async (req) => {
    const s = sessionOf(req);
    return {
      id: s.userId,
      email: s.email,
      displayName: s.displayName,
      mfaPending: s.mfaPending,
      mfaEnabled: s.mfaEnabled,
      sessionExpiresAt: iso(s.expiresAt),
    };
  });

  app.post(
    '/auth/password',
    {
      config: guarded,
      schema: {
        tags,
        summary: 'Change password and sign out other devices',
        body: z.strictObject({ currentPassword: Password, newPassword: Password }),
        response: { 204: Empty, ...errors },
      },
    },
    async (req, reply) => {
      const session = sessionOf(req);
      if (session.mfaEnabled) auth.requireRecentMfa(session);
      setSessionCookie(reply, config, await auth.changePassword(session, req.body.currentPassword, req.body.newPassword, metaOf(req)));
      return reply.status(204).send(null);
    },
  );

  app.get(
    '/auth/sessions',
    { config: { access: 'session' }, schema: { tags, summary: 'List active sessions', response: { 200: z.object({ sessions: z.array(SessionView) }), ...errors } } },
    async (req) => {
      const sessions = await auth.listSessions(sessionOf(req));
      return { sessions: sessions.map((s) => ({ ...s, createdAt: iso(s.createdAt), lastSeenAt: iso(s.lastSeenAt), expiresAt: iso(s.expiresAt) })) };
    },
  );

  app.delete(
    '/auth/sessions/:sessionId',
    {
      config: { access: 'session', allowInReadOnly: true },
      schema: { tags, summary: 'End another session', params: z.object({ sessionId: z.uuid() }), response: { 204: Empty, ...errors } },
    },
    async (req, reply) => {
      await auth.revokeSession(sessionOf(req), req.params.sessionId);
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/auth/mfa/totp',
    {
      config: guarded,
      schema: {
        tags,
        summary: 'Start setting up two-step verification',
        body: z.strictObject({ password: Password }),
        response: { 200: z.object({ secret: z.string(), uri: z.string() }), ...errors },
      },
    },
    async (req) => auth.beginTotp(sessionOf(req), req.body.password, metaOf(req)),
  );

  app.post(
    '/auth/mfa/totp/confirm',
    {
      config: guarded,
      schema: { tags, summary: 'Turn on two-step verification', body: Code, response: { 200: z.object({ recoveryCodes: z.array(z.string()) }), ...errors } },
    },
    async (req, reply) => {
      const result = await auth.confirmTotp(sessionOf(req), req.body.code, metaOf(req));
      setSessionCookie(reply, config, result);
      return { recoveryCodes: result.recoveryCodes };
    },
  );

  app.delete(
    '/auth/mfa/totp',
    {
      config: guarded,
      schema: { tags, summary: 'Turn off two-step verification', body: z.strictObject({ password: Password }), response: { 204: Empty, ...errors } },
    },
    async (req, reply) => {
      const session = sessionOf(req);
      auth.requireRecentMfa(session);
      await auth.disableTotp(session, req.body.password, metaOf(req));
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/auth/mfa/verify',
    {
      config: { access: 'pending', rateLimit, allowInReadOnly: true },
      schema: {
        tags,
        summary: 'Enter a code to finish signing in or confirm a sensitive action',
        body: Code,
        response: { 200: z.object({ recoveryCodeUsed: z.boolean() }), ...errors },
      },
    },
    async (req, reply) => {
      const result = await auth.verifyMfa(sessionOf(req), req.body.code, metaOf(req));
      setSessionCookie(reply, config, result);
      return { recoveryCodeUsed: result.recoveryCodeUsed };
    },
  );
}
