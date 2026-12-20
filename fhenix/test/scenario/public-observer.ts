/* The observer scenario (observer-scenario.ts) on a public test network (Base Sepolia by default) with CoFHE's real
   input verifier and threshold network, test ETH only. Alice (account 0 of the test mnemonic) deploys Fhenix's
   ConfidentialHarness (the ERC20Confidential core and library, with test seams), shields 1,000, then the token names a
   fresh OBSERVER address that holds nothing; Alice pays Bob (account 1) 250, Bob pays her 50, she unshields 100. The
   token grants the observer the two values from before it, then names a SECOND observer, and Alice pays Bob 5, which
   only the second can open. The observers, and a stranger, each make their own permit. Writes
   scenario-observer-<network>.json for test/conformance.ts. The mnemonic is read from the file and never printed.
     FHENIX_CONTRACTS=<checkout, compiled> MNEMONIC_FILE=<file> [NETWORK=…] npx tsx test/scenario/public-observer.ts */
import { readFileSync, writeFileSync } from "node:fs";
import { Contract, ContractFactory, HDNodeWallet, JsonRpcProvider, Mnemonic, NonceManager, Wallet, id } from "ethers";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia as viemBase, arbitrumSepolia as viemArb } from "viem/chains";
import { Encryptable } from "@cofhe/sdk";
import { createCofheClient, createCofheConfig } from "@cofhe/sdk/node";
import { baseSepolia, arbSepolia } from "@cofhe/sdk/chains";
import { ACPUtils } from "@cofhe/sdk/acps";

const NETS = {
    "base-sepolia": { rpc: "https://sepolia.base.org", cofhe: baseSepolia, viem: viemBase, fee: 50_000_000n },
    "arb-sepolia": { rpc: "https://sepolia-rollup.arbitrum.io/rpc", cofhe: arbSepolia, viem: viemArb, fee: 200_000_000n },
} as const;
const NAME = (process.env.NETWORK ?? "base-sepolia") as keyof typeof NETS, NET = NETS[NAME], RPC = process.env.RPC ?? NET.rpc;
const art = (p: string) => JSON.parse(readFileSync(`${process.env.FHENIX_CONTRACTS!}/artifacts/contracts/${p}`, "utf8"));
const phrase = Mnemonic.fromPhrase(readFileSync(process.env.MNEMONIC_FILE!, "utf8").trim());
const p = new JsonRpcProvider(RPC, NET.viem.id, { staticNetwork: true });
const key = (i: number) => HDNodeWallet.fromMnemonic(phrase, `m/44'/60'/0'/0/${i}`);
const aliceW = new NonceManager(key(0).connect(p)), bobW = new NonceManager(key(1).connect(p));
const alice = key(0).address, bob = key(1).address, observerKey = Wallet.createRandom(), secondKey = Wallet.createRandom(), strangerKey = Wallet.createRandom();
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const fees = { maxFeePerGas: NET.fee, maxPriorityFeePerGas: NET.fee / 10n };
const cofhe = async (pk: string) => {
    const client = createCofheClient(createCofheConfig({ supportedChains: [NET.cofhe] }));
    await client.connect(createPublicClient({ chain: NET.viem, transport: http(RPC) }) as never,
        createWalletClient({ chain: NET.viem, transport: http(RPC), account: privateKeyToAccount(pk as `0x${string}`) }) as never);
    return client;
};

const startBal = await p.getBalance(alice);
log(`alice ${alice} ${Number(startBal) / 1e18} ETH; observer ${observerKey.address} (holds nothing)`);
const LIB = art("ERC20Confidential/ERC20ConfidentialLib.sol/ERC20ConfidentialLib.json"), H = art("test/ConfidentialHarness.sol/ConfidentialHarness.json");
const lib = await (await new ContractFactory(LIB.abi, LIB.bytecode, aliceW).deploy(fees)).waitForDeployment();
let bc: string = H.bytecode;
for (const libs of Object.values(H.linkReferences as Record<string, Record<string, { start: number; length: number }[]>>))
    for (const refs of Object.values(libs)) for (const r of refs) bc = bc.slice(0, 2 + r.start * 2) + (await lib.getAddress()).slice(2).toLowerCase() + bc.slice(2 + (r.start + r.length) * 2);
const t = await (await new ContractFactory(H.abi, bc, aliceW).deploy(fees)).waitForDeployment() as unknown as Contract;
const token = await t.getAddress();
await (await t.initialize(6, fees)).wait();
log(`confidential token (harness) ${token}`);
const fromBlock = (await p.getBlockNumber()) + 1;

await (await t.ledgerMintPublic(alice, 1_000_000_000n, fees)).wait();
const shield = await (await t.shield(1_000_000_000n, fees)).wait();
const past = [shield!.logs.find((l: { topics: readonly string[] }) => l.topics[0] === id("ConfidentialTransfer(address,address,bytes32)"))!.topics[3],
    await t.confidentialBalanceOf(alice, { blockTag: shield!.blockNumber })];
log("alice shielded 1,000 (before any observer)");
await (await t.setObserverPublic(observerKey.address, fees)).wait();
log("the token names the observer");

const aliceC = await cofhe(key(0).privateKey), bobC = await cofhe(key(1).privateKey);
const pay = async (from: NonceManager, client: typeof aliceC, to: string, amount: bigint) => {
    const [enc, proof] = await client.encryptInputs([Encryptable.uint64(amount)]).setConsumingContract(token).execute() as unknown as [string, string];
    await (await (t.connect(from) as Contract)["confidentialTransfer(address,bytes32,bytes)"](to, enc, proof, fees)).wait();
};
await pay(aliceW, aliceC, bob, 250_000_000n); log("alice paid bob 250");
await pay(bobW, bobC, alice, 50_000_000n); log("bob paid alice 50");
await (await t["unshield(uint64)"](100_000_000n, fees)).wait(); log("alice unshielded 100");
await (await t.grantPastPublic(observerKey.address, past, fees)).wait(); log("the token grants the observer the values from before it");
const replaced = (await (await t.setObserverPublic(secondKey.address, fees)).wait())!.blockNumber; log("the token names a second observer");
await pay(aliceW, aliceC, bob, 5_000_000n); log("alice paid bob 5");
const toBlock = await p.getBlockNumber();

const own = await (await cofhe(observerKey.privateKey)).acp.createSelf({ issuer: observerKey.address, name: "books observer" });
const other = await (await cofhe(strangerKey.privateKey)).acp.createSelf({ issuer: strangerKey.address, name: "not the observer" });
const twos = await (await cofhe(secondKey.privateKey)).acp.createSelf({ issuer: secondKey.address, name: "the second observer" });
writeFileSync(`scenario-observer-${NAME}.json`, JSON.stringify({ network: NAME, rpc: RPC, chainId: NET.viem.id, token, admin: alice, alice, bob,
    observer: observerKey.address, second: secondKey.address, stranger: strangerKey.address, fromBlock, toBlock, replaced, past,
    acp: ACPUtils.serialize(own), secondAcp: ACPUtils.serialize(twos), strangerAcp: ACPUtils.serialize(other) },
    (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
log(`scenario written, blocks ${fromBlock}–${toBlock}; alice spent ${Number(startBal - (await p.getBalance(alice))) / 1e18} ETH`);
process.exit(0);
