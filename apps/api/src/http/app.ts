import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { SolvenDomainError } from '@solven/core';
import Fastify, { type FastifyError } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { AlertSender } from '../alert-sender.js';
import { AlertService } from '../alerts.js';
import { SecurityLog } from '../audit.js';
import { AuthService } from '../auth/service.js';
import type { Bank } from '../banks/bank.js';
import { investec } from '../banks/investec.js';
import { BankService } from '../banks/service.js';
import { BitcoinChain } from '../bitcoin/chain.js';
import { BITCOIN_NETWORK_IDS, BITCOIN_NETWORKS } from '../bitcoin/network.js';
import { BitcoinProvider } from '../bitcoin/provider.js';
import { type BitcoinChains, BitcoinService } from '../bitcoin/service.js';
import { EsploraSource } from '../bitcoin/source.js';
import type { Config } from '../config.js';
import { ControlService, platformControls } from '../controls.js';
import { CredentialService } from '../credentials.js';
import type { Database } from '../db.js';
import { AppError, isDatabaseBusy, isDatabaseUnavailable, loggableError, unauthenticated } from '../errors.js';
import { LedgerService } from '../ledger.js';
import { OrganisationService } from '../organisations/service.js';
import { PaymentConnections } from '../payments/connections.js';
import { type PaymentProvider, SimulatedProvider } from '../payments/provider.js';
import { PaymentService } from '../payments/service.js';
import { PaymentSettings } from '../payments/settings.js';
import type { Keyring } from '../security/envelope.js';
import { StatementService } from '../statements/service.js';
import { SupplyService } from '../supply.js';
import { Tracker } from '../tracker.js';
import { type App, cookieName, metaOf, type Services } from './context.js';
import { accountRoutes } from './routes/account.js';
import { alertRoutes } from './routes/alerts.js';
import { bankRoutes } from './routes/banks.js';
import { bitcoinRoutes } from './routes/bitcoin.js';
import { financeRoutes } from './routes/finance.js';
import { healthRoutes } from './routes/health.js';
import { organisationRoutes } from './routes/organisations.js';
import { statementRoutes } from './routes/statements.js';
import { supplyRoutes } from './routes/supply.js';
import { webRoutes } from './web.js';

export interface AppOptions {
  readonly config: Config;
  readonly db: Database;
  readonly keyring: Keyring;
  readonly clock?: () => Date;
  /** Pays from accounts that have no wallet or bank of their own. Defaults to the simulator. */
  readonly paymentProvider?: PaymentProvider;
  /** Defaults to the networks named in the configuration. */
  readonly bitcoinChains?: BitcoinChains;
  /** Banks that can be connected. Defaults to every one that SOLVEN knows. */
  readonly banks?: readonly Bank[];
  /** Folder holding the built web interface. Without it, only the API is served. */
  readonly webRoot?: string;
  /** Requests per minute from one address: overall, on sign-in style routes, and on routes that ask outside services or read whole files. */
  readonly rateLimits?: { readonly general: number; readonly signIn: number; readonly outside: number };
  readonly logStream?: { write(line: string): void };
}

const TRACK_EVERY_MS = 30_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export async function buildApp(options: AppOptions): Promise<App> {
  const { config, db, keyring } = options;
  const limits = options.rateLimits ?? { general: 300, signIn: 10, outside: 20 };

  const app = Fastify({
    bodyLimit: 64 * 1024,
    trustProxy: config.trustProxy,
    requestIdHeader: false, // ids appear in the audit trail, so callers may not choose them
    genReqId: () => randomUUID(),
    logger: {
      level: config.logLevel,
      redact: ['req.headers', 'res.headers', '*.password', '*.secret', '*.token', '*.code'],
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  }).withTypeProvider<ZodTypeProvider>() as unknown as App;

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('session', null);

  const security = new SecurityLog(db, app.log);
  const auth = new AuthService({ db, keyring, security, ...(options.clock ? { clock: options.clock } : {}) });
  const access = { db, auth };
  const chains = options.bitcoinChains ?? connectedChains(config);
  const bitcoinProviders = new Map([...chains].map(([id, chain]) => [id, new BitcoinProvider(chain, db, keyring)]));
  const connections = new PaymentConnections(options.paymentProvider ?? new SimulatedProvider(db), bitcoinProviders);
  const payments = new PaymentService(access, keyring, connections, app.log);
  const bitcoin = new BitcoinService(access, keyring, chains, payments);
  const statements = new StatementService(access, keyring);
  const banks = new BankService(access, keyring, statements, options.banks ?? [investec()]);
  const services: Services = {
    config,
    db,
    auth,
    organisations: new OrganisationService(access),
    controls: new ControlService(access),
    credentials: new CredentialService(access, keyring),
    ledger: new LedgerService(access),
    paymentSettings: new PaymentSettings(access, keyring),
    payments,
    supply: new SupplyService(access, payments),
    bitcoin,
    alerts: new AlertService(access, config.tracking),
    statements,
    banks,
    signInRateLimit: limits.signIn,
    outsideRateLimit: limits.outside,
  };

  const tracker = new Tracker({ db, payments, bitcoin, banks, sender: config.alertUrl ? new AlertSender(config.alertUrl) : undefined, log: app.log });
  app.decorate('tracker', tracker);
  if (config.tracking) app.addHook('onListen', async () => tracker.start(TRACK_EVERY_MS));
  app.addHook('preClose', () => tracker.stop());

  requireDeclaredAccess(app);

  app.setErrorHandler(async (err: FastifyError, req, reply) => {
    const send = (status: number, code: string, message: string, fields?: { path: string; message: string }[]) =>
      reply.status(status).send({ error: { code, message, requestId: req.id, ...(fields ? { fields } : {}) } });

    if (err instanceof AppError) {
      if (err.signal) await security.record(metaOf(req), err.signal);
      return send(err.status, err.code, err.message);
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const fields = err.validation.map((v) => ({
        path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'),
        message: v.message ?? 'Invalid value',
      }));
      return send(400, 'VALIDATION_FAILED', 'Some fields are missing or not valid.', fields);
    }
    if (err instanceof SolvenDomainError) return send(422, err.code, err.message);
    if (isDatabaseBusy(err)) {
      req.log.error({ error: loggableError(err) }, 'database too busy');
      return send(503, 'SERVICE_BUSY', 'SOLVEN was too busy to finish this, so it was not done. Please try again.');
    }
    if (isDatabaseUnavailable(err)) {
      req.log.error({ error: loggableError(err) }, 'database unavailable');
      return send(503, 'SERVICE_UNAVAILABLE', 'SOLVEN cannot reach its database. Nothing was confirmed; check before trying again.');
    }
    if (!isResponseSerializationError(err) && err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      if (err.statusCode === 429) return send(429, 'RATE_LIMITED', 'Too many requests. Wait a minute and try again.');
      if (err.statusCode === 413) return send(413, 'BODY_TOO_LARGE', 'The request is too large.');
      if (err.statusCode === 415) return send(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request body as JSON.');
      return send(400, 'BAD_REQUEST', 'The request could not be read.');
    }
    req.log.error({ error: loggableError(err) }, 'unexpected error');
    return send(500, 'INTERNAL_ERROR', 'Something went wrong. Quote the request id when reporting this.');
  });
  app.setNotFoundHandler(async (req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'There is nothing at this address.', requestId: req.id } }));

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] },
    },
    strictTransportSecurity: config.secureCookies ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
    xFrameOptions: { action: 'deny' },
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: limits.general, timeWindow: '1 minute' });
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'SOLVEN API',
        version: '0.1.0',
        description: 'Every request that changes something must send the header `X-Solven-CSRF: 1`.',
        license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
      },
      components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: cookieName(config) } } },
    },
    transform: jsonSchemaTransform,
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('cache-control', 'no-store');
    if (req.is404) return;

    if (!SAFE_METHODS.has(req.method)) {
      assertSameOrigin(req.headers, config);
      if (!req.routeOptions.config.allowInReadOnly && (await platformControls(db)).readOnly) {
        throw new AppError(503, 'READ_ONLY_MODE', 'SOLVEN is in read-only emergency mode, so nothing can be changed right now.');
      }
    }

    const needed = req.routeOptions.config.access;
    if (needed === 'public') return;
    const token = req.cookies[cookieName(config)];
    const session = token ? await auth.resolve(token) : null;
    if (!session) throw unauthenticated();
    if (session.mfaPending && needed !== 'pending') {
      throw new AppError(401, 'MFA_REQUIRED', 'Enter your two-step verification code to finish signing in.');
    }
    req.session = session;
  });

  await app.register(async (scope) => healthRoutes(scope as unknown as App, services));
  await app.register(async (scope) => accountRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => organisationRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => financeRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => supplyRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => alertRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => bitcoinRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => statementRoutes(scope as unknown as App, services), { prefix: '/v1' });
  await app.register(async (scope) => bankRoutes(scope as unknown as App, services), { prefix: '/v1' });
  if (options.webRoot) await webRoutes(app, options.webRoot);
  app.get('/openapi.json', { config: { access: 'public' }, schema: { hide: true } }, async (_req, reply) => reply.send(app.swagger()));

  await app.ready();
  return app;
}

function connectedChains(config: Config): BitcoinChains {
  const chains = new Map<(typeof BITCOIN_NETWORK_IDS)[number], BitcoinChain>();
  for (const id of BITCOIN_NETWORK_IDS) {
    const [first, ...rest] = config.bitcoinSources[id].map((url) => new EsploraSource(url));
    if (first) chains.set(id, new BitcoinChain(BITCOIN_NETWORKS[id], [first, ...rest]));
  }
  return chains;
}

/** Deny by default: a route that does not say who may call it stops start-up. */
export function requireDeclaredAccess(app: Pick<App, 'addHook'>): void {
  app.addHook('onRoute', (route) => {
    if (!route.config?.access) throw new Error(`Route ${String(route.method)} ${route.url} does not declare its access.`);
  });
}

/**
 * Cross-site request forgery defence. Browsers cannot add a custom header
 * across origins without a CORS pre-flight, which SOLVEN never approves; the
 * origin checks and SameSite=Strict cookies are further layers.
 */
function assertSameOrigin(headers: Record<string, string | string[] | undefined>, config: Config): void {
  const site = headers['sec-fetch-site'];
  const trusted =
    headers['x-solven-csrf'] === '1' &&
    (headers.origin === undefined || headers.origin === config.publicOrigin) &&
    (site === undefined || site === 'same-origin' || site === 'none');
  if (!trusted) {
    throw new AppError(403, 'CSRF_CHECK_FAILED', 'This request did not come from SOLVEN itself.', {
      type: 'request.csrf_refused',
      severity: 'warning',
    });
  }
}
