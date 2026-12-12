# Before real money moves

Real-money connections are refused in code by `assertMayExecute` in `apps/api/src/payments/provider.ts`. No setting turns this off. It changes only through a reviewed code change, for one named connection, once every line below is true for it. Nothing is ticked today.

- [ ] The provider has given us API access in writing, and its terms allow this use
- [ ] The adapter is built from the provider's own documentation, and tested in its sandbox
- [ ] Every outcome has been rehearsed there: paid, refused, slow, and no answer
- [ ] Reconciliation has been compared with a real statement from the provider
- [ ] Whoever runs it knows which laws apply, and has written that down
- [ ] Recipients are screened where the law requires it, and an unavailable screening service blocks the payment
- [ ] Someone independent has reviewed the security, and serious findings are fixed
- [ ] Alerts reach a person when an outcome is unknown or a security event is critical: `ALERT_URL` is set and tested, and an outside service watches `/health/ready`
- [ ] Backups run automatically, and a restore has been practised with realistic data
- [ ] Low limits are set, and two people must approve
- [ ] For Bitcoin: we read the network from at least one server of our own, and the owner signs on a hardware device with its own screen
- [ ] A named person is responsible, and knows how to freeze everything
- [ ] The first payment is tiny, and goes to an account we control
