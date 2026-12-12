# 0002. Money is whole numbers of minor units

**Status:** accepted. Recorded on 2026-12-12 for code that already existed.

## Decision

Amounts are `bigint` counts of a currency's smallest unit, such as cents or satoshis, always paired with a currency. Division must name its rounding rule. Over JSON, amounts are strings.

## Why

Floating-point numbers cannot represent most decimal amounts exactly, and JavaScript loses whole-number precision above 2^53.

## Consequences

- Parsing refuses more decimal places than a currency has; it never rounds quietly.
- Database columns for money will be `numeric(78,0)`, never `float`.
- Token decimals differ by chain and contract, so they must come from a verified chain adapter, not the built-in currency list.
