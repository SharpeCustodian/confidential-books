# Reading private payments (draft 1)

Private stablecoin networks hide payments, each in its own way. An owner's accountant, auditor or tax adviser still has
to read them, with the owner's permission and without any power to move money. This specification gives that
permission one shape on every network, gives what is read one shape, says what an auditor receives, and gives every
reader the same plug, so that adding a network is adding one adapter.

| part | what it is |
|---|---|
| [grant](grant.md) | `read-grant/0`: permission to read an account, or every account on an asset, on any network |
| [movement](movement.md) | `movement/2`: one movement read with a grant, and how it was confirmed |
| [adapter](adapter.md) | `read-adapter/0`: how a reader plugs in. A grant and a period in, the same records out, on every network |
| [payment request](payment-request.md) | `payment-request/0`: being paid for one invoice, so that the books can tell which payment it was |
| [access](access.md) | `read-access/0`: letting someone see some of what a grant reads, until a day, and the log of it |
| [view](view.md) | `read-view/0`: what an auditor receives: movements in scope, sealed, never the means to read more |
| [summary](summary.md) | `read-summary/0`: a view of less: totals, balances, or that at least so much was held, at the end or all along |
| [proof](proof.md) | `read-proof/0`: with which they check it against the network themselves, without a key |

## Four ways to hide a payment, four ways to read one

Private networks hide payments in one of four ways, and each way has one way to be read. A reader is
written once per family, then once more per network only for what differs.

| family | what the public cannot see | how it is read | examples |
|---|---|---|---|
| `decrypt` | amounts: balances and transfers are encrypted | a decryption grant: a reader the owner names, a key the amounts are encrypted to, or an auditor key | Zama, Solana confidential transfers, Avalanche eERC, Inco, Fhenix, COTI, Stellar confidential tokens |
| `view` | the payments themselves: they are private records | a view key, with which the reader finds and opens the account's records | Aleo, Railgun, Aztec, Hinkal |
| `observer` | everything, except to parties the ledger permits | a named reader or member on the ledger | Tempo zones, Canton, MagicBlock |
| `stealth` | who was paid: each payment goes to a one-time address | the account's viewing key, to find its addresses among the network's announcements | ERC-5564, Umbra, Fluidkey |

Beside private money there is always some that is not: the wallet that pays the network's fees, the account that a private one is filled
from. Anyone can read those, so nothing is granted and no key is involved; a grant of the family `public` only says whose books they belong
in, so that they can be read, checked and booked in the same way.

## Principles

1. **Read only.** A grant never carries the power to sign or spend. A reader refuses material that can.
2. **Views, never keys.** The material behind a grant (a key, or a reader's own key) is held by one holder: the owner,
   or a service the owner chose. Anyone else, such as an auditor, receives views: movements within a scope, sealed. A
   view cannot be used to read anything outside it.
3. **Every read leaves a receipt.** Each movement names the grant it was read with and what confirmed it, and each read
   leaves a record of what was asked, what was covered and what was found.
4. **Revocation is stated as it is.** `network`: the owner or issuer removes it on the network, and from then the
   reader reads nothing, the past included. `forward`: the owner or issuer can stop it on the network for what comes
   next, but what was already readable stays readable to the material. `none`: nothing on the network stops it; only
   destroying every copy of the material does. Principle 2 exists because so much access is `forward` or `none`.
5. **Chain-agnostic names.** Networks, accounts and assets are named with CAIP-2, CAIP-10 and CAIP-19 where a namespace
   exists. Where none does yet, this specification declares a provisional one (below) until a namespace is registered.
6. **One plug.** Every reader answers the same request in the same way ([adapter](adapter.md)), and whatever runs
   readers checks every answer the same way. A network is added by adding its adapter, and an adapter is accepted by
   passing the shared test.

## Provisional names

| name | used for | until |
|---|---|---|
| `aleo:mainnet`, `aleo:testnet` | Aleo networks; `…/program:<program id>` for a token program, `_` written `%5F` (a CAIP-19 reference allows no underscore), and `/<token id>` after it for one token of a program that holds many | an Aleo CAIP namespace |
| `aztec:<rollup version>` | an Aztec network; `…/token:<contract>` for a token | an Aztec CAIP namespace |
| `canton:<synchronizer>`, `…/cip56:<admin>/<id>` | a Canton synchronizer (the first 32 characters of its fingerprint, after its `::`), and a CIP-56 instrument on it; parties percent-encoded (`::` is `%3A%3A`) | a Canton CAIP namespace |
| `erc7984:<contract>` | an ERC-7984 confidential token as a CAIP-19 asset (`eip155:<chain>/erc7984:<contract>`) | a registered asset namespace |
| `eerc:<contract>`, `eerc:<contract>/<ERC-20>` | an eERC confidential token as a CAIP-19 asset: a standalone eERC, or one ERC-20 of a converter (which wraps several) | a registered asset namespace |
| `perc20:<contract>` | a private token of COTI's or of Soda Labs' Bubble (PrivateERC20) as a CAIP-19 asset: its interface is not ERC-20's (a balance is a ciphertext, or a handle to one) | a registered asset namespace |
| `railgun:<chain id>`, `railgun:<chain id>:<0zk address>`, `…/erc20:<token>` | Railgun's private accounts on an EVM chain (not EVM addresses), and an ERC-20 held in its pool | a Railgun CAIP namespace |
| `…/fblock:<contract>/<ERC-20>` | an ERC-20 held confidentially in Fairblock's Stabletrust contract (eight letters at most make a CAIP-19 namespace) | a registered asset namespace |
| `…/hinkal:<pool>/<ERC-20>` | an ERC-20 held in Hinkal's pool (its accounts are EVM addresses, so the pool marks the private balance apart from the public one) | a registered asset namespace |
| `ctoken:<contract>` | a Stellar confidential token contract (OpenZeppelin's) as a CAIP-19 asset (`stellar:<network>/ctoken:<contract>`) | a registered asset namespace |
| `fungible:<metadata>` | an Aptos fungible asset as a CAIP-19 asset (`aptos:<chain id>/fungible:<metadata object address>`, the address in long form); accounts are `aptos:<chain id>:<address>`, the address in long form | an Aptos asset namespace |

Liquid is named as Elements' own ELIP-144 names it: `bip122:<genesis>` for the network, `bip122:<genesis>:<wallet id>` for an
account (the descriptor's ELIP-152 wallet id, which shows no address), and `bip122:<genesis>/elip144:<asset id>` for an asset.
A Tempo zone is an EVM chain with its own chain id, so it is named `eip155:<zone chain id>`. MagicBlock's private
network holds Solana accounts, so they keep their Solana names.

## Status

Draft 1. Nothing here is final.

The JSON Schemas are in [schema/](schema) and worked examples, from the readers here, in [examples/](examples).
