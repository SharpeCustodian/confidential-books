# confidential-books: Zama

Books for ERC-7984 confidential tokens (Zama's, and the tokens of its confidential vaults), read as the account's named
decryption delegate. It is an adapter ([spec/adapter.md](../spec/adapter.md)) with one method, `zama-acl-delegation`.

The grant names the account, the token(s) in its assets (`eip155:<chain>/erc7984:<contract>`) and its reader: the
delegate's address. The material is the delegate's key, which signs requests to read and holds no funds; the account's
own key, which can spend, is refused. The owner names the delegate on Zama's ACL, per token and with an expiry
(`ACL.delegateForUserDecryption`), and removes it there (`revokeDelegationForUserDecryption`). Before anything is read,
the adapter asks the ACL whether that delegation is live for every token: if it is not, nothing is read
(`access-refused`).

## How it reads

| read | how |
|---|---|
| first | the transfer's own amount: the `ConfidentialTransfer` event's encrypted amount, decrypted |
| second | the step in the account's encrypted balance across the transfer's block, decrypted before and after |

Where several of the account's transfers share a block, they share one balance step: each is confirmed by the step
equalling their sum. The opening and closing balances are decrypted at the period's first and last blocks. A mint and a
burn are money from and to outside the token: on a wrapper (cUSDC over USDC) they are wrapping (`public to private`)
and unwrapping (`private to public`); on a token issued confidential, `funded` and a payment out with no party. An
ERC-7984 payment the sender cannot cover moves 0 and still succeeds: it shows as a payment of 0, and the notes say so.

Decryption goes through Zama's relayer on Sepolia and mainnet, with the network's public key from Zama's own store.
Mainnet's relayer takes an API key, read from the environment as `ZAMA_RELAYER_API_KEY` (never from the request). For tests,
the setting `relayer: "mock"` reads from a Hardhat node running the fhEVM mock, which answers the relayer's calls itself.

## A proof

A view made with this method carries a proof ([spec/proof.md](../spec/proof.md)): whoever receives it can read the same period
again from the network, with no key and without asking Zama.

Zama's 13 key servers each answer with a piece of the amount, signed. Nine that agree settle it: even if four of them lied,
five honest ones fix it. The proof holds, for each amount, what those nine signed. The checker takes the servers' addresses
from Zama's contract on the chain, and the payments and encrypted balances from the token.

- **One amount a request.** A server signs its piece with all the amounts of the request, and does not say which one the piece
  is of: of two asked for together, the answers could be swapped. Amounts that are to be proven are therefore asked for alone,
  five at a time. 17 amounts of a Sepolia month took 11 seconds more than without a proof, and make a file of 71 KB.
- **No key is in it.** The signed request and its one-time key would have done as a proof too. They are left out: while the
  request lives, at least a day, they would open anything else its reader may open.

A proof of the balances alone ([summary](../spec/summary.md)) holds those two and no payment.

`src/kms.ts` says what the servers sign and how it is checked. The formats are those [raycash](https://github.com/raycashxyz/erc-7984-single-tx-unwrap)
wrote down from Zama's open-source servers.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader.key --month 2026-12 --endpoint <archive rpc> --out books/

The endpoint must serve state at past blocks (an archive node). `examples/read-as-delegate.ts` is the reading step alone,
with Zama's relayer SDK and nothing else.

With `--fees`, what the account paid for the transactions it sent itself is listed beside its books, in ETH ([fees.csv](../FORMAT.md)): one
more question to the endpoint for each.

`vaultBooks` (`src/vault.ts`) is called as a library and not through the front door: it asks for a whole history in one question, and
needs an endpoint that answers one. It closes the books of one depositor in a confidential vault (cUSDC, confidential shares, deposit
and withdrawal batches over a public ERC-4626 vault): the position at fair value, marked before every movement; every share claim checked
against its batch's public rate; income computed two ways.

## Limits

- Mainnet has not been read yet (it needs a relayer API key).
- The fhEVM Hardhat plugin wants `@zama-fhe/relayer-sdk` at exactly 0.4.1: it is pinned.

## Test

    npm ci
    npx hardhat test     # the vault's books on the fhEVM's in-process mock, and what Zama's servers signed (test/books)

Through the front door, on a Hardhat node running the mock (encryption simulated; the access rules and the decryption
flow are the real code):

    npx hardhat node                                                       # another terminal
    OUT=<scratch> npx hardhat run --network localhost test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

`test/conformance.ts` makes a month for the company in a confidential token (funded 100,000; payments of 2,500,
3,100.50, 1,875.25 and 400; 1,234.56 in; two payments in one block; a payment it could not cover) and in confidential
USDC (1,000 wrapped in, 100 paid, 200 unwrapped), names reader 1 for both, names reader 2 and removes it, and never
names reader 3. Its six cases: the token month (closing 93,328.81) and the cUSDC month (700) as reader 1; reader 2 and
reader 3 refused access; another reader's key and the company's own key refused as material. The two months are read again by
their proofs, and with the proofs changed. `test/books/Proof.ts` checks two real amounts signed by Sepolia's servers, and thirteen
made-up servers of which some lie.

The sample month on Sepolia (`../samples/sepolia-vault-month`) is reproduced by `scripts/sepolia-vault.ts`, which uses
test money only (see its header).
