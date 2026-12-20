/* What every reader in TypeScript speaks through (core/adapter.ts): one request in, one result out, whatever is asked and whatever goes
   wrong; how long a busy endpoint is waited for; settings, material and times. Many of these lines hold a rule that no other
   test does (test/mutate.ts).   npx tsx test/adapter.test.ts */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterError, agreed, called, floorOf, isRateLimit, isoSecond, kindOf, materialText, patiently, positionsFor, reason, setting, withoutPaths } from "../adapter.js";

let pass = 0, fail = 0;
const is = (what: string, got: unknown, want: unknown) => { const ok = JSON.stringify(got) === JSON.stringify(want); console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(got)}, where ${JSON.stringify(want)} was due`}`); ok ? pass++ : fail++; };
const thrown = async (run: () => unknown): Promise<string> => { try { await run(); return "nothing"; } catch (e) { return `${(e as { code?: string }).code}: ${(e as Error).message}`; } };
const tmp = mkdtempSync(join(tmpdir(), "cbooks-adapter-")), ADAPTER = new URL("../adapter.ts", import.meta.url).href;

// ---- one request in, one result out ----------------------------------------------------------------------------------------------------------
writeFileSync(join(tmp, "adapter.json"), JSON.stringify({ name: "tiny", release: "1.2.3" }));
const made = (name: string, handlers: string) => { const f = join(tmp, `${name}.mts`); writeFileSync(f, `import { AdapterError, serve } from ${JSON.stringify(ADAPTER)};\nawait serve(new URL("./adapter.json", import.meta.url), { ${handlers} });\n`); return f; };
const ask = (file: string, stdin: string | Buffer[]) => new Promise<{ code: number | null; result: any; lines: number; log: string }>(done => {
    const c = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), file]); let out = "", log = "";
    c.stdout.setEncoding("utf8").on("data", d => { out += d; }); c.stderr.setEncoding("utf8").on("data", d => { log += d; });
    c.on("close", code => { const lines = out.trim().split("\n"); let result: unknown = lines.at(-1); try { result = JSON.parse(lines.at(-1)!); } catch { /* shown as it is */ } done({ code, result, lines: lines.length, log: log.trim() }); });
    void (async () => { for (const part of Array.isArray(stdin) ? stdin : [Buffer.from(stdin)]) { c.stdin.write(part); await new Promise(r => setTimeout(r, 60)); } c.stdin.end(); })();
});
const read = { version: "read-request/0", action: "read", period: { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" }, grant: { id: "Zoë" } }, all = made("all", `
    async read(req) { console.log("a library", "talks"); console.info("more"); console.debug("and more"); return { movements: [], covered: req.period, notes: [req.grant.id] }; },
    async check() { return { live: true, until: null, how: "so" }; }, async sync(req) { return { source: req.method }; }, async receive() { return { to: "here" }; }, async confirm() { return { movements: [], covered: { from: "a", until: "b" } }; }, async watch(req) { console.error("watched " + req.grant.id); }`), none = made("none", "async read() { return { movements: [] }; }");
const says = async (file: string, request: object | string) => { const r = await ask(file, typeof request === "string" ? request : JSON.stringify(request)); return [r.code, r.lines, r.result.error ?? Object.keys(r.result).sort().join(), r.log]; };
const [whole, ...rest] = await Promise.all([
    (() => { const b = Buffer.from(JSON.stringify(read)), at = b.indexOf("ë") + 1; return ask(all, [b.subarray(0, at), b.subarray(at)]); })(),
    ...[{ version: "sync-request/0", method: "m" }, { version: "receive-request/0" }, { version: "confirm-request/0" }, { ...read, action: "check" }, { ...read, action: "watch" }, { version: "read-request/9" }, "not json", "null"].flatMap(r => [says(all, r), says(none, r)]),
    ...[`throw new AdapterError("access-refused", "no access at https://node.example/KEY")`, `throw new Error("cannot reach https://user:pass@node.example/v2/KEY?k=KEY")`, `throw new AdapterError("internal", "x".repeat(5000))`, `throw Object.assign(new Error("fetch\\n failed"), { cause: { code: "ECONNREFUSED" } })`].map(t => says(made(`t${t.length}`, `async read() { ${t}; }`), read)),
] as Promise<any>[]);
is("a read is answered in one line, and what libraries print goes to the log", [whole.code, whole.lines, whole.result.version, whole.result.adapter, whole.log], [0, 1, "read-result/0", { name: "tiny", release: "1.2.3" }, "a library talks\nmore\nand more"]);
is("   a letter cut in two on its way is whole", whole.result.notes, ["Zoë"]);
const bad = (message: string) => [1, 1, { code: "request-invalid", message }, message], v = "adapter,", no = bad("the request is not a read-request/0");
is("what it can do it does", rest.slice(0, 10).filter((_, i) => i % 2 === 0), [[0, 1, `${v}sync,version`, ""], [0, 1, `${v}receive,version`, ""], [0, 1, `${v}covered,movements,version`, ""], [0, 1, `${v}check,version`, ""], [0, 1, `${v}covered,movements,version`, "watched Zoë"]]);
is("and what it cannot it says", rest.slice(0, 10).filter((_, i) => i % 2 === 1), [bad("this adapter keeps no public history"), bad("this adapter does not say how to be paid"), bad("this adapter makes no proofs, and reads none"), bad("this adapter does not answer check"), bad("this adapter does not watch")]);
is("another version, no request, and nothing", rest.slice(10, 16), [no, no, bad("the request is not JSON"), bad("the request is not JSON"), no, no]);
is("a failure it names, without the key in an address", rest[16], [1, 1, { code: "access-refused", message: "no access at https://node.example" }, "no access at https://node.example"]);
is("one it did not expect", rest[17], [1, 1, { code: "internal", message: "cannot reach https://node.example" }, "unexpected: cannot reach https://node.example"]);
is("one of any length, in two thousand characters", [rest[18][2].message.length, rest[18][3].length], [2000, 5000]);
is("and what lay under it, on one line", rest[19][2], { code: "internal", message: reason(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } })) });
// longer than what a pipe holds at once: with one letter more before them, half of the two-byte letters lie across an edge in one of the two
const long = await Promise.all(["", "x"].map(before => before + "ë".repeat(150_000)).map(async id => (await ask(all, JSON.stringify({ ...read, grant: { id } }))).result.notes?.[0] === id));
is("   nor is any letter of a long request lost between two pieces", long, [true, true]);

// ---- a busy endpoint ---------------------------------------------------------------------------------------------------------------------------
const waits: number[] = [], clock = globalThis.setTimeout; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void, ms: number) => { waits.push(ms); return clock(f, 0); };
const busy = (times: number, e: unknown) => { let n = 0; return async () => { if (n++ < times) throw e; return n; }; };
is("asked again after one second, two, four… and then no more", [await patiently(busy(6, new Error("429"))), waits.splice(0), await thrown(() => patiently(busy(7, new Error("429")))), waits.splice(0).length], [7, [1000, 2000, 4000, 8000, 16000, 32000], "undefined: 429", 6]);
const after = (s: unknown) => Object.assign(new Error("429"), { retryAfter: s });
is("as long as the endpoint asks, a minute at most, and never shorter than it would", [await patiently(busy(1, after("7"))), await patiently(busy(1, after(600))), await patiently(busy(1, after("soon"))), await patiently(busy(1, after(0.2))), waits.splice(0)], [2, 2, 2, 2, [7000, 60000, 1000, 1000]]);
is("anything else is not asked again", [await thrown(() => patiently(busy(1, new Error("no such method")))), await thrown(() => patiently(busy(1, new AdapterError("endpoint-failed", "429, waited on already")))), waits.splice(0)], ["undefined: no such method", "endpoint-failed: 429, waited on already", []]);
for (const e of ["502 Bad Gateway", "503", "504", "520", "522", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "socket hang up", "other side closed", "The operation was aborted due to timeout", "Too Many Requests", "request rate exceeded", "compute units"]) is(`busy: ${e}`, [await patiently(busy(1, new Error(e))), waits.splice(0).length], [2, 1]);
for (const e of ["500", "query timed out", "1502 logs", "15223", "execution reverted"]) is(`not busy: ${e}`, [(await thrown(() => patiently(busy(1, new Error(e))))).slice(11), waits.splice(0).length], [e, 0]);
const pair = (a: (n: number) => number, b: (n: number) => number) => { const n = [0, 0], asks = [a, b].map((f, i) => async () => f(n[i]++)) as [() => Promise<number>, () => Promise<number>]; return thrown(async () => { throw new Error(`${await agreed(["a.example", "b.example"], "a question", asks, (x, y) => (x === y ? x : undefined))} after ${n}`); }); };
is("two endpoints: what both say, at once", [await pair(() => 5, () => 5), waits.splice(0)], ["undefined: 5 after 1,1", []]);
is("   one a moment behind is asked again, both together", [await pair(() => 5, n => (n < 2 ? 4 : 5)), waits.splice(0)], ["undefined: 5 after 3,3", [1000, 2000]]);
is("   two that never agree are named, after seven seconds", [await pair(() => 5, () => 4), waits.splice(0)], ["endpoint-failed: a.example and b.example do not give the same answer to a question: one of them is wrong or behind, and nothing says which. Read again, or with another", [1000, 2000, 4000, 0]]);
is("   one that fails is its own failure", [await pair(() => 5, () => { throw new AdapterError("period-unavailable", "gone"); }), waits.splice(0)], ["period-unavailable: gone", []]);
globalThis.setTimeout = clock;
is("too often is not too much", ["429 Too Many", "rate limit", "rate-limited", "throttled", "query returned more than 10000 results", "block range limit exceeded"].map(isRateLimit), [true, true, true, true, false, false]);

// ---- what a failure says -------------------------------------------------------------------------------------------------------------------------
is("in one line, each thing once, from wherever the library put it", reason({ shortMessage: "short", message: "long", details: "why\n  so", status: 503, error: { message: "short" }, info: { responseStatus: "503 Busy", error: { message: "inner" } }, cause: { code: "ECONNRESET", message: "gone" } }), "short; why so; status 503; 503 Busy; inner; ECONNRESET; gone");
is("   what is no error as well", [reason("just words"), reason({ message: "m" }), reason(undefined)], ["just words", "m", "undefined"]);
is("   in three hundred characters", reason(new Error("x".repeat(900))).length, 300);
is("an address is its host", withoutPaths("at https://u:p@a.example:8545/v2/KEY?x=1, wss://b.example/KEY (http://c.example)"), "at https://a.example:8545 wss://b.example (http://c.example)");
is("a cause is kept, where there is one", [new AdapterError("internal", "m").cause, "cause" in new AdapterError("internal", "m"), (new AdapterError("internal", "m", "why") as { cause?: unknown }).cause], [undefined, false, "why"].map(x => x ?? null));

// ---- settings, material, times, and what less is shown --------------------------------------------------------------------------------------------
const of = (settings: Record<string, unknown>, ...more: unknown[]) => thrown(() => { throw new Error(JSON.stringify(setting({ settings }, "s", ...more as []))); });
is("a setting: as it is, its fallback, or missing", [await of({ s: 5 }), await of({ s: false }), await of({ s: 0 }, 9), await of({}, 9), await of({ s: null }, 9), await of({ s: "" }, null), await of({}), await of({ s: "" })],
    ["undefined: 5", "undefined: false", "undefined: 0", "undefined: 9", "undefined: 9", "undefined: null", `request-invalid: the setting "s" is required`, `request-invalid: the setting "s" is required`]);
writeFileSync(join(tmp, "key"), "\n  0xkey \n");
is("the material, trimmed, or what is wrong with it", [materialText({ material: join(tmp, "key") }), await thrown(() => materialText({ material: null })), await thrown(() => materialText({ material: join(tmp, "nowhere") }))], ["0xkey", "material-refused: this method needs material and none was given", "material-refused: the material file cannot be read"]);
is("a time is to the second", [isoSecond(1796083200), isoSecond("2026-12-01T00:00:00.999Z"), isoSecond(new Date(1796083200999))], Array(3).fill("2026-12-01T00:00:00Z"));
is("what less is shown", (["totals", "balances", { at_least: "5" }, { never_below: "7" }, "movements"] as const).map(x => [kindOf(x), floorOf(x) ?? null, called(x)]), [["totals", null, "totals"], ["balances", null, "balances"], ["at_least", "5", "at least"], ["never_below", "7", "never below"], ["movements", null, "movements"]]);

// ---- a period as positions: one every ten seconds from 1000, the last at 1990 -----------------------------------------------------------------------
const t = (s: number) => isoSecond(s), timeAt = async (n: number) => 1000 + n * 10, span = async (from: number, until: number, positions = {}, latest = 99, at: (n: number) => Promise<number | null> = timeAt) => { const r = await positionsFor({ period: { from: t(from), until: t(until) }, positions }, 0, latest, at); return [r.first, r.last, r.covered.from === t(from), r.covered.until === t(until) ? "whole" : r.covered.until, r.covered.first ?? "-", r.covered.last ?? "-"]; };
const covers = async (from: number, until: number, latest = 99, at: (n: number) => Promise<number | null> = timeAt) => { const r = await positionsFor({ period: { from: t(from), until: t(until) } }, 0, latest, at); return [r.first, r.last, r.covered]; };
is("a period of one block is that block, and says which", await covers(1100, 1110), [10, 10, { from: t(1100), until: t(1110), first: "10", last: "10" }]);
is("   and one that falls between two blocks is none, and names none", await covers(1101, 1109), [11, 10, { from: t(1101), until: t(1109) }]);
is("where the newest place holds nothing, the period is covered no further than its beginning says", await covers(1100, 9000, 99, async n => (n === 99 ? null : timeAt(n))), [10, 99, { from: t(1100), until: t(1101), first: "10", last: "99" }]);
is("from its first second, and not its last", [await span(1000, 1100), await span(1001, 1101)], [[0, 9, true, "whole", "0", "9"], [1, 10, true, "whole", "1", "10"]]);
is("one still running covers to just after the last", await span(1900, 5000), [90, 99, true, t(1991), "90", "99"]);
is("one that ends in the very second of the last is whole", await span(1900, 1990), [90, 98, true, "whole", "90", "98"]);
is("one not begun covers nothing, and no time before it", await span(3000, 5000), [100, 99, true, t(3000), "-", "-"]);
is("narrowed by the positions asked for, never widened", [await span(1000, 1100, { first: "3", last: "5" }), await span(1000, 1100, { first: "0", last: "50" }), await span(1000, 1100, { first: "8", last: "2" })], [[3, 5, true, "whole", "3", "5"], [0, 9, true, "whole", "0", "9"], [8, 2, true, "whole", "-", "-"]]);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
