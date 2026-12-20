# confidential-books: stealth addresses (ERC-5564, Umbra, Fluidkey)

Books for an owner paid at stealth addresses: each payment goes to a one-time address that the public cannot link to
its owner. Amounts, senders and tokens stay public on these networks; what is private is **which payments are the
owner's**. The reader finds them with the owner's **viewing key**, which recognises the owner's one-time addresses and
can never spend from them (spending needs the spending private key, which the reader is never given).

Family: `stealth`. Three methods, one adapter, each revocable `none` (a viewing key cannot be withdrawn once shared,
which is why an auditor gets views, never the key: [spec](../spec)):

| method | the grant's account | where the public keys come from |
|---|---|---|
| `erc5564-viewing-key` | the address that published the owner's meta-address in the ERC-6538 registry | the registry (`0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538`); a viewing key that is not the published one is refused |
| `umbra-viewing-key` | the address that published the owner's keys in Umbra's registry | Umbra's StealthKeyRegistry (`0x31fe56609C65Cd0C510E7125f051D440424D38f3`); likewise checked |
| `fluidkey-viewing-key` | the owner's wallet. Fluidkey keeps no registry, so the grant carries the wallet's signed [statement](../spec/grant.md#the-statement) | the material's second line |

## How it reads

1. Every `Announcement` with scheme 1 from the announcer is checked with the viewing key (anyone can announce anything: one that holds no
   key at all is nobody's, and is passed over): the view tag rejects 255 in
   256 others with one hash, and the one-time address is then rebuilt from the spending **public** key to confirm.
2. Every transfer of each token to or from the owner's one-time addresses is read.
3. Every amount is read twice: the transfer's own log, and the address's balance step across its block, from a second
   endpoint when the read is given one. Where an address moves more than once in a block, the step is compared with the sum.
   A move between two of the owner's addresses is booked at both ends (`to own account`, `from own account`).

The front door writes the books (`ledger.csv` version 2, `movements.json`, `balances.json`) and the receipt; each movement's `via` names the one-time address.

## Use

It is an adapter ([spec/adapter.md](../spec/adapter.md)): it is read through the front door.

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material viewing.key --month 2026-12 \
        --endpoint <endpoint> --endpoint <second, independent endpoint> --out books/

The material file holds the viewing PRIVATE key, in hex. Every movement is the owner's (its `account`), through the
one-time address it touched (its `via`; the CSV's `account` column shows that address). The owner's addresses are found
from the grant's `from`, so an address used before the period still counts in it; the balances are the owner's across
all its addresses. The grant names the tokens (`eip155:<chain>/erc20:<token>`); for Umbra it may name ETH
(`…/slip44:60`) or nothing, which reads every token Umbra moved for the owner.

## An address for each invoice

With an ERC-5564 grant, `cbooks request` gives an invoice an address of its own ([spec](../spec/payment-request.md)): made from the
viewing key and the invoice's number, paid by a plain transfer from any wallet, announced to no one. Give the requests to `read`
(`--requests`), which otherwise does not know of it.

## Test

Each runs on a LOCAL fork of Ethereum mainnet (anvil), against the real contracts; nothing touches mainnet itself. Each
writes its cases and runs them through the front door while the fork is up.

    npx tsx test/erc5564.ts     # the real announcer and ERC-6538 registry
    npx tsx test/umbra.ts       # the real Umbra contract and its key registry, payments made with umbra-js
    npx tsx test/fluidkey.ts    # the real Safe 1.3.0 factory, keys made with Fluidkey's own kit

- **ERC-5564, 3 of 3.** The owner publishes its meta-address in the registry; it is paid at one-time addresses (two
  payments to one address in one block); it spends to a vendor and moves between two of its own addresses. Seven
  movements, each read twice, balance 3,300. A stranger's viewing key is refused, and so is an account that published no
  keys. ScopeLift's reference SDK recognises the same addresses.
- **Umbra, 3 of 3.** A token payment withdrawn straight to a vendor, and an ETH payment. The grant's assets limit the
  read to the token. A stranger's viewing key is refused. Every random number the reader recovers equals umbra-js's.
- **Fluidkey, 6 of 6.** Accounts 0 and 2 used (1 left unused, a stranger's ignored), a payment out of a deployed Safe, a
  move between two of the owner's Safes, balance 1,150. The same month is read under a statement a contract wallet
  answers for (EIP-1271). Material that is not the grant's is refused, and so are a stranger's keys under the owner's name,
  whether with the statement the owner made for its own keys or with the stranger's signature. The derivation equals
  that of Fluidkey's kit for 25 accounts.

Needs Foundry (`anvil`, and `forge build` in `test/contracts` for the test contracts).

## What varies, and what is not covered yet

| variable | here |
|---|---|
| scheme | ERC-5564 scheme 1 (secp256k1, view tags), as the standard and ScopeLift's reference SDK define it. The test checks every address against that SDK |
| announcer, registries | the ERC-5564 announcer and the ERC-6538 registry at their singleton addresses; Umbra's own; any other with the `announcer`, `registry` and `umbra` settings |
| Umbra Cash | method `umbra-viewing-key`: its own contract and scheme (a random number encrypted to the viewing key; the one-time address is the spending key × that number). Tokens are held by Umbra until withdrawn, ETH goes straight to the address; every token, ETH and withdrawal is read, each twice (the event's amount, and Umbra's held amount or the address's balance). Tested on a local fork of mainnet against the real Umbra contract, payments made with umbra-js, every recovered number equal to umbra-js's |
| Fluidkey | method `fluidkey-viewing-key`: nothing is announced; each account is a Safe (1.3.0, one signer) whose signer is derived from the viewing key's BIP-32 node and a counter, so the reader walks the counter (stopping after 20 unused in a row) and books every token transfer of the used Safes. Tested on a local fork of mainnet against the real Safe factory, keys made with Fluidkey's own kit; the derivation equals the kit's for 25 accounts |
| native ETH | ERC-5564 and Fluidkey: payments in the network's own coin leave no transfer log; reading them needs traces: not covered yet. Umbra: its ETH payments are read, but no ETH balance is stated, as the addresses' ETH also pays gas and can arrive outside Umbra |
| finding the addresses | ERC-5564 and Umbra: from the announcer's deployment, since an address paid long ago can spend today; the announcements are kept between reads with `--state`, and ahead of them by `cbooks follow` ([core](../core/README.md#following-the-networks)). Free public endpoints serve no Ethereum logs that old: use one that does, or give `history_from`, a block before which the owner was paid nowhere (the books then say so). Fluidkey: the walk asks whether each account was ever used (it has code, or holds the tokens or ETH), whenever that was |
| range | logs in the largest span the endpoint accepts, halved when it refuses (core/evm.ts) |
