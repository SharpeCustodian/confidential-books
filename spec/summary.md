# `read-summary/0`: less than every movement

A bank needs to know what was held. A tax office needs what came in and what went out. A landlord needs to know that there is
enough. None of them has any business seeing each payment, and who it was with. An [access](access.md) can therefore be given to
less than every movement, and the [view](view.md) made under it holds that and nothing more.

| `shows` | what the view holds | for instance |
|---|---|---|
| absent | every movement in the scope | an auditor |
| `"totals"` | of each kind of movement, how many there were and what they come to; what was held before and after | a tax return |
| `"balances"` | what was held at the beginning of the period and at its end | the balance confirmation an auditor asks a bank for |
| `{"at_least": "50000"}` | that at the end of the period at least so much was held, and not how much | a counterparty, on the day of a deal |
| `{"never_below": "50000"}` | that at no moment of the period was less than so much held, and not how much | a lender, a landlord |

```
cbooks give --holder acme/ --grant <id> --to "The bank" --expires 2027-06-30 --month 2026-12 --shows balances
cbooks give --holder acme/ --grant <id> --to "The landlord" --expires 2027-01-31 --month 2026-12 --asset <id> --never-below 50000
```

`at_least` is true of one moment, the end of the period, and says nothing of any other: money borrowed for a day shows as well as
money kept all year. Whoever relies on it should choose the moment, or ask for `never_below`, which is of the whole period. Neither
says whose money it was.

## The file

`summary.json` stands in the view where the ledger would, under the same seal:

```json
{
  "version": "read-summary/0",
  "grant": "urn:uuid:…",
  "shows": "totals",
  "adapter": { "name": "solana", "release": "0.5.0" },
  "covered": { "from": "2026-12-01T00:00:00Z", "until": "2027-01-01T00:00:00Z" },
  "endpoints": ["node-a.example"],
  "read_at": "2027-01-03T08:00:00Z",
  "lines": [{
    "account": "<CAIP-10>", "asset": "<CAIP-19>",
    "opening": "0.000000", "closing": "88358.810000",
    "totals": [
      { "movement": "paid", "count": 4, "amount": "-7875.750000" },
      { "movement": "private to public", "count": 1, "amount": "-5000.000000" },
      { "movement": "public to private", "count": 1, "amount": "100000.000000" },
      { "movement": "received", "count": 1, "amount": "1234.560000" }
    ]
  }]
}
```

A line is one account in one asset. `movement` is one of the [kinds](movement.md), and amounts are signed as movements are, so a
line's `opening` and its totals make its `closing`. Where the network gives no balance, totals stand without one. A line of
`balances` has only `opening` and `closing`, and one of `at_least` or `never_below` only that. For `never_below` what was held is
looked at before the period's first movement and after each of them, in the order the books have them.

## Rules

1. **Only out of a read without a problem.** A summary has no room to say that a payment could not be read. Where the read has
   anything wrong with it, no summary is made, and the holder is told why.
2. **What is held back is not hinted at.** The view has no ledger, no receipt and none of the read's notes. The log says that a
   summary was given, not what was in it. An amount that was not held is refused without saying how much was.
3. **A count is shown with every total.** On most networks anyone can count an account's payments; where they cannot, the totals
   tell them.

## Checking one

`cbooks verify --view DIR --signer sha256:…` checks the seal, that the summary is what the view says it shows and within its scope,
and that each line adds up. With an `--endpoint`, the summary is checked against the network by its [proof](proof.md), which is of
the summary alone: it opens no payment and, for `at_least` and `never_below`, no balance.

| | `balances` | `totals` | `at_least`, `never_below` |
|---|---|---|---|
| Solana | proven | proven | proven |
| Zama, Inco, Fhenix, Stellar, eERC with the owner's key | proven | the balances proven, whose difference the totals must make up; each total sealed by the holder | sealed by the holder |
| every other network | sealed by the holder | sealed by the holder | sealed by the holder |

Solana proves them all because its encrypted amounts can be added up by anyone, so that only the sum has to be opened, and because
it brings its own proof that a number is not below zero. On the others a total would take opening every payment in it, which is what
it is there to avoid.
