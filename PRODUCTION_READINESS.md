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

# Before a real bank account is read

Reading moves no money, but it brings real people's transactions into SOLVEN. Today only a test bank can be connected, and the database refuses anything else. That changes only through a reviewed migration and code change, once every line is true:

- [ ] The bank's terms allow this use, and the account holder has agreed to it
- [ ] The keys can only read, and SOLVEN refuses keys that could also pay
- [ ] The reader has been tried against the bank's test service for several weeks, and its results compared with a statement from the bank
- [ ] Someone independent has reviewed the security, and serious findings are fixed
- [ ] Whoever runs it knows which privacy law applies, how long lines are kept, and how to delete a person's data
- [ ] Backups are encrypted, because they now hold real transactions
