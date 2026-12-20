/* Following the networks (core/follow.ts), with a reader that does what it is told and waits that are noted and take no time: how each source
   stands, how long it is left alone after it failed, and that no source holds up another.
     npx tsx test/follow.test.ts */
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Installed, Source } from "../door.js";
import { follow, type FollowOptions } from "../follow.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)?.slice(0, 900)}`}`); ok ? pass++ : fail++; };
const tmp = mkdtempSync(join(tmpdir(), "cbooks-follow-")), folder = () => mkdtempSync(join(tmp, "state-")), ago = (s: number) => new Date(Date.now() - s * 1000).toISOString().slice(0, 19) + "Z";

/** One step of what the reader is told: what it logs, how long it takes, and what it answers. */
interface Step { log?: string[]; sleep?: number; error?: string; added?: number; through?: string; time?: string }
writeFileSync(join(tmp, "told.cjs"), `const fs = require("node:fs"), path = require("node:path"); let t = ""; process.stdin.on("data", d => t += d).on("end", async () => {
    const q = JSON.parse(t), f = path.join(q.state, "asked" + (q.asset ?? "").slice(-2)), n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0, s = q.settings.plan[Math.min(n, q.settings.plan.length - 1)]; fs.writeFileSync(f, String(n + 1));
    if (s.log) process.stderr.write(s.log.map(l => l + "\\n").join("")); if (s.sleep) await new Promise(r => setTimeout(r, s.sleep));
    const a = { version: "read-result/0", adapter: { name: "told", release: "1.0.0" }, ...(s.error ? { error: { code: "endpoint-failed", message: s.error } } : { sync: { source: "0xPool", through: s.through ?? "100", time: s.time ?? "2026-12-01T00:00:00Z", added: s.added ?? 0 } }) };
    process.stdout.write(JSON.stringify(a) + "\\n", () => process.exit(s.error ? 1 : 0)); });`);
const ADAPTERS: Installed[] = [{ dir: tmp, manifest: { version: "read-adapter/0", name: "told", release: "1.0.0", family: "decrypt", networks: ["eip155:*"], history: "full", positions: "block", actions: ["read", "sync"], settings: { plan: { required: true, meaning: "what to do" } }, run: ["node", "told.cjs"],
    methods: { "auditor-key": { scope: "asset", revocable: "forward", material: true } } } }];
const USD = "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", EUR = USD.replace("c1", "c2"), source = (plan: Step[], asset: string | undefined = USD): Source => ({ method: "auditor-key", network: "eip155:1", ...(asset ? { asset } : {}), endpoints: ["https://user:pass@node.example/v2/KEY"], settings: { plan } }) as Source;

/** The waits between rounds, which are noted and take no time; any other is what it is. After `stop` of them it is stopped. */
const clock = globalThis.setTimeout, cleared = globalThis.clearTimeout;
async function followed(sources: Source[], o: Partial<FollowOptions> = {}, stop = Infinity, adapters = ADAPTERS) {
    const waits: number[] = [], quiet: number[] = [], said: string[] = [], state = o.state ?? folder(), ends = new AbortController(), open = new Set<unknown>();
    (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void, ms = 0, ...more: unknown[]) => { if (f.name !== "end" || more.length) { if (/has said nothing/.test(String(more[0]))) quiet.push(ms); return clock(f, ms, ...more as []); } waits.push(ms); if (waits.length >= stop) ends.abort(); const t = clock(f, 0); open.add(t); return t; };
    (globalThis as { clearTimeout: unknown }).clearTimeout = (t: NodeJS.Timeout) => { open.delete(t); cleared(t); };
    try { const standings = await follow(sources, adapters, { state, everyMs: 1000, signal: ends.signal, say: l => said.push(l), ...o }); return { standings, waits, quiet, said, state, held: [open.size, getEventListeners(ends.signal, "abort").length].join(), file: JSON.parse(readFileSync(join(state, "follow-status.json"), "utf8")) as { version: string; written: string; sources: unknown[] } }; }
    finally { globalThis.setTimeout = clock; globalThis.clearTimeout = cleared; }
}

{
    const r = await followed([source([{ added: 3, through: "105", time: ago(65) }]), source([{ time: "2036-01-01T00:00:00Z" }], "")], { once: true }), [a, b] = r.standings;
    check("once: each source is brought up to date, and how it stands is said", r.said.sort().join("|") === `auditor-key on eip155:1: 0 added, kept to block 100 (2036-01-01T00:00:00Z)|${USD}: 3 added, kept to block 105 (${a.time})` && !r.waits.length, r.said);
    check("   by what it is, the host it is read from, and how far behind it is", a.method === "auditor-key" && a.network === "eip155:1" && a.asset === USD && a.endpoints.join() === "node.example" && a.source === "0xPool" && a.through === "105" && a.behind! >= 65 && a.behind! <= 75 && Math.abs(Date.parse(a.checked!) - Date.now()) < 60_000 && !a.failed && !a.doing, a);
    check("   one with no asset names none, and one from a clock that is ahead is not behind", !("asset" in b) && b.behind === 0, b);
    check("   which is in the folder for whatever watches it, with no key in it", r.file.version === "follow-status/0" && JSON.stringify(r.file.sources) === JSON.stringify(r.standings) && Math.abs(Date.parse(r.file.written) - Date.now()) < 60_000 && !JSON.stringify(r.file).includes("KEY"), r.file);
}
{
    const r = await followed([source([{ error: "no answer" }, { error: "no answer" }, { error: "no answer" }, { added: 0 }, { added: 2, through: "110" }])], {}, 5);
    check("one that fails is left alone twice as long each time, and then asked as often as before", r.waits.join() === "2000,4000,8000,1000,1000", r.waits);
    check("   which is said, as is that it answers again; a round that found nothing new is not", r.said.join("|") === [...Array(3).fill(`${USD}: endpoint-failed: no answer`), `${USD}: answering again after 3 failures`, `${USD}: 2 added, kept to block 110 (2026-12-01T00:00:00Z)`].join("|"), r.said);
    const again = await followed([source([{ error: "no" }, { error: "no" }, { added: 1 }, { error: "no" }])], {}, 4); check("   and one that fails again after it answered begins again", again.waits.join() === "2000,4000,1000,2000", again.waits);
    const { behind } = again.standings[0], since = (Date.now() - Date.parse("2026-12-01T00:00:00Z")) / 1000; check("how far behind it is, is in seconds", Math.abs(behind! - since) < 60, [behind, since]); check("a reader may say nothing for a quarter of an hour, where nothing else is said", again.quiet.length > 0 && again.quiet.every(ms => ms === 900_000), again.quiet);
    check("   and once it is over no wait goes on, and nothing listens for its end any more", r.held === "0,0", r.held);
    const [long, many] = await Promise.all([followed([source([{ error: "no" }])], { everyMs: 200_000 }, 4)]).then(async ([x]) => [x, await followed([source([{ error: "no" }])], { everyMs: 1 }, 12)]);
    check("   never longer than ten minutes", long.waits.join() === "400000,600000,600000,600000", long.waits); check("   nor more than a thousand times as long as usual", many.waits.join() === "2,4,8,16,32,64,128,256,512,1024,1024,1024", many.waits);
    const f = many.standings[0].failed!; check("how often it failed is counted, and since when", f.times === 12 && f.why === "endpoint-failed: no" && !("said" in f) && Date.parse(f.since) <= Date.parse(many.file.written), f);
}
{
    const at = (n: number, ...more: string[]): Step => ({ log: [`read to block ${n}`, ...more], error: "no answer" }), r = await followed([source([at(10), at(20), at(20), at(30)])], {}, 4), f = r.standings[0].failed!;
    check("one that got further before it failed is not left alone for longer", r.waits.join() === "1000,1000,2000,1000", r.waits); check("   and how far it got is kept", f.said === "read to block 30" && f.times === 4 && !r.standings[0].doing, f);
    const last = await followed([source([at(10, "no answer"), at(10, "no answer"), at(11, "no answer")])], {}, 3); check("   a reader's last line, where that is the failure itself, is not how far it got", last.waits.join() === "1000,2000,1000" && last.standings[0].failed!.said === "read to block 11", [last.waits, last.standings[0].failed]);
    const twice = await followed([source([at(12, "no answer", "no answer")])], { once: true }); check("      nor where it says it twice", twice.standings[0].failed!.said === "read to block 12", twice.standings[0].failed);
    const alone = await followed([source([{ log: ["no answer"], error: "no answer" }])], {}, 2); check("      and where there is no other, nothing is said of it", alone.waits.join() === "2000,4000" && !("said" in alone.standings[0].failed!), alone.standings[0].failed);
}
{
    const r = await followed([source([{ error: "no" }]), source([{ added: 1 }], EUR)], { once: true }); check("one that fails holds up no other, and once is once", r.standings[0].failed!.times === 1 && r.standings[1].through === "100" && !r.standings[1].failed && !r.waits.length, r.standings);
    const odd = await followed([source([])], { once: true }, 1, [{ dir: tmp, get manifest(): never { throw new Error("something of another kind"); } }]); check("an error that is no refusal is told as it is", odd.standings[0].failed!.why === "something of another kind", odd.standings);
    const state = folder(), file = join(state, "follow-status.json"), going = followed([source([{ log: ["reading from the beginning"], sleep: 1500, added: 1 }])], { state, once: true }); let seen = ""; for (const began = Date.now(); !seen && Date.now() - began < 1400; await new Promise(r => setImmediate(r))) if (existsSync(file)) seen = /"doing": "([^"]*)"/.exec(readFileSync(file, "utf8"))?.[1] ?? "";
    const done = await going; check("what a reader is at is in the file while it is at it, and not after", seen === "reading from the beginning" && !("doing" in done.standings[0]) && !JSON.stringify(done.file).includes("doing"), [seen, done.file]);
    const quiet = await followed([source([{ sleep: 60_000 }])], { once: true, quietMs: 300 }); check("one that says nothing for as long as it may is ended", quiet.standings[0].failed!.why === "internal: the told adapter has said nothing for 0.005 minutes", quiet.standings);
}
{
    const over = new AbortController(); over.abort(); const none = await followed([source([{ added: 1 }])], { signal: over.signal }); check("stopped before it began, nothing is asked, and how things stand is written all the same", !none.standings[0].checked && !none.said.length && !existsSync(join(none.state, "askedc1")) && none.file.sources.length === 1, none.standings);
    // with waits as long as they are
    const stops = new AbortController(), began = Date.now(), resting = follow([source([{ added: 1 }])], ADAPTERS, { state: folder(), everyMs: 60_000, signal: stops.signal, say: () => clock(() => stops.abort(), 100) }); let late: NodeJS.Timeout | undefined;
    check("stopped while it waits, it does not wait any longer", await Promise.race([resting.then(() => true), new Promise<boolean>(r => { late = clock(r, 20_000, false); })]), Date.now() - began); cleared(late);
    const ends = new AbortController(), state = folder(), going = followed([source([{ log: ["at it"], sleep: 60_000 }])], { state, signal: ends.signal }), file = join(state, "askedc1"); while (!existsSync(file)) await new Promise(r => setImmediate(r)); await new Promise(r => clock(r, 200)); ends.abort();
    const r = await going; check("stopped while it reads, that is no failure of the source's", !r.standings[0].failed && !r.said.length && !r.waits.length, r.standings);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
