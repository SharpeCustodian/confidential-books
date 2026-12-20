/* The scenario on Circle's ARC TESTNET against Hinkal's live contracts (testnet USDC, which is also Arc's gas). Accounts 0,
   1 and 2 of the test mnemonic are Alice, Bob and a vendor. Alice shields some USDC, and a little more without a proof, which
   makes a note on chain; she pays Bob privately, Bob pays her, and she sends some of her private balance to her own public
   address and some to the vendor's; and Bob sends from his private balance to ALICE'S public address, which must not let his
   key pass as hers, and gives her back what he was paid. (A run costs about 1.7 USDC, all of it Hinkal's fees.) Then both export their NULLIFYING KEYS for the reader, which cannot spend. Writes
   $OUT/scenario-hinkal.json (the keys stay out of the repository). Proofs are made on this machine (generateProofRemotely:
   false): Hinkal's default sends the account's nullifying key to its enclave to build each transaction. The reader proves
   nothing, and starts no session of Hinkal's as this does.
     MNEMONIC_FILE=<file> OUT=<scratch dir> npx tsx test/scenario.ts */
import { readFileSync, writeFileSync } from "node:fs";
import { ethers } from "ethers";
import { createRequire } from "node:module";
// Hinkal's ESM build imports lodash's named exports, which Node's ESM loader rejects: use its CommonJS build
const { prepareEthersHinkal } = createRequire(import.meta.url)("@hinkal/common/providers/prepareEthersHinkal");

const RPC = process.env.RPC ?? "https://rpc.testnet.arc.io", CHAIN = 5042002;
const USDC = "0x3600000000000000000000000000000000000000";   // Arc's USDC (ERC-20 view, 6 decimals; native gas uses 18)
const provider = new ethers.JsonRpcProvider(RPC, CHAIN, { staticNetwork: true });
const phrase = ethers.Mnemonic.fromPhrase(readFileSync(process.env.MNEMONIC_FILE!, "utf8").trim());
const [alice, bob, vendor] = [0, 1, 2].map(i => new ethers.NonceManager(ethers.HDNodeWallet.fromMnemonic(phrase, `m/44'/60'/0'/0/${i}`).connect(provider)));
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const U = (x: string) => ethers.parseUnits(x, 6);
const OUT = process.env.OUT!;
// the month, in USDC: little more than the relayer's fees, which are about 0.35 a transaction whatever the amount
const A = { unproved: "0.2", aliceToBob: "0.5", bobToAlice: "0.2", aliceOut: "0.4", aliceToVendor: "0.1", bobToAlicePublic: "1.3" };

const aliceAddr = await alice.getAddress(), bobAddr = await bob.getAddress(), vendorAddr = await vendor.getAddress();
if ((await provider.getBalance(bobAddr)) < ethers.parseEther("1")) { await (await alice.sendTransaction({ to: bobAddr, value: ethers.parseEther("2") })).wait(); log("bob given 2 test USDC for gas"); }
const spare = (await provider.getBalance(vendorAddr)) - ethers.parseEther("0.2");
if (spare > ethers.parseEther("0.5")) { await (await vendor.sendTransaction({ to: aliceAddr, value: spare })).wait(); log(`the vendor gave back ${ethers.formatEther(spare)} from earlier runs`); }
const fromBlock = Number(process.env.FROM_BLOCK ?? await provider.getBlockNumber());
const start = Number((await provider.getBlock(fromBlock))!.timestamp) - 60;
const ha = await prepareEthersHinkal(alice as never, { useFileCache: true, cacheFilePath: `${OUT}/hinkalCache-alice.json`, generateProofRemotely: false } as never);
const hb = await prepareEthersHinkal(bob as never, { useFileCache: true, cacheFilePath: `${OUT}/hinkalCache-bob.json`, generateProofRemotely: false } as never);
log("both signed in to Hinkal");

// outgoing amounts are negative; the relayer's fee is charged in the named fee token (USDC here), or the SDK picks one
// the account may not hold
const balance = async (h: typeof ha) => ((await h.getTotalBalance(CHAIN, true)) as { erc20Address?: string; token?: { erc20TokenAddress: string }; balance: bigint }[])
    .filter(b => (b.erc20Address ?? b.token?.erc20TokenAddress ?? "").toLowerCase() === USDC).reduce((t, b) => t + BigInt(b.balance), 0n);
const settle = async (h: typeof ha, want: bigint) => { for (let i = 0; i < 40; i++) { const b = await balance(h); if (b >= want) return b; await new Promise(r => setTimeout(r, 6000)); } throw new Error("balance did not arrive"); };

const hash = (x: unknown) => typeof x === "string" ? x : (x as ethers.TransactionResponse).hash;
// a run needs about 2.4 from Alice, and as much as that from Bob, who keeps what earlier ones left him
const had = await balance(ha), shield = had < U("2.1") ? U("2.4") - had : U("0.3");
const t0 = await ha.deposit(CHAIN, [USDC], [shield]) as ethers.TransactionResponse;
await provider.waitForTransaction(hash(t0)); log(`alice shielded ${ethers.formatUnits(shield, 6)} (${hash(t0)})`);
const t00 = await ha.prooflessDeposit(CHAIN, [USDC], [U(A.unproved)]);
await provider.waitForTransaction(hash(t00)); log(`and ${A.unproved} without a proof (${hash(t00)})`);
await settle(ha, had + shield + U(A.unproved));
const bobHad = await balance(hb), bobInfo = hb.getRecipientInfo(), aliceInfo = ha.getRecipientInfo();
const t1 = await ha.transfer(CHAIN, [USDC], [-U(A.aliceToBob)], bobInfo, USDC); log(`alice paid bob ${A.aliceToBob} privately (${hash(t1)})`);
await settle(hb, bobHad + U(A.aliceToBob));
const aliceHad = await balance(ha);
const t2 = await hb.transfer(CHAIN, [USDC], [-U(A.bobToAlice)], aliceInfo, USDC); log(`bob paid alice ${A.bobToAlice} privately (${hash(t2)})`);
await settle(ha, aliceHad + U(A.bobToAlice));
const send = async (h: typeof ha, amount: string, to: string, what: string) => {
    const tx = hash(await h.withdraw(CHAIN, [USDC], [-U(amount)], to, false, USDC));
    await provider.waitForTransaction(tx); await new Promise(r => setTimeout(r, 15000)); log(`${what} (${tx})`);
    return tx;
};
const w1 = await send(ha, A.aliceOut, aliceAddr, `alice sent ${A.aliceOut} to her public address`);
const w2 = await send(ha, A.aliceToVendor, vendorAddr, `alice sent ${A.aliceToVendor} to the vendor's public address`);
const w3 = await send(hb, A.bobToAlicePublic, aliceAddr, `bob sent ${A.bobToAlicePublic} to alice's public address`);
const toBlock = await provider.getBlockNumber();
const end = Number((await provider.getBlock(toBlock))!.timestamp);
writeFileSync(`${OUT}/scenario-hinkal.json`, JSON.stringify({ rpc: RPC, chainId: CHAIN, token: USDC, alice: aliceAddr, bob: bobAddr, vendor: vendorAddr, fromBlock, toBlock, start, end,
    amounts: { ...A, shielded: ethers.formatUnits(shield, 6) }, transactions: { alicePaysBob: hash(t1), bobPaysAlice: hash(t2), aliceWithdraws: w1, alicePaysVendor: w2, bobPaysAlicePublicly: w3 },
    nullifyingKey: ha.getNullifyingKey().toString(), bobNullifyingKey: hb.getNullifyingKey().toString(),
    aliceBalance: (await balance(ha)).toString(), bobBalance: (await balance(hb)).toString() }, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
log("scenario written");
process.exit(0);
