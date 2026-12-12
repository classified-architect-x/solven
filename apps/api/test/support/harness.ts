import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { totpCode } from '../../src/auth/totp.js';
import type { Bank } from '../../src/banks/bank.js';
import type { BitcoinChains } from '../../src/bitcoin/service.js';
import type { Config } from '../../src/config.js';
import { Database } from '../../src/db.js';
import { type AppOptions, buildApp } from '../../src/http/app.js';
import type { App } from '../../src/http/context.js';
import type { PaymentProvider } from '../../src/payments/provider.js';
import { Keyring } from '../../src/security/envelope.js';

export const PASSWORD = 'correct horse battery staple';
export const ORIGIN = 'http://localhost:8400';

export interface Reply<T = any> {
  readonly status: number;
  readonly body: T;
  readonly headers: Record<string, unknown>;
  readonly code: string | undefined;
}

/** A browser-like client: keeps its session cookie and sends the CSRF header. */
export class Client {
  cookie: string | undefined;
  readonly #app: App;

  constructor(app: App) {
    this.#app = app;
  }

  async send(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const res = await this.#app.inject({
      method,
      url,
      headers: { 'x-solven-csrf': '1', origin: ORIGIN, ...(this.cookie ? { cookie: `solven_session=${this.cookie}` } : {}), ...headers },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    const set = res.cookies.find((c) => c.name === 'solven_session');
    if (set) this.cookie = set.value || undefined;
    const parsed = res.body ? JSON.parse(res.body) : null;
    return { status: res.statusCode, body: parsed, headers: res.headers, code: parsed?.error?.code };
  }

  get = (url: string) => this.send('GET', url);
  post = (url: string, body?: unknown) => this.send('POST', url, body);
  put = (url: string, body?: unknown) => this.send('PUT', url, body);
  patch = (url: string, body?: unknown) => this.send('PATCH', url, body);
  delete = (url: string, body?: unknown) => this.send('DELETE', url, body);
}

export class Person extends Client {
  id = '';
  secret = '';
  recoveryCodes: string[] = [];
  /** Enter a fresh code whenever one is asked for, as a person would. */
  autoStepUp = false;
  readonly email: string;
  readonly #world: World;

  constructor(world: World, email: string) {
    super(world.app);
    this.#world = world;
    this.email = email;
  }

  override async send(...args: Parameters<Client['send']>): Promise<Reply> {
    const res = await super.send(...args);
    if (res.code !== 'MFA_STEP_UP_REQUIRED' || !this.autoStepUp) return res;
    await this.stepUp();
    return super.send(...args);
  }

  signIn(password = PASSWORD): Promise<Reply> {
    this.cookie = undefined;
    return this.post('/v1/auth/sign-in', { email: this.email, password });
  }

  /** The next valid code. Moves the clock on, because a code works only once. */
  nextCode(): string {
    this.#world.advance(30);
    return totpCode(this.secret, this.#world.now());
  }

  async enableMfa(): Promise<this> {
    const begun = await this.post('/v1/auth/mfa/totp', { password: PASSWORD });
    if (begun.status !== 200) throw new Error(`MFA set-up failed: ${begun.code}`);
    this.secret = begun.body.secret;
    const done = await this.post('/v1/auth/mfa/totp/confirm', { code: this.nextCode() });
    if (done.status !== 200) throw new Error(`MFA confirmation failed: ${done.code}`);
    this.recoveryCodes = done.body.recoveryCodes;
    return this;
  }

  async stepUp(): Promise<void> {
    const res = await this.post('/v1/auth/mfa/verify', { code: this.nextCode() });
    if (res.status !== 200) throw new Error(`Step-up failed: ${res.code}`);
  }
}

/** One running application plus a superuser connection for looking behind it. */
export class World {
  readonly app: App;
  readonly db: Database;
  readonly admin: pg.Client;
  readonly keyring: Keyring;
  readonly logs: string[];
  readonly #time: { offset: number };

  private constructor(app: App, db: Database, admin: pg.Client, keyring: Keyring, logs: string[], time: { offset: number }) {
    this.app = app;
    this.db = db;
    this.admin = admin;
    this.keyring = keyring;
    this.logs = logs;
    this.#time = time;
  }

  static async start(
    options: {
      config?: Partial<Config>;
      rateLimits?: NonNullable<AppOptions['rateLimits']>;
      keyring?: Keyring;
      databaseUrl?: string;
      paymentProvider?: PaymentProvider;
      webRoot?: string;
      bitcoinChains?: BitcoinChains;
      banks?: readonly Bank[];
    } = {},
  ): Promise<World> {
    const logs: string[] = [];
    const time = { offset: 0 };
    const keyring = options.keyring ?? new Keyring('test-1', new Map([['test-1', randomBytes(32)]]));
    const db = new Database(options.databaseUrl ?? inject('appUrl'), { max: 10 });
    const config: Config = {
      environment: 'test',
      host: '127.0.0.1',
      port: 0,
      publicOrigin: ORIGIN,
      databaseUrl: inject('appUrl'),
      keyringFile: 'unused',
      allowRegistration: true,
      trustProxy: false,
      logLevel: 'trace',
      tracking: false, // tests run a round when they need one
      bitcoinSources: { mainnet: [], signet: [] },
      secureCookies: false,
      ...options.config,
    };
    const app = await buildApp({
      config,
      db,
      keyring,
      clock: () => new Date(Date.now() + time.offset),
      rateLimits: options.rateLimits ?? { general: 100_000, signIn: 100_000, outside: 100_000 },
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      ...(options.bitcoinChains ? { bitcoinChains: options.bitcoinChains } : {}),
      banks: options.banks ?? [],
      ...(options.paymentProvider ? { paymentProvider: options.paymentProvider } : {}),
      logStream: { write: (line) => void logs.push(line) },
    });
    const admin = new pg.Client({ connectionString: inject('adminUrl') });
    await admin.connect();
    return new World(app, db, admin, keyring, logs, time);
  }

  now = () => new Date(Date.now() + this.#time.offset);
  advance(seconds: number): void {
    this.#time.offset += seconds * 1000;
  }

  anonymous = () => new Client(this.app);

  /** A new signed-in person, with two-step verification on unless told otherwise. */
  async person(name = 'person', options: { mfa?: boolean } = {}): Promise<Person> {
    const p = new Person(this, `${name}.${randomBytes(5).toString('hex')}@example.test`);
    const created = await p.post('/v1/auth/register', { email: p.email, password: PASSWORD, displayName: name });
    if (created.status !== 201) throw new Error(`Registration failed: ${created.code}`);
    p.id = created.body.id;
    await p.signIn();
    return options.mfa === false ? p : p.enableMfa();
  }

  async organisation(owner: Person, name = 'Example Ltd'): Promise<string> {
    const res = await owner.post('/v1/organisations', { name });
    if (res.status !== 201) throw new Error(`Organisation failed: ${res.code}`);
    return res.body.id;
  }

  /** Add someone to an organisation through the real invitation flow. */
  async join(owner: Person, orgId: string, role: string, person?: Person): Promise<Person> {
    const p = person ?? (await this.person(role));
    const invited = await owner.post(`/v1/organisations/${orgId}/invitations`, { email: p.email, role });
    if (invited.status !== 201) throw new Error(`Invitation failed: ${invited.code}`);
    const accepted = await p.post('/v1/invitations/accept', { token: invited.body.token });
    if (accepted.status !== 200) throw new Error(`Acceptance failed: ${accepted.code}`);
    return p;
  }

  async stop(): Promise<void> {
    await this.app.close();
    await this.db.close();
    await this.admin.end();
  }
}
