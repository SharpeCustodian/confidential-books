# confidential-books: Inco (confidential tokens on Base)

Books for an account of an Inco confidential token: a **cToken**, Inco's ERC-7984 wrapper of an ERC-20 on Base (and Base
Sepolia), with balances and amounts encrypted by Inco Lightning. Senders, receivers and times are public; wrapping and
withdrawing amounts become public at the boundary.

Family: `decrypt` · method: `inco-ctoken-session` · revocable: `network` (the voucher expires, and the owner revokes
every outstanding voucher with one transaction, `updateActiveVouchersSessionNonce`).

## The grant

The owner signs a **session voucher** (EIP-712, off chain) naming the reader's own address. It goes through Inco's
**cToken session verifier** (`0x8D762303c41F822D3f38f8CE0f0fD1855d602c2A`, the same address on Base and Base Sepolia).
That verifier allows only the factory's cTokens, and only the underlying tokens the voucher lists, until its expiry. The
reader keeps its own key, which signs decryption requests and holds nothing.

It is an adapter ([spec/adapter.md](../spec/adapter.md)). The grant names the account, the cToken in its assets
(`eip155:<chain>/erc7984:<cToken>`) and its reader. The material is one JSON file, the reader's key and the owner's
voucher: `{"key": "0x…", "voucher": <the voucher>}`. Before anything is decrypted, the voucher is checked against the
chain: it must be the account's, through the cToken verifier (a voucher through Inco's default verifier opens every
encrypted value the owner has in any Inco application, and is refused), and for this reader; it must not have expired,
it must name this cToken's token, and the owner must not have revoked it. One transaction
(`updateActiveVouchersSessionNonce`) revokes every voucher the owner has issued; the adapter compares the voucher's
session with the owner's active one on Inco's verifier.

## How it reads

Every `ConfidentialTransfer` to or from the owner is read twice, both opened by Inco's covalidators through the voucher:

1. the transfer's encrypted amount, from the first endpoint;
2. the step in the owner's encrypted balance across the block, from the second endpoint. Where the owner moves more than
   once in a block, the step confirms each when it equals their sum.

A transfer from the zero address is a wrap (`public to private`), one to it a withdrawal (`private to public`). A
withdrawal also has a third, public read: the `Unwrapped` event's amount. The opening and closing balances are opened at
the period's first and last blocks.

## Read again without a voucher

Inco's covalidators sign every value they open. A read can leave those signatures as a [proof](../spec/proof.md), with which anyone
reads the same from the network (`src/proof.ts`): the payments and the encrypted balances are taken from the chain again, the proof
opens them, and a value counts only with the signatures of as many of Inco's signers as its verifier contract asks for, as the
contract named them at the block the proof was made at. Inco is not asked again, and a signature opens the one value it is over. One of the balances alone ([summary](../spec/summary.md)) holds
those two.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader.json --month 2026-12 \
      --endpoint https://sepolia.base.org --endpoint https://base-sepolia-rpc.publicnode.com --out books/

## Test

On Base Sepolia, against Inco's live contracts and covalidators (test ETH only; the factory wraps any ERC-20, so the test
uses its own test dollar). The scenario's file holds the readers' test keys and vouchers and is never committed.

    MNEMONIC_FILE=<file> STEALTH_OUT=../stealth/test/contracts/out OUT=<scratch dir> npx tsx test/scenario.ts
    SCENARIO=<scratch dir>/scenario-inco.json OUT=<scratch dir> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json

The scenario: Alice wraps 1,000, pays Bob 250, receives 50, withdraws 100, and grants reader 1 a voucher; Bob grants
reader 2 a voucher and revokes it. Its five cases: Alice's month through reader 1's voucher (four movements, each read
from two endpoints, closing 700); Bob's account through the revoked voucher (access refused); reader 1's material
under a grant to reader 2, Alice's voucher under a grant on Bob's account, and a voucher through another verifier
(material refused). A cToken made so: `0x8aafbb22486dd10684ae96bfcc9F936597C55Ff9`.

## What varies

| variable | here |
|---|---|
| scope | the voucher lists the underlying tokens it covers; an empty list covers every cToken the owner holds |
| expiry | set by the owner (30 days in the test); Inco's own app defaults to four hours |
| revocation | one transaction revokes every voucher the owner has issued, not just this one |
| fees | Inco charges a small ETH fee per ciphertext; it is paid in ETH and is not a token movement |
| account names | `eip155:<chain>:<owner>`; the asset is the cToken |
