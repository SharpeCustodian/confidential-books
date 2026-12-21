# confidential-books: Bubble

Books for a private token on Soda Labs' Bubble (`PrivateERC20Contract256`, [soda-mpc/bubble-app-contracts](https://github.com/soda-mpc/bubble-app-contracts)),
where balances and the amounts of private transfers are kept as encrypted handles that Bubble's MPC network computes on, and who
paid whom is public. Bubble runs on Ethereum, Arbitrum, Polygon, Celo and Avalanche, and on Sepolia as its testnet.

Family: `decrypt` · method: `bubble-view-permission` · revocable: `network` (the account takes the permission back on Bubble's
access list, or lets it end; from then the reader reads nothing, the past included).

## The grant

The account gives the reader's address a **view permission** on Bubble's access list (`GCACL`): `permitFullViewAccess` for all
its values, or `permitContractViewAccess` for one token's, each until a date it sets; `revokeFullViewPermission` and
`revokeContractViewPermission` take it back. The material is the reader's own key, which signs the reader's requests and holds
nothing of the account's. The account's own key, which can spend, is refused, as is a key that is not the grant's reader's. Before
anything is read, the reader asks the access list whether the permission holds: where it does not, nothing is read
(`access-refused`).

The grant names the account (`eip155:<chain>:<address>`), the token (`eip155:<chain>/perc20:<contract>`) and the reader.

## How it reads

Each read, the reader takes its AES key from Bubble's proxy (an RSA key made for the run, the reader's signature, and two key
shares the evaluators send back, each signed: the signatures are checked against the evaluators Bubble's verifier names on the
chain, before a key is made of them). It then asks Bubble to encrypt each value to it on the account's behalf (`EncryptToUser`,
with the account as owner), checks the evaluators' signatures over every answer, and opens it locally.

| movement | first read | second read |
|---|---|---|
| public to private (a shield) | the amount, which the event states | the step in the account's encrypted balance across the block, opened |
| received, paid (a private transfer) | the transfer's own amount handle, opened | the balance step |
| received, paid (a transfer whose amount is public) | the amount, which the event states | the balance step |
| private to public (an unshield the account asked for, to itself or to the token's master) | the amount asked for, which the event states | the balance step: what was really taken (nothing, where the balance did not cover it) |

Several movements in one block share its step, which confirms each where it equals their sum. A view permission for one token
(`permitContractViewAccess`) opens the account's balances, and, as Bubble answers on Sepolia, not the amounts of its transfers
(403, not permitted): each amount is then the balance step's alone, and the read says so for each. A full view permission opens both. The opening and closing balances
are opened at the period's first and last blocks. Anonymous tokens (OPRF), which a holder can turn part of its balance into, are
not followed: the read says so as a problem where the account made any.

The endpoints are two EVM endpoints of the chain; every question goes to both, and both must keep the state of the period's blocks
(balances are read at them): a public endpoint that keeps an hour or so of state refuses older periods (`period-unavailable`).
A transfer whose amount is public is stated by the token whether or not it went through (that is encrypted): its amount is taken as
stated only where the payer itself sent it, and is otherwise the balance step's, or said to be unread. An unshield is the account's
own only where the account asked for it. Bubble's proxy for the chain's environment is the
network's own service (`proxy.bubble.sodalabs.xyz` for the main networks, `proxy.testnet.bubble.sodalabs.xyz` for Sepolia; the
setting `proxy` names another).

## Use

    npm ci
    npx tsx ../core/cbooks.ts read --grant grant.json --material reader.key --month 2026-12 \
      --endpoint <an Ethereum endpoint that keeps old state> --endpoint <another> --out books/

## Test

On Sepolia, through Bubble's live testnet, inside Soda Labs' example project (its `wallet` folder: it has the private token and the
helpers that onboard an account and encrypt an amount). `test/scenario/prepare.sh` makes it ready: Soda Labs' published core library
(npm, 0.0.1) points at an older set of Bubble's Sepolia contracts than its proxy serves, so the script puts their current library
(GitHub, 0.1.1) in its place; that one no longer has the on-chain burn of anonymous tokens, so the token's three calls to it are
made to refuse (the month burns none, and nothing this reader reads changes).

    bash test/scenario/prepare.sh <an empty folder>      # BUBBLE=<that folder>/bubble-app-contracts/wallet
    cp test/scenario/month-scenario.ts $BUBBLE/scripts/ && cd $BUBBLE
    MNEMONIC="..." SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com SCENARIO=<file> \
      npx hardhat run scripts/month-scenario.ts --network sepolia
    SCENARIO=<file> MNEMONIC_FILE=<the mnemonic's file> OUT=<scratch> npx tsx test/conformance.ts
    npx tsx ../core/cbooks.ts conform <scratch>/conformance-case.json

or `BUBBLE=<that folder> MNEMONIC_FILE=<…> bash test.sh bubble`, from the library's top. The month: a test USDC of 6 decimals and
a private token over it; the company shields 50,000; the customer shields 5,000 and pays the company 1,234.56 privately and 777.77
with the amount in public; the company pays the supplier 2,500 and 3,100.50 privately and unshields 400. The company holds
46,011.83. Then the company gives the reader full view permission, the supplier gives it view permission for this token, and
the company gives a second reader one and takes it back. `test/conformance.ts` writes seven cases: the company's and the
supplier's months, the company from the middle of the month, the customer (no permission given) and the second reader
(permission taken back), both refused, and the company's own key and a stranger's key, both refused as material.

## What varies

- Bubble's SDK (`soda-bubble-sdk`) is young (0.0.x): names and behaviour may change.
- What Bubble opens is its evaluators' word, signed: the reader checks the signatures against the signers Bubble's verifier
  names on the chain, and so trusts that set.
