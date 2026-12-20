# confidential-books: COTI (private tokens on the gcEVM)

Books for an account of a COTI private token: a `PrivateERC20` on COTI's garbled-circuits EVM, where balances and
amounts are encrypted and senders, receivers and times are public. Each address has an **AES key**, issued by the network
at onboarding and separate from its signing key. It is an adapter ([spec/adapter.md](../spec/adapter.md)), family
`decrypt`, with two methods and one rule: an AES key belongs to an address, and it reads the account while that address is
the account's **encryption address** (the address its amounts are encrypted to).

| method | the key | reads | revocable |
|---|---|---|---|
| `coti-aes-key` | the account's own | while the account is its own encryption address (by default, and again once it takes it back) | `none` |
| `coti-encryption-address` | the reader's own, after the account names the reader with `setAccountEncryptionAddress` | from then until the account names another | `forward`: what came before stays the reader's |

Neither key can sign or move anything. The grant names the account and the token in its assets
(`eip155:<chain>/perc20:<contract>`), and for the second method its reader. The token's `AccountEncryptionAddressSet`
events give the times. A read that runs past a change stops there; one that begins before the reader was named begins
at the naming.

## How it reads

Every `Transfer` event carries the amount twice: once encrypted to the sender's encryption address, once to the
receiver's. Each movement is read twice: the event's ciphertext for the account's side, and the step in the account's
encrypted balance across the block (from the second endpoint when given). Several of the account's movements in one
block share the step. A transfer from the zero address is a mint (`funded`), one to it a burn (a payment out with no
party).

Setting an encryption address re-encrypts the balance to it at once, the same amount (allowances wait for their next
change). So where a read begins at a change, its opening balance is read there, re-encrypted.

COTI's ciphertexts carry no integrity check: a wrong key decrypts to a wrong number, not an error. Values above the
token's range are taken as not this key's, and the two reads cannot agree by chance. The key is tried against the
account's side of its transfers in the key's time, each encrypted to the address it held then: a key that opens none
of them is refused.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material aes.key --month 2026-12 --endpoint <archive rpc> --out books/

The endpoint must keep past state (an archive node). COTI testnet's public endpoint keeps only the last few minutes:
asked for older state it answers "missing trie node", and the read says `period-unavailable`.

## Test

On COTI testnet with COTI's own `PrivateERC20Mock` (compile it in a checkout of `coti-io/coti-contracts`; test COTI from
COTI's faucet, faucet.testnet.coti.io). Run the cases straight after the scenario: the public endpoint forgets past
state within minutes.

    MNEMONIC_FILE=<file> COTI_ARTIFACTS=<coti-contracts>/artifacts OUT=<scratch dir> npx tsx test/scenario.ts
    SCENARIO=<scratch dir>/scenario-coti.json OUT=<scratch dir> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json

The scenario: 1,000 minted to Alice, she pays Bob 250, he pays her 50, 100 is burned from her; she names a reader her
encryption address, Bob pays her 30; she takes her address back, Bob pays her 20. Its nine cases: Alice's month by her
own key (700), through the naming (stopped there), and after she took her address back (the 20: 730 to 750); the reader
from its naming (the 30: 700 to 730, stopped at the take-back) and after it (nothing); Bob's key on Alice's account,
the reader's key under her own-key grant, her key under the reader's grant, and a reader she never named (refused).

COTI testnet has one public endpoint, so its checks say "one source".

## What varies

| variable | here |
|---|---|
| the encryption address | one per account and token: naming a reader moves the account's own view to the reader (the balance is re-encrypted at once, allowances when they next change) |
| contracts as holders | a contract has no AES key: its side of a transfer carries an empty ciphertext |
| decimals | the token's own (the mock uses 6) |
