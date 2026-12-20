/* How long, and how much memory, for how many: the shared code on months of ten thousand, a hundred thousand and a million movements, each
   measured in a process of its own, with nothing else running where the numbers are to mean anything. A step that fails, or that is not done in
   time, fails it; one that says it was asked for more than fits in one piece does not.
       npx tsx test/size.ts [10000,100000,1000000] [the seconds each has: 900]
       npx tsx test/size.ts --long [3000]       the same small month again and again, and a follower that goes round: what is left behind each time */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { outgrew, type ReadRequest } from "../adapter.js";
import { camt053, journalCsv, matchPlan, ofx, statements, type PlanLine } from "../books.js";
import { LIBRARY, findAdapters, readBack, review, writeRead, type Review } from "../door.js";
import { follow } from "../follow.js";
import { contractLogs, type LogSource } from "../history.js";
import { bookMoves, cut, type Move } from "../ledger.js";
import { matchRequests, type PaymentRequest } from "../requests.js";
import { ledgerCsv, rawUnits, units } from "../spec.js";
import { lowest, summaryOf } from "../summary.js";
import { END, START, iso } from "./made-up.js";

const A = "eip155:1:0x00000000000000000000000000000000000000a1", C = "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", covered = { from: iso(START), until: iso(END) };
/** N payments, in and out, two of every ten in one block with another. */
function moves(n: number): Move[] { return Array.from({ length: n }, (_, i): Move => ({ block: 1000 + i - (i % 10 === 9 ? 1 : 0), tx: `0x${i.toString(16).padStart(64, "0")}`, movement: i % 3 ? "received" : "paid", party: `0x${(i % 5000).toString(16).padStart(40, "0")}`, amount: i % 3 ? 5_000_001n : -2_000_000n, reference: `INV-${i}`, read: { what: "transfer", how: "decrypted", source: "one.example" } })); }
async function made(n: number) {
    const all = moves(n), after = new Map<number, bigint>(); let held = 10_000_000n; for (const m of all) after.set(m.block, held += m.amount!);
    const at = (b: number) => { for (; b >= 1000; b--) if (after.has(b)) return after.get(b)!; return 10_000_000n; };
    return bookMoves(all, { record: { network: "eip155:1", rail: "made-up", family: "decrypt", account: A, asset: C, grant: "g" }, decimals: 6, first: 1000, last: 1000 + n, balanceAt: async b => at(b), timeOf: async b => iso(START + Math.floor((b - 1000) * 2_600_000 / n)), balance: { how: "balance", source: "two.example" } });
}
const STEPS: Record<string, (n: number) => Promise<() => unknown>> = {
    "moves into movements (bookMoves)": async n => () => made(n),
    "an answer checked (review)": async n => { const { answer, request, adapter } = await answered(n); return () => review({ result: answer, exit: 0, log: "", began: Date.now() }, request, adapter); },
    "a period cut from a history (cut)": async n => { const r = await made(n), req = { period: { from: "2026-12-10T00:00:00Z", until: "2026-12-20T00:00:00Z" }, grant: { account: A } } as unknown as ReadRequest; return () => cut(r.movements, req, { asset: C, start: units(r.opening!, 6), tip: iso(END) }); },
    "written to a folder, and read back": async n => { const { answer, request, adapter } = await answered(n), r = review({ result: answer, exit: 0, log: "", began: Date.now() }, request, adapter), dir = join(tmp, "read"); return () => { writeRead(dir, request, adapter, r); readBack(dir); }; },
    "the ledger and the journal": async n => { const r = await made(n); return () => [ledgerCsv(r.movements).length, journalCsv(r.movements).length]; },
    "both bank statements": async n => { const r = await made(n), b = balances(r); return () => { const s = statements(r.movements, b, covered, { currency: "USD", round: 2 }); return [camt053(s, { covered, madeAt: covered.until }).length, ofx(s, { covered, madeAt: covered.until }).length]; }; },
    "set beside a plan of as many lines": async n => { const r = await made(n), plan = r.movements.map((m): PlanLine => ({ verb: m.movement === "paid" ? "pay" : "receive", who: m.party, amount: m.amount.replace("-", ""), done: false })).reverse(); return () => { const x = matchPlan(r.movements, new Map(), plan); if (x.problems.length) throw new Error(x.problems[0]); }; },
    "the same of a thousand accounts": async n => { const r = await many(n), { answer, request, adapter } = await answered(n, r); return () => { const x = review({ result: answer, exit: 0, log: "", began: Date.now() }, request, adapter); return [summaryOf(x, "totals").length, statements(x.movements, x.balances, covered, { currency: "USD", round: 2 }).length]; }; },
    "as many payments of one amount": async n => { const r = await made(n), paid = r.movements.filter(m => m.movement === "received").map(m => ({ ...m, reference: undefined })), asks = paid.slice(0, 2000).map((m, i): PaymentRequest => ({ version: "payment-request/0", id: `INV-${i}`, account: A, asset: C, amount: m.amount, issued_at: covered.from, to: A, carry: { in: "nothing" } })); return () => matchRequests(paid, asks, covered.until).problems.length; },
    "a summary, and the least ever held": async n => { const r = await made(n), x = { movements: r.movements, balances: balances(r), problems: [] }; return () => [summaryOf(x, "totals"), lowest(x)]; },
    "as many invoices matched": async n => { const r = await made(n), asks = r.movements.filter(m => m.movement === "received").map((m): PaymentRequest => ({ version: "payment-request/0", id: m.reference!, account: A, asset: C, amount: m.amount, issued_at: covered.from, to: A, carry: { in: "note", value: m.reference! } })); return () => matchRequests(r.movements, asks, covered.until); },
    "public events kept, and read again": async n => { const chain = source(n), read = () => contractLogs(chain, { network: "eip155:1", contract: "0xc1", begins: async () => ({ block: 0, whole: true }), span: 10_000, last: n + 1000, state: join(tmp, "state") }); process.stderr.write = (() => true) as typeof process.stderr.write; return async () => { for (const time of ["fetched", "kept"]) { const got = (await read()).length; if (got !== n + 1) throw new Error(`${got} of ${n + 1} events ${time}`); } }; },
};
/** The same payments, shared out among a thousand accounts, as an auditor reads them who reads everyone's. */
async function many(n: number) {
    const r = await made(n), held = new Map<string, bigint>();
    for (const [i, m] of r.movements.entries()) { const a = `eip155:1:0x${(i % 1000 + 1).toString(16).padStart(40, "0")}`, after = (held.get(a) ?? 10_000_000_000_000n) + rawUnits(m.amount, 6); held.set(a, after); Object.assign(m, { account: a, balance_after: units(after, 6) }); }
    return { movements: r.movements, balances: [...held].map(([account, closing]) => ({ account, asset: C, opening: units(10_000_000_000_000n, 6), closing: units(closing, 6) })) };
}
const balances = (r: { opening: bigint | null; closing: bigint | null }): Review["balances"] => [{ account: A, asset: C, opening: units(r.opening!, 6), closing: units(r.closing!, 6) }];
async function answered(n: number, given?: Pick<Review, "movements" | "balances">) {
    // whoever reads many accounts has a method that reads an asset, whoever holds it
    const scope = given ? "asset" : "account", [adapter, method] = findAdapters([LIBRARY]).flatMap(a => Object.entries(a.manifest.methods).map(([name, m]) => [a, name, m.scope] as const)).find(x => x[2] === scope && x[0].manifest.family === "decrypt")!, month = given ? null : await made(n), r = given ?? { movements: month!.movements, balances: balances(month!) };
    return { adapter, request: { version: "read-request/0", action: "read", material: null, grant: { id: "g", method, ...(given ? {} : { account: A }), assets: [C] }, period: covered, endpoints: [], settings: {} } as unknown as ReadRequest,
        answer: { version: "read-result/0", adapter: { name: adapter.manifest.name, release: adapter.manifest.release }, movements: r.movements, balances: r.balances, covered } as Record<string, unknown> };
}
/** A chain with one event a block. */
const source = (n: number): LogSource => ({ getBlockNumber: async () => n + 1000, getBlock: async (b: number | "finalized") => ({ number: b === "finalized" ? n + 900 : b, hash: `0x${b}`, timestamp: BigInt(START + Number(b === "finalized" ? n + 900 : b) * 12) }),
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => Array.from({ length: Math.max(0, Math.min(toBlock, n) - fromBlock + 1) }, (_, i) => ({ blockNumber: fromBlock + i, index: 0, transactionHash: `0x${(fromBlock + i).toString(16).padStart(64, "0")}`, topics: [`0x${"ab".repeat(32)}`, `0x${"cd".repeat(32)}`], data: `0x${"ef".repeat(64)}` })) }) as unknown as LogSource;

const tmp = mkdtempSync(join(tmpdir(), "cbooks-size-"));
if (process.argv[2] === "--one") {
    const [, , , step, n] = process.argv, run = await STEPS[step](Number(n)); (globalThis as { gc?: () => void }).gc?.();
    const before = process.memoryUsage().rss, t = performance.now();
    try { await run(); } catch (e) { if (!outgrew(e)) throw e; console.log(JSON.stringify({ outgrew: true })); process.exit(0); }
    const ms = performance.now() - t;
    console.log(JSON.stringify({ ms: Math.round(ms), mb: Math.round((process.resourceUsage().maxRSS / 1024 - before / 1048576)), peak: Math.round(process.resourceUsage().maxRSS / 1024) }));
    rmSync(tmp, { recursive: true, force: true }); process.exit(0);
}
if (process.argv[2] === "--long") {
    if (!(globalThis as { gc?: unknown }).gc) process.exit(spawnSync(process.execPath, ["--expose-gc", "--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);
    const rounds = Number(process.argv[3] ?? 3000), held = () => { (globalThis as unknown as { gc(): void }).gc(); return process.memoryUsage().heapUsed / 1048576; }, open = () => readdirSync("/dev/fd").length, quiet = process.stderr.write;
    const { answer, request, adapter } = await answered(1000), dir = join(tmp, "read"), state = join(tmp, "long"), b = answer.balances as Review["balances"], seen: string[] = [];
    const round = async (i: number) => { const r = review({ result: structuredClone(answer), exit: 0, log: "", began: Date.now() }, request, adapter); writeRead(dir, request, adapter, r); const s = statements(readBack(dir).movements, b, covered, { currency: "USD", round: 2 }); camt053(s, { covered, madeAt: covered.until }); ofx(s, { covered, madeAt: covered.until }); journalCsv(r.movements); summaryOf(r, "totals");
        process.stderr.write = (() => true) as typeof quiet; await contractLogs(source(i + 300), { network: "eip155:1", contract: "0xc1", begins: async () => ({ block: 0, whole: true }), last: i + 200, state }); process.stderr.write = quiet; };
    for (let i = 0; i < 300; i++) await round(i);                             // what is made once and kept is made by now
    const [heap, files] = [held(), open()]; let t = performance.now();
    for (let i = 300; i < 300 + rounds; i++) { await round(i); if ((i - 299) % (rounds / 3) === 0) { seen.push(`${(held() - heap).toFixed(1)} MB and ${open() - files} files more after ${i - 299}, ${((performance.now() - t) / (rounds / 3)).toFixed(0)} ms each`); t = performance.now(); } }
    console.log(`${rounds} months of a thousand movements, read, checked, written, read back and made into every file:\n  ${seen.join("\n  ")}`);
    const stop = new AbortController(), here = fileURLToPath(new URL(".", import.meta.url)), went: number[] = []; let times = 0;
    await follow([{ method: "fake-auditor", network: "eip155:31337", endpoints: ["http://127.0.0.1:1"], settings: { mode: "good" } }], findAdapters([here]), { state: join(tmp, "followed"), everyMs: 1, signal: stop.signal, say: () => { if (++times % 100 === 0) went.push(held()); if (times === 300) stop.abort(); } });
    console.log(`a follower gone round ${times} times: ${went.map(x => `${x.toFixed(1)} MB`).join(", ")} held after each hundred, ${open() - files} files more than before`);
    rmSync(tmp, { recursive: true, force: true }); process.exit(0);
}
const sizes = (process.argv[2] ?? "10000,100000,1000000").split(",").map(Number), seconds = Number(process.argv[3] ?? 900); mkdirSync(tmp, { recursive: true });
console.log(`${"".padEnd(40)}${sizes.map(n => `${n.toLocaleString("en")} movements`.padStart(30)).join("")}`);
for (const step of Object.keys(STEPS)) {
    const row = sizes.map(n => { const r = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=12000", "--import", "tsx", fileURLToPath(import.meta.url), "--one", step, String(n)], { encoding: "utf8", maxBuffer: 1 << 26, timeout: seconds * 1000 }); try { const x = JSON.parse(r.stdout.trim().split("\n").at(-1)!); return x.outgrew ? "too much for one piece" : `${(x.ms / 1000).toFixed(2)} s, ${x.peak} MB at most`; } catch { process.exitCode = 1; return `FAILED: ${(/^.*rror.*$/m.exec(r.stderr)?.[0] ?? String(r.signal ?? r.status)).slice(0, 60)}`; } });
    console.log(`${step.padEnd(40)}${row.map(x => x.padStart(30)).join("")}`);
}
rmSync(tmp, { recursive: true, force: true })
