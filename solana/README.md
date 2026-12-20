# confidential-books: Solana

Books for Solana Token-2022 confidential transfers, read with the account owner's decryption keys or with the mint's
auditor key; and of the wallet's SOL beside them. It is an adapter ([spec/adapter.md](../spec/adapter.md)), written in Rust, with three methods:

| method | reads | material |
|---|---|---|
| `solana-ct-owner-keys` | one token account, its whole history | the owner's ElGamal and AES decryption keys |
| `solana-ct-auditor-key` | every account on a mint (or the grant's one), while the key was the mint's auditor | the auditor's ElGamal key |
| `solana-wallet` | a wallet's SOL: every fee it paid, and what else came and went | none: anyone can read it |

The books are of the account's CONFIDENTIAL balance, pending and available together. A deposit is money into it from
the account's public balance, a withdrawal money out to it. The public balance's own movements (mints, public
transfers) are not in these books, since anyone can read them; the notes count them.

## How it reads

Every read is of finalized state. The account (or mint) is taken at one finalized slot, and its history is read up to
the same slot, so the replay and the chain's state can be compared exactly.

With the owner's keys, every amount is read two ways:

| movement | first read | second read |
|---|---|---|
| paid, to own account | the step between two available balances (AES, the sender's new balance travels with the transfer) | the amount in the transfer's proof (ElGamal, the sender's handle) |
| received, from own account | the amount in the transfer's proof (the recipient's handle) | the rise in the available balance when the pending balance is applied, or, if it is not yet applied, the pending balance on the chain |
| public to private (deposit) | the Deposit instruction's amount (public) | the account's public balance step over the same transaction |
| private to public (withdrawal) | the Withdraw instruction's amount (public) | the available balance's step, and the public balance step |

Then the account's own state at the read's slot (available and pending, decrypted) must equal what the replay adds up
to; if it does not, every movement says so (`COULD NOT CONFIRM`). A movement to or from another account of the same
owner is `to own account` / `from own account`.

With the auditor's key: each transfer carries its amount encrypted to the mint's auditor, so the auditor reads each
transfer once (`ONE READ ONLY`, with the reason); deposits and withdrawals are read twice, as above. The mint's own
history says when the issuer named the key and when it was changed: the read covers that time only. A read that runs
past the change stops there (`covered.stopped`); one that begins before the key was named begins after the last
transfer it could not read. An account that moved confidentially before then gets no balance: its opening is not
known to this key. On a mint that charges a transfer fee above zero, what a recipient received is the amount less the
fee, which the auditor does not read: those movements say so. (The owner's keys do read it: what came in is what arrived.)

What a payer wrote on a payment is in its `reference`: the memo right before the transfer, which is where Token-2022 wants one
on an account that requires them, or, in a transaction with one transfer and one memo, that one. `cbooks request`
([payment requests](../spec/payment-request.md)) tells a payer to put the invoice's number there. Anyone can read a memo, though
not the amount beside it. The payer's wallet has to be one that can add it: spl-token 5.7 cannot on a confidential payment (its
`--with-memo` goes on the first transaction it sends, a proof's, and is refused). Without one, the exact amount is what is left.

## Read again without a key

A read can leave a [proof](../spec/proof.md), with which anyone reads the same from the network, holding no key (`src/proof.rs`). The
owner's:

- **None is missing.** Token-2022 keeps a balance as an ElGamal ciphertext, and adds and subtracts the transfers' own. Every step
  since the account was made is done again on the encrypted balance, deposits and fees included, and must give the one the account
  holds now, byte for byte.
- **Each amount is the network's.** Solana's own zero-ciphertext proof, 96 bytes: the transfer's ciphertext, less the amount shown,
  encrypts nothing. The ciphertext and the account's key are taken from the network, never from the proof.
- **The balances** before the period and after it are proven in the same way, and differ by the movements.

It can also be of [less](../spec/summary.md), and then opens no payment:

- **Totals.** Ciphertexts add up as their amounts do, so anyone can add the period's payments of each kind together, and only the sum
  is opened.
- **Balances** alone.
- **At least** so much at the end: a commitment to what is above it, with Solana's own proofs that it is to the same number as the
  balance's ciphertext, less that much, and that the number is not below zero. How much was held stays shut.
- **Never below** so much: the same, before the period's first step and after each that took money out. The checker finds those steps on
  the network, so none can be left out. What comes in cannot lower a balance: the network has every amount proven not to be below zero.

A step this reader does not know, such as a withheld fee paid into the account, leaves the encrypted balances different: then no
proof is made, and the read says why.

An auditor key's read of one account leaves a proof too: each transfer carries its amount encrypted to the mint's auditor, and that
ciphertext is shown to be of the amount in the same way, for the key the mint's history names. What the account held is the sum of
all its payments, so it is shown only where the first of them is in the period.

## Use

    cargo build --release
    ./target/release/cbooks-solana export-keys <wallet keypair> <keys file>     # the owner's two decryption keys
    ./target/release/cbooks-solana auditor-key <keys file>                      # a new auditor key; prints its public half
    npx tsx ../core/cbooks.ts read --grant grant.json --material <keys file> --month 2026-12 --endpoint <rpc> --out books/

`export-keys` derives the two decryption keys from the wallet once, exactly as the wallet does (spl-token-cli 5.7), into
one keys file readable by this user only. Neither key can sign or spend: a wallet keypair given as material is
refused. The grant names the token account (`solana:<genesis hash, first 32>:<token account>`) for the owner's keys, or
the mint in its assets (`solana:<…>/token:<mint>`) for the auditor's.

A wallet's SOL takes no key. The grant names the wallet, and is of the family `public`:

    npx tsx ../core/cbooks.ts read --grant wallet.json --month 2026-12 --endpoint <rpc> --out sol/

The network gives what a wallet held before and after each of its transactions. Each must begin where the one before it ended, and the last
leave what the wallet holds now, so that one that an endpoint leaves out shows; nothing older than the period is read for it. A transaction
that failed is among them, as it cost its fee all the same. The other side is named where one other account alone gained or lost as much (a
token account that was opened for rent, a payer), and is otherwise `several accounts`.

## Limits

- A transfer made by a program (a multisig such as Squads calling Token-2022) is read from the transaction's inner
  instructions. That path has not been tested on a chain yet.
- A proof kept in a record account rather than in an instruction is not read: the movement says `COULD NOT READ`.
- The auditor's read goes through every transaction on the mint since it was made, public transfers too, to find the
  confidential ones. With `--state` those are kept between reads ([spec/history.md](../spec/history.md)), amounts still
  encrypted, and `cbooks follow` ([core](../core/README.md#following-the-networks)) keeps them ahead of any read, so it is done
  once. Solana's public endpoint gives about one transaction a second (with refusals waited out):
  a busy mint needs an endpoint of your own, and patience, the first time.
- An owner's read keeps nothing: the history of one account would show whose it is.

## Test

On a local chain, never a public network, with exact copies of mainnet's Token-2022 and Record programs:

    solana program dump --url mainnet-beta TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb token2022-mainnet.so
    solana program dump --url mainnet-beta recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 record-mainnet.so
    solana-test-validator --ledger test-ledger --reset --quiet --limit-ledger-size 500000000 \
      --upgradeable-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb token2022-mainnet.so none \
      --upgradeable-program recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 record-mainnet.so none \
      --deactivate-feature zkdoVwnSFnSLtGJG7irJPEYUpmb4i7sGMGcnN6T9rnC

Then, in another terminal (needs `spl-token` 5.7):

    cargo build --release
    cargo build --release --manifest-path test/memo/Cargo.toml          # pays with a memo, which spl-token cannot
    OUT=<scratch> python3 -I test/conformance.py && npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

`scenario.sh` makes each test month on a new mint, with throwaway keys made on first run, and returns when everything
it did is final. `test/conformance.py` makes one month on a mint whose issuer names auditor A, with a payment to a
second account of the company's own, and a memo on two of the payments; then the issuer rotates the auditor to B and the company pays alice 77.77, which
alice leaves pending. Before that, a stranger does what one can to accounts that are not its own (`test/memo/src/bin/stranger.rs`): a payment whose proof is
then replaced by another's at the same address, and a deposit and an `apply` on its own account that name the company's after it, where
Token-2022 looks at nothing. None of it may be in the company's books. The company also tries to pay more in the open than it has, which fails and costs its wallet the fee.
Its 23 cases: the wallet's SOL, set beside the network's own figures for each of its transactions, and the same from the rotation on; the company's month (closing 88,031.04), one on a mint set up as PYUSD is (88,358.81), alice's with the pending payment, the
second account's; three refusals (alice's keys under the company's grant, the company's wallet keypair, an auditor
key under an owner's grant); auditor A on the company before the rotation (88,108.81) and on every account through it
(stopped there); A from the rotation and A after it (none of what came, stopped); B from the rotation (the 77.77) and
from before it (begins late); B on the customer's account, whose balance it cannot know (none stated); a key that was
never the auditor, and owner keys under an auditor's grant (refused). `test/followed.py`, run last, keeps the mint's history
from nothing, counts it against the chain without the reader, and has the auditor's nine cases read again from it. The owner's
months are each read again by their proofs.
