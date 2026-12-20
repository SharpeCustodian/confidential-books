/* A month on a LOCAL chain with Railgun's own contracts (their deploy:test task, at the addresses Railgun's SDK expects for
   its Hardhat network, which needs no Proof of Innocence): the company shields 1,000 test dollars from its public wallet,
   pays a vendor 250 privately, the vendor pays it 50 back, and it unshields 100 to its public wallet. Every private step
   is proved on this machine by Railgun's own prover. Writes $OUT/scenario.json with the company's SHAREABLE VIEWING KEY.
     (in a checkout of Railgun-Privacy/contract) npx hardhat node & npx hardhat deploy:test --network localhost
     OUT=<scratch dir> npx tsx test/scenario.ts */
import { writeFileSync } from "node:fs";
import { ethers } from "ethers";
import * as snarkjs from "snarkjs";
import { w, startEngine, stopEngine, TXV, NETWORK_CONFIG, NetworkName } from "../src/engine.js";
import { EVMGasType } from "@railgun-community/shared-models";

const RPC = "http://127.0.0.1:8545", NET = NetworkName.Hardhat;
const TOKEN = "0xfaAddC93baf78e89DCf37bA67943E1bE8F37Bb8c";   // deploy:test's TestERC20 (18 decimals, open mint)
const PROXY = NETWORK_CONFIG[NET].proxyContract;
const provider = new ethers.JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
const dev = (i: number) => new ethers.NonceManager(ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk", undefined, `m/44'/60'/0'/0/${i}`).connect(provider));
const companyPublic = dev(1), vendorPublic = dev(2);
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const U = (x: string) => ethers.parseUnits(x, 18);
const gas = async (gasEstimate: bigint) => { const f = await provider.getFeeData(); return { evmGasType: EVMGasType.Type2, gasEstimate, maxFeePerGas: f.maxFeePerGas ?? 1n, maxPriorityFeePerGas: f.maxPriorityFeePerGas ?? 1n } as const; };

const chain = await startEngine(NET, [RPC]);
w.getProver().setSnarkJSGroth16(snarkjs.groth16 as never);       // a payment is proven; reading proves nothing
const fromBlock = await provider.getBlockNumber();
const make = async () => { const encryptionKey = ethers.hexlify(ethers.randomBytes(32)).slice(2); const info = await w.createRailgunWallet(encryptionKey, ethers.Wallet.createRandom().mnemonic!.phrase, { [NET]: fromBlock } as never); return { ...info, encryptionKey }; };
const company = await make(), vendor = await make();
log(`company ${company.railgunAddress.slice(0, 16)}…, vendor ${vendor.railgunAddress.slice(0, 16)}…`);
const sync = async (...ids: string[]) => { const done = ids.map(id => w.awaitWalletScan(id, chain)); await w.refreshBalances(chain, ids); await Promise.all(done); };

// shield 1,000 from the company's public wallet
const token = new ethers.Contract(TOKEN, ["function mint(address,uint256)", "function approve(address,uint256) returns (bool)"], companyPublic);
await (await token.mint(await companyPublic.getAddress(), U("1000"))).wait();
await (await token.approve(PROXY, U("1000"))).wait();
const shieldKey = ethers.keccak256(await companyPublic.signMessage(w.getShieldPrivateKeySignatureMessage()));
const shieldTo = ["600", "400"].map(amount => ({ tokenAddress: TOKEN, amount: U(amount), recipientAddress: company.railgunAddress }));     // two in one transaction
const { gasEstimate: gs } = await w.gasEstimateForShield(TXV, NET, shieldKey, shieldTo, [], await companyPublic.getAddress());
await (await companyPublic.sendTransaction((await w.populateShield(TXV, NET, shieldKey, shieldTo, [], await gas(gs))).transaction)).wait();
log("company shielded 1,000");

const pay = async (from: typeof company, sender: ethers.NonceManager, to: string, amount: string, memo: string) => {
    await sync(from.id);
    const r = [{ tokenAddress: TOKEN, amount: U(amount), recipientAddress: to }];
    const { gasEstimate } = await w.gasEstimateForUnprovenTransfer(TXV, NET, from.id, from.encryptionKey, memo, r, [], await gas(0n), undefined, true);
    await w.generateTransferProof(TXV, NET, from.id, from.encryptionKey, true, memo, r, [], undefined, true, undefined, () => {});
    await (await sender.sendTransaction((await w.populateProvedTransfer(TXV, NET, from.id, true, memo, r, [], undefined, true, undefined, await gas(gasEstimate))).transaction)).wait();
};
await pay(company, companyPublic, vendor.railgunAddress, "250", "invoice 1041"); log("company paid the vendor 250 privately (proof)");
await pay(vendor, vendorPublic, company.railgunAddress, "50", "refund"); log("the vendor paid the company 50 privately (proof)");

await sync(company.id);
const out = [{ tokenAddress: TOKEN, amount: U("100"), recipientAddress: await companyPublic.getAddress() }];
const { gasEstimate: gu } = await w.gasEstimateForUnprovenUnshield(TXV, NET, company.id, company.encryptionKey, out, [], await gas(0n), undefined, true);
await w.generateUnshieldProof(TXV, NET, company.id, company.encryptionKey, out, [], undefined, true, undefined, () => {});
await (await companyPublic.sendTransaction((await w.populateProvedUnshield(TXV, NET, company.id, out, [], undefined, true, undefined, await gas(gu))).transaction)).wait();
log("company unshielded 100 to its public wallet (proof)");

writeFileSync(`${process.env.OUT}/scenario.json`, JSON.stringify({ rpc: RPC, network: NET, token: TOKEN, fromBlock, company: company.railgunAddress, vendor: vendor.railgunAddress,
    companyPublic: await companyPublic.getAddress(), vendorPublic: await vendorPublic.getAddress(),
    viewingKey: await w.getWalletShareableViewingKey(company.id), vendorViewingKey: await w.getWalletShareableViewingKey(vendor.id) }, null, 2));
log("scenario written");
await stopEngine();
process.exit(0);
