/* An endpoint that lies once. A reader is run again and again through a go-between that passes everything on as it is but for one answer:
   an event left out, an amount changed, an older block's state, nothing at all, an error. Each time the books must be the same, or say that
   something is wrong, or not be made. What comes out otherwise, without a word, is listed.
       npx tsx test/lies.ts <conformance-case.json> [--case <words of its name>] [--most 400] [--seed 1] [--alone] [--keep] [--adapters <folder>]
   --keep: each begins with the history the case's state folder has (a pool that takes a quarter of an hour to read from its beginning).
   The reader is given two endpoints, of which one lies; with --alone there is only the one, which can tell the same lie twice: what is
   listed then is what a single endpoint has to be trusted for. */
import { createServer, type Server } from "node:http";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { LIBRARY, DoorError, endpointsNow, findAdapters, review, run, type Review } from "../door.js";
import type { ReadRequest } from "../adapter.js";
import { rawUnits } from "../spec.js";
import { random } from "./made-up.js";

const args = process.argv.slice(2), flag = (n: string) => { const i = args.indexOf(n); return i < 0 ? undefined : args[i + 1]; };
const file = JSON.parse(readFileSync(args[0], "utf8")) as { adapter: string; cases: { name: string; request: ReadRequest & { state?: string }; expect: { movements?: unknown; error?: string } }[] };
const adapters = findAdapters([LIBRARY, ...(flag("--adapters") ? [flag("--adapters")!] : [])]), adapter = adapters.find(a => a.manifest.name === file.adapter) ?? (() => { throw new Error(`no adapter ${file.adapter}`); })();
const { int, pick } = random(Number(flag("--seed") ?? 1)), MOST = Number(flag("--most") ?? 400), alone = args.includes("--alone") || adapter.manifest.endpoints === 1, AT_ONCE = Number(process.env.AT_ONCE) || Math.max(2, availableParallelism() >> 1);

// ---- the lies --------------------------------------------------------------------------------------------------------------------
type Json = any;
interface Lie { name: string; tell(answer: Json, ask: Json, upstream: (ask: Json) => Promise<Json>): Json | Promise<Json> }
const LOST = Symbol("the connection is lost"), result = (a: Json, r: Json) => ({ ...a, result: r }), isRpc = (a: Json) => a && typeof a === "object" && !Array.isArray(a) && "result" in a;
const inside = (hex: string) => { const i = 2 + int(0, hex.length - 3), c = hex[i]; return hex.slice(0, i) + ((parseInt(c, 16) + int(1, 15)) % 16).toString(16) + hex.slice(i + 1); };
/** Every value in an answer that a lie can be told about, with the place it is in. */
const places = (x: Json, at: Json = null, key: string | number = ""): { at: Json; key: string | number; now: Json }[] => x && typeof x === "object" ? Object.keys(x).flatMap(k => places(x[k], x, k)) : at ? [{ at, key, now: x }] : [];
const GENERAL: Lie[] = [
    { name: "one value in it is another", tell: a => { const c = { all: structuredClone(a) }, rpc = isRpc(a), all = places(rpc ? c.all.result : c.all, rpc ? c.all : c, rpc ? "result" : "all").filter(p => p.key !== "jsonrpc" && p.key !== "id"); if (!all.length) return a; const p = pick(all);
        const v = p.now, to = typeof v === "string" ? (/^0x[0-9a-f]+$/i.test(v) ? inside(v) : /\d/.test(v) ? v.replace(/\d(?=\D*$)/, d => String((Number(d) + int(1, 9)) % 10)) : v.slice(1)) : typeof v === "number" ? v + pick([1, -1]) : typeof v === "boolean" ? !v : 0;
        p.at[p.key] = to; return c.all; } },
    { name: "nothing where there is something", tell: a => isRpc(a) ? result(a, null) : null },
    { name: "an error", tell: (_, ask) => ask?.jsonrpc ? { jsonrpc: "2.0", id: ask.id, error: { code: -32000, message: "header not found" } } : { __status: 500, body: { error: "internal" } } },
    { name: "a page that is no answer", tell: () => ({ __status: 502, body: "<html>Bad Gateway</html>" }) },
    { name: "a lost connection", tell: () => LOST as never },
];
const LISTS: Lie[] = [
    { name: "one of a list left out", tell: a => cutList(a, l => { l.splice(int(0, l.length - 1), 1); }) },
    { name: "the end of a list left out", tell: a => cutList(a, l => { l.splice(Math.floor(l.length / 2)); }) },
    { name: "an empty list", tell: a => cutList(a, l => { l.length = 0; }) },
    { name: "one of a list there twice", tell: a => cutList(a, l => { const i = int(0, l.length - 1); l.splice(i, 0, structuredClone(l[i])); }) },
];
/** The longest list in an answer, changed. */
function cutList(a: Json, change: (l: Json[]) => void): Json {
    const c = structuredClone(a), lists: Json[][] = [], walk = (x: Json) => { if (x && typeof x === "object") { if (Array.isArray(x) && x.length) lists.push(x); Object.values(x).forEach(walk); } };
    walk(isRpc(c) ? c.result : c); if (!lists.length) return a;
    change(lists.sort((x, y) => y.length - x.length)[0]); return c;
}
const BLOCKS: Lie[] = [
    { name: "the state of the block before", tell: async (a, ask, up) => { const i = ask.params?.findIndex((p: Json) => typeof p === "string" && /^0x[0-9a-f]{1,10}$/.test(p) && p !== ask.params[0]) ?? -1; if (i < 0) return a; const params = [...ask.params]; params[i] = `0x${Math.max(0, parseInt(params[i], 16) - 1).toString(16)}`; return { ...await up({ ...ask, params }), id: ask.id }; } },
    { name: "a block number some way behind", tell: a => typeof a.result === "string" ? result(a, `0x${Math.max(1, parseInt(a.result, 16) - int(1, 6)).toString(16)}`) : a },
];
const liesFor = (ask: Json): Lie[] => [...GENERAL, ...(/getLogs|Receipt|Signatures|Logs|Events|updates|Transfers|Notes|getTransaction|getBlock/i.test(ask?.method ?? ask?.path ?? "") ? LISTS : []), ...(/^eth_(call|getBalance|getCode|getStorageAt)$/.test(ask?.method ?? "") ? [BLOCKS[0]] : []), ...(ask?.method === "eth_blockNumber" ? [BLOCKS[1]] : [])];

// ---- the go-between ----------------------------------------------------------------------------------------------------------------
interface Between { url: string; server: Server; asked: string[]; /** tell `lie` in answer to the n-th question, and to the same question wherever it is asked again */ plan?: { n: number; lie: number; always: boolean }; told?: string; same?: string }
async function between(to: string): Promise<Between> {
    const self: Between = { url: "", server: null as never, asked: [] };
    const upstream = async (path: string, method: string, headers: Record<string, string>, body?: string) => { const r = await fetch(path ? new URL(path, to.replace(/\/?$/, "/")) : to, { method, headers, ...(body ? { body } : {}) }); return { status: r.status, text: await r.text(), type: r.headers.get("content-type") ?? "application/json" }; };
    self.server = createServer(async (req, res) => {
        const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
        const body = Buffer.concat(chunks).toString("utf8"), path = (req.url ?? "/").replace(/^\//, ""), headers = Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => typeof v === "string" && !["host", "connection", "content-length", "accept-encoding", "transfer-encoding"].includes(k))) as Record<string, string>;
        try {
            const r = await upstream(path, req.method ?? "POST", headers, body || undefined);
            let parsed: Json, asks: Json; try { parsed = JSON.parse(r.text); asks = body ? JSON.parse(body) : undefined; } catch { res.writeHead(r.status, { "content-type": r.type }).end(r.text); return; }
            const list = Array.isArray(asks) ? asks : [asks?.jsonrpc ? asks : { path: `${req.method} ${path}`, body: asks }], answers = Array.isArray(asks) && Array.isArray(parsed) ? parsed : [parsed];
            for (const [i, ask] of list.entries()) {
                const what = ask.method ? `${ask.method} ${JSON.stringify(ask.params)}` : `${ask.path} ${JSON.stringify(ask.body ?? "")}`, n = self.asked.push(what) - 1, plan = self.plan;
                if (!plan || !(n === plan.n || (plan.always && self.same === what))) continue;
                const lies = liesFor(ask), lie = lies[plan.lie % lies.length], j = Array.isArray(asks) ? answers.findIndex((a: Json) => a?.id === ask.id) : i; self.same = what;
                const to = await lie.tell(answers[j] ?? {}, ask, async other => JSON.parse((await upstream(path, "POST", headers, JSON.stringify(other))).text));
                if (JSON.stringify(to) === JSON.stringify(answers[j])) { self.told ??= ""; continue; }
                self.told = `${lie.name}, to ${what.slice(0, 150)}`; answers[j] = to;
            }
            const out = Array.isArray(asks) && Array.isArray(parsed) ? answers : answers[0];
            if (answers.some(a => (a as unknown) === LOST)) { req.socket.destroy(); return; }
            if (out?.__status) { const page = typeof out.body === "string"; res.writeHead(out.__status, { "content-type": page ? "text/html" : "application/json" }).end(page ? out.body : JSON.stringify(out.body)); return; }
            res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(out));
        } catch (e) { res.writeHead(502).end(String(e)); }
    });
    await new Promise<void>(done => self.server.listen(0, "127.0.0.1", done));
    self.url = `http://127.0.0.1:${(self.server.address() as AddressInfo).port}`;
    return self;
}

// ---- each read, with each lie --------------------------------------------------------------------------------------------------------
const key = (r: Review) => JSON.stringify([r.movements.map(m => [m.account.toLowerCase(), m.asset.toLowerCase(), m.movement, rawUnits(m.amount, 38).toString()]).sort(), r.balances.map(b => [b.account.toLowerCase(), b.asset.toLowerCase(), rawUnits(b.opening, 38).toString(), rawUnits(b.closing, 38).toString()]).sort()]);
/** The first thing that is another, for whoever looks into it. */
const differs = (a: Review, b: Review) => { const say = (r: Review) => [...r.balances.map(x => `${x.account} from ${x.opening} to ${x.closing}`), ...r.movements.map(m => `${m.movement} ${m.amount} at block ${m.block} (${m.checks})`)], [x, y] = [say(a), say(b)], i = Math.max(0, x.findIndex((l, k) => l !== y[k])); return `${x[i] ?? "nothing"}  became  ${y[i] ?? "nothing"}; ${a.movements.length} movements, ${b.movements.length}`; };
const facts = (r: Review) => JSON.stringify(r.movements.map(m => [m.time_utc, m.block, m.transaction, m.party, m.reference]));
// on a chain of this computer's own there is no one to be polite to
const HERE = file.cases.every(c => c.request.endpoints.every(u => /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(`${u}/`)));
if (HERE) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --require ${join(LIBRARY, "test/soon.cjs")}`.trim();
let bad = 0, odd = 0; const tmp = mkdtempSync(join(tmpdir(), "cbooks-lies-"));
for (const c of file.cases.filter(c => c.expect.movements && (!flag("--case") || c.name.includes(flag("--case")!)))) {
    const to = endpointsNow(c.request.endpoints, c.name)!, pairOf = async () => [await between(to[0]), ...(alone ? [] : [await between(to[1] ?? to[0])])];
    let runs = 0;
    const once = async (pair: Between[]): Promise<Review | string> => {
        const state = join(tmp, `state-${runs++}`), endpoints = pair.map(p => p.url), request = { ...c.request, endpoints, ...(c.request.state ? { state } : {}) };
        // what it watched, or (--keep) the public history it kept, it begins with; another reader begins with nothing
        if (c.request.state && existsSync(c.request.state) && (adapter.manifest.history === "watch" || args.includes("--keep"))) cpSync(c.request.state, state, { recursive: true });
        try { return review(await run(adapter, request, { timeoutMs: HERE ? 120_000 : 900_000 }), request, adapter); } catch (e) { if (e instanceof DoorError) return `${e.code}: ${e.message}`; throw e; } finally { rmSync(state, { recursive: true, force: true }); }
    };
    const first = await pairOf(), truth = await once(first); first.forEach(p => p.server.close()); if (typeof truth === "string") { console.log(`FAIL  ${c.name}: without a lie it is not read: ${truth}`); bad++; continue; }
    // the same questions in the same order each time is not a given: a lie is told to the n-th, whatever it then is
    const plans = first.flatMap((p, who) => p.asked.flatMap((_, n) => Array.from({ length: GENERAL.length + LISTS.length }, (_, lie) => ({ who, n, lie }))));
    for (let i = plans.length - 1; i > 0; i--) { const j = int(0, i); [plans[i], plans[j]] = [plans[j], plans[i]]; }
    const came = { same: 0, said: 0, refused: 0, untold: 0 }, wrong: string[] = [], other: string[] = [];
    // most failures pass, and a reader asks again
    const waiting = plans.slice(0, MOST);
    await Promise.all(Array.from({ length: AT_ONCE }, async () => { const pair = await pairOf(); for (let plan; (plan = waiting.shift()); ) {
        for (const p of pair) Object.assign(p, { asked: [], plan: undefined, told: undefined, same: undefined });
        const liar = pair[plan.who]; liar.plan = { ...plan, always: plan.lie < 2 || plan.lie >= GENERAL.length || int(0, 9) === 0 };
        const r = await once(pair), told = liar.told;
        if (!told) { came.untold++; continue; }
        if (typeof r === "string") { came.refused++; if (/^(internal|contract-broken): /.test(r)) other.push(`${r.slice(0, 160)}  <-  ${told}`); }
        else if (r.problems.length > truth.problems.length || r.problems.some(p => !truth.problems.includes(p)) || r.notes.some(n => !truth.notes.includes(n)) || Date.parse(r.covered.until) < Date.parse(truth.covered.until) - 1000 || Date.parse(r.covered.from) > Date.parse(truth.covered.from)) came.said++;       // a read that covers less says so
        else if (key(r) !== key(truth)) wrong.push(`OTHER MONEY  <-  ${told}\n          ${differs(truth, r)}`);
        else if (facts(r) !== facts(truth)) wrong.push(`the same money, other facts  <-  ${told}`);
        else came.same++;
    } pair.forEach(p => p.server.close()); }));
    const money = wrong.filter(w => w.startsWith("OTHER"));
    console.log(`${money.length ? "FAIL" : "PASS"}  ${c.name}: ${Math.min(MOST, plans.length)} of ${plans.length} lies: ${came.same} made no difference, ${came.said} said, ${came.refused} refused, ${came.untold} never told; OTHER MONEY without a word ${money.length}, other facts ${wrong.length - money.length}`);
    for (const w of [...new Set(wrong)].slice(0, 12)) console.log(`      ${w}`);
    if (other.length) { odd += other.length; console.log(`      refused, but not in a reader's own words: ${other.length}`); for (const o of [...new Set(other.map(x => x.split("  <-  ")[0]))].slice(0, 6)) console.log(`        ${o}`); }
    bad += money.length ? 1 : 0;
}
rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `${bad} failed` : `no lie changed the money without a word${odd ? `; ${odd} refusals to word better` : ""}`);
process.exit(bad ? 1 : 0);
