import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { AlertSender } from './alert-sender.js';
import { loadConfig } from './config.js';
import { migrate } from './migrate.js';
import { Operator } from './operator.js';
import { loadKeyring } from './security/envelope.js';

const HELP = `SOLVEN operator commands

  migrate                                   apply outstanding database migrations
  controls                                  show the platform-wide switches
  freeze    --reason "..."                  block all financial execution
  unfreeze  --reason "..."                  allow execution again
  read-only --reason "..." [--off]          stop (or resume) every change through the API
  incident  --reason "..."                  freeze, go read-only and sign everyone out
  user-create  --email a@b.c --name "..."   create an account; the password is read from standard input
  user-disable --email a@b.c --reason "..." disable an account and end its sessions
  user-enable  --email a@b.c --reason "..." enable it again
  rewrap-secrets                            re-encrypt stored secrets under the active keyring key
  verify-audit                              check every audit chain
  test-alert                                send a test message to ALERT_URL

These need MIGRATION_DATABASE_URL, the owner connection. The API never uses it.`;

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write('Password (it will be visible as you type): ');
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    lines.close();
    return line;
  }
  throw new Error('No password was given on standard input.');
}

async function run(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      reason: { type: 'string' },
      email: { type: 'string' },
      name: { type: 'string' },
      off: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 2;
  }
  const need = (name: 'reason' | 'email' | 'name'): string => {
    const value = values[name]?.trim();
    if (!value) throw new Error(`--${name} is required for ${command}.`);
    return value;
  };
  if (command === 'test-alert') {
    const { alertUrl } = loadConfig(process.env);
    if (!alertUrl) throw new Error('ALERT_URL is not set, so alerts are shown only inside SOLVEN. See ALERTS.md.');
    await new AlertSender(alertUrl).send('This is a test. Alerts from SOLVEN will arrive here.', false);
    console.log('Sent. Check that it arrived.');
    return 0;
  }
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error('MIGRATION_DATABASE_URL is not set.');

  if (command === 'migrate') {
    const count = await migrate(url, console.log);
    console.log(count === 0 ? 'The database is up to date.' : `Applied ${count} migration(s).`);
    return 0;
  }

  const op = await Operator.connect(url);
  try {
    switch (command) {
      case 'controls': {
        const c = await op.controls();
        console.log(
          `Execution freeze: ${c.globalFreeze ? 'ON' : 'off'}\nRead-only mode:   ${c.readOnly ? 'ON' : 'off'}\nLast change:      ${c.changedAt.toISOString()} by ${c.changedBy}${c.reason ? ` (${c.reason})` : ''}`,
        );
        return 0;
      }
      case 'freeze':
        await op.setControls({ globalFreeze: true }, need('reason'));
        console.log('All financial execution is frozen.');
        return 0;
      case 'unfreeze':
        await op.setControls({ globalFreeze: false }, need('reason'));
        console.log('The platform-wide freeze is lifted. Organisation freezes are unchanged.');
        return 0;
      case 'read-only':
        await op.setControls({ readOnly: !values.off }, need('reason'));
        console.log(values.off ? 'Changes are allowed again.' : 'Read-only mode is on.');
        return 0;
      case 'incident':
        console.log(`Incident mode is on: execution frozen, read-only, ${await op.startIncident(need('reason'))} session(s) ended.`);
        return 0;
      case 'user-create':
        console.log(`Created account ${await op.createUser(need('email'), need('name'), await readPassword())}.`);
        return 0;
      case 'user-disable':
        await op.setUserStatus(need('email'), 'disabled', need('reason'));
        console.log('The account is disabled and signed out everywhere.');
        return 0;
      case 'user-enable':
        await op.setUserStatus(need('email'), 'active', need('reason'));
        console.log('The account is enabled.');
        return 0;
      case 'rewrap-secrets': {
        const file = process.env.SOLVEN_KEYRING_FILE;
        if (!file) throw new Error('SOLVEN_KEYRING_FILE is not set.');
        console.log(`Re-encrypted ${await op.rewrapSecrets(await loadKeyring(file))} secret(s).`);
        return 0;
      }
      case 'verify-audit': {
        const { chains, broken } = await op.verifyAudit();
        for (const b of broken) console.error(`BROKEN: chain ${b.chain} at event ${b.seq}: ${b.problem}`);
        console.log(`Checked ${chains} chain(s); ${broken.length} broken.`);
        return broken.length ? 1 : 0;
      }
      default:
        throw new Error(`Unknown command: ${command}. Use --help to see the commands.`);
    }
  } finally {
    await op.close();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : 'unknown error'}`);
    process.exitCode = 1;
  },
);
