# Sample: a confidential-vault depositor's books on Sepolia

One depositor ("fund", `0x2142017EdA718C95bCDe057CDE531Ee2Cd809f42`) in Zama's own Sepolia deployment of Steakhouse
Confidential Prime USDC, from block 12261643 to 12262184 (3 December 2026). Test money only.

The fund made its USDC confidential, deposited, joined a batch and left it, turned some confidential USDC back into
plain USDC, withdrew, and left a deposit waiting at the close. The books were read by a separate key
(`0x1Fdf2D2fdd5d1E6082266a94234020903181d3e8`) that the fund had named as its decryption delegate. That key never
saw the fund's key and never sent a transaction. Zama's own keeper ran the batches.

The month is [`sepolia-vault-month`](sepolia-vault-month). It holds the sealed files and their seal, and nothing else: the check
refuses a folder with a file in it that was not sealed.

| file | what it holds |
|---|---|
| `close.md` | opening and closing balances, income, and every check (all tie) |
| `movements.csv` | every movement of the fund's confidential USDC and shares |
| `journal.csv` | the double-entry journal |
| `daily-marks.csv` | hourly marks: shares decrypted from the chain against the ledger |
| `public-view.csv` | what anyone could see without a key |
| `seal.json` | the seal: fingerprint, SLH-DSA and Ed25519 signatures, and the anchor (Sepolia transaction `0x09ecdb9c72bbd9b105d9d8d3a32b2afc2989012abc3d1ceda68075aa7981cba5`, block 12262447) |

Check it:

    cd ../seal && npm ci && OPENSSL=<OpenSSL 3.5+> node verify.mjs ../samples/sepolia-vault-month --rpc <Sepolia endpoint>

The Sepolia vault earns no yield. The fund was the only depositor in every batch it joined: in `public-view.csv`, the
public total of each batch that ran (60,000.000000 and 25,000.000000) is the fund's own amount. A batch hides one
depositor's amount only when others join it.
