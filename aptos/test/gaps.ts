/* What the reader does when one endpoint leaves something out, through a go-between in front of Aptos devnet that changes one answer
   (the second review's P-A1 and P-A2, .review/audit/peer-findings-aptos.md). On the month test/scenario.ts made (.keys/month.json):
     - the indexer leaves out the company's first received payment, and the period ends before the next: the read must say so;
     - the fullnode says the company has no confidential balance, the indexer lists its month: the read must fail.
       npx tsx test/gaps.ts          (ADAPTER=<a copy of this folder> to run it on another reader) */
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { account, addressOf, APT, INDEXER, NODE } from "./setup.js";

const m = JSON.parse(readFileSync(".keys/month.json", "utf8")) as { chain: number; steps: { what: string; version: string; timestamp: string }[] };
const step = (what: string) => m.steps.find(s => s.what === what) ?? (() => { throw new Error(`no step "${what}"`); })();
const iso = (what: string, plus = 0) => new Date((Math.floor(Number(step(what).timestamp) / 1e6) + plus) * 1000).toISOString().slice(0, 19) + "Z";
type Lie = (side: "indexer" | "node", question: { url: string; body: string }, answer: unknown) => unknown;

/** The indexer and the fullnode, each answered from devnet, with `lie` changing what it likes on the way. */
function between(lie: Lie): Promise<{ indexer: string; node: string; close(): void }> {
    const one = (side: "indexer" | "node", up: string) => new Promise<http.Server>(ready => {
        const server = http.createServer(async (req, res) => {
            let body = ""; for await (const c of req) body += c;
            const r = await fetch(up + (req.url === "/" ? "" : req.url), { method: req.method, headers: { "content-type": "application/json" }, body: req.method === "POST" ? body : undefined });
            const text = await r.text();
            let out: unknown = text; try { out = lie(side, { url: req.url ?? "", body }, JSON.parse(text)); } catch { /* not JSON: as it came */ }
            res.writeHead(r.status, { "content-type": "application/json" }); res.end(typeof out === "string" ? out : JSON.stringify(out));
        }).listen(0, "127.0.0.1", () => ready(server));
    });
    return Promise.all([one("indexer", INDEXER), one("node", NODE)]).then(([i, n]) => ({
        indexer: `http://127.0.0.1:${(i.address() as { port: number }).port}`, node: `http://127.0.0.1:${(n.address() as { port: number }).port}`, close: () => { i.close(); n.close(); } }));
}

/** The company's books for a period, read through `lie`. */
async function read(lie: Lie, until: string) {
    const ends = await between(lie), dir = mkdtempSync(join(tmpdir(), "aptos-gaps-")), material = join(dir, "dk");
    writeFileSync(material, account("company").dkHex, { mode: 0o600 });
    const id = `aptos:${m.chain}:${addressOf("company")}`;
    const request = { version: "read-request/0", action: "read", material, period: { from: iso("the company deposits 2", -1), until }, endpoints: [ends.indexer, ends.node], settings: {},
        grant: { version: "read-grant/0", id: "urn:uuid:aptos-gaps", family: "decrypt", method: "aptos-confidential-decryption-key", account: id, assets: [`aptos:${m.chain}/fungible:${APT}`],
            material: { kind: "dk", fingerprint: "sha256:0", held_by: "the test" }, from: "2026-12-01T00:00:00Z", revocable: "forward", issued_by: id, issued_at: iso("the company deposits 2") } };
    const r = await new Promise<string>(done => {
        const c = spawn("npx", ["--no-install", "tsx", "src/adapter.ts"], { cwd: process.env.ADAPTER ?? new URL("..", import.meta.url).pathname });
        let out = ""; c.stdout.on("data", (d: Buffer) => out += d); c.on("close", () => done(out)); c.stdin.end(JSON.stringify(request));
    });
    ends.close();
    return JSON.parse(r) as { movements?: { movement: string; amount: string }[]; balances?: { closing: string }[]; problems?: string[]; error?: { code: string } };
}

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${JSON.stringify(detail).slice(0, 600)}`}`); if (!ok) failed++; };

const omitted = Number(step("the customer pays the company 0.12345678").version);
const a = await read((side, q, ans) => {
    const x = ans as { data?: { confidential_asset_activities?: { transaction_version: number }[] } };
    if (side === "indexer" && x.data?.confidential_asset_activities) x.data.confidential_asset_activities = x.data.confidential_asset_activities.filter(v => v.transaction_version !== omitted);
    return ans;
}, iso("the customer pays the company 0.0777"));
check("P-A1: a payment the indexer leaves out, with the next one after the period: the read says a movement is missing", (a.problems ?? []).some(p => /missing from/.test(p)), a);

const b = await read((side, q, ans) => (side === "node" && q.body.includes("has_confidential_store") ? [false] : ans), iso("the company withdraws 0.0099 to the supplier", 1));
check("P-A2: a fullnode that says there is no confidential balance, while the indexer lists the month: the read fails", b.error?.code === "endpoint-failed", b);

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
