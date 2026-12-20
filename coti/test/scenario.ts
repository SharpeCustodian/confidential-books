/* The scenario on COTI TESTNET (gcEVM, test COTI only), with COTI's own PrivateERC20Mock: Alice (account 0 of the test
   mnemonic), Bob (account 1) and a READER (account 2) are onboarded (each gets its AES key from the network). Alice is minted
   1,000 (public to private), pays Bob 250 privately, Bob pays her 50, 100 is burned from her (private to public). Then the
   second grant method: Alice names the reader as her account's encryption address, and Bob pays her 30, which is now
   encrypted to the reader's key, not hers. Then Alice takes her encryption address back, and Bob pays her 20, encrypted
   to her again. Writes $OUT/scenario-coti.json (the AES keys stay out of the repository).
     MNEMONIC_FILE=<file> COTI_ARTIFACTS=<coti-contracts>/artifacts OUT=<scratch dir> npx tsx test/scenario.ts */
import { readFileSync, writeFileSync } from "node:fs";
import { Wallet, JsonRpcProvider, ContractFactory, Contract, Mnemonic, HDNodeWallet, parseEther, NonceManager } from "@coti-io/coti-ethers";

const RPC = process.env.RPC ?? "https://testnet.coti.io/rpc", CHAIN = 7082400;
const provider = new JsonRpcProvider(RPC, CHAIN, { staticNetwork: true } as never);
const phrase = Mnemonic.fromPhrase(readFileSync(process.env.MNEMONIC_FILE!, "utf8").trim());
const key = (i: number) => HDNodeWallet.fromMnemonic(phrase, `m/44'/60'/0'/0/${i}`).privateKey;
const alice = new Wallet(key(0), provider), bob = new Wallet(key(1), provider), reader = new Wallet(key(2), provider);
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const U = (x: number) => BigInt(x) * 1_000_000n;

// onboarding and each payment ask an account to hold 12,000,000 gas, some 0.012 test COTI, and spend little of it: what alice and bob have
// between them goes round
const held = (w: Wallet) => provider.getBalance(w.address);
for (const [w, least] of [[alice, "0.1"], [bob, "0.1"], [reader, "0.03"]] as const) if ((await held(w)) < parseEther(least)) {
    const from = (await held(alice)) > (await held(bob)) ? alice : bob;
    await (await from.sendTransaction({ to: w.address, value: 2n * parseEther(least) })).wait();
}
log("each has test COTI for gas");
for (const w of [alice, bob, reader]) await w.generateOrRecoverAes();
log("alice, bob and the reader onboarded (each has its AES key)");

const art = JSON.parse(readFileSync(`${process.env.COTI_ARTIFACTS}/contracts/mocks/token/PrivateERC20/PrivateERC20Mock.sol/PrivateERC20Mock.json`, "utf8"));
const token = await (await new ContractFactory(art.abi, art.bytecode, alice).deploy({ gasLimit: 12_000_000 })).waitForDeployment() as unknown as Contract;
const T = await token.getAddress();
log(`private token ${T}`);
const fromBlock = await provider.getBlockNumber();
const time = async () => Number((await provider.getBlock("latest"))!.timestamp);
const start = (await time()) - 60;
const SEND = "transfer(address,((uint256,uint256),bytes))";
const selector = token.interface.getFunction(SEND)!.selector;
const send = async (from: Wallet, to: string, amount: bigint) => {
    const it = await from.encryptValue256(amount, T, selector);
    await (await (token.connect(from) as Contract)[SEND](to, it, { gasLimit: 12_000_000 })).wait();
};
await (await (token.connect(alice) as Contract)["mint(address,uint256)"](alice.address, U(1000), { gasLimit: 12_000_000 })).wait(); log("1,000 minted to alice");
await send(alice, bob.address, U(250)); log("alice paid bob 250 privately");
await send(bob, alice.address, U(50)); log("bob paid alice 50 privately");
await (await (token.connect(alice) as Contract)["burn(address,uint256)"](alice.address, U(100), { gasLimit: 12_000_000 })).wait(); log("100 burned from alice");
const delegateBlockBefore = await provider.getBlockNumber();
const named = await (await (token.connect(alice) as Contract).setAccountEncryptionAddress(reader.address, { gasLimit: 12_000_000 })).wait();
const delegateBlock = named!.blockNumber;
const delegated = Number((await provider.getBlock(delegateBlock))!.timestamp);     // the naming's own block: a period ending here stops before it
log("alice named the reader as her encryption address");
await send(bob, alice.address, U(30)); log("bob paid alice 30 (encrypted to the reader now)");
const reset = await (await (token.connect(alice) as Contract).setAccountEncryptionAddress(alice.address, { gasLimit: 12_000_000 })).wait();
const resetAt = Number((await provider.getBlock(reset!.blockNumber))!.timestamp);
log("alice took her encryption address back");
await send(bob, alice.address, U(20)); log("bob paid alice 20 (encrypted to her again)");
const toBlock = await provider.getBlockNumber();
const end = await time();
writeFileSync(`${process.env.OUT}/scenario-coti.json`, JSON.stringify({ rpc: RPC, chainId: CHAIN, token: T, alice: alice.address, bob: bob.address, reader: reader.address,
    fromBlock, delegateBlockBefore, delegateBlock, toBlock, start, delegated, resetAt, end, aliceKey: alice.getUserOnboardInfo()!.aesKey, bobKey: bob.getUserOnboardInfo()!.aesKey,
    readerKey: reader.getUserOnboardInfo()!.aesKey }, null, 2));
log("scenario written");
process.exit(0);
