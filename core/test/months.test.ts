/* Months made up at random, whose right answers are known before any of this library runs: each goes the whole way, from a reader's
   moves to the books, the statements, the journal and the summaries, and must come out as it was made. Then each is spoiled in one
   way, and the spoiling must be seen.   npx tsx test/months.test.ts [months] [seed] [folder] [round]
   With a folder, sixty of them are also written there as a read writes its books, each with the truth it was made from (truth.json), and
   `cbooks books` makes its files of each, for test/reference.py: another program, in another language, that works every figure out for
   itself. */
import { cut } from "../ledger.js";
import { camt053, journalCsv, ofx, statements } from "../books.js";
import { checkBooks, writeRead, type Installed } from "../door.js";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { lowest, summaryOf } from "../summary.js";
import { END, START, book, iso, month, random } from "./made-up.js";
import { isProblem, ledgerCsv, rawUnits, units, type Movement } from "../spec.js";
import type { ReadRequest } from "../adapter.js";

const MONTHS = Number(process.argv[2] ?? 400), SEED = Number(process.argv[3] ?? 20261219), FOLDER = process.argv[4], ROUND = process.argv[5] ?? "2", rng = random(SEED);
const { int, chance } = rng, abs = (x: bigint) => (x < 0n ? -x : x);
const wrong = new Map<string, string[]>(), seen = new Map<string, number>();
const must = (what: string, ok: boolean, detail: unknown = "") => { seen.set(what, (seen.get(what) ?? 0) + 1); if (!ok) wrong.set(what, [...(wrong.get(what) ?? []), String(detail).slice(0, 300)]); };

const checked = (movements: Movement[], balances: { account: string; asset: string; opening: string; closing: string }[]) => { try { return checkBooks(movements, balances, { from: START * 1000, until: END * 1000, outside: () => "" }); } catch (e) { return [`thrown: ${(e as Error).message}`]; } };
/** An amount as text, worked out here and nowhere else. */
const text = (x: bigint, d: number) => { const s = String(abs(x)).padStart(d + 1, "0"); return (x < 0n ? "-" : "") + (d ? `${s.slice(0, -d)}.${s.slice(-d)}` : s); };
/** A CSV file's rows, read back: a cell in quotes may hold a comma, a quote or a line's end. */
const cells = (csv: string) => { const rows: string[][] = [[]]; for (const [, quoted, plain, end] of csv.matchAll(/(?:"((?:[^"]|"")*)"|([^",\n]*))(,|\n|$)/g)) { rows.at(-1)!.push(quoted?.replaceAll('""', '"') ?? plain); if (end === "\n") rows.push([]); } return rows.filter(r => r.length > 1); };
/** The amounts in a statement file, read back from its text alone, as integers of 10^-38. */
const back = (list: string[]) => list.map(x => rawUnits(x, 38)).reduce((a, b) => a + b, 0n);

for (let k = 0; k < MONTHS; k++) {
    const m = month(rng, Boolean(FOLDER)), at = `month ${k}, seed ${SEED}`, r = await book(m), closing = m.after.at(-1) ?? m.opening, balances = [{ account: m.account, asset: m.asset, opening: units(r.opening!, m.decimals), closing: units(r.closing!, m.decimals) }], covered = { from: iso(START), until: iso(END) };
    // the books are the month
    must("every amount as it was made", r.movements.length === m.moves.length && r.movements.every((x, i) => x.amount === text(m.moves[i].amount, m.decimals)), at);
    must("the balance after each, and at both ends", r.movements.every((x, i) => x.balance_after === text(m.after[i], m.decimals)) && balances[0].opening === text(m.opening, m.decimals) && balances[0].closing === text(closing, m.decimals), at);
    must("no problem in a sound month", !r.movements.some(x => isProblem(x.checks)) && !checked(r.movements, balances).length, `${at}: ${checked(r.movements, balances)[0] ?? r.movements.find(x => isProblem(x.checks))?.checks}`);
    const same = new Map<number, number>(); for (const x of m.moves) same.set(x.block, (same.get(x.block) ?? 0) + 1);
    must("read twice where it was alone in its block, and by a total where it was not", r.movements.every((x, i) => x.checks === (same.get(m.moves[i].block) === 1 ? "two reads agree" : "one read, and the total agrees")), at);
    must("the least that was ever held", lowest({ movements: r.movements, balances }) === text(m.least, m.decimals) || rawUnits(lowest({ movements: r.movements, balances }), 38) === rawUnits(text(m.least, m.decimals), 38), at);
    const t = summaryOf({ movements: r.movements, balances, problems: [] }, "totals")[0].totals!, net = t.reduce((s, x) => s + rawUnits(x.amount!, 38), 0n);
    must("the totals are the month's", net === rawUnits(text(closing - m.opening, m.decimals), 38) && t.reduce((s, x) => s + x.count, 0) === m.moves.length, at);

    if (FOLDER && k < 60) {
        const dir = join(FOLDER, `month-${String(k).padStart(2, "0")}`);
        mkdirSync(FOLDER, { recursive: true });
        writeRead(dir, { grant: { id: "urn:uuid:made-up" }, period: covered, endpoints: [] } as unknown as ReadRequest, { manifest: { name: "made-up", release: "0" } } as unknown as Installed, { movements: r.movements, balances, covered, problems: [], notes: [] }, new Date(END * 1000));
        writeFileSync(join(dir, "truth.json"), JSON.stringify({ decimals: m.decimals, opening: String(m.opening), moves: m.moves.map(x => ({ amount: String(x.amount), time: iso(m.time(x.block)), party: x.party, tx: x.tx })) }));
    }

    // cut in three anywhere, the pieces are the month again, and each begins with what the one before it ended with
    const cuts = [START, ...[int(START, END), int(START, END)].sort((a, b) => a - b), END], parts = [0, 1, 2].filter(i => cuts[i] < cuts[i + 1]).map(i => cut(r.movements, { period: { from: iso(cuts[i]), until: iso(cuts[i + 1]) }, grant: { account: m.account } } as unknown as ReadRequest, { asset: m.asset, start: balances[0].opening, tip: iso(END) }));
    must("a month cut in three is the month again", JSON.stringify(parts.flatMap(p => p.movements)) === JSON.stringify(r.movements), at);
    must("each piece begins with what the last ended with", parts.every((p, i) => p.balances[0].opening === (i ? parts[i - 1].balances[0].closing : balances[0].opening)) && parts.at(-1)!.balances[0].closing === balances[0].closing, at);

    // what the network says is held at the end, beside a history that it left something out of
    const month_ = { period: { from: iso(START), until: iso(END) }, grant: { account: m.account } } as unknown as ReadRequest, short = (history: Movement[], held: string) => cut(history, month_, { asset: m.asset, start: balances[0].opening, tip: iso(END), held }).problems?.length ?? 0;
    must("a whole history is what the network says is held", short(r.movements, balances[0].closing) === 0, at);
    if (m.moves.length && m.moves.at(-1)!.amount !== 0n) must("one whose last movement was left out is not", short(r.movements.slice(0, -1), balances[0].closing) === 1, at);

    // the statements, read back from their text: opening and entries are closing, rounded or not
    for (const round of m.decimals > 5 ? [0, 2, 5] : [undefined, 0, 2]) {
        const list = statements(r.movements, balances, covered, { currency: "USD", round }), meta = { covered, madeAt: iso(END) };
        let xml = ""; try { xml = camt053(list, meta); } catch (e) { must("camt.053 refuses only what it cannot hold", /at most 5 decimals and 18 digits/.test((e as Error).message), `${at}: ${e}`); }
        if (xml) {
            const signed = [...xml.matchAll(/<Amt Ccy="USD">([\d.]+)<\/Amt><CdtDbtInd>(CRDT|DBIT)/g)].map(x => (x[2] === "DBIT" ? "-" : "") + x[1]), [open, close, ...entries] = signed;
            must("camt.053: opening and entries are closing", rawUnits(open, 38) + back(entries) === rawUnits(close, 38), `${at}, round ${round}`);
        }
        const o = ofx(list, meta), entries = [...o.matchAll(/<TRNAMT>(-?[\d.]+)/g)].map(x => x[1]), close = /<BALAMT>(-?[\d.]+)/.exec(o)![1];
        must("OFX: opening and entries are closing", rawUnits(list[0].opening, 38) + back(entries) === rawUnits(close, 38), `${at}, round ${round}`);
        must("no entry is off by more than rounding", list[0].entries.filter(e => e.what === "Rounding").every(e => abs(rawUnits(e.amount, 38)) * 2n <= BigInt(r.movements.length + 2) * 10n ** BigInt(38 - (round ?? 0))), `${at}, round ${round}`);
        must("every entry has an id of its own", new Set(list[0].entries.map(e => e.id)).size === list[0].entries.length, at);
        for (const p of parts) { const of_ = statements(p.movements, p.balances, p.covered, { currency: "USD", round })[0].entries.filter(e => e.what !== "Rounding"); must("a payment has one id in every export", of_.every(e => list[0].entries.some(x => x.id === e.id && x.time === e.time)), at); }
    }
    // the journal: debits are credits, and both are what moved
    const rows = cells(journalCsv(r.movements)).slice(1), side = (i: number) => back(rows.map(c => c[i]).filter(Boolean)), moved = rawUnits(text(m.moves.reduce((s, x) => s + abs(x.amount), 0n), m.decimals), 38);
    must("the journal's debits are its credits, and what moved", side(5) === side(6) && side(5) === moved, at);
    must("the ledger has a line for each movement", cells(ledgerCsv(r.movements)).length === m.moves.length + 1, at);

    // one thing spoiled, and it is seen
    if (!m.moves.length) continue;
    const i = int(0, m.moves.length - 1), x = r.movements[i], other = (over: Partial<Movement>) => r.movements.map((y, j) => (j === i ? { ...y, ...over } : y)), off = m.moves[i].amount + (chance(0.5) ? 1n : -1n), spoiled = (movements: Movement[], b = balances) => checked(movements, b).length > 0;
    must("an amount off by the smallest unit is seen", spoiled(other({ amount: text(off, m.decimals) })), at);
    must("   and so it is with its own reads changed to match", spoiled(other({ amount: text(off, m.decimals), reads: x.reads.map(y => ({ ...y, amount: text(off, m.decimals) })) })), at);
    if (m.moves[i].amount !== 0n) {
        must("a movement left out is seen", spoiled(r.movements.filter((_, j) => j !== i)), at);
        must("one there twice is seen", spoiled(r.movements.flatMap((y, j) => (j === i ? [y, y] : [y]))), at);
        must("one turned round is seen", spoiled(other({ amount: text(-m.moves[i].amount, m.decimals) })), at);
    }
    must("a closing balance off by the smallest unit is seen", spoiled(r.movements, [{ ...balances[0], closing: text(closing + 1n, m.decimals) }]), at);
    const lie = m.moves[i].block, told = await book(m, b => m.moves.reduce((s, y, j) => (y.block <= b ? m.after[j] : s), m.opening) + (b === lie ? 1n : 0n));
    must("a balance the network tells wrongly at one block is seen", told.movements.some(y => isProblem(y.checks)) || told.closing !== closing, at);
}
// the files an accountant is given, made by the command itself, four months at a time
if (FOLDER) {
    const months = Array.from({ length: Math.min(60, MONTHS) }, (_, k) => join(FOLDER, `month-${String(k).padStart(2, "0")}`)), core = fileURLToPath(new URL("..", import.meta.url));
    await Promise.all(Array.from({ length: 4 }, async () => { for (let d; (d = months.shift()); ) { const dir = d, said: string[] = [], code = await new Promise(done => {
        const c = spawn(process.execPath, ["--import", "tsx", "cbooks.ts", "books", "--read", dir, "--out", join(dir, "made"), "--currency", "USD", "--round", ROUND], { cwd: core, stdio: ["ignore", "pipe", "pipe"] });
        for (const s of [c.stdout, c.stderr]) s.setEncoding("utf8").on("data", x => said.push(x)); c.on("close", done); });
        must("the command makes the files of every month", code === 0, `${dir}: exit ${code}, ${said.join("").trim().split("\n").at(-1)}`); } }));
}
for (const [what, n] of seen) console.log(`${wrong.has(what) ? "FAIL" : "PASS"}  ${what} (${n} times)${wrong.has(what) ? `: ${wrong.get(what)!.length} wrong, the first: ${wrong.get(what)![0]}` : ""}`);
console.log(`${[...seen.keys()].filter(w => !wrong.has(w)).length} passed, ${wrong.size} failed; ${MONTHS} months from seed ${SEED}`);
process.exit(wrong.size ? 1 : 0);
