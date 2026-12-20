/* The same scenario as month-scenario.ts, on a public test network (Base Sepolia by default; NETWORK=sepolia or
   arb-sepolia) with CoFHE's real network (its input verifier and threshold
   decryption network), with test ETH only. Alice (account 0 of the test mnemonic) deploys a test dollar and its confidential
   wrapper, shields 1,000, pays Bob (account 1) 250; Bob pays her 50; she unshields 100. Then she shares read access with a
   fresh READER address that holds nothing, and the reader imports it; she gives the reader a second share and revokes
   it (on chain, through the share's revoker); Bob gives the reader a share of his own. Writes scenario-<network>.json
   for test/conformance.ts (it holds the reader's shares: scratch, never committed).
     FHENIX_CONTRACTS=<checkout, compiled> MNEMONIC_FILE=<file> [NETWORK=…] npx tsx test/scenario/public.ts
   Deploying the token costs ~45M gas: on Ethereum Sepolia (new state pricing) that is ~0.02 test ETH, on Base Sepolia
   a few millionths.
   The mnemonic is read from the file and never printed. */
import { readFileSync, writeFileSync } from "node:fs";
import { Contract, ContractFactory, HDNodeWallet, JsonRpcProvider, Mnemonic, NonceManager, Wallet } from "ethers";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia as viemSepolia, baseSepolia as viemBase, arbitrumSepolia as viemArb } from "viem/chains";
import { Encryptable } from "@cofhe/sdk";
import { createCofheClient, createCofheConfig } from "@cofhe/sdk/node";
import { sepolia, baseSepolia, arbSepolia } from "@cofhe/sdk/chains";
import { ACPUtils } from "@cofhe/sdk/acps";

const NETS = {
    "base-sepolia": { rpc: "https://sepolia.base.org", cofhe: baseSepolia, viem: viemBase, fee: 50_000_000n },
    "sepolia": { rpc: "https://ethereum-sepolia-rpc.publicnode.com", cofhe: sepolia, viem: viemSepolia, fee: 1_000_000_000n },
    "arb-sepolia": { rpc: "https://sepolia-rollup.arbitrum.io/rpc", cofhe: arbSepolia, viem: viemArb, fee: 200_000_000n },
} as const;
const NET = NETS[(process.env.NETWORK ?? "base-sepolia") as keyof typeof NETS];
const RPC = process.env.RPC ?? NET.rpc;
const C = process.env.FHENIX_CONTRACTS!;
const art = (p: string) => JSON.parse(readFileSync(`${C}/artifacts/contracts/${p}`, "utf8"));
const phrase = Mnemonic.fromPhrase(readFileSync(process.env.MNEMONIC_FILE!, "utf8").trim());
const p = new JsonRpcProvider(RPC, NET.viem.id, { staticNetwork: true });
const key = (i: number) => HDNodeWallet.fromMnemonic(phrase, `m/44'/60'/0'/0/${i}`);
const aliceW = new NonceManager(key(0).connect(p)), bobW = new NonceManager(key(1).connect(p));
const alice = key(0).address, bob = key(1).address, readerKey = Wallet.createRandom();
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const fees = { maxFeePerGas: NET.fee, maxPriorityFeePerGas: NET.fee / 10n };

const cofhe = async (pk: string) => {
    const account = privateKeyToAccount(pk as `0x${string}`);
    const client = createCofheClient(createCofheConfig({ supportedChains: [NET.cofhe] }));
    await client.connect(createPublicClient({ chain: NET.viem, transport: http(RPC) }) as never, createWalletClient({ chain: NET.viem, transport: http(RPC), account }) as never);
    return client;
};

const startBal = await p.getBalance(alice);
log(`alice ${alice} ${Number(startBal) / 1e18} ETH; bob ${bob} ${Number(await p.getBalance(bob)) / 1e18} ETH; reader ${readerKey.address} (holds nothing)`);
const ERC20 = art("test/ERC20_Harness.sol/ERC20_Harness.json"), LIB = art("ERC20Confidential/ERC20ConfidentialLib.sol/ERC20ConfidentialLib.json"),
    WRAP = art("test/FHERC20ERC20Wrapper_Harness.sol/FHERC20ERC20Wrapper_Harness.json");
const usd = await (await new ContractFactory(ERC20.abi, ERC20.bytecode, aliceW).deploy("Test USD", "TUSD", 6, fees)).waitForDeployment() as unknown as Contract;
log(`test dollar ${await usd.getAddress()}`);
const lib = await (await new ContractFactory(LIB.abi, LIB.bytecode, aliceW).deploy(fees)).waitForDeployment();
log(`library ${await lib.getAddress()}`);
// link the library into the wrapper's bytecode
let wbc: string = WRAP.bytecode;
for (const libs of Object.values(WRAP.linkReferences as Record<string, Record<string, { start: number; length: number }[]>>))
    for (const refs of Object.values(libs)) for (const r of refs) wbc = wbc.slice(0, 2 + r.start * 2) + (await lib.getAddress()).slice(2).toLowerCase() + wbc.slice(2 + (r.start + r.length) * 2);
const cusd = await (await new ContractFactory(WRAP.abi, wbc, aliceW).deploy(await usd.getAddress(), "Confidential Test USD", "cTUSD", "https://example.com/ctusd.json", fees)).waitForDeployment() as unknown as Contract;
const token = await cusd.getAddress();
log(`confidential token ${token}`);
const fromBlock = (await p.getBlockNumber()) + 1;

await (await usd.mint(alice, 1_000_000_000n, fees)).wait();
await (await usd.approve(token, 1_000_000_000n, fees)).wait();
await (await cusd.shield(alice, 1_000_000_000n, fees)).wait();
log("alice shielded 1,000");

const aliceC = await cofhe(key(0).privateKey), bobC = await cofhe(key(1).privateKey);
const pay = async (from: NonceManager, client: typeof aliceC, to: string, amount: bigint) => {
    const [enc, proof] = await client.encryptInputs([Encryptable.uint64(amount)]).setConsumingContract(token).execute();
    await (await (cusd.connect(from) as Contract)["confidentialTransfer(address,bytes32,bytes)"](to, enc, proof, fees)).wait();
};
await pay(aliceW, aliceC, bob, 250_000_000n); log("alice paid bob 250");
await pay(bobW, bobC, alice, 50_000_000n); log("bob paid alice 50");
await (await cusd["unshield(address,address,uint64)"](alice, alice, 100_000_000n, fees)).wait(); log("alice unshielded 100");
const toBlock = await p.getBlockNumber();

const readerC = await cofhe(readerKey.privateKey);
const sharing = await aliceC.acp.createSharing({ issuer: alice, recipient: readerKey.address, name: "books reader" });
const imported = await readerC.acp.importShared(ACPUtils.serialize(sharing) as never);
// each share needs its own revocation handle (revokerData, with the chain's revoker): left unset, every share from one
// client carries the same one, and revoking any of them revokes them all
const first = sharing as unknown as { revokerContract: string; revokerData: number };
const second = await aliceC.acp.createSharing({ issuer: alice, recipient: readerKey.address, name: "books reader, revoked",
    revokerContract: first.revokerContract, revokerData: first.revokerData + 1 });
if ((second as { revokerData?: unknown }).revokerData === (sharing as { revokerData?: unknown }).revokerData) throw new Error("the two shares share a revocation handle");
const revoked = await readerC.acp.importShared(ACPUtils.serialize(second) as never);
await aliceC.acp.revokeACP(second as never); log("alice revoked her second share");
const bobs = await readerC.acp.importShared(ACPUtils.serialize(await bobC.acp.createSharing({ issuer: bob, recipient: readerKey.address, name: "Bob's share" })) as never);
writeFileSync(`scenario-${process.env.NETWORK ?? "base-sepolia"}.json`, JSON.stringify({ network: process.env.NETWORK ?? "base-sepolia", rpc: RPC, chainId: NET.viem.id, token, underlying: await usd.getAddress(), alice, bob, reader: readerKey.address,
    fromBlock, toBlock, acp: ACPUtils.serialize(imported), revokedAcp: ACPUtils.serialize(revoked), bobAcp: ACPUtils.serialize(bobs) }, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
log(`scenario written, blocks ${fromBlock}–${toBlock}; alice spent ${Number(startBal - (await p.getBalance(alice))) / 1e18} ETH`);
