# `movement/2`: one movement, and how it was read

A movement is one row of an account's ledger: money in, money out, or a move between the owner's own balances. Version 1
is the `ledger.csv` row in [FORMAT.md](../FORMAT.md). Version 2 keeps every version 1 column, unchanged, and adds the
names the rest of this specification uses and a receipt of the read.

```json
{
  "version": "movement/2",
  "network": "eip155:11155111",
  "rail": "zama",
  "family": "decrypt",
  "account": "eip155:11155111:0x…",
  "asset": "eip155:11155111/erc7984:0x…",
  "time_utc": "2026-12-04T10:21:12Z",
  "block": "7231450",
  "transaction": "0x…",
  "movement": "paid",
  "visibility": "private",
  "party": "Contractor",
  "amount": "-2400.000000",
  "balance_after": "12600.000000",
  "matched": "-",
  "grant": "urn:uuid:…",
  "reads": [
    { "what": "transfer amount", "how": "decrypted under the grant", "amount": "-2400.000000", "source": "node A" },
    { "what": "balance step", "how": "decrypted under the grant", "amount": "-2400.000000", "source": "node B" }
  ],
  "checks": "two reads agree"
}
```

| field | added in 2 | meaning |
|---|---|---|
| `network` | yes | the network, as CAIP-2 |
| `family` | yes | the family of the grant it was read with |
| `asset` | yes | the asset, as CAIP-19. `token` from version 1 remains in the CSV form |
| `account` | changed | the account the movement belongs to, as CAIP-10 (on an asset-wide read, each movement's own). The CSV form keeps the bare address in `account` and adds `account_id` |
| `block` | changed | the movement's position on the network in the network's own unit: a block, slot, ledger or offset. For a balance watched rather than read from history, the position at which the change was seen |
| `party` | changed | the other side: a name or an address; empty for a move between the owner's own balances or a public mint or burn; `hidden` where the network shows the reader no other side |
| `reference` | yes, optional | what says which payment it is: the note it carries, as the payer wrote it (one line, 200 characters at most), or the invoice whose own address it was paid to ([payment-request.md](payment-request.md)) |
| `via` | yes, optional | the address the movement touched, as CAIP-10, where it is not the account itself: one of the owner's one-time stealth addresses, a smart account derived for the owner |

`movement` is one of `funded`, `paid`, `received`, `public to private`, `private to public`, `to own account`,
`from own account`, `fee` and `opening`, as in version 1. An `opening` record is a balance, not a movement: it states
what the account held where the read begins, its `amount` is that balance, and it is never added to the movements.

## Rules

1. Amounts are decimal strings in the asset's own units, never floats, with no zero before them that is not needed. Money in
   (`funded`, `received`, `public to private`, `from own account`) is positive, money out (`paid`, `private to public`, `to own
   account`, `fee`) negative; the front door refuses one that is not.
2. Two reads. Every amount is confirmed from two independent places where the network allows, as each reader's README
   describes. Where the network allows only one, the movement says why (below). A movement whose reads disagree, or that
   could not be read, is listed, never booked silently.
3. `reads[].source` names where a read came from (an operator, an endpoint), so that two reads from one source are not
   counted as two.
4. A read `"of": "total"` is not of this amount alone, but of a sum it is part of: the step of a balance that moved several times
   in one block, or an account's whole balance set against all its movements. Two wrong amounts can add up to a right total, so it
   confirms an amount read once and is never counted as a second read of it.
5. Nothing in a movement is secret beyond what the grant allowed: no key, no material, no other account's data.

## `checks`

`checks` is exactly one of these. Whatever runs readers recomputes the first three from `reads` and rejects a movement
whose `checks` does not match them.

| checks | when |
|---|---|
| `two reads agree` | two or more reads, equal amounts, from at least two sources |
| `two reads agree (one source)` | two or more reads, equal amounts, all from one source |
| `one read, and the total agrees` | one read of this amount, and a total it is part of that comes out right with it: a read marked `"of": "total"` |
| `opening balance` | an `opening` record |
| `ONE READ ONLY: <why>` | the network allows one read of this amount; `<why>` says what is missing, in a sentence |
| `TWO READS DISAGREE: <the reads>` | the reads gave different amounts |
| `COULD NOT READ: <what>` | an amount, or one of its reads, could not be read or decrypted; `reads` then holds those that were, if any |
| `COULD NOT CONFIRM: <what>` | it was read, but a confirmation the reader relies on failed, such as a closing balance that does not tie out |
| `NOT SEEN IN THE BALANCE: <what>` | a movement read from the network that no change in the account's balance accounts for |

The last four are problems: whatever runs readers reports them and never books them as confirmed.

## The CSV form

`ledger.csv` version 2 is version 1 with seven columns added at the end:

    rail,token,account,time_utc,block,transaction,movement,visibility,party,amount,balance_after,matched,checks,network,family,asset,account_id,grant,reads,reference

`reads` in CSV is the reads joined by ` | `, each written `what: amount (how, source)`. In the CSV form, `account` is the
bare address the movement touched (`via` where there is one) and `account_id` the account it belongs to. A `reference` that a
spreadsheet would take for a formula has a `'` before it. Software that
reads version 1 reads version 2 unchanged by ignoring the extra columns.
