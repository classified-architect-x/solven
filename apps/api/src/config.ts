import { z } from 'zod';

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');

const EnvSchema = z.object({
  SOLVEN_ENV: z.enum(['development', 'test', 'production']),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8400),
  /** Exact origin browsers use, e.g. https://solven.example.com */
  PUBLIC_ORIGIN: z.url({ protocol: /^https?$/ }),
  DATABASE_URL: z.string().startsWith('postgres'),
  SOLVEN_KEYRING_FILE: z.string().min(1),
  ALLOW_REGISTRATION: flag.default(false),
  TRUST_PROXY: flag.default(false),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export interface Config {
  readonly environment: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly publicOrigin: string;
  readonly databaseUrl: string;
  readonly keyringFile: string;
  readonly allowRegistration: boolean;
  readonly trustProxy: boolean;
  readonly logLevel: string;
  /** True when browsers reach SOLVEN over HTTPS; decides cookie protection. */
  readonly secureCookies: boolean;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Validate the environment. Messages name the variable but never its value. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    throw new ConfigError(`Missing or invalid configuration: ${names.join(', ')}. See .env.example.`);
  }
  const e = parsed.data;
  const origin = new URL(e.PUBLIC_ORIGIN);
  if (origin.origin !== e.PUBLIC_ORIGIN) {
    throw new ConfigError('PUBLIC_ORIGIN must be an origin only, with no path or trailing slash.');
  }
  const secure = origin.protocol === 'https:';
  if (e.SOLVEN_ENV === 'production' && !secure) {
    throw new ConfigError('PUBLIC_ORIGIN must use https in production.');
  }
  return {
    environment: e.SOLVEN_ENV,
    host: e.HOST,
    port: e.PORT,
    publicOrigin: origin.origin,
    databaseUrl: e.DATABASE_URL,
    keyringFile: e.SOLVEN_KEYRING_FILE,
    allowRegistration: e.ALLOW_REGISTRATION,
    trustProxy: e.TRUST_PROXY,
    logLevel: e.LOG_LEVEL,
    secureCookies: secure,
  };
}
