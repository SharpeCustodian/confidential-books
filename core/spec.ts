/* The spec's shapes (spec/grant.md, spec/movement.md) for the TypeScript readers, and the one way books
   are written as ledger.csv version 2. Shared by every reader written in TypeScript, and by the front door.
   Node built-ins only: a reader imports this file from its own folder, where core's packages are not installed. */
export type Family = "decrypt" | "view" | "observer" | "stealth" | "public";
export type Revocable = "network" | "forward" | "none";

export interface Grant {
    version: "read-grant/0";
    id: string;
    family: Family;
    method: string;
    account?: string;               // absent on an asset-wide grant that reads every account on its assets
    assets?: string[];
    reader?: string;
    material?: { kind: string; fingerprint: string; held_by: string };
    from: string;
    until?: string;
    revocable: Revocable;
    evidence?: Record<string, unknown>;
    issued_by: string;
    issued_at: string;
    statement?: string;             // the account's signature over statementText, for a method whose key the network ties to no account
}

/** Two CAIP ids for the same thing: EVM addresses are case-insensitive (a checksum is only a check); every other
    namespace's ids are compared exactly. */
export const sameId = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && idOf(a) === idOf(b);
const idOf = (id: string) => (id.startsWith("eip155:") ? id.toLowerCase() : id);
/** An account in an asset, as one word: the same for the same two. */
export const keyOf = (x: { account: string; asset: string }): string => `${idOf(x.account)} ${idOf(x.asset)}`;
/** A list by what its members share, each in its order: a long one is gone through once, and not once for each. */
export function grouped<T>(list: Iterable<T>, by: (x: T) => string): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const x of list) { const key = by(x), group = groups.get(key); if (group) group.push(x); else groups.set(key, [x]); }
    return groups;
}

/** What the account signs to state that a grant is its own (spec/grant.md, the statement): everything that decides what is
    read, in words a wallet shows. The fingerprint is in it, so no other key passes under the account's name. */
export const statementText = (g: Grant): string => [
    "I allow my account to be read, as below. This signature moves nothing and cannot spend.", "",
    `Grant: ${g.id}`, `Account: ${g.account}`, `Method: ${g.method}`, `Assets: ${g.assets?.join(", ") ?? "every asset the method reads"}`,
    `Key: ${g.material?.fingerprint}`, `From: ${g.from}`, `Until: ${g.until ?? "no end"}`].join("\n");

/** `of: "total"`: not of this amount alone, but of a sum it is part of (a block's several moves, or all of an account's), which comes
    out right with it. */
export interface Read { what: string; how: string; amount: string; source: string; of?: "total" }

export interface Movement {
    version: "movement/2";
    network: string;
    rail: string;
    family: Family;
    account: string;
    asset: string;
    time_utc: string;
    block: string;
    transaction: string;
    movement: "funded" | "paid" | "received" | "public to private" | "private to public" | "to own account" | "from own account" | "fee" | "opening";
    visibility: "private" | "public";
    party: string;
    via?: string;                   // the address the movement touched, where it is not the account (a stealth address)
    amount: string;
    balance_after: string;
    matched: string;
    reference?: string;             // what the payment carries to say what it is for, or the invoice whose own address it was paid to
    grant: string;
    reads: Read[];
    checks: string;
}

/** Two reads count as two only from two sources (spec/movement.md, rule 3); say so when they are one. A single read says
    why there is no second (spec/movement.md, checks): pass the reason the network allows only one. */
export function checkReads(reads: Read[], oneReadWhy = "no second read of this amount was found"): string {
    if (reads.length < 2) return `ONE READ ONLY: ${oneReadWhy}`;
    const amounts = new Set(reads.map(r => r.amount));
    if (amounts.size > 1) return `TWO READS DISAGREE: ${reads.map(r => `${r.what} ${r.amount}`).join(" vs ")}`;
    const own = reads.filter(r => r.of !== "total"), sources = new Set(own.map(r => r.source));
    // a total can come out right with two wrong amounts in it: it confirms, and is no second read
    if (!own.length) return `ONE READ ONLY: only a total this amount is part of could be read`;
    return own.length < 2 ? ONE_AND_TOTAL : sources.size > 1 ? "two reads agree" : "two reads agree (one source)";
}
export const ONE_AND_TOTAL = "one read, and the total agrees";

/** The checks that are problems (spec/movement.md, checks): reported, never booked as confirmed. */
export const PROBLEMS = ["TWO READS DISAGREE: ", "COULD NOT READ: ", "COULD NOT CONFIRM: ", "NOT SEEN IN THE BALANCE: "] as const;
export const isProblem = (checks: string) => PROBLEMS.some(p => checks.startsWith(p));
/** Which way each kind of movement goes: money in is never below zero, and money out never above it. */
export const COMES_IN: Record<Movement["movement"], boolean> = { funded: true, received: true, "public to private": true, "from own account": true, opening: true, paid: false, "private to public": false, "to own account": false, fee: false };
/** Whether a movement's amount could not be read: it then carries none, and says 0. */
export const unread = (m: Movement) => m.checks.startsWith("COULD NOT READ") && /^-?0+(\.0+)?$/.test(m.amount);

/** What a stranger wrote on a payment, fit to be kept: one line, no control characters, no longer than a sentence or two (and
    cut between characters, never inside one). */
export const noted = (text: string | undefined | null): string | undefined =>
    [...(text ?? "").replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, " ").trim()].slice(0, 200).join("").trim() || undefined;
/** The same in a CSV, and the name a counterparty goes by on its network: a spreadsheet takes a cell that begins so for a formula, and
    this one's author is whoever paid. */
export const inert = (text: string) => (/^[=+\-@\t\r]./s.test(text) ? `'${text}` : text);

const COLUMNS = ["rail", "token", "account", "time_utc", "block", "transaction", "movement", "visibility", "party", "amount", "balance_after",
    "matched", "checks", "network", "family", "asset", "account_id", "grant", "reads", "reference"] as const;
/** A CSV field: quoted where it holds a comma, a quote or a line break. */
export const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
/** The bare address or id at the end of a CAIP-10 account, and the asset's reference at the end of a CAIP-19 asset. */
const tail = (caip: string) => caip.slice(caip.lastIndexOf(":") + 1);

export function ledgerCsv(rows: Movement[]): string {
    const lines = rows.map(m => {
        const v: Record<(typeof COLUMNS)[number], string> = {
            rail: m.rail, token: tail(m.asset), account: tail(m.via ?? m.account), time_utc: m.time_utc, block: m.block, transaction: m.transaction,
            movement: m.movement, visibility: m.visibility, party: inert(m.party), amount: m.amount, balance_after: m.balance_after, matched: inert(m.matched),
            checks: m.checks, network: m.network, family: m.family, asset: m.asset, account_id: m.account, grant: m.grant,
            reference: inert(m.reference ?? ""),
            reads: m.reads.map(r => `${r.what}: ${r.amount} (${r.how}, ${r.source})`).join(" | "),
        };
        return COLUMNS.map(c => csvCell(v[c])).join(",");
    });
    return [COLUMNS.join(","), ...lines].join("\n") + "\n";
}

/** A decimal string in the token's own units back to base units, exactly: the inverse of `units`. */
export function rawUnits(amount: string, decimals: number): bigint {
    const [, neg, whole, frac = ""] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount) ?? [];
    if (whole === undefined || frac.length > decimals) throw new Error(`${amount} is not an amount with ${decimals} decimals`);
    const n = BigInt(whole + frac.padEnd(decimals, "0"));
    return neg ? -n : n;
}

/** A token amount in base units as a decimal string in the token's own units: never a float. */
export function units(raw: bigint, decimals: number): string {
    const neg = raw < 0n, abs = neg ? -raw : raw;
    const s = abs.toString().padStart(decimals + 1, "0");
    const out = decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
    return (neg ? "-" : "") + out;
}

/** Decimal strings to integers on one scale, so sums are exact. */
export function scaled(values: string[]): { scale: number; of: (v: string) => bigint } {
    const scale = values.reduce((most, v) => Math.max(most, (v.split(".")[1] ?? "").length), 0);
    return { scale, of: (v: string) => { const neg = v.startsWith("-"), [i, f = ""] = v.replace("-", "").split("."); const n = BigInt(i + f.padEnd(scale, "0")); return neg ? -n : n; } };
}
/** And back. */
export const decimal = (n: bigint, scale: number) => { const neg = n < 0n, s = (neg ? -n : n).toString().padStart(scale + 1, "0"); return (neg ? "-" : "") + (scale ? `${s.slice(0, -scale)}.${s.slice(-scale)}` : s); };
