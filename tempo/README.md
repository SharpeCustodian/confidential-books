# confidential-books: Tempo zones

Books for an account in a Tempo **zone**: a private chain attached to Tempo, whose operator keeps balances and
payments private by access, not encryption. The zone's RPC answers an account only about itself (its balance at any
block, its own transfer logs) and gives anyone else nothing; the operator sees everything. Deposits into the zone are
encrypted, so Tempo sees an amount go in, not whom it is for.

Family: `observer` · method: `tempo-zone-reader` · revocable: `network` (the account removes the reader, and the
reader then reads nothing, not even the past).

## The grant

The account names a **read-only reader** with Tempo's `ZoneIdentity` (`node readers.mjs grant|revoke <name>`). The
reader signs in with its own key, a short-lived token, and holds no key of the account's. The operator's one-time
setup for readers is `operator.sh`.

## How it reads

`src/read.ts` signs in as the reader and reads every movement twice, both from the zone (its only endpoint is the
operator's, so the record says one source): the transfer log, and the account's balance step across its block. A
block's step is the movement's own when it is the block's only one, or when it equals the block's movements together.
A deposit into the zone from the account's public Tempo account shows as a mint (`public to private`); a withdrawal as
a transfer to the zone's outbox (`private to public`); Tempo's fee, in the same dollar, as a transfer to its fee
manager (`fee`).

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)): it is read through the front door.

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader.json --month 2026-12 \
        --endpoint <the zone's RPC> --set tempo_chain=<Tempo's chain id> --out books/

The grant names the account as `eip155:<zone chain id>:<address>` (a zone is an EVM chain with its own id), the token in
its assets, and the reader the account named. The material is the reader's own key (a file holding it, or
`{"privateKey": …}`), checked against the grant's reader. `cbooks check` asks the zone whether it still shows the
reader the account.

An account on Tempo's public chain, outside any zone, is read with the method `tempo-public-account`: anyone can read it, so the grant is
of the family `public`, and there is no reader and no key. The account is `eip155:<Tempo's chain id>:<address>`.

    npx tsx ../core/cbooks.ts read --grant public.json --month 2026-12 --endpoint <Tempo's RPC> --set portal=<the zone's portal> --out public/

What goes to a zone's portal and comes from there is money between the owner's own accounts, where `portal` names it: its other end is in the
zone's books. Tempo's fee, taken in the same dollar, is a movement like any other.

## Test

A local Tempo chain and one zone, built from Tempo's own source, with the test as the zone's operator. Nothing public:

    TEMPO_BIN=<tempoxyz/tempo checkout>/target/release bash fresh.sh      # about 10 minutes; stop: bash local.sh stop
    OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

`fresh.sh` makes the test accounts (each key file readable by this user only, never printed), starts the chain and the
zone, runs the operator's setup and the month (`scenario.mjs`), and names an auditor as reader. `test/conformance.ts` names a second
reader and removes it, then writes five cases: the company's public account, set beside the chain's own events; the month as the named
auditor (eight movements, each read twice, balance 88,258.82); Alice's key offered as the auditor's (`material-refused`); a reader never
named (`access-refused`); and a reader named then removed (`access-refused`).

## What varies

| variable | here |
|---|---|
| Tempo's hosted zones | need an access header from Tempo; the tests run a local zone instead |
| settlement | the zone takes in Tempo blocks about a minute behind; withdrawals go in batches of about two minutes |
| fees | Tempo's public chain takes fees in the same dollar; the local zone charges none |
| the dev key | `local.sh` and `operator.sh` use the well-known first Anvil development key, as Tempo's own localnet does |
