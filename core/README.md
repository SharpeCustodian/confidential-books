# core: the front door

Every reader in this repository is an adapter ([spec/adapter.md](../spec/adapter.md)): a folder with an
`adapter.json` and a program that takes one request and gives one result. `cbooks` is the front door to all of them. It
finds the adapter for a grant, checks the request, runs the adapter, checks the answer, and writes the books with a
receipt of the read.

    npm ci
    npx tsx cbooks.ts adapters
    npx tsx cbooks.ts read --grant grant.json --material reader.key --month 2026-12 \
        --endpoint https://node-a.example --endpoint https://node-b.example --out books/

| command | what it does |
|---|---|
| `adapters` | lists the adapters found, the methods each reads, and on which networks |
| `read` | reads a grant for a period (`--month YYYY-MM`, or `--from` and `--until`, UTC; narrowed further with `--first` and `--last` positions) and writes `ledger.csv`, `movements.json`, `balances.json` where the network gives balances, and `read.json`, the receipt; with `--fees`, for a method that lists them, the network fees in `fees.csv` as well |
| `check` | asks the adapter whether the grant is still live, where it can tell |
| `watch` | runs an adapter that must watch its network (`--state DIR` keeps its journals) until stopped |
| `follow` | keeps the public history that reads replay up to date (`--sources follow.json --state DIR`), again and again until stopped, or `--once` ([below](#following-the-networks)) |
| `request`, `invoices` | how one invoice is to be paid, and which were ([below](#being-paid-for-an-invoice)) |
| `hold`, `give`, `access`, `view`, `withdraw`, `drop`, `log` | keeps grants, and lets others see some of what they read ([below](#letting-someone-see-some-of-it)) |
| `verify` | for whoever receives a view: is it whole, and is it what it says |
| `statement` | prints what the account signs, for a grant whose method needs its [statement](../spec/grant.md#the-statement) |
| `books` | makes a read's books for an accounting system (below) |
| `conform` | the shared test: runs an adapter's `conformance-case/0` file through this door and compares each case |

`--set name=value` passes the adapter's settings; with a second `--endpoint`, another operator's, every question is put to both, and
books are made only of what both say: a payment that one of them leaves out is found out by the other (Canton and MagicBlock are read
from one, and refuse a second). `--state DIR`
keeps the public history a replaying reader fetched, so that its next read fetches only what is new. `--timeout MINUTES`
(60) ends a read that does not answer. An option the command does not have is refused. Adapters
are found in this repository's folders, in each `--adapters DIR`, and in `CBOOKS_ADAPTERS` (folders joined with `:`).

Exit codes: `0` read and confirmed; `2` read, with problems (reads that disagree, books that do not tie out, a past
period not covered whole), each printed and kept in the receipt; `1` not read (a refused request, the adapter's own
refusal, or an answer that broke the contract).

## What the door checks

Before running anything:
- the grant against its schema;
- the method, its family, scope and revocation against the adapter's manifest, and the network;
- the period within the grant's;
- the material's SHA-256 against the grant's fingerprint;
- the account's signed statement is there, where the method needs one (its adapter checks who signed);
- the settings the adapter needs and has.

After the adapter answers:
- the answer against its schema;
- every movement within the grant (its grant, its account or asset, its time within the period), and in order;
- every balance within the grant, stated once, and none below zero;
- every amount on the side its kind is of: money in is positive, money out negative;
- `checks` from the fixed vocabulary, with the agreeing forms recomputed from the reads;
- opening plus movements against closing, per account and asset, through every balance stated after a movement;
- what was covered against what was asked;
- every movement within what the read says it covered;
- and that nothing secret in the material appears in the answer or the adapter's log, as written, in hex or in decimal.

Where a holder keeps the material sealed, it is opened in memory and handed to the adapter by a named pipe: it is never in a file.

A key in an endpoint's address is cut from the log and from every message.

An answer that breaks the contract is refused whole; it is never half-used.

## The files

| file | what it is |
|---|---|
| `cbooks.ts` | the command |
| `door.ts` | the checks, the running, the books and the receipt; what any host that runs readers can reuse |
| `adapter.ts` | what adapters written in TypeScript share: `serve` (one request in, one result out, errors with their codes), settings and material, asking a busy endpoint again, failures worded without keys, and turning a period into a network's positions |
| `endpoint.ts` | an EVM endpoint as a reader uses it: each question asked again while the endpoint is busy, and less often each time it begins to refuse, for as long as it asks to be left alone, each failure named for what it is (a contract that refuses, a past state no longer kept, an endpoint that fails), and never taken for an answer. Of two, each is asked what the other is, and they must agree |
| `evm.ts` | what adapters on EVM chains share: logs in pages the endpoint accepts, a period as blocks, and the check of an account's signed statement |
| `ledger.ts` | how books are made from what a reader opened: moves confirmed by the steps in the account's balance, the two sides of a transfer, and a period cut from a whole history |
| `requests.ts` | which payment was for which invoice ([spec/payment-request.md](../spec/payment-request.md)) |
| `books.ts` | from a read to an accounting system: names, the plan, the journal, camt.053 and OFX |
| `history.ts` | a contract's public logs kept between runs ([spec/history.md](../spec/history.md)), for readers that replay it from its deployment |
| `follow.ts` | keeps a list of such histories up to date |
| `erc7984.ts` | one account on a confidential token whose amounts a service opens (Zama, Fhenix, Inco): asked for together, and each alone where that fails, so that one that does not open costs only itself |
| `holder.ts` | who may see what ([spec/access.md](../spec/access.md)): the grants held, the accesses given, the log |
| `view.ts` | what they receive ([spec/view.md](../spec/view.md)): cutting a read to it, sealing it, checking it, and setting it beside the network ([spec/proof.md](../spec/proof.md)) |
| `summary.ts` | less than every movement ([spec/summary.md](../spec/summary.md)): totals, balances, or that at least so much was held |
| `same-key.ts` | a proof that two public points have one secret key, which some proofs of a read are made of ([spec/proof.md](../spec/proof.md)) |
| `lock.ts` | one process at a time on a file |
| `whole.ts` | a file that is there whole or not at all, whatever stops the program while it writes |
| `rust/` | the same for the readers written in Rust (Aleo, Solana): kept history, and an endpoint's pace |
| `spec.ts` | the spec's shapes, the two-reads check, the statement's text, and the CSV form of the books |

All but `cbooks.ts`, `door.ts`, `follow.ts`, `holder.ts`, `summary.ts` and `view.ts` use Node's own modules only, because each adapter imports them from its own folder.

## Following the networks

On a shielded network nothing public says whose a payment is, so a read replays the whole pool, contract or program from its
beginning. Its first read fetches all of that, which can take hours. `follow` fetches it ahead of time and keeps it current,
so that a read finds it there:

    npx tsx cbooks.ts follow --sources follow.json --state state/ --every 60
    npx tsx cbooks.ts read --grant grant.json … --state state/

```json
{
  "version": "follow/0",
  "sources": [
    { "method": "hinkal-nullifying-key", "network": "eip155:5042002", "endpoints": ["https://rpc.example"] },
    { "method": "aleo-view-key", "network": "aleo:testnet", "asset": "aleo:testnet/program:token%5Fregistry.aleo",
      "endpoints": ["https://node-a.example", "https://node-b.example"] }
  ]
}
```

It follows what Hinkal, Railgun, stealth addresses (ERC-5564, Umbra), eERC's and Solana's auditors, and Aleo read. It needs no
grant and no key: what it keeps ([spec/history.md](../spec/history.md)) is what anyone can fetch, the same for
every account, so one copy serves every grant on the source. Each source goes its own way: one that fails is tried again,
after a longer wait each time it got no further (ten minutes at most), one whose reader says nothing for a quarter of an hour is ended and
tried again, and neither holds up another. `follow-status.json` in the state folder says how each stands: how far it is kept,
how many seconds behind that is, and since when it fails, why, and how far it got. It names endpoints by host only. `--once` brings every
source up to date and ends, with exit code 1 if any failed, for running it from a scheduler.

## Letting someone see some of it

An auditor needs some of the books, for a while, and never a key. Whoever holds the grants gives them access, and makes them
views under it ([spec/access.md](../spec/access.md), [spec/view.md](../spec/view.md)):

    npx tsx cbooks.ts hold --holder acme/ --keys acme-keys/ --name "Acme Pty Ltd" --grant grant.json --material reader.key --endpoint <rpc>
    npx tsx cbooks.ts give --holder acme/ --grant <id> --to "Auditor LLP" --month 2026-12 --asset <id> --expires 2027-06-30
    npx tsx cbooks.ts view --holder acme/ --keys acme-keys/ --access <id> --out for-the-auditor/
    npx tsx cbooks.ts withdraw --holder acme/ --access <id> --why "engagement over"
    npx tsx cbooks.ts log --holder acme/

and the auditor, with the folder alone:

    npx tsx cbooks.ts verify --view for-the-auditor/ --signer sha256:… --endpoint <an endpoint of the auditor's own>

- The first `hold` makes the holder and its keys. The material is kept encrypted in `acme/`; what opens it, and what seals the
  views, is in `acme-keys/`, which must be somewhere else: whoever has both can read what Acme can.
- On Solana, Stellar, Inco, Zama, eERC and Fhenix the view carries a [proof](../spec/proof.md): with an endpoint of their own, and no key, its recipient
  reads the same from the network and is told what is wrong, what is missing, and what is not proven. `--no-proof` leaves it out.
- `give --shows totals`, `--shows balances`, `--at-least 50000` or `--never-below 50000` lets someone see [less than every movement](../spec/summary.md): what
  moved, of each kind together; what was held before and after; or only that so much was held, at
  the end or all along.
- A view is read afresh from the network, so a grant its owner has removed there shows nothing to anyone.
- An id can be given by its first six characters, or more of them. What is asked for beyond an access is refused, and the refusal is in the log.
- What to keep copies of, and what comes back with an older one: [access.md](../spec/access.md#copies-and-what-comes-back-with-them).
- Views are sealed by [seal](../seal): `npm ci` there once, and OpenSSL 3.5 or later (`OPENSSL` names it).

## Being paid for an invoice

    npx tsx cbooks.ts request --grant grant.json --material viewing.key --endpoint <rpc> --invoice INV-1041 --amount 1234.56 --unit USDC \
        --to "Customer Ltd" --due 2027-01-15 --name "Acme Pty Ltd" --keys acme-keys/ --out requests/
    npx tsx cbooks.ts read --grant grant.json … --requests requests/ --out books-dec/
    npx tsx cbooks.ts invoices --read books-dec/ --read books-jan/ --requests requests/ --out standing/
    npx tsx cbooks.ts books --read books-dec/ --requests requests/ --out export/ --currency USD --round 2

- `request` writes two files: the request, which you keep, and the words to send the payer. On ERC-5564 the invoice gets an
  address of its own, which any wallet can pay; on Railgun, Tempo and Canton the payer puts the invoice's number on the payment,
  privately; on Solana too, where anyone can read it; elsewhere the payment is known by its exact amount
  ([spec/payment-request.md](../spec/payment-request.md)).
- **Sign them with `--keys`** (a holder's keys, or a new folder), and send the payer both files. Whoever changes an unsigned
  request on its way can have themselves paid. Tell the payer your key's `sha256:…` once, never beside an invoice; they run
  `cbooks verify --request INV-1041.json --signer sha256:…`, which shows where to pay only if it is yours and unchanged.
- **Give `--requests` to `read`, and to `view`,** where invoices have addresses of their own: no one else knows of them, and a
  read that is not told of one does not see what was paid to it.
- `invoices` says how each stands, over any number of reads, and writes `invoices.csv`. A match by amount alone is called a
  guess, and one that could be either of two is not made.
- `books` puts the invoice's number on the payment: in the ledger and the journal, as the creditor's reference in camt.053 and as
  `REFNUM` in OFX, where an accounting program looks for it.

## Books for an accounting system

    npx tsx cbooks.ts books --read books/ --out export/ --names names.txt --plan plan.txt --currency USD --round 2

`books` takes the folder a read wrote, whatever the network, and writes:

| file | what it is |
|---|---|
| `ledger.csv` | the movements, with the owner's names for its counterparties and the plan line each one matched |
| `journal.csv` | double entry, two lines a movement ([FORMAT.md](../FORMAT.md)); `--chart` (JSON) gives the owner's own account names, and a name for an account there is not is refused |
| `statement.camt053.xml` | a bank statement in ISO 20022's camt.053.001.02, with `--currency` |
| `statement.ofx` | the same statement in OFX 1.0.2, which Xero and QuickBooks import, with `--currency` |

- **Names** are one a line, `alice 0x…`. A **plan** is what the owner meant to happen: `pay alice 2500.00`,
  `receive customer 1234.56`. A payment nobody planned, a planned one never made and one that moved nothing are problems.
- It books only what the read wrote: a folder whose files are not the ones its receipt names, or which has no receipt, is refused, and
  so it is by `invoices`.
- A movement that is not confirmed is refused; `--unconfirmed` books it under that word. One whose amount could not be read
  has its two lines with no amount in them, `AMOUNT NOT READ`, and is named as a problem.
- A token is not a currency: `--currency` is the owner's own decision that one token is one dollar, and no default makes it. A read of
  several tokens takes one for each: `--currency eip155:1/erc20:0x…=USD --currency eip155:1/erc20:0x…=EUR`.
- A month closes in its last second: that is the date of the closing balance, and of what rounding leaves over.
- camt.053 holds five decimals and most tokens have six. Nothing is cut quietly: `--round 2` rounds each amount, keeps the
  exact one in the entry's text, and states what rounding leaves over as an entry of its own, so that opening plus
  entries is closing. Without it, an amount that does not fit refuses the statement. Books that do not add up before any rounding are
  refused with it too: a gap is no rounding.
- An address does not fit a statement's account number (34 characters, 22 in OFX): the number is a fingerprint of the
  account and the token, the same every month, and the account is written out beside it.

Checked against every read the adapters' tests make, on 14 networks: each camt.053 file against
the official schema (`xmllint`), each OFX file with a strict parser (`ofxtools`), and the sums again from the files alone.
No accounting program has imported one yet.

## How much at once

A read holds as many movements as fit in one piece of text in Node, which is about half a million; past that it says so, and to take a
shorter period at a time. On a laptop (Apple M4 Pro), what is done here with them, beside what the network takes to give them:

| movements in a read | checked | written, and read back | ledger, journal and bank statements | memory at most |
|---|---|---|---|---|
| 10,000 | 0.03 s | 0.05 s | 0.1 s | 0.2 GB |
| 100,000 | 0.2 s | 0.6 s | 1.2 s | 1.2 GB |
| 500,000 | 1.2 s | 3 s | 6 s | 5 GB |

A plan, a folder of invoices or an auditor's thousand accounts add little (`test/size.ts`).

## Tests

    npm test                    # these
    bash ../test.sh             # these, and every reader that runs on a local network

- `test/spec.test.ts`: every worked example follows its schema, and every adapter's manifest agrees with the methods
  table in [grant.md](../spec/grant.md#methods-in-this-repository).
- `test/units.test.ts`: the small things the rest rests on: ids, amounts, notes, and how many reads there were.
- `test/adapter.test.ts`: what every reader in TypeScript speaks through: one request in, one result out, whatever goes wrong.
- `test/asked.test.ts`: what the front door refuses before any reader runs, each by itself beside the nearest thing it must take: a grant on another
  network, of another kind, with another's key or none; a period outside it; two readers of one name; a source, an invoice or a proof not its own.
- `test/answers.test.ts`: what a reader is handed, how it is run and ended, and what is made of its answer, each rule by itself; and how two
  reads of the same differ.
- `test/endpoint.test.ts`: what is asked of an EVM endpoint, and which blocks a period is of; `test/proofs.test.ts`: what a proof shows, and
  that it shows nothing once anything in it is changed.
- `test/command.test.ts`: what every command says, word for word, beside `test/golden/command.txt`: 260 commands as they should be, or refused for
  each reason they have.
- `test/follow.test.ts`: how a source that is followed stands, and how long it is left alone after it failed.
- `test/log.test.ts`: a holder's keys and its log, each line of it that can be changed, and what is refused before anything is read.
- `test/whole.test.ts`: a file is put in place whole or not at all, also where the disk is full or cannot do it the usual way.
- `test/shared.test.ts`: what the adapters share, against a chain made up there: paging past caps and rate limits, history
  kept between runs and followed, an endpoint's failures, moves confirmed by balances, a period cut from a history, the statement.
- `test/lock-model.ts`: the lock that keeps two processes from writing one file: every order in which several can take it, with any of them
  killed at any step, is tried, some hundred thousand states.
- `test/months.test.ts`: months made up at random, whose right answers are known before any of this runs, the whole way from a
  reader's moves to the books, the statements and the summaries; then each with one thing spoiled, which must be seen. With a folder,
  `test/reference.py` works every figure of the files out again, in another language and with none of this code.
- `test/fuzz.test.ts`: whatever comes from outside, damaged at random: refused in plain words, or said, or nothing that matters.
- `test/size.ts`: a month of 150,000 movements through every step, none of which may take a minute. By hand, more: up to a million, and
  (`--long`) the same small month thousands of times over, with what each leaves behind.
- `test/golden.test.ts`: the files an accountant gets of one month with every kind of movement in it, letter for letter
  (`test/golden`).
- `test/books.test.ts`: names, the plan, the journal, rounding, and the statements.
- `test/requests.test.ts`: which payment is for which invoice, which is not said to be, and what a stranger may write on one.
- `test/holder.test.ts` (`npm run test:holder`, as it needs the seal): what is held, given, shown, refused, ended and logged; views
  changed after they were made, and logs.
- `test/crash.test.ts` (with the holder's): each command killed at every change it makes to the disk: nothing half-made passes for whole, and
  given again it comes to the same.
- `test/options.test.ts` (with the holder's): every command with each thing it is told left out, garbled, empty or of the wrong kind, some two
  thousand: it is refused in words, or done. And many at the same moment on the same files.
- `test/door.test.ts`: a fake adapter (`test/fake`) answers well and badly, and the door must accept, report or refuse
  each answer as the specification says. It also runs the follower, and the shared test.
- `test/halves.ts` (with every reader in `test.sh`): each good read of a reader's own cases again in two halves, up to some moment and from that
  moment on, as a month is read while payments go on after it. The halves come to the whole, payment for payment, and what was held at the end
  of the one is what was held at the beginning of the other.
- `test/lies.ts` (`LIES=200 bash ../test.sh <reader>`): each read of a reader's own cases, again and again, through an endpoint that lies
  once: leaves an event out, changes an amount, is a block behind, gives nothing. The books are the same, or say that something is wrong,
  or are not made.
- `test/mutate.ts` (by hand: it takes hours): errors put into a copy of this code, some four thousand, one at a time, and which of them
  no test notices.
