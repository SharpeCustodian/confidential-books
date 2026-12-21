# confidential-books: Solana Privacy Rings

Books for a private balance in Solana Privacy Rings (Helius's open protocol, TSPP, [helius-labs/privacy-rings](https://github.com/helius-labs/privacy-rings)),
in its Default Ring: each payment's asset and amount are encrypted, and who paid whom is public. A private balance is a set of
outputs (UTXOs) in one tree on Solana, each encrypted to its owner's viewing key.

Family: `view` · method: `privacy-rings-derivation-seed` · revocable: `forward` (the seed cannot be withdrawn; the wallet can
replace its viewing key in the protocol's registry, and from then the seed reads nothing new).

## The grant

The account's **derivation seed**: its wallet's Ed25519 signature over the protocol's derivation message, from which the wallet
itself derives its two privacy keys (the protocol's spec, "Derivation seed"). The **viewing key** opens the account's outputs
and the transactions it sent; the **nullifier key** says which of its outputs it spent. Neither signs a transaction: spending
needs the wallet's own signature, which the seed does not give. The reader checks that the seed is the account's own signature
before it derives anything, and refuses a Solana keypair, which can spend.

What the seed also carries: the nullifier key is wallet-wide and never changes, and the protocol uses it as the owner's own
consent where someone else asks for the account's outputs to be merged, and where a Custom Ring's authority takes from them (the
SDK calls it the only owner-side gate there). Whoever holds the seed can watch for the moment the account spends an output whose
contents it knows. It cannot sign: it cannot move money by itself. An owner who grants it should know it is more than a key that
only reads.

The grant names the account (`solana:<genesis>:<address>`) and the token (`solana:<genesis>/token:<mint>`, or
`solana:<genesis>/slip44:501` for SOL).

## How it reads

Every output of the Default Ring is tagged with its owner's key, so the account's transactions are found by its address, in the
indexer Helius keeps of the protocol's encrypted state (the first endpoint, a Helius RPC, with its key). The reader opens them
with Helius's own SDK (`@heliuslabs/spr`), and confirms each transaction on Solana itself, with its time and its public parts, at
the second endpoint. Both endpoints must be on the grant's network.

One transaction can pay several: each recipient of what the account sent is opened with the transaction's viewing key (with the
SDK's own functions, from the release `package.json` pins: its exports do not name them) and booked on its own, and what the pool
paid out to public accounts in the same transaction is booked from Solana's own record. Who paid the account privately is the
sender its transaction names on its first output, not whoever paid the Solana fee.

| movement | first read | second read |
|---|---|---|
| public to private, or received from a public balance | the deposited output, opened | what the payer paid in public, on Solana (less the deposit's entries for others: a deposit is a batch, and its entries are public) |
| private to public, or paid to a public account | the public balance it reached, on Solana | the account's outputs spent, less the change it made itself |
| paid privately | the payment, opened with the transaction's viewing key | the account's outputs spent, less the change it made itself; where the transaction paid several, the total they must come to |
| received privately | the output, opened | the closing tie-out: the movements add up to the outputs the account has not spent |

Splitting or merging outputs, and paying oneself, move nothing and are no movement. Money in a Custom Ring, moved there by the
account or sent to it there by anyone, is not this balance and is not read: the read says so as a problem. SOL is read from the
System program's transfers, so that the tree's fee and the rent of new nullifier accounts are not taken for payments. A
transaction Solana gives no time for is dated by its block, at either endpoint, or the read fails. Which transactions are the
account's is the indexer's word: the read says so in its notes.

Where the wallet has replaced its viewing key in the registry, payments to the account since go to the new key: the read covers
what came before the first change that dropped the seed's key, and says it stopped there.

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)), run by the front door like any other:

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material company.seed --month 2026-12 \
      --endpoint "https://mainnet.helius-rpc.com/?api-key=<key>" --endpoint https://api.mainnet-beta.solana.com --out books/

With `--fees`, the fees of the transactions the account paid for are listed beside its books, in SOL: Solana's, and the tree's.

## Test

On Solana devnet, with Helius's live programs, indexer and prover (no local copy):

    npx tsx test/setup.ts                                 # the test accounts; the company needs about 1 devnet SOL
    export HELIUS_DEVNET="https://devnet.helius-rpc.com/?api-key=<key>"
    npx tsx test/scenario.ts                              # the month
    OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

or `RINGS_KEYS=<the .keys folder> bash test.sh rings`, from the library's top. `npx tsx test/offline.ts` runs the reader against a
stub world (test/world.ts: Helius's indexer and Solana answered locally, every transaction built by the SDK itself) for what the
devnet month does not make happen: one transfer paying several, privately and in public; a relayer paying the fee; a
transaction with no time; money inside a Custom Ring; a deposit with several entries; SOL with the tree's fee.

`test/setup.ts` makes the test accounts (each key readable by this user only, never printed). `test/scenario.ts` makes a test
token private-capable and runs a month: the company moves 50,000 into its private balance; a customer pays it 1,234.56
privately and 777.77 from its public balance into the company's private one; the company pays a supplier 2,500 and 3,100.50
privately, takes 400 back to its public balance and pays 99.99 to the supplier's public account. The company holds 45,911.84.
After the month a contractor, new each run, is paid 1,000, replaces its viewing key in the registry, and is paid 2,000 under the
new key. `test/conformance.ts` writes ten cases: each account's month, the company from the middle of the month, another account's
seed and a Solana keypair (both refused), the contractor before its replacement, from it (none of what came after) and through
it (stopped there), and an indexer of another network (refused).

Run on 21 Dec 2026, through Helius's devnet services: the month, then the ten cases, all passed. Mainnet was read the same day with
a new account, through Helius's mainnet indexer: confirmed, with nothing in it.

## What varies

- The protocol is in beta, and its SDK in alpha (`0.10.0-alpha`): names and behaviour may change.
- An anonymous Custom Ring, where the sender and the recipient are hidden too, can be read only by delegated decryption or by
  its auditor key: not by this reader.
