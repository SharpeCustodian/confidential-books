/* What the reader does with what it must not trust (the second review's P-B1, P-B2 and P-B4, .review/audit/peer-findings-bubble.md),
   the company's month read through go-betweens:
     - in front of Bubble's proxy: the evaluators' signatures dropped from every value it opens, or made by another key; the key
       shares it sends when the reader onboards changed (their signatures then no longer fit). Each must fail the read;
     - in front of both Sepolia endpoints, the chain as it would be had a stranger with nothing called the token's public-amount
       functions in one transaction (transfer to the company and transferFrom out of it, each of a million: the token states both
       whatever happens), and had another holder asked an unshield for the master while the company is the master. Neither may
       stand in the books as money that moved.
   After test/conformance.ts has written the cases (and the month of test/scenario/month-scenario.ts is the one in them):
       npx tsx test/gaps.ts <its conformance-case.json>      (ADAPTER=<a copy of this folder> to run another) */
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Wallet } from "ethers";

const cases = JSON.parse(readFileSync(process.argv[2] ?? (() => { throw new Error("give the conformance-case.json"); })(), "utf8")) as { cases: { name: string; request: { settings: Record<string, unknown> } }[] };
const base = cases.cases.find(c => c.name.startsWith("the company's month"))!.request;
const UP = "https://proxy.testnet.bubble.sodalabs.xyz", forger = Wallet.createRandom();
type Lie = (route: string, body: Record<string, unknown>) => Record<string, unknown>;

function between(lie: Lie): Promise<{ url: string; close(): void }> {
    return new Promise(ready => {
        const server = http.createServer(async (req, res) => {
            let body = ""; for await (const c of req) body += c;
            const r = await fetch(UP + req.url, { method: req.method, headers: { "content-type": "application/json" }, body: req.method === "POST" ? body : undefined });
            const text = await r.text();
            let out = text; try { out = JSON.stringify(lie(req.url ?? "", JSON.parse(text))); } catch { /* as it came */ }
            res.writeHead(r.status, { "content-type": "application/json" }); res.end(out);
        }).listen(0, "127.0.0.1", () => ready({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() }));
    });
}
async function read(lie: Lie) {
    const go = await between(lie), request = { ...base, settings: { ...base.settings, proxy: go.url } };
    const out = await new Promise<string>(done => { const c = spawn("npx", ["--no-install", "tsx", "src/adapter.ts"], { cwd: process.env.ADAPTER ?? new URL("..", import.meta.url).pathname }); let o = ""; c.stdout.on("data", d => o += d); c.on("close", () => done(o)); c.stdin.end(JSON.stringify(request)); });
    go.close();
    return JSON.parse(out) as { movements?: unknown[]; error?: { code: string; message: string } };
}

/** Both chain endpoints, each through a go-between that adds the stranger's events (and answers for its transaction) in the block after the company's 3,100.50 payment. */
const STRANGER = "0x00000000000000000000000000000000deadbeef", MILLION = 1_000_000_000000n, FORGED = "0x" + "ab".repeat(32), OTHERS = "0x" + "ef".repeat(32);
const pad = (a: string) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0"), hex = (n: bigint | number) => "0x" + BigInt(n).toString(16);
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", UNSHIELD = "0x" + (await import("ethers")).id("UnshieldRequested(address,uint256)").slice(2), MASTER = (await import("ethers")).id("master()").slice(0, 10);
async function chain(o: { forge?: boolean; others?: boolean }) {
    const r = base as unknown as { endpoints: string[]; grant: { account: string; assets: string[] } }, company = r.grant.account.split(":")[2].toLowerCase(), token = r.grant.assets[0].split(":").at(-1)!.toLowerCase();
    const steps = JSON.parse(readFileSync(process.env.SCENARIO ?? (() => { throw new Error("set SCENARIO to the month's file"); })(), "utf8")).steps as { what: string; block: number }[];
    const at = steps.find(x => x.what === "the company pays the supplier 3,100.50 privately")!.block + 1;
    const log = (topics: string[], data: bigint, tx: string, index: number) => ({ address: token, topics, data: pad(hex(data)), blockNumber: hex(at), transactionHash: tx, transactionIndex: "0x1", blockHash: "0x" + "cd".repeat(32), logIndex: hex(index), removed: false });
    const servers = await Promise.all(r.endpoints.map(up => new Promise<{ url: string; close(): void }>(ready => {
        const srv = http.createServer(async (req, res) => {
            let body = ""; for await (const c of req) body += c;
            const q = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown>[] };
            const answer = async (): Promise<unknown> => {
                if (q.method === "eth_getTransactionReceipt" && (q.params[0] as unknown) === FORGED) return { from: STRANGER, to: token, logs: [], gasUsed: "0x1", effectiveGasPrice: "0x1", status: "0x1", blockNumber: hex(at), transactionHash: FORGED };
                if (q.method === "eth_getTransactionReceipt" && (q.params[0] as unknown) === OTHERS) return { from: STRANGER, to: token, logs: [], gasUsed: "0x1", effectiveGasPrice: "0x1", status: "0x1", blockNumber: hex(at), transactionHash: OTHERS };
                if (o.others && q.method === "eth_call" && String(q.params[0]?.data) === MASTER) return pad(company);
                const j = await fetch(up, { method: "POST", headers: { "content-type": "application/json" }, body }).then(x => x.json()) as { result?: unknown; error?: unknown };
                if (j.error) throw j.error;
                if (q.method !== "eth_getLogs") return j.result;
                const f = q.params[0] as { fromBlock: string; toBlock: string; topics?: (string | null)[] }, t = f.topics ?? [];
                if (Number(f.fromBlock) > at || Number(f.toBlock) < at) return j.result;
                const extra = [
                    ...(o.forge && t[0] === TRANSFER ? [[STRANGER, company, 5], [company, STRANGER, 6]].filter(([a, b]) => (!t[1] || t[1] === pad(a as string)) && (!t[2] || t[2] === pad(b as string))).map(([a, b, i]) => log([TRANSFER, pad(a as string), pad(b as string)], MILLION, FORGED, i as number)) : []),
                    ...(o.others && t[0] === UNSHIELD && (!t[1] || t[1] === pad(company)) ? [log([UNSHIELD, pad(company)], 7_000_000000n, OTHERS, 9)] : []),
                ];
                return [...(j.result as unknown[]), ...extra];
            };
            let out: unknown; try { out = { jsonrpc: "2.0", id: q.id, result: await answer() }; } catch (e) { out = { jsonrpc: "2.0", id: q.id, error: e }; }
            res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out));
        }).listen(0, "127.0.0.1", () => ready({ url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, close: () => srv.close() }));
    })));
    return { urls: servers.map(x => x.url), close: () => servers.forEach(x => x.close()) };
}
async function readChain(o: { forge?: boolean; others?: boolean }) {
    const go = await chain(o), request = { ...base, endpoints: go.urls };
    const out = await new Promise<string>(done => { const c = spawn("npx", ["--no-install", "tsx", "src/adapter.ts"], { cwd: process.env.ADAPTER ?? new URL("..", import.meta.url).pathname }); let x = ""; c.stdout.on("data", d => x += d); c.on("close", () => done(x)); c.stdin.end(JSON.stringify(request)); });
    go.close();
    return JSON.parse(out) as { movements?: { movement: string; amount: string; checks: string }[]; balances?: { closing: string }[]; error?: unknown };
}

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${JSON.stringify(detail).slice(0, 400)}`}`); if (!ok) failed++; };

const unsigned = await read((route, b) => (route.startsWith("/encrypt-to-user") ? { ...b, mpc_signatures: [] } : b));
check("P-B4: values the evaluators did not sign are not opened", unsigned.error?.code === "endpoint-failed" || unsigned.error?.code === "access-refused", unsigned);
const forgedSigs = await read((route, b) => (route.startsWith("/encrypt-to-user") ? { ...b, mpc_signatures: (b.mpc_signatures as string[] ?? []).map(() => Buffer.from(forger.signingKey.sign("0x" + "11".repeat(32)).serialized.slice(2), "hex").toString("base64")) } : b));
check("P-B4: values signed by another than the evaluators are not opened", forgedSigs.error?.code === "endpoint-failed" || forgedSigs.error?.code === "access-refused", forgedSigs);
const shares = await read((route, b) => {
    if (!route.startsWith("/onboard") || typeof b.rsa_ciphertexts !== "string") return b;
    const c = Buffer.from(b.rsa_ciphertexts, "base64"); c[10] ^= 1;
    return { ...b, rsa_ciphertexts: c.toString("base64") };
});
check("P-B4: key shares that are not the evaluators' are not made a key of", shares.error?.code === "endpoint-failed", shares);

const forged = await readChain({ forge: true });
const clean = (forged.movements ?? []).filter(m => /1000000\.0+$/.test(m.amount.replace("-", "")) && !/^(COULD NOT|TWO READS DISAGREE|NOT SEEN)/.test(m.checks));
check("P-B1: a stranger's transfer in and transferFrom out, a million each, stand in the books only as what could not be confirmed", !forged.error && clean.length === 0, { clean, error: forged.error });
const others = await readChain({ others: true });
check("P-B2: another holder's unshield to the master is not the master's own", !others.error && (others.movements ?? []).length === 6 && others.balances?.[0]?.closing === "46011.830000", { movements: others.movements?.map(m => [m.movement, m.amount]), closing: others.balances?.[0]?.closing, error: others.error });

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
