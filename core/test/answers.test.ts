/* What a reader is handed, how it is run and ended, and what the front door makes of its answer, each rule by itself: whose an amount is,
   what its reads must say, what may not be in it, and how two reads of the same differ. door.test.ts does the same through the command.
     npx tsx test/answers.test.ts */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkBooks, confirm, differences, prepare, receive, review, run, sync, writeRead, type Ask, type Installed, type Manifest, type Ran, type Review, type RunOptions } from "../door.js";
import type { Movement, Read } from "../spec.js";
import { cutTo, outsideOf } from "../view.js";

const tmp = mkdtempSync(join(tmpdir(), "cbooks-answers-")), key = join(tmp, "key"); let n = 0;
const SECRET = "5e7a".repeat(16); writeFileSync(key, SECRET);
/** A reader that writes down what it was asked, does what it is told, and gives the answer it was given. */
writeFileSync(join(tmp, "answer.cjs"), `const { writeFileSync } = require("node:fs"); let t = ""; if (process.argv[2] === "deaf") { process.stdout.write('{"version":"read-result/0","error":{"code":"internal","message":"it did not listen"}}\\n', () => process.exit(1)); } else process.stdin.on("data", d => t += d).on("end", async () => {
    const q = JSON.parse(t), s = q.settings, wait = ms => new Promise(r => setTimeout(r, ms)); if (s.to) writeFileSync(s.to, t); if (s.deaf) process.on("SIGTERM", () => {}); if (s.open) { const fs = require("node:fs"); s.answer = { movements: [], notes: [fs.statSync(q.material).isFIFO() + " " + q.material, require("node:crypto").createHash("sha256").update(fs.readFileSync(q.material)).digest("hex")] }; if (s.open === "tell") process.stderr.write(q.material + " was given\\n"); }
    for (const [ms, text] of s.log ?? []) { await wait(ms); process.stderr.write(text); } if (s.sleep) await wait(s.sleep);
    process.stdout.write(JSON.stringify({ version: "read-result/0", adapter: { name: "one", release: "1.0.0" }, ...s.answer }) + "\\n", () => process.exit(s.exit ?? 0)); });`);
const free = { required: false, meaning: "x" }, reader = (over: Partial<Manifest> = {}): Installed => ({ dir: tmp, manifest: { version: "read-adapter/0", name: "one", release: "1.0.0", family: "decrypt", networks: ["eip155:*"], history: "full", positions: "block",
    methods: { "own-key": { scope: "account", revocable: "network", material: true, receive: "note", proves: ["movements"] }, "auditor-key": { scope: "asset", revocable: "forward", material: true }, "no-key": { scope: "account", revocable: "network", material: false, receive: "address" } },
    actions: ["read", "check", "sync", "receive", "confirm"], settings: { answer: free, exit: free, to: free, log: free, sleep: free, deaf: free, open: free }, run: ["node", "answer.cjs"], ...over } });
const ONE = reader(), A = "eip155:1:0x00000000000000000000000000000000000000a1", B = A.replace("a1", "b2"), USD = "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", EUR = USD.replace("c1", "c2"), DEC = { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" }, NOW = new Date("2027-02-01T00:00:00Z"), NODE = "https://one.example";
const grant = (over: Record<string, unknown> = {}) => JSON.parse(JSON.stringify({ version: "read-grant/0", id: "urn:uuid:answers", family: "decrypt", method: "own-key", account: A, from: "2026-01-01T00:00:00Z", revocable: "network", issued_by: A, issued_at: "2026-01-01T00:00:00Z",
    material: { kind: "a key", fingerprint: "sha256:" + createHash("sha256").update(SECRET).digest("hex"), held_by: "the test" }, ...over })), every = (over = {}) => grant({ method: "auditor-key", revocable: "forward", account: undefined, assets: [USD, EUR], ...over });
const ask = (over: Partial<Ask> = {}, g = grant(), from = ONE) => prepare({ action: "read", grant: g, material: key, period: DEC, endpoints: [NODE], now: NOW, ...over }, [from]).request;

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)?.slice(0, 900)}`}`); ok ? pass++ : fail++; };
const says = async (go: () => unknown) => { try { await go(); return "taken"; } catch (e) { return `${(e as { code?: string }).code}: ${(e as Error).message}`; } };
const is = async (what: string, go: () => unknown, want: string | RegExp) => { const got = await says(go); check(what, typeof want === "string" ? got === want : want.test(got), got); };

// ---- what it is handed ------------------------------------------------------------------------------------------------------------------------------------
const asked = async (go: (settings: Record<string, unknown>) => Promise<unknown>) => { const to = join(tmp, `asked-${n++}`); await go({ to }).catch(e => e); return JSON.parse(readFileSync(to, "utf8")); }, held = { source: "0xc1", through: "1", time: DEC.from, added: 0 };
{
    const r = await asked(settings => run(ONE, ask({ settings, state: "some/folder", positions: { first: "5" } })));
    check("a read is asked for whole: the grant, the place of its key, the period, the endpoints, and a folder by its full name", r.version === "read-request/0" && r.grant.id === "urn:uuid:answers" && r.material === key && JSON.stringify(r.period) === JSON.stringify(DEC) && r.endpoints.join() === NODE && r.state === join(process.cwd(), "some/folder") && r.positions.first === "5" && !("prove" in r) && !("references" in r), r);
    const p = await asked(settings => receive({ grant: grant(), material: key, asset: USD, reference: "INV-1", amount: "5", endpoints: [NODE], settings }, [ONE])), q = await asked(settings => receive({ grant: grant({ method: "no-key", material: undefined }), asset: USD, reference: "INV-1", endpoints: [NODE], settings }, [ONE]));
    check("an invoice with its amount and the key, where there are any", p.version === "receive-request/0" && p.material === key && p.amount === "5" && p.asset === USD && p.reference === "INV-1" && q.material === null && !("amount" in q), [p, q]);
    check("   in any of the grant's assets", JSON.stringify((await asked(settings => receive({ grant: grant({ assets: [EUR, USD] }), material: key, asset: USD, reference: "I", endpoints: [NODE], settings }, [ONE]))).asset) === JSON.stringify(USD));
    const s = await asked(settings => sync({ method: "auditor-key", network: "eip155:1", asset: USD, endpoints: [NODE], settings }, "some/folder", [ONE])), t = await asked(settings => sync({ method: "auditor-key", network: "eip155:1", endpoints: [NODE], settings }, "some/folder", [ONE]));
    check("a source with its asset, where it names one, and no grant and no key", s.asset === USD && s.state === join(process.cwd(), "some/folder") && !("asset" in t) && !("grant" in s) && !("material" in s), [s, t]);
    const c = (over = {}) => (settings: Record<string, unknown>) => confirm({ method: "own-key", grant: "g", account: A, period: DEC, proof: { a: 1 }, endpoints: [NODE], settings, ...over }, [ONE]), u = await asked(c({ assets: [USD], state: "x" })), v = await asked(c());
    check("a proof with the assets and the folder it is given, and no key", u.assets.join() === USD && u.state === join(process.cwd(), "x") && u.proof.a === 1 && u.shows === "movements" && !("material" in u) && !("assets" in v) && !("state" in v), [u, v]);
    const bare = reader({ settings: undefined, run: ["node", "-e", `process.stdin.resume().on("end", () => console.log(JSON.stringify({ version: "read-result/0", adapter: { name: "one", release: "1.0.0" }, ${JSON.stringify({ sync: held }).slice(1, -1)} })))`] });
    await is("a reader with no settings of its own takes none", () => prepare({ action: "read", grant: grant(), material: key, endpoints: [NODE], settings: { x: 1 }, now: NOW }, [bare]), 'request-invalid: the one adapter has no setting "x"');
    check("   and is asked all the same with nothing said of them", (await sync({ method: "auditor-key", network: "eip155:1", endpoints: [NODE] }, tmp, [bare])).source === "0xc1");
    for (const [what, go] of [["an invoice", () => receive({ grant: grant(), material: key, asset: USD, reference: "I", endpoints: [NODE], settings: { x: 1 } }, [ONE])], ["a proof", () => confirm({ method: "own-key", grant: "g", account: A, period: DEC, proof: { a: 1 }, endpoints: [NODE], settings: { x: 1 } }, [ONE])]] as [string, () => unknown][]) await is(`   ${what} is held to the settings there are, too`, go, 'request-invalid: the one adapter has no setting "x"');
    await is("what a reader could not do for an invoice is told as it says it", () => receive({ grant: grant(), material: key, asset: USD, reference: "I", endpoints: [NODE], settings: { answer: { error: { code: "access-refused", message: "not for you" } }, exit: 1 } }, [ONE]), "access-refused: not for you");
}

{
    await asked(settings => receive({ grant: grant(), material: key, asset: USD, reference: "I", endpoints: [NODE], settings }, [ONE])); const plain = reader({ run: ["node", "-e", `process.stdin.resume().on("end", () => console.log(JSON.stringify({ version: "read-result/0", adapter: { name: "one", release: "1.0.0" }, receive: { to: "0xc1", carry: { in: "note", value: "I" } } })))`] });
    check("an invoice with no settings is asked for with none", (await receive({ grant: grant(), material: key, asset: USD, reference: "I", endpoints: [NODE] }, [plain])).to === "0xc1");
    check("   and a proof", !(await says(() => confirm({ method: "own-key", grant: "g", account: A, period: DEC, proof: { a: 1 }, endpoints: [NODE] }, [plain]))).startsWith("request-invalid"), await says(() => confirm({ method: "own-key", grant: "g", account: A, period: DEC, proof: { a: 1 }, endpoints: [NODE] }, [plain])));
    // a key that is in memory only, as a holder's is: it is given through a pipe, to whoever opens it first, and is never on the disk
    const held = (settings: Record<string, unknown>, text = SECRET) => { const p = prepare({ action: "read", grant: grant(), material: Buffer.from(text), period: DEC, endpoints: [NODE], settings, now: NOW }, [ONE]); return { ...p, ran: run(ONE, p.request, { secret: p.secret, timeoutMs: 20_000 }) }; };
    const h = held({ open: true }), ran = await h.ran, [where, got] = ran.result.notes as string[], path = where.slice(5);
    check("a key held in memory is read by the reader as it is, through a pipe", where.startsWith("true /") && got === createHash("sha256").update(SECRET).digest("hex") && h.request.material !== key && !JSON.stringify(h.request).includes(SECRET), [where, got]);
    check("   which is gone afterwards, with its folder", !existsSync(path) && !existsSync(dirname(path)), path);
    const t = Date.now(), unread = await held({ answer: { movements: [] } }).ran; check("   a reader that never opens it is not waited for", unread.exit === 0 && Date.now() - t < 10_000, [unread, Date.now() - t]);
    const leak = held({ answer: { movements: [], balances: [], covered: DEC, notes: [`it is ${SECRET}`] } }); await is("   and one that says it again is found out", async () => review(await leak.ran, leak.request, ONE, NOW, leak.secret), /^contract-broken: the one adapter wrote some of the material/);
    const own = process.env.TMPDIR, alone = join(tmp, "alone"); mkdirSync(alone); process.env.TMPDIR = alone; const p = prepare({ action: "read", grant: grant(), material: Buffer.from(SECRET), period: DEC, endpoints: [NODE], now: NOW }, [ONE]);
    const gone = says(() => run(reader({ run: ["no-such-command-here"] }), p.request, { secret: p.secret })), made = readdirSync(alone).length; await gone; if (own === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = own;
    check("   nothing of it stays where the reader could not even be started", made === 1 && !readdirSync(alone).length, [made, readdirSync(alone)]);
    await is("   the key must be the grant's here too", () => held({}, "another"), "material-refused: the material is not the grant's: its SHA-256 differs from the grant's fingerprint");
}

// ---- how it is run, and ended ---------------------------------------------------------------------------------------------------------------------------------
{
    const [maj, min] = process.versions.node.split(".").map(Number), on = (node: string) => says(async () => run(reader({ requires: { node } }), ask()));
    for (const node of [`>=${maj}`, `>=${maj}.${min}`, `>=${maj - 1}.99`, `>= ${maj - 1}`, "any"]) check(`a reader that needs Node ${node} is run on ${maj}.${min}`, await on(node) === "taken", await on(node));
    for (const node of [`>=${maj + 1}`, `>=${maj}.${min + 1}`, `>=${maj + 1}.0`]) check(`   one that needs ${node} is not`, await on(node) === `request-invalid: the one adapter needs Node ${node}; this is ${process.versions.node}`, await on(node));
    const go = (settings: Record<string, unknown>, o: RunOptions = {}, endpoints = [NODE]) => run(ONE, ask({ settings, endpoints }), o), lines: string[] = [];
    const K16 = "k".repeat(16), K15 = "q".repeat(15), r = await go({ log: [[0, "first li"], [60, "ne\nsecond "], [60, `line\nasked https://n.example/v2/${K16} with ${K16} and ${K15}\nno end`]] }, { said: l => lines.push(l) }, [`https://n.example/v2/${K16}?x=${K15}`]);
    check("its log is passed on by whole lines, and the last of it with no end to it", lines.join("|") === `first line\n|second line\nasked https://n.example with (key) and ${K15}\n|no end` && r.log === lines.join(""), lines);
    await is("one that is not there says so", () => run(reader({ run: ["no-such-command-here"] }), ask()), /^internal: the one adapter did not start: .*no-such-command-here/);
    await is("one that ends before it has heard its request is still heard", async () => { const x = await run(reader({ run: ["node", "answer.cjs", "deaf"] }), { ...ask(), settings: { answer: "x".repeat(3_000_000) } }); throw Object.assign(new Error((x.result.error as { message: string }).message), { code: "said" }); }, "said: it did not listen");
    const t = Date.now(), took: number[] = [], timed = (p: Promise<string>, i: number) => p.then(x => { took[i] = Date.now() - t; return x; }), [chatty, quiet, silent, slow, deaf] = await Promise.all([says(() => go({ log: Array.from({ length: 12 }, (_, i) => [250, `${i}\n`]) }, { quietMs: 1500 })), says(() => go({ log: [[0, "one\n"]], sleep: 60_000 }, { quietMs: 1500 })), says(() => go({ sleep: 60_000 }, { quietMs: 1500 })), says(() => go({ sleep: 60_000 }, { timeoutMs: 1800 })), says(() => go({ deaf: true, sleep: 60_000 }, { timeoutMs: 1500 }))].map(timed));
    check("one that goes on saying something goes on", chatty === "taken", chatty);
    check("   one that falls silent is ended, and one that never said anything", quiet === "internal: the one adapter has said nothing for 0.025 minutes" && silent === quiet, [quiet, silent]);
    check("   one that takes longer than it may is ended", slow === "internal: the one adapter did not answer within 0.03 minutes (--timeout)", slow);
    check("   at once, where it heeds the request to end", took.slice(1, 4).every(ms => ms < 9000), took);
    check("   and one that takes no notice, ten seconds later", deaf === "internal: the one adapter did not answer within 0.025 minutes (--timeout)" && took[4] > 11_000 && took[4] < 30_000, took);
}

// ---- what comes back --------------------------------------------------------------------------------------------------------------------------------------------
const read = (amount: string, source = "a", over = {}): Read => ({ what: "transfer", how: "read", amount, source, ...over }), T = (d: number) => `2026-12-${String(d).padStart(2, "0")}T00:00:00Z`;
const move = (over: Partial<Movement> = {}): Movement => ({ version: "movement/2", network: "eip155:1", rail: "r", family: "decrypt", account: A, asset: USD, time_utc: T(5), block: "5", transaction: "0x5", movement: "received", visibility: "private", party: "0xb0b", amount: "10", balance_after: "10", matched: "-", grant: "urn:uuid:answers",
    reads: [read(over.amount ?? "10"), read(over.amount ?? "10", "b")], checks: "two reads agree", ...over });
const back = (over: Record<string, unknown> = {}, g = grant(), o: Partial<Ask> = {}, ran: Partial<Ran> = {}, now = NOW) => review({ result: { version: "read-result/0", adapter: { name: "one", release: "1.0.0" }, movements: [move()], balances: [{ account: A, asset: USD, opening: "0", closing: "10" }], covered: DEC, ...over }, exit: 0, log: "", began: NOW.getTime(), ...ran }, ask(o, g), ONE, now);
const sound = back(); check("a sound answer is taken as it is", sound.movements.length === 1 && !sound.problems.length && !sound.notes.length && !("proof" in sound), sound);
await is("one by another reader is not", () => back({ adapter: { name: "two", release: "1.0.0" } }), "contract-broken: the answer names two 1.0.0, not one 1.0.0");
await is("   nor by another release of it", () => back({ adapter: { name: "one", release: "1.0.1" } }), "contract-broken: the answer names one 1.0.1, not one 1.0.0");
await is("an answer to some other question is none", () => back({ movements: undefined, balances: undefined, check: { live: true, until: null, how: "x" }, covered: undefined }), "contract-broken: the one adapter was asked for movements and answered something else");
await is("a good answer from a reader that then failed is none", () => back({}, grant(), {}, { exit: 3 }), "contract-broken: the one adapter answered a result but exited with 3"); await is("   nor from one that was ended", () => back({}, grant(), {}, { exit: null }), "contract-broken: the one adapter answered a result but exited with null");
await is("another's account is outside the grant", () => back({ movements: [move({ account: B })] }), /^contract-broken: movement 1 \(0x5\) is on eip155:1:0x0+b2, outside the grant's account$/);
await is("   for a grant of everyone's, where it names one too", () => back({ movements: [move({ account: B })], balances: [] }, every({ account: A })), /outside the grant's account$/);
check("   and not where it names none", back({ movements: [move({ account: B })], balances: [] }, every()).movements.length === 1);
await is("another asset is outside it", () => back({ movements: [move({ asset: EUR })], balances: [] }, grant({ assets: [USD] })), /^contract-broken: movement 1 \(0x5\) is in .*c2, outside the grant's assets$/);
check("   and any of its own is not", back({ movements: [move(), move({ asset: EUR })], balances: [] }, every({ account: A })).movements.length === 2);
await is("a movement read by some other way than the grant's is refused", () => back({ movements: [move({ family: "view" })] }), "contract-broken: movement 1 (0x5) is view, the grant decrypt");
await is("   and one under another grant", () => back({ movements: [move({ grant: "other" })] }), "contract-broken: movement 1 (0x5) names the grant other, not urn:uuid:answers");
check("one at the very beginning of what was read is in it", back({ movements: [move({ time_utc: DEC.from })] }).movements.length === 1);
await is("   one at its very end is not", () => back({ movements: [move({ time_utc: DEC.until })] }), /is at 2027-01-01T00:00:00Z, outside the period read$/);
const final = (at: string | undefined, ...days: number[]) => back({ covered: { ...DEC, ...(at ? { final: at } : {}) }, movements: days.map((d, i) => move({ time_utc: T(d), balance_after: String(10 * (i + 1)) })), balances: [] }).notes;
check("what can still be undone is said: of one, of several, of none", final(T(5), 5, 6)[0] === `1 of the movements is from after ${T(5)}, in blocks the network can still undo: read again before anything rests on it` && final(T(4), 5, 6)[0] === `2 of the movements are from after ${T(4)}, in blocks the network can still undo: read again before anything rests on them` && !final(T(6), 5, 6).length && !final(undefined, 5).length, [final(T(5), 5, 6), final(T(4), 5, 6)]);
const ends = (until: string, now: string, began = now) => { const r = back({ covered: { from: DEC.from, until } }, grant(), {}, { began: Date.parse(began) }, new Date(now)); return [r.problems.length, r.notes.join()].join(" "); };
check("a month still running ends where the network does, and that is no problem", ends("2026-12-20T00:00:00Z", "2026-12-20T00:01:00Z") === "0 covered until 2026-12-20T00:00:00Z: the period has not ended", ends("2026-12-20T00:00:00Z", "2026-12-20T00:01:00Z"));
check("   however long the read of it took", ends("2026-12-20T00:00:00Z", "2026-12-20T06:00:00Z", "2026-12-20T00:01:00Z").startsWith("0 ") && ends("2026-12-20T00:00:00Z", "2026-12-20T00:02:00Z").startsWith("0 "));
check("   one that ends some minutes short of then is one", ends("2026-12-20T00:00:00Z", "2026-12-20T00:02:01Z").startsWith("1 ") && ends("2026-12-20T00:00:00Z", "2027-01-01T00:00:00Z", "2026-12-20T00:01:00Z").startsWith("1 "), ends("2026-12-20T00:00:00Z", "2026-12-20T00:02:01Z"));
check("who is asked in the open is said, one or both", back({}, grant(), { endpoints: ["http://a.example"] }).notes[0].startsWith("a.example was asked over plain http") && back({}, grant(), { endpoints: ["http://a.example", "http://b.example"] }).notes[0].startsWith("a.example and b.example were asked"));
check("a proof is handed on where there is one", JSON.stringify(back({ proof: { a: 1 } }).proof) === '{"a":1}');

// ---- what each movement's reads must say ---------------------------------------------------------------------------------------------------------------------------
const books = (m: Partial<Movement>[], balances: Review["balances"] = []) => checkBooks(m.map(x => move(x)), balances, { from: Date.parse(DEC.from), until: Date.parse(DEC.until), outside: () => "" }), bal = (opening: string, closing: string) => [{ account: A, asset: USD, opening, closing }];
const ONE_READ = "ONE READ ONLY: the network gives one";
for (const [what, m, why] of [
    ["two reads that are said to agree and are of other amounts", { reads: [read("10"), read("9", "b")] }, 'says "two reads agree" but its reads give'], ["   or of another amount than it has", { reads: [read("9"), read("9", "b")] }, 'says "two reads agree" but its reads give'], ["   or are three, of which one is of another", { reads: [read("10"), read("10", "b"), read("9", "c")] }, 'says "two reads agree" but its reads give'], ["   or are one", { reads: [read("10")] }, 'says "two reads agree" but its reads give'],
    ["   or are of one source, which is not said", { reads: [read("10"), read("10")] }, 'but its reads give "two reads agree (one source)"'], ["a total that is said to agree, with no read of the amount beside it", { checks: "one read, and the total agrees", reads: [read("10", "a", { of: "total" }), read("10", "b", { of: "total" })] }, "but its reads give"],
    ["one read, and none is there", { checks: ONE_READ, reads: [] }, "says one read but carries 0 reads, or a read of another amount"], ["   or is of another amount", { checks: ONE_READ, reads: [read("9")] }, "says one read but carries 1 reads"], ["   or are two", { checks: ONE_READ, reads: [read("10"), read("10", "b")] }, "says one read but carries 2 reads"], ["   or are one and a total", { checks: ONE_READ, reads: [read("10"), read("10", "b", { of: "total" })] }, "says one read but carries 2 reads"],
    ["   or are totals, one of them of another amount", { checks: ONE_READ, reads: [read("10", "a", { of: "total" }), read("9", "b", { of: "total" })] }, "says one read but carries 2 reads"],
    ["a movement that says it is an opening balance", { checks: "opening balance" }, 'is not an opening record but says "opening balance"'], ["an opening balance that says it is something else", { movement: "opening" }, 'is an opening balance but its checks say "two reads agree"'],
] as [string, Partial<Movement>, string][]) await is(`${what.startsWith("   ") ? "   refused where they" + what.slice(5) : `refused: ${what}`}`, () => books([m]), new RegExp(`^contract-broken: movement 1 \\(0x5\\) .*${why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
await is("taken: one read, and any number of totals", async () => { for (const reads of [[read("10")], [read("10", "a", { of: "total" })], [read("10", "a", { of: "total" }), read("10", "b", { of: "total" })]]) books([{ checks: ONE_READ, reads }]); }, "taken");
await is("a movement with no transaction is named by what it is, and by its number", () => books([{}, { transaction: "", amount: "-10", balance_after: "" }]), /^contract-broken: movement 2 \(received\) is "received" and its amount is -10/);
check("what was held at the beginning is in no sum of what moved", !books([{ movement: "opening", checks: "opening balance", amount: "7", reads: [] }, { balance_after: "17" }], bal("7", "17")).length, books([{ movement: "opening", checks: "opening balance", amount: "7", reads: [] }, { balance_after: "17" }], bal("7", "17")));
await is("   also where only the one after a movement has them", () => books([{ balance_after: "10.001" }], bal("0", "10")), /^contract-broken: .*says the balance after it is 10\.001; the movements make it 10/);
check("a balance with more decimals than any amount is still compared exactly", books([{ balance_after: "10.001" }], bal("0.001", "10.001")).length === 0 && /^contract-broken: .*says the balance after it is 10\.002; the movements make it 10\.001/.test(await says(() => books([{ balance_after: "10.002" }], bal("0.001", "10.001")))));

// ---- what may not be in it ------------------------------------------------------------------------------------------------------------------------------------------
const leaks = async (material: string, said: string, log = "", g = {}) => { const f = join(tmp, `m-${n++}`); writeFileSync(f, material); const own = grant({ material: { kind: "a key", fingerprint: "sha256:" + createHash("sha256").update(material).digest("hex"), held_by: "x" }, ...g });
    return /^contract-broken: the one adapter wrote some of the material/.test(await says(() => back({ notes: [said] }, own, { material: f }, { log }))); };
const H = "c0ffee".repeat(10) + "abcd", D = "98765432109876543210987654321098765432", ADDRESS = "12ab".repeat(10);
check("the key in what it says, or in its log, is found: as it is, in capitals, with 0x", await leaks(H, `x ${H} y`) && await leaks(H, "x", H.toUpperCase()) && await leaks(`0x${H}`, H) && !await leaks(H, "nothing of it"));
check("   in hex where it was given as a number, and as a number where it was hex", await leaks(D, BigInt(D).toString(16)) && await leaks(H, BigInt(`0x${H}`).toString()) && await leaks(D, D));
check("   as a list of bytes, however it is spaced", await leaks(`[${"1, 2,".repeat(9)} 3]`, `[${"1,2,".repeat(9)}3]`) && await leaks(`[${"1,2,".repeat(9)}3]`, `[${"1 , 2 ,".repeat(9)} 3]`));
check("an address in the material is no secret, nor a run of zeros, nor what the grant says itself", !await leaks(`${H} ${ADDRESS}`, ADDRESS) && !await leaks(`${H} ${"0".repeat(64)}`, "0".repeat(64)) && !await leaks(`${H} ${A}`, A));
check("   and a word of letters that is no number is looked for as it is", await leaks("zyxw".repeat(10), "zyxw".repeat(10)) && !await leaks("zyxw".repeat(10), "zyxw".repeat(7)));

// ---- how two reads of the same differ ---------------------------------------------------------------------------------------------------------------------------------
const of = (movements: Partial<Movement>[], balances = bal("0", "10")) => ({ movements: movements.map(x => move(x)), balances }), apart = (a: ReturnType<typeof of>, b: ReturnType<typeof of>) => { const d = differences(a, b); return [d.wrong, d.hidden, d.balances, d.unproven].map(x => x.length).join(); }, two = [{}, { transaction: "0x6", amount: "5", balance_after: "15" }];
check("two that are the same do not, however an address is written", apart(of(two), of(two)) === "0,0,0,0" && apart(of([{ party: "0xB0B", account: A.toUpperCase().replace("EIP155", "eip155").replace("0X", "0x"), transaction: "0xAB" }]), of([{ transaction: "0xab" }])) === "0,0,0,0", apart(of(two), of(two)));
check("   where names have capitals of their own they do", apart(of([{ party: "Bob" }]), of([{ party: "bob" }])) === "1,0,0,0");
check("another balance after the same movement is wrong", apart(of([{ balance_after: "11" }]), of([{}])) === "1,0,0,0" && apart(of([{ balance_after: "10.00" }]), of([{}])) === "0,0,0,0" && apart(of([{ balance_after: "" }]), of([{}])) === "0,0,0,0" && apart(of([{}]), of([{ balance_after: "" }])) === "0,0,0,0", [apart(of([{ balance_after: "11" }]), of([{}])), apart(of([{ balance_after: "" }]), of([{}]))]);
check("a balance that began, or ended, elsewhere is", apart(of([{}], bal("1", "10")), of([{}])) === "0,0,1,0" && apart(of([{}], bal("0", "11")), of([{}])) === "0,0,1,0" && apart(of([{}], bal("0.0", "10.00")), of([{}])) === "0,0,0,0");
check("a movement of one transaction is set beside the one like it there, and not beside another", apart(of([{ amount: "10" }, { movement: "paid", amount: "-3", balance_after: "7" }]), of([{ movement: "paid", amount: "-4", balance_after: "7" }, { amount: "10" }])) === "1,0,0,0", differences(of([{ amount: "10" }, { movement: "paid", amount: "-3", balance_after: "7" }]), of([{ movement: "paid", amount: "-4", balance_after: "7" }, { amount: "10" }])));

{
    const one = differences(of([{ transaction: "0x5" }]), of([{ transaction: "0x6" }])); check("   one of another transaction is another movement: shown and not there, there and not shown", one.wrong.length === 1 && one.wrong[0].endsWith("and the network has no such movement") && one.hidden.length === 1, one);
    const fine = differences(of([{}], bal("0.00000000000000000000000000000000000001", "10")), of([{}])); check("   balances are compared to the last decimal there can be", fine.balances.length === 1, fine);
}

// ---- a read cut to what someone may see --------------------------------------------------------------------------------------------------------------------------------
{
    const DISAGREE = "TWO READS DISAGREE: transfer says 10, balance step says 9", apart = (account: string, transaction: string) => move({ account, transaction, checks: DISAGREE, reads: [read("10"), read("9", "b", { what: "balance step" })], balance_after: "" });
    const whole = back({ movements: [apart(A, "0xa"), apart(B, "0xb"), move({ asset: EUR, transaction: "0xe" })], balances: [A, B].map(account => ({ account, asset: USD, opening: "0", closing: "10" })), problems: ["one account could not be read"] }, every()), scope = { from: DEC.from, until: DEC.until };
    const one = cutTo(whole, { ...scope, account: A }, true), dollars = cutTo(whole, { ...scope, assets: [USD] }, false), all = cutTo(whole, scope, false);
    check("one account's movements and balances, and no other's", one.movements.map(m => m.transaction).join() === "0xa,0xe" && one.balances.length === 1 && one.balances[0].account === A, one);
    check("   one asset's", dollars.movements.map(m => m.transaction).join() === "0xa,0xb" && dollars.balances.length === 2 && all.movements.length === 3, dollars.movements);
    check("   with what is wrong with them, and with the read, and not what is wrong with another's", whole.problems.filter(p => p.includes("DISAGREE")).length === 2 && one.problems.filter(p => p.includes("DISAGREE")).length === 1 && one.problems.includes("one account could not be read") && one.problems.length === 2 && all.problems.length === 3, [whole.problems, one.problems]);
    const notes = (n: number) => cutTo({ ...whole, notes: Array(n).fill("read another's") }, { ...scope, account: A }, true).notes.join(), why = "the read was wider than this view, and";
    check("   its notes are held back where it was wider, and said to be", notes(0) === "" && notes(1) === `1 of the read's notes is held back: ${why} it may name what is outside it` && notes(2) === `2 of the read's notes are held back: ${why} they may name what is outside it` && cutTo({ ...whole, notes: ["x"] }, scope, false).notes.join() === "x", [notes(0), notes(1), notes(2)]);
    const out = outsideOf({ account: A, assets: [USD] }); check("what is outside is said to be, and why", out({ account: A.toUpperCase().replace("EIP155", "eip155").replace("0X", "0x"), asset: USD }) === "" && out({ account: B, asset: USD }) === `on ${B}, outside the scope's account` && out({ account: A, asset: EUR }) === `in ${EUR}, outside the scope's assets` && outsideOf({})({ account: B, asset: EUR }) === "");
}

// ---- what is written down ---------------------------------------------------------------------------------------------------------------------------------------------
{
    const dir = join(tmp, "books"), r = back({ movements: [move({ movement: "opening", checks: "opening balance", amount: "7" }), move({ balance_after: "17" })], balances: [{ account: A, asset: USD, opening: "7", closing: "17" }] }), receipt = writeRead(dir, ask(), ONE, r, NOW);
    check("what was held at the beginning is no movement, and is not counted as one", receipt.movements === 1 && JSON.parse(readFileSync(join(dir, "read.json"), "utf8")).movements === 1, receipt);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
