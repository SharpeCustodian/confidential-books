# confidential-books: MagicBlock

Books for a **MagicBlock private token balance**: an SPL token moved into MagicBlock's Private Ephemeral Rollup, a
network run inside a trusted execution environment (TEE) alongside Solana. Inside it, payments are ordinary token
transfers that cost no SOL, and the network shows an account only to those its permission record allows.

Family: `observer` · method: `magicblock-permission-member` · revocable: `network` (the owner removes the reader, and
within seconds the reader sees nothing, not even what it saw before).

## The grant

The owner names the reader a **read-only member** of the permission record that the private network checks for the
account (`src/grant.ts`). The record lives on Solana, under the account's ephemeral token account. The owner signs
one update that rewrites the member list. The reader gets the logs, balances, message and signatures flags, and no
authority, so it can change nothing. The reader then signs in to the private network with its own key, by signing a
challenge, and never holds a key of the owner's.

## What the grant opens

| | the reader sees |
|---|---|
| the account's private balance | yes, as it is now. The private network keeps no past balances to ask for. |
| a transaction whose every account the reader may see | in full: accounts, the transfer, logs |
| a payment with someone who has not named the reader | **nothing**, not even listed, not even asked for by its ID. Only the balance step shows it happened. |
| moves into and out of the private network | yes, twice: a transfer inside the private network to MagicBlock's own account, and MagicBlock's vault moving the token on Solana, in the clear and with no grant needed |

So the reader **watches**. It records each step of the balance while it runs. Then it pairs each step with whatever
else it can read:

| movement | reads | check |
|---|---|---|
| paid to, or received from, someone who has not named the reader | the balance step | `ONE READ ONLY`, with the reason; the counterparty `hidden` |
| to or from an account that also named the reader (the company's own) | the balance step, the transfer itself | `two reads agree (one source)` |
| private to public, public to private | the balance step, the transfer inside, the vault on Solana | `two reads agree` |
| a transfer or vault move no step accounts for | itself | `NOT SEEN IN THE BALANCE` |

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)) whose network must be watched. The watch keeps a journal per
account and token in its state folder: the balance where it began, every step, a heartbeat every few seconds, and how
it ended. A read is built from the journals, and covers only what they cover: from where the period begins (or the
watch began) to the first gap. A period nobody watched is refused (`period-unavailable`); a watch that ended, or went
quiet, inside the period stops the read there, and the receipt says why. Every action first asks Solana whether the
reader is still a member of the account's permission record, so a reader the owner removed reads nothing more.

    npm ci
    npx tsx ../core/cbooks.ts watch --grant grant.json --material reader.json --endpoint https://api.devnet.solana.com --state journals/
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader.json --month 2026-12 --endpoint https://api.devnet.solana.com \
        --state journals/ --out books/
    npx tsx ../core/cbooks.ts check --grant grant.json --material reader.json --endpoint https://api.devnet.solana.com

The grant names the owner (`account`), the token (`assets`, `solana:<genesis>/token:<mint>`) and the reader; the
material is the reader's own Solana keypair file, which signs only its sign-in. Start the watch when the grant is made
and keep it running (it renews its sign-in itself; `--set watch_until=<time>` stops it at a time, Ctrl-C at once). A
hosted reader does exactly that.

## Test

On Solana devnet and MagicBlock's devnet private network, with a test token (test money only):

    npx tsx test/setup.ts                          # test keys (never printed), a test token, 1,000 moved in; ~0.02 devnet SOL on alice
    OUT=<scratch> npx tsx test/live.ts             # a real watch through the front door, two private payments, the cases
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json
    REVOKE=1 npx tsx test/live.ts                  # removes the reader again, leaving the account as it was found
    npx tsx test/books.ts [runs/<run>/watch.json]   # the books with no network: every pairing, and a saved run replayed

`test/live.ts` names the reader (one Solana transaction), runs `cbooks watch` for 75 seconds while Alice pays Bob 2 and
Bob pays her 1 inside the private network, and writes six cases from the journal: the watched stretch (both payments,
each read once with the reason, the counterparty hidden, tied to the closing balance), a period that ends while the watch
goes on and the one after it, Bob's key offered as the reader's
(`material-refused`), a reader the account never named (`access-refused`), and a period nobody watched
(`period-unavailable`). A watch interrupted with Ctrl-C closes its journal (`stopped`)
and exits.

## Worth knowing

- Visibility is decided per transaction: the reader must be allowed on every account in it. A payment to an account of
  the reader's own opens in full; the same payment to someone else stays blank, whatever read flags the reader has.
- The owner's own authority flag does not open transaction contents either: the owner's own payments come back blank
  to the owner's sign-in.
- The grant is a Solana transaction costing only the fee (0.000005 SOL), and the record has room for members. The
  private network follows an update within about twenty seconds. The update also adds MagicBlock's delegation
  program to the list, with no flags.
- Costs on devnet: the first move in is about 0.010 SOL, with the token's vault and accounts created; a withdrawal
  about 0.003 SOL; payments inside, nothing (the payer needs no SOL).
- Solana carries version 1 transactions, which Solana's JavaScript library (1.x) cannot decode. The reader asks the
  node for parsed JSON in any version, rather than skip what it cannot decode.
- MagicBlock's payments API (`payments.magicblock.app`) builds the transactions; the account signs them. It offers no
  history.

## What varies

| variable | here |
|---|---|
| network | devnet (`devnet-tee.magicblock.app`); mainnet's private network is `tee.magicblock.app`, not tested |
| the past | not readable: the books start when the watch does, and cover what its journals cover |
| two moves inside one poll (300 ms) | one step, matching no single second read: booked as one read, never split by guess |
| counterparties | named only when they also named the reader |
| fees | in SOL on Solana for moves in and out; none inside |
