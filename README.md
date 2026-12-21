# confidential-books

Books for private money. Open-source readers that keep accounting records for confidential stablecoin and token
accounts: accounts whose payments the blockchain hides, readable only by the owner or by someone the owner names.

Each reader:

- reads with a key that can read and cannot spend, or as a reader the owner named and can remove, where the network
  allows it; an auditor never needs a key, only what was read ([the view](spec/view.md)), and on some networks a
  [proof](spec/proof.md) with which to check it against the network themselves;
- reads every amount twice, from two independent places where the network allows it, and says where it could not;
- ties the opening and closing balances to the movements between them, and states no balance it cannot know;
- answers the same request in the same way, whatever the network.

## Use

One command reads any of them ([core](core)):

    cd core && npm ci
    npx tsx cbooks.ts adapters                                     # what is installed, and what each reads
    npx tsx cbooks.ts read --grant grant.json --material reader.key --month 2026-12 --endpoint <rpc> --out books/
    npx tsx cbooks.ts books --read books/ --out export/ --plan plan.txt --currency USD --round 2
    npx tsx cbooks.ts request --grant grant.json … --invoice INV-1041 --amount 1234.56 --out requests/
    npx tsx cbooks.ts follow --sources follow.json --state state/  # keeps what long reads replay up to date
    npx tsx cbooks.ts give --holder acme/ --grant <id> --to "Auditor LLP" --month 2026-12 --expires 2027-06-30

The **grant** is the owner's permission to read, as a file ([spec/grant.md](spec/grant.md)). `read` writes the ledger, the
balances and a receipt of the read; `books` turns them into a journal and bank statements (camt.053 and OFX) for an
accounting system. A closed period can then be sealed ([seal](seal)): every file fingerprinted, signed with a post-quantum
signature and a classic one, and the fingerprint written on chain, so that anyone can check it later without trusting
whoever made it.

An invoice can be given an **address of its own**, or a number the payer puts on the payment privately, so that the books say
which payment was for which invoice ([spec/payment-request.md](spec/payment-request.md)).

Someone else who has to see the books, such as an auditor, is given **access** to some of them until a day, and gets sealed
**views** under it, never a key ([spec/access.md](spec/access.md), [core](core/README.md#letting-someone-see-some-of-it)). What
was given, shown, refused and withdrawn is in a log that shows if it was changed.

## What is here

| folder | reads |
|---|---|
| [`zama`](zama), [`fhenix`](fhenix), [`inco`](inco), [`coti`](coti), [`bubble`](bubble), [`fairblock`](fairblock) | tokens whose balances and amounts are encrypted, on Ethereum, Base, Arbitrum, COTI and the chains Bubble runs on |
| [`eerc`](eerc), [`solana`](solana), [`stellar`](stellar), [`aptos`](aptos) | the same on Avalanche, Solana, Stellar and Aptos, with the account's own key or its auditor's |
| [`liquid`](liquid) | Liquid's confidential transactions (USDt among them), with a watch-only wallet's blinding key |
| [`aleo`](aleo), [`railgun`](railgun), [`aztec`](aztec), [`hinkal`](hinkal), [`rings`](rings) | payments kept as private records, with a viewing key |
| [`tempo`](tempo), [`canton`](canton), [`magicblock`](magicblock) | private ledgers that name their readers |
| [`stealth`](stealth) | one-time addresses: ERC-5564, Umbra and Fluidkey |
| [`spec`](spec) | the open specification: the grant, the movement, the access, the view, and how a reader plugs in |
| [`core`](core) | the command, its checks, and what the readers share |
| [`seal`](seal), [`samples`](samples/sepolia-vault-month) | sealing a closed period, and a real one: a depositor in Zama's own Sepolia vault |

[READERS.md](READERS.md) lists the private networks, and which of them can be read. A network is added by adding its
adapter, and an adapter is accepted by passing the shared test ([spec/adapter.md](spec/adapter.md)).

## What has been tested, and what has not

- Every reader passes the shared test through the front door: on its public test network where there is one to use (Inco,
  Fhenix, COTI, Stellar, Hinkal, MagicBlock), and otherwise on a local copy of the network with its real contracts. Each
  folder's README says where, when and with what.
- **No payment of real money has been read on a main network.** Reading on Zama's needs an API key from Zama.
- No one outside Sharpe has reviewed this code.

`bash test.sh` runs the tests, each reader's from nothing: its network, its scenario, the shared test. It names the commit it
tests, and says which readers it skipped and what they need.

## Keys and privacy

- A reader refuses material that can sign for the account or spend from it. Most viewing keys cannot be withdrawn once
  shared: keep one with one holder, and give others what was read.
- The readers ask the endpoints you give them and nobody else, but for the network's own service where amounts can only be
  opened there: the decryption services of Zama, Fhenix and Inco, and MagicBlock's private network. The tests fail where a
  reader, or anything it is built on, contacts another host. An API key in an endpoint's address is never written to a file or a log.
- Nothing decrypted is kept. With `--state`, a reader that must replay a whole contract keeps the contract's public events,
  so that the next read fetches only what is new; `follow` keeps that up to date, and needs no key to do it.
- The tests make throwaway keys. Never put a key that holds money in a test.

## Licence

Apache-2.0 ([LICENSE](LICENSE)). `zama/hardhat.config.ts` is adapted from Zama's
[fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear,
[zama/LICENSE-zama-template](zama/LICENSE-zama-template)). Dependencies keep their own licences.

Made by [Sharpe](https://sharpe.gg). Questions: hello@sharpe.gg. A fault that could be used against someone: [SECURITY.md](SECURITY.md).
