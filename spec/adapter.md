# `read-adapter/0`: how a reader plugs in

A reader for a network is an **adapter**: a folder with a manifest and a program. Every adapter takes the same request
and gives the same answer, whatever language it is written in, so whatever runs readers (the front door in
[core/](../core), a hosted service, an auditor's tool) runs every network the same way and checks every answer the same
way. A network is added by adding its adapter; an adapter is accepted by passing the shared test (below).

## The manifest: `adapter.json`

```json
{
  "version": "read-adapter/0",
  "name": "zama",
  "release": "0.2.0",
  "family": "decrypt",
  "methods": {
    "zama-acl-delegation": { "scope": "account", "revocable": "network", "material": true }
  },
  "networks": ["eip155:1", "eip155:8453", "eip155:11155111"],
  "history": "full",
  "positions": "block",
  "actions": ["read"],
  "settings": {
    "relayer": { "required": false, "meaning": "the relayer that answers decryption requests; Zama's own by default" }
  },
  "requires": { "node": ">=20" },
  "run": ["npx", "--no-install", "tsx", "src/adapter.ts"]
}
```

| field | meaning |
|---|---|
| `name`, `release` | the adapter's name, unique among adapters, and its own version |
| `family`, `methods` | the family, and each grant method it reads ([grant](grant.md)) with its scope (`account` or `asset`), its revocation, whether it needs material, (`statement`) whether it needs the account's signed [statement](grant.md#the-statement), and (`receive`) what can tell one payment from another, an `address` or a `note` ([payment-request.md](payment-request.md)), and (`proves`) what a [proof](proof.md) left by a read of it can show: `movements`, and less where it can ([summary](summary.md)). A grant for the method must state the same; and (`family`) the family of a method that is not the adapter's own, (`fees`) whether it can list the network fees |
| `networks` | the networks it reads, as CAIP-2, or a namespace with `*` (`eip155:*`) when it reads any chain of one |
| `history` | `full`: any past period the network keeps. `retained`: only as far back as the endpoint keeps (some nodes keep days); older periods need an archive endpoint. `watch`: nothing it did not watch as it happened (below) |
| `positions` | the unit of the network's positions (`block`, `slot`, `ledger`, `offset`), for requests that narrow by position |
| `actions` | what it answers: `read` always; `check` (is the grant live?) and `watch` where it can; `sync` where its reads replay a public history that can be kept ([history.md](history.md)); `receive` where a payment can be told from others ([payment-request.md](payment-request.md)); `confirm` where its reads leave a [proof](proof.md) |
| `endpoints` | `1` where it asks one endpoint only: a participant of one's own, or a network that has no other. Two unless it says so. The front door refuses it a second, which it would leave unasked |
| `settings` | the settings it understands beyond the grant, each with whether it is required and what it means |
| `requires` | what it needs to run, such as a minimum Node version |
| `run` | the command, run in the adapter's folder |

## The request

The program reads one request from its standard input:

```json
{
  "version": "read-request/0",
  "action": "read",
  "grant": { "version": "read-grant/0", "…": "…" },
  "material": "/path/to/the/material",
  "period": { "from": "2026-12-01T00:00:00Z", "until": "2027-01-01T00:00:00Z" },
  "positions": { "first": "7231000", "last": "7240000" },
  "endpoints": ["https://node-a.example", "https://node-b.example"],
  "settings": {},
  "state": "/path/to/a/folder"
}
```

| field | meaning |
|---|---|
| `action` | `read`, or `check` or `watch` where the manifest lists them |
| `grant` | the grant, whole |
| `material` | the path of the file holding the grant's material; `null` for methods without one. Never the material itself |
| `period` | the time to read, `from` included, `until` excluded, already within the grant's |
| `positions` | optional: the first and last position to read, in the manifest's unit, narrowing the period further |
| `endpoints` | the network's endpoints. With two, every question is put to both, and the read is refused where they do not give the same answer (rule 3); a service of the network's own that opens amounts (a relayer, a key server) is asked once, and the balances hold it to what it says |
| `settings` | values for the manifest's settings |
| `state` | a folder the adapter may keep between runs, for what rule 6 below allows; absent unless whatever runs the adapter gives one |
| `references` | invoices whose own addresses are the account's too, for a method paid by `address`; absent otherwise |
| `prove` | where a [proof](proof.md) of the read is wanted as well: what it is to show, one of those the method `proves`: `"movements"`, or less (`"totals"`, `"balances"`, `{"at_least": "50000"}`: [summary](summary.md)). Absent otherwise. It comes back as the result's `proof` |
| `fees` | `true` where the network fees are wanted as well, of a method that lists them (`fees` in the manifest); absent otherwise |

## The result

The program writes one result to its standard output and exits with 0:

```json
{
  "version": "read-result/0",
  "adapter": { "name": "zama", "release": "0.2.0" },
  "movements": [ { "version": "movement/2", "…": "…" } ],
  "balances": [ { "account": "<CAIP-10>", "asset": "<CAIP-19>", "opening": "1000.000000", "closing": "700.000000" } ],
  "covered": { "from": "2026-12-01T00:00:00Z", "until": "2027-01-01T00:00:00Z", "first": "7231000", "last": "7240000" },
  "notes": ["Two transfers in block 7233100 were confirmed together by the balance step."]
}
```

| field | meaning |
|---|---|
| `movements` | every movement in the period, in order, as [movement/2](movement.md) |
| `balances` | where the network lets the reader read them: each account and asset's balance where the period begins and where it ends |
| `covered` | the time, and the positions, the read actually covered. Less than the period asked for is stated here, never hidden: a read the network's own present cuts short (a month still running) just ends there; a read stopped for any other reason, such as access that ended, says why in `stopped`. The newest positions may not be final yet: where the network tells which are, `final` is the time of the last one it will not undo, and a read that reaches past it is read again once the rest is (a reader that reads only what is final has nothing to say). No movement lies outside `covered` |
| `notes` | anything a person checking the read should know, in sentences |
| `problems` | what the adapter itself found wrong, in sentences: an account it could not read among several, a balance it could not confirm. They are problems of the read, as a failed check is |
| `fees` | where they were asked for, and only then: the fees of the transactions the account made in the period, where the network takes them in another coin than what is read, as `{ "time_utc", "transaction", "asset", "amount" }`, each transaction once. They move nothing of what is read, and nobody here says what they were worth. A fee taken in the asset itself is a movement |

For `check`, the result carries `check` instead of `movements`: `{ "live": true, "until": "<time or null>", "how": "<how it was checked>" }`.

When the read cannot be done, the program still writes a result, with `error` instead, and exits with a code other
than 0:

```json
{ "version": "read-result/0", "error": { "code": "material-refused", "message": "this viewing key is not the account's" } }
```

| code | meaning |
|---|---|
| `method-unsupported` | the adapter does not read this method, or this network |
| `material-refused` | the material is missing, is not what the grant names, can sign or spend, or does not open the account |
| `access-refused` | the network refuses the reader: the access was removed, has expired, or was never given |
| `period-unavailable` | the period cannot be read: before what the endpoint keeps, outside what a watch saw, or with more in it than one answer holds |
| `endpoint-failed` | the endpoints did not answer, answered inconsistently, or would not give a range whole |
| `request-invalid` | the request does not follow this specification |
| `internal` | anything else |

## What an adapter does

1. It gives only what is within the grant: its period, its account or its assets. Where it must replay an account's
   earlier history to know the period's opening balance and what the period spent, it replays all of it, whenever the
   grant began, and gives none of it: a replay that begins late books a payment out of earlier money as something else.
2. It reads the whole period or says what it covered. A range an endpoint refuses is split and asked again; what still
   cannot be read fails the read with `endpoint-failed`. Nothing is skipped quietly.
3. It confirms every amount twice where the network allows, and states `checks` in the vocabulary of
   [movement/2](movement.md#checks). Two reads of an amount say nothing of a payment that an endpoint left out: where a request gives two
   endpoints, each is asked everything the other is, and an answer they do not share is none. One that is only behind is asked again;
   after that the read fails with `endpoint-failed`, naming both. With one endpoint, what the books rest on is its word: a payment it
   leaves out of a token's whole list, the time of a block, a token's decimals.
4. It reports balances where the network lets it, so that the movements can be tied to them.
5. It writes nothing secret anywhere: not in the result, not in its log (standard error, shown to whoever runs the
   read), not in files. It does not keep the material after the run. It opens the material once: a host that holds it in memory
   hands it over by a named pipe, which gives it to whoever opens it first.
6. It keeps nothing between runs except in `state`, and there only two things: for `watch`, its journals; for a read
   that must replay a whole contract or pool, the public history it fetched, so that the next read fetches only what is
   new. That history is what anyone can fetch, for the whole contract and never for one account (so it does not show
   whose account was read), only where the network calls it final, and never anything decrypted. On every load its last block is
   checked against the network, and all of it is fetched again when that does not hold. Whoever can write to the folder can
   change what is in it: it is kept as the program itself is. [history.md](history.md) gives its file, and the request
   (`sync`) that brings it up to date with no grant and no key.
7. Where its method needs a [statement](grant.md#the-statement), it checks that the account signed it before it reads.

Secrets an endpoint needs (an API key) come in the endpoint's address or in the environment, never in `settings` or the
material. Of an endpoint's address nothing but its host is ever written: the front door cuts the rest out of every line an adapter logs
and every error it gives, whoever worded them. A provider that puts a key in the name of the host itself cannot be used without showing
it.

## What the front door checks

Whatever runs adapters checks every request and every answer the same way:

- **Before the read:** the grant against its schema; the method, its family, scope and revocation, and the network
  against the manifest; the period within the grant's; the material's SHA-256 against `material.fingerprint`; a statement
  where the method needs one.
- **After the read:** the result against its schema; every movement within the grant (its `grant`, its account or
  asset, its time within the period), and in order; every balance within the grant, stated once; every amount on the side its kind is of (in
  positive, out negative); `checks` from the vocabulary, and the first three recomputed from `reads`; the
  balances against the movements (opening plus movements equals closing, for each account and asset, through every
  `balance_after` that is stated; an amount that could not be read is a problem of its own, and the sum goes on from the next balance
  stated); the material in neither the answer nor the log; every movement within what the read says it `covered`, and that
  against the period asked, where the grant allows less than was asked too: a read `stopped` short is always a problem, and one that ends before the period does
  without a reason is a problem unless the period has not ended yet.

What it cannot know is what an adapter does not say: movements left out that come to nothing together leave every balance as it was, and who
paid, when and in which transaction is the adapter's word. That an adapter leaves nothing out is what its own cases are for (below). And
where money is notes that only their owner can open (Railgun, Hinkal, Aleo, Aztec), nothing on the network states a balance: it is made from
the notes the adapter knows how to open, and one of a new kind would be in neither it nor the movements.

It then writes the books (`ledger.csv`, `movements.json`) and a receipt of the read, `read.json`:

```json
{
  "version": "read-receipt/0",
  "grant": "urn:uuid:…",
  "adapter": { "name": "zama", "release": "0.2.0" },
  "period": { "from": "…", "until": "…" },
  "covered": { "from": "…", "until": "…", "first": "…", "last": "…" },
  "endpoints": ["node-a.example", "node-b.example"],
  "read_at": "2027-01-01T02:00:00Z",
  "movements": 32,
  "problems": [],
  "notes": [],
  "files": { "ledger.csv": "sha256:…", "movements.json": "sha256:…" }
}
```

`endpoints` names hosts only, never a full address that may carry a key. `problems` lists every movement whose checks
are a problem, every failed check above, and any shortfall in `covered` for a period already over; `notes` carries the
adapter's notes, and says so when the period has not ended yet, or a movement is in a block the network can still undo. The receipt
is written last: books are made only from a folder that has one, and whose files are the ones it names.

## Networks that must be watched

Some networks keep no history a reader may ask for: MagicBlock's private network answers only for the present. Their
adapters list `watch`: run with `action: "watch"`, the adapter watches until it is stopped, writing journals of what it
saw into `state`. A `read` then builds the period from those journals, and covers only what was watched.

## The shared test

An adapter is accepted when it passes the shared test, run by the front door exactly as a read is run. Each adapter
brings cases, made by its own test scenario on a test network, in `conformance-case/0` files:

```json
{
  "version": "conformance-case/0",
  "adapter": "zama",
  "cases": [
    { "name": "the month", "request": { "…": "…" }, "expect": { "movements": [["public to private", "1000.000000"]], "closing": "700.000000" } },
    { "name": "another account's key", "request": { "…": "…" }, "expect": { "error": "material-refused" } },
    { "name": "access removed", "request": { "…": "…" }, "expect": { "error": "access-refused" } }
  ]
}
```

An endpoint written `env:NAME` is the environment's `NAME`, read when the case runs, so that an address with a key in it is never kept
in a case file. Every case is run through the front door, so every check above applies, and its expectations are then compared:
`movements` (each as its movement and amount, in order), `closing` (the one balance's closing), `balances` (how many
balances the read states: a balance the reader cannot know is not stated), `fees` (the amount of each, in order), `references` (each movement's, in order, empty for
none), `problems` (how many), `error` (its code). A
conformant adapter brings at least:

- a month with money in and money out;
- a read with material that is not the grant's (`material-refused`);
- for a `network` method, a read after access was removed (`access-refused`);
- for a `forward` method, a read of what came after access was removed, which finds none of it.

Every good read is also made in two halves, cut at moments of its own payments and after the last of them (`core/test/halves.ts`): together
they must be the whole. A month is read while payments go on after it, and a reader tried only up to the present has not shown that it can.

Every good read of one account with a method that `proves` is then read again by its [proof](proof.md), with no material, and must give
the same books; and again with the proof changed in several places, which must never give others. Whatever less the method proves
([summary](summary.md)) is asked for and tried in the same way. The runs fail too where an adapter, or
anything it is built on, contacts a host that is not one of its endpoints or the network's own service.
