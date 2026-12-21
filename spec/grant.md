# `read-grant/0`: permission to read an account

A grant states that an owner has let a reader read one account, which assets in it, for which period, and how that
permission can end. Some networks also let an asset's issuer name a reader for every account on the asset (an auditor
key, a token's observer); a grant can state that too. A grant is a statement, not a secret: it can be shown to anyone.
The secret that some grants need (a key) is never part of it; the grant only names it by its fingerprint.

```json
{
  "version": "read-grant/0",
  "id": "urn:uuid:…",
  "family": "decrypt | view | observer | stealth | public",
  "method": "zama-acl-delegation",
  "account": "<CAIP-10 account>",
  "assets": ["<CAIP-19 asset>", "…"],
  "reader": "<CAIP-10 account of the reader, where the network names the reader>",
  "material": { "kind": "<what the secret is>", "fingerprint": "sha256:…", "held_by": "<the holder>" },
  "from": "2026-12-01T00:00:00Z",
  "until": "2027-01-15T00:00:00Z",
  "revocable": "network | forward | none",
  "evidence": { "transaction": "<id>" },
  "issued_by": "<CAIP-10 account of the owner, or of the asset's issuer>",
  "issued_at": "2026-12-03T09:14:00Z",
  "statement": "0x…"
}
```

| field | required | meaning |
|---|---|---|
| `version` | yes | `read-grant/0` |
| `id` | yes | unique, chosen by the holder; a `urn:uuid:` is enough |
| `family` | yes | one of the four families in the [README](README.md), or `public` for what anyone can read; the method's own |
| `method` | yes | how this network grants reading; the methods below, or a new one declared by its adapter |
| `account` | for account methods | the account that may be read, as CAIP-10. An asset-wide grant may name one account to read only it |
| `assets` | for asset-wide methods | the assets that may be read, as CAIP-19. Absent on an account grant: every asset the method can read |
| `reader` | where the network names the reader | the reader's own account: a delegate, a permit's recipient, a named member or observer |
| `material` | for methods that use a secret | what the secret is and its SHA-256 fingerprint, never the secret itself, and who holds it |
| `from`, `until` | `until` no | the period that may be read, `from` included, `until` excluded. `until` absent: until revoked. UTC |
| `revocable` | yes | `network`, `forward` or `none`, as in principle 4; the method's own |
| `evidence` | no | how anyone can check the grant exists, such as the transaction that made a delegation |
| `statement` | for the methods below that need it | the account's signature over this grant (below) |
| `issued_by`, `issued_at` | yes | who granted it, and when: the owner, or for an asset-wide method the asset's issuer or the operator who controls its auditor or observer |

## Rules

1. A grant whose material can sign or spend is invalid. A reader that can tell, refuses it.
2. A reader gives nothing outside `account`, `assets` and `from`–`until`, even where the material would let it. Some
   networks' balances can only be rebuilt from the account's beginning (a shielded pool's notes, one-time addresses): a
   reader then reads what came before `from` to know the opening balance and what the period spent, and gives none of it.
3. A `network` grant is checked on the network before every read: a delegation that has expired or been removed is not
   used, whatever the grant says.
4. Material is checked before every read: its SHA-256 must equal `material.fingerprint`. Other material is refused,
   even when it would open the account.
5. Material is stored encrypted, by the holder only. It is never put in a view, a log or a file shared with anyone.
6. `from` is never earlier than the method can read. A `forward` method reads from when access was given, plus whatever
   the issuer granted of the past; a reader that cannot read the whole period says what it covered, never returns a
   short period as if it were whole.

## The statement

On most networks the network itself ties the material to the account: an address is made from its key, or the account
published the key under its own name. Where nothing does (`hinkal-nullifying-key`, `fluidkey-viewing-key`), the key alone
decides what is read and the account is only a label, so anyone's payments could be read under anyone's name. A grant for
such a method carries a `statement`: the account's own signature (EIP-191, or EIP-1271 for a contract wallet) over this
text, which `cbooks statement --grant g.json` prints:

```
I allow my account to be read, as below. This signature moves nothing and cannot spend.

Grant: urn:uuid:…
Account: eip155:1:0x…
Method: hinkal-nullifying-key
Assets: eip155:1/hinkal:0x…/0x…
Key: sha256:…
From: 2026-12-01T00:00:00Z
Until: no end
```

The text holds the key's fingerprint, so a statement made for one key does not cover another, and a changed grant needs a
new one. `Assets` is `every asset the method reads` when the grant names none, and `Until` is `no end` when it has none.
The signature is a new one, over this text only: never a signature the network's own app asks for, as some apps derive
spending keys from it. A statement shows that the account stands behind the key. It does not show that the account has no
other key.

## Methods in this repository

**Scope**: `account`, one account; `asset`, every account on the asset. **Past**: what a new grant can read.

| method | family | scope | revocable | past | the reader's material | network |
|---|---|---|---|---|---|---|
| `zama-acl-delegation` | decrypt | account | network | yes | the reader address's key, which can only sign requests to read | Ethereum (Zama ERC-7984 tokens, those of its confidential vaults among them) |
| `solana-ct-owner-keys` | decrypt | account | none | yes | the account's ElGamal and AES decryption keys, derived from the owner's wallet; neither can sign | Solana (Token-2022 confidential transfers) |
| `solana-ct-auditor-key` | decrypt | asset | forward | from when it was the mint's auditor key | the mint's auditor ElGamal key | Solana (Token-2022 confidential transfers) |
| `eerc-auditor-key` | decrypt | asset | forward | from when it was the token's auditor key | the token's auditor BabyJubJub key | Avalanche C-Chain and any EVM chain (eERC) |
| `eerc-owner-key` | decrypt | account | none | yes | the account's BabyJubJub key, which cannot submit a transaction | Avalanche C-Chain and any EVM chain (eERC) |
| `inco-ctoken-session` | decrypt | account | network | yes | the reader's own key; the owner's voucher, scoped to named tokens, lets it ask for decryption | Base (Inco cTokens) |
| `fhenix-sharing-acp` | decrypt | account | network | yes | the reader's imported sharing permit, with its sealing key | Ethereum, Arbitrum (Fhenix CoFHE) |
| `fhenix-token-observer` | decrypt | asset | forward | from when the token named it, and what the token grants of the past | the observer's own permit | Fhenix ERC20Confidential tokens |
| `coti-aes-key` | decrypt | account | none | yes | the account's AES key | COTI |
| `coti-encryption-address` | decrypt | account | forward | from when the account named the reader | the reader's own AES key | COTI |
| `bubble-view-permission` | decrypt | account | network | yes | the reader's own key, which signs its requests and holds nothing of the account's; the account's view permission on Bubble's access list lets it read | Ethereum, Arbitrum, Polygon, Celo, Avalanche (Soda Labs' Bubble private tokens) |
| `fairblock-homomorphic-key` | decrypt | account | none | yes | the account's homomorphic key, which its wallet derives from a signature and which signs nothing | Ethereum, Arbitrum, Base (Fairblock's Stabletrust, CUSD) |
| `stellar-confidential-viewing-key` | decrypt | account | none | yes | the account's viewing key | Stellar (OpenZeppelin confidential tokens) |
| `stellar-confidential-auditor-key` | decrypt | asset | forward | from when it was the registry's key for the auditor id | the auditor's key; reads every account bound to its id | Stellar (OpenZeppelin confidential tokens) |
| `aleo-view-key` | view | account | none | yes | the account's view key | Aleo |
| `aztec-privacy-keys` | view | account | none | yes | the account's privacy secret keys and public keys, never its signing key | Aztec |
| `railgun-viewing-key` | view | account | none | yes | the wallet's shareable viewing key | Ethereum, Polygon, Arbitrum, BNB Chain, Base (Railgun) |
| `hinkal-nullifying-key` | view | account | none | yes | the account's exported nullifying key; with the account's statement | Ethereum, Base, Arbitrum, Polygon, BNB Chain, Arc (Hinkal) |
| `privacy-rings-derivation-seed` | view | account | forward | yes | the wallet's derivation seed, from which its viewing and nullifier keys derive; it cannot sign (the wallet can replace its viewing key in the registry) | Solana (Solana Privacy Rings) |
| `aptos-confidential-decryption-key` | decrypt | account | forward | yes | the account's decryption key for the asset, which is not its signing key and signs nothing (the account can replace it on the network) | Aptos (Confidential Assets) |
| `liquid-ct-descriptor` | view | account | none | yes | the wallet's CT descriptor: its public keys and its SLIP-77 blinding key, which opens amounts and assets and signs nothing | Liquid |
| `tempo-zone-reader` | observer | account | network | yes | the reader's own key, which signs only its sign-in | Tempo zones |
| `canton-read-as` | observer | account | network | yes | the reader user's token from the participant's identity provider | Canton |
| `magicblock-permission-member` | observer | account | network | only what was watched | the reader's own key, which signs only its sign-in | MagicBlock's private network (Solana) |
| `erc5564-viewing-key` | stealth | account | none | yes | the viewing private key of the account's stealth meta-address | every EVM chain (ERC-5564 scheme 1) |
| `umbra-viewing-key` | stealth | account | none | yes | the account's Umbra viewing key | Ethereum and its L2s (Umbra) |
| `fluidkey-viewing-key` | stealth | account | none | yes | the viewing key Fluidkey derives the account's addresses from, with the spending public key; with the account's statement | Ethereum and its L2s (Fluidkey) |
| `solana-wallet` | public | account | none | yes | none: anyone can read it | Solana (a wallet's SOL) |
| `tempo-public-account` | public | account | none | yes | none: anyone can read it | Tempo (an account outside its zones) |

Methods for other networks are added by their adapters, with the same columns ([adapter](adapter.md)).
