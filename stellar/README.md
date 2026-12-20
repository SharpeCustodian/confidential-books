# confidential-books: Stellar confidential tokens

Books for an account of a Stellar confidential token: OpenZeppelin's confidential token (`stellar-contracts`,
`packages/confidential`), which wraps any SEP-41 token. Balances and transfer amounts are hidden; senders, receivers,
deposits and withdrawals are public.

Family: `decrypt`. Two methods, neither of which can spend:

| method | key | reads | revocable |
|---|---|---|---|
| `stellar-confidential-viewing-key` | the account's viewing key `vk` | that account | `none`: a viewing key cannot be withdrawn once shared; the account can move to a fresh one |
| `stellar-confidential-auditor-key` | the auditor's key for the account's auditor id | every account bound to that id, from when the key became the registry's | `forward`: the registry's manager can rotate the key; the old key still opens what came before, nothing after |

## The grant

**Viewing key.** The account's `vk` is derived one way from the spending key, so it opens amounts and balances and can
sign nothing: every spend needs a proof over the spending key. The reader first checks that `vk·H` is the public
viewing key the account registered, and refuses any other key.

**Auditor key.** Every account names an auditor id when it registers, and every transfer and withdrawal carries
ciphertexts to the sender's auditor and the recipient's (`docs/protocol/auditing.md`), keyed by ECDH with the
transfer's `R_e`. The sender channel opens the amount, the sender's new balance and its blinding; the recipient
channel opens the amount and its blinding. So the auditor's key reads everything the viewing key reads, for every
account bound to its id, and opens both commitments too. The reader looks up the registry the token names (its
instance storage, key `Auditor`) and its `get_key(auditor_id)`, and refuses a key whose `k·H` differs.

## How it reads

The reader replays the account's events with the protocol's own wallet rules:

| event | what the viewing key opens | what the auditor key opens |
|---|---|---|
| deposit | nothing to open: the amount is public; it enters the receiving balance | the same |
| transfer in | the amount, from `ṽ` with ECDH(vk, R_e); its blinding too | the amount and its blinding, from `ṽ_aud,r` and `r̃_aud,r` |
| transfer out | the amount, from `ṽ` with the account's own ephemeral key (derived from vk and the salt) and the payee's public viewing key; and the new balance, from `b̃` | the amount, the new balance and its blinding, from `ṽ_aud,s`, `b̃_aud,s` and `r̃_aud,s` |
| withdraw | the new balance, from `b̃` (the amount is public) | the new balance and its blinding, from `b̃_aud,s` and `r̃_aud,s` |
| merge | no movement: received funds become spendable | the same |

Each movement is read twice: its own amount, and the account's committed balance. Every outgoing proof publishes the new
balance (`b̃`, or `b̃_aud,s` for the auditor), bound to the commitment by the proof, so the balance before (replayed)
minus the balance after must equal the amount. That checkpoint also confirms everything received and merged before it.
The Pedersen commitments the contract stores must then open to the replayed balances, value and blinding, which
confirms everything since; that last read comes from the second endpoint. A wrong amount anywhere cannot open them.

The replay starts at the account's registration, so the endpoint must still hold it. Stellar RPC keeps about a week; an
older account needs an archive endpoint, and without one the read is refused (`period-unavailable`), never returned
short. An auditor key reads from when the registry made it the id's key until it was rotated away. A read across a
rotation covers up to the rotation and says so; what came after is encrypted to the next key. A key that took over
after an account's history began would need to re-anchor on that account's next checkpoint, which this adapter does
not do yet: it refuses such a read.

## Read again without a key

A read can leave a [proof](../spec/proof.md), with which anyone reads the same from the network, holding no key
(`src/proof.ts`). It needs neither the spending key nor a circuit, which OpenZeppelin's own design for disclosure does.

- **Each payment** is masked by a secret its two sides share. The proof gives that secret, and shows without the key that it is
  theirs (`core/same-key.ts`). It opens that payment and no other. The payment's own one-time secret is never handed over: it
  would open the sender's auditor channel too, and with it the balance the payment left behind.
- **The balances** before the period and after it: the amounts and blindings that open the account's two commitments, which the
  network shows as they stood before any transaction. The payments must make up the difference, so none can be missing. This also
  shows how each balance was split between what could be spent and what was still to be merged, which the view does not.

One of the balances alone ([summary](../spec/summary.md)) holds only the second.

With the auditor's key the secret is the one that key shares with the payment, and the registry says whether it was the account's
auditor's when the payment was made. It opens the channel the payment carries for the auditor: the amount and, where the account
paid, how much of its balance could be spent afterwards.

Where only one of the two ends can be opened, the payments between give the other. Where neither can, because the history the endpoint
keeps begins too late to know what the account held, the payments are proven and the balance is said not to be. The checker's endpoint must still keep the period: Stellar's public ones keep about a week.

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)): it is read through the front door.

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material vk.txt --month 2026-12 \
        --endpoint https://soroban-testnet.stellar.org --endpoint https://soroban-rpc.testnet.stellar.gateway.fm --out books/

The grant names the confidential token in its `assets` (`stellar:testnet/ctoken:C…`) and, for the viewing key, the
account. An auditor-key grant without an account reads every account on the token bound to the key's auditor id. The
material file holds one field element in hex: the viewing key, or the auditor's secret. The spending key is never asked
for.

## Test

1. **The cryptography against the specification's conformance vectors.** These cover Poseidon2, both auditor sponges,
   ECDH, commitments, the address encoding and the derivations: 15 vectors, all reproduced.

       VECTORS=<stellar-contracts>/packages/confidential/circuits/lib/testdata npx tsx test/crypto.ts

2. **Two endpoints, each at a ledger of its own.** Made up here: what is used of a contract's entry must be the same on
   both, and what moves by itself (the balance of someone who is paid all the time, a token's supply) need not be.

       npx tsx test/two.ts

3. **The shared test, on Stellar testnet**, against OpenZeppelin's contracts with real proofs. You need the pinned
   toolchain (nargo 1.0.0-beta.11, bb 0.87.0, with which the verification keys come out as the published ones, byte for byte), Rust with
   `wasm32v1-none`, and the Stellar CLI. A test wallet (`test/wallet.ts`, which holds spending keys and is not part of
   the reader) makes the activity:
   - Alice and Bob register, and deposit 1,000 and 100.
   - Alice pays Bob 250; Bob pays her 50; she withdraws 100; Bob pays her 30, which she leaves unmerged.
   - Then the registry rotates auditor 0 to a second key, and Bob pays Alice 10 with a proof made against the new key;
     she merges, pays him 15, and he pays her 5, which she leaves unmerged.

       PATH=$HOME/.cargo/bin:$PATH stellar contract build --package <each of confidential-verifier-example,
           confidential-auditor-example, confidential-allowlist-policy-example, confidential-compliant-token-example>
       npx tsx test/auditor-key.ts <scratch dir>
       OZ=<checkout> CFG=<scratch dir> bash test/testnet-deploy.sh
       OZ=<checkout> CFG=<scratch dir> npx tsx test/scenario.ts
       OZ=<checkout> CFG=<scratch dir> npx tsx test/rotate.ts
       CFG=<scratch dir> OUT=<scratch dir>/cases npx tsx test/conformance.ts
       npx tsx ../core/cbooks.ts conform <scratch dir>/cases/conformance-case.json

   Homebrew's Rust, when first on the PATH, has no `wasm32v1-none` target, hence the PATH; `stellar contract build`
   takes one package at a time.

   Its nine cases (a token made so: `CCYTVZZ463IL24LQKLCEBBO5YURLVOX36BRYEWUD6HMNZN34PXI37N23`):
   - **Viewing key:** Alice's eight movements, each read twice; balance 730.
   - **First auditor key, to the rotation:** Alice's five movements, balance 730; and every account it reads, Alice's
     and Bob's: nine movements.
   - **First auditor key, after the rotation:** none of what came after; the read reports it covered only up to the
     rotation.
   - **Second auditor key, from when it was named:** Alice's three movements since. Her merge and her payment to Bob show
     her balance, and what she held when the key was named (730) is worked back from it. Asked for a month that began
     earlier, it reads the same and says where it began. On every account: Bob has not merged since, so his balance is not
     known to this key, and none is stated.
   - **Refused:** Bob's viewing key under Alice's grant and a key the registry never held (`material-refused`).

## What varies

| variable | here |
|---|---|
| privacy today | OpenZeppelin's verifier accepts only non-zero-knowledge UltraHonk proofs for now, and their documentation does not yet guarantee that proofs hide amounts. The reader is unaffected: it reads the protocol's ciphertexts |
| spenders | what a delegate pays the account, out of what another set aside for it, is read as any payment in. An account that itself sets money aside (`set_spender`), or whose money a delegate spends, is not followed yet and is refused; in an auditor's read of a whole token it is named as a problem, and the others are read |
| auditor key rotation | each key reads its own stretch, from the registry's events. One that took over mid-history reads from there: the account's balance is known once it has merged and then paid or withdrawn, and the balance before that is worked back from it. The payments in before then have one read |
| compliance extension | `clawback` and `recovered`: as for spenders, for the account they name |
| event history | Stellar RPC keeps about a week, and scans about ten thousand ledgers a request: the reader pages to the latest ledger. An account registered before what the endpoint keeps is read from the oldest it has, and the read says so; an archive endpoint reads it whole. A read of every account sees those that moved within what the endpoint keeps |
| network names | `stellar:testnet` / `stellar:pubnet` (CAIP-2); the asset is the confidential token itself, `…/ctoken:<contract>`, 1:1 with its underlying |
