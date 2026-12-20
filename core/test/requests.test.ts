/* Which invoice a payment was for (core/requests.ts): by its own address, by its note, by its amount alone, or not known; how
   each invoice then stands; what a stranger may write on a payment; and the invoice in the exports.
     npx tsx test/requests.test.ts */
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { camt053, journalCsv, matchPlan, ofx, parsePlan, statements } from "../books.js";
import { checkRequest, forThePayer, invoicesCsv, invoiceOf, matchRequests, signRequest, type PaymentRequest } from "../requests.js";
import { ledgerCsv, noted, type Movement } from "../spec.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got?: unknown) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 700)}`}`); ok ? pass++ : fail++; };
const ACC = "eip155:1:0x00000000000000000000000000000000000000a1", USD = "eip155:1/erc20:0x00000000000000000000000000000000000000c1", EUR = USD.replace("c1", "c2");
const ask = (id: string, amount: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({ version: "payment-request/0", id, account: ACC, asset: USD, amount, issued_at: "2026-12-01T00:00:00Z", to: "0xa1", carry: { in: "note", value: id }, ...over });
let n = 0;
const paid = (amount: string, reference?: string, over: Partial<Movement> = {}): Movement => ({ version: "movement/2", network: "eip155:1", rail: "x", family: "view", account: ACC, asset: USD, time_utc: `2026-12-05T00:00:${String(++n % 60).padStart(2, "0")}Z`, block: String(n), transaction: `0x${n}`,
    movement: "received", visibility: "private", party: "hidden", amount, balance_after: "-", matched: "-", ...(reference === undefined ? {} : { reference }), grant: "g", reads: [], checks: "two reads agree", ...over });
const END = "2027-01-01T00:00:00Z", match = (ms: Movement[], rs: PaymentRequest[], at = END, names = new Map<string, string>()) => matchRequests(ms, rs, at, names);
const says = (ms: Movement[], rs: PaymentRequest[]) => match(ms, rs).movements.map(m => m.matched).join("; "), stands = (ms: Movement[], rs: PaymentRequest[], at?: string) => match(ms, rs, at).standing.map(s => `${s.request.id} ${s.status} ${s.received}`).join("; ");

// ---- by what it says of itself
for (const note of ["INV-7", " inv-7 ", "Payment for invoice INV-7, thank you.", "ref:INV-7", "(INV-7)", "INV-7."]) check(`known by its note: "${note}"`, says([paid("5.00", note)], [ask("INV-7", "5"), ask("INV-70", "5")]) === "invoice INV-7", says([paid("5.00", note)], [ask("INV-7", "5"), ask("INV-70", "5")]));
check("a longer number is not the shorter one it begins with", says([paid("5", "INV-70")], [ask("INV-7", "5")]) === "-" && match([paid("5", "INV-70")], [ask("INV-7", "6")]).problems[0].startsWith("NO INVOICE"), match([paid("5", "INV-70")], [ask("INV-7", "6")]));
const own = match([paid("5", "INV-7", { via: "eip155:1:0x00000000000000000000000000000000000000f7" })], [ask("INV-7", "5", { carry: { in: "address" } })]);
check("known by its own address", own.standing[0].payments[0].how === "its own address" && own.problems.length === 0 && own.guesses.length === 0);
const two = match([paid("9", "INV-7 and INV-8")], [ask("INV-7", "4"), ask("INV-8", "5")]);
check("one that names two invoices is neither's", two.problems[0].startsWith("NAMES SEVERAL INVOICES (INV-7, INV-8)") && two.standing.every(s => s.status !== "paid"), two.problems);
const other = match([paid("5", "INV-7", { asset: EUR })], [ask("INV-7", "5")]);
check("one in another asset does not pay it, and is named", other.standing[0].received === "0" && other.problems.some(p => p.startsWith("INVOICE INV-7 asks for")), other);

// ---- by its amount alone
const alone = match([paid("1234.560000")], [ask("INV-1", "1234.56"), ask("INV-2", "99")]);
check("one that says nothing: the only invoice of exactly its amount, and said to be a guess", alone.movements[0].matched === "invoice INV-1 (by its amount alone)" && alone.standing[0].status === "paid" && alone.guesses.length === 1 && alone.problems.length === 0, alone);
check("two invoices of one amount: neither is picked", says([paid("50")], [ask("INV-1", "50"), ask("INV-2", "50")]) === "COULD BE invoice INV-1 or invoice INV-2" && stands([paid("50")], [ask("INV-1", "50"), ask("INV-2", "50")]) === "INV-1 unpaid 0; INV-2 unpaid 0");
check("where everyone pays the same, the first five are named and the rest counted", says([paid("50")], Array.from({ length: 8 }, (_, i) => ask(`INV-${i + 1}`, "50"))) === "COULD BE invoice INV-1 or invoice INV-2 or invoice INV-3 or invoice INV-4 or invoice INV-5 or 3 more" && says([paid("50")], Array.from({ length: 5 }, (_, i) => ask(`INV-${i + 1}`, "50"))).endsWith("or invoice INV-5"));
const rivals = match([paid("50"), paid("50")], [ask("INV-1", "50")]);
check("two payments of one amount: neither is picked", rivals.standing[0].status === "unpaid" && rivals.problems.length === 2 && /as could 1 other payment:/.test(rivals.problems[0]), rivals.problems);
check("an invoice already known to be paid is not guessed again", match([paid("50", "INV-1"), paid("50")], [ask("INV-1", "50")]).problems[0].startsWith("NO INVOICE"));
check("nor one made after the payment", match([paid("50")], [ask("INV-1", "50", { issued_at: "2026-12-06T00:00:00Z" })]).guesses.length === 0);
const bob = "eip155:1:0xb0b", names = new Map([["0xb0b", "Bob"]]);
check("nor one for another payer, where the payer is known", match([paid("50", undefined, { party: "0xB0B" })], [ask("INV-1", "50", { payer: "Alice" })], END, names).guesses.length === 0 && match([paid("50", undefined, { party: "0xB0B" })], [ask("INV-1", "50", { payer: "Bob" })], END, names).guesses.length === 1, bob);
const party = (m: Movement, rs: PaymentRequest[], nm = new Map<string, string>()) => match([m], rs, END, nm).movements[0].party, from = { party: "0xB0B" };
check("the books name whoever was asked, unless they have a name for the address; a guess names no one", [party(paid("5", "A", from), [ask("A", "5", { payer: "Customer Ltd" })]), party(paid("5", "A", from), [ask("A", "5", { payer: "Customer Ltd" })], names), party(paid("5", undefined, from), [ask("A", "5", { payer: "Customer Ltd" })])].join() === "Customer Ltd,0xB0B,0xB0B");
check("a note that names no invoice of ours is shown", /which says "PO 55"/.test(match([paid("7", "PO 55")], [ask("INV-1", "50")]).problems[0]));

// what the books then say beside each (each holds a rule that no other test does: test/mutate.ts)
check("and the ledger says why it is neither's", says([paid("9", "INV-7 and INV-8")], [ask("INV-7", "4"), ask("INV-8", "5")]) === "NAMES SEVERAL INVOICES" && other.movements[0].matched === "invoice INV-7, IN ANOTHER ASSET OR ACCOUNT", [two.movements[0].matched, other.movements[0].matched]);
check("a number with spaces around it is the same number", says([paid("5", "INV-7")], [ask(" inv-7 ", "5")]) === "invoice  inv-7 ");
check("a number of two words is found where the note is the whole of it", says([paid("5", "INV 7")], [ask("INV 7", "5"), ask("7", "9")]) === "invoice INV 7");
check("a payment of nothing is no payment, and the smallest there is, is one", says([paid("0.00", "A")], [ask("A", "5")]) === "-" && stands([paid("0.000000000000000001", "A")], [ask("A", "5")]) === "A part paid 0.000000000000000001");
check("one made in the very second the invoice was", match([paid("50", undefined, { time_utc: "2026-12-06T00:00:00Z" })], [ask("INV-1", "50", { issued_at: "2026-12-06T00:00:00Z" })]).guesses.length === 1);
check("three rivals are counted", /as could 2 other payments:/.test(match([paid("50"), paid("50"), paid("50")], [ask("INV-1", "50")]).problems[0]));
check("two silent payments, each of one invoice's amount, are each that one's", match([paid("50"), paid("60")], [ask("INV-1", "50"), ask("INV-2", "60")]).guesses.length === 2);
check("one that could be either of two has no rival to name, and what says nothing is not quoted", !/as could/.test(match([paid("50")], [ask("INV-1", "50"), ask("INV-2", "50")]).problems[0]) && !/which says/.test(match([paid("7")], [ask("INV-1", "50")]).problems[0]));
check("one that came to an address of the account's own, by its note", match([paid("5", "A", { via: "eip155:1:0xf7" })], [ask("A", "5")]).standing[0].payments[0].how === "its note");
check("overdue from the first second of the next day", stands([], [ask("C", "10", { due: "2026-12-20" })], "2026-12-20T23:59:59Z") === "C unpaid 0" && stands([], [ask("C", "10", { due: "2026-12-20" })], "2026-12-21T00:00:00Z") === "C overdue 0");
check("part paid and late is overdue", stands([paid("4", "C")], [ask("C", "10", { due: "2026-12-20" })]) === "C overdue 4");

// ---- how each stands
const R = [ask("A", "100"), ask("B", "100.50"), ask("C", "10", { due: "2026-12-20" }), ask("D", "10", { due: "2027-01-20" }), ask("E", "10")];
check("paid in two parts, part paid, overdue, not yet due, and too much", stands([paid("60", "A"), paid("40.00", "A"), paid("100", "B"), paid("7", "E"), paid("7", "E")], R) === "A paid 100.00; B part paid 100.00; C overdue 0; D unpaid 0; E overpaid 14", stands([paid("60", "A"), paid("40.00", "A"), paid("100", "B"), paid("7", "E"), paid("7", "E")], R));
check("due today is not overdue", stands([], [ask("C", "10", { due: "2026-12-20" })], "2026-12-20T18:00:00Z") === "C unpaid 0");
check("a payment that is not confirmed is counted, and named", match([paid("5", "A", { checks: "COULD NOT READ: the amount" })], [ask("A", "5")]).problems.some(p => /INVOICE A: the payment of 5 .* is not confirmed/.test(p)));
check("one number given to two requests is named", match([], [ask("A", "1"), ask("a", "2")]).problems[0].startsWith("TWO REQUESTS are numbered a"));
check("money out, and between own accounts, is no invoice's", says([paid("-5", "A", { movement: "paid" }), paid("5", "A", { movement: "from own account" })], [ask("A", "5")]) === "-; -");
const many = Array.from({ length: 20_000 }, (_, i) => i), t0 = Date.now(), big = match(many.map(i => paid("1", `N-${i}`)), many.map(i => ask(`N-${i}`, "1")));
check("twenty thousand invoices are matched in seconds", big.standing.every(s => s.status === "paid") && Date.now() - t0 < 5000, Date.now() - t0);

// ---- what a stranger may write
check("a note is one line of plain text, two hundred characters at most", noted("a\u0000b\n\u202Ec\u200B ") === "a b c" && noted("x".repeat(999))!.length === 200 && [...noted("\u{1f600}".repeat(300))!].join("") === "\u{1f600}".repeat(200) && noted(" \n ") === undefined && noted(undefined) === undefined, noted("a\u0000b\n\u202Ec\u200B "));
for (const evil of ['=HYPERLINK("http://x","INV-1")', "+1+1", "@SUM(A1)", "-2+3"]) { const cell = ledgerCsv([paid("1", evil)]).trim().split("\n")[1]; check(`a note that would be a formula in a spreadsheet is inert: ${evil}`, cell.includes(`'${evil.replaceAll('"', '""')}`), cell.slice(-60)); }
const xml = camt053(statements([paid("5", "<Amt>&INV-1", { checks: "two reads agree" })].map(m => ({ ...m, matched: "invoice A<b" })), [{ account: ACC, asset: USD, opening: "0", closing: "5" }], { from: "2026-12-01T00:00:00Z", until: END }, { currency: "USD" }), { covered: { from: "2026-12-01T00:00:00Z", until: END }, madeAt: END });
check("nor does it break a statement", !xml.includes("A<b") && xml.includes("<Ref>A&lt;b</Ref>"), xml.match(/<RmtInf>.*<\/RmtInf>/)?.[0]);

// ---- in the books
const r = match([paid("5", "A"), paid("7")], [ask("A", "5"), ask("B", "7", { payer: "Customer, Ltd" })]), span = { from: "2026-12-01T00:00:00Z", until: END }, list = statements(r.movements, [{ account: ACC, asset: USD, opening: "0", closing: "12" }], span, { currency: "USD" });
check("the journal says which invoice, and so do both statements", journalCsv(r.movements).includes("Payment from hidden, invoice A") && camt053(list, { covered: span, madeAt: END }).includes("<Strd><CdtrRefInf><Ref>A</Ref></CdtrRefInf></Strd>") && /<FITID>\w+<REFNUM>A<NAME>/.test(ofx(list, { covered: span, madeAt: END })), journalCsv(r.movements));
check("the plan is asked only for what no invoice explains", matchPlan(r.movements, new Map([["hidden", "someone"]]), parsePlan("receive someone 99")).problems.join() === "IN PLAN, NOT DONE: receive someone 99", matchPlan(r.movements, new Map([["hidden", "someone"]]), parsePlan("receive someone 99")).problems);
check("invoices.csv", invoicesCsv(r.standing).split("\n")[2].startsWith(`B,"Customer, Ltd",${USD},7,2026-12-01,,7,paid,0x`) && invoiceOf(r.movements[1]) === "B", invoicesCsv(r.standing));
check("what the payer is sent: the amount, where, and the note to put on it", /Invoice A from Acme\n[\s\S]*Please pay exactly 5 USDC by 2027-01-09\.[\s\S]*Network: {2}Ethereum\nCurrency: USDC, the token 0x0+c1\nPay to: {3}0xa1\nNote: {5}A\n/.test(forThePayer({ ...ask("A", "5", { due: "2027-01-09", unit: "USDC" }), payee: "Acme" })), forThePayer(ask("A", "5", { due: "2027-01-09", payee: "Acme" })));

// ---- signed
const keys = mkdtempSync(join(tmpdir(), "cbooks-sign-")), { request: signed, signer } = signRequest(ask("A", "5", { payee: "Acme" }), join(keys, "own")), THEIRS = "0x00000000000000000000000000000000000000ee";
const said = (x: PaymentRequest) => JSON.stringify(x, null, 2) + "\n", found = (text: string, by = signer) => checkRequest(text, JSON.parse(text), by).checks.filter(c => !c.ok).map(c => c.why).join("; ");
check("a signed request is as it was signed, by the key it was signed with", found(said(signed)) === "" && checkRequest(said(signed), signed).signer === signer, found(said(signed)));
check("and with nothing said of what was left out", found(said(signRequest({ ...ask("A", "5"), unit: undefined, payer: undefined, due: undefined }, join(keys, "own")).request)) === "");
check("in whatever order it is written", found(said(Object.fromEntries(Object.entries(signed).reverse()) as unknown as PaymentRequest)) === "");
const mode = (f: string) => statSync(join(keys, f)).mode & 0o777, half = () => readFileSync(join(keys, "own/ed25519.pub.der"));
check("the key is made once, and for its owner alone, in a folder of its owner's", signRequest(signed, join(keys, "own")).signer === signer && mode("own/ed25519.key.pem") === 0o600 && mode("own") === 0o700, [mode("own/ed25519.key.pem"), mode("own")]);
check("its public half lies beside it, and is put back where it is gone", half().toString("base64") === signed.signature!.key && (rmSync(join(keys, "own/ed25519.pub.der")), signRequest(signed, join(keys, "own")), half().toString("base64") === signed.signature!.key));
for (const [what, key] of [["that is none", Buffer.from("no key at all")], ["of another kind", generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" })]] as [string, Buffer][])
    check(`one signed with a key ${what} does not pass`, /not over what it says now/.test(found(said({ ...signed, signature: { ...signed.signature!, key: key.toString("base64") } }))));
for (const [what, change] of [["to another address", { to: THEIRS }], ["for another amount", { amount: "50" }], ["by another note", { carry: { in: "note", value: "B" } }], ["with a link of its own", { uri: `ethereum:${THEIRS}` }]] as [string, Partial<PaymentRequest>][])
    check(`one changed on its way, to be paid ${what}, does not pass`, /not over what it says now/.test(found(said({ ...signed, ...change }))));
check("nor one its thief signed anew", /^it was signed with sha256:\w{64}, not sha256:/.test(found(said(signRequest({ ...signed, to: THEIRS }, join(keys, "thief")).request))));
check("nor one that shows a person one address and a program the other", /there twice/.test(found(said(signed).replace('"to":', `"to": "${THEIRS}",\n  "to":`))));
check("nor one that nobody signed", /it is not signed/.test(found(said(ask("A", "5")))) && /no key/.test(found(said(ask("A", "5")))));
check("the payer is told it is signed, and not with which key: that comes some other way", /cbooks verify --request A\.json --signer \(our key\)/.test(forThePayer(signed)) && !forThePayer(signed).includes(signer.slice(7)));

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
