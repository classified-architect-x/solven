# Contributing

Thank you for helping. Start with [DEVELOPMENT.md](DEVELOPMENT.md) to get it running.

1. For anything large, open an issue first so we can agree on the approach.
2. Work on a branch and keep each pull request to one subject.
3. Run `npm run lint && npm run typecheck && npm run build && npm test`.
4. Explain what changed, why, and how you tested it.

## What we will not accept

- Letting AI output authorise, execute or relax a control
- Floating-point numbers for money
- Invented data, or a simulated result presented as real
- An integration built on provider behaviour that its documentation does not confirm
- Home-made cryptography
- A check weakened to make a test pass
- Real credentials or personal data, anywhere

## Extra care

Changes to money, the policy engine, permissions, authentication, cryptography or migrations need a reviewer who knows that area, a test that fails without the change, and an update to [THREAT_MODEL.md](THREAT_MODEL.md) if the risk changes. Record decisions that are hard to reverse in [docs/adr](docs/adr/README.md).

## Dependencies

Prefer what Node.js and PostgreSQL already provide. For a new package, say why it is needed, who maintains it and its licence. It must be compatible with Apache 2.0.

Contributions are licensed under [Apache 2.0](LICENSE), as its section 5 describes. Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).
