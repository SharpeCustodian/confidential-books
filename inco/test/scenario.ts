/* The scenario on BASE SEPOLIA with Inco's live cToken contracts and covalidators (test ETH only): Alice (account 0 of the
   test mnemonic) deploys a six-decimal test dollar, wraps 1,000 into its cToken (the factory wraps any ERC-20), pays Bob
   (account 1) 250; Bob pays her 50; she withdraws 100. Then she grants READ ACCESS to a fresh reader address that holds
   nothing: a session voucher through Inco's cToken verifier, scoped to this one underlying token, expiring in 30 days.
   Bob grants a second reader the same, then revokes every voucher he has issued (one transaction).
   Writes $OUT/scenario-inco.json (the readers' test keys and vouchers: kept out of the repository).
     MNEMONIC_FILE=<file> STEALTH_OUT=<stealth/test/contracts/out> OUT=<scratch dir> npx tsx test/scenario.ts */
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, encodeAbiParameters, http, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { mnemonicToAccount, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CTokenClient } from "@inco/ctoken";
import { Lightning } from "@inco/lightning-js/lite";

const RPC = process.env.RPC ?? "https://sepolia.base.org";
export const CTOKEN_VERIFIER = "0x8D762303c41F822D3f38f8CE0f0fD1855d602c2A";   // Inco's cToken session verifier (Base and Base Sepolia)
const phrase = readFileSync(process.env.MNEMONIC_FILE!, "utf8").trim();
const [alice, bob] = [0, 1].map(i => mnemonicToAccount(phrase, { addressIndex: i }));
const publicClient = createPublicClient({ chain: baseSepolia, transport: http(RPC) });
const wallet = (account: typeof alice) => createWalletClient({ chain: baseSepolia, transport: http(RPC), account });
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);

const art = JSON.parse(readFileSync(`${process.env.STEALTH_OUT}/TestUSD.sol/TestUSD.json`, "utf8"));
const deployHash = await wallet(alice).deployContract({ abi: art.abi, bytecode: art.bytecode.object as Hex });
const token = (await publicClient.waitForTransactionReceipt({ hash: deployHash })).contractAddress!;
log(`test dollar ${token}`);
const fromBlock = Number(await publicClient.getBlockNumber());
const start = Number((await publicClient.getBlock()).timestamp) - 60;

const ca = new CTokenClient({ network: "baseSepolia", publicClient, walletClient: wallet(alice) as never });
const cb = new CTokenClient({ network: "baseSepolia", publicClient, walletClient: wallet(bob) as never });
const cToken = await ca.ensureWrapper({ token } as never);
log(`its cToken ${JSON.stringify(cToken)}`);
await ca.deposit({ token, amount: "1000" }); log("alice wrapped 1,000");
await ca.confidentialSend({ token, to: bob.address, amount: "250" }); log("alice paid bob 250");
await cb.confidentialSend({ token, to: alice.address, amount: "50" }); log("bob paid alice 50");
await ca.withdraw({ token, amount: "100" }); log("alice withdrew 100");
const toBlock = Number(await publicClient.getBlockNumber());

// the grant: a voucher for the reader's own address, scoped to this underlying token, for 30 days
const readerKey = generatePrivateKey(), reader = privateKeyToAccount(readerKey);
const inco = await Lightning.baseSepoliaTestnet({ hostChainRpcUrls: [RPC] } as never);
const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400);
const scope = encodeAbiParameters([{ type: "tuple", components: [{ name: "decrypter", type: "address" }, { name: "expiresAt", type: "uint256" }, { name: "erc20Tokens", type: "address[]" }] }],
    [{ decrypter: reader.address, expiresAt, erc20Tokens: [token] }]);
const voucher = await inco.grantCustomSessionKeyAllowanceVoucher(wallet(alice) as never, CTOKEN_VERIFIER, scope);
log(`alice granted read access to ${reader.address} (holds nothing), until ${new Date(Number(expiresAt) * 1000).toISOString().slice(0, 10)}`);

// bob grants a second reader, then revokes every voucher he has issued
const reader2Key = generatePrivateKey(), reader2 = privateKeyToAccount(reader2Key);
const scope2 = encodeAbiParameters([{ type: "tuple", components: [{ name: "decrypter", type: "address" }, { name: "expiresAt", type: "uint256" }, { name: "erc20Tokens", type: "address[]" }] }],
    [{ decrypter: reader2.address, expiresAt, erc20Tokens: [token] }]);
const voucher2 = await inco.grantCustomSessionKeyAllowanceVoucher(wallet(bob) as never, CTOKEN_VERIFIER, scope2);
const revoked = await inco.updateActiveVouchersSessionNonce(wallet(bob) as never);
await publicClient.waitForTransactionReceipt({ hash: revoked });
log(`bob granted ${reader2.address}, then revoked every voucher he had issued`);
const end = Number((await publicClient.getBlock()).timestamp);
writeFileSync(`${process.env.OUT}/scenario-inco.json`, JSON.stringify({ rpc: RPC, token, cToken, alice: alice.address, bob: bob.address, fromBlock, toBlock, start, end,
    reader: reader.address, readerKey, voucher, reader2: reader2.address, reader2Key, voucher2 }, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
log("scenario written");
process.exit(0);
