/* Every command with each thing it is told left out, garbled, empty, or pointing at the wrong kind of file: it is refused in words, or done;
   never an error of the language's own, which says nothing to whoever runs it. Then many at the same moment on the same files.
       OPENSSL=<3.5 or later> npx tsx test/options.test.ts        (after npm ci in ../seal) */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { readBack } from "../door.js";
import { readLog } from "../holder.js";

const CORE = new URL("..", import.meta.url).pathname, HERE = new URL(".", import.meta.url).pathname, tmp = mkdtempSync(join(tmpdir(), "cbooks-options-"));
const here = join(tmp, "here"); mkdirSync(here);                        // what is named by no more than a word lands in it
let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)?.slice(0, 1200)}`}`); ok ? pass++ : fail++; };
const run = (args: string[], env: Record<string, string> = {}, seconds = 120) => new Promise<{ code: number | null; out: string }>(done => {
    const c = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(CORE, "cbooks.ts"), ...args], { cwd: here, env: { ...process.env, ...env } }); let out = "";
    for (const s of [c.stdout, c.stderr]) s.setEncoding("utf8").on("data", d => { out += d; });
    // one that is told to go on until it is stopped is stopped; none of the others takes as long
    let hard: NodeJS.Timeout | undefined;
    const past = setTimeout(() => { out += "\n(it was still running)"; c.kill("SIGINT"); hard = setTimeout(() => { out += "\n(and would not stop)"; c.kill("SIGKILL"); }, 20_000); }, seconds * 1000); c.on("close", code => { clearTimeout(past); clearTimeout(hard); done({ code, out }); });
});
/** Several at once, in order. */
async function all<T, R>(list: T[], f: (x: T, i: number) => Promise<R>): Promise<R[]> { const out: R[] = [], waiting = [...list.entries()]; await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || Math.max(2, availableParallelism() >> 1) }, async () => { for (let w; (w = waiting.shift()); ) out[w[0]] = await f(w[1], w[0]); })); return out; }

const A = "eip155:31337:0x00000000000000000000000000000000000000a1", C = "eip155:31337/erc7984:0x00000000000000000000000000000000000000c1", key = join(tmp, "reader.key"), grant = join(tmp, "grant.json"), H = join(tmp, "holder"), K = join(tmp, "keys"), books = join(tmp, "read"), asks = join(tmp, "requests");
writeFileSync(key, `0x${"5e".repeat(32)}\n`);
writeFileSync(grant, JSON.stringify({ version: "read-grant/0", id: "urn:uuid:options", family: "decrypt", method: "fake-key", account: A, assets: [C], material: { kind: "test key", fingerprint: "sha256:" + createHash("sha256").update(readFileSync(key)).digest("hex"), held_by: "the test" },
    from: "2026-01-01T00:00:00Z", revocable: "network", issued_by: A, issued_at: "2026-01-01T00:00:00Z" }));
const source = ["--grant", grant, "--material", key, "--endpoint", "http://127.0.0.1:1", "--set", "mode=ledger", "--adapters", HERE], month = ["--month", "2026-11"], file = (name: string, text: string) => { const f = join(tmp, name); writeFileSync(f, text); return f; };
await run(["read", ...source, ...month, "--out", books]); await run(["hold", "--holder", H, "--keys", K, "--name", "Acme", ...source]);
const id = /urn:uuid:[0-9a-f-]{36}/.exec((await run(["give", "--holder", H, "--grant", "urn:uuid:options", "--to", "Auditor", "--expires", "2036-01-01", ...month])).out)![0];
const invoice = (out: string, n: string) => ["request", ...source.map(x => (x === "mode=ledger" ? "mode=invoices" : x)), "--invoice", n, "--amount", "5", "--due", "2026-12-31", "--to", "Customer", "--name", "Acme", "--unit", "USDC", "--asset", C, "--out", out];
await run(invoice(asks, "INV-1"));
const names = file("names.txt", "bob Bob\n"), plan = file("plan.txt", "pay bob 30\n"), chart = file("chart.json", "{}"), sources = file("sources.json", JSON.stringify({ version: "follow/0", sources: [{ method: "fake-auditor", network: "eip155:31337", endpoints: ["http://127.0.0.1:1"], settings: { mode: "good" } }] }));
await run(["view", "--holder", H, "--keys", K, "--access", id, "--adapters", HERE, "--out", join(tmp, "view")]);

// ---- each command, whole and then with one thing wrong ------------------------------------------------------------------------------------
let n = 0; const fresh = () => join(tmp, `out-${n++}`);
const COMMANDS: Record<string, () => string[]> = {
    read: () => ["read", ...source, "--from", "2026-11-01", "--until", "2026-12-01", "--first", "1", "--last", "9", "--timeout", "1", "--requests", asks, "--state", join(tmp, "state"), "--out", fresh()], month: () => ["read", ...source, ...month, "--out", fresh()],
    check: () => ["check", ...source.map(x => (x === "mode=ledger" ? "mode=good" : x))], books: () => ["books", "--read", books, "--requests", asks, "--names", names, "--plan", plan, "--chart", chart, "--currency", "USD", "--round", "2", "--out", fresh()],
    invoices: () => ["invoices", "--read", books, "--requests", asks, "--names", names, "--out", fresh()], request: () => invoice(fresh(), "INV-9"), hold: () => ["hold", "--holder", fresh(), "--keys", K, "--name", "Acme", ...source],
    give: () => ["give", "--holder", H, "--grant", "urn:uuid:options", "--to", "Auditor", "--expires", "2036-01-01", "--from", "2026-11-01", "--until", "2026-12-01", "--account", A, "--asset", C, "--at-least", "5"], access: () => ["access", "--holder", H],
    view: () => ["view", "--holder", H, "--keys", K, "--access", id, ...month, "--account", A, "--asset", C, "--adapters", HERE, "--out", fresh()], withdraw: () => ["withdraw", "--holder", H, "--access", "urn:uuid:none", "--why", "over"], drop: () => ["drop", "--holder", H, "--grant", "urn:uuid:none", "--why", "over"],
    log: () => ["log", "--holder", H, "--view", join(tmp, "view")], verify: () => ["verify", "--view", join(tmp, "view"), "--signer", `sha256:${"0".repeat(64)}`], request_check: () => ["verify", "--request", join(asks, "INV-1.json"), "--signer", `sha256:${"0".repeat(64)}`],
    statement: () => ["statement", "--grant", grant], follow: () => ["follow", "--sources", sources, "--state", fresh(), "--once", "--adapters", HERE], follow_on: () => ["follow", "--sources", sources, "--state", fresh(), "--every", "60", "--adapters", HERE], adapters: () => ["adapters", "--adapters", HERE], conform: () => ["conform", grant], nothing: () => [], unknown: () => ["reed"] };
const garbage = file("garbage", "\u0000\u0001{[not anything\n"), empty = file("empty", ""), list = file("list.json", "[]"), nul = file("null.json", "null"), WRONG = ["", " ", "x", "/dev/null", "/", "-1", "0", "1e999", "NaN", "2026-13-01", "../nowhere/at all", tmp, garbage, empty, list, nul, "é".repeat(300), "=", "sha256:", "urn:uuid:"];
const trials = Object.entries(COMMANDS).flatMap(([name, args]) => {
    const whole = args(), at = whole.flatMap((x, i) => (x.startsWith("--") ? [i] : [])), one = (what: string, change: (a: string[]) => string[]) => ({ name, what, args: change(args()) });
    return [one("as it should be", a => a), one("an option there is not", a => [...a, "--nowhere", "x"]), one("a word too many", a => [...a, "more"]), ...at.flatMap(i => { const option = whole[i], takes = i + 1 < whole.length && !whole[i + 1].startsWith("--");
        return [one(`without ${option}`, a => a.filter((_, j) => j !== i && !(takes && j === i + 1))), ...(takes ? [one(`${option} with nothing after it`, a => a.filter((_, j) => j !== i + 1)), one(`${option} twice`, a => [...a, a[i], a[i + 1]]), ...WRONG.map(w => one(`${option} ${JSON.stringify(w.slice(0, 30))}`, a => a.map((x, j) => (j === i + 1 ? w : x))))] : [])]; })];
});
const OWN_WORDS = /^\s+at .+:\d+:\d+|node:internal|\b(Type|Range|Reference)Error\b|Unhandled|^Node\.js v/m;
const came = await all(trials, async t => ({ ...t, ...await run(t.args, {}, /^follow/.test(t.name) ? 12 : 120) })), bad = came.filter(r => OWN_WORDS.test(r.out) || /and would not stop/.test(r.out) || (![0, 1, 2].includes(r.code as number) && !(/^follow/.test(r.name) && /still running/.test(r.out))) || (r.code === 1 && !r.out.trim()));
for (const name of Object.keys(COMMANDS)) { const mine = bad.filter(b => b.name === name), kinds = [...new Map(mine.map(b => [(/^.*(?:Error|error).*$/m.exec(b.out)?.[0] ?? b.out.slice(0, 120)).slice(0, 160), b])).entries()];
    check(`${name}: ${came.filter(r => r.name === name).length} ways to say it wrong`, !mine.length, `${mine.length} end in an error of the language's own: ${kinds.map(([e, b]) => `${b.what} -> ${e}`).join("\n        ")}`); }
const sound = came.filter(r => r.what === "as it should be" && !["nothing", "unknown", "conform", "withdraw", "drop", "verify", "request_check", "books", "invoices", "follow_on"].includes(r.name)).filter(r => r.code !== 0);
check("and as they should be they are done", !sound.length, sound.map(r => `${r.name}: ${r.code} ${r.out.slice(-200)}`).join(" | "));
{
    const few = await Promise.all([1, 5, 6].map(k => run(["view", "--holder", H, "--keys", K, "--access", id.slice(9, 9 + k), ...month, "--adapters", HERE, "--out", fresh()])));
    check("an access is known by six characters of its id, and by no fewer", few[0].code === 1 && few[1].code === 1 && few[2].code === 0, few.map(r => `${r.code} ${r.out.slice(-160)}`));
}
check("adapters in the environment that are not there are named", /no folder .*nowhere/.test((await run(["adapters"], { CBOOKS_ADAPTERS: "/nowhere" })).out));

// ---- many at the same moment ------------------------------------------------------------------------------------------------------------------
const together = (list: string[][]) => Promise.all(list.map(a => run(a))), codes = (rs: { code: number | null }[]) => rs.map(r => r.code).sort().join();
{
    const out = fresh(), months = ["2026-08", "2026-09", "2026-10", "2026-11", "2026-08", "2026-09"], r = await together(months.map(m => ["read", ...source, "--month", m, "--out", out]));
    // six reads into one folder: what is there is one of them whole, or is refused
    let is = "whole"; try { const b = readBack(out); if (new Set(b.movements.map(m => m.time_utc.slice(0, 7))).size !== 1 || !b.movements[0].time_utc.startsWith(b.receipt.covered.from.slice(0, 7))) is = "mixed"; } catch (e) { is = /is not the file the read wrote|Read again|no read\.json/.test((e as Error).message) ? "refused" : (e as Error).message; }
    check(`six reads into one folder at once: what is there is one of them, or is refused (${is})`, r.every(x => x.code === 0) && is !== "mixed" && /^(whole|refused)$/.test(is), [codes(r), is]);
    const bills = fresh(), asked = await together(Array.from({ length: 6 }, () => invoice(bills, "INV-SAME"))), kept = readdirSync(bills).filter(f => !f.startsWith(".")).sort().join();
    check("six ask for one number at once: one has it, and the others are told it is used", codes(asked) === "0,1,1,1,1,1" && asked.filter(r => r.code).every(r => /there is a request INV-SAME already/.test(r.out)) && kept === "INV-SAME.json,INV-SAME.txt", [codes(asked), kept]);
    const h = fresh(), held = await together(Array.from({ length: 5 }, () => ["hold", "--holder", h, "--keys", join(tmp, "keys-race"), "--name", "Acme", ...source]));
    check("five begin one holder with one grant at once: it is begun once, and the grant is held once", readLog(h).entries.filter(e => e.did === "held").length === 1 && held.filter(x => x.code === 0).length === 1, held.map(x => `${x.code} ${x.out.trim().slice(-140)}`));
    const again = await run(["give", "--holder", h, "--grant", "urn:uuid:options", "--to", "Auditor", "--expires", "2036-01-01"]), one = /urn:uuid:[0-9a-f-]{36}/.exec(again.out)?.[0] ?? "";
    const mixed = await together([...Array.from({ length: 4 }, (_, i) => ["view", "--holder", h, "--keys", join(tmp, "keys-race"), "--access", one, "--adapters", HERE, "--out", join(tmp, "race", String(i))]), ["withdraw", "--holder", h, "--access", one], ["withdraw", "--holder", h, "--access", one]]), log = readLog(h).entries;
    const ended = log.findIndex(e => e.did === "withdrawn"), seen = log.flatMap((e, i) => (e.did === "viewed" ? [i] : [])), there = [0, 1, 2, 3].filter(i => existsSync(join(tmp, "race", String(i), "seal.json"))).length;
    check(`views made while the access is withdrawn, twice: withdrawn once, none logged after it, and as many there as are logged (${seen.length})`, log.filter(e => e.did === "withdrawn").length === 1 && seen.every(i => i < ended) && there === seen.length && mixed.slice(4).filter(x => x.code === 0).length === 1, [codes(mixed), ended, seen, there]);
    check("and nothing half-made is left", !readdirSync(tmp, { recursive: true }).map(String).some(f => /\.part(-|$)/.test(f)), readdirSync(tmp, { recursive: true }).map(String).filter(f => /\.part(-|$)/.test(f)));
}

console.log(`${pass} passed, ${fail} failed; ${trials.length} commands`);
rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
