# confidential-books

Books for private money. Open-source readers that keep accounting records for confidential stablecoin and token
accounts: accounts whose amounts are encrypted on the blockchain, readable only by the owner or by someone the owner
names.

Each reader:

- reads with the owner's own keys, or as a delegate the owner names and can remove at any time (Zama);
- reads every amount twice, from two independent places on the chain, and flags any disagreement;
- rebuilds the closing balance from the movements and checks it against the balance decrypted from the chain;
- writes a ledger and a double-entry journal in one documented format ([FORMAT.md](FORMAT.md)).

A closed period can then be sealed: every file fingerprinted, signed with a post-quantum signature and a classic one,
and the fingerprint written on chain. Anyone can check the seal later without trusting whoever made it.

## What is here

| folder | reads | language |
|---|---|---|
| [`zama/`](zama) | ERC-7984 confidential tokens on Ethereum, and Zama's confidential vaults (deposit and withdrawal batches, shares at fair value) | TypeScript |
| [`solana/`](solana) | Token-2022 accounts with confidential transfers, including the view of a mint's auditor | Rust |
| [`seal/`](seal) | seals a closed period (`cbooks-seal/1`) and checks a seal | JavaScript |
| [`samples/sepolia-vault-month/`](samples/sepolia-vault-month) | a real close: one depositor in Zama's own Sepolia vault, read as a named delegate, sealed and anchored | |

## What has been tested, and what has not

Tested:

- **Zama**, on the fhEVM's local mock (9 tests) and on Sepolia against Zama's own confidential vault, with Zama's real
  key service: the sample month was read as a named delegate (30 decryptions), every check tied, and a rerun produced
  byte-identical files. A key that was never named reads nothing; a removed delegation stops a new reader.
- **Solana**, on a local chain running exact copies of mainnet's Token-2022 and Record programs (13 tests), including a
  mint set up as PYUSD and USDG are on mainnet: each account approved by the issuer, and a transfer fee configured at
  zero, which puts every confidential payment in its fee form.
- **The seal**: sealing, checking, and catching a one-cent change and a flipped signature bit (5 tests). The
  post-quantum signature is checked by two independent implementations, noble (JavaScript) and OpenSSL (C).

Not yet:

- No real-money confidential payment has been read on a main network.
- Reading on Zama's main network needs an API key from Zama.
- Readers for Aleo and Tempo zones are planned.

## Keys and privacy

- The readers need keys that read, never keys that spend. On Solana that is the account's two decryption keys,
  exported from the wallet once (`cbooks-solana export-keys`). On Zama it is either the owner's own signature or a
  delegate's key, which holds no funds.
- The readers talk only to the chain endpoints you give them and, on Zama, to Zama's relayer, which returns each amount
  encrypted to a one-time key made on your computer.
- The tests make throwaway keys for local chains. Never put a key that holds money in a test.

## Licence

Apache-2.0 ([LICENSE](LICENSE)). `zama/hardhat.config.ts` is adapted from Zama's
[fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear,
[zama/LICENSE-zama-template](zama/LICENSE-zama-template)). Dependencies keep their own licences.

Made by [Sharpe](https://sharpe.gg). Questions: hello@sharpe.gg.
