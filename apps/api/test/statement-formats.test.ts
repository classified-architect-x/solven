import { describe, expect, it } from 'vitest';
import { readStatement } from '../src/statements/read.js';
import type { ReadContext } from '../src/statements/statement.js';
import { camt, camtBalance, camtEntry, camtStatement, mt940, ofx } from './support/statements.js';

const ctx: ReadContext = { currency: 'ZAR', exponent: 2, today: '2026-12-12' };
const read = (text: string, over: Partial<ReadContext> = {}) => readStatement(Buffer.from(text, 'utf8'), { ...ctx, ...over });
const brief = (lines: readonly { date: string; amount: bigint; description: string }[] = []) => lines.map((l) => `${l.date} ${l.amount} ${l.description}`);

describe('OFX', () => {
  it('reads both styles: with and without end tags', () => {
    for (const close of [false, true]) {
      const { format, statement } = read(ofx({ close }));
      expect(format).toBe('ofx');
      expect(statement).toMatchObject({
        account: '62001234',
        currency: 'ZAR',
        from: '2026-11-01',
        to: '2026-11-30',
        closing: { amount: 75000n, on: '2026-11-30' },
        opening: 100000n,
        checked: false,
      });
      expect(brief(statement?.lines)).toEqual(['2026-11-03 -50000 Landlord', '2026-11-05 25000 J & K · Invoice 7']);
      expect(statement?.lines.map((l) => l.bankId)).toEqual(['A1', 'A2']);
    }
  });

  it('does not use a balance that belongs to another day', () => {
    const { statement } = read(ofx({ asOf: '20261212' }));
    expect(statement).toMatchObject({ notes: [expect.stringMatching(/another day/)], checked: false });
    expect(statement?.closing).toBeUndefined();
    expect(statement?.opening).toBeUndefined();
    expect(read(ofx({ asOf: '20261104' })).statement?.closing).toBeUndefined();
  });

  it('refuses another currency, contradictions and damage', () => {
    expect(() => read(ofx({ currency: 'USD' }))).toThrow(/in USD, but the account in SOLVEN is in ZAR/);
    expect(() => read(ofx().replace('<TRNAMT>-500,00', '<TRNAMT>500,00'))).toThrow(/contradicts itself/);
    expect(() => read(ofx().replace('<TRNAMT>-500,00', '<TRNAMT>five'))).toThrow(/cannot be read/);
    expect(() => read(ofx().replace('<DTPOSTED>20261103', '<DTPOSTED>20261131'))).toThrow(/cannot be read/);
    for (const cut of [1, 60, 200, 400]) expect(() => read(ofx().slice(0, -cut))).toThrow(/damaged/);
    expect(read(ofx().replace('</BANKTRANLIST>', '')).statement?.lines).toHaveLength(2);
    expect(() => read('<OFX><SIGNONMSGSRSV1></SIGNONMSGSRSV1></OFX>')).toThrow(/no bank or credit card/);
    expect(() => read(ofx({ end: '20270130' }).replace('20261105120000', '20270105120000'))).toThrow(/future/);
  });

  it('leaves out lines of zero, and says so', () => {
    const { statement } = read(ofx().replace('<TRNAMT>-500,00', '<TRNAMT>0.00'));
    expect(statement).toMatchObject({ lines: [{ amount: 25000n }], notes: [expect.stringMatching(/amount of zero/)] });
  });

  it('picks the right account from a file with several, or refuses', () => {
    const second = ofx().replace('62001234', '62009999').replaceAll('250.00', '260.00');
    const both = ofx().replace('</STMTTRNRS>', `</STMTTRNRS>${/<STMTTRNRS>[\s\S]*<\/STMTTRNRS>/.exec(second)?.[0]}`);
    expect(() => read(both)).toThrow(/2 bank accounts, ending in 1234, 9999/);
    expect(read(both, { account: '62009999' }).statement?.lines.at(-1)?.amount).toBe(26000n);
    expect(() => read(both, { account: '62005555' })).toThrow(/2 bank accounts/);
  });
});

describe('camt.053', () => {
  const detail = [
    '<NtryDtls><TxDtls><RltdPties><Dbtr><Nm>Me</Nm></Dbtr><Cdtr><Pty><Nm>Landlord Ltd</Nm></Pty></Cdtr></RltdPties>',
    '<RmtInf><Ustrd>Rent &amp; water</Ustrd></RmtInf></TxDtls></NtryDtls>',
  ].join('');

  it('reads booked entries, who was paid and why, and checks the balances', () => {
    const body = [
      camtBalance('OPBD', '1000.00'),
      camtBalance('CLBD', '745.50'),
      camtEntry('500.00', 'DBIT', { inner: detail }),
      camtEntry('250.00', 'CRDT'),
      camtEntry('4.50', 'DBIT', { status: '<Sts><Cd>BOOK</Cd></Sts>' }),
    ];
    const { format, statement } = read(camt(camtStatement(...body)));
    expect(format).toBe('camt.053');
    expect(statement).toMatchObject({ account: 'GB33BUKB20201555555555', opening: 100000n, closing: { amount: 74550n, on: '2026-11-03' }, checked: true, notes: [] });
    expect(brief(statement?.lines)[0]).toBe('2026-11-03 -50000 Landlord Ltd · Rent & water');
  });

  it('follows the direction given, also for reversals, and leaves pending entries out', () => {
    const reversal = camtEntry('500.00', 'CRDT').replace('<Sts>', '<RvslInd>true</RvslInd><Sts>');
    const pending = camtEntry('9.00', 'DBIT', { status: '<Sts>PDNG</Sts>' });
    const { statement } = read(camt(camtStatement(camtBalance('PRCD', '50.00', 'DBIT'), camtBalance('CLBD', '450.00'), reversal, pending)));
    expect(statement).toMatchObject({ opening: -5000n, notes: [expect.stringMatching(/not booked yet/)] });
    expect(statement?.lines.map((l) => l.amount)).toEqual([50000n]);
  });

  it('refuses a statement that does not add up, lacks a balance, or is in another currency', () => {
    const one = (...body: string[]) => read(camt(camtStatement(...body)));
    expect(() => one(camtBalance('OPBD', '1000.00'), camtBalance('CLBD', '745.51'), camtEntry('254.50', 'DBIT'))).toThrow(/do not add up/);
    expect(() => one(camtBalance('CLBD', '1.00'), camtEntry('1.00', 'CRDT'))).toThrow(/opening and a closing balance/);
    expect(() => one(camtBalance('OPBD', '0.00'), camtBalance('CLBD', '1.00'), camtEntry('1.00', 'CRDT', { currency: 'EUR' }))).toThrow(/amount in EUR/);
    expect(() => one(camtBalance('OPBD', '0.00'), camtBalance('CLBD', '1.00'), camtEntry('-1.00', 'DBIT'))).toThrow(/cannot be read/);
    expect(() => one(camtBalance('OPBD', '0.00'), camtBalance('CLBD', '1.00'), camtEntry('1.00', 'PLUS'))).toThrow(/cannot be read/);
    expect(() => read(camt())).toThrow(/no statement/);
  });

  it('joins the days of one file, and refuses when a day between them is missing', () => {
    const fourth = '2026-11-04';
    const one = camtStatement(camtBalance('OPBD', '0.00'), camtBalance('CLBD', '10.00'), camtEntry('10.00', 'CRDT'));
    const two = camtStatement(camtBalance('OPBD', '10.00', 'CRDT', fourth), camtBalance('CLBD', '30.00', 'CRDT', fourth), camtEntry('20.00', 'CRDT', { date: fourth }));
    expect(read(camt(two, one)).statement).toMatchObject({ opening: 0n, closing: { amount: 3000n, on: fourth }, checked: true });
    const later = camtStatement(camtBalance('OPBD', '15.00', 'CRDT', fourth), camtBalance('CLBD', '16.00', 'CRDT', fourth), camtEntry('1.00', 'CRDT', { date: fourth }));
    expect(() => read(camt(one, later))).toThrow(/Part of the period is missing/);
  });
});

describe('MT940', () => {
  const usual = [
    ':61:2611031103DR500,00NTRFNONREF//PA1103-1',
    ':86:?20Rent November?21Landlord Ltd',
    ':61:2611041104C250,00NTRFINV-7//RE1104-2',
    'extra words',
    ':86:Customer pays',
    ' invoice 7',
    ':61:2611041104D4,50NCHGNONREF',
  ];

  it('reads amounts, directions, references and texts over several lines', () => {
    const { format, statement } = read(mt940(usual));
    expect(format).toBe('mt940');
    expect(statement).toMatchObject({ account: '62001234', currency: 'ZAR', opening: 100000n, closing: { amount: 74550n, on: '2026-11-04' }, checked: true });
    expect(brief(statement?.lines)).toEqual([
      '2026-11-03 -50000 Rent November Landlord Ltd',
      '2026-11-04 25000 Customer pays invoice 7 · extra words · INV-7',
      '2026-11-04 -450 No description',
    ]);
    expect(statement?.lines.map((l) => l.bankId)).toEqual(['PA1103-1', 'RE1104-2', undefined]);
  });

  it('copes with two habits of real banks: spaces for a missing date, and lines between messages', () => {
    const first = mt940([':61:261103    DD10,00NTRFNONREF//'], { from: 'C261103USD100,00', to: 'C261103USD90,00' })
      .replaceAll('{1:F01BANKZAJJAXXX0000000000}{2:I940}{4:', 'BANKNL2A\r\n940\r\nBANKNL2A')
      .replace('-}', '-');
    const second = mt940([':61:261104    D5,NTRFNONREF'], { from: 'C261103USD90,00', to: 'C261104USD85,' }).replace(
      '{1:F01BANKZAJJAXXX0000000000}{2:I940}{4:',
      'BANKNL2A\r\n940\r\nBANKNL2A',
    );
    const { statement } = read(`${first}\r\n${second}`, { currency: 'USD' });
    expect(statement).toMatchObject({ opening: 10000n, closing: { amount: 8500n }, checked: true });
    expect(brief(statement?.lines)).toEqual(['2026-11-03 -1000 No description', '2026-11-04 -500 No description']);
  });

  it('turns reversals the right way round', () => {
    const { statement } = read(mt940([':61:2611031103RD100,00NTRFNONREF', ':61:2611041104RC40,00NTRFNONREF'], { from: 'C261103ZAR0,', to: 'C261104ZAR60,00' }));
    expect(statement?.lines.map((l) => l.amount)).toEqual([10000n, -4000n]);
  });

  it('finds the year of an entry next to New Year', () => {
    const { statement } = read(mt940([':61:2512310102C1,00NTRFNONREF', ':61:2601011231C2,00NTRFNONREF'], { from: 'C251231ZAR0,00', to: 'C260102ZAR3,00' }));
    expect(statement?.lines.map((l) => l.date)).toEqual(['2025-12-31', '2026-01-02']);
  });

  it('joins pages, and refuses when one is missing or the balances do not fit', () => {
    const first = mt940([':61:2611031103C10,00NTRFNONREF'], { from: 'C261103ZAR0,00', to: 'C261103ZAR10,00', marks: ['F', 'M'] });
    const second = (opening: string, closing: string) => mt940([':61:2611031103C5,00NTRFNONREF'], { from: `C261103ZAR${opening}`, to: `C261103ZAR${closing}`, marks: ['M', 'F'] });
    expect(read(`${first}\r\n${second('10,00', '15,00')}`).statement).toMatchObject({ opening: 0n, closing: { amount: 1500n }, checked: true });
    expect(() => read(`${first}\r\n${second('11,00', '16,00')}`)).toThrow(/Part of the period is missing/);
    expect(() => read(mt940(usual.slice(0, 2)))).toThrow(/do not add up/);
    expect(() => read(mt940([':61:garbage']))).toThrow(/cannot be read/);
    expect(() => read(mt940([], { to: 'nothing' }))).toThrow(/opening and a closing balance/);
  });
});
