# confidential-books: Fairblock

Books for a confidential balance in Fairblock's Stabletrust contract (its ConfidentialMirror), where balances and the amounts of
transfers are encrypted (homomorphic ElGamal) and who paid whom, and every deposit and withdrawal, are public. CUSD, Fairblock's
confidential dollar, and the stablecoins Stabletrust Pay carries are held this way. Fairblock runs it on Ethereum, Arbitrum and
Base, and on Base Sepolia, Ethereum Sepolia and Arbitrum Sepolia as test networks.

Family: `decrypt` · method: `fairblock-homomorphic-key` · revocable: `none` (the key cannot be withdrawn).

## The grant

The account's **homomorphic key**, which its wallet derives from one signature (Fairblock's `DeriveElGamalKey` typed data, for one
chain and contract): 64 bytes in base64, its public key and its secret, as Fairblock's SDK gives it (`ensureAccount`). It opens the
account's balances and the amounts sent to and from it, and signs nothing; the wallet's own key, which can spend, is refused, as is
a recovery phrase. The account's public key is on the contract (`getAccountCore`), and the material is refused unless it is that
key's own, and its secret is held to it first, with Fairblock's own software: an amount encrypted to the public key must open
with it.

The grant names the account (`eip155:<chain>:<address>`) and the asset (`eip155:<chain>/fblock:<contract>/<token>`): the token
held in Fairblock's contract.

## How it reads

Each operation is asked for in one transaction and carried out by Fairblock's network (FairyRing) in a later one, which says
whether it went through and carries the balances after it, encrypted; the reader books it there. It reads the account's balance
just before the period from the contract's state, and the period's events from there; the opening and the movements are then held
against the contract's own balance at the period's last block. An endpoint that keeps no state that old is said so
(`period-unavailable`): read such a period with an archive endpoint.

| movement | first read | second read |
|---|---|---|
| public to private (a deposit) | the amount, which the request states | what it added to the available balance, opened |
| private to public (a withdrawal) | the amount, which the event states | what it took from the available balance, opened |
| paid | the transfer, opened from what its proof encrypts to the sender | what it took from the available balance, opened |
| received | the transfer, opened from what its proof encrypts to the recipient | what it added to the pending balance, opened |

Moving the pending balance to the available one moves nothing, and is checked against the movements before it. What did not go
through moved nothing. A request is known by who asked and its number: each account's requests are counted on their own.

Fairblock's software opens values up to 42,949,672.95; one above that is said so, as a value not read. A request made before the
period and carried out in it is looked for in the week before the period; one not found there leaves the amount to the balance
step alone, and the read says so.

Amounts are in the contract's own scale, hundredths of the token (its SDK turns a token amount into that scale before it asks, and
drops what is less than a hundredth). Fairblock's own WASM, from its SDK (`@fairblock/stabletrust`, pinned), opens each value.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material company.key --month 2026-12 \
      --endpoint https://mainnet.base.org --endpoint https://base-rpc.publicnode.com --out books/

## Test

On Base Sepolia, through Fairblock's live contract and network, with Circle's test USDC (faucet.circle.com):

    MNEMONIC_FILE=<a test mnemonic> SCENARIO=<file> npx tsx test/scenario.ts
    SCENARIO=<file> MNEMONIC_FILE=<…> OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

or `MNEMONIC_FILE=<…> bash test.sh fairblock`, from the library's top. The mnemonic's first account is the company: it needs a
little Base Sepolia ETH and some 7 test USDC, and sends the customer and the supplier what they need. The month: the company
deposits 5.00; the customer deposits 2.00 and pays it 1.23 and 0.45; the company pays the supplier 2.50 and 1.10 and withdraws
0.40. The company holds 2.68. `test/conformance.ts` writes nine cases: each account's month, the company from the middle of the
month and from between its deposit's request and its carrying-out, and four refusals (another account's key, the wallet's key, a
recovery phrase, the account's public key with another secret).

Run on 21 Dec 2026 on Base Sepolia: the month, then the nine cases, all passed, with no host contacted beyond the two endpoints, and every good read also in two halves (11 cuts).

## What varies

- Fairblock's SDK is young (2.0.x), and its contract an upgradeable one: events and their shapes may change.
- An account can also use Fairblock's anonymous flows (`anonymous-client`), which this reader does not follow.
