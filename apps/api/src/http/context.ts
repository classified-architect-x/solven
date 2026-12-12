import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest, RawServerDefault } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { AlertService } from '../alerts.js';
import type { RequestMeta } from '../audit.js';
import type { AuthService, IssuedSession, Session } from '../auth/service.js';
import type { BankService } from '../banks/service.js';
import type { BitcoinService } from '../bitcoin/service.js';
import type { Config } from '../config.js';
import type { ControlService } from '../controls.js';
import type { CredentialService } from '../credentials.js';
import type { Database } from '../db.js';
import { unauthenticated } from '../errors.js';
import type { LedgerService } from '../ledger.js';
import type { OrganisationService } from '../organisations/service.js';
import type { PaymentService } from '../payments/service.js';
import type { PaymentSettings } from '../payments/settings.js';
import type { StatementService } from '../statements/service.js';
import type { SupplyService } from '../supply.js';
import type { Tracker } from '../tracker.js';

/**
 * Who may call a route:
 *   public   anyone
 *   pending  signed in, even if the second factor is still outstanding
 *   session  fully signed in
 * Every route must declare one; start-up fails if any does not.
 */
export type RouteAccess = 'public' | 'pending' | 'session';

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: RouteAccess;
    /** Keeps working in read-only emergency mode. */
    allowInReadOnly?: boolean;
  }
  interface FastifyInstance {
    tracker: Tracker;
  }
  interface FastifyRequest {
    session: Session | null;
  }
}

export type App = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, FastifyBaseLogger, ZodTypeProvider>;

export interface Services {
  readonly config: Config;
  readonly db: Database;
  readonly auth: AuthService;
  readonly organisations: OrganisationService;
  readonly controls: ControlService;
  readonly credentials: CredentialService;
  readonly ledger: LedgerService;
  readonly paymentSettings: PaymentSettings;
  readonly payments: PaymentService;
  readonly supply: SupplyService;
  readonly bitcoin: BitcoinService;
  readonly alerts: AlertService;
  readonly statements: StatementService;
  readonly banks: BankService;
  /** Sign-in style routes: requests per minute from one address. */
  readonly signInRateLimit: number;
  /** Routes that ask services outside SOLVEN or read whole files: requests per minute from one address. */
  readonly outsideRateLimit: number;
}

/** The session of a route declared `pending` or `session`. */
export function sessionOf(req: FastifyRequest): Session {
  if (!req.session) throw unauthenticated();
  return req.session;
}

export function metaOf(req: FastifyRequest): RequestMeta {
  return { requestId: req.id, ip: req.ip, userAgent: req.headers['user-agent'] };
}

// The __Host- prefix makes browsers refuse the cookie unless it is Secure, has
// no Domain and covers the whole site, so a subdomain cannot plant one.
export const cookieName = (config: Config) => (config.secureCookies ? '__Host-solven_session' : 'solven_session');

const cookieOptions = (config: Config) => ({ path: '/', httpOnly: true, sameSite: 'strict', secure: config.secureCookies }) as const;

export function setSessionCookie(reply: FastifyReply, config: Config, issued: IssuedSession): void {
  reply.setCookie(cookieName(config), issued.token, { ...cookieOptions(config), expires: issued.expiresAt });
}

export function clearSessionCookie(reply: FastifyReply, config: Config): void {
  reply.clearCookie(cookieName(config), cookieOptions(config));
}
