/* Killed at every change it makes to the disk, one after another, half-way through where that is a write (test/dies.cjs). Afterwards nothing
   half-made passes for whole, and the same command given again comes to what it would have, had nothing happened.
       OPENSSL=<3.5 or later> npx tsx test/crash.test.ts        (after npm ci in ../seal) */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const CORE = new URL("..", import.meta.url).pathname, HERE = new URL(".", import.meta.url).pathname, DIES = new URL("../../test/dies.cjs", import.meta.url).pathname, tmp = mkdtempSync(join(tmpdir(), "cbooks-crash-"));
let pass = 0, fail = 0;
const check = (what: string, wrong: string[], times: number) => { console.log(wrong.length ? `FAIL  ${what}: ${wrong.length} of ${times}, the first: ${wrong[0].slice(0, 700)}` : `PASS  ${what} (${times} times)`); wrong.length ? fail++ : pass++; };
const run = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; killed: boolean; out: string }>(done => {
    const c = spawn(process.execPath, ["--import", "tsx", "cbooks.ts", ...args], { cwd: CORE, env: { ...process.env, TMPDIR: join(tmp, "tmp"), ...env } }); let out = "";
    for (const s of [c.stdout, c.stderr]) s.setEncoding("utf8").on("data", d => { out += d; }); c.on("close", (code, signal) => done({ code, killed: signal === "SIGKILL", out }));
});
mkdirSync(join(tmp, "tmp"));

const A = "eip155:31337:0x00000000000000000000000000000000000000a1", C = "eip155:31337/erc7984:0x00000000000000000000000000000000000000c1", key = join(tmp, "reader.key"), grant = join(tmp, "grant.json");
writeFileSync(key, `0x${"5e".repeat(32)}\n`);
writeFileSync(grant, JSON.stringify({ version: "read-grant/0", id: "urn:uuid:crash", family: "decrypt", method: "fake-key", account: A, assets: [C], material: { kind: "test key", fingerprint: "sha256:" + createHash("sha256").update(readFileSync(key)).digest("hex"), held_by: "the test" },
    from: "2026-01-01T00:00:00Z", revocable: "network", issued_by: A, issued_at: "2026-01-01T00:00:00Z" }));
const source = ["--grant", grant, "--material", key, "--endpoint", "http://127.0.0.1:1", "--set", "mode=ledger", "--adapters", HERE], month = ["--month", "2026-11"];
const text = (f: string) => readFileSync(f, "utf8"), FILES = ["ledger.csv", "movements.json", "balances.json"];

/** A command, killed at each of its changes to a fresh copy of what it starts from. `after` looks at what a killed one left, `again` at what
    the same command then comes to; each says what is wrong. `within` is the program that is killed. */
async function everyWrite(what: string, start: (dir: string) => Promise<unknown> | unknown, command: (dir: string) => string[], o: { within?: string; after?(dir: string): Promise<string> | string; again(dir: string, said: { code: number | null; out: string }): Promise<string> | string }) {
    const base = join(tmp, what.replace(/\W+/g, "-")), from = join(base, "start"), env = { DIES_IN: o.within ?? "cbooks.ts", NODE_OPTIONS: `--require ${DIES}` }; mkdirSync(from, { recursive: true }); await start(from);
    const whole = join(base, "whole"), count = join(base, "count"); cpSync(from, whole, { recursive: true });
    const sound = await run(command(whole), { ...env, DIES_COUNT: count }), writes = Math.max(...text(count).trim().split("\n").map(Number)), said = sound.code ? `exit ${sound.code}: ${sound.out.slice(-300)}` : await o.again(whole, sound);
    if (said) { check(`${what}, with nothing done to it`, [said], 1); return; }
    const left: string[] = [], later: string[] = [], missed: string[] = [], waiting = Array.from({ length: writes }, (_, i) => i + 1);
    await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || Math.max(2, availableParallelism() >> 1) }, async () => { for (let n; (n = waiting.shift()); ) {
        const dir = join(base, `at-${n}`); cpSync(from, dir, { recursive: true });
        const r = await run(command(dir), { ...env, DIES_AT: String(n) }); if (!r.killed && r.code === 0) { missed.push(`at ${n} it went on to its end`); continue; }
        const a = await o.after?.(dir); if (a) left.push(`killed at ${n}: ${a}`);
        const b = await o.again(dir, await run(command(dir))); if (b) later.push(`killed at ${n}: ${b}`);
        rmSync(dir, { recursive: true, force: true });
    } }));
    if (missed.length) check(`${what}: killed`, missed, writes);
    if (o.after) check(`${what}: nothing half-made passes for whole`, left, writes);
    check(`${what}: again, it comes to the same`, later, writes);
}
const same = (a: string, b: string, files: string[]) => files.filter(f => !existsSync(join(a, f)) || text(join(a, f)) !== text(join(b, f))).map(f => `${f} is another`).join(", ");
const listed = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];

// ---- a read, into a folder with an earlier one in it --------------------------------------------------------------------------------
const read = (out: string, ...more: string[]) => ["read", ...source, ...(more.length ? more : month), "--out", out], truth = join(tmp, "truth"), earlier = join(tmp, "earlier");
await run(read(truth)); await run(read(earlier, "--month", "2026-10"));
const readable = async (dir: string) => { const b = await run(["books", "--read", join(dir, "out"), "--out", join(dir, "made")]); return b.code === 1 ? "" : same(join(dir, "out"), truth, FILES) && same(join(dir, "out"), earlier, FILES) ? "books were made of what is neither the one read nor the other" : ""; };
await everyWrite("a read", dir => cpSync(earlier, join(dir, "out"), { recursive: true }), dir => read(join(dir, "out")), { after: readable, again: (dir, r) => r.code ? r.out.slice(-300) : same(join(dir, "out"), truth, FILES) });

// ---- the books made of it ------------------------------------------------------------------------------------------------------------
const made = join(tmp, "made"), books = (out: string) => ["books", "--read", truth, "--currency", "USD", "--out", out], BOOKS = ["ledger.csv", "journal.csv", "statement.ofx"];
await run(books(made));
const undated = (f: string) => text(f).replace(/<DTSERVER>\d+/, "");
await everyWrite("books", () => {}, dir => books(join(dir, "made")), { again: (dir, r) => r.code ? r.out.slice(-300) : BOOKS.filter(f => undated(join(dir, "made", f)) !== undated(join(made, f))).join(", ") });

// ---- a holder: its keys made, a grant held, an access given and withdrawn, a view made ---------------------------------------------------
const holder = (dir: string) => ["--holder", join(dir, "holder")], keys = (dir: string) => ["--keys", join(dir, "keys")];
const access = (out: string) => /urn:uuid:[0-9a-f-]{36}/.exec(out)?.[0] ?? "", log = async (dir: string) => { if (!existsSync(join(dir, "holder/log.jsonl"))) return ""; const r = await run(["log", ...holder(dir)]); return r.code ? `the log does not hold: ${r.out.slice(-300)}` : ""; };
const hold = (dir: string) => ["hold", ...holder(dir), ...keys(dir), "--name", "Acme", ...source], give = (dir: string) => ["give", ...holder(dir), "--grant", "urn:uuid:crash", "--to", "Auditor", "--expires", "2036-01-01", ...month];
/** That what is held can be given and seen. */
const works = async (dir: string) => { const g = await run(give(dir)); if (g.code) return `nothing can be given: ${g.out.slice(-300)}`; const v = await run(["view", ...holder(dir), ...keys(dir), "--access", access(g.out), "--adapters", HERE, "--out", join(dir, "seen")]); if (v.code) return `nothing can be seen: ${v.out.slice(-400)}`;
    const c = await run(["verify", "--view", join(dir, "seen")]); return c.code === 2 && /NOT YET CHECKED/.test(c.out) ? "" : `the view does not hold: ${c.out.slice(-300)}`; };
const held = { after: log, again: async (dir: string, r: { code: number | null; out: string }) => r.code && !/is held already/.test(r.out) ? `not held: ${r.out.slice(-300)}` : await works(dir) };
await everyWrite("a grant held, its holder made", () => {}, hold, held);
await everyWrite("the keys that seal, as they are made", () => {}, hold, { ...held, within: "seal.mjs" });

const start = join(tmp, "started"); mkdirSync(start); await run(hold(start));
await everyWrite("an access given", dir => cpSync(start, dir, { recursive: true }), give, { after: log, again: async (dir, r) => r.code ? r.out.slice(-300) : await log(dir) || await works(dir) });
const given = join(tmp, "given"); cpSync(start, given, { recursive: true }); const id = access((await run(give(given))).out);
const view = (dir: string) => ["view", ...holder(dir), ...keys(dir), "--access", id, "--adapters", HERE, "--out", join(dir, "views/one")];
const whole = async (dir: string) => { if (!existsSync(join(dir, "views/one")) || !listed(join(dir, "views/one")).length) return ""; const r = await run(["verify", "--view", join(dir, "views/one")]); return r.code === 2 && /NOT YET CHECKED/.test(r.out) ? "" : `what is there is not whole: ${r.out.slice(-300)}`; };
const seen = { after: async (dir: string) => await log(dir) || await whole(dir), again: async (dir: string, r: { code: number | null; out: string }) => r.code && !/is not empty/.test(r.out) ? r.out.slice(-300) : await whole(dir) || (existsSync(join(dir, "views/one/seal.json")) ? "" : "no view is there") || await log(dir)
    || (listed(join(dir, "views")).some(f => /\.part-/.test(f)) ? `a view half-made is left: ${listed(join(dir, "views")).filter(f => /\.part-/.test(f))[0]}` : "") };
await everyWrite("a view", dir => cpSync(given, dir, { recursive: true }), view, seen);
await everyWrite("a view, as it is sealed", dir => cpSync(given, dir, { recursive: true }), view, { ...seen, within: "seal.mjs" });
await everyWrite("an access withdrawn", dir => cpSync(given, dir, { recursive: true }), dir => ["withdraw", ...holder(dir), "--access", id], { after: log, again: async (dir, r) => r.code && !/is over already/.test(r.out) ? r.out.slice(-300) : (await run(view(dir))).code === 1 ? await log(dir) : "it is still seen" });

// ---- an invoice, and the key it is signed with ---------------------------------------------------------------------------------------------
const request = (dir: string) => ["request", ...source.filter((x, i, all) => x !== "mode=ledger" && !(x === "--set" && all[i + 1] === "mode=ledger")), "--set", "mode=invoices", "--keys", join(dir, "keys"), "--invoice", "INV-1", "--amount", "5", "--name", "Acme", "--out", join(dir, "requests")];
await everyWrite("an invoice, signed", () => {}, request, { after: async dir => { const f = join(dir, "requests/INV-1.json"); if (!existsSync(f)) return ""; const r = await run(["verify", "--request", f]); return r.code === 2 || /not JSON|JSON/.test(r.out) ? "" : `half an invoice passes: ${r.out.slice(-300)}`; },
    again: async (dir, r) => { if (r.code && !/there is a request INV-1 already/.test(r.out)) return r.out.slice(-300); const v = await run(["verify", "--request", join(dir, "requests/INV-1.json")]); return v.code === 2 && /ask whoever it is from/.test(v.out) && existsSync(join(dir, "requests/INV-1.txt")) ? "" : `what is there is no invoice: ${v.out.slice(-300)}`; } });

console.log(`${pass} passed, ${fail} failed`);
rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
