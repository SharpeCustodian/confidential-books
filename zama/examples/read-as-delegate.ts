/* Reading a confidential balance as a named delegate, with Zama's relayer SDK and nothing else (no Hardhat).
 *
 *   RPC_URL=<Sepolia endpoint> READER_KEY_FILE=<the delegate's key> OWNER=0x.. TOKEN=0x.. npx ts-node examples/read-as-delegate.ts
 *
 * The owner must first have named the delegate for TOKEN (ACL.delegateForUserDecryption). The delegate's key only
 * signs the request to read: it holds no funds and needs none. */
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import { Contract, JsonRpcProvider, Wallet } from "ethers";
import * as fs from "fs";
import { ERC7984_ABI, delegateDecrypt, units } from "../src";

async function main() {
  const { RPC_URL, READER_KEY_FILE, OWNER, TOKEN } = process.env;
  if (!RPC_URL || !READER_KEY_FILE || !OWNER || !TOKEN) throw new Error("set RPC_URL, READER_KEY_FILE, OWNER and TOKEN");
  const provider = new JsonRpcProvider(RPC_URL);
  const reader = new Wallet(fs.readFileSync(READER_KEY_FILE, "utf8").trim());
  const fhevm = await createInstance({ ...SepoliaConfig, network: RPC_URL });
  const decrypt = await delegateDecrypt(fhevm as any, reader, OWNER, [TOKEN], { bareSignature: true });
  const handle = await new Contract(TOKEN, ERC7984_ABI, provider).confidentialBalanceOf(OWNER);
  const balance = await decrypt(handle, TOKEN);
  console.log(balance === null ? "not allowed to read this balance" : `balance: ${units(balance)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
