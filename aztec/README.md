# confidential-books: Aztec (private token balances)

Books for an Aztec account's private balance of a token: Aztec's standard Token contract, where private balances are
notes that only the owner's keys can find.

Family: `view` · method: `aztec-privacy-keys` · revocable: `none` (the account can move to a fresh account).

## The grant

Aztec's own account export, minus the signing key:
- the four master **privacy secret keys** (nullifier-hiding, incoming-viewing, outgoing-viewing, tagging);
- the account's **public** message-signing and fallback keys;
- its partial address.

Aztec's PXE accepts exactly this to register an account. In Aztec's words, these keys let a holder discover all the
account's activity, notes and events included, and are insufficient to impersonate the account or spend its notes.
Spending needs the account contract's signing key, which the reader never asks for. The reader checks that the keys
reconstruct the account's address, and refuses them otherwise.

It is an adapter ([spec/adapter.md](../spec/adapter.md)). The grant names the account, `aztec:<rollup version>:<address>`,
and the token in its assets, `aztec:<rollup version>/token:<address>`; the node names its rollup version. The material
is the export above as JSON (`{"keys", "publicKeys", "partialAddress"}`).

## How it reads

The reader runs **its own PXE** (an ephemeral embedded wallet against an Aztec node) and registers the account with
those keys. It reconstructs the account's whole history from its **notes**, and cuts the period from it:

- every note the keys discover, spent ones included (`ACTIVE_OR_NULLIFIED`), placed in the transaction that created it;
- each note's nullifier, placed by the node's nullifier tree in the block that inserted it (one call for all of them),
  then in that block's transaction.

Per transaction, notes created less notes spent is the movement:

| movement | how it is told | reads |
|---|---|---|
| received, from `hidden` | an increase with no event naming a payer: a mint, or a payment whose event was not delivered | the notes; the private balance |
| public to private | an increase that the account's public balance lost in the same block | the notes; the public balance's step |
| received | an increase with a private `Transfer` event naming the payer | the notes; the event; the private balance |
| paid | a decrease the account's public balance did not receive (the payee is `hidden`) | the notes; the private balance |
| private to public | a decrease matched by the account's **public** token balance rising in the same block (public storage) | the notes; the public balance step; the private balance |

Every movement is confirmed by the closing tie-out: the movements must add up to the token's `balance_of_private`, which
the reader's PXE computes over the notes the keys discover. All of it comes from the one node, so the checks say "one
source". Aztec's Token delivers its `Transfer` event to the recipient only, so a payment out does not name its payee.
The token's decimals are read from its public storage.

## Use

    npm ci      # Node 26 or later (Aztec 6.2): run the front door on it too
    npx tsx ../core/cbooks.ts read --grant grant.json --material keys.json --month 2026-12 --endpoint <aztec node> --out books/

## Test

Aztec's local network (Aztec 6.2, `aztec start --local-network`, with `anvil` on the path for its L1), with its funded
test accounts. Everything on Node 26. The scenario's file holds the test account's keys and stays out of the repository.

    OUT=<scratch dir> npx tsx test/scenario.ts
    SCENARIO=<scratch dir>/scenario-aztec.json OUT=<scratch dir> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json

The scenario: Alice is minted 1,000 privately, pays Bob 250, is paid 50 and moves 100 to her public balance; then it
exports her privacy keys. Aztec's PXE keeps most public keys only as hashes, so the export derives the public signing
and fallback keys from the test account's secret key, as a wallet would from its own. Its cases: Alice's month by her
keys (four movements, each confirmed, 700), and her keys under a grant on Bob's account (refused).

## What varies

| variable | here |
|---|---|
| a new kind of note | nothing on the network says what an account holds, so the balance is made from the same notes as the movements. One of a kind this reader does not know would be missing from both, and no check here would show it: follow what Aztec announces |
| network names | `aztec:<rollup version>`, as the node gives it: provisional, as Aztec has no CAIP namespace |
| the payee of a payment out | not named: the Token's event goes to the recipient only |
| the scan | spends are placed by the node's nullifier tree, so only the blocks that spent the account's notes are fetched |
| Aztec's API | written for Aztec 6.2 (`@aztec-labs/*`); the PXE's note listing is its debug interface (`pxe.debug.getNotes`) |
