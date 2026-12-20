/* The small things everything else rests on: ids compared, amounts as whole numbers and back, what a stranger wrote made fit to keep, and
   how many reads there were. Each line here holds a rule that no other test does (test/mutate.ts).
       npx tsx test/units.test.ts */
import { bookMoves, cut, sidesOf, unpaid, type Move } from "../ledger.js";
import type { Line, ReadRequest, Shows } from "../adapter.js";
import { against, inWords, lowest, summaryOf, unsound } from "../summary.js";
import { COMES_IN, ONE_AND_TOTAL, checkReads, csvCell, decimal, inert, isProblem, noted, rawUnits, sameId, scaled, units, unread, type Movement, type Read } from "../spec.js";

let pass = 0, fail = 0;
const is = (what: string, got: unknown, want: unknown) => { const ok = JSON.stringify(got) === JSON.stringify(want); console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(got)}, where ${JSON.stringify(want)} was due`}`); ok ? pass++ : fail++; };
const refused = (what: string, run: () => unknown, says: RegExp) => { let got: unknown = "taken"; try { got = run(); } catch (e) { got = says.test((e as Error).message) ? "refused" : (e as Error).message; } is(what, got, "refused"); };

// ids: an EVM address is the same in any case; on other networks another letter is another account
is("an EVM id in another case is the same", sameId("eip155:1:0xAbCd", "eip155:1:0xaBcD"), true);
is("one of another chain is not", sameId("eip155:1:0xabcd", "eip155:2:0xabcd"), false);
is("a Solana id in another case is another", sameId("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:So1", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:sO1"), false);
is("an EVM id is none of another network's", [sameId("eip155:1:0xA", "solana:x:0xa"), sameId("solana:x:0xa", "eip155:1:0xA")], [false, false]);
is("an id that is not there is not the same as one that is", [sameId(undefined, "eip155:1:0xa"), sameId("eip155:1:0xa", undefined)], [false, false]);

// reads
const r = (source: string, amount = "5", of?: "total"): Read => ({ what: source, how: "", amount, source, ...(of ? { of } : {}) });
is("two reads from two places", checkReads([r("a"), r("b")]), "two reads agree");
is("from one", checkReads([r("a"), r("a")]), "two reads agree (one source)");
is("one, and no reason given", checkReads([r("a")]), "ONE READ ONLY: no second read of this amount was found");
is("none", checkReads([], "why"), "ONE READ ONLY: why");
is("one and a total", checkReads([r("a"), r("b", "5", "total")]), ONE_AND_TOTAL);
is("two totals are no read of it", checkReads([r("a", "5", "total"), r("b", "5", "total")]), "ONE READ ONLY: only a total this amount is part of could be read");
is("two and a total, which makes no third", checkReads([r("a"), r("a"), r("b", "5", "total")]), "two reads agree (one source)");
is("two that differ, each told", checkReads([r("a"), r("b", "6")]), "TWO READS DISAGREE: a 5 vs b 6");
is("   though the one that differs is a total", checkReads([r("a"), r("b", "6", "total")]), "TWO READS DISAGREE: a 5 vs b 6");
is("what is a problem", ["two reads agree", ONE_AND_TOTAL, "ONE READ ONLY: x", "COULD NOT READ: x", "COULD NOT CONFIRM: x", "TWO READS DISAGREE: x", "NOT SEEN IN THE BALANCE: x"].map(isProblem), [false, false, false, true, true, true, true]);
const m = (checks: string, amount: string) => unread({ checks, amount } as Movement);
is("an amount that could not be read is said to be 0; one that is known from elsewhere is not unread", [m("COULD NOT READ: x", "0.00"), m("COULD NOT READ: x", "-0"), m("COULD NOT READ: x", "0.50"), m("two reads agree", "0.00")], [true, true, false, false]);
is("which way each kind goes", Object.entries(COMES_IN).filter(([, i]) => i).map(([k]) => k).sort(), ["from own account", "funded", "opening", "public to private", "received"]);

// amounts
is("amounts as whole numbers of the smallest unit", ["0", "1", "-1.5", "0.000001", "1234567.123456", "-0.5"].map(a => String(rawUnits(a, 6))), ["0", "1000000", "-1500000", "1", "1234567123456", "-500000"]);
for (const bad of ["1.2345678", "", "-", "x", "1.x", "1,5", " 1", "1.", ".5", "1e3", "0x1", "+1", "--1", "1.2.3", "١"]) refused(`"${bad}" is no amount of a token with 6 decimals`, () => String(rawUnits(bad, 6)), /is not an amount with 6 decimals/);
is("and back", [[0n, 6], [-1n, 6], [1500000n, 6], [-15n, 0], [10n ** 30n, 18]].map(([n, d]) => units(n as bigint, d as number)), ["0.000000", "-0.000001", "1.500000", "-15", "1000000000000.000000000000000000"]);
const { scale, of } = scaled(["1.5", "-2.25", "7"]);
is("several on one scale", [scale, ...["1.5", "-2.25", "7"].map(v => String(of(v)))], [2, "150", "-225", "700"]);
is("   and back", [decimal(-5n, 2), decimal(150n, 2), decimal(7n, 0), decimal(-7n, 0), decimal(0n, 2)], ["-0.05", "1.50", "7", "-7", "0.00"]);

// what a stranger wrote
is("a note is one line, and no longer than two hundred characters", [noted("  a\n\tb\u202ec  "), noted("x".repeat(300))?.length, noted(" ".repeat(50) + "y".repeat(200)), noted("🧾".repeat(201)) === "🧾".repeat(200), noted("x".repeat(199) + " y")], ["a b c", 200, "y".repeat(200), true, "x".repeat(199)]);
is("one that says nothing is none", [noted(""), noted(" \u200b\n "), noted(null), noted(undefined)], [null, null, null, null].map(() => undefined));
is("a cell no spreadsheet runs", ["=1", "+1", "-1", "@x", "\t=1", "\r=1", "-", "a=1", ""].map(inert), ["'=1", "'+1", "'-1", "'@x", "'\t=1", "'\r=1", "-", "a=1", ""]);
is("a cell of a CSV", ["a", "a,b", 'a"b', "a\nb", "a\rb"].map(csvCell), ["a", '"a,b"', '"a""b"', '"a\nb"', '"a\rb"']);

// moves made into books: what is said where a balance, or an amount, does not open
{
    const say = (r: Awaited<ReturnType<typeof bookMoves>>) => [String(r.opening), String(r.closing), ...r.movements.map(x => `${x.movement} ${x.amount} [${x.balance_after}] ${x.checks}${x.reference ? ` "${x.reference}"` : ""}`)];
    const mv = (block: number, amount: bigint | null, over: Partial<Move> = {}): Move => ({ block, tx: `0x${block}`, movement: (amount ?? 0n) < 0n ? "paid" : "received", party: "", amount, read: { what: "transfer", how: "", source: "one" }, ...over });
    const asked: number[] = [], make = (moves: Move[], held: Record<number, bigint | null>, over: object = {}) => { asked.length = 0; return bookMoves(moves, { record: { network: "eip155:1", rail: "r", family: "decrypt", account: "a", asset: "t", grant: "g" }, decimals: 0, first: 10, last: 20,
        balanceAt: async (b: number) => { asked.push(b); return b in held ? held[b] : held[Math.max(...Object.keys(held).map(Number).filter(k => k <= b))]; }, timeOf: async () => "2026-12-01T00:00:00Z", balance: { how: "balance", source: "two" }, ...over }).then(say); };
    const lost = "COULD NOT READ: the balance step across block";
    is("a month of three", await make([mv(11, 5n, { reference: "INV-1" }), mv(12, -3n), mv(13, 4n)], { 9: 10n, 11: 15n, 12: 12n, 13: 16n }), ["10", "16", `received 5 [15] two reads agree "INV-1"`, "paid -3 [12] two reads agree", "received 4 [16] two reads agree"]);
    is("   each balance asked for once", asked.length === new Set(asked).size && asked.length, 6);
    is("a balance that does not open in the middle: the payments beside it say at which block, and the sum goes on", await make([mv(11, 5n), mv(13, -3n)], { 9: 10n, 11: 15n, 12: null, 13: 12n }, { unopened: (b: number) => `not at ${b}` }), ["10", "12", "received 5 [15] two reads agree", `paid -3 [12] ${lost} 13 (not at 12)`]);
    is("   after the payment", await make([mv(11, 5n), mv(13, -3n)], { 9: 10n, 11: 15n, 13: null }, { unopened: (b: number) => `not at ${b}` }), ["10", "null", "received 5 [15] two reads agree", `paid -3 [12] ${lost} 13 (not at 13)`]);
    is("   with no reason to give", await make([mv(11, 5n)], { 9: 10n, 11: null }), ["10", "null", `received 5 [15] ${lost} 11 (the balance does not open for this reader)`]);
    is("an amount that does not open, alone in its block, is what the balance moved by, and is said not to have been read", await make([mv(11, null)], { 9: 10n, 11: 15n }), ["10", "15", "received 5 [15] COULD NOT READ: the amount"]);
    is("   and beside another it is not known, nor is the balance until it opens again", await make([mv(11, null, { unread: "its amount, which is lost" }), mv(11, 2n), mv(12, 1n)], { 9: 10n, 11: 15n, 12: 16n }), ["10", "16", "received 0 [] COULD NOT READ: its amount, which is lost",
        "received 2 [] COULD NOT CONFIRM: another of the moves in block 11 could not be read, so the block's balance step cannot confirm this one", "received 1 [16] two reads agree"]);
    is("two in a block that make the step, and two that do not", [await make([mv(11, 5n), mv(11, -2n)], { 9: 10n, 11: 13n }), await make([mv(11, 5n), mv(11, -2n)], { 9: 10n, 11: 14n })].map(x => x.slice(2)), [[`received 5 [15] ${ONE_AND_TOTAL}`, `paid -2 [13] ${ONE_AND_TOTAL}`],
        ["received 5 [15] COULD NOT CONFIRM: the balance moved 4 across block 11; the block's 2 moves add up to 3", "paid -2 [13] COULD NOT CONFIRM: the balance moved 4 across block 11; the block's 2 moves add up to 3"]]);
    is("one whose balance moved by something else", (await make([mv(11, 5n)], { 9: 10n, 11: 16n }))[2], "received 5 [15] TWO READS DISAGREE: transfer 5 vs balance step 6");
    // closed before the reader's time, as the network means it to be
    const closed = { closedBefore: "what was held before is closed to this reader" };
    is("a balance from before the reader's time is worked out of the first that opens, and the first payment has one read", await make([mv(10, 5n), mv(11, 1n)], { 9: null, 10: 15n, 11: 16n }, closed), ["10", "16", "received 5 [15] ONE READ ONLY: what was held before is closed to this reader", "received 1 [16] two reads agree"]);
    is("   but not where one of that block's amounts does not open", await make([mv(10, 5n), mv(10, null)], { 9: null, 10: 15n }, closed), ["null", "15", "received 5 [] COULD NOT CONFIRM: another of the moves in block 10 could not be read, so the block's balance step cannot confirm this one", "received 0 [] COULD NOT READ: the amount"].map((x, i) => (i === 2 ? "received 5 [] ONE READ ONLY: what was held before is closed to this reader" : x)));
    is("   nor is a later one that does not open taken for that", (await make([mv(11, 5n)], { 9: 10n, 11: null }, closed))[2], `received 5 [15] ${lost} 11 (the balance does not open for this reader)`);
    is("a month in which nothing moved", await make([], { 9: 10n }), ["10", "10"]);
    is("what was held before is what the network says, though the first block's payment does not fit it", await make([mv(10, 5n)], { 9: 10n, 10: 16n }), ["10", "16", "received 5 [15] TWO READS DISAGREE: transfer 5 vs balance step 6"]);
    const how = async (moves: Move[], held: Record<number, bigint>) => (await bookMoves(moves, { record: { network: "eip155:1", rail: "r", family: "decrypt", account: "a", asset: "t", grant: "g" }, decimals: 0, first: 10, last: 20, balanceAt: async b => held[b], timeOf: async () => "2026-12-01T00:00:00Z", balance: { how: "balance", source: "two" } })).movements.map(m => m.reads.at(-1)!.how);
    is("and each says how it was read, alone or with others", [await how([mv(11, 5n)], { 9: 10n, 10: 10n, 11: 15n, 20: 15n }), await how([mv(11, 5n), mv(11, 1n)], { 9: 10n, 10: 10n, 11: 16n, 20: 16n })], [["balance across block 11"], Array(2).fill("balance across block 11: it moved by the sum of the block's 2 moves")]);

    // a period by blocks, where it is asked for so
    const month = (await bookMoves([mv(11, 5n), mv(12, -3n), mv(13, 4n)], { record: { network: "eip155:1", rail: "r", family: "decrypt", account: "a", asset: "t", grant: "g" }, decimals: 0, first: 10, last: 20, balanceAt: async b => [10n, 15n, 12n, 16n][Math.min(3, Math.max(0, b - 10))], timeOf: async b => `2026-12-${b}T00:00:00Z`, balance: { how: "", source: "two" } })).movements;
    const part = (positions?: { first?: string; last?: string }, over = {}) => { const c = cut(month, { period: { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" }, positions, grant: { account: "a" } } as unknown as ReadRequest, { asset: "t", start: "10", tip: "2026-12-20T00:00:00Z", ...over }); return [c.movements.map(x => x.block).join(), c.balances.map(b => `${b.opening} ${b.closing}`).join(), c.covered.from, c.covered.until, c.covered.first ?? "-", c.covered.last ?? "-"]; };
    is("all of it, to the second after the last position read", part(), ["11,12,13", "10 16", "2026-12-01T00:00:00Z", "2026-12-20T00:00:01Z", "-", "-"]);
    is("from one block to another, both included", part({ first: "12", last: "12" }), ["12", "15 12", "2026-12-01T00:00:00Z", "2026-12-20T00:00:01Z", "12", "12"]);
    is("from one on", part({ first: "12" }).slice(0, 2).concat(part({ first: "12" }).slice(4)), ["12,13", "15 16", "12", "-"]);
    is("where what was held at the start is not known, no balance is stated", [part(undefined, { start: null })[1], part({ last: "10" }, { start: null })[1], part({ first: "13" }, { start: null })[1]], ["", "", "12 16"]);
    is("a history that begins late covers from there", part(undefined, { from: "2026-12-12T00:00:00Z" })[2], "2026-12-12T00:00:00Z");

    // whose side of a transfer
    const me = "0xAa", zero = "0x" + "0".repeat(40), t = (from: string, to: string) => ({ block: 1, tx: "0x1", from, to }), side = async (from: string, to: string, value: bigint | null = 5n) => (await sidesOf(me, [t(from, to)], async () => value, { mint: "funded", burn: "private to public" }, { what: "", how: "", source: "" })).map(x => `${x.movement} ${x.amount} ${x.party}`);
    is("out, in, to itself, made, burned", [await side("0xaA", "0xb"), await side("0xb", "0xaa"), await side("0xaa", "0xAA"), await side(zero, me), await side(me, zero), await side("0xb", me, null)], [["paid -5 0xb"], ["received 5 0xb"], ["to own account -5 ", "from own account 5 "], ["funded 5 "], ["private to public -5 "], ["received null 0xb"]]);
    is("a payment of nothing is told of, where it is one and was read", unpaid([{ movement: "paid", amount: "0.00", checks: "two reads agree", transaction: "0x1" }, { movement: "paid", amount: "0.00", checks: "COULD NOT READ: x", transaction: "0x2" }, { movement: "received", amount: "0.00", checks: "two reads agree", transaction: "0x3" }, { movement: "paid", amount: "-5", checks: "two reads agree", transaction: "0x4" }] as Movement[]).map(x => /0x\d/.exec(x)![0]), ["0x1"]);
}

// less than every movement: what moved, of each kind; what was held; or only that so much was
{
    const X = { account: "eip155:1:0xA", asset: "eip155:1/erc20:0xC" }, Y = { ...X, asset: "eip155:1/erc20:0xD" }, Z = { ...X, account: "eip155:1:0xB" }, mo = (movement: string, amount: string, at = X, checks = "two reads agree") => ({ movement, amount, checks, ...at }) as Movement;
    const read = { movements: [mo("opening", "10.00"), mo("received", "5.00"), mo("paid", "-12.50"), mo("received", "1.25"), mo("fee", "-0.50")], balances: [{ ...X, opening: "10.00", closing: "3.25" }], problems: [] as string[] };
    const sum = (shows: Shows, r = read) => { try { return summaryOf(r, shows); } catch (e) { return (e as Error).message; } };
    is("the totals of each kind, in their order, and what was held; what was there to begin with is no movement", sum("totals"), [{ ...X, opening: "10.00", closing: "3.25", totals: [{ movement: "fee", count: 1, amount: "-0.50" }, { movement: "paid", count: 1, amount: "-12.50" }, { movement: "received", count: 2, amount: "6.25" }] }]);
    is("only what was held", sum("balances"), read.balances);
    is("the least ever held, before the first movement or after any", [lowest(read), lowest({ ...read, movements: read.movements.slice(0, 2) }), lowest({ ...read, movements: [mo("opening", "0.10")] })], ["2.50", "10.00", "10.00"]);
    is("at least so much at the end: up to what it was, and no more", [sum({ at_least: "3.25" }), sum({ at_least: "3.250" }), sum({ at_least: "3.26" })], [[{ ...X, at_least: "3.25" }], [{ ...X, at_least: "3.250" }], "at the end of it the account held less than 3.26"]);
    is("never below so much: up to the least, which was less than at the end", [sum({ never_below: "2.5" }), sum({ never_below: "2.51" })], [[{ ...X, never_below: "2.5" }], "at some moment in it the account held less than 2.51"]);
    const two = { ...read, balances: [...read.balances, { ...Y, opening: "0", closing: "0" }] }, no = "that at least so much was held is said of one account in one asset, whose balance the network gives";
    is("of one account and token only, whose balance is known", [sum({ at_least: "1" }, two), sum({ never_below: "1" }, { ...read, balances: [] })], [no, no]);
    const both = { movements: [mo("received", "1", X), mo("received", "2", Y), mo("received", "4", Z)], balances: [], problems: [] };
    is("each account and token on a line of its own, where the network gives no balance too", sum("totals", both), [X, Y, Z].map((x, i) => ({ ...x, totals: [{ movement: "received", count: 1, amount: String(2 ** i) }] })));
    is("what is held of one of them says nothing of the others", sum("balances", { ...both, balances: [{ ...X, opening: "0", closing: "1" }] }), `the network gives no balance of ${Y.account} in ${Y.asset}, and a summary of balances has nothing else`);
    const not = "the read it would be made of has problems in it, which a summary could not say: look at the read itself first (cbooks read)", none = { movements: [], balances: [], problems: [] };
    is("nothing of a read that has a problem, whether it says so or a movement does", [sum("totals", { ...read, problems: ["x"] }), sum("balances", { ...read, movements: [mo("paid", "-1", X, "COULD NOT CONFIRM: x")] })], [not, not]);
    is("nothing of nothing", [sum("totals", none), sum("balances", none)], ["nothing was held and nothing moved: there is nothing to sum up", "the network gives no balance, and a summary of balances has nothing else"]);

    // one that someone hands over
    const t = (over: object = {}): Line => ({ ...X, opening: "10", closing: "13", totals: [{ movement: "received", count: 2, amount: "5" }, { movement: "paid", count: 1, amount: "-2" }], ...over }), wrong = (lines: Line[], shows: Shows = "totals", outside = (_: object) => "") => unsound(lines, shows, outside), at = `${X.account} in ${X.asset}`;
    is("sound in itself", [wrong([t()]), wrong([t({ opening: undefined, closing: undefined })]), wrong([t(), { ...t(), ...Y }]), wrong([{ ...X, opening: "1", closing: "2" }], "balances"), wrong([{ ...X, at_least: "5.0" }], { at_least: "5" })], ["", "", "", "", ""]);
    is("   what it was not asked for is too much: what was held, beside that at least so much was", [wrong([{ ...X, at_least: "5", opening: "5" }], { at_least: "5" }), wrong([{ ...X, never_below: "5", closing: "9" }], { never_below: "5" })], [`the line of ${at} is not of at least`, `the line of ${at} is not of never below`]);
    is("   one total without its amount among others that have theirs", wrong([t({ totals: [{ movement: "received", count: 2, amount: "5" }, { movement: "paid", count: 1 }] })]), `a total of ${at} has no amount`);
    is("or not", [wrong([t({ closing: "14" })]), wrong([t(), t()]), wrong([t({ totals: [{ movement: "received", count: 2 }] })]), wrong([t()], "totals", () => "on another"), wrong([t({ at_least: "1" })]), wrong([{ ...X, opening: "1" }], "balances"), wrong([t()], "balances"), wrong([{ ...X, at_least: "6" }], { at_least: "5" }), wrong([{ ...X, never_below: "5" }], { at_least: "5" })],
        [`${at}: 10 and its totals make 13, and it says 14 was held at the end`, `two lines are of ${at}`, `a total of ${at} has no amount`, "a line is on another", `the line of ${at} is not of totals`, `the line of ${at} is not of balances`, `the line of ${at} is not of balances`, "it says at least 6, and the view 5", `the line of ${at} is not of at least`]);
    const where = `of ${X.asset} on ${X.account}`, beside = (a: Line[], b: Line[]) => { const r = against(a, b); return [r.wrong, r.unproven]; };
    is("beside the network: the same", beside([t()], [t({ opening: "10.0" })]), [[], []]);
    is("   another", beside([t()], [t({ closing: "12", totals: [{ movement: "received", count: 1, amount: "5" }, { movement: "paid", count: 1, amount: "-3" }, { movement: "fee", count: 1, amount: "-1" }] })]), [[`it says ${where}, held at the end 13, and on the network it is 12`, `it counts 2 "received" ${where}, and the network has 1`, `it says ${where}, paid -2, and on the network it is -3`, `it counts 0 "fee" ${where}, and the network has 1`], []]);
    is("   what the proof does not show", beside([t()], [{ ...X }]), [[], [`${where}, held at the beginning: 10`, `${where}, held at the end: 13`, `what moved ${where}`]]);
    is("   what it leaves out, where there is something of it", beside([t()], [t(), { ...Y, opening: "0", closing: "1" }, { ...Z, opening: "0", closing: "0.00" }]), [[`the network has ${Y.asset} on ${Y.account}, which it does not show`], []]);
    is("   so much at least, or never less", [beside([{ ...X, at_least: "5" }], [{ ...X, at_least: "4" }]), beside([{ ...X, never_below: "5" }], [{ ...X, never_below: "4" }]), beside([{ ...X, never_below: "5" }], [{ ...X, never_below: "5.0" }])], [[[`it says ${where}, held at the end at least 5, and on the network it is 4`], []], [[`it says ${where}, never held below 5, and on the network it is 4`], []], [[], []]]);
    is("   what it leaves out, held at the beginning only, or at the end only", [beside([t()], [t(), { ...Y, opening: "1", closing: "0" }])[0].length, beside([t()], [t(), { ...Y, opening: "0", closing: "0", totals: [{ movement: "paid", count: 1, amount: "0" }] }])[0].length], [1, 1]);
    is("in words, as far as it goes", [inWords({ ...X, totals: [{ movement: "paid", count: 1, amount: "-2" }] }, { from: "A", until: "B" }), inWords({ ...X, opening: "1", closing: "2" }, { from: "A", until: "B" })], [["-2 paid, in 1"], [`1 of ${X.asset} held at A`, "2 held at B"]]);
    is("in words", [inWords(t(), { from: "A", until: "B" }), inWords({ ...X, at_least: "5" }, { from: "A", until: "B" }), inWords({ ...X, never_below: "5" }, { from: "A", until: "B" })], [[`10 of ${X.asset} held at A`, "5 received, in 2", "-2 paid, in 1", "13 held at B"], [`at least 5 of ${X.asset} was held at B: at that moment, and nothing is said of any other`], [`never less than 5 of ${X.asset} was held, at any moment from A to B`]]);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
