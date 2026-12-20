# confidential-books: Canton (CIP-56 tokens)

Books for a party on Canton, the network where Circle's USDCx and other CIP-56 tokens settle with sub-transaction privacy:
a party sees only the contracts it is a stakeholder of, and nobody else sees its holdings or payments.

Family: `observer` · method: `canton-read-as` · revocable: `network` (the participant's operator removes the right).

## The grant

The company's participant operator creates a **reader user** with one right, `CanReadAs(company)`. That user can read
the company's ledger and nothing else: not other parties' contracts, and no submissions. Both are enforced by the
participant.

It is an adapter ([spec/adapter.md](../spec/adapter.md)). The grant names the party and the instrument, as CAIP ids with
Canton's `::` and any other character CAIP does not allow percent-encoded: `canton:<network>:<party>` and
`canton:<network>/cip56:<admin party>/<id>`, where the network is the first 32 characters of the synchronizer's
fingerprint. The material is the reader user's token from the participant's identity provider. Before anything is read,
the participant is asked what that user may do: a user that can act for any party, or administer, could submit, and is
refused as material; one with no right to read the party is refused access (it was never given, or the operator removed
it). Participants cap a token's lifetime (the sandbox refuses a token longer than about five minutes): the reader's
identity provider gives fresh ones.

## How it reads

Every holding of every CIP-56 token is read through the standard's own `Holding` interface
(`splice-api-token-holding-v1`), so one reader serves every compliant token, USDCx included. Transfers follow the
standard's two steps:

- the payer's holdings move into a locked **transfer offer**, still owned by the payer: no movement;
- the receiver **accepts**: the payer's holding leaves and the receiver's arrives, which is the movement, with its
  counterparty from the offer (`TransferInstruction` interface);
- a **withdrawn** or rejected offer returns the holding: no movement.

Each movement is read twice: the transaction's own effect on the party's holdings, and the party's whole balance in the
participant's snapshots before and after it. Both come from the party's participant, the only place its private data
lives, so the check says `two reads agree (one source)`. Amounts keep Daml's ten decimal places. The read covers what
the participant keeps (from its pruning offset), and the period is cut from it by each transaction's own time.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader.jwt --month 2026-12 --endpoint <participant JSON API> --out books/

## Test

A local Canton sandbox with authentication on, the standard's interface packages and Splice's reference token
(`splice-test-token-v1`), from the Splice repository:

    curl -sSL https://get.digitalasset.com/install/install.sh | sh          # Daml SDK (dpm), needs Java
    git clone --depth 1 --filter=blob:none --sparse https://github.com/hyperledger-labs/splice && (cd splice && git sparse-checkout set daml/dars)
    printf 'canton.participants.sandbox.ledger-api.auth-services = [{\n  type = unsafe-jwt-hmac-256\n  secret = "local-sandbox-secret-for-hmac-sha256-only-32b"\n}]\n' > auth.conf
    dpm sandbox --no-tty -c auth.conf --json-api-port 7575 &
    npm ci && SPLICE_DARS=splice/daml/dars OUT=<scratch dir> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json        # at once: the tokens last 240 seconds
    OUT=<scratch dir> npx tsx test/pruned.ts                                     # the same, behind a participant that pruned its past

`test/conformance.ts` mints, pays and is paid through real transfer offers, withdraws one, and makes four users. Its
cases: the company's month as its reader (minted 1,000, paid 250, received 50: closing 800; the withdrawn offer no
movement); a reader whose right the operator removed, and a reader of the vendor only (access refused); a user that can
act for the company (material refused). `test/pruned.ts` runs them again behind a participant that has pruned the funding:
the read begins after it, from the 1,000 held there, and says that the beginning is missing.

## What varies

| variable | here |
|---|---|
| tokens | any CIP-56 token, through its `Holding` and `TransferInstruction` interfaces (version 1). Version 2 of the standard adds transfer events: a second method when tokens adopt it |
| network names | `canton:<synchronizer fingerprint, first 32>` and `…/cip56:<admin>/<id>`, percent-encoded: provisional until Canton has a CAIP namespace |
| one-step transfers | a token that moves holdings without an offer is still read (its holdings change); its counterparty is then not known |
| locks | a holding locked for any other reason (an allocation for a trade) still counts in the balance until it leaves |
| tokens | the participant caps a token's lifetime; the reader asks its identity provider for fresh ones |
