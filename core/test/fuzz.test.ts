/* What comes from outside, damaged at random: an adapter's answer, the files of a read, a holder's log, a kept history, an invoice, the
   owner's names and plan, a grant. Whatever is done to it, it is refused in this library's own words, or the books say what is wrong,
   or nothing that matters has changed; never a crash, and never another amount without a word.
       npx tsx test/fuzz.test.ts [times] [seed] */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterError, type ReadRequest } from "../adapter.js";
import { BooksError, camt053, journalCsv, matchPlan, ofx, parseNames, parsePlan, statements } from "../books.js";
import { DoorError, LIBRARY, findAdapters, prepare, readBack, review, sync, valid, writeRead, type Ran, type Review } from "../door.js";
import { contractLogs, type LogSource } from "../history.js";
import { HolderError, readLog } from "../holder.js";
import { checkRequest, matchRequests, signRequest, type PaymentRequest } from "../requests.js";
import { rawUnits, units, type Movement } from "../spec.js";
import { END, START, book, iso, month, random } from "./made-up.js";

const TIMES = Number(process.argv[2] ?? 4000), SEED = Number(process.argv[3] ?? 20261220), rng = random(SEED), { int, pick, chance } = rng, tmp = mkdtempSync(join(tmpdir(), "cbooks-fuzz-"));
const tally = new Map<string, { refused: number; said: number; same: number; wrong: string[] }>();
type Outcome = "refused" | "said" | "same";
/** One damaged input: what came of it, or that it went wrong, with what it was. */
async function once(what: string, run: () => Outcome | string | Promise<Outcome | string>, was: () => string): Promise<void> {
    const t = tally.get(what) ?? { refused: 0, said: 0, same: 0, wrong: [] }; tally.set(what, t);
    let r: string; try { r = await run(); } catch (e) { r = [DoorError, HolderError, BooksError, AdapterError].some(k => e instanceof k) ? "refused" : `a crash, ${(e as Error).stack?.split("\n").slice(0, 3).join(" | ")}`; }
    if (r === "refused" || r === "said" || r === "same") t[r]++; else t.wrong.push(`${r} [${was().slice(0, 300)}]`);
}

const ODD: (() => unknown)[] = [() => null, () => "", () => 0, () => -1, () => 1e308, () => NaN, () => true, () => [], () => ({}), () => "0x", () => "-0", () => "1e3", () => "١٢٣", () => " 1", () => "1.", () => ".5", () => "+5", () => "0".repeat(5000), () => "9".repeat(5000), () => "\u0000",
    () => "2026-13-45T99:99:99Z", () => "2026-12-05T00:00:00+14:00", () => "-99999999-01-01", () => [[[[[[]]]]]], () => ({ __proto__: null, constructor: 1 }), () => "__proto__", () => "constructor", () => "\ud800"];
/** A value with one thing in it changed: a field taken out, put in, made something else, or swapped with another; or a figure changed a little. */
function damaged<T>(value: T): { value: T; path: string } {
    const copy = JSON.parse(JSON.stringify(value)), places: { at: any; key: string | number; path: string }[] = [];
    const walk = (x: any, path: string) => { if (x && typeof x === "object") for (const key of Object.keys(x)) { places.push({ at: x, key, path: `${path}.${key}` }); walk(x[key], `${path}.${key}`); } };
    walk(copy, "");
    const { at, key, path } = pick(places), now = at[key], how = int(0, 6);
    if (how === 0) { if (Array.isArray(at)) at.splice(Number(key), 1); else delete at[key]; }
    else if (how === 1 && Array.isArray(at)) at.splice(Number(key), 0, JSON.parse(JSON.stringify(now)));
    else if (how === 2 && !Array.isArray(at)) at[pick(["extra", "__proto__x", "constructor", "amount", "asset"])] = pick(ODD)();
    else if (how === 3) at[key] = JSON.parse(JSON.stringify(pick(places).at[pick(places).key] ?? null));
    else if (how <= 5 && typeof now === "string" && now) { const i = int(0, now.length - 1); at[key] = now.slice(0, i) + (/\d/.test(now[i]) ? String((Number(now[i]) + int(1, 9)) % 10) : pick(["", "x", "-", " ", "\n"])) + now.slice(i + 1); }
    else at[key] = pick(ODD)();
    return { value: copy, path };
}
/** Bytes with something done to them: one changed, some taken out, some there twice, or the end cut off. */
function bitten(b: Buffer): Buffer {
    const at = int(0, b.length - 1), to = Math.min(b.length, at + int(1, 40));
    return pick([() => { const c = Buffer.from(b); c[at] ^= 1 << int(0, 7); return c; }, () => Buffer.concat([b.subarray(0, at), b.subarray(to)]), () => Buffer.concat([b.subarray(0, to), b.subarray(at)]), () => b.subarray(0, at), () => Buffer.concat([b.subarray(0, at), Buffer.from(pick(["\n", "\u0000", "{", "\"", ","])), b.subarray(at)])])();
}
const all = (x: unknown) => JSON.stringify(x);

// ---- an adapter's answer, and the files of a read ----------------------------------------------------------------------------
const adapters = findAdapters([LIBRARY]), adapter = adapters.find(a => a.manifest.name === "zama") ?? adapters[0], method = Object.keys(adapter.manifest.methods)[0], covered = { from: iso(START), until: iso(END) };
const money = (r: Pick<Review, "movements" | "balances">) => all([r.movements.filter(m => !/^-?0+(\.0+)?$/.test(m.amount)).map(m => [m.account.toLowerCase(), m.asset.toLowerCase(), m.movement, m.amount, m.checks]), r.balances.map(b => [b.account.toLowerCase(), b.asset.toLowerCase(), plain(b.opening), plain(b.closing)])]), plain = (a: string) => rawUnits(a, 38).toString();
for (let k = 0; k < TIMES; k++) {
    const m = month(rng); if (!m.moves.length) continue;
    const r = await book(m), account = m.account, balances = [{ account, asset: m.asset, opening: r.movements[0] && sum(r.movements, -1), closing: sum(r.movements, 1) }];
    const request = { version: "read-request/0", action: "read", material: null, grant: { id: "g", method, account, assets: [m.asset] }, period: covered, endpoints: [], settings: {} } as unknown as ReadRequest;
    const answer = { version: "read-result/0", adapter: { name: adapter.manifest.name, release: adapter.manifest.release }, movements: r.movements.map(x => ({ ...x, family: adapter.manifest.family })), balances, covered };
    const ran = (result: unknown): Ran => ({ result: result as Record<string, unknown>, exit: 0, log: "", began: Date.now() }), sound = review(ran(answer), request, adapter);
    if (k === 0 && sound.problems.length) { console.log(`FAIL  the answer to be damaged is not sound: ${sound.problems[0]}`); process.exit(1); }
    const d = damaged(answer);
    await once("an adapter's answer", () => { const x = review(ran(d.value), request, adapter); if (x.problems.length) return "said"; return money(x) === money(sound) || /\.balances$|\.balances\.0$/.test(d.path) || (d.path === ".movements" && plain(balances[0].opening) === plain(balances[0].closing)) ? "same" : `other money, and not a word, after ${d.path}`; }, () => d.path);

    if (k % 8) continue;
    const dir = join(tmp, "read"); writeRead(dir, request, adapter, sound);
    const file = pick(["read.json", "movements.json", "balances.json"]), was = readFileSync(join(dir, file)), bad = bitten(was), before = all(readBack(dir).movements);
    writeFileSync(join(dir, file), bad);
    await once("a file of a read", () => { const x = readBack(dir); return all(x.movements) === before && all(x.balances) === all(balances) ? "same" : `other books out of a changed ${file}`; }, () => file);
}

// ---- what this test once found, by name --------------------------------------------------------------------------------------------------
{
    const named = (what: string, run: () => unknown, says: RegExp) => once(`found once: ${what}`, () => { try { run(); } catch (e) { return e instanceof DoorError && says.test(e.message) ? "refused" : `refused in other words: ${(e as Error).message}`; } return "it was taken"; }, () => what);
    const m = { version: "movement/2", network: "eip155:1", rail: "r", family: adapter.manifest.family, account: "eip155:1:0x00000000000000000000000000000000000000a1", asset: "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", grant: "g", time_utc: "2026-12-02T00:00:00Z", block: "1", transaction: "0x1", visibility: "private", party: "", matched: "-", balance_after: "" };
    const request = { version: "read-request/0", action: "read", material: null, grant: { id: "g", method, account: m.account, assets: [m.asset] }, period: covered, endpoints: [], settings: {} } as unknown as ReadRequest, SIDES = ["1", "2"];
    const answers = (movement: string, amount: string, opening: string, closing: string) => () => review({ result: { version: "read-result/0", adapter: { name: adapter.manifest.name, release: adapter.manifest.release }, covered, balances: [{ account: m.account, asset: m.asset, opening, closing }],
        movements: [{ ...m, movement, amount, checks: "two reads agree", reads: SIDES.map(source => ({ what: source, how: "made up", source, amount })) }] }, exit: 0, log: "", began: Date.now() }, request, adapter);
    if (answers("received", "5", "5", "10")().problems.length || answers("fee", "-5", "10", "5")().problems.length) console.log("FAIL  a sound answer has a problem");
    for (const [kind, amount] of [["received", "-5"], ["funded", "-5"], ["public to private", "-0.5"], ["from own account", "-5"], ["paid", "5"], ["fee", "0.05"], ["private to public", "5"], ["to own account", "5"]]) await named(`"${kind}" of ${amount}`, answers(kind, amount, "10", amount.startsWith("-") ? "5" : "15"), /money in is positive, and money out negative/);
    await named("a balance below zero", answers("paid", "-10", "5", "-5"), /\/balances\/0\/closing must match pattern/);
    await named("an amount with a zero before it", answers("received", "05", "5", "10"), /must match pattern/);
    const asked = (...endpoints: string[]) => review({ result: { version: "read-result/0", adapter: { name: adapter.manifest.name, release: adapter.manifest.release }, covered, movements: [], balances: [] }, exit: 0, log: "", began: Date.now() }, { ...request, endpoints }, adapter).notes.join();
    await once("an endpoint asked in the open is named, and one of one's own is not", () => asked("http://node.example/KEY", "https://b.example") === "node.example was asked over plain http: whoever is between can see which account is read, and change the answers" && ["https://node.example", "http://localhost:8545", "http://127.0.0.1:1", "http://10.0.0.5", "http://192.168.1.4:80", "http://172.20.0.1", "http://[::1]:8545", "http://node.internal", "not a url"].every(u => asked(u) === "") && asked("http://172.40.0.1") !== "" ? "said" : `said otherwise: ${asked("http://node.example/KEY", "https://b.example")}`, () => "");
    const dir = join(tmp, "named"), r = answers("received", "5", "5", "10")(), file = join(dir, "read.json"), kept = () => { writeRead(dir, request, adapter, r); return readFileSync(file, "utf8"); };
    await named("a receipt cut short", () => { writeFileSync(file, kept().slice(0, 200)); readBack(dir); }, /read\.json is not JSON, or is damaged/);
    await named("a receipt that does not name the balances beside it", () => { const x = JSON.parse(kept()); delete x.files["balances.json"]; writeFileSync(file, JSON.stringify(x)); readBack(dir); }, /balances\.json in .* that its receipt, read\.json, does not name/);
    await named("a receipt that names some other file", () => { writeFileSync(file, kept().replace('"balances.json"', '"balance.json"')); readBack(dir); }, /does not follow the specification/);
}
/** The balance at one end of a month, from the movements' own. */
function sum(movements: Movement[], end: 1 | -1): string { if (end === 1) return movements.at(-1)!.balance_after; const a = movements[0], d = (a.balance_after.split(".")[1] ?? "").length, n = (x: string) => BigInt(x.replace(".", "")), o = (n(a.balance_after) - n(a.amount)).toString().padStart(d + 1, "0"); return d ? `${o.slice(0, -d)}.${o.slice(-d)}` : o; }

// ---- a grant, and what is asked of it --------------------------------------------------------------------------------------------
const key = Buffer.from("the material of these grants"), fingerprint = `sha256:${createHash("sha256").update(key).digest("hex")}`, NOW = new Date("2027-01-01T00:00:00Z");
const ask = (grant: unknown) => prepare({ action: "read", grant, material: (grant as { material?: unknown } | null)?.material ? key : null, endpoints: ["https://one.example"], settings: (grant as { method?: string } | null)?.method === "tempo-zone-reader" ? { tempo_chain: "1" } : {}, now: NOW }, adapters);
const examples = ["zama-delegation.json", "solana-owner-keys.json", "aleo-view-key.json", "tempo-zone-reader.json"].map(f => JSON.parse(readFileSync(join(LIBRARY, "spec/examples", f), "utf8")))
    .map(g => ({ ...g, ...(g.material ? { material: { ...g.material, fingerprint } } : {}) }));
for (const g of examples) ask(g);                                        // each is good as it is
for (let k = 0; k < TIMES; k++) {
    const d = damaged(pick(examples));
    await once("a grant", () => { const { request: r } = ask(d.value); return Date.parse(r.period.from) >= Date.parse(r.grant.from) && (!r.grant.until || Date.parse(r.period.until) <= Date.parse(r.grant.until)) ? "same" : "more was asked than the grant gives"; }, () => `${d.path} ${all(d.value)}`);
}

{
    // an adapter that asks one endpoint is given one: the second would not be asked, and nothing would say so
    const two = ["https://one.example", "https://two.example"], single = adapters.map(a => ({ ...a, manifest: { ...a.manifest, endpoints: 1 } })), says = async (run: () => unknown) => { try { await run(); return "taken"; } catch (e) { return (e as Error).message; } };
    const read = (endpoints: string[], from: typeof adapters) => says(() => prepare({ action: "read", grant: examples[0], material: key, endpoints, settings: {}, now: NOW }, from)), name = adapters.find(a => examples[0].method in a.manifest.methods)!.manifest.name, WHY = (n: string) => `the ${n} adapter asks one endpoint, and would not ask the second: give it one`;
    const got = [await read(two, adapters), await read(two.slice(1), single), await read(two, single), await says(() => sync({ method: "hinkal-nullifying-key", network: "eip155:5042002", endpoints: two }, join(tmp, "one"), single)), adapters.filter(a => a.manifest.endpoints === 1).map(a => a.manifest.name).sort().join()];
    await once("a second endpoint that would not be asked is refused, and by whom", () => all(got) === all(["taken", "taken", WHY(name), WHY("hinkal"), "canton,magicblock"]) ? "refused" : `it came to ${all(got)}`, () => "");
}

// ---- a holder's log: nothing in it can change but its last line, which nothing follows (a view that was handed out holds that one) ----------
{
    const dir = join(tmp, "holder"), sha = (t: string) => `sha256:${createHash("sha256").update(t).digest("hex")}`; mkdirSync(dir, { recursive: true });
    const lines = [all({ version: "access-log/0", holder: "h", name: "Acme", signer: "s", at: covered.from })];
    for (let n = 1; n <= 40; n++) lines.push(all({ n, at: covered.from, before: sha(lines.at(-1)!), did: "withdrawn", access: `a${n}`, why: pick(["", "Zoë", "x".repeat(200)]) }));
    const was = Buffer.from(lines.join("\n") + "\n"), whole = (writeFileSync(join(dir, "log.jsonl"), was), readLog(dir).entries.map(all)), file = join(dir, "log.jsonl");
    for (let k = 0; k < TIMES; k++) {
        const bad = bitten(was); writeFileSync(file, bad);
        await once("a holder's log", () => { const x = readLog(dir).entries.map(all); return x.every((e, i) => e === whole[i]) ? "same" : x.every((e, i) => e === whole[i] || i === x.length - 1) ? "said" : "entries that were never written"; }, () => `${was.length} bytes to ${bad.length}`);
    }
}

// ---- a kept history: whatever is done to the file, what is read is what the network has ------------------------------------------------
{
    const hash = (n: number) => `0x${createHash("sha256").update(String(n)).digest("hex")}`, TIP = 2000, block = (n: number) => ({ number: n, hash: hash(n), timestamp: BigInt(START + n * 12) });
    const logs = Array.from({ length: 400 }, () => int(0, TIP)).sort((a, b) => a - b).map((blockNumber, index) => ({ blockNumber, index, transactionHash: hash(index), topics: [hash(1)], data: "0x" + "ab".repeat(int(0, 60)) }));
    const chain = { getBlockNumber: async () => TIP, getBlock: async (n: number | "finalized" | "latest") => block(n === "finalized" ? TIP - 64 : n === "latest" ? TIP : n), getLogs: async (f: { fromBlock: number; toBlock: number }) => logs.filter(l => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock) };
    const read = (state: string, last = TIP) => contractLogs(chain as unknown as LogSource, { network: "eip155:1", contract: "0xc1", begins: async () => ({ block: 0, whole: true }), span: 10, last, state });
    const state = join(tmp, "history"), truth = all(logs), write = process.stderr.write; process.stderr.write = (() => true) as typeof write;
    await read(state, 900); await read(state, 1500); if (all(await read(state)) !== truth) { console.log("FAIL  the history to be damaged is not sound"); process.exit(1); }
    const file = join(state, "history-eip155_1-0xc1.jsonl"), was = readFileSync(file);
    for (let k = 0; k < TIMES / 8; k++) {
        writeFileSync(file, bitten(was));
        await once("a kept history", async () => all(await read(state)) === truth ? "same" : "other events than the network's", () => "");
    }
    process.stderr.write = write;
}

// ---- an invoice, signed and then changed ----------------------------------------------------------------------------------------------
{
    const { request, signer } = signRequest({ version: "payment-request/0", id: "INV-7", account: "eip155:1:0x00000000000000000000000000000000000000a1", asset: "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", amount: "2500.00", unit: "USDC", payee: "Zoë & sons", issued_at: covered.from, to: "0x00000000000000000000000000000000000000a1", carry: { in: "note", value: "INV-7" } } as PaymentRequest, join(tmp, "keys"));
    const text = JSON.stringify(request, null, 2) + "\n", same = (a: string) => { try { return all(sorted(JSON.parse(a))) === all(sorted(request)); } catch { return false; } };
    const passes = (t: string) => checkRequest(t, valid<PaymentRequest>("paymentRequest", parsed(t), "the request"), signer).checks.every(c => c.ok);
    if (!passes(text)) { console.log("FAIL  the invoice to be changed does not pass as it was signed"); process.exit(1); }
    const last = request.signature!.value.at(-3)!, next = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", again = request.signature!.value.slice(0, -3) + next[next.indexOf(last) + 1] + "==";
    await once("found once: the same signature, written another way", () => Buffer.from(again, "base64").equals(Buffer.from(request.signature!.value, "base64")) && !passes(JSON.stringify({ ...request, signature: { ...request.signature, value: again } }, null, 2)) ? "said" : "it passed, or is another", () => again);
    for (let k = 0; k < TIMES; k++) {
        const bad = chance(0.5) ? bitten(Buffer.from(text)).toString("utf8") : JSON.stringify(damaged(request).value, null, 2);
        await once("a signed invoice", () => !passes(bad) ? "said" : same(bad) ? "same" : "a changed invoice passed", () => bad);
    }
}
function parsed(text: string): unknown { try { return JSON.parse(text); } catch { throw new DoorError("request-invalid", "not JSON"); } }
function sorted(x: unknown): unknown { return x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : x; }

// ---- the owner's names and plan, and what a stranger wrote on a payment ------------------------------------------------------------------
for (let k = 0; k < TIMES; k++) {
    const m = month(rng, true), r = await book(m), names = bitten(Buffer.from("alice 0xAlice\nbob & sons 0xBob   # a customer\n")).toString("utf8"), plan = bitten(Buffer.from("pay alice 2500.00\nreceive bob & sons 12.5\n")).toString("utf8");
    await once("names and a plan", () => { const x = matchPlan(r.movements, parseNames(names), parsePlan(plan)); return x.movements.length === r.movements.length && x.movements.every((y, i) => y.amount === r.movements[i].amount) ? "same" : "the plan changed the money"; }, () => `${names} | ${plan}`);
    const note = Array.from({ length: int(0, 30) }, () => String.fromCharCode(pick([int(0, 127), int(0, 0xffff), 0x41, 0x2d]))).join(""), movements = r.movements.map(x => ({ ...x, reference: chance(0.5) ? note : `INV-1 ${note}`, party: note }));
    await once("what a stranger wrote", () => {
        const x = matchRequests(movements, [{ version: "payment-request/0", id: "INV-1", account: m.account, asset: m.asset, amount: "5", issued_at: covered.from, to: m.account, carry: { in: "note", value: "INV-1" } } as PaymentRequest], covered.until);
        if (x.movements.some((y, i) => y.amount !== movements[i].amount)) return "a note changed the money";
        const list = statements(x.movements, [{ account: m.account, asset: m.asset, opening: units(r.opening!, m.decimals), closing: units(r.closing!, m.decimals) }], covered, { currency: "USD", round: 2 }), files = [camt053(list, { covered, madeAt: covered.until }), ofx(list, { covered, madeAt: covered.until })];
        journalCsv(x.movements);
        // XML 1.0 has no place for most control characters, for half a pair, or for U+FFFE: a file with one in it does not open
        return files.some(f => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(f)) ? "a file that no program opens" : files.some(f => (f.match(/<\/?[A-Za-z]/g) ?? []).length !== (files === undefined ? 0 : (f.match(/<\/?[A-Za-z][A-Za-z0-9.]*( [^<>]*)?\/?>/g) ?? []).length)) ? "a tag that is not whole" : "same";
    }, () => all(note));
}

for (const [what, t] of tally) console.log(`${t.wrong.length ? "FAIL" : "PASS"}  ${what}: refused ${t.refused} times, said ${t.said}, the same money ${t.same}${t.wrong.length ? `; WRONG ${t.wrong.length}, the first: ${t.wrong[0]}` : ""}`);
const bad = [...tally.values()].filter(t => t.wrong.length).length;
console.log(`${tally.size - bad} passed, ${bad} failed; ${TIMES} of each from seed ${SEED}`);
process.exit(bad ? 1 : 0);
