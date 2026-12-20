# `read-access/0`: letting someone see some of it

A [grant](grant.md) lets a reader read an account. The material behind it (a key, a reader's own key) is kept by one
**holder**: the owner, or a service the owner chose. Anyone else who has to see the books, such as an auditor, gets an
**access** from the holder: a statement of whose movements they may see, in what, over which period, and until when. Under it
the holder makes them [views](view.md). They never receive the material, so ending an access ends what they can learn, even on
a network where nothing can take a viewing key back.

```json
{
  "version": "read-access/0",
  "id": "urn:uuid:…",
  "grant": "urn:uuid:…",
  "to": "Auditor LLP",
  "account": "<CAIP-10>",
  "assets": ["<CAIP-19>"],
  "from": "2026-07-01T00:00:00Z",
  "until": "2026-10-01T00:00:00Z",
  "expires": "2027-06-30T00:00:00Z",
  "given_at": "2026-10-02T08:00:00Z"
}
```

| field | required | meaning |
|---|---|---|
| `grant` | yes | the grant whose reads it shows |
| `to` | yes | who it is for, in words: they appear on every view |
| `account`, `assets` | no | what may be seen. Absent: all that the grant reads |
| `from`, `until` | `until` no | the movements that may be seen: `from` included, `until` excluded. `until` absent: as they happen |
| `shows` | no | less than every movement: totals, balances, or that at least so much was held, at the end or all along ([summary](summary.md)). Absent: every movement |
| `expires` | yes | when the access itself ends, whatever period it shows |

## Rules

1. **Never wider than its grant**: in account, assets or period. What is asked for beyond an access is refused, not cut down to
   it, so that nobody takes a part for the whole.
2. **Every access ends.** `expires` is required. An access can be withdrawn before then, and ends when its grant is dropped. One
   that ended does not come back: it is given again.
3. **It is checked when it is used**, and once more before a view is handed over: an access withdrawn while its view was being
   read shows nothing.
4. **Only what may be seen is read.** The grant is narrowed to what was asked before the reader gets it. A grant its account
   signed ([the statement](grant.md#the-statement)) holds only as it was signed: it is read whole, cut afterwards, and whatever
   the reader says about the rest is held back and said to be.
5. **What was given cannot be recalled.** Withdrawing an access stops the next view and takes back none
   ([view](view.md#rules), rule 4).

## The holder's log

`access-log/0` is what happened, in the order it did: one JSON value a line, each naming the SHA-256 of the line before it.

```
{"version":"access-log/0","holder":"urn:uuid:…","name":"Acme Pty Ltd","signer":"sha256:…","at":"2026-12-01T09:00:00Z"}
{"n":1,"at":"…","did":"held","grant":{"version":"read-grant/0","…":"…"},"endpoints":["node-a.example"],"before":"sha256:…"}
{"n":2,"at":"…","did":"given","access":{"version":"read-access/0","…":"…"},"before":"sha256:…"}
{"n":3,"at":"…","did":"viewed","access":"urn:uuid:…","view":"urn:uuid:…","from":"…","until":"…","movements":32,"ledger":"sha256:…","before":"sha256:…"}
{"n":4,"at":"…","did":"refused","access":"urn:uuid:…","why":"access-refused: this access does not show that: it ends on 2026-10-01T00:00:00Z","before":"sha256:…"}
{"n":5,"at":"…","did":"withdrawn","access":"urn:uuid:…","why":"engagement over","before":"sha256:…"}
{"n":6,"at":"…","did":"dropped","grant":"urn:uuid:…","before":"sha256:…"}
```

- It is the only record of who may see what: that is worked out from it, so an access cannot be there without its entry.
- A view is logged before it is handed over, and carries the hash of its own entry. Whoever has the view can show that the log
  was changed, or cut short, since. A holder could write a whole new log for somebody who has no view: what is handed out is
  what holds it to its word, up to the last view handed out: the entries after that one are held by nothing outside the folder.
- It holds no movement, no balance and no key. (What an access to `at_least` or `never_below` so much names is a line someone asked for, not what
  was held.) A view that shows a summary is logged with the summary's hash in place of the ledger's and its count. `signer` is the SHA-256 of the key the holder seals its views with.
- A last line that was never finished did not happen, and is dropped.

## What a holder keeps

The material, the endpoints (an address may carry a key) and the settings of each grant, encrypted (AES-256-GCM), each bound to
its holder and its grant. The key that opens them, and those that seal views, are kept apart from that folder: in a folder of
their own, or in a key service. Dropping a grant deletes what opens it here; what else can read the account still can, which
the grant's `revocable` says.

## Copies, and what comes back with them

- **The holder's folder and its keys** are copied apart from each other, as they are kept: each is of no use to whoever finds one of them, and
  nothing comes back without both. A copy can be taken at any moment: a last line of the log that was cut off in it did not happen.
- **An older copy of the folder is an older holder.** What was held, given and withdrawn since is not in it, so an access that was withdrawn
  since shows again: after restoring one, withdraw it again. Views handed out since say themselves that the log does not hold them
  (`cbooks log --view`).
- **Without the keys** nothing held here opens, and no view is sealed as before: hold the grants again under new keys, and tell everyone
  who checks views which key is now yours, as the first time.
- **Reads, books and kept public history** need no copy: they are made again from the network, where it keeps its past. What an adapter that
  `watch`es saw (its journals in `state`) is nowhere else, and cannot be made again: that is what to copy first.
