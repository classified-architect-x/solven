import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Operator } from '../src/operator.js';
import { Keyring, open, seal, secretContext } from '../src/security/envelope.js';
import { PASSWORD, type Person, World } from './support/harness.js';
import { ofx } from './support/statements.js';

const SECRET = 'made-up value that must never appear 9876';
const REPLACEMENT = 'made-up replacement that must stay hidden 5432';

let w: World;
let owner: Person;
let org: string;
let url: string;
beforeAll(async () => {
  w = await World.start();
  owner = await w.person('owner');
  org = await w.organisation(owner);
  url = `/v1/organisations/${org}`;
});
afterAll(() => w.stop());

const store = (label: string, secret = SECRET) => owner.post(`${url}/credentials`, { kind: 'ai_provider', provider: 'example-ai', label, secret });
const row = async (id: string) => (await w.admin.query('select * from encrypted_credentials where id = $1', [id])).rows[0];

describe('stored credentials', () => {
  it('never come back from the API, and are unreadable in the database', async () => {
    const made = await store('main');
    expect(made.status).toBe(201);
    expect(made.body.hint).toBe('…9876');
    const listed = await owner.get(`${url}/credentials`);
    expect(JSON.stringify([made.body, listed.body])).not.toContain('must never appear');
    const stored = await row(made.body.id);
    expect(JSON.stringify(stored)).not.toContain('must never appear');
    expect(open(w.keyring, stored.envelope, secretContext.credential(org, made.body.id))).toBe(SECRET);
  });

  it('replacing changes the value; revoking erases it', async () => {
    const { id } = (await store('rotate')).body;
    expect((await owner.put(`${url}/credentials/${id}/secret`, { secret: REPLACEMENT })).status).toBe(204);
    expect(open(w.keyring, (await row(id)).envelope, secretContext.credential(org, id))).toBe(REPLACEMENT);
    expect((await owner.delete(`${url}/credentials/${id}`)).status).toBe(204);
    expect(await row(id)).toMatchObject({ envelope: null, key_id: null });
    expect((await owner.put(`${url}/credentials/${id}/secret`, { secret: REPLACEMENT })).status).toBe(404);
    expect((await store('rotate')).status).toBe(201);
  });

  it('a ciphertext copied onto another record cannot be decrypted', async () => {
    const [a, b] = [(await store('copy-a')).body.id, (await store('copy-b')).body.id];
    const { envelope } = await row(a);
    expect(() => open(w.keyring, envelope, secretContext.credential(org, b))).toThrow();
  });

  it('can be moved to a new key with nothing lost', async () => {
    const { id } = (await store('rewrap')).body;
    const old = w.keyring.key('test-1');
    const fresh = randomBytes(32);
    const ring = (active: string) =>
      new Keyring(
        active,
        new Map([
          ['test-1', old],
          ['test-2', fresh],
        ]),
      );
    // Other test files use keys of their own, so leave only what this one stored.
    await w.admin.query('delete from user_totp where user_id <> $1', [owner.id]);
    await w.admin.query('delete from encrypted_credentials where org_id <> $1', [org]);
    const leaveOthersAt = async (key: string) => {
      for (const table of ['beneficiaries', 'bitcoin_wallets', 'statement_accounts'])
        await w.admin.query(`update ${table} set key_id = $2 where org_id <> $1 and key_id is not null`, [org, key]);
    };
    await leaveOthersAt('test-2');
    const added = await owner.post(`${url}/recipients`, { name: 'Key change', country: 'ZA', currency: 'ZAR', accountNumber: '62009998888' });
    expect(added.status).toBe(201);
    const accountEnvelope = async () => (await w.admin.query('select details_envelope from beneficiaries where id = $1', [added.body.id])).rows[0].details_envelope;
    const walletId = randomUUID();
    const account = async (code: string, type: string) => (await owner.post(`${url}/accounts`, { code, name: code, type, currency: 'TBTC' })).body.id;
    await w.admin.query(
      `insert into bitcoin_wallets (id, org_id, name, network, currency, ledger_account_id, fee_account_id, descriptor_envelope, key_id, descriptor_hash, created_by)
       values ($1, $2, 'w', 'signet', 'TBTC', $3, $4, $5, 'test-1', repeat('0', 64), $6)`,
      [walletId, org, await account('COINS', 'ASSET'), await account('FEES', 'EXPENSE'), seal(w.keyring, 'a descriptor', secretContext.bitcoinWallet(org, walletId)), owner.id],
    );
    const bank = (await owner.post(`${url}/accounts`, { code: 'BANK', name: 'Bank', type: 'ASSET', currency: 'ZAR' })).body.id;
    const statement = (number: string, amount: string) => ({
      name: 'statement.ofx',
      content: Buffer.from(ofx({ account: number, lines: [{ date: '20261103', amount, id: `F${amount}`, name: 'Fee' }] })).toString('base64'),
    });
    const imports = `${url}/accounts/${bank}/statement/imports`;
    expect((await owner.post(imports, statement('62001230000', '-1.00'))).status).toBe(201);
    const op = await Operator.connect(inject('ownerUrl'), 'test-rewrap');
    expect(await op.rewrapSecrets(ring('test-2'))).toBeGreaterThan(1);
    expect(await op.rewrapSecrets(ring('test-2'))).toBe(0);
    const onlyNew = new Keyring('test-2', new Map([['test-2', fresh]]));
    expect(open(onlyNew, (await row(id)).envelope, secretContext.credential(org, id))).toBe(SECRET);
    expect(open(onlyNew, await accountEnvelope(), secretContext.beneficiary(org, added.body.id))).toBe('62009998888');
    const { descriptor_envelope } = (await w.admin.query('select descriptor_envelope from bitcoin_wallets where id = $1', [walletId])).rows[0];
    expect(open(onlyNew, descriptor_envelope, secretContext.bitcoinWallet(org, walletId))).toBe('a descriptor');
    const { rows } = await w.admin.query('select key_id, account_envelope from statement_accounts where org_id = $1', [org]);
    expect(rows).toMatchObject([{ key_id: 'test-2' }]);
    expect(open(onlyNew, rows[0].account_envelope, secretContext.statementAccount(org, bank))).toBe('62001230000');
    await leaveOthersAt('test-1');
    await op.rewrapSecrets(ring('test-1')); // the running app only has the first key
    await op.close();
    expect((await owner.post(imports, statement('62005559999', '-2.00'))).code).toBe('OTHER_BANK_ACCOUNT');
  });

  it('no password, code, token, key or credential reaches the logs or audit trail', async () => {
    await owner.signIn('a wrong password attempt');
    await owner.signIn();
    await owner.stepUp();
    await store('x'.repeat(101)); // a rejected request must not echo the secret either
    expect(w.logs.length).toBeGreaterThan(20);
    const { rows } = await w.admin.query('select detail::text from audit_events union all select detail::text from security_events');
    const haystack = w.logs.join('\n') + rows.map((r) => r.detail).join('\n');
    const secrets = [SECRET, REPLACEMENT, PASSWORD, 'a wrong password attempt', owner.secret, owner.cookie as string, ...owner.recoveryCodes];
    for (const secret of [...secrets, w.keyring.key('test-1').toString('base64')]) {
      expect(haystack.includes(secret), `leaked a value ${secret.length} characters long`).toBe(false);
    }
  });
});

describe('audit trail', () => {
  it('records who did what, in order, and can be read in pages', async () => {
    const first = (await owner.get(`${url}/audit?limit=3`)).body;
    expect(first.events).toHaveLength(3);
    const next = (await owner.get(`${url}/audit?limit=3&before=${first.nextBefore}`)).body;
    expect(next.events[0].seq).toBe(first.events[2].seq - 1);
    const all = (await owner.get(`${url}/audit?limit=200`)).body.events;
    expect(all.at(-1)).toMatchObject({ seq: 1, action: 'organisation.created', actorType: 'user', actorId: owner.id });
    expect(all.map((e: { seq: number }) => e.seq)).toEqual(all.map((_: unknown, i: number) => all.length - i));
  });

  it('stays in sequence when many changes happen at once', async () => {
    const made = await Promise.all(Array.from({ length: 15 }, (_, i) => owner.post(`${url}/freezes`, { scope: 'account', targetId: `acc-${i}`, reason: 'load test' })));
    expect(made.every((r) => r.status === 201)).toBe(true);
    expect((await owner.get(`${url}/audit/verification`)).body).toMatchObject({ intact: true, firstProblem: null });
  });

  it('a failed change leaves no audit record', async () => {
    const count = async () => (await owner.get(`${url}/audit/verification`)).body.events;
    const before = await count();
    expect((await owner.post(`${url}/freezes`, { scope: 'account', targetId: 'acc-0', reason: 'duplicate' })).status).toBe(409);
    expect(await count()).toBe(before);
  });

  it('normal statements cannot edit it, even as the database superuser', async () => {
    for (const sql of [`update audit_events set actor_id = 'x'`, 'delete from audit_events', 'truncate audit_events']) {
      await expect(w.admin.query(sql)).rejects.toThrow(/append-only/);
    }
  });

  // Plays an attacker with full control of the database who switches the
  // protection off first. Every case is rolled back.
  it.each<[string, string[], number, string]>([
    ['edited detail', [`update audit_events set detail = '{"reason":"forged"}' where chain = $1 and seq = 3`], 3, 'content does not match its hash'],
    ['an edited actor', [`update audit_events set actor_id = 'someone-else' where chain = $1 and seq = 2`], 2, 'content does not match its hash'],
    ['an edited time', [`update audit_events set occurred_at = occurred_at - interval '1 day' where chain = $1 and seq = 2`], 2, 'content does not match its hash'],
    ['a removed event', ['delete from audit_events where chain = $1 and seq = 4'], 5, 'missing event'],
    [
      'an edited event whose own hash was recalculated',
      [`update audit_events set actor_id = 'someone-else' where chain = $1 and seq = 3`, 'update audit_events e set hash = audit_event_hash(e) where chain = $1 and seq = 3'],
      4,
      'does not follow the previous event',
    ],
  ])('detects %s', async (_name, statements, seq, problem) => {
    await w.admin.query('begin');
    try {
      await w.admin.query('alter table audit_events disable trigger user');
      for (const sql of statements) expect((await w.admin.query(sql, [org])).rowCount).toBe(1);
      const { rows } = await w.admin.query('select broken_seq::int, problem from audit_chain_first_break($1)', [org]);
      expect(rows).toEqual([{ broken_seq: seq, problem }]);
    } finally {
      await w.admin.query('rollback');
    }
  });

  it('callers cannot choose the sequence, time or hash', async () => {
    for (const [column, value] of [
      ['seq', '999'],
      ['hash', `sha256('x')`],
      ['occurred_at', 'now()'],
      ['chain', `'platform'`],
    ]) {
      const sql = `insert into audit_events (org_id, actor_type, actor_id, action, ${column}) values ($1, 'user', 'x', 'a.b', ${value})`;
      await expect(
        w.db.transaction({ userId: owner.id, orgId: org }, (tx) => tx.query(sql, [org])),
        column,
      ).rejects.toThrow(/permission denied/);
    }
  });
});
