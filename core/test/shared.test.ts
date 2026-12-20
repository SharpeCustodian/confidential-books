/* What the adapters share, tested against a chain made up here: paging logs past an endpoint's caps and rate limits, public
   history kept between runs, the account's statement, and failures worded without keys.  npx tsx test/shared.test.ts */
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Opened, TRANSFER, readConfidential, type Service } from "../erc7984.js";
import { AdapterError, firstAtOrAfter, reason, type ReadRequest } from "../adapter.js";
import { Evm, endpoints } from "../endpoint.js";
import { spawn, spawnSync } from "node:child_process";
import { blocksFor, checkStatement, endOf, feesOf, finalAt, logsIn, statedRange } from "../evm.js";
import { letGo, still, take, whileHeld } from "../lock.js";
import { History, contractLogs, syncLogs, type LogSource, type PublicLog } from "../history.js";
import { bookMoves, cut, sidesOf, unpaid, type Move } from "../ledger.js";
import { statementText, type Grant, type Movement } from "../spec.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, detail: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(detail)}`}`); ok ? pass++ : fail++; };
const refused = async (what: string, run: () => Promise<unknown>, code: string, says: RegExp) => {
    const e = await run().then(() => null, e => e);
    check(what, e?.code === code && says.test(e.message), e?.message ?? "it was accepted");
};

// ---- a time, as a position ----
{
    let seed = 7; const any = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    const chain = (n: number, step: () => number | null) => { let t = 1_600_000_000; return Array.from({ length: n }, () => { const s = step(); if (s === null) return null; t += s; return Math.floor(t); }); };
    let wrong = 0;
    for (let i = 0; i < 3000; i++) {
        const n = 1 + Math.floor(any() * 12), lo = Math.floor(any() * n), times = chain(n, () => any() < 0.2 ? null : Math.floor(any() * 4)), t = 1_599_999_999 + Math.floor(any() * 26);
        const right = times.findIndex((x, k) => k >= lo && x !== null && x >= t), got = await firstAtOrAfter(t, lo, n - 1, async k => times[k]);
        // an empty slot just before the first block is as good an answer
        if (right < 0 ? got < n && times.slice(got).some(x => x !== null) : got > right || times.slice(got, right).some(x => x !== null)) wrong++;
    }
    check("the first block at or after a time, on 3,000 short chains with empty slots and blocks of one second", wrong === 0, wrong);
    for (const [what, step] of [["blocks every 12 seconds, some missed", () => any() < 0.05 ? 24 : 12], ["two blocks a second", () => 0.5], ["blocks 10 to 20 seconds apart", () => 10 + any() * 10]] as const) {
        const times = chain(1_000_000, step) as number[]; let asked = 0, off = 0;
        for (let i = 0; i < 50; i++) { const t = times[Math.floor(any() * times.length)] + (i % 2), n = await firstAtOrAfter(t, 0, times.length - 1, async k => { asked++; return times[k]; }); if (times[n] < t || times[n - 1] >= t) off++; }
        check(`among a million ${what}: found in ${(asked / 50).toFixed(1)} questions on average, where halving takes 20`, !off && asked / 50 < 10, { off, asked });
    }
}

// ---- one at a time ----
/** The races, which run in processes and folders of their own beside all that follows; RACE is how often each process takes the lock. */
const RACE = Number(process.env.RACE ?? 100), races: Promise<void>[] = [];
{
    const race = async (what: string, left?: (lock: string) => void) => {
        const dir = mkdtempSync(join(tmpdir(), "cbooks-lock-")); writeFileSync(join(dir, "number"), "0"); left?.(join(dir, "lock"));
        await Promise.all(Array.from({ length: 6 }, () => new Promise(done => spawn(process.execPath, ["--import", "tsx", "test/counts.ts", dir, String(RACE)], { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore" }).on("close", done))));
        const counted = readFileSync(join(dir, "number"), "utf8"); check(`six processes under one lock lose nothing of each other's, ${what}`, counted === String(6 * RACE) && readdirSync(dir).join() === "number", [counted, readdirSync(dir)]);
    };
    races.push(race("from the start"));
    races.push(race("with a dead process's lock in the way", lock => writeFileSync(lock, "999999")));
    const claim = (lock: string, of: string) => `${lock}.${createHash("sha256").update(of).digest("hex").slice(0, 16)}.over`;
    races.push(race("and with one in the way that another, dead too, had begun to take away", lock => { writeFileSync(lock, "999999 a"); writeFileSync(claim(lock, "999999 a"), "999998 b"); writeFileSync(claim(lock, "999998 b"), "999997 c"); }));
    const dir = mkdtempSync(join(tmpdir(), "cbooks-lock-")), lock = join(dir, "lock"), old = (f: string) => utimesSync(f, 1, 1);
    writeFileSync(lock, ""); check("a lock with no name in it yet is someone's, who is about to write it", take(lock) === null);
    old(lock); check("and no one's, where nobody ever did", take(lock) === lock);
    writeFileSync(lock, "999998"); letGo(lock); check("a lock that another has taken since is not let go by the one before", readFileSync(lock, "utf8") === "999998");
    writeFileSync(claim(lock, "999998"), `${process.ppid} a`); check("a dead lock that a living process is taking away is left to it", take(lock) === null && readFileSync(lock, "utf8") === "999998");
    unlinkSync(claim(lock, "999998")); check("   and taken once it is not", take(lock) === lock && still(lock) && readdirSync(dir).join() === "lock", readdirSync(dir));
    const began = Date.now(); writeFileSync(join(dir, "theirs"), `${process.ppid} a`); const tired = await whileHeld(join(dir, "theirs"), () => "done", 0.2).catch((e: Error) => e.message); check("one that waits for a lock does not wait for ever", tired === `another process has held ${join(dir, "theirs")} for 0.2 seconds`, tired); check("   but for as long as it was told", Date.now() - began >= 200 && Date.now() - began < 10_000, Date.now() - began);
    check("   and does what it waited for once the lock is free, which it then lets go", (setTimeout(unlinkSync, 100, join(dir, "theirs")), await whileHeld(join(dir, "theirs"), () => "done", 5)) === "done" && !existsSync(join(dir, "theirs")));
    const ended = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import { take } from ${JSON.stringify(new URL("../lock.ts", import.meta.url).href)}; import { existsSync } from "node:fs"; const at = ${JSON.stringify(join(dir, "ending"))}; take(at); console.log(existsSync(at));`], { encoding: "utf8" });
    check("a process that ends lets go of what it held", ended.stdout === "true\n" && !existsSync(join(dir, "ending")), [ended.stdout, ended.stderr.slice(0, 300)]);
    writeFileSync(lock, "999997 b"); check("one that slept, and woke to find it another's, knows", !still(lock));
}

// ---- paging ----
{
    const asked: number[] = [];
    const capped = async (from: number, to: number) => { asked.push(to - from + 1); if (to - from + 1 > 1000) throw new Error("eth_getLogs is limited to a 1,000 block range"); return Array.from({ length: to - from + 1 }, (_, i) => from + i); };
    const all = await logsIn(capped, 5, 20_004);
    check("a range cap: every block once, in order", all.length === 20_000 && all.every((n, i) => n === i + 5), all.length);
    check("a range cap: few refused requests", asked.filter(n => n > 1000).length <= 8, asked);

    const crowded = async (from: number, to: number) => { if (from < 100 && to - from + 1 > 10) throw new Error("query returned more than 10000 results"); sizes.push(to - from + 1); return [from]; };
    const sizes: number[] = [];
    await logsIn(crowded, 0, 999_999, 10_000);
    check("a crowded stretch does not slow the rest: pages grow back", Math.max(...sizes) === 10_000 && sizes.length < 300, [sizes.length, Math.max(...sizes)]);

    let calls = 0; const same: number[] = [];
    await logsIn(async (from, to) => { same.push(to - from + 1); if (++calls === 3) throw new Error("429 Too Many Requests: rate limit exceeded"); return []; }, 0, 999, 100);
    check("a rate limit is waited out at the same page size", same.length === 11 && same.every(n => n === 100), same);
    for (const [says, takes] of [["eth_getLogs is limited to a 200 range", 200], ["query exceeds max block range 5,000", 5000], ["requested too many blocks from 0 to 20000, maximum is set to 2048", 2048], ["up to a 2K block range", 2000]] as [string, number][]) {
        const pages: number[] = [], n = 20_001, got = await logsIn(async (from, to) => { pages.push(to - from + 1); if (to - from + 1 > takes) throw new Error(says); return [from]; }, 0, n - 1);
        check(`the size an endpoint says it takes is taken at once, and no larger one is tried: "${says}"`, pages[0] === n && pages.slice(1).every(p => p <= takes) && got.length === Math.ceil(n / takes) && pages.length === got.length + 1, pages.slice(0, 5));
    }
    check("a number that counts something else is not one", [["query returned more than 10000 results", 20_001], ["block range too large; status 413", 20_001], ["ranges over 10000 blocks are not supported", 9_999]].every(([t, n]) => statedRange(new Error(t as string), n as number) === undefined) && statedRange(new Error("up to a 2K block range, or a cap of 10K logs in the response"), 20_001) === undefined);
    await refused("a block refused even alone fails the read", () => logsIn(async () => { throw new Error("response size exceeded"); }, 7, 7), "endpoint-failed", /block 7 even alone/);
    await refused("any other failure is the endpoint's", () => logsIn(async () => { throw new Error("method not found"); }, 7, 9), "endpoint-failed", /blocks 7 to 9.*method not found/);
}

// ---- history kept between runs ----
{
    const state = mkdtempSync(join(tmpdir(), "public-history-"));
    let ahead = 200, missing = 0, final: number | null = 900, salt = "a", fetched: [number, number][] = [], asked = 0;
    const log = (n: number): PublicLog => ({ blockNumber: n, index: 0, transactionHash: `0x${n}`, topics: ["0x01"], data: "0x" });
    const chain: LogSource = {
        getBlockNumber: async () => (final ?? 800) + ahead,
        getBlock: async n => { if (n === "finalized" && final === null) throw new Error("invalid block tag"); const number = n === "finalized" ? final! : n; if (missing && number >= missing) return null; return { number, hash: `0x${salt}${number}`, timestamp: number }; },
        getLogs: async ({ fromBlock, toBlock }) => { fetched.push([fromBlock, toBlock]); return Array.from({ length: toBlock - fromBlock + 1 }, (_, i) => log(fromBlock + i)).filter(l => l.blockNumber % 10 === 0); },
    };
    const of = { network: "eip155:1", contract: "0xPool", span: 50, begins: async () => { asked++; return { block: 100, whole: true }; } };
    const read = async (last: number, over = {}) => { fetched = []; return (await contractLogs(chain, { ...of, last, state, ...over })).map(l => l.blockNumber); };
    const want = (last: number) => JSON.stringify(Array.from({ length: Math.floor(last / 10) - 9 }, (_, i) => 100 + i * 10));
    const file = () => join(state, readdirSync(state).find(f => f.endsWith(".jsonl"))!), text = () => readFileSync(file(), "utf8");
    const from = () => Math.min(...fetched.map(f => f[0]));

    const unasked = { ...chain, getBlock: async () => { throw new Error("what is final is asked only where something is kept"); } };
    check("with no folder to keep it in, all of it is fetched each time", JSON.stringify((await contractLogs(unasked, { ...of, last: 1000 })).map(l => l.blockNumber)) === want(1000) && !readdirSync(state).length); asked = 0;
    check("the first read fetches it all", JSON.stringify(await read(1000)) === want(1000) && from() === 100);
    check("and keeps final blocks only", !text().includes('"blockNumber":910') && text().startsWith('{"version":"public-history/0","network":"eip155:1","source":"0xPool","first":100,"whole":true}'));
    final = 1100;
    check("the next fetches only what is new, the blocks not final before included", JSON.stringify(await read(1200)) === want(1200) && from() === 901, fetched);
    final = 950;
    check("an endpoint behind the one read before it: nothing is fetched, or listed, twice", JSON.stringify(await read(1150)) === want(1150) && from() === 1101, fetched);
    final = 1100;
    check("an earlier end takes it from the file alone", JSON.stringify(await read(500)) === want(500) && fetched.length === 0, fetched);
    check("where it begins is asked once, and then known", asked === 1, asked);
    appendFileSync(file(), JSON.stringify(log(1110)) + "\n" + '{"blockNumber":11');
    check("a run cut off in the writing: its lines after the last mark are dropped", JSON.stringify(await read(1200)) === want(1200) && from() === 1101, fetched);

    // kept up to date with no one reading
    final = 1300; fetched = [];
    const kept = await syncLogs(chain, { ...of, state });
    check("sync fetches what is new, and says how far it is", kept.added === 20 && kept.through === "1300" && from() === 1101 && kept.time === "1970-01-01T00:21:40Z", [kept, fetched]);
    check("sync again has nothing to do", (fetched = [], (await syncLogs(chain, { ...of, state })).added === 0 && fetched.length === 0), fetched);
    const still = text(), sleepy = final, quiet = { ...chain, getLogs: async () => [] };
    for (const [what, go] of [["run", () => syncLogs(quiet, { ...of, state })], ["read", () => contractLogs(quiet, { ...of, last: final!, state })]] as [string, () => Promise<unknown>][]) {
        for (final = 1301; final < 1310; final++) await go();
        check(`a ${what} that finds nothing moves the last mark, and nothing else of the file`, text().replace(/"through":1309,"hash":"0xa1309"/, '"through":1300,"hash":"0xa1300"') === still, [still.length, text().length, text().slice(-200)]);
        writeFileSync(file(), still); final = sleepy;
        check("and a read finds it there", JSON.stringify(await read(1300)) === want(1300) && fetched.length === 0, fetched);
    }

    writeFileSync(file(), text().split("\n").filter(l => !l.includes('"blockNumber":500')).join("\n"));
    fetched = []; await syncLogs(chain, { ...of, state });
    check("a log taken out of the middle: the end still holds for sync, and a read of it all finds the break and reads again", fetched.length === 0 && JSON.stringify(await read(1300)) === want(1300) && from() === 100, fetched);
    final = 1340; await syncLogs(chain, { ...of, state });
    writeFileSync(file(), text().replace('"blockNumber":1320', '"blockNumber":1321'));
    fetched = []; await syncLogs(chain, { ...of, state });
    check("one changed near the end is found by sync itself, which goes on from the last mark that holds", from() === 1301 && JSON.stringify(await read(1340)) === want(1340), fetched);
    salt = "b";
    check("a block that is no longer the network's: read again from the start", JSON.stringify(await read(1200)) === want(1200) && from() === 100, fetched);

    // one writer at a time
    const lock = file().replace(/jsonl$/, "lock"), before = text().length;
    writeFileSync(lock, String(process.ppid));
    final = 1400;
    check("while another process writes it, a read fetches the rest for itself and writes nothing", JSON.stringify(await read(1400)) === want(1400) && text().length === before && existsSync(lock), [text().length, before]);
    fetched = [];
    const theirs = await syncLogs(chain, { ...of, state });
    check("and sync leaves it to that one, saying how far it is", theirs.through === "1200" && theirs.added === 0 && fetched.length === 0 && text().length === before, [theirs, fetched]);
    utimesSync(lock, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    check("one that has written nothing for an hour no longer holds it", (await syncLogs(chain, { ...of, state })).through === "1400" && text().length > before && !existsSync(lock));
    writeFileSync(lock, String(process.pid));
    check("nor does an earlier process that had this one's id", (final = 1500, (await syncLogs(chain, { ...of, state })).through === "1500" && !existsSync(lock)));

    // in the middle of a long run, which writes what it has after every fifty pages: the lock is renewed then, and looked at first
    const far = mkdtempSync(join(tmpdir(), "public-history-")), held = join(far, basename(lock)), old = new Date(Date.now() - 3_000_000);
    const run = (to: number, each: (from: number) => void) => { final = to; return syncLogs({ ...chain, getLogs: async o => { each(o.fromBlock); return chain.getLogs(o); } }, { ...of, span: 10, state: far }); };
    const lines = (from: number, to: number) => readFileSync(held.replace(/lock$/, "jsonl"), "utf8").split("\n").filter(l => { const n = Number(/^{"blockNumber":(\d+)/.exec(l)?.[1]); return n > from && n <= to; }).length;
    let age = Infinity;
    await run(1000, from => { if (from < 590) utimesSync(held, old, old); else if (from > 610) age = Math.min(age, Date.now() - statSync(held).mtimeMs); });
    check("a long run is seen to be alive by what it writes", age < 60_000, age);
    await run(2000, from => { if (from === 1601) writeFileSync(held, "999999 another"); });
    check("one whose lock was taken from it writes no more, and leaves the lock to whoever has it", lines(1000, 1500) === 50 && lines(1500, 2000) === 0 && readFileSync(held, "utf8") === "999999 another", [lines(1000, 1500), lines(1500, 2000)]);
    // the later parts of one run find nothing: only their mark moves, from where the run itself had put it
    const thin = { ...of, span: 10, state: mkdtempSync(join(tmpdir(), "public-history-")) }; final = 2000;
    await syncLogs({ ...chain, getLogs: async o => (o.fromBlock > 600 ? [] : chain.getLogs(o)) }, thin);
    const back = await contractLogs({ ...chain, getLogs: async () => { throw new Error("asked again"); } }, { ...thin, last: 2000 }).then(all => all.map(l => l.blockNumber), e => (e as Error).message);
    check("a run whose later parts find nothing leaves a file that holds, and is not asked for again", JSON.stringify(back) === want(600), back);
    final = 1500; const opened = () => readdirSync("/dev/fd").length, files = opened(); for (let i = 0; i < 20; i++) { final = 1500; await read(1200); await run(3000 + i * 10, () => {}); }
    final = 1500; check("no file is left open behind a read, nor behind what is written", opened() <= files, [files, opened()]);

    // another's file under this one's name, as names that differ in a sign come to the same one
    for (const [what, was, is] of [["network", '"network":"eip155:1"', '"network":"eip155/1"'], ["contract", '"source":"0xPool"', '"source":"0xpool"'], ["version", "public-history/0", "public-history/1"]]) {
        writeFileSync(file(), text().replace(was, is)); fetched = []; await syncLogs(chain, { ...of, state });
        check(`a file of another ${what} is begun again, and nothing in it taken for this one's`, from() === 100 && text().includes(was) && !text().includes(is), [from(), text().slice(0, 120)]);
    }
    const foreign = text().replace('"network":"eip155:1"', '"network":"eip155/1"'); writeFileSync(file(), foreign); writeFileSync(lock, String(process.ppid));
    check("   and left as it is, while another process is writing it", JSON.stringify(await read(1500)) === want(1500) && text() === foreign && existsSync(lock));
    await refused("   where the beginning is refused too, and the lock stays the other's", () => syncLogs(chain, { ...of, state, begins: async () => { throw new AdapterError("endpoint-failed", "no beginning"); } }), "endpoint-failed", /^no beginning$/);
    check("   which it does", existsSync(lock)); unlinkSync(lock); await syncLogs(chain, { ...of, state });

    // a beginning someone chose
    const some = mkdtempSync(join(tmpdir(), "public-history-")), later = (block: number) => ({ state: some, begins: async () => ({ block, whole: false }) });
    check("begun at a later block, it holds from there", (await read(1000, later(700)))[0] === 700);
    check("which serves the same again", (await read(1000, later(700)))[0] === 700 && fetched.length === 0, fetched);
    check("and a read that begins later still", (await read(1000, later(800)))[0] === 700 && fetched.length === 0, fetched);
    check("and is begun again for one that needs the whole", (await read(1000, { state: some }))[0] === 100 && from() === 100, fetched);
    const young = mkdtempSync(join(tmpdir(), "public-history-")), nothing = await syncLogs(chain, { ...of, state: young, begins: async () => ({ block: final! + 5, whole: true }) });
    check("a contract with no final block yet: nothing is said to be kept", nothing.through === String(final! + 4) && nothing.added === 0, nothing);
    // a node that lags: a second a block here
    const waits = globalThis.setTimeout, hurried = async (f: () => Promise<void>) => { (globalThis as { setTimeout: unknown }).setTimeout = (g: () => void) => waits(g, 0); try { await f(); } finally { globalThis.setTimeout = waits; } };
    const size = text().length; missing = 1500; final = 1499; ahead = 0;
    await hurried(() => refused("a node without the last kept block is behind: the run fails", () => syncLogs(chain, { ...of, state }), "endpoint-failed", /does not have block 1500: it is behind/));
    check("and the history stays as it was", text().length === size);
    missing = 0; final = 1700; ahead = 10;
    const careful = await syncLogs(chain, { ...of, state });
    check("what is final and not yet two minutes old is read and not kept", Number(careful.through) <= 1590 && Number(careful.through) > 1300 && JSON.stringify(await read(1705)) === want(1705), careful);
    ahead = 200;
    const asks = chain.getBlock;
    await hurried(() => refused("a busy endpoint is not one that knows nothing final: the read fails, and is not made whole from the start", () => contractLogs({ ...chain, getBlock: async n => { if (n === "finalized") throw new AdapterError("endpoint-failed", "node.example did not answer: 429 Too Many Requests"); return asks(n); } }, { ...of, last: 1700, state }), "endpoint-failed", /429/));
    check("a refused beginning leaves no lock behind", await (async () => { const d = mkdtempSync(join(tmpdir(), "public-history-")); await syncLogs(chain, { ...of, state: d, begins: async () => { throw new Error("no"); } }).catch(() => {}); return !readdirSync(d).some(f => f.endsWith(".lock")); })());
    final = 1500;
    const empty = mkdtempSync(join(tmpdir(), "public-history-"));
    await refused("a first try the endpoint refuses", () => contractLogs({ ...chain, getLogs: async () => { throw new AdapterError("period-unavailable", "does not give logs that old"); } }, { ...of, last: 1000, state: empty }), "period-unavailable", /logs that old/);
    check("leaves a file that holds nothing, which is begun where it is asked next", (await read(1000, { ...later(700), state: empty }))[0] === 700 && from() === 700, fetched);
    // a past the network gave up, or another's: every block has another hash
    const turned = mkdtempSync(join(tmpdir(), "public-history-")), whole = { ...of, state: turned }; await syncLogs(chain, whole); const was = salt; salt = "turned"; fetched = [];
    const again = await syncLogs(chain, whole); check("following a history whose past the network gave up begins it again", from() === 100 && again.added === (Number(again.through) - 100) / 10 + 1 && (fetched = [], (await syncLogs(chain, whole)).added === 0), [again, fetched.slice(0, 3)]); salt = was;
    const newborn = mkdtempSync(join(tmpdir(), "public-history-")), born = { state: newborn, begins: async () => ({ block: 1510, whole: true }) };
    check("a contract younger than what is final is read from its first block", JSON.stringify(await read(1600, born)) === "[1510,1520,1530,1540,1550,1560,1570,1580,1590,1600]" && from() === 1510, fetched);
    final = 50; ahead = 10; const infant = mkdtempSync(join(tmpdir(), "public-history-")), start = await syncLogs(chain, { ...of, state: infant, begins: async () => ({ block: 0, whole: true }) });
    check("a network not yet two minutes old has only its first block to keep", start.through === "0" && start.added === 1, start); final = 1500; ahead = 200;
    const slept: number[] = []; (globalThis as { setTimeout: unknown }).setTimeout = (g: () => void, ms = 0) => { slept.push(ms); return waits(g, 0); }; missing = 1500; final = 1499; ahead = 0; await syncLogs(chain, whole).catch(() => {}); globalThis.setTimeout = waits; missing = 0; final = 1500; ahead = 200;
    check("a block that is not there yet is waited for: a second, two, four", slept.join() === "1000,2000,4000,0", slept);
    // lines longer than what is read of the file at once, and a file longer than that too
    const large = mkdtempSync(join(tmpdir(), "public-history-")), keep = () => History.open(large, "eip155:1", "0xLarge", async () => ({ block: 1, whole: true })), item = (n: number) => ({ n, data: String(n % 10).repeat(700_000 + n) });
    const h = await keep(); for (let k = 0; k < 3; k++) h.append(Array.from({ length: 8 }, (_, i) => item(8 * k + i)), 10 * (k + 1), `0x${k}`); h.close(); const back2 = await keep(), all = back2.items<{ n: number; data: string }>(); back2.close();
    check("a history larger than is read at once comes back whole, to its last mark", back2.through?.through === 30 && all.length === 24 && all.every((x, n) => x.n === n && x.data.length === 700_000 + n), [back2.through, all.length]);
    const none = mkdtempSync(join(tmpdir(), "public-history-"));
    final = null;
    await contractLogs(chain, { ...of, last: 300, state: none });
    check("a network that does not say what is final keeps nothing", readdirSync(none).length === 0);
    await refused("and cannot be followed", () => syncLogs(chain, { ...of, state: none }), "endpoint-failed", /does not say which blocks are final/);
}

// ---- an endpoint ----
{
    const abi = { encodeFunctionData: (fn: string) => `0x${fn}`, decodeFunctionResult: (_: string, data: string) => (data === "0xpair" ? [1, 2] : [data]) };
    const at = (answers: Record<string, unknown>) => new Evm("https://node.example/v2/KEY", async (method, params) => {
        const a = method in answers ? answers[method] : new Error("method not found"), v = typeof a === "function" ? a(...params) : a;
        if (v instanceof Error) throw v;
        return v;
    });
    const token = { eth_call: new Error("execution reverted"), eth_getCode: (_: string, block: string) => (Number(block) < 50 ? "0x" : "0x60") };
    check("what a contract refuses to answer is undefined", (await at(token).ask(abi, "0x77", "underlying")) === undefined);
    check("several values come back together", JSON.stringify(await at({ eth_call: "0xpair" }).ask(abi, "0x77", "both")) === "[1,2]");
    await refused("an endpoint that fails is not taken for a contract that refuses", () => at({ eth_call: new Error("ECONNREFUSED") }).ask(abi, "0x77", "underlying"), "endpoint-failed", /node\.example did not answer eth_call: ECONNREFUSED/);
    check("before the contract existed, nothing was held", (await at(token).held(abi, "0x77", "balance", [], 49, "none")) === "none" && (await at(token).held(abi, "0x77", "balance", [], -1, "none")) === "none");
    await refused("a contract that is there and does not answer fails the read", () => at(token).held(abi, "0x77", "balance", [], 50, "none"), "endpoint-failed", /did not answer balance at block 50/);
    await refused("a state no longer kept is the period's, not the endpoint's", () => at({ eth_call: new Error("missing trie node abc") }).held(abi, "0x77", "balance", [], 50, "none"), "period-unavailable", /state at block 50/);
    await refused("logs no longer kept are the period's too, through the paging", () => { const old = at({ eth_getLogs: new Error("Archive requests require a personal token") }); return logsIn((fromBlock, toBlock) => old.getLogs({ address: "0x77", fromBlock, toBlock }), 0, 9); },
        "period-unavailable", /does not give logs that old/);
    let asked = 0; const busy = new Evm("https://unlimited-range.example", async () => { asked++; throw new Error("429 Too Many Requests"); });
    const waits = globalThis.setTimeout; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void) => waits(f, 0);       // no waiting here
    await refused("an endpoint that stays busy is waited on once, and its name is no part of what it said", () => logsIn((fromBlock, toBlock) => busy.getLogs({ address: "0x77", fromBlock, toBlock }), 0, 99), "endpoint-failed", /blocks 0 to 99.*429/);
    globalThis.setTimeout = waits;
    check("which is seven questions, not forty-nine", asked === 7, asked);
    let last = 0, tooSoon = 0;
    const strict = new Evm("https://strict.example", async () => { const now = Date.now(), soon = now - last < 100; last = now; if (soon) { tooSoon++; throw new Error("429 Too Many Requests"); } return "0x1"; });
    for (let i = 0; i < 6; i++) await strict.getBlockNumber();
    check("refused once for asking too often, it asks slower from then on", tooSoon === 1, tooSoon);
    await Promise.all(Array.from({ length: 6 }, () => strict.getBlockNumber()));
    check("several questions at once keep to that pace too", tooSoon === 1, tooSoon);
    let first = 0, waited = 0; const t1 = Date.now(), minute = new Evm("https://minute.example", async () => { first ||= Date.now(); if (Date.now() - first < 2500) { waited++; throw new Error("429 Too Many Requests"); } return "0x1"; });
    await minute.getBlockNumber(); const free = Date.now();
    for (let i = 0; i < 4; i++) await minute.getBlockNumber();
    check("refused again and again while it waits, it is slowed once", waited === 2 && Date.now() - free < 1600 && Date.now() - free >= 700, [waited, free - t1, Date.now() - free]);
    let burst = 0; const t0 = Date.now(), crowded = new Evm("https://crowded.example", async () => { if (++burst <= 6) throw new Error("429 Too Many Requests"); return "0x1"; });
    await Promise.all(Array.from({ length: 6 }, () => crowded.getBlockNumber()));
    check("and six refused together slow it once, not six times", Date.now() - t0 < 4000, Date.now() - t0);
    for (const [what, a] of [["nothing", undefined], ["null", null], ["words", "0xzz"]] as const) await refused(`${what} is not a block number, and above all not block 0`, () => at({ eth_blockNumber: a }).getBlockNumber(), "endpoint-failed", /where a number belongs/);
    await refused("no list of logs is not an empty one", () => at({ eth_getLogs: null }).getLogs({ address: "0x77", fromBlock: 0, toBlock: 9 }), "endpoint-failed", /no list of logs/);
    const blocks = (final: unknown) => at({ eth_getBlockByNumber: (n: string) => n === "finalized" ? final : { number: n, hash: "0x1", timestamp: `0x${(1_700_000_000 + Number(n)).toString(16)}` } });
    check("what lies past the network's last final block is said to", (await finalAt(blocks({ number: "0x5a", hash: "0x1", timestamp: `0x${(1_700_000_090).toString(16)}` }), 100)).final === "2023-11-14T22:14:50Z");
    check("   and nothing is said where all is final, or the endpoint does not know the word", !(await finalAt(blocks({ number: "0x64", hash: "0x1", timestamp: "0x1" }), 100)).final && !(await finalAt(blocks(new Error("unknown block tag")), 100)).final && !(await finalAt(blocks(null), 100)).final);
    // a block every ten seconds from a round hour: the one at the very second a period ends is the next period's
    const hour = Date.parse("2026-12-01T00:00:00Z") / 1000, every10 = (latest: number) => at({ eth_blockNumber: `0x${latest.toString(16)}`, eth_getBlockByNumber: (n: string) => n === "finalized" ? null : Number(n) > latest ? null : { number: n, hash: "0x1", timestamp: `0x${(hour + 10 * Number(n)).toString(16)}` } });
    const span = (from: string, until: string, latest = 1000) => blocksFor({ period: { from: `2026-12-01T${from}Z`, until: `2026-12-01T${until}Z` } } as ReadRequest, every10(latest));
    const [a, b, open] = [await span("00:01:00", "00:02:00"), await span("00:02:00", "00:03:00"), await span("00:01:00", "09:00:00")];
    check("a period ends before the block at its last second, where the next one begins", [a.first, a.last, b.first, b.last].join() === "6,11,12,17", [a, b]);
    check("   and one still running, just after the latest block", open.last === 1000 && open.covered.until === "2026-12-01T02:46:41Z", open);
    const ends = { timeOf: async (n: number) => new Date((hour + Math.floor(n / 2)) * 1000).toISOString() };
    check("a read that stops at a block covers its whole second, though the next block shares it", await endOf(ends, 4) === "2026-12-01T00:00:03Z" && await endOf(ends, 5) === "2026-12-01T00:00:03Z", [await endOf(ends, 4), await endOf(ends, 5)]);
    await refused("a block the endpoint lacks has no time, and no 1970", () => at({ eth_getBlockByNumber: null }).timeOf(7), "endpoint-failed", /does not have block 7/);
    await refused("a receipt it lacks fails the read", () => at({ eth_getTransactionReceipt: null }).receipt("0xabc"), "endpoint-failed", /no receipt for 0xabc/);
    check("the block a contract was deployed in", (await at(token).deployedAt("0x77", 1000)) === 50);
    const pruned = (blocksFrom: number) => at({ eth_getCode: (_: string, block: string) => { if (Number(block) < 900) throw new Error("missing trie node"); return "0x60"; },
        eth_getBlockByNumber: (block: string) => { if (Number(block) < blocksFrom) throw new Error("pruned"); return { number: block, hash: "0x1", timestamp: "0x1" }; } });
    check("where old state is gone and every block is kept, its events are looked for from the first", (await pruned(0).deployedAt("0x77", 1000)) === 0);
    await refused("where old blocks are gone too, a history that might begin late is refused", () => pruned(400).deployedAt("0x77", 1000), "period-unavailable", /keeps no blocks before 400.*archive endpoint/);
    const own = "0x" + "0".repeat(24) + "a".repeat(40), log = (index: number, from: string, to: string) => ({ address: "0x77", blockNumber: "0x1", logIndex: `0x${index}`, transactionHash: "0x01", topics: ["0x0d", from, to], data: "0x" });
    const all = [log(3, own, own), log(1, own, "0x0b"), log(2, "0x0b", own)];
    const logs = await at({ eth_getLogs: ({ topics: [, from, to] }: { topics: (string | null)[] }) => all.filter(l => (!from || l.topics[1] === from) && (!to || l.topics[2] === to)) }).accountLogs("0x77", "0x0d", "0x" + "A".repeat(40), 0, 9);
    check("an account's logs: out and in, in order, a transfer to itself once", logs.map(l => l.index).join() === "1,2,3", logs);
    const wrong = { endpoints: [] as string[] } as unknown as ReadRequest;
    check("no endpoint is asked for before it is given", (await endpoints(wrong, 1).catch(() => [])).filter(Boolean).length === 0);
}

// ---- two endpoints, each confirmed by the other ----
{
    const T = "0x" + "77".repeat(20), log = (block: number, i = 0, data = "0x01") => ({ address: T, blockNumber: `0x${block.toString(16)}`, logIndex: `0x${i.toString(16)}`, transactionHash: "0x" + "ab".repeat(32), topics: ["0x" + "cd".repeat(32)], data });
    type Says = Record<string, (...params: never[]) => unknown>;
    const node = (name: string, says: Says) => new Evm(`https://${name}.example/v2/KEY`, async (method, params) => { const f = says[method] ?? (() => { throw new Error("method not found"); }), v = f(...params as never[]); if (v instanceof Error) throw v; return v; });
    const two = (a: Says, b: Says) => { const [x, y] = [node("one", a), node("two", b)]; x.confirmedBy(y); return x; };
    const waits = globalThis.setTimeout; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void) => waits(f, 0);
    const whole = [log(5), log(7), log(7, 1)], ask = (e: Evm) => e.getLogs({ address: T, fromBlock: 0, toBlock: 9 });
    check("what both say, in whatever order and case, is the answer", (await ask(two({ eth_getLogs: () => whole }, { eth_getLogs: () => [whole[2], whole[0], { ...whole[1], address: T.toUpperCase().replace("0X", "0x"), removed: false }] }))).length === 3);
    for (const [what, other] of [["leaves one out", [whole[0], whole[2]]], ["says none", []], ["has one more", [...whole, log(8)]], ["has another amount", [whole[0], log(7, 0, "0x02"), whole[2]]]] as [string, object[]][])
        for (const [first, second] of [[whole, other], [other, whole]]) await refused(`an endpoint that ${what} is found out${first === whole ? "" : ", though it is asked first"}`, () => ask(two({ eth_getLogs: () => first }, { eth_getLogs: () => second })), "endpoint-failed", /one\.example and two\.example do not give the same answer to eth_getLogs \(blocks 0 to 9\)/);
    let late = 0; check("one that is a moment behind is asked again", (await ask(two({ eth_getLogs: () => whole }, { eth_getLogs: () => (late++ < 2 ? [] : whole) }))).length === 3 && late === 3, late);
    check("the latest block is the one both have", await two({ eth_blockNumber: () => "0x64" }, { eth_blockNumber: () => "0x60" }).getBlockNumber() === 0x60 && await two({ eth_blockNumber: () => "0x60" }, { eth_blockNumber: () => "0x64" }).getBlockNumber() === 0x60);
    const block = (n: number, over = {}) => ({ number: `0x${n.toString(16)}`, hash: `0xh${n}`, timestamp: `0x${(n * 12).toString(16)}`, ...over });
    check("   and so is the last final one", (await two({ eth_getBlockByNumber: () => block(90) }, { eth_getBlockByNumber: () => block(80) }).getBlock("finalized"))!.number === 80);
    await refused("a block with another time, or of another chain, is none", () => two({ eth_getBlockByNumber: () => block(5) }, { eth_getBlockByNumber: () => block(5, { timestamp: "0x1" }) }).getBlock(5), "endpoint-failed", /do not give the same answer to eth_getBlockByNumber/);
    const ahead = { eth_blockNumber: () => "0x2710" }, old = two({ ...ahead, eth_getBlockByNumber: () => block(5) }, { ...ahead, eth_getBlockByNumber: () => null }); await old.getBlockNumber();
    await refused("an old block that one of them no longer keeps is that one's, by name", () => old.getBlock(5), "period-unavailable", /two\.example does not have block 5/);
    const abi = { encodeFunctionData: (fn: string) => `0x${fn}`, decodeFunctionResult: (_: string, data: string) => { if (data === "0xbad") throw new Error("data out-of-bounds"); return [data]; } };
    const no = () => new Error("execution reverted");
    check("what both refuse is refused, and not a failure", await two({ eth_call: no }, { eth_call: no }).ask(abi, T, "underlying") === undefined);
    await refused("what only one refuses is no answer", () => two({ eth_call: no }, { eth_call: () => "0x05" }).ask(abi, T, "underlying"), "endpoint-failed", /do not give the same answer to eth_call/);
    await refused("one that cannot answer is named, and the other's word alone is not taken", () => two({ eth_call: () => "0x05" }, { eth_call: () => new Error("missing trie node") }).ask(abi, T, "balance", [], 5), "period-unavailable", /^two\.example does not give the state at block 5/);
    // what a transaction cost its sender: the gas, and on a rollup what it takes besides for the chain it settles on
    const cost = async (over: object) => (await node("one", { eth_getTransactionReceipt: () => ({ from: T, to: T, gasUsed: "0x5", status: "0x1", logs: [], effectiveGasPrice: "0x3", ...over }) }).receipt("0x1")).fee;
    check("what a transaction cost its sender", await cost({}) === 15n && await cost({ l1Fee: "0x7" }) === 22n && await cost({ effectiveGasPrice: undefined }) === 0n);
    const sentBy = (tx: string) => ({ from: tx === "0xb" ? "0x00000000000000000000000000000000000000B2" : "0x00000000000000000000000000000000000000A1", fee: BigInt(tx.length) * 10n ** 18n }), seen: string[] = [];
    const fees = await feesOf({ receipt: async tx => { seen.push(tx); return sentBy(tx); } }, "0x00000000000000000000000000000000000000a1", ["0xaaa", "0xb", "0xaaa", "0xcc"].map((transaction, i) => ({ transaction, time_utc: `t${i}` }) as Movement), "eip155:1/slip44:60");
    check("an account's fees: of each transaction it sent itself, once, in their order", JSON.stringify(fees.map(f => [f.transaction, f.amount, f.asset])) === JSON.stringify([["0xaaa", "5.000000000000000000", "eip155:1/slip44:60"], ["0xcc", "4.000000000000000000", "eip155:1/slip44:60"]]) && seen.sort().join() === "0xaaa,0xb,0xcc", [fees, seen]);
    const sent = { from: T, to: T, gasUsed: "0x5", status: "0x1", logs: [log(5)], effectiveGasPrice: "0x1" };
    check("a receipt is the same whatever else is told with it", (await two({ eth_getTransactionReceipt: () => sent }, { eth_getTransactionReceipt: () => ({ ...sent, type: "0x2" }) }).receipt("0xaa")).logs.length === 1);
    await refused("   and is not where something in it is another", () => two({ eth_getTransactionReceipt: () => sent }, { eth_getTransactionReceipt: () => ({ ...sent, logs: [] }) }).receipt("0xaa"), "endpoint-failed", /do not give the same answer to eth_getTransactionReceipt/);
    const tx = { hash: "0xaa", from: T, to: T, input: "0x01" };
    await refused("   nor a transaction that asked for something else", () => two({ eth_getTransactionByHash: () => tx }, { eth_getTransactionByHash: () => ({ ...tx, input: "0x02" }) }).transaction("0xaa"), "endpoint-failed", /do not give the same answer/);
    // one endpoint alone can still not give what was not asked for
    for (const [what, list] of [["twice", [log(5), log(5)]], ["from a block that was not asked for", [log(12)]], ["of another contract", [{ ...log(5), address: "0x" + "88".repeat(20) }]]] as [string, object[]][])
        await refused(`a log ${what} is refused`, () => ask(node("one", { eth_getLogs: () => list })), "endpoint-failed", /a log that was not asked for, or one twice/);
    const T0 = "0x" + "cd".repeat(32), OTHER = "0x" + "ef".repeat(32), by = (topics: (string | string[] | null)[]) => node("one", { eth_getLogs: () => whole }).getLogs({ address: T, fromBlock: 0, toBlock: 9, topics });
    check("a log that names what was asked for is given, whatever its case, or one of several", (await by([T0.toUpperCase().replace("0X", "0x")])).length === 3 && (await by([[OTHER, T0]])).length === 3 && (await by([null])).length === 3);
    for (const [what, topics] of [["another event", [OTHER]], ["none of several", [[OTHER, "0x00"]]], ["an account it does not name", [T0, OTHER]]] as [string, (string | string[] | null)[]][])
        await refused(`one given though ${what} was asked for is refused`, () => by(topics), "endpoint-failed", /a log that was not asked for/);
    await refused("a block with another number than was asked for is refused", () => node("one", { eth_getBlockByNumber: () => block(6) }).getBlock(5), "endpoint-failed", /one\.example was asked for block 5, and gave block 6/);
    await refused("a log that is none is refused", () => ask(node("one", { eth_getLogs: () => [{ ...log(5), data: "0xzz" }] })), "endpoint-failed", /a log that is none/);
    await refused("an answer that does not decode is the endpoint's", () => node("one", { eth_call: () => "0xbad" }).ask(abi, T, "balance"), "endpoint-failed", /one\.example gave an answer to balance that does not decode: data out-of-bounds/);
    globalThis.setTimeout = waits;
}

// ---- an endpoint that refuses, and one that hangs up ----
{
    const answers: ((r: ServerResponse) => void)[] = [], ok = (r: ServerResponse) => { r.writeHead(200, { "content-type": "application/json" }); r.end('{"jsonrpc":"2.0","id":1,"result":"0x7"}'); };
    const server = createServer((q, r) => { q.resume(); q.on("end", () => (answers.shift() ?? ok)(r)); }); await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const evm = () => new Evm(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    answers.push(r => { r.writeHead(429, { "retry-after": "3" }); r.end("slow down"); });
    const began = Date.now(); const n = await evm().getBlockNumber();
    check("a refusal that says how long to wait is waited out for that long, and not a second", n === 7 && Date.now() - began >= 2900 && Date.now() - began < 5000, Date.now() - began);
    answers.push(r => { r.writeHead(429, { "retry-after": "2" }); r.end(); });
    const one = evm(), at: number[] = [], t0 = Date.now(), first = one.getBlockNumber(); await new Promise(r => setTimeout(r, 100));
    await Promise.all([first, one.getBlockNumber(), one.getBlockNumber()].map(p => p.then(() => at.push(Date.now() - t0))));
    check("and by every question, not only the one refused", at.every(t => t >= 1900), at);
    answers.push(r => { r.writeHead(522); r.end("<html>connection timed out</html>"); });
    check("a gateway whose own endpoint is out of reach for a moment is asked again", await evm().getBlockNumber() === 7);
    answers.push(r => { r.writeHead(200); r.end('{"jsonrpc":"2.0","id":1}'); });
    await refused("an answer with neither a result nor an error in it is none", () => evm().getBlockNumber(), "endpoint-failed", /neither a result nor an error/);
    answers.push(r => r.destroy());
    check("a connection dropped without an answer is asked again", await evm().getBlockNumber() === 7);
    server.close();
}

// ---- amounts a service opens ----
{
    const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
    /** A service where handle n opens to n, but for the stuck, the refused, and when it is down. */
    const fake = (o: { stuck?: number[]; refused?: number[]; down?: boolean; most?: number } = {}) => {
        const asked: number[] = [];
        const service: Service = { name: "The service", most: o.most ?? 10, refuses: /not allowed/, async open(handles) {
            asked.push(handles.length);
            if (o.down) throw new Error("no quorum");
            for (const x of handles.map(Number)) { if (o.refused?.includes(x)) throw new Error("not allowed to open it"); if (o.stuck?.includes(x)) throw new Error("invalid storage proof"); }
            return handles.map(BigInt);
        } };
        return { asked, opened: new Opened(service, [0, 0]), service };
    };
    const some = [1, 2, 3, 4, 5].map(h), good = fake();
    await good.opened.all([...some, h(0), h(1)]); await good.opened.all(some);
    check("values that open are asked for together, and once", good.asked.join() === "5" && some.every((x, i) => good.opened.value(x) === BigInt(i + 1)) && good.opened.value(h(0)) === 0n, good.asked);
    const stuck = fake({ stuck: [3] });
    await stuck.opened.all(some);
    check("one that is stuck costs itself: asked for three times alone, the rest once", stuck.asked.length === 1 + 4 + 3 && stuck.opened.value(h(3)) === null && stuck.opened.value(h(4)) === 4n
        && stuck.opened.why(h(3)) === "The service did not open it: invalid storage proof" && !stuck.opened.refused(h(3)), stuck.asked);
    const barred = fake({ refused: [3] });
    await barred.opened.all(some);
    check("one this reader may not open is told apart, and not asked for again", barred.asked.length === 1 + 5 && barred.opened.refused(h(3)), barred.asked);
    const down = fake({ down: true, most: 2 });
    await refused("a service that is down fails the read, as that", () => down.opened.all(Array.from({ length: 100 }, (_, i) => h(i + 1))), "endpoint-failed", /The service opened none of the amounts: no quorum/);
    check("and is not asked for the other ninety-eight", down.asked.length === 1 + 2 * 3, down.asked.length);
    await refused("one that opens nothing for this reader refuses the reader", () => fake({ refused: [1, 2, 3, 4, 5], most: 2 }).opened.all(some), "access-refused", /opens nothing of this account's for this reader: not allowed/);

    // an account's month: 1000 in at block 11, 250 out at 13, 50 in at 15; a handle is its own value
    const me = "0x" + "a".repeat(40), bob = "0x" + "b".repeat(40), topic = (x: string) => "0x" + "0".repeat(24) + x.slice(2);
    const moves: [number, string, string, number][] = [[11, "0x" + "0".repeat(40), me, 1000], [13, me, bob, 250], [15, bob, me, 50]];
    const balance = (n: number) => n < 11 ? 0 : n < 13 ? 1000 : n < 15 ? 750 : 800;
    const chain = new Evm("https://node.example", async (method, params) => {
        if (method === "eth_getLogs") { const [, from, to] = (params[0] as { topics: (string | null)[] }).topics; return moves.filter(([, f, t]) => (!from || topic(f) === from) && (!to || topic(t) === to))
            .map(([n, f, t, v]) => ({ address: "0x77", blockNumber: `0x${n.toString(16)}`, logIndex: "0x0", transactionHash: `0x${n}`, topics: [TRANSFER, topic(f), topic(t), h(v)], data: "0x" })); }
        if (method === "eth_call") return h(balance(Number(params[1])));
        return { number: params[0], hash: "0x1", timestamp: "0x1" };
    });
    const month = (service: Service) => readConfidential({ endpoints: [chain, chain], service, abi: { encodeFunctionData: () => "0x", decodeFunctionResult: (_, data) => [data] }, address: a => a, network: "eip155:1", asset: "eip155:1/erc7984:0x77",
        grant: "g", rail: "r", token: "0x77", account: me, decimals: 0, first: 10, last: 20, names: { mint: "public to private", burn: "private to public" }, how: "by the service" });
    const said = (r: { movements: Movement[] }) => r.movements.map(m => `${m.movement} ${m.amount} ${m.balance_after}: ${m.checks}`);
    const whole = await month(fake().service);
    check("a month read twice over", said(whole).join("; ") === "public to private 1000 1000: two reads agree (one source); paid -250 750: two reads agree (one source); received 50 800: two reads agree (one source)" && whole.balances[0].closing === "800", said(whole));
    const waits = globalThis.setTimeout; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void) => waits(f, 0);
    const one = await month(fake({ stuck: [50] }).service);
    check("a payment whose own amount is stuck: the month is there, its amount from the balance, and the problem named", said(one)[2] === "received 50 800: COULD NOT READ: the transfer's amount: The service did not open it: invalid storage proof"
        && one.movements[2].reads.length === 1 && one.balances[0].closing === "800" && one.refusal === null, said(one));
    const step = await month(fake({ stuck: [750] }).service);
    check("a balance that is stuck: the payments on both sides of it say so, with their own amounts", said(step)[1].startsWith("paid -250 750: COULD NOT READ: the balance step across block 13 (The service did not open it: invalid") && said(step)[2].startsWith("received 50 800: COULD NOT READ: the balance step across block 15") && step.balances[0].closing === "800", said(step));
    const last = await month(fake({ stuck: [800] }).service);
    check("a closing balance that is stuck is not stated, and the note says why", last.balances.length === 0 && last.notes.some(n => /no balance is stated for .*the closing one could not be read. The service did not open it/.test(n)), last.notes);
    check("a value this reader may not open is said to be one", /did not open it: not allowed/.test((await month(fake({ refused: [250] }).service)).refusal ?? ""));
    globalThis.setTimeout = waits;
}

// ---- books from moves and balances ----
{
    const record = { network: "n", rail: "r", family: "decrypt", account: "n:me", asset: "n/a:t", grant: "g" } as const;
    const move = (block: number, amount: bigint | null): Move => ({ block, tx: `0x${block}`, movement: (amount ?? 1n) < 0n ? "paid" : "received", party: "p", amount, read: { what: "transfer amount", how: "opened", source: "a" }, unread: "the amount" });
    const books = (moves: Move[], balances: Record<number, bigint | null>, over = {}) => bookMoves(moves, { record, decimals: 0, first: 10, last: 20, timeOf: async () => "2026-12-01T00:00:00Z", balance: { how: "the balance", source: "b" },
        balanceAt: async n => balances[Math.max(...Object.keys(balances).map(Number).filter(k => k <= n))], ...over });
    const said = (r: { movements: Movement[] }) => r.movements.map(m => `${m.amount} ${m.balance_after} ${m.checks}`);

    const plain = await books([move(11, 100n), move(13, 5n), move(13, -30n)], { 0: 7n, 11: 107n, 13: 82n });
    check("a move alone, and two in one block: each confirmed, each with its own balance after it", JSON.stringify(said(plain)) === JSON.stringify(["100 107 two reads agree", "5 112 one read, and the total agrees", "-30 82 one read, and the total agrees"])
        && plain.opening === 7n && plain.closing === 82n, said(plain));
    check("a step that is not the move's: the reads disagree", said(await books([move(11, 100n)], { 0: 7n, 11: 100n }))[0] === "100 107 TWO READS DISAGREE: transfer amount 100 vs balance step 93");
    check("a shared step that is not the sum confirms neither", said(await books([move(11, 1n), move(11, 2n)], { 0: 0n, 11: 4n })).every(s => /COULD NOT CONFIRM: the balance moved 4 .* 2 moves add up to 3/.test(s)));
    const closed = await books([move(11, null), move(12, 5n)], { 0: 0n, 11: 9n, 12: 14n });
    check("an amount that does not open, alone in its block: the step is stated, and the problem", /^9 9 COULD NOT READ: the amount$/.test(said(closed)[0]) && said(closed)[1] === "5 14 two reads agree", said(closed));
    const pair = await books([move(11, null), move(11, 5n), move(12, 1n)], { 0: 0n, 11: 9n, 12: 10n });
    check("one that shares its block: neither is settled, and the balance is known again after it", /^0  COULD NOT READ/.test(said(pair)[0]) && /^5  COULD NOT CONFIRM: another/.test(said(pair)[1]) && said(pair)[2] === "1 10 two reads agree", said(pair));
    const late = await books([move(10, 5n), move(12, 1n)], { 0: null, 10: 25n, 12: 26n }, { closedBefore: "it was closed before" });
    check("a balance closed before the first block: worked back from the first that opens", late.opening === 20n && JSON.stringify(said(late)) === JSON.stringify(["5 25 ONE READ ONLY: it was closed before", "1 26 two reads agree"]), said(late));
    const unopened = await books([move(11, 5n)], { 0: 1n, 11: null });
    check("a balance that stops opening is a failed read, and no closing is stated", /COULD NOT READ: the balance step/.test(said(unopened)[0]) && unopened.closing === null, said(unopened));

    const many = Array.from({ length: 20_000 }, (_, i) => move(11 + i, 1n)), began = Date.now();
    const large = await books(many, { 0: 0n }, { last: 30_000, balanceAt: async (n: number) => BigInt(Math.max(0, n - 10)) });
    check("a month of twenty thousand movements is booked in seconds", large.movements.length === 20_000 && large.movements.every(m => m.checks === "two reads agree") && Date.now() - began < 5_000, Date.now() - began);
    const Z = "0x" + "0".repeat(40), t = (from: string, to: string) => ({ block: 1, tx: "0x1", from, to });
    const sides = await sidesOf("0xME", [t("0xme", "0xb"), t("0xb", "0xme"), t("0xme", "0xme"), t(Z, "0xme"), t("0xme", Z)], async (_, out) => (out ? 1n : 2n), { mint: "funded", burn: "private to public" }, { what: "", how: "", source: "" });
    check("the sides of transfers: out, in, both of its own, a mint, a burn", sides.map(s => `${s.movement} ${s.amount} ${s.party}`).join("; ") === "paid -1 0xb; received 2 0xb; to own account -1 ; from own account 2 ; funded 2 ; private to public -1 ", sides.map(s => s.movement));
    check("a payment that moved nothing is noted", unpaid((await books([move(11, -0n), { ...move(12, 0n), movement: "paid" }], { 0: 0n })).movements).length === 1);

    const past = ["2026-11-30T23:59:59Z", "2026-12-01T00:00:00Z", "2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z"].map((time_utc, i) => ({ ...plain.movements[0], time_utc, balance_after: String(i + 1) }));
    const req = { grant: { account: "n:me" }, period: { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" } } as ReadRequest;
    const month = cut(past, req, { asset: "n/a:t", start: "0", tip: "2027-02-01T00:00:00Z" });
    check("a month cut from a history: its first second in, the next month's out", month.movements.length === 2 && month.balances![0].opening === "1" && month.balances![0].closing === "3" && month.covered.until === req.period.until, month.balances);
    const running = cut(past.slice(0, 2), req, { asset: "n/a:t", start: "0", tip: "2026-12-10T00:00:00Z", from: "2026-12-05T00:00:00Z" });
    check("a history that begins late or has not ended says what it covers", running.movements.length === 0 && running.covered.from === "2026-12-05T00:00:00Z" && running.covered.until === "2026-12-10T00:00:01Z" && running.balances![0].opening === "2", running.covered);
    const numbered = past.map((m, i) => ({ ...m, block: String(i * 10) })), narrowed = cut(numbered, { ...req, positions: { first: "15" } }, { asset: "n/a:t", start: "0", tip: "2027-02-01T00:00:00Z" });
    check("narrowed by positions: only those, and the balance before them", narrowed.movements.length === 1 && narrowed.balances[0].opening === "2" && narrowed.balances[0].closing === "3" && narrowed.covered.first === "15", narrowed);
    check("a balance that is not known is not stated", cut(past.map(m => ({ ...m, balance_after: "" })), req, { asset: "n/a:t", start: null, tip: "2027-02-01T00:00:00Z" }).balances.length === 0);
}

// ---- the statement ----
{
    const account = "0x00000000000000000000000000000000000000A1";
    const g: Grant = { version: "read-grant/0", id: "urn:uuid:1", family: "view", method: "m", account: `eip155:1:${account}`, material: { kind: "k", fingerprint: "sha256:aa", held_by: "h" },
        from: "2026-12-01T00:00:00Z", revocable: "none", issued_by: "x", issued_at: "2026-12-01T00:00:00Z", statement: "0x" + "cd".repeat(65) };
    const eth = (signer: string | null, answer: string | Error) => ({ hashMessage: () => "0x" + "ee".repeat(32),
        verifyMessage: (text: string) => { if (!signer || text !== statementText(g)) throw new Error("invalid signature"); return signer; },
        call: async () => { if (answer instanceof Error) throw answer; return answer; } });
    const accepted = async (signer: string | null, answer: string | Error) => checkStatement(g, eth(signer, answer)).then(() => true, () => false);
    check("the account's own signature is accepted, whatever its address's case", await accepted(account.toLowerCase(), "0x"));
    check("a contract wallet that answers for the signature is accepted", await accepted(null, "0x1626ba7e" + "0".repeat(56)));
    await refused("another's signature is refused", () => checkStatement(g, eth("0x00000000000000000000000000000000000000b2", "0x")), "material-refused", /not signed by/);
    await refused("a contract wallet that refuses it is refused", () => checkStatement(g, eth(null, new Error("execution reverted"))), "material-refused", /not signed by/);
    await refused("an endpoint that does not answer is not a refusal", () => checkStatement(g, eth(null, new Error("ECONNREFUSED"))), "endpoint-failed", /did not answer/);
    const changed = [{ account: "eip155:1:0xb2" }, { from: "2025-12-01T00:00:00Z" }, { until: "2027-01-01T00:00:00Z" }, { assets: ["eip155:1/erc20:0x01"] }, { id: "urn:uuid:2" }, { method: "n" }, { material: { kind: "k", fingerprint: "sha256:bb", held_by: "h" } }];
    check("whatever decides what is read is in the text signed", changed.every(c => statementText({ ...g, ...c } as Grant) !== statementText(g)));
}

// ---- failures, worded without keys ----
{
    const said = reason(Object.assign(new Error('could not coalesce error (payload={ "id": 429 })'), { shortMessage: "could not coalesce error", error: { message: "POST https://user:pass@node.example/v2/KEY?k=KEY\nfailed" } }));
    check("what the endpoint said is kept; the request, and every address past its host, is not", said === "could not coalesce error; POST https://node.example failed", said);
}

await Promise.all(races);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
