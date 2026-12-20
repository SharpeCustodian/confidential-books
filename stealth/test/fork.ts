/* What the stealth adapter's shared-test scripts share: a LOCAL fork of Ethereum mainnet (anvil), so the scenarios run
   against the real deployed contracts (the ERC-5564 announcer, the ERC-6538 registry, Umbra and its registry, the Safe
   factory) and nothing touches mainnet itself; a funded throwaway payer; a test dollar; the case files; and the shared
   test, run through the front door while the fork is still up. */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Contract, ContractFactory, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { followed } from "../../core/test/followed.js";

export async function fork() {
    const port = 19545 + Math.floor(Math.random() * 1000), rpc = `http://127.0.0.1:${port}`;
    const anvil = spawn("anvil", ["--port", String(port), "--silent", "--fork-url", process.env.FORK_URL ?? "https://ethereum-rpc.publicnode.com"], { stdio: "ignore" });
    process.once("exit", () => anvil.kill());             // a test ends with process.exit, which runs no finally
    const p = new JsonRpcProvider(rpc, 1, { staticNetwork: true, cacheTimeout: -1 });
    for (let i = 0; i < 150; i++) { try { await p.getBlockNumber(); break; } catch { await sleep(200); } }
    const forkBlock = await p.getBlockNumber();
    const fund = async (address: string, wei = "0x3635C9ADC5DEA00000") => p.send("anvil_setBalance", [address, wei]);
    const fresh = Wallet.createRandom().connect(p);
    await fund(fresh.address);
    const payer = new NonceManager(fresh);
    const art = JSON.parse(readFileSync(new URL("./contracts/out/TestUSD.sol/TestUSD.json", import.meta.url), "utf8"));
    const usd = (await (await new ContractFactory(art.abi, art.bytecode.object, payer).deploy()).waitForDeployment()) as unknown as Contract;
    // the periods start at the first block after the fork: everything the scenario does, and none of mainnet's own past
    const start = new Date(Number((await p.getBlock(forkBlock + 1))!.timestamp) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const dir = mkdtempSync(join(tmpdir(), "stealth-cases-"));
    /** Ten minutes later on the fork: the time from which a grant begins that is younger than what came before it. */
    const later = async () => {
        await p.send("evm_increaseTime", [600]); await p.send("evm_mine", []);
        return new Date(Number((await p.getBlock("latest"))!.timestamp) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    };
    return { rpc, p, anvil, forkBlock, fund, payer, usd, start, dir, later };
}
export type Fork = Awaited<ReturnType<typeof fork>>;

/** A material file (mode 600, in the fork's scratch folder) and its fingerprint. */
export function material(f: Fork, name: string, text: string) {
    const file = join(f.dir, name);
    writeFileSync(file, text, { mode: 0o600 });
    return { file, fingerprint: "sha256:" + createHash("sha256").update(readFileSync(file)).digest("hex") };
}

/** A grant for one of the stealth methods. */
export const grant = (id: string, method: string, account: string, assets: string[], fingerprint: string, from: string) => ({
    version: "read-grant/0", id: `urn:uuid:${id}`, family: "stealth", method, account, ...(assets.length ? { assets } : {}),
    material: { kind: "viewing private key", fingerprint, held_by: "the test" }, from, revocable: "none", issued_by: account, issued_at: from });

/** The history of the contract a method looks for its addresses in, kept from the fork on before any read, once its blocks
    are final and some minutes old; the reads that follow begin from it. */
export async function keep(f: Fork, method: string, contract: string) {
    await f.p.send("anvil_mine", ["0x50", "0xc"]);
    await followed({ method, network: "eip155:1", endpoints: [f.rpc], settings: { history_from: f.forkBlock } }, join(f.dir, "state"),
        async through => (await f.p.getLogs({ address: contract, fromBlock: f.forkBlock, toBlock: through })).length);
}

/** Write the cases and run the shared test through the front door; returns its exit code. */
export function conform(f: Fork, cases: { name: string; grant: { from: string }; material: string; settings?: Record<string, unknown>; references?: string[]; expect: object }[]): number {
    const until = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const file = join(f.dir, "conformance-case.json");
    writeFileSync(file, JSON.stringify({ version: "conformance-case/0", adapter: "stealth", cases: cases.map(c => ({ name: c.name,
        request: { version: "read-request/0", action: "read", grant: c.grant, material: c.material, period: { from: c.grant.from, until }, endpoints: [f.rpc], settings: c.settings ?? {},
            state: join(f.dir, "state"), ...(c.references ? { references: c.references } : {}) },
        expect: c.expect })) }, null, 2));
    const r = spawnSync("npx", ["--no-install", "tsx", "../core/cbooks.ts", "conform", file, "--out", join(f.dir, "books")], { stdio: "inherit" });
    // the same periods in two halves
    if (!r.status) { const h = spawnSync("npx", ["--no-install", "tsx", "../core/test/halves.ts", file], { stdio: "inherit" }); if (h.status) return h.status; }
    // and again through an endpoint that lies once (test.sh, LIES)
    if (!r.status && process.env.LIES) return spawnSync("npx", ["--no-install", "tsx", "../core/test/lies.ts", file, "--most", process.env.LIES], { stdio: "inherit" }).status ?? 1;
    return r.status ?? 1;
}
