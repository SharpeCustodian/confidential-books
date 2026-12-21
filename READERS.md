# Networks

Which private networks can be read, how, and which cannot yet. A reader is written once for a protocol, not for each chain it is on.
Every reader here plugs into the same command, passes the shared test ([spec/adapter.md](spec/adapter.md)) and writes the same records
([spec/movement.md](spec/movement.md)). What each method lets its reader see, and whether it can be taken back, is in
[spec/grant.md](spec/grant.md#methods-in-this-repository); what a reader cannot know is in its own README, under "What varies".

**Networks** are those the reader accepts. **Tested on** is where its shared test runs: a public test network, or a local copy of the
network with its real contracts. No payment of real money has been read on a main network.

## Amounts are encrypted

| protocol | reader | networks | methods | tested on |
|---|---|---|---|---|
| Zama, ERC-7984 tokens | [`zama`](zama) | Ethereum, Sepolia | `zama-acl-delegation` | a Hardhat node with Zama's fhEVM mock; amounts signed by Zama's servers on Sepolia |
| Solana confidential transfers | [`solana`](solana) | Solana | `solana-ct-owner-keys`, `solana-ct-auditor-key`; a wallet's SOL with `solana-wallet` | a local validator with mainnet's programs |
| Avalanche eERC | [`eerc`](eerc) | any EVM chain | `eerc-owner-key`, `eerc-auditor-key` | a local chain, with real proofs from eERC's circuits |
| Inco cTokens | [`inco`](inco) | Base, Base Sepolia | `inco-ctoken-session` | Base Sepolia, with Inco's live contracts |
| Fhenix CoFHE, ERC-7984 and ERC20Confidential tokens | [`fhenix`](fhenix) | Ethereum, Arbitrum, and their test networks; Base Sepolia | `fhenix-sharing-acp`, `fhenix-token-observer` | CoFHE's mocks; Base Sepolia, with CoFHE's threshold network |
| COTI private tokens | [`coti`](coti) | COTI, COTI testnet | `coti-aes-key`, `coti-encryption-address` | COTI testnet |
| Fairblock Stabletrust (CUSD among them) | [`fairblock`](fairblock) | Ethereum, Arbitrum, Base, and their test networks | `fairblock-homomorphic-key` | Base Sepolia, with Fairblock's live contract and network |
| Soda Labs' Bubble private tokens | [`bubble`](bubble) | Ethereum, Arbitrum, Polygon, Celo, Avalanche, Sepolia | `bubble-view-permission` | Sepolia, with Bubble's live testnet |
| Aptos Confidential Assets | [`aptos`](aptos) | Aptos, Aptos devnet | `aptos-confidential-decryption-key` | Aptos devnet, with Aptos's own module |
| Liquid confidential transactions | [`liquid`](liquid) | Liquid, Liquid testnet | `liquid-ct-descriptor` | Liquid testnet |
| Stellar confidential tokens | [`stellar`](stellar) | Stellar, Stellar testnet | `stellar-confidential-viewing-key`, `stellar-confidential-auditor-key` | Stellar testnet, with OpenZeppelin's contracts and real proofs |

## Payments are private records

| protocol | reader | networks | methods | tested on |
|---|---|---|---|---|
| Aleo | [`aleo`](aleo) | Aleo, Aleo testnet | `aleo-view-key` | Leo's local devnode |
| Railgun | [`railgun`](railgun) | Ethereum, BNB Chain, Polygon, Arbitrum, Base, Sepolia | `railgun-viewing-key` | a local chain with Railgun's contracts and real proofs |
| Aztec | [`aztec`](aztec) | Aztec | `aztec-privacy-keys` | Aztec's local network |
| Solana Privacy Rings | [`rings`](rings) | Solana, Solana devnet | `privacy-rings-derivation-seed` | Solana devnet, with Helius's live programs, indexer and prover |
| Hinkal | [`hinkal`](hinkal) | Ethereum, Base, Arbitrum, Polygon, BNB Chain, Arc testnet | `hinkal-nullifying-key` | Arc testnet, with Hinkal's live contracts |

## Private ledgers that name their readers

| protocol | reader | networks | methods | tested on |
|---|---|---|---|---|
| Tempo zones | [`tempo`](tempo) | any Tempo zone, and Tempo itself | `tempo-zone-reader`; a public account with `tempo-public-account` | a local Tempo node and zone |
| Canton, CIP-56 tokens | [`canton`](canton) | any Canton network | `canton-read-as` | a local Canton sandbox |
| MagicBlock | [`magicblock`](magicblock) | Solana, Solana devnet | `magicblock-permission-member` | Solana devnet |

## Who was paid is hidden

| protocol | reader | networks | methods | tested on |
|---|---|---|---|---|
| ERC-5564, scheme 1 | [`stealth`](stealth) | any EVM chain | `erc5564-viewing-key` | a local fork of Ethereum |
| Umbra Cash | [`stealth`](stealth) | Ethereum and its L2s | `umbra-viewing-key` | a local fork of Ethereum, with Umbra's contract |
| Fluidkey | [`stealth`](stealth) | Ethereum and its L2s | `fluidkey-viewing-key` | a local fork of Ethereum, with the Safe factory |

## Which payment was for which invoice

An invoice has an address of its own on ERC-5564, and a private note on Railgun, Tempo zones and Canton. Elsewhere a payment is known
by its exact amount, and said to be a guess ([spec/payment-request.md](spec/payment-request.md)).

## Not read yet

| network | why |
|---|---|
| Midnight | its viewing key finds which transactions are the account's and does not open their amounts. The keys that do can spend, and no reader here takes such a key |
| zkSync Prividium, Rayls, Polygon CDK's private chains | a participant has to let a reader in |
| Arc, Plasma, Hathor, Miden, Arcium's C-SPL, Base's private transfers | waiting for each network's private payments |
| Umbra on Solana, Mirage | no reader written yet |

To add one, write its adapter and pass the shared test: [spec/adapter.md](spec/adapter.md).
