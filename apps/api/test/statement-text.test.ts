import { describe, expect, it } from 'vitest';
import { clean, decodeText, formatOf } from '../src/statements/file.js';
import { parseMarkup } from '../src/statements/markup.js';
import { dateOrderOf, decimalMarkOf, plainAmount, writtenAmount, writtenDate } from '../src/statements/numbers.js';

describe('amounts', () => {
  it('reads what OFX, camt.053 and MT940 write, and never rounds', () => {
    expect(plainAmount('-12.30', 2)).toBe(-1230n);
    expect(plainAmount('+12,3', 2)).toBe(1230n);
    expect(plainAmount('550', 2)).toBe(55000n);
    expect(plainAmount('100,', 2)).toBe(10000n);
    expect(plainAmount('.5', 2)).toBe(50n);
    expect(plainAmount('1.2300', 2)).toBe(123n);
    expect(plainAmount('9007199254740993.01', 2)).toBe(900719925474099301n);
    expect(plainAmount('1500', 0)).toBe(1500n);
    for (const bad of ['', ' ', '.', '-', '1.234', '1,234.50', '1 234', '1e3', '--1', '0x10', 'NaN', '1.2.3', undefined]) expect([bad, plainAmount(bad, 2)]).toEqual([bad, null]);
    expect(plainAmount('9'.repeat(61), 2)).toBeNull();
  });

  it('reads amounts as people write them', () => {
    const point: [string, bigint][] = [
      ['1,234.50', 123450n],
      ['1 234.50', 123450n],
      ['1 234.50', 123450n],
      ["1'234.50", 123450n],
      ['12,34,567.00', 123456700n],
      ['(99.10)', -9910n],
      ['99.10-', -9910n],
      ['−99.10', -9910n],
      ['99.10 DR', -9910n],
      ['99.10CR', 9910n],
      ['-99.10 DR', -9910n],
      ['R1,234.50', 123450n],
      ['-R 1,234.50', -123450n],
      ['R -1,234.50', -123450n],
      ['€5.00', 500n],
      ['ZAR 5.00', 500n],
      ['5.00 ZAR', 500n],
      ['.75', 75n],
    ];
    for (const [text, amount] of point) expect([text, writtenAmount(text, 2, '.')]).toEqual([text, amount]);
    expect(writtenAmount('1.234,50', 2, ',')).toBe(123450n);
    expect(writtenAmount('1.234.567,5', 2, ',')).toBe(123456750n);
  });

  it('refuses amounts that contradict themselves or do not fit the currency', () => {
    for (const bad of ['1,23.50', '12,3456.00', '1,2345', '-99.10 CR', '(99.10', '99.10)', '1.234', '1.2.3', 'abc', '12 34', '1,234,56', '5.00 5.00', ''])
      expect([bad, writtenAmount(bad, 2, '.')]).toEqual([bad, null]);
  });

  it('finds the decimal mark from all amounts together, and asks when it cannot', () => {
    expect(decimalMarkOf(['1,234', '12.50'])).toBe('.');
    expect(decimalMarkOf(['1.234', '12,50'])).toBe(',');
    expect(decimalMarkOf(['1,234,567'])).toBe('.');
    expect(decimalMarkOf(['1,234.00'])).toBe('.');
    expect(decimalMarkOf(['500', '20'])).toBe('.');
    expect(decimalMarkOf(['0.125'])).toBe('.');
    expect(decimalMarkOf(['1,234', '500'])).toBeNull();
    expect(decimalMarkOf(['12,50', '12.50'])).toBeNull();
  });
});

describe('dates', () => {
  it('reads the usual ways to write a day', () => {
    for (const text of ['2026-12-03', '2026/12/03', '20261203', '2026-12-03T10:11:12Z', '2026-12-03 10:11', '3 Dec 2026', '03-DEC-26', '03 December 2026', 'Dec 3, 2026'])
      expect([text, writtenDate(text, null)]).toEqual([text, '2026-12-03']);
    expect(writtenDate('03/12/2026', 'DMY')).toBe('2026-12-03');
    expect(writtenDate('12/03/26', 'MDY')).toBe('2026-12-03');
    expect(writtenDate('26/12/03', 'YMD')).toBe('2026-12-03');
    expect(writtenDate('29.02.2024', 'DMY')).toBe('2024-02-29');
  });

  it('refuses days that do not exist and text that only begins like a date', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '1969-01-01', '2026-12-03 total', '20261232', '3 Foo 2026', 'Closing balance', ''])
      expect([bad, writtenDate(bad, 'DMY')]).toEqual([bad, null]);
    expect(writtenDate('29/02/2025', 'DMY')).toBeNull();
    expect(writtenDate('03/12/2026', null)).toBeNull();
  });

  it('finds the order of day and month from all dates together, and asks when it cannot', () => {
    expect(dateOrderOf(['03/04/2026', '25/04/2026'], '2026-12-12')).toBe('DMY');
    expect(dateOrderOf(['03/04/2026', '04/25/2026'], '2026-12-12')).toBe('MDY');
    expect(dateOrderOf(['03/04/2026'], '2026-12-12')).toBeNull();
    // The twelfth of January has been. The first of December has not.
    expect(dateOrderOf(['01/12/2026'], '2026-06-30')).toBe('MDY');
    expect(dateOrderOf(['2026-12-01'], '2026-12-12')).toBe('YMD');
  });
});

describe('files', () => {
  it('reads every usual character set', () => {
    expect(decodeText(Buffer.from('﻿Café', 'utf8'))).toBe('Café');
    expect(decodeText(Buffer.from('﻿Café', 'utf16le'))).toBe('Café');
    expect(decodeText(Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80]))).toBe('Café €');
  });

  it('says what to do with files that are not statements', () => {
    const refuse = (bytes: Buffer, why: RegExp) => expect(() => formatOf(decodeText(bytes))).toThrow(why);
    refuse(Buffer.from('%PDF-1.7 ...'), /PDF/);
    refuse(Buffer.from('PK\x03\x04 ...'), /Excel/);
    refuse(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0]), /Excel/);
    refuse(Buffer.alloc(0), /empty/);
    refuse(Buffer.alloc(3 * 1024 * 1024 + 1, 65), /3 MB/);
    refuse(Buffer.from('abc\0def'), /not a text file/);
    refuse(Buffer.from('<!doctype html><html>'), /web page/);
    refuse(Buffer.from(':20:X\n:25:1\n:34F:EUR0,\n:13D:2611031200+0200'), /part of a day/);
    refuse(Buffer.from('!Type:Bank\nD03/04/2026'), /QIF/);
    refuse(Buffer.from('<?xml version="1.0"?><Document><BkToCstmrAcctRpt>'), /part of a day/);
  });

  it('removes characters that make text read differently from what it is', () => {
    expect(clean('Pay‮elpmaxe‬  to\u0000​ you\r\n now')).toBe('Pay elpmaxe to you now');
    expect(clean(`${'x'.repeat(499)}\u{1f600}`)).toBe('x'.repeat(499));
  });

  it('refuses XML tricks', () => {
    const bomb = '<!DOCTYPE a [<!ENTITY b "bb">]><a>&b;</a>';
    expect(() => parseMarkup(bomb, 'xml')).toThrow(/document type/);
    expect(parseMarkup('<a>&b;&amp;&#65;</a>', 'xml').children[0]?.text).toBe('&b;&A');
    expect(() => parseMarkup('<a><b></a></b>', 'xml')).toThrow(/damaged/);
    expect(() => parseMarkup('<a><b>', 'xml')).toThrow(/damaged/);
    expect(() => parseMarkup('<a>'.repeat(100) + '</a>'.repeat(100), 'xml')).toThrow(/damaged/);
    expect(() => parseMarkup(`<a ${'x'.repeat(5000)}></a>`, 'xml')).toThrow(/damaged/);
    expect(() => parseMarkup(`<a ${'x'.repeat(500)}></a>`, 'xml')).not.toThrow();
    expect(parseMarkup('<n:a x="1"><!-- no --><![CDATA[<b>]]></n:a>', 'xml').children[0]).toMatchObject({ name: 'a', text: '<b>', attributes: { x: '1' } });
  });
});
