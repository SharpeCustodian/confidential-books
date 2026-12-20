/* From a read to an accounting system: the read's movements with the owner's names for its counterparties, matched to a plan,
   as a double-entry journal (FORMAT.md) and as bank statements (camt.053, the ISO 20022 statement; and OFX, which Xero and
   QuickBooks import). The same on every network: it takes what the front door wrote and knows nothing of where it came
   from. Nothing here is rounded, dropped or confirmed without being said. Node built-ins only. */
import { createHash } from "node:crypto";
import { isoSecond, seconds, type Balance, type Covered } from "./adapter.js";
import { invoiceOf } from "./requests.js";
import { csvCell, grouped, inert, isProblem, keyOf, rawUnits, sameId, units, unread, type Movement } from "./spec.js";

/** A refusal to make books: what must be decided or put right first. */
export class BooksError extends Error {}

// ---- names and the plan ---------------------------------------------------------------------------------------------

/** The lines of a text file that say something: no blank ones, no comments (#). */
const linesOf = (text: string) => text.split("\n").map(l => l.replace(/(^|\s)#.*/, "").trim()).filter(Boolean);

/** The owner's names for its counterparties: a name, then the address or id as the books give it, one a line. */
export function parseNames(text: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const l of linesOf(text)) {
        const [, name, id] = /^(.+?)\s+(\S+)$/.exec(l) ?? (() => { throw new BooksError(`a names line is a name, then an address: ${l}`); })(), had = names.get(id.toLowerCase());
        if (had !== undefined && had !== name) throw new BooksError(`${id} has two names, ${had} and ${name}: give it one`);
        names.set(id.toLowerCase(), name);
    }
    return names;
}
/** What the owner meant to pay and be paid: `pay alice 2500.00`, `receive customer 1234.56`, one a line. */
export interface PlanLine { verb: "pay" | "receive"; who: string; amount: string; done: boolean }
export const parsePlan = (text: string): PlanLine[] => linesOf(text).map(l => {
    const m = /^(pay|receive)\s+(.+?)\s+(\d+(?:\.\d+)?)$/.exec(l) ?? (() => { throw new BooksError(`a plan line is pay or receive, who, and an amount: ${l}`); })();
    return { verb: m[1] as PlanLine["verb"], who: m[2], amount: m[3], done: false };
});

const decimalsOf = (amount: string) => (amount.split(".")[1] ?? "").length;
/** An amount as an integer of 10⁻³⁸: fine enough for any token, so that sums and comparisons are exact. */
const exact = (amount: string) => rawUnits(amount, 38);
const isZero = (amount: string) => /^-?0+(\.0+)?$/.test(amount);

/** The movements with the owner's names and, where a plan is given, the line each one matched (spec/movement.md, matched);
    and what does not add up to the plan. A line is used once. */
export function matchPlan(movements: Movement[], names: Map<string, string>, plan?: PlanLine[]): { movements: Movement[]; problems: string[] } {
    const problems: string[] = [];
    // the lines still to be done, by what would be one, the first of them at the end
    const open = grouped([...plan ?? []].reverse().filter(p => !p.done), p => `${p.verb} ${exact(p.amount)} ${p.who}`);
    const matched = movements.map(m => {
        const named = { ...m, party: names.get(m.party.toLowerCase()) ?? m.party };
        // one already matched to an invoice (core/requests.ts) is not looked for in the plan
        if (!plan || (m.movement !== "paid" && m.movement !== "received") || invoiceOf(m)) return named;
        const verb = m.movement === "paid" ? "pay" : "receive", who = named.party || "(no one named)", at = `${verb} ${who} ${m.amount.replace("-", "")}, at ${m.time_utc}`;
        if (unread(m)) return { ...named, matched: "not set beside the plan: its amount could not be read" };
        if (isZero(m.amount)) { problems.push(`MOVED NOTHING: ${at}`); return { ...named, matched: "MOVED 0 (a payment that could not be covered)" }; }
        const line = open.get(`${verb} ${exact(m.amount.replace("-", ""))} ${named.party}`)?.pop();
        if (!line) { problems.push(`NOT IN PLAN: ${at}`); return { ...named, matched: `NOT IN PLAN: ${verb} ${who}` }; }
        line.done = true;
        return { ...named, matched: `plan: ${verb} ${named.party}` };
    });
    for (const p of plan?.filter(p => !p.done) ?? []) problems.push(`IN PLAN, NOT DONE: ${p.verb} ${p.who} ${p.amount}`);
    return { movements: matched, problems };
}

/** The movements a statement or a journal may hold: confirmed ones. An unconfirmed one is refused, or (`unconfirmed`)
    booked under that word. */
function bookable(movements: Movement[], unconfirmed?: boolean): Movement[] {
    const open = movements.filter(m => isProblem(m.checks));
    if (open.length && !unconfirmed) throw new BooksError(`${open.length} of ${movements.length} movements ${open.length === 1 ? "is" : "are"} not confirmed, the first at ${open[0].time_utc}: ${open[0].checks}. Settle them first, or give --unconfirmed to book them marked as such`);
    return movements.filter(m => m.movement !== "opening" && !isZero(m.amount));
}

// ---- the journal ----------------------------------------------------------------------------------------------------

const titled = (rail: string) => rail.split("-").map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
/** A rail's cash account, by which of its balances moved; in books of several tokens each has its own, as dollars and euros make no sum. */
const cashOf = (m: Movement, several?: boolean, side = m.visibility) => `${m.asset.includes("/slip44:") ? "Network coin" : "Stablecoin"} - ${titled(m.rail)} ${side}${several ? ` (${m.asset.split("/").slice(1).join("/")})` : ""}`;
/** What each movement is in the books: the account against the cash account, and its narration. */
const ENTRIES: Record<Movement["movement"], (m: Movement, several?: boolean) => [string, string]> = {
    funded: () => ["Funding clearing", "Funding received"],
    "public to private": (m, several) => [cashOf(m, several, "public"), "Moved to private balance"],
    "private to public": (m, several) => [cashOf(m, several, "public"), "Moved to public balance"],
    paid: m => ["Contractor payments", m.party ? `Payment to ${m.party}` : "Burned"],
    received: m => ["Customer receipts", m.party ? `Payment from ${m.party}` : "Payment received"],
    fee: m => ["Network fees", m.party ? `Fee to ${m.party}` : "Network fee"],
    "to own account": () => ["Transfers between own accounts", "To own account"],
    "from own account": () => ["Transfers between own accounts", "From own account"],
    opening: () => ["Opening balances", "Opening balance"],
};
export const narration = (m: Movement) => `${unread(m) ? "AMOUNT NOT READ: " : isProblem(m.checks) ? "UNCONFIRMED: " : ""}${ENTRIES[m.movement](m)[1]}${invoiceOf(m) ? `, invoice ${invoiceOf(m)}` : ""}`;

const ACCOUNTS = ["Opening balances", "Contractor payments", "Customer receipts", "Funding clearing", "Network fees", "Transfers between own accounts"];
/** The owner's chart, where it names accounts there are: a name with a slip in it would be passed over without a word. */
function chartOf(chart: Record<string, string> = {}): Record<string, string> {
    if (!chart || typeof chart !== "object" || Array.isArray(chart)) throw new BooksError('the chart is not one: it is a JSON object, as {"Network fees": "6200 Fees"}');
    for (const [name, own] of Object.entries(chart)) {
        if (!ACCOUNTS.includes(name) && !/^(Stablecoin|Network coin) - ./.test(name)) throw new BooksError(`the chart has a name for "${name}", and there is no such account: there are ${ACCOUNTS.join(", ")}, and those that begin with "Stablecoin - " or "Network coin - "`);
        if (typeof own !== "string" || !own.trim()) throw new BooksError(`the chart gives "${name}" no name`);
    }
    return chart;
}

/** journal.csv (FORMAT.md): two lines a movement, each naming its token. `chart` gives the owner's own name for a default account. A movement whose amount could
    not be read has its two lines with no amount in them, and says so: the file is what is passed on. */
export function journalCsv(movements: Movement[], o: { chart?: Record<string, string>; unconfirmed?: boolean } = {}): string {
    const lines = ["rail,date,journal,narration,account,debit,credit,party,reference,asset"], count = new Map<string, number>();
    const chart = chartOf(o.chart), account = (name: string) => chart[name] ?? name, several = new Set(movements.map(m => m.asset.toLowerCase())).size > 1;
    bookable(movements, o.unconfirmed);
    for (const m of movements.filter(m => m.movement !== "opening" && (unread(m) || !isZero(m.amount)))) {
        const month = `${m.rail.toUpperCase()}-${m.time_utc.slice(0, 7).replace("-", "")}`, n = (count.get(month) ?? 0) + 1;
        count.set(month, n);
        const out = m.amount.startsWith("-") || (unread(m) && m.movement === "paid"), amount = unread(m) ? "" : m.amount.replace("-", ""), cash = account(cashOf(m, several)), other = account(ENTRIES[m.movement](m, several)[0]);
        const row = (name: string, debit: string, credit: string) =>
            [m.rail, m.time_utc.slice(0, 10), `${month}-${String(n).padStart(4, "0")}`, narration(m), name, debit, credit, inert(m.party), m.transaction, m.asset].map(csvCell).join(",");
        lines.push(row(out ? other : cash, amount, ""), row(out ? cash : other, "", amount));
    }
    return lines.join("\n") + "\n";
}

// ---- bank statements ------------------------------------------------------------------------------------------------

/** One account and asset over the period, as a bank states it: opening plus entries is closing, exactly. */
export interface Statement { id: string; name: string; currency: string; opening: string; closing: string; entries: { id: string; time: string; amount: string; what: string; party: string; detail: string; invoice?: string; kind: "fee" | "own" | "other" }[] }
/** `currency`: of the one asset the read holds, or of each by its id. */
export interface StatementOptions { currency: string | Record<string, string>; round?: number; unconfirmed?: boolean }

const hash = (text: string, length: number) => createHash("sha256").update(text).digest("hex").slice(0, length);

/** The last second of what was read: a period ends where the next begins, and a balance at its end is of the day before that. */
const closes = (c: Covered) => isoSecond(Math.max(seconds(c.from), seconds(c.until) - 1));

/** The read as statements. `currency` is the owner's word for what the token is worth one of: a token is not a currency,
    and no one here decides that it is, nor that two tokens are the same one. With `round`, every amount is rounded to that many places (half to even), and what
    that leaves over is an entry of its own, named; without it, nothing is. */
export function statements(movements: Movement[], balances: Balance[], covered: Covered, o: StatementOptions): Statement[] {
    for (const c of typeof o.currency === "string" ? [o.currency] : Object.values(o.currency)) if (!/^[A-Z]{3}$/.test(c)) throw new BooksError(`a statement's currency is three capital letters (ISO 4217), not "${c}"`);
    const assets = [...new Set(balances.map(b => b.asset))];
    if (typeof o.currency === "string" && assets.length > 1) throw new BooksError(`the read holds ${assets.length} tokens, and "${o.currency}" does not say of which: give a currency for each, as ${assets.map(a => `--currency ${a}=USD`).join(" ")}`);
    const currencyOf = (asset: string) => typeof o.currency === "string" ? o.currency : Object.entries(o.currency).find(([a]) => sameId(a, asset))?.[1] ?? (() => { throw new BooksError(`no currency is given for ${asset}`); })();
    const all = bookable(movements, o.unconfirmed);
    if (!balances.length && !all.length) throw new BooksError("the read states no balance and no movement: there is no statement to make of it");
    const moved = grouped(all, keyOf), stated = new Set(balances.map(keyOf)), none = all.find(m => !stated.has(keyOf(m)));
    if (none) throw new BooksError(`no balance is stated for ${none.account} in ${none.asset}: a bank statement needs an opening and a closing one`);
    return balances.map(b => {
        const places = o.round, kept = (amount: string) => (places === undefined ? trimmed(amount) : rounded(amount, places)), seen = new Map<string, number>(), own = moved.get(keyOf(b)) ?? [];
        // what rounding leaves over is counted from books that add up: a gap in them is no rounding
        if (exact(b.opening) + own.reduce((s, m) => s + exact(m.amount), 0n) !== exact(b.closing)) throw new BooksError(`${b.account} in ${b.asset}: the opening balance and the movements do not add up to the closing balance`);
        const entries: Statement["entries"] = own.map(m => {
            // its number among those of its transaction and block: the same in every export it is in, where a network shows no transaction too
            const at = `${m.transaction} ${m.block}`, n = seen.get(at) ?? 0;
            seen.set(at, n + 1);
            return { id: hash(`${b.account} ${b.asset} ${m.transaction} ${m.block} ${n}`, 32), time: m.time_utc, amount: kept(m.amount), what: narration(m), party: m.party, ...(invoiceOf(m) ? { invoice: invoiceOf(m) } : {}),
                detail: `${m.amount} ${m.asset}, transaction ${m.transaction || "(none shown)"}, block ${m.block}${m.matched && m.matched !== "-" ? `, ${m.matched}` : ""}`,
                kind: m.movement === "fee" ? "fee" : / own account$|public|private/.test(m.movement) ? "own" : "other" };
        });
        const [opening, closing] = [kept(b.opening), kept(b.closing)], left = exact(closing) - exact(opening) - entries.reduce((s, e) => s + exact(e.amount), 0n);
        if (left !== 0n) entries.push({ id: hash(`${b.account} ${b.asset} ${covered.from} ${covered.until} rounding`, 32), time: closes(covered), amount: rounded(units(left, 38), places!), party: "", kind: "other",
            what: "Rounding", detail: `what rounding each of ${entries.length} amounts to ${places} places leaves over` });
        return { id: hash(`${b.account} ${b.asset}`, 20), currency: currencyOf(b.asset), name: `${b.account} ${b.asset.split("/").slice(1).join("/")}`, opening, closing, entries: entries.filter(e => !isZero(e.amount)) };
    });
}
const trimmed = (amount: string) => (amount.includes(".") ? amount.replace(/\.?0+$/, "") : amount).replace(/^-0$/, "0");
function rounded(amount: string, places: number): string {
    const n = exact(amount), step = 10n ** BigInt(38 - places), neg = n < 0n, abs = neg ? -n : n, down = abs / step, rest = abs % step;
    const up = rest * 2n > step || (rest * 2n === step && down % 2n === 1n), r = (down + (up ? 1n : 0n)) * step;
    const text = units(r, 38), point = text.indexOf(".");
    return (neg && r !== 0n ? "-" : "") + (places ? text.slice(0, point + 1 + places) : text.slice(0, point));
}

/** Text as XML may hold it: escaped, and a character XML has no place for (half of an emoji cut in two) as a space. */
const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, " ");
const cut = (text: string, length: number) => (text.length <= length ? text : `${text.slice(0, length - 1)}…`);
/** An address too long for a name field, by its ends. */
const short = (party: string) => (party.length > 32 && !party.includes(" ") ? `${party.slice(0, 14)}..${party.slice(-8)}` : party);

/** The statements as camt.053.001.02, the version most systems import. */
export function camt053(list: Statement[], o: { covered: Covered; madeAt: string }): string {
    const amount = (value: string, currency: string) => {
        const plain = value.replace("-", "");
        if (decimalsOf(plain) > 5 || plain.replace(".", "").length > 18) throw new BooksError(`camt.053 holds at most 5 decimals and 18 digits, and ${value} has more: give --round 2 (what rounding leaves over is stated as an entry)`);
        return `<Amt Ccy="${currency}">${plain}</Amt><CdtDbtInd>${value.startsWith("-") ? "DBIT" : "CRDT"}</CdtDbtInd>`;
    };
    const balance = (code: string, value: string, currency: string, at: string) => `      <Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp>${amount(value, currency)}<Dt><DtTm>${at}</DtTm></Dt></Bal>`;
    const text = (tag: string, value: string, length: number) => `<${tag}>${xml(cut(value, length))}</${tag}>`;
    const entry = (e: Statement["entries"][number], currency: string) => {
        const side = e.amount.startsWith("-") ? "Cdtr" : "Dbtr";
        return `      <Ntry><NtryRef>${e.id}</NtryRef>${amount(e.amount, currency)}<Sts>BOOK</Sts><BookgDt><DtTm>${e.time}</DtTm></BookgDt><ValDt><DtTm>${e.time}</DtTm></ValDt>`
            + `<BkTxCd><Prtry>${text("Cd", e.what, 35)}</Prtry></BkTxCd><NtryDtls><TxDtls>${e.party ? `<RltdPties><${side}>${text("Nm", e.party, 140)}</${side}></RltdPties>` : ""}`
            + `<RmtInf>${text("Ustrd", e.what, 140)}${e.invoice ? `<Strd><CdtrRefInf>${text("Ref", e.invoice, 35)}</CdtrRefInf></Strd>` : ""}</RmtInf></TxDtls></NtryDtls>${text("AddtlNtryInf", e.detail, 500)}</Ntry>`;
    };
    const made = list.map(s => [`    <Stmt>`, `      <Id>${hash(`${s.id} ${o.covered.from} ${o.covered.until}`, 32)}</Id><CreDtTm>${o.madeAt}</CreDtTm><FrToDt><FrDtTm>${o.covered.from}</FrDtTm><ToDtTm>${closes(o.covered)}</ToDtTm></FrToDt>`,
        `      <Acct><Id><Othr><Id>${s.id}</Id></Othr></Id><Ccy>${s.currency}</Ccy>${text("Nm", s.name, 70)}</Acct>`, balance("OPBD", s.opening, s.currency, o.covered.from), balance("CLBD", s.closing, s.currency, closes(o.covered)),
        ...s.entries.map(e => entry(e, s.currency)), `      ${text("AddtlStmtInf", s.name, 500)}`, `    </Stmt>`].join("\n"));
    return `<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">\n  <BkToCstmrStmt>\n    <GrpHdr><MsgId>${hash(made.join("\n"), 32)}</MsgId><CreDtTm>${o.madeAt}</CreDtTm></GrpHdr>\n${made.join("\n")}\n  </BkToCstmrStmt>\n</Document>\n`;
}

/** The statements as OFX 1.0.2, the version accounting programs import most widely. */
export function ofx(list: Statement[], o: { covered: Covered; madeAt: string }): string {
    const time = (iso: string) => `${iso.replace(/[-:TZ]/g, "")}[0:GMT]`, field = (tag: string, value: string) => `<${tag}>${xml(value).replace(/[\r\n]+/g, " ")}`;
    const ascii = (text: string, length: number) => cut(text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/g, "?"), length).replace("…", ".");
    const status = "<STATUS><CODE>0<SEVERITY>INFO</STATUS>";
    const kind = (e: Statement["entries"][number]) => (e.kind === "fee" ? "FEE" : e.kind === "own" ? "XFER" : e.amount.startsWith("-") ? "DEBIT" : "CREDIT");
    const body = list.map((s, i) => [`<STMTTRNRS>`, field("TRNUID", String(i + 1)), status, `<STMTRS>`, field("CURDEF", s.currency), `<BANKACCTFROM><BANKID>000000000${field("ACCTID", s.id)}<ACCTTYPE>CHECKING</BANKACCTFROM>`,
        `<BANKTRANLIST>`, field("DTSTART", time(o.covered.from)), field("DTEND", time(closes(o.covered))),
        ...s.entries.map(e => `<STMTTRN><TRNTYPE>${kind(e)}${field("DTPOSTED", time(e.time))}${field("TRNAMT", e.amount)}${field("FITID", e.id)}${e.invoice ? field("REFNUM", ascii(e.invoice, 32)) : ""}${field("NAME", ascii(short(e.party) || e.what, 32))}${field("MEMO", ascii(`${e.what}: ${e.detail}`, 255))}</STMTTRN>`),
        `</BANKTRANLIST>`, `<LEDGERBAL>${field("BALAMT", s.closing)}${field("DTASOF", time(closes(o.covered)))}</LEDGERBAL>`, `</STMTRS>`, `</STMTTRNRS>`].join("\n"));
    const head = ["OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE", "ENCODING:USASCII", "CHARSET:1252", "COMPRESSION:NONE", "OLDFILEUID:NONE", "NEWFILEUID:NONE"].join("\n");
    return `${head}\n\n<OFX>\n<SIGNONMSGSRSV1><SONRS>${status}${field("DTSERVER", time(o.madeAt))}<LANGUAGE>ENG</SONRS></SIGNONMSGSRSV1>\n<BANKMSGSRSV1>\n${body.join("\n")}\n</BANKMSGSRSV1>\n</OFX>\n`;
}
