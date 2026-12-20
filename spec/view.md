# `read-view/0`: what an auditor receives

An auditor, an accountant or a tax authority needs to see some of an account's movements: a quarter, one asset. They receive
a view: those movements, sealed by whoever holds the grant, under the [access](access.md) it gave them. They never receive the grant's
material, so a view cannot be used to read anything outside it (principle 2 in the [README](README.md)).

A view is a folder. This is one of every movement; one that shows less holds a [summary](summary.md) in place of the ledger, the
balances and the receipt:

| file | what it holds |
|---|---|
| `view.json` | the manifest, below |
| `ledger.csv`, `movements.json` | the movements in scope, as [movement/2](movement.md#the-csv-form) in both forms; nothing outside the scope |
| `balances.json` | where the network gives them: each account and asset's balance where the view begins and where it ends |
| `read.json` | the [receipt](adapter.md#what-the-front-door-checks) of the read it was made from: what was covered, and every problem found |
| `proof.json` | where the network allows it: a [proof](proof.md), with which the recipient reads the same from the network, without a key |
| `seal.json` and the seal's files | a `cbooks-seal/1` seal ([seal/](../seal)) over every file above, made by the holder |

```json
{
  "version": "read-view/0",
  "id": "urn:uuid:…",
  "grant": "urn:uuid:…",
  "access": "urn:uuid:…",
  "account": "<CAIP-10>",
  "assets": ["<CAIP-19>"],
  "from": "2026-07-01T00:00:00Z",
  "until": "2026-10-01T00:00:00Z",
  "for": "Auditor LLP",
  "holder": "Acme Pty Ltd",
  "issued_at": "2026-10-03T08:00:00Z",
  "reissue_until": "2027-06-30T00:00:00Z",
  "log": { "holder": "urn:uuid:…", "entry": 3, "sha256": "sha256:…" }
}
```

| field | meaning |
|---|---|
| `grant` | the grant the movements were read with |
| `access` | the access it was made under |
| `account`, `assets`, `from`, `until` | the scope: equal to the access's or narrower, never wider. No `account`: every account on the assets |
| `shows` | where the access is to less than every movement: what ([summary](summary.md)) |
| `for` | who the view was made for |
| `holder` | who made and sealed it |
| `reissue_until` | until when the holder will make further views under this access: when it expires |
| `log` | which entry of the holder's [log](access.md#the-holders-log) this view is, and that entry's hash |

## Rules

1. A view's scope is never wider than its access's, nor that than its grant's.
2. A view holds movements, never material: no key, no reader key, nothing that reads.
3. The seal proves the files are exactly the ones its key was used on. Anyone can seal a folder with a key of their own, so the
   recipient asks the holder once, some other way than beside a view, which key is theirs. Whether the files are true to the
   network is checked with the [proof](proof.md) in the view, where there is one; and elsewhere as any close is: by rebuilding
   them with read access, or by a second view from an independent holder.
4. **A view cannot be recalled.** Once given, it is a document. What can be withdrawn is the holder's willingness to make
   more, and that is what `reissue_until` states. Read access that must end on a date ends on a date only where the
   network enforces it (`revocable: network`); everywhere else it ends because the auditor never held it.

## Checking one

`cbooks verify --view DIR --signer sha256:…` needs nothing of the holder's. It checks the seal and whose it is, that nothing
else is in the folder, that every movement and balance is within the scope the view states, in order and as its own reads say, that the balances are what the
movements make, that the two forms of the ledger are the same, and that the receipt names every problem in them. Anyone can seal a
folder with a key of their own: without `--signer` it says whose key it was, that this is not yet checked, and ends with 2, not 0.

With `--endpoint URL`, an endpoint of the recipient's own, it also reads the network again by the view's [proof](proof.md), and says
whether every movement and balance is the network's, and whether any is missing.
