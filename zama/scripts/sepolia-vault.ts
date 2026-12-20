/* THE SAMPLE MONTH, REPRODUCED: a vault depositor's books on Zama's own Sepolia vault. Real contracts (Steakhouse
 * Confidential Prime USDC, as Zama deployed it on Sepolia), real FHE, Zama's real key service and relayer, Zama's own
 * keeper running the batches. ../samples/sepolia-vault-month is one run of this script.
 *
 *   SEPOLIA_RPC_URL=<archive endpoint> SEPOLIA_MNEMONIC_FILE=<test keys> npx hardhat run scripts/sepolia-vault.ts --network sepolia
 *
 * Test key 0 pays for gas; the fund (test key 1) mints test USDC (the mock is public-mint), makes it confidential, names
 * the reader (test key 2) as its decryption delegate, deposits, joins-and-quits a batch, unshields, withdraws, and
 * leaves a deposit waiting. The reader never sends a transaction and never sees the fund's key: it reads with its own
 * key, as the named delegate. Test money only: the keys must never hold anything real.
 *
 * Resumable: each step is recorded in sepolia-vault-state.json; a rerun skips what is done and waits where it must
 * (a batch runs once it is 58 minutes old; Zama's keeper runs them about hourly; if it has not, this script runs it, which
 * anyone may). Event history comes from a public node (wide log searches), state history from SEPOLIA_RPC_URL.
 */
import { ethers, fhevm } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { ACL_ABI, BATCHER_ABI, WRAPPER_ABI, amount as amt, delegateDecrypt, vaultBooks, vaultStack, writeFiles } from "../src";

const V = {
  usdc: "0x9b5Cd13b8eFbB58Dc25A05CF411D8056058aDFfF",
  cUsdc: "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639",
  cShares: "0x3f07Ef5A0C1E633DDfDC59b96218f8ED5b1d6f71",
  vault: "0x3DEcCf4D7C98B573faBA29f695CA06f568E2801f",
  dep: "0xF66Fc55060DF981449Fa746e8F58bD003370bE28",
  red: "0x9f3cF93246cBf333C6BE65fb7277724eC0c38543",
  acl: "0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D",
};
const LOGS_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const STATE = "sepolia-vault-state.json";
const OUT = path.resolve(__dirname, "../out");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: any[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function main() {
  await fhevm.initializeCLIApi();
  if (fhevm.isMock) throw new Error("run with --network sepolia");
  const [, fund, books] = await ethers.getSigners();
  const st: any = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { steps: {} };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
  const done = (k: string) => Boolean(st.steps[k]);
  const mark = (k: string, v: any = true) => { st.steps[k] = v; save(); };

  const usdc = new ethers.Contract(V.usdc, ["function mint(address,uint256)", "function approve(address,uint256) returns (bool)"], fund);
  const W = [...WRAPPER_ABI, "function wrap(address,uint256) returns (bytes32)", "function unwrap(address,address,bytes32,bytes) returns (bytes32)", "function unwrapAmount(bytes32) view returns (bytes32)",
    "function finalizeUnwrap(bytes32,uint64,bytes)", "function confidentialTransferAndCall(address,bytes32,bytes,bytes) returns (bytes32)",
    "event UnwrapRequested(address indexed receiver, bytes32 indexed unwrapRequestId, bytes32 amount)"];
  const B = [...BATCHER_ABI, "function claim(uint256,address) returns (bytes32)", "function quit(uint256) returns (bytes32)", "function dispatchBatch()", "function dispatchBatchCallback(uint256,uint64,bytes)"];
  const cUsdc = new ethers.Contract(V.cUsdc, W, fund);
  const cShares = new ethers.Contract(V.cShares, W, fund);
  const dep = new ethers.Contract(V.dep, B, fund);
  const red = new ethers.Contract(V.red, B, fund);
  const acl = new ethers.Contract(V.acl, ACL_ABI, fund);
  const wait = async (p: Promise<any>) => { const r = await (await p).wait(); return r; };
  const now = async () => (await ethers.provider.getBlock("latest"))!.timestamp;

  if (!st.startBlock) {
    st.startBlock = await ethers.provider.getBlockNumber();
    st.startTime = await now();
    save();
  }
  log(`fund ${fund.address}, books ${books.address}, start block ${st.startBlock}`);
  // gas for the fund, from the issuer's test ETH (Sepolia gas prices move a lot)
  const [issuer] = await ethers.getSigners();
  if ((await ethers.provider.getBalance(fund.address)) < ethers.parseEther("0.01")) {
    await (await issuer.sendTransaction({ to: fund.address, value: ethers.parseEther("0.02") })).wait();
    log("topped up the fund's test ETH from the issuer");
  }

  const join = async (tok: any, tokAddr: string, batcher: string, a: string) => {
    const enc = await fhevm.createEncryptedInput(tokAddr, fund.address).add64(amt(a)).encrypt();
    return wait(tok["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](batcher, enc.handles[0], enc.inputProof, "0x"));
  };
  // Wait until a batch has run (Zama's keeper), running it ourselves if the keeper is late. Returns its state.
  const untilRun = async (bat: any, from: any, id: number) => {
    for (;;) {
      const s = Number(await bat.batchState(id));
      if (s >= 2) return s; // Finalized or Canceled
      const age = (await now()) - Number(await bat.batchCreatedAt(id));
      const minAge = Number(await bat.batchMinBatchAge(id));
      if (s === 0 && age > minAge + 600) {
        log(`batch ${id}: keeper late (${age}s old), dispatching it ourselves`);
        try { await wait(bat.dispatchBatch()); } catch (e: any) { log("dispatch:", e.shortMessage ?? e.message); }
      } else if (s === 1) {
        const since = (await now()) - Number(await bat.batchDispatchedAt(id));
        if (since > 600) {
          log(`batch ${id}: dispatched ${since}s ago, finishing it ourselves`);
          const h = await from.unwrapAmount(await bat.unwrapRequestId(id));
          const r = await fhevm.publicDecrypt([h]);
          try { await wait(bat.dispatchBatchCallback(id, r.clearValues[h] as bigint, r.decryptionProof)); } catch (e: any) { log("callback:", e.shortMessage ?? e.message); }
        }
      } else log(`batch ${id}: ${["pending", "dispatched"][s]}, ${age}s old (runs at ${minAge}s)`);
      await sleep(60_000);
    }
  };
  // batcher getters the local ABI lacks
  const extra = ["function batchCreatedAt(uint256) view returns (uint256)", "function batchMinBatchAge(uint256) view returns (uint256)", "function batchDispatchedAt(uint256) view returns (uint256)"];
  const depX = new ethers.Contract(V.dep, [...B, ...extra], fund);
  const redX = new ethers.Contract(V.red, [...B, ...extra], fund);

  if (!done("shield")) {
    await wait(usdc.mint(fund.address, amt("100000")));
    await wait(usdc.approve(V.cUsdc, amt("100000")));
    const r = await wait(cUsdc.wrap(fund.address, amt("100000")));
    mark("shield", { block: r.blockNumber });
    log("minted 100,000 test USDC and made it confidential");
  }
  if (!done("delegate")) {
    const until = BigInt((await now()) + 30 * 86400);
    for (const c of [V.cUsdc, V.cShares, V.dep, V.red]) await wait(acl.delegateForUserDecryption(books.address, c, until));
    mark("delegate", { until: Number(until) });
    log("Books named as the fund's decryption delegate on the four contracts, for 30 days");
  }
  if (!done("deposit")) {
    const id = Number(await dep.currentBatchId());
    const r = await join(cUsdc, V.cUsdc, V.dep, "60000");
    mark("deposit", { batch: id, block: r.blockNumber });
    log(`joined deposit batch ${id} with 60,000`);
  }
  if (!done("deposit-run")) {
    const s = await untilRun(depX, cUsdc, st.steps.deposit.batch);
    mark("deposit-run", { state: s });
    log(`deposit batch ${st.steps.deposit.batch} ${s === 2 ? "executed" : "CANCELED"}`);
  }
  if (!done("deposit-claim")) {
    const r = await wait(dep.claim(st.steps.deposit.batch, fund.address));
    mark("deposit-claim", { block: r.blockNumber });
    log("claimed the confidential vault shares");
  }
  if (!done("join-quit")) {
    const id = Number(await dep.currentBatchId());
    // resume-safe: if an earlier run joined this batch and stopped before quitting, only quit
    if ((await dep.deposits(id, fund.address)) === ethers.ZeroHash) await join(cUsdc, V.cUsdc, V.dep, "5000");
    else log(`already in deposit batch ${id} from an earlier run; quitting it`);
    const r = await wait(dep.quit(id));
    mark("join-quit", { batch: id, block: r.blockNumber });
    log(`joined deposit batch ${id} with 5,000 and quit it`);
  }
  if (!done("unshield")) {
    const enc = await fhevm.createEncryptedInput(V.cUsdc, fund.address).add64(amt("10000")).encrypt();
    const rc = await wait(cUsdc["unwrap(address,address,bytes32,bytes)"](fund.address, fund.address, enc.handles[0], enc.inputProof));
    const ev = rc.logs.map((l: any) => { try { return cUsdc.interface.parseLog(l); } catch { return null; } }).find((x: any) => x?.name === "UnwrapRequested");
    const req = ev!.args[1];
    const h = await cUsdc.unwrapAmount(req);
    const r = await fhevm.publicDecrypt([h]);
    const f = await wait(cUsdc.finalizeUnwrap(req, r.clearValues[h] as bigint, r.decryptionProof));
    mark("unshield", { block: f.blockNumber });
    log("unshielded 10,000 back to plain test USDC");
  }
  if (!done("withdraw")) {
    const id = Number(await red.currentBatchId());
    const r = await join(cShares, V.cShares, V.red, "25000");
    mark("withdraw", { batch: id, block: r.blockNumber });
    log(`asked to withdraw 25,000 shares in withdrawal batch ${id}`);
  }
  if (!done("withdraw-run")) {
    const s = await untilRun(redX, cShares, st.steps.withdraw.batch);
    mark("withdraw-run", { state: s });
    log(`withdrawal batch ${st.steps.withdraw.batch} ${s === 2 ? "executed" : "CANCELED"}`);
  }
  if (!done("withdraw-claim")) {
    const r = await wait(red.claim(st.steps.withdraw.batch, fund.address));
    mark("withdraw-claim", { block: r.blockNumber });
    log("claimed the withdrawal (confidential USDC)");
  }
  if (!done("pending")) {
    const id = Number(await dep.currentBatchId());
    const r = await join(cUsdc, V.cUsdc, V.dep, "3000");
    mark("pending", { batch: id, block: r.blockNumber });
    log(`joined deposit batch ${id} with 3,000 (left waiting at the close)`);
  }
  if (!st.endTime) { st.endTime = (await now()) + 1; save(); }

  // ---- the books, as the delegate
  class Split extends ethers.JsonRpcProvider {
    logsP = new ethers.JsonRpcProvider(LOGS_RPC, 11155111, { staticNetwork: true });
    async getLogs(f: any) { return this.logsP.getLogs(f); }
  }
  const rp = new Split(process.env.SEPOLIA_RPC_URL!, 11155111, { staticNetwork: true });
  const S = vaultStack({ cUsdc: V.cUsdc, cShares: V.cShares, vault: V.vault, dep: V.dep, red: V.red }, rp);
  // the relayer wants the signature without its 0x
  const decrypt = await delegateDecrypt(fhevm as any, books, fund.address, [V.cUsdc, V.cShares, V.dep, V.red], { bareSignature: true });
  const names = new Map([[V.dep, "deposit batcher"], [V.red, "withdrawal batcher"], [fund.address, "fund"]].map(([a, n]) => [a.toLowerCase(), n]));
  log("closing the books as the delegate...");
  const r = await vaultBooks(S, fund.address, decrypt, st.startTime, st.endTime, { provider: rp, names, historyFrom: st.startBlock, markEvery: 3600 });
  const dir = writeFiles(path.join(OUT, "sepolia-vault-month"), r.files);
  console.log("\n" + r.files["close.md"]);
  log(`${decrypt.requests()} decryption requests to Zama's relayer, as the delegate; files in ${dir}`);
  if (r.problems.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
