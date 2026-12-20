# confidential-books: Railgun

Books for a Railgun private balance: ERC-20s held in Railgun's shielded pool on Ethereum, Arbitrum, Polygon, BNB Chain and Base
(and Sepolia for testing). Amounts, senders and recipients inside the pool are encrypted notes.

Family: `view` · method: `railgun-viewing-key` · revocable: `none` (a shared viewing key cannot be withdrawn; the account
can move to a fresh wallet).

## The grant

The wallet's **shareable viewing key**. Railgun's engine opens it as a view-only wallet: it decrypts every note the
account sends or receives and can spend nothing, because spending needs the spending key, which the viewing key does not
contain.

It is an adapter ([spec/adapter.md](../spec/adapter.md)). Railgun accounts are not EVM addresses: the grant names the
account as `railgun:<chain id>:<0zk address>` and the token in its assets as `railgun:<chain id>/erc20:<token>` (an
ERC-20 held in the pool). The material is the shareable viewing key; it must open the grant's own 0zk address. The
wallet is read from the pool's deployment (Railgun's own network configuration gives the block) to the present, since a
note made before a period can be spent in it, and the period is cut from that.

## How it reads

Built on Railgun's own engine (`@railgun-community/wallet`, MIT), which decrypts the account's notes and ties them up. Left
to itself the engine asks Railgun's indexers for the pool's history; here it is given every log of the pool's contract, as
your own endpoint serves them, and asks no one else. The engine's own code turns them into notes, the older kinds included.
The tree they make must be one the contract knows, and hold every note the contract had at the block read: a read with a note
missing fails.

With `--state` the logs are kept between reads ([spec/history.md](../spec/history.md)), and `cbooks follow`
([core](../core/README.md#following-the-networks)) keeps them ahead of any read. On Sepolia the whole
pool (6.6 million blocks, 23 MB of logs) takes about 330 seconds to read from nothing and 15 again, from a
free public endpoint and no other host.

| movement | first read | second read |
|---|---|---|
| shield (`public to private`) | the note plus Railgun's fee | what left the shielding wallet in that transaction (the note into the pool, the fee to Railgun's treasury), from the second endpoint |
| fee | Railgun's shield or unshield fee, from the note | the token's own transfer of it, from the second endpoint |
| paid | the note sent | the account's own notes spent in that transaction, less the change note |
| received | the note received | the closing tie-out: the movements added up must equal what the unspent notes hold |
| unshield (`private to public`) | the note | the token transfer to the unshield's address, from the second endpoint |

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material viewing.key --month 2026-12 --endpoint <rpc> --endpoint <second rpc> --out books/

## Test

On a local chain with Railgun's own contracts, deployed by their `deploy:test` task at the addresses Railgun's SDK
expects for its Hardhat network:

    git clone https://github.com/Railgun-Privacy/contract && cd contract && npx yarn@1 install --frozen-lockfile
    npx hardhat node &  npx hardhat deploy:test --network localhost
    cd <this folder> && npm ci
    OUT=<scratch dir> npx tsx test/scenario.ts          # shield 1,000, pay 250, receive 50, unshield 100: real proofs
    SCENARIO=<scratch dir>/scenario.json OUT=<scratch dir> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json

Its cases: the company's month (shielded 600 and 400 in one transaction with Railgun's 2.5 fee, paid 250, received 50, unshielded 99.75 with a 0.25
fee: 697.5), the vendor's (received 250, paid 50: 200), and the vendor's viewing key under the company's grant (refused).
They are read from the pool's logs kept beforehand, which are counted against the chain's own.

That network needs no Proof of Innocence. Railgun's public networks (Sepolia included) require it before newly shielded
money can be **spent**, and Sepolia's public POI node stopped resolving in November 2026. Reading needs no POI. Turning
the check off on a public network would work around Railgun's compliance control, and this repository does not do it.

## What varies

| variable | here |
|---|---|
| a new kind of note | nothing on the network says what an account holds, so the balance is made from the same notes as the movements. One of a kind this reader does not know would be missing from both, and no check here would show it: follow what Railgun announces |
| fees | Railgun's shield and unshield fees (0.25% on its deployments) are booked as fees |
| broadcasters | a payment sent through a broadcaster carries the broadcaster's fee, booked as a fee |
| V3 | the reader reads V2 notes (Railgun's current pool). On the local dev network, V3 is switched off when its contracts are not deployed |
| account names | `railgun:<chain id>:<0zk address>`, and `railgun:<chain id>/erc20:<token>` for what it holds: provisional, as Railgun addresses have no CAIP namespace |
| the pool's history | read from its deployment, a note made long ago being spendable today: minutes on Sepolia, more on a busy network, once |
