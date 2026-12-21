# confidential-books: Aptos Confidential Assets

Books for a confidential balance in Aptos's own confidential asset module (`0x1::confidential_asset`, part of the Aptos
framework): each transfer's amount and every balance are encrypted (twisted ElGamal on Ristretto255, in 16-bit chunks), and who
paid whom is public, as are the amounts of deposits and withdrawals. On mainnet only APT is allowed so far; governance can allow
other assets.

Family: `decrypt` · method: `aptos-confidential-decryption-key` · revocable: `forward` (the key cannot be withdrawn; the account
can replace it on the network, and from then the key reads nothing new).

## The grant

The account's **decryption key** for the asset: 32 bytes, in hex. It is not the account's signing key: the module accepts a
transaction only when the account signs it, so the decryption key cannot spend. The key the account registered for the asset is
on chain, and the reader refuses a key that has never been the account's. It refuses the account's signing key too (as Aptos
writes it, `ed25519-priv-0x…`, or as bare hex that gives the account's own address), and a recovery phrase.

The grant names the account (`aptos:<chain id>:<address>`, the address in long form) and the asset
(`aptos:<chain id>/fungible:<metadata address>`; APT is `0xa`).

## How it reads

The first endpoint is an Aptos indexer (GraphQL), which finds the account's confidential activity, the transfers it received
among it. The second is a fullnode (REST): each transaction is read again there, every amount is opened, the transactions the
account sent are checked against the indexer's list, and the balance is read now for the tie-out. Nothing is opened anywhere but
here: the reader carries its own decryption (src/elgamal.ts, with `@noble/curves`), checked against Aptos's SDK on random keys and
amounts, and needs no package of Aptos's.

| movement | first read | second read |
|---|---|---|
| public to private (a deposit, always into the depositor's own balance) | the deposit's amount, which is public | what it added to the pending balance, opened |
| private to public, or paid to another's public balance | the withdrawal's amount, which is public | what it took from the available balance, opened |
| paid confidentially | the transfer, opened from its own ciphertext | what it took from the available balance, opened |
| received confidentially | the transfer, opened from its own ciphertext | what it added to the pending balance, opened |

Rolling a pending balance over, and normalizing, move nothing: each is checked against the movements before it. A transfer to
oneself is no movement. The tie-out: the movements add up to the balance on the network now, available and pending, opened.

Where the account has replaced its key, a read with the earlier key covers what came before the replacement and says it stopped
there; a read with the new key begins with the balance the replacement carried, and cannot open what came before it.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material company.dk --month 2026-12 \
      --endpoint https://api.mainnet.aptoslabs.com/v1/graphql --endpoint https://fullnode.mainnet.aptoslabs.com/v1 --out books/

With `--fees`, the gas the account paid for its own transactions is listed beside its books, in APT. Aptos Labs' public
endpoints allow a small amount of use without a key: a long history is asked again, patiently, as they allow.

## Test

On Aptos devnet, where the module is switched on for every asset (on testnet it is deployed and not switched on):

    npx tsx test/setup.ts          # the test accounts, funded from devnet's faucet
    npx tsx test/scenario.ts       # the month
    OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

or `bash test.sh aptos`, from the library's top, which makes new accounts each run. `test/scenario.ts` runs a month in APT: the
company deposits 2; the customer deposits 1 and pays it 0.12345678 and 0.0777; the company pays the supplier 0.25 and 0.31005,
withdraws 0.04 to its own public balance and 0.0099 to the supplier's. The company holds 1.59120678. After the month the
supplier replaces its key and is paid 0.01 under the new one. `test/conformance.ts` writes twelve cases: each account's month,
the company from the middle of the month and narrowed by ledger versions, the supplier's first key from its replacement (none of what came after) and through
it (stopped there), its new key from the replacement, and four refusals (another account's key, the signing key both ways, a
recovery phrase).

Run on 21 Dec 2026 on Aptos devnet: the month, then the twelve cases, all passed, with no host contacted beyond the two
endpoints, and every good read also in two halves (11 cuts).

Devnet is wiped from time to time, and its chain id changes with it: the reader accepts any Aptos chain id, and a network where
the module is not switched on is refused in words.

## What varies

- The SDK of Aptos (`@aptos-labs/ts-sdk`) is under Aptos's own licence (Innovation-Enabling Source Code Licence), not an open
  one: the reader does not use it. Only the test scripts do, to make the month's transactions.
- An auditor key named by governance, or one the sender adds, reads the transfer amounts encrypted to it; this reader reads with
  the account's own key only.
