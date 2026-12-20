# confidential-books: Avalanche eERC (encrypted ERC-20)

Books for accounts on an eERC token, Avalanche's encrypted ERC-20 standard: balances and amounts are encrypted on chain;
senders, receivers and times stay public. eERC is a set of contracts, not a chain: it runs on Avalanche's C-Chain and on
any EVM chain that deploys it. This is an adapter ([spec/adapter.md](../spec/adapter.md)), family `decrypt`, with two
methods:

| method | material | reads | revocable |
|---|---|---|---|
| `eerc-owner-key` | the account's BabyJubJub key (it reads; the account's Ethereum key submits transactions) | the account's movements | `none` |
| `eerc-auditor-key` | the token's auditor BabyJubJub key | every account on the token (or the grant's one), while the key is the token's auditor | `forward`: the token's owner names a new auditor; the old key still opens everything before |

The grant names the token in its assets: `eip155:<chain>/eerc:<contract>` for a standalone eERC, and
`eip155:<chain>/eerc:<contract>/<ERC-20>` for a converter, which wraps one or more ERC-20s. The material is the private
key, a decimal or 0x number. It must be the key the token's registrar holds for the grant's account (owner), or for an
address the token has named its auditor (auditor); otherwise it is refused.

## How it reads, and how each amount is confirmed

With the owner's key, the owner's balance is read at the block before and after each block it moved in, two
independent ways: its PCTs (Poseidon ciphertexts) opened and summed, and its ElGamal ciphertext, which cannot be
decrypted to a number but confirms one. The step is the movement. Then:

| movement | reads |
|---|---|
| paid | the balance step (PCTs), the balance step (ElGamal) |
| received | the amount's own PCT for the owner, opened; the balance step, both ways |
| deposit (`public to private`) | the event's public amount; the wrapped ERC-20's own transfers in the transaction; the balance step, both ways |
| withdrawal (`private to public`) | the same |

Several of the owner's movements in one block share the step: each is confirmed by the step equalling their sum (and a
single payment out among them is the step less the others). A deposit states its amount in the ERC-20's units, which
the eERC converts to its own (a remainder goes back as "dust"); the reader converts the same way.

With the auditor's key: each private mint, transfer, burn and withdrawal carries its amount for the auditor named at
the time, and the event names that auditor. A transfer, mint or burn is read once (`ONE READ ONLY`: the event carries
the amount for the auditor alone); a withdrawal also states its amount in public, and a converter's deposits and
withdrawals move the wrapped ERC-20, so those are read two or three ways. The token's `AuditorChanged` events say when
the key was the auditor: a read that runs past a change stops there (`covered.stopped`); one that begins before the
key was named begins after the last private movement it could not read. An account that moved privately while the key
was not the auditor gets no balance: it is not known to the key.

An auditor's read goes through the token's events from its first block. With `--state` they are kept between reads, and
`cbooks follow` ([core](../core/README.md#following-the-networks)) keeps them ahead of any read.

A converter's private transfer event does not say which of its ERC-20s moved. With one ERC-20 that is never in doubt;
with several, the reader takes it from the call, and a transfer made through another contract says `COULD NOT READ`.

## A proof

A view made with either method carries a proof ([spec/proof.md](../spec/proof.md)): whoever receives it can read the same period
again from the network, with no key. A PCT and an ElGamal ciphertext both open with one thing, the private key's product with a
point of the ciphertext's own. The proof is those products, each shown to be of the registered key without showing the key, and
the amount each balance came to.

- With the owner's key it shows the balances, by their ElGamal ciphertexts, and each payment received. The contract still lists
  some payments from before the period, one by one: the proof does not open those.
- It can also be of the balances alone ([summary](../spec/summary.md)).
- With the auditor's key it shows one account's payments. That account's balance is the sum of all its payments, so it is shown
  only where the first of them is in the period.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material owner.key --month 2026-12 --endpoint <archive rpc> --out books/

## Test

The test reads a real eERC on a local chain, with every proof made by eERC's own circuits. eERC's code is under Ava
Labs' Ecosystem License, so none of it is copied here: this reader uses open libraries (`maci-crypto`,
`@zk-kit/baby-jubjub`), and the scenario runs inside a checkout of eERC.

    git clone https://github.com/ava-labs/EncryptedERC && cd EncryptedERC && npm ci
    cp <this folder>/test/scenario/month-scenario.ts scripts/
    npx hardhat node &                                    # a local chain
    npx hardhat run scripts/month-scenario.ts --network localhost
    cd <this folder> && npm ci && EERC_SCENARIO=<checkout>/scenario.json OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

If `npm ci` cannot download its trusted-setup file, put Ethereum's perpetual powers of tau at
`~/.zkit/ptau/powers-of-tau-15.ptau`:
`https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_15.ptau`.

The scenario: a converter eERC with 2 decimals over a 6-decimal test dollar. Alice deposits 600.123456 and 400 in one
block (credited 600.12 and 400.00, the rest returned as dust), pays Bob 250, Bob pays her 50, she withdraws 100; then
the token names a second auditor, and Alice pays Bob 30. Its cases: Alice's and Bob's months by their own keys
(670.12 and 230.00); Bob's key under Alice's grant and the auditor's key under Alice's grant (refused); auditor 1 on
every account through its replacement (stopped there), on Alice's before it (700.12), and from it (none of what came
after); auditor 2 from when it was named, and from before (it begins after the last payment it cannot read); a key
never the auditor and Alice's key under an auditor's grant (refused).

## What varies

| variable | here |
|---|---|
| mode | converter (wraps ERC-20s; name the ERC-20 in the asset) and standalone (a token of its own) |
| decimals | the eERC's own; a converter deposit converts to them and returns the rest ("dust") |
| auditor | named by the token's owner; a new auditor is named for what comes after only |
| owner keys | eERC wallets derive the owner's key from a signature; this reader takes the key itself |
| memos | eERC's encrypted messages (`PrivateMessage`) are not read yet |
| proving | the circuits come from eERC; a reader needs none of them |
