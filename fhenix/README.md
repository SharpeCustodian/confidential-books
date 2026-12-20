# confidential-books: Fhenix CoFHE (ERC-7984 confidential tokens)

Books for an account holding confidential tokens on Fhenix CoFHE: FHERC20 tokens and their ERC-20 wrappers, which follow
ERC-7984, and ERC20Confidential tokens (an ERC-20 with confidential balances beside, the same events). Balances and amounts are encrypted; senders, receivers and times are public. CoFHE runs on Ethereum and Arbitrum
(and their test networks, and Base Sepolia).

Family: `decrypt`. Two methods:

| method | who grants | reads | revocable |
|---|---|---|---|
| `fhenix-sharing-acp` | the account's owner | that account | `network`: a share has an expiry, can be revoked through its revoker, and the ACL refuses it once expired or revoked |
| `fhenix-token-observer` | the token (its compliance observer) | every account on the token, from when the observer was named, and what the token grants it of the past | `forward`: the token can name another observer; what it already opened stays open |

## The grant

**Sharing ACP.** The owner signs a sharing ACP naming the reader's address; the reader imports it with its own
signature. That ACP is all the reader holds: CoFHE's threshold network re-encrypts the owner's values for the reader's
sealing key, under the owner's own access. The reader's address signs only that import; it holds no funds.

**Token observer.** An ERC20Confidential token may name a compliance observer. Every balance and every amount the token
produces from then on is opened to that address too, and the token can grant it the values from before
(`grantObserverPast`, given the handles). The observer reads with its own permit (a self ACP it signs) and holds no
one's key. The hook is internal: an issuer exposes `setObserver` and `grantObserverPast` behind its own access control;
the tests use Fhenix's `ConfidentialHarness`, which exposes them.

## How it reads

Every `ConfidentialTransfer` to or from the account, each read twice, both decrypted by CoFHE through the ACP:

1. the transfer's encrypted amount (readable by its sender and its receiver);
2. the step in the owner's encrypted balance across the block, from a second endpoint when `--rpc2` is given. Where the
   owner moves more than once in a block, the step is compared with the sum.

A transfer from the zero address is a shield (`public to private`), one to it an unshield (`private to public`). A value
the ACP cannot open stops the reader and says which; for the observer, that is a value from before it was named that the
token has not granted it. Public endpoints cap the block range of a log query (Base Sepolia's at 200 blocks): a refused
range is split and asked again, never skipped.
Output: `ledger.csv` version 2 and `movements.json` (`movement/2`).

## A proof

A view of one account made with either method carries a proof ([spec/proof.md](../spec/proof.md)): whoever receives it can read the
same period again from the network, with no ACP and without asking CoFHE. The proof is CoFHE's own signature of each amount and
balance, checked against the signer its Task Manager names on the chain.

A proof of the balances alone ([summary](../spec/summary.md)) holds those two and no payment, and only they are signed.

To sign a value CoFHE opens it in the open: whoever runs the service that answers sees it too. A read without a proof (`cbooks
read`, or a view with `--no-proof`) has every value sealed to the reader instead.

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)): it is read through the front door.

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader-acp.json --month 2026-12 \
        --endpoint https://sepolia.base.org --endpoint https://base-sepolia-rpc.publicnode.com --out books/

The grant names the confidential token in its `assets` (`eip155:<chain>/erc7984:<contract>`) and the reader in
`reader`. The material file is the reader's ACP as `ACPUtils.serialize` writes it: for the sharing method, the share
the grant's account gave the grant's reader, as the reader imported it; for the observer method, the observer's own
permit. The adapter refuses any other ACP. An observer grant without an account reads every account with a
confidential transfer on the token in the period, up to the block the token named another observer. A read stopped
there says so.

## Test

The shared test, through the front door, on Fhenix's local stack and on a public network. Each scenario leaves every
case's state in place, and `test/conformance.ts` turns the two scenarios of one network into eight cases:

- Alice's month through her share; a share Bob gave the reader, under Alice's grant (`material-refused`); a share Alice
  revoked (`access-refused`).
- Alice's books by the token's first observer, until the token named another; every account it reads, until then;
  after the change, none of what came; the second observer on Alice's history from before it was named
  (`access-refused`); a stranger's own permit (`material-refused`).

Locally, against CoFHE's mocks (which enforce the ACL and the ACP as the threshold network does), with the scenarios
run inside a checkout of Fhenix's contracts:

    git clone https://github.com/FhenixProtocol/fhenix-confidential-contracts && cd fhenix-confidential-contracts
    npx pnpm@10 install --frozen-lockfile && npx hardhat compile
    cp <this folder>/test/scenario/{month,observer}-scenario.ts scripts/
    npx hardhat node --network hardhat &                  # deploys the CoFHE mocks
    npx hardhat run scripts/month-scenario.ts --network localhost
    npx hardhat run scripts/observer-scenario.ts --network localhost
    cd <this folder> && npm ci
    SHARING=<checkout>/scenario.json OBSERVER=<checkout>/scenario-observer.json OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

On a public network, with CoFHE's real input verifier and threshold network (test ETH only; the scenario files hold the
reader's shares and the observers' permits, and are never committed):

    FHENIX_CONTRACTS=<checkout, compiled> MNEMONIC_FILE=<file> npx tsx test/scenario/public.ts
    FHENIX_CONTRACTS=<checkout, compiled> MNEMONIC_FILE=<file> npx tsx test/scenario/public-observer.ts
    SHARING=scenario-base-sepolia.json OBSERVER=scenario-observer-base-sepolia.json OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

The eight cases pass on the local mocks and on Base Sepolia (sharing token `0x3682da718FcceAAf87c027d612676d74F22afe89`, blocks
73413023–73413109; observer token `0xB9d94DfB520Fa85b90239aBCa29d74915394466B`, blocks 73413177–73413302). On Base Sepolia every
movement was decrypted by the threshold network and confirmed from two endpoints; the second observer was refused by
the network itself. The two scenarios cost about 0.00016 test ETH.

## Worth knowing

- **One revocation handle for many shares.** A share's revocation handle (`revokerData`, with the chain's revoker) is
  the issuer's to choose. Left unset, every share from one client carries the same handle, so revoking any of them
  revokes them all. A company that shares with its accountant and its auditor separately must give each share its own
  handle, or removing one removes both.
- **Public endpoints limit what they give.** Base Sepolia's public endpoint caps a log query at 200 blocks, and keeps no
  blocks before 60,000,000. The reader asks in the largest range the endpoint accepts, and maps periods onto blocks
  only from the earliest block it keeps. A period that begins earlier is covered from there, and the read says so.
- **The local mocks derive a value's handle from the value**, and keep access grants for the node's life. The local
  observer scenario uses distinct amounts and fresh keys each run, or a grant from an earlier run would open a value
  that should be closed.

## What varies

| variable | here |
|---|---|
| token interface | ERC-7984 (`confidentialBalanceOf`, `ConfidentialTransfer`), as Fhenix's current contracts. Fhenix's earlier Sepolia tokens ("Redact" eUSDC, eEURC) use an older interface (`encBalanceOf`) and are not covered |
| observer's past | the token must supply the handles to grant (its own indexer); a value it never granted stays closed to the observer (`access-refused`) |
| observer changes | found by asking the token's `observer()` at past blocks; a change and change back inside one period is not looked for |
| unshield claims | an unshield is booked when it leaves the private balance; claiming the public tokens later is a public ERC-20 transfer |
| decimals | the confidential amounts' own: `confidentialDecimals()` where the token has it (ERC20Confidential), else `decimals()` (an ERC-20 wrapper converts at a fixed rate) |
