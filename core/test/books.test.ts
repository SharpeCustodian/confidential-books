/* From a read to an accounting system (core/books.ts): names, the plan, the journal and the bank statements, on movements
   made up here.  npx tsx test/books.test.ts */
import { BooksError, camt053, journalCsv, matchPlan, ofx, parseNames, parsePlan, statements } from "../books.js";
import type { Movement } from "../spec.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, detail: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(detail)}`}`); ok ? pass++ : fail++; };
const refused = (what: string, run: () => unknown, says: RegExp) => { let said = "it was made"; try { run(); } catch (e) { said = e instanceof BooksError ? e.message : `not a refusal: ${e}`; } check(what, says.test(said), said); };

const A = "eip155:1:0x00000000000000000000000000000000000000a1", T = "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", ALICE = "0x00000000000000000000000000000000000000AA", BOB = "0x00000000000000000000000000000000000000BB";
let n = 0;
const move = (movement: Movement["movement"], amount: string, party = "", over: Partial<Movement> = {}): Movement => ({ version: "movement/2", network: "eip155:1", rail: "zama", family: "decrypt", account: A, asset: T,
    time_utc: `2026-12-0${++n % 9 + 1}T10:00:00Z`, block: String(n), transaction: `0x${n}`, movement, visibility: "private", party, amount, balance_after: "", matched: "-", grant: "g", reads: [], checks: "two reads agree", ...over });
const month = [move("public to private", "10000.000000"), move("paid", "-2500.000000", ALICE), move("fee", "-0.058758", "relayer"), move("received", "1234.560000", BOB), move("paid", "-99.990000", BOB)];
const balances = [{ account: A, asset: T, opening: "0.000000", closing: "8634.511242" }], covered = { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" };
const meta = { currency: "USD", covered, madeAt: "2027-01-01T02:00:00Z" };
const names = parseNames(`# who is who\nalice ${ALICE}\nbob & sons ${BOB}   # a customer, and a supplier\n`);

// ---- names and the plan ----
{
    const plan = parsePlan("pay alice 2500.00\nreceive bob & sons 1234.56  # invoice 7\n\npay alice 400\n");
    const r = matchPlan(month, names, plan);
    check("names are the owner's, whatever the address's case", r.movements.map(m => m.party).join("|") === "|alice|relayer|bob & sons|bob & sons", r.movements.map(m => m.party));
    check("a planned payment is matched once, by who and how much", r.movements[1].matched === "plan: pay alice" && r.movements[3].matched === "plan: receive bob & sons", r.movements.map(m => m.matched));
    check("a payment nobody planned, and a planned one never made, are named", r.problems.length === 2 && /^NOT IN PLAN: pay bob & sons 99.990000, at 2026-/.test(r.problems[0]) && r.problems[1] === "IN PLAN, NOT DONE: pay alice 400", r.problems);
    check("a wrong amount on the plan is both", matchPlan([month[1]], names, parsePlan("pay alice 2500.01")).problems.length === 2);
    check("a payment that moved nothing is not a payment", /^MOVED NOTHING/.test(matchPlan([move("paid", "-0.000000", ALICE)], names, parsePlan("pay alice 5"))  .problems[0]));
    check("of two lines alike each is done once, the first of them first, and one done before not again", (() => { const two = parsePlan("pay alice 2500.00\npay alice 2500.00\npay alice 2500.00"); two[0].done = true; const one = matchPlan([month[1]], names, two).problems, marks = two.map(p => p.done).join(); matchPlan([month[1], month[1]], names, two); return marks === "true,true,false" && one.length === 1 && matchPlan([month[1]], names, two).problems[0].startsWith("NOT IN PLAN"); })());
    check("without a plan, nothing is said of one", matchPlan(month, names).problems.length === 0);
    refused("an address with two names is not given either", () => parseNames(`alice ${ALICE}\nbob ${ALICE.toLowerCase()}`), /two names, alice and bob/);
    check("a name that would be a formula in a spreadsheet is inert", journalCsv([move("paid", "-1.00", "=HYPERLINK(1)")]).includes(",'=HYPERLINK(1),"));
    refused("a plan line that cannot be read is refused", () => parsePlan("pay alice lots"), /plan line is pay or receive/);
}

// ---- the journal ----
{
    const j = journalCsv(matchPlan(month, names).movements, { chart: { "Contractor payments": "6100 Contractors" } }).trim().split("\n").slice(1).map(l => l.split(","));
    const sum = (k: number) => j.reduce((s, l) => s + Math.round(Number(l[k] || 0) * 1e6), 0);
    check("two lines a movement, debits equal credits", j.length === 10 && sum(5) === sum(6), [j.length, sum(5), sum(6)]);
    check("ids say the rail and the month, so one month's never meet another's", j[0][2] === "ZAMA-202612-0001" && j[9][2] === "ZAMA-202612-0005", j[0][2]);
    refused("a chart with a name for an account there is not", () => journalCsv([], { chart: { "Contractor payment": "6100" } }), /^the chart has a name for "Contractor payment", and there is no such account: there are Opening balances, Contractor payments, .* and those that begin with "Stablecoin - " or "Network coin - "$/);
    for (const own of ["", " ", 6100, null]) refused(`   or one that gives it no name: ${JSON.stringify(own)}`, () => journalCsv([], { chart: { "Network fees": own as string } }), /^the chart gives "Network fees" no name$/);
    for (const none of [null, [], "x", 5, true]) refused(`   or what is no chart: ${JSON.stringify(none)}`, () => journalCsv([], { chart: none as never }), /^the chart is not one: it is a JSON object, as \{"Network fees": "6200 Fees"\}$/);
    check("   every account there is can be named", journalCsv([], { chart: Object.fromEntries(["Opening balances", "Contractor payments", "Customer receipts", "Funding clearing", "Network fees", "Transfers between own accounts", "Stablecoin - Zama private", "Network coin - Solana public"].map(x => [x, "1"])) }).startsWith("rail,"));
    check("the owner's chart of accounts, where it gives one", j[2][4] === "6100 Contractors" && j[3][4] === "Stablecoin - Zama private", j[2][4]);
    check("a payment is dr expense, cr cash; a receipt dr cash, cr income; a fee dr fees", j[2][5] === "2500.000000" && j[3][6] === "2500.000000" && j[6][4] === "Stablecoin - Zama private" && j[7][4] === "Customer receipts" && j[4][4] === "Network fees");
    const open = [...month, move("paid", "-5.000000", ALICE, { checks: "TWO READS DISAGREE: 5 vs 6" })];
    refused("   and of two it is said how many", () => journalCsv([...open, open[5]]), /^2 of 7 movements are not confirmed, the first at /);
    check("the network's own coin is no stablecoin", journalCsv([{ ...move("received", "2"), asset: "eip155:1/slip44:60", visibility: "public" }]).includes(",Network coin - Zama public,2,,"), journalCsv([{ ...move("received", "2"), asset: "eip155:1/slip44:60", visibility: "public" }]));
    refused("a movement whose reads disagree is not booked as if they did not", () => journalCsv(open), /1 of 6 movements is not confirmed.*TWO READS DISAGREE/);
    check("unless asked for, and then it says so", journalCsv(open, { unconfirmed: true }).includes("UNCONFIRMED: Payment to"));
}

// ---- bank statements ----
{
    const exactly = statements(month, balances, covered, { currency: "USD" });
    check("opening plus entries is closing", exactly[0].entries.length === 5 && exactly[0].closing === "8634.511242");
    refused("camt.053 holds five decimals: six are refused, not cut", () => camt053(exactly, meta), /at most 5 decimals.*--round 2/);
    check("OFX holds them", ofx(exactly, meta).includes("<TRNAMT>-0.058758"));
    const cents = statements(month, balances, covered, { currency: "USD", round: 2 }), total = cents[0].entries.reduce((s, e) => s + Math.round(Number(e.amount) * 100), 0);
    check("rounded to cents it still ties", Math.round(Number(cents[0].closing) * 100) === total, [cents[0].closing, total]);
    check("the exact amount is kept in words", cents[0].entries[2].detail.startsWith("-0.058758 ") && cents[0].entries[2].amount === "-0.06");
    const thirds = [1, 2, 3].map(() => move("received", "0.004000", BOB)), left = statements(thirds, [{ account: A, asset: T, opening: "0.000000", closing: "0.012000" }], covered, { currency: "USD", round: 2 })[0];
    check("what rounding leaves over is an entry of its own, and entries of nothing are left out", left.entries.length === 1 && left.entries[0].what === "Rounding" && left.entries[0].amount === "0.01" && left.closing === "0.01", left);
    check("half a cent goes to the even one", ["0.005000", "0.015000", "-0.025000"].map(x => statements([], [{ account: A, asset: T, opening: x, closing: x }], covered, { currency: "USD", round: 2 })[0].opening).join() === "0.00,0.02,-0.02");
    const xml = camt053(cents, meta), again = camt053(statements(month, balances, covered, { currency: "USD", round: 2 }), meta);
    check("the same read makes the same file, byte for byte", xml === again);
    check("names are escaped", camt053(statements(matchPlan(month, names).movements, balances, covered, { currency: "USD", round: 2 }), meta).includes("<Nm>bob &amp; sons</Nm>"));
    check("a name cut in the middle of an emoji is still XML", (() => { const name = "a".repeat(138) + "\u{1F600}\u{1F600}", m = [move("received", "1.00", BOB)];
        const made = camt053(statements(matchPlan(m, new Map([[BOB.toLowerCase(), name]])).movements, [{ account: A, asset: T, opening: "0", closing: "1.00" }], covered, { currency: "USD" }), meta); return made.includes("a".repeat(138)) && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(made); })());
    const S = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:AbC", s = S.replace("AbC", "aBc"), sol = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:Mint", two = [move("received", "1.00", "", { account: S, asset: sol }), move("received", "2.00", "", { account: s, asset: sol })];
    check("Solana addresses that differ only in case are two accounts", statements(two, [{ account: S, asset: sol, opening: "0.00", closing: "1.00" }, { account: s, asset: sol, opening: "0.00", closing: "2.00" }], covered, { currency: "USD" }).map(x => x.entries.length).join() === "1,1");
    check("the two ends of one transfer have ids of their own", (() => { const t = [move("to own account", "-1.000000", "", { transaction: "0xt", block: "9" }), move("from own account", "1.000000", "", { transaction: "0xt", block: "9" })];
        const e = statements(t, [{ account: A, asset: T, opening: "5.000000", closing: "5.000000" }], covered, { currency: "USD" })[0].entries; return e.length === 2 && e[0].id !== e[1].id; })());
    refused("a token is not a currency until its owner says which", () => statements(month, balances, covered, { currency: "USDC" }), /three capital letters/);
    refused("no balance, no statement", () => statements(month, [], covered, { currency: "USD" }), /no balance is stated/);
    refused("nothing read, no statement", () => statements([], [], covered, { currency: "USD" }), /no statement to make/);
    // one payment, whatever export it is in, has one id; a network may show no transaction to tell it by
    const hidden = [5, 15, 25].map(d => move("received", "100.00", "hidden", { transaction: "", block: String(d), time_utc: `2026-12-${String(d).padStart(2, "0")}T10:00:00Z` })), ids = (list: Movement[], opening: string, closing: string) => statements(list, [{ account: A, asset: T, opening, closing }], covered, { currency: "USD" })[0].entries.map(e => e.id);
    check("a payment has one id in every export it is in, though the network shows no transaction", (() => { const [a, b, all] = [ids(hidden.slice(0, 2), "0", "200"), ids(hidden.slice(1), "100", "300"), ids(hidden, "0", "300")]; return a[1] === b[0] && all.join() === [a[0], a[1], b[1]].join() && new Set(all).size === 3; })());
    const odd = [1, 2, 3].map(d => move("received", "1.005", BOB, { time_utc: `2026-12-0${d}T10:00:00Z` })), list = statements(odd, [{ account: A, asset: T, opening: "0.000", closing: "3.015" }], covered, { currency: "USD", round: 2 });
    check("what closes a month is dated in it: the balance, and what rounding leaves over", list[0].entries.find(e => e.what === "Rounding")?.time === "2026-12-31T23:59:59Z" && /<DTEND>20261231235959/.test(ofx(list, meta)) && /<DTASOF>20261231235959/.test(ofx(list, meta)) && /CLBD.*<DtTm>2026-12-31T23:59:59Z/.test(camt053(list, meta)) && /<ToDtTm>2026-12-31T23:59:59Z/.test(camt053(list, meta)), list[0].entries);
    refused("a gap is no rounding, however it is asked for", () => statements(odd, [{ account: A, asset: T, opening: "0.000", closing: "3.016" }], covered, { currency: "USD", round: 2 }), /do not add up/);
    const E = T.replace("c1", "c2"), both = [{ account: A, asset: T, opening: "5", closing: "5" }, { account: A, asset: E, opening: "7", closing: "7" }];
    refused("two tokens are not one currency for being in one read", () => statements([], both, covered, { currency: "USD" }), /2 tokens.*--currency .*c1=USD --currency .*c2=USD/);
    refused("   nor is one of them left without", () => statements([], both, covered, { currency: { [T]: "USD" } }), /no currency is given for .*c2/);
    check("each is stated in its own", (() => { const s = statements([], both, covered, { currency: { [T]: "USD", [E]: "EUR" } }); return camt053(s, meta).match(/<Ccy>\w+/g)!.join() === "<Ccy>USD,<Ccy>EUR" && ofx(s, meta).match(/<CURDEF>\w+/g)!.join() === "<CURDEF>USD,<CURDEF>EUR"; })());
    refused("balances the movements do not make are refused", () => statements(month, [{ ...balances[0], closing: "8634.511243" }], covered, { currency: "USD" }), /do not add up/);
}
// ---- the limits of the two formats, on both sides of each (each line holds a rule that no other test does: test/mutate.ts) ----
{
    const one = (amount: string, over: Partial<Movement> = {}, round?: number) => { const m = move(amount.startsWith("-") ? "paid" : "received", amount, "", over); return statements([m], [{ account: A, asset: T, opening: amount.startsWith("-") ? amount.slice(1) : "0", closing: amount.startsWith("-") ? "0" : amount }], covered, { currency: "USD", round }); };
    const tag = (xml: string, t: string) => [...xml.matchAll(new RegExp(`<${t}>([^<]*)</${t}>`, "g"))].map(x => x[1]), field = (text: string, t: string) => new RegExp(`<${t}>([^<\\n]*)`).exec(text)![1];
    const takes = (amount: string) => { try { camt053(one(amount), meta); return true; } catch { return false; } };
    check("camt.053 holds 18 digits and 5 decimals, and no more", takes("9".repeat(18)) && takes("9".repeat(13) + ".99999") && !takes("9".repeat(19)) && !takes("1.000001") && !takes("9".repeat(14) + ".99999"));
    // half to even, at whole units and at two places
    const whole = (a: string, places = 0) => one(a, {}, places)[0].entries[0]?.amount;
    check("a half is rounded to the even one", ["1.5", "2.5", "3.5", "4.5", "5.5", "7.5", "-4.5", "-5.5", "4.51", "4.49"].map(a => whole(a)).join() === "2,2,4,4,6,8,-4,-6,5,4", ["1.5", "2.5", "3.5", "4.5", "5.5", "7.5", "-4.5", "-5.5", "4.51", "4.49"].map(a => whole(a)));
    check("   at two places too", ["0.125", "0.135", "0.145", "-0.125"].map(a => whole(a, 2)).join() === "0.12,0.14,0.14,-0.12");
    // names, references and what is said, as long as each field is and no longer
    const long = (n: number) => "ab ".repeat(200).slice(0, n - 1) + "z", camt = (party: string, ref?: string) => camt053(one("5", { party, ...(ref ? { matched: `invoice ${ref}` } : {}) }), meta), sheet = (party: string, ref?: string) => ofx(one("5", { party, ...(ref ? { matched: `invoice ${ref}` } : {}) }), meta);
    check("a name of 140 characters is whole, and one of 141 is cut and says so", tag(camt(long(140)), "Nm")[1] === long(140) && tag(camt(long(141)), "Nm")[1] === long(141).slice(0, 139) + "…");
    check("what is said of a payment, likewise", tag(camt(long(200)), "Ustrd")[0].length === 140 && tag(camt(long(200)), "Cd").every(x => x.length <= 35) && tag(camt(long(200)), "Cd").some(x => x.length === 35));
    const id = "I".repeat(36);
    check("an invoice's number in its 35", tag(camt("", id.slice(1)), "Ref")[0] === id.slice(1) && tag(camt("", id), "Ref")[0].length === 35);
    const account = `eip155:1:0x${"a".repeat(40)}`, far = { transaction: "0x" + "f".repeat(480) };
    check("the details of an entry in their 500", tag(camt053(one("5", far), meta), "AddtlNtryInf")[0].length === 500);
    const asset = `eip155:1/erc7984:${"x".repeat(480)}`, big = camt053(statements([], [{ account, asset, opening: "1", closing: "1" }], covered, { currency: "USD" }), meta);
    check("an account's name in its 70, and whole in the 500 below it", tag(big, "Nm")[0].length === 70 && tag(big, "AddtlStmtInf")[0].length === 500);
    const address = "0x" + "c".repeat(36) + "d".repeat(4);
    check("in OFX a name is 32 characters, and an address longer than that is known by its ends", field(sheet("n".repeat(32)), "NAME") === "n".repeat(32) && field(sheet(address), "NAME") === "0xcccccccccccc..ccccdddd" && field(sheet("n".repeat(33)), "NAME") === "nnnnnnnnnnnnnn..nnnnnnnn" && field(sheet(long(40)), "NAME") === long(40).slice(0, 31) + ".", [field(sheet(address), "NAME"), field(sheet(long(40)), "NAME")]);
    check("   its reference 32, and its memo 255", field(sheet("", "I".repeat(32)), "REFNUM").length === 32 && field(sheet("", id), "REFNUM") === "I".repeat(31) + "." && field(ofx(one("5", far), meta), "MEMO").length === 255);
    check("a time is to the second, and says it is UTC", field(sheet(""), "DTPOSTED").replace(/^\d{14}/, "") === "[0:GMT]");
    refused("a payment that is not confirmed makes no statement unless that is asked for", () => statements([move("received", "5", "", { checks: "COULD NOT CONFIRM: x" })], [{ account: A, asset: T, opening: "0", closing: "5" }], covered, { currency: "USD" }), /1 of 1 movements is not confirmed/);
    const lost = journalCsv([move("received", "0", "", { checks: "COULD NOT READ: x" })], { unconfirmed: true }).split("\n");
    check("one received whose amount could not be read is on the side of money in", /Stablecoin - Zama private,,/.test(lost[1]) && /Customer receipts,,/.test(lost[2]), lost);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
