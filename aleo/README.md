# confidential-books: Aleo

Books for a private token balance on Aleo: every balance a record encrypted to its owner, every payment a transition
that consumes records and returns the payment and the change.

Family: `view` · method: `aleo-view-key` · revocable: `none` (a view key cannot be withdrawn; the account can move to a
fresh one).

## The grant

The account's **view key**, which reads and never spends (spending needs the private key). With it the reader finds
and decrypts the account's records, derives the graph key to see which were spent, decrypts the account's own
transitions' private inputs (whom it paid, how much) with each transition's view key, and reads who paid it from each
record's sender ciphertext.

## How it reads

`books/` (Rust, on snarkVM). A record made long ago can be spent today, and nothing public says whose it is, so a read goes
through every call of the program since its **first** edition was deployed: a program that was upgraded keeps the records its
earlier editions made. The calls come from two places:

- **an explorer's list of the program's calls** (Provable's API, `https://api.provable.com/v2`), where the endpoint has one
  and more than 20,000 blocks are missing. The list only names the transactions: each is fetched whole, and the id of each
  transition opened is computed again from what it holds;
- **the blocks themselves**, fifty to a request, for the newest 10,000 (the list is built some time after the blocks), for an
  endpoint with no list, and for `credits.aleo`. A range that comes back short is an error, so a missing block is never
  skipped quietly.

It asks eight questions at once, fewer when the endpoint says it is asked too much. With a second `--endpoint` every question is put to
both, and the two must give one answer. Not every node keeps a list of calls: where only one does, or there is only one endpoint, a
read that used the list says in its notes that it rests on it.

With `--state` the calls are kept between reads ([spec/history.md](../spec/history.md)), and `cbooks follow`
([core](../core/README.md#following-the-networks)) keeps them ahead of any read. With both
addresses: `token_registry.aleo` on testnet (8,121 calls since block 1,026,151) from nothing in 287 seconds and again in 2;
`usad_stablecoin.aleo` on mainnet (4,438 calls since block 14,277,344) in 232 seconds and again in 1. The first run goes at
some 20 to 30 calls a second, so a busy program takes hours, once: mainnet's `usdcx_stablecoin.aleo` had 635,000 calls.

Which transactions called the program is the explorer's word: a call its list left out would be missed. Compared with the
blocks themselves in 15 stretches of each of those two programs (90,000 blocks, 608 calls), it had left out none. To do
without the list, give an address that has none.

| movement | first read | second read |
|---|---|---|
| paid | the amount entered (the transition's private input) | the account's records spent, less the change |
| received, funded | the record's amount | the closing tie-out: the movements add up to the account's unspent records |
| private to public, public to private | as a payment, where the address entered is the account's own | as above |

What moves nothing is no movement: records joined, or one split in two, as every wallet does. A program can give other records beside its
money: USDCx and USAD give a copy of each payment to an investigator, with the amount in it, and a credential, with none. The program's own
source says which of its records is the token (`Token`, or the only one with an amount, or the setting `record`); the others are never
counted. Nor is another token of the same program, where it holds many (`…/program:<program>/<token id>`).

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)), written in Rust: `aleo-books adapter` takes the request on
standard input and answers on standard output, so the front door runs it like any other. One program reads mainnet and
testnet: each network is a type in snarkVM, the reader is compiled once for each, and a request is answered by the network its
grant names.

    cargo build --release --manifest-path books/Cargo.toml
    npx tsx ../core/cbooks.ts read --grant grant.json --material company.vk --month 2026-12 --endpoint <node> --out books/

The grant names the account (`aleo:mainnet:<address>`, or `aleo:testnet:…`) and the program in its assets (`aleo:mainnet/program:<program
id>`, with `_` written `%5F`, and `/<token id>` for one token of a program that holds many). The material is the view
key alone: a file that also holds the private key, which can spend, is refused. The account's records are rebuilt from the
program's first deployment, or from `history_from`, whenever the grant began; the balances are the period's opening and
closing.

With `--fees`, the fees of the transactions the account made with the program are listed beside its books, in Aleo's credits
([fees.csv](../FORMAT.md)): those that moved nothing too, as splitting a record costs its fee.

## Test

On Leo's local devnode (never a public network), with real snarkVM cryptography and `books_token.aleo`:

    LEO=<path to leo 4.4.6> bash fresh.sh      # cargo install leo-lang@4.4.6, or tools/bin/leo
    OUT=<scratch> python3 -I test/conformance.py
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

`fresh.sh` starts a fresh devnode, deploys the token, makes the test accounts with the reader's own key generator (each
file readable by this user only, never printed), and runs a month (`scenario.py`): payments, and what wallets do
besides: splitting a record and joining it, taking a credential and paying with it, receiving and paying another token of the same
program, taking money out to the account's public balance, burning some, and bringing some in.
`test/conformance.py` keeps the program's calls from nothing, counts them against the blocks, and writes seven cases: the company's month by
its view key, from what was kept, with its fees set beside the network's own; the other token; the issuer, who is sent a copy of a payment and holds nothing; a grant that begins
mid-month; the same told to begin its history there, where no balance can be stated; and two refusals.

`testnet/` holds the same month for Aleo's public testnet (with `token_registry.aleo`); its keys come from a file the
user keeps, never from this repository.

Both networks through the one program, on 21 Dec 2026: a new account read for three hours on each, through Provable's API
(`https://api.provable.com/v2`), from a recent block (`history_from`): `usdcx_stablecoin.aleo` on mainnet, to block 25,161,692,
and `test_usdcx_stablecoin.aleo` on testnet, to block 22,860,127. Each read was confirmed, with nothing in it: this shows the
network's paths, the program's calls and its blocks' times are read, and not that a payment of real money is opened.

## What varies

| variable | here |
|---|---|
| a new kind of note | nothing on the network says what an account holds, so the balance is made from the same notes as the movements. One of a kind this reader does not know would be missing from both, and no check here would show it: follow what the token's issuer announces |
| network names | `aleo:<network>` and `…/program:<program id>`: provisional, as Aleo has no CAIP namespace |
| tokens | one program; with a token id, only that token's records (the program may hold others) |
| fees | paid in Aleo credits, never in the token: not in the books, and listed with `--fees` |
