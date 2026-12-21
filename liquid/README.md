# confidential-books: Liquid

Books for a wallet on Liquid, Blockstream's Bitcoin sidechain, where Confidential Transactions hide the asset and the amount of
every output, and the addresses are public. Tether's USDt is issued there, among other assets.

Family: `view` · method: `liquid-ct-descriptor` · revocable: `none` (nothing on the network stops a blinding key; a new wallet
stops what comes next).

## The grant

The wallet's **CT descriptor**, as a watch-only wallet exports it: `ct(slip77(<blinding key>),elwpkh(<xpub>/<0;1>/*))` and the
other forms Elements' descriptors allow, with both of the wallet's chains (`/<0;1>/*`: one alone has the same wallet id, and would
read the wallet without its change). Its public keys find the wallet's addresses, and its blinding key opens the amounts and
assets of the outputs made out to them. A descriptor with public keys signs nothing. The reader refuses a descriptor with a
private key in it (an xprv or tprv), a recovery phrase, a bare private key, and a descriptor whose blinding key is a public one,
which opens nothing.

Names are Elements' own (ELIP-144): the account is `bip122:<genesis>:<wallet id>`, the descriptor's ELIP-152 wallet id, which
is no address and shows none; the asset is `bip122:<genesis>/elip144:<asset id>`. Liquid is
`bip122:1466275836220db2944ca059a3a10ef6`, its testnet `bip122:a771da8e52ee6ad581ed1e9a99825e5b`; USDt on Liquid is
`bip122:1466275836220db2944ca059a3a10ef6/elip144:ce091c998b83c78bb71a632313ba3760f1763d9cfcffae02258ffa9865a37bd2`.

## How it reads

The endpoints are two Esplora servers of different operators: Blockstream's (`https://blockstream.info/liquid/api`) and
mempool's (`https://liquid.network/api`). Each finds the wallet's history on its own, with Blockstream's Liquid Wallet Kit
(`lwk_node`), which opens every output locally with the blinding key and checks that the opening fits the output's commitment.
What one finds the other must find too: where they differ, they are asked again, and then the read fails, naming both.

| movement | first read | second read |
|---|---|---|
| received | the wallet's outputs less its inputs, opened from the first server's copy of the transaction | the same, from the second server's |
| paid | the wallet's inputs less its change, from the first | the same, from the second |
| fee (when the asset read is L-BTC) | the transaction's fee, which is public, from the first | the same, from the second |

Whom a payment was with is the address the transaction shows in public: for money in, the first input not the wallet's; for
money out, every output not the wallet's that is no fee. A payment to several names them all: what each got is blinded to its own
recipient, and the wallet's key does not open it, so the amount booked is their sum, and the read says so. An asset the wallet
issued itself is booked as funded. Both servers are asked for every address of the wallet: each learns which addresses are one
wallet's. The tie-out: the movements add up to what the wallet's unspent
outputs hold at the second server. An asset's precision is the asset registry's; one not in the registry is in its own units,
or in the precision the request's `precision` setting gives.

The wallet's addresses are looked for 20 unused addresses ahead (the gap limit), as wallets do: a payment to an address further
on is not found, and the read says so; the setting `scan_to` looks through more. A transaction not yet in a block is left out until it is.

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material wallet.descriptor --month 2026-12 \
      --endpoint https://blockstream.info/liquid/api --endpoint https://liquid.network/api --out books/

With `--fees`, the L-BTC fees of the transactions the wallet paid alone are listed beside its books.

Blockstream's public Esplora caps each asking address (3,600 requests an hour, fewer in a burst; more with a key from
dashboard.blockstream.info, which goes in a header this reader cannot send). The reader asks one question at a time and asks again,
for up to two minutes, where a server says it is asked too much; a wallet with a long history read often is better read from
servers of one's own.

## Test

On Liquid testnet:

    npx tsx test/setup.ts          # the test wallets; the company needs about 0.002 test L-BTC (liquidtestnet.com/faucet)
    npx tsx test/scenario.ts       # the month
    OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

or `LIQUID_KEYS=<the .keys folder> bash test.sh liquid`, from the library's top. `test/scenario.ts` issues a test asset of the
company's own (TUSD, 8 decimals, as USDt has) and runs a month: the customer pays the company 1,234.56 and 777.77; the company
pays the supplier 2,500, 3,100.50 and 99.99, and moves 1,000 to another address of its own. The company holds 91,311.84.
`test/conformance.ts` writes ten cases: each wallet's month, the company from the middle of the month, the company's L-BTC
(a fee on each of its transactions and nothing else), and five refusals (another wallet's descriptor, a descriptor with a private
key, one with a public blinding key, a recovery phrase, the receiving chain alone). `test/several.ts` reads a payment to two.

Run on 21 and 22 Dec 2026 on Liquid testnet: the month, then the ten cases, all passed, and every good read also in two halves
(11 cuts), the halves the whole. Blockstream allows some hundreds of questions an hour from one address, and the halves test asks
more: it was run through `test/keep.mjs`, which asks each server each question once and gives its kept answer after.
