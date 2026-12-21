/* A payment to several (the second review's P-L2, .review/audit/peer-findings-liquid.md): the month's own L-BTC transaction to the
   customer and the supplier, read in the company's L-BTC books. It must name both payees and say that the amount is their sum.
   On the month test/scenario.ts made (.keys/month.json). npx tsx test/several.ts   (ADAPTER=<a copy of this folder> to run another) */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { network, wallet } from "./setup.js";

const m = JSON.parse(readFileSync(".keys/month.json", "utf8")) as { steps: { what: string; txid: string }[] };
const txid = m.steps.find(x => x.what === "the company sends the customer and the supplier L-BTC for fees")!.txid;
const NET = "bip122:a771da8e52ee6ad581ed1e9a99825e5b", w = wallet("company"), dir = mkdtempSync(join(tmpdir(), "liquid-several-")), material = join(dir, "d");
writeFileSync(material, w.descriptor.toString(), { mode: 0o600 });
const id = `${NET}:${w.wollet.dwid()}`;
const request = { version: "read-request/0", action: "read", material, period: { from: "2026-12-01T00:00:00Z", until: "2026-12-22T00:00:00Z" },
    endpoints: ["https://blockstream.info/liquidtestnet/api", "https://liquid.network/liquidtestnet/api"], settings: {},
    grant: { version: "read-grant/0", id: "urn:uuid:liquid-several", family: "view", method: "liquid-ct-descriptor", account: id, assets: [`${NET}/elip144:${network.policyAsset().toString()}`],
        material: { kind: "d", fingerprint: "sha256:0", held_by: "the test" }, from: "2026-12-01T00:00:00Z", revocable: "none", issued_by: id, issued_at: "2026-12-21T00:00:00Z" } };
const out = await new Promise<string>(done => { const c = spawn("npx", ["--no-install", "tsx", "src/adapter.ts"], { cwd: process.env.ADAPTER ?? new URL("..", import.meta.url).pathname }); let o = ""; c.stdout.on("data", d => o += d); c.on("close", () => done(o)); c.stdin.end(JSON.stringify(request)); });
const a = JSON.parse(out) as { movements?: { transaction: string; party: string; amount: string }[]; notes?: string[]; error?: unknown };
const row = a.movements?.find(x => x.transaction === txid);
const ok = !!row && row.party.split(" + ").length === 2 && row.amount === "-0.00060000" && (a.notes ?? []).some(n => n.startsWith(txid) && /their sum/.test(n));
console.log(`${ok ? "PASS" : "FAIL"}  P-L2: a payment to two names both, and says the amount is their sum${ok ? "" : `\n      ${JSON.stringify(row ?? a.error)}`}`);
process.exit(ok ? 0 : 1);
