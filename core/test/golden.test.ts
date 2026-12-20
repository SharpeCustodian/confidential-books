/* One month with every kind of movement in it, and the files an accountant gets of it, letter for letter: test/golden holds them as they
   must be, held against the schemas. Any change to a word, a column or a figure shows here first.
       npx tsx test/golden.test.ts            compares
       npx tsx test/golden.test.ts --write    writes them anew, to be read through */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { camt053, journalCsv, matchPlan, ofx, parseNames, parsePlan, statements } from "../books.js";
import { forThePayer, invoicesCsv, matchRequests, type PaymentRequest } from "../requests.js";
import { ONE_AND_TOTAL, ledgerCsv, type Movement } from "../spec.js";

const NET = "eip155:1", A = `${NET}:0x00000000000000000000000000000000000000a1`, USD = `${NET}/erc7984:0x00000000000000000000000000000000000000c1`, EUR = `${NET}/erc7984:0x00000000000000000000000000000000000000e2`, ALICE = "0x00000000000000000000000000000000000000AA", BOB = "0x00000000000000000000000000000000000000BB";
const covered = { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" }, madeAt = "2027-01-02T09:30:00Z";
let n = 0, held = 0n;
const six = (x: bigint) => { const s = String(x < 0n ? -x : x).padStart(7, "0"); return `${x < 0n ? "-" : ""}${s.slice(0, -6)}.${s.slice(-6)}`; };
/** A movement of `raw` millionths, some hours after the one before it. */
function move(movement: Movement["movement"], raw: bigint, party = "", over: Partial<Movement> = {}): Movement {
    n++; if (movement !== "opening" && (over.asset ?? USD) === USD) held += raw;
    const amount = six(raw), day = String(1 + Math.floor(n * 1.4)).padStart(2, "0");
    return { version: "movement/2", network: NET, rail: "made-up", family: "decrypt", account: A, asset: USD, time_utc: `2026-12-${day}T${String(n % 24).padStart(2, "0")}:05:09Z`, block: String(1000 + n), transaction: `0x${n.toString(16).padStart(4, "0")}`, movement, visibility: "private", party, amount,
        balance_after: (over.asset ?? USD) === USD ? six(held) : amount, matched: "-", grant: "urn:uuid:golden", checks: movement === "opening" ? "opening balance" : "two reads agree",
        reads: movement === "opening" ? [] : [{ what: "transfer amount", how: "decrypted", amount, source: "one.example" }, { what: "balance step", how: `balance across block ${1000 + n}, decrypted`, amount, source: "two.example" }], ...over };
}
held = 100_000000n;
const month = [
    move("opening", 100_000000n), move("funded", 1000_000000n, "", { visibility: "public" }), move("public to private", 500_000000n), move("private to public", -20_000000n),
    move("paid", -250_550000n, ALICE), move("paid", -1_000000n), move("received", 75_500000n, BOB, { reference: "Invoice INV-7, thank you" }), move("received", 1n), move("received", 12_345678n, "=SUM(A1)", { reference: "=1+1" }),
    move("fee", -58758n, "relayer"), move("fee", -10000n), move("to own account", -10_000000n), move("from own account", 5_000000n), move("paid", 0n, ALICE),
    move("paid", -3_005000n, 'a "quoted", name', { checks: "COULD NOT CONFIRM: the balance moved -3.004999 across block 1015" }), move("paid", 0n, "0x" + "c".repeat(40), { checks: "COULD NOT READ: it does not open with this key", balance_after: "" }),
    move("received", 2_500000n, "Zoë 日本 <&>", { checks: ONE_AND_TOTAL }), move("received", 2_500000n, "Zoë 日本 <&>", { transaction: "0x0011", block: "1017", checks: ONE_AND_TOTAL }), move("received", 7_250000n, "", { asset: EUR, checks: "ONE READ ONLY: the network shows only the balance", transaction: "" }),
].sort((a, b) => (a.time_utc < b.time_utc ? -1 : a.time_utc > b.time_utc ? 1 : 0));
const balances = [{ account: A, asset: USD, opening: "100.000000", closing: six(held) }, { account: A, asset: EUR, opening: "0.000000", closing: "7.250000" }];
const invoice = (id: string, amount: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({ version: "payment-request/0", id, account: A, asset: USD, amount, unit: "USDC", issued_at: "2026-12-01T00:00:00Z", to: A.split(":")[2], carry: { in: "note", value: id }, ...over });

const paid = matchRequests(month, [invoice("INV-7", "75.50", { payer: "Bob & Sons", due: "2026-12-31" }), invoice("INV-8", "400", { payer: 'Late, "Ltd"', due: "2026-12-20" })], covered.until);
const { movements } = matchPlan(paid.movements, parseNames(`alice ${ALICE}\nBob & Sons ${BOB}`), parsePlan("pay alice 250.55"));
const currency = { [USD]: "USD", [EUR]: "EUR" }, o = { covered, madeAt }, exact = statements(movements, balances, covered, { currency, unconfirmed: true }), round = statements(movements, balances, covered, { currency, unconfirmed: true, round: 2 });
const files: Record<string, string> = { "ledger.csv": ledgerCsv(movements), "journal.csv": journalCsv(movements, { unconfirmed: true, chart: { "Contractor payments": "6100 Contractors" } }), "invoices.csv": invoicesCsv(paid.standing),
    "statement.ofx": ofx(exact, o), "statement-rounded.ofx": ofx(round, o), "statement-rounded.camt053.xml": camt053(round, o) };

// what a payer is sent: with a note to put on the payment, an address of its own, and nothing to know it by; with and without all the rest
const full = { payer: "Bob & Sons", payee: "Acme Pty Ltd", due: "2026-12-31" }, plain = { ...invoice("INV-9", "400"), unit: undefined };
Object.assign(files, { "invoice-note.txt": forThePayer(invoice("INV-7", "75.50", full)), "invoice-plain.txt": forThePayer(plain),
    "invoice-address.txt": forThePayer(invoice("INV-8", "400", { ...full, to: "0x00000000000000000000000000000000000000f7", uri: "ethereum:0xf7?amount=400", carry: { in: "address", value: "0xf7", how: "Your wallet needs nothing special: it is an ordinary address." } })),
    "invoice-nothing.txt": forThePayer(invoice("INV 10/a", "1000", { payee: "Acme Pty Ltd", account: "canton:abc:p%3A1", asset: "canton:abc/cip56:admin/USDCx", carry: { in: "nothing" } })),
    "invoice-signed.txt": forThePayer(invoice("INV 10/a", "1000", { payee: "Acme Pty Ltd", signature: { alg: "Ed25519", key: "k", value: "v" } })) });

const folder = new URL("golden/", import.meta.url);
if (process.argv.includes("--write")) { mkdirSync(folder, { recursive: true }); for (const [f, text] of Object.entries(files)) writeFileSync(new URL(f, folder), text); console.log("written: read them through"); process.exit(0); }
let fail = 0;
for (const [f, text] of Object.entries(files)) {
    const was = existsSync(new URL(f, folder)) ? readFileSync(new URL(f, folder), "utf8") : "", a = text.split("\n"), b = was.split("\n"), i = a.findIndex((l, k) => l !== b[k]);
    if (text !== was) fail++;
    console.log(text === was ? `PASS  ${f} is as it was read through` : `FAIL  ${f}, line ${i + 1}: ${JSON.stringify(a[i]?.slice(0, 300))}, where it was ${JSON.stringify(b[i]?.slice(0, 300))}`);
}
console.log(`${Object.keys(files).length - fail} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
