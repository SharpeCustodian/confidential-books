# confidential-books: Zama

Books for ERC-7984 confidential tokens and Zama's confidential vaults, read with the owner's key or as a named delegate.

- `tokenBooks`: one account in a confidential token. Every transfer is read twice (its own encrypted amount, and the
  step in the encrypted balance across its block), matched against an optional plan, and the closing balance is
  checked against the chain. Writes `ledger.csv`, `journal.csv` and `fees.csv` ([FORMAT.md](../FORMAT.md)).
- `vaultBooks`: one depositor in a confidential vault (confidential USDC, confidential shares, deposit and withdrawal
  batches over a public ERC-4626 vault). The position is carried at fair value and marked before every movement;
  every share claim is checked against the batch's public rate; the close is tied out balance by balance, and income
  is computed two ways.
- `ownerDecrypt` and `delegateDecrypt`: how amounts are read. A delegate reads only what the owner has named it for,
  on chain, per contract and with an expiry, and nothing once the owner removes it.

## Use

```ts
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import { JsonRpcProvider, Wallet } from "ethers";
import { delegateDecrypt, tokenBooks, writeFiles } from "./src";

const provider = new JsonRpcProvider(RPC_URL); // state at past blocks: an archive endpoint
const fhevm = await createInstance({ ...SepoliaConfig, network: RPC_URL });
const reader = new Wallet(READER_KEY); // the delegate: signs requests to read, holds no funds
const decrypt = await delegateDecrypt(fhevm, reader, OWNER, [TOKEN], { bareSignature: true });
const books = await tokenBooks(TOKEN, OWNER, decrypt, { provider });
writeFiles("out/2026-12", books.files);
console.log(books.problems.length ? books.problems : "ties out");
```

The owner names the reader first, once per contract:
`ACL.delegateForUserDecryption(reader, TOKEN, expiry)` (`ACL_ABI` in `src/abi.ts`), and removes it with
`revokeDelegationForUserDecryption`. A runnable version of the snippet's reading step is
`examples/read-as-delegate.ts`, checked on Sepolia both ways: the named reader reads the balance, a key nobody named
reads nothing.

## Test

    npm ci
    npx hardhat test

Nine tests on the fhEVM's local mock: a month of token payments (two reads each, plan matching, a payment that could
not be covered, someone else's key), and a month for a vault depositor read as a delegate (every check, then a
removed delegation). The mock simulates the encryption; the access rules and the decryption flow are the real code.

The sample month on Sepolia (`../samples/sepolia-vault-month`) is reproduced by `scripts/sepolia-vault.ts`, which
uses test money only (see its header).
