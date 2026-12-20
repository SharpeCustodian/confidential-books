# confidential-books: Hinkal

Books for a Hinkal private balance: tokens held in Hinkal's shielded pool on Ethereum, Base, Arbitrum, Polygon, BNB Chain,
Arc and others (Polygon's "Privately Send" runs on it). Inside the pool, amounts, senders and recipients are encrypted
notes; shields and withdrawals are public at the boundary.

Family: `view` · method: `hinkal-nullifying-key` · revocable: `none`.

## The grant

The account's exported **nullifying key** (`getNullifyingKey()`). It opens the account's notes and computes their
nullifiers, so it sees what was spent. It cannot spend: that takes the spending key. Treat it like a viewing key with full
history.

The reader asks only the endpoints you give it, and sends nothing to Hinkal. It uses the cryptography in Hinkal's SDK (MIT)
and none of its sessions: starting one, even a read-only one, sends the account's address to Hinkal's server.

Hinkal's default way of *sending* (`generateProofRemotely`, on by default) gives the account's nullifying key to Hinkal's
enclave to build each transaction. That is the wallet's choice, and reading does not need it.

It is an adapter ([spec/adapter.md](../spec/adapter.md)). The grant names the account (its public address, its Hinkal
identity) and the token in its assets as the pool holds it: `eip155:<chain>/hinkal:<pool>/<ERC-20>`, which keeps the
private balance apart from the address's public one. The material is the nullifying key.

The key alone decides which notes are read, and nothing on the chain says whose it is: anyone can pay out of their own
private balance to another's address, so what the chain shows ties a key to no one. The grant therefore carries the
account's signed [statement](../spec/grant.md#the-statement) over the grant, which names the key by its fingerprint
(`cbooks statement --grant grant.json` prints what to sign). It is a signature of its own: never the one Hinkal's app asks
for at sign-in, from which the spending key is derived. Without it, or with another's, nothing is read.

A note made before a period can be spent in it, so the read replays the pool from its deployment (found by the contract's
code) to the present, and cuts the period from it. The first read is slow: on Arc testnet, some 23.5 million blocks at
about 10,000 a page, and its public endpoint answers about 60 questions a minute, so about 40 minutes. Give a folder with
`--state` and the pool's public events are kept there, the same for every account and checked on every load, so that the next
read fetches only what is new: well under a minute, the day after. `cbooks follow`
([core](../core/README.md#following-the-networks)) keeps them there ahead of any read. The notes are decrypted afresh each
time and never written.

## How it reads

From the pool's own contract events, opened here:

- `NewCommitment(commitment, index, encryptedOutput)`: a new note, which must give the event's commitment. One made with a
  proof is encrypted to its owner (libsodium boxes are authenticated). One made on chain, such as a deposit without a proof,
  has a negative index and says its amount in public; it is the account's when its pair of points answers to the key.
- `Nullified(nullifier)`: a spent note. The account's are matched by the nullifiers of its notes.

Each transaction is classified by its public flows, because a deposit can also spend and merge earlier notes.

| movement | first read | second read |
|---|---|---|
| shield (`public to private`) | the token transfer into Hinkal (second endpoint) | the notes' net change, less the transaction's other public flows |
| withdrawal (`private to public`) | the token transfer out to the account's address | the same |
| payment to a public address (`paid`) | the token transfer out to anyone who is neither the account nor the sender | the same |
| relayer fee (`fee`) | the token transfer out to the transaction's sender, who relays it | the same; beside a private payment, the pool's contract |
| private payment or receipt (the other side `hidden`) | the decrypted notes, less the public flows | the pool's contract (second endpoint), at the last block read |

The pool's contract numbers its notes one after another and says how many there are, so the notes read must run to its last
without a gap: none is missing. And it says of any nullifier whether it was used: of each note the movements leave the
account, it is asked whether that note was spent. Together they say that the account holds what the movements add up to.

A note can be made *blocked*, which Hinkal's own app leaves out of the balance it shows. The books count it, since the
account holds it, and say how much is in such notes.

Public flows out of Hinkal are the account's only in transactions where it spent its own notes. In someone else's
payment to it, the relayer's fee is the payer's.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material nullifying.key --month 2026-12 \
      --endpoint <rpc> --endpoint <second rpc> --state state/ --timeout 120 --out books/

## Test

On Circle's **Arc testnet**, against Hinkal's live contracts, with testnet USDC (Arc's gas token too) from Circle's
faucet:

    npx tsx test/notes.ts                    # on no network: notes made on chain, and a small pool with and without holes
    MNEMONIC_FILE=<file> OUT=<scratch dir> npx tsx test/scenario.ts
    MNEMONIC_FILE=<file> SCENARIO=<scratch dir>/scenario-hinkal.json OUT=<scratch dir> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json --timeout 120

The scenario: Alice shields some, and 0.2 more without a proof (a note made on chain), pays Bob 0.5 privately, Bob pays her
0.2, she withdraws 0.4 to her own address and sends 0.1 to a vendor's; and Bob sends 1.3 from his private balance to Alice's
address. The closing balance expected is the one Hinkal's own session shows, and the expected relayers' fees are read from
the chain's public transfers, not from the reader. Its cases: Alice's month by her key; Bob's by his, an account that never
deposited; Alice's again with her address in lower case; and Bob's key under Alice's name, with the statement she made for
her own key and with his signature, both refused although his balance paid her address. The
first read of the whole pool takes about 40 minutes on Arc's public endpoint; from the 5 MB of public events it kept, a read
takes about half a minute.

The pool's numbering, its record of spent notes and its notes made on chain are also checked against
Hinkal's live pools on Ethereum and Polygon (52 notes, none missing; 17 of them made on chain, each rebuilt to its
commitment). No account was read there.

## What varies

| variable | here |
|---|---|
| a new kind of note | nothing on the network says what an account holds, so the balance is made from the same notes as the movements. One of a kind this reader does not know would be missing from both, and no check here would show it: follow what Hinkal announces |
| NewTransaction | some deployments also emit the public amount (`NewTransaction`); Arc testnet's does not, so the reader does not rely on it |
| Arc's USDC | Arc logs each USDC transfer twice (its native system address and the ERC-20 view); the reader counts the ERC-20 view's |
| ESM | Hinkal's ESM build imports lodash's named exports, which Node's ESM loader rejects; the reader loads its CommonJS build |
