/* What every adapter written in TypeScript shares (spec/adapter.md): read the one request from standard input, answer
   with one result on standard output, and turn a period of time into the network's own positions. Node built-ins only:
   an adapter imports this file from its own folder, where core's packages are not installed. */
import { readFileSync } from "node:fs";
import type { Grant, Movement } from "./spec.js";

export type ErrorCode = "method-unsupported" | "material-refused" | "access-refused" | "period-unavailable" | "endpoint-failed"
    | "request-invalid" | "internal";

/** A failure the adapter can name: it becomes the result's `error` (spec/adapter.md, the result). */
export class AdapterError extends Error {
    /** `cause`: what the endpoint or the library itself said, where the message says more than that. */
    constructor(readonly code: ErrorCode, message: string, cause?: unknown) { super(message, cause === undefined ? undefined : { cause }); }
}

/** One list at the end of another. Not `to.push(...more)`: what is handed over so can be too many for one call. */
export function add<T>(to: T[], more: readonly T[]): void { for (const x of more) to.push(x); }
/** Whether a text outgrew what Node can hold in one (some 500 million characters), and how that is said. */
export const outgrew = (e: unknown): boolean => /Invalid string length|Cannot create a string longer/.test((e as Error | undefined)?.message ?? "");
export const TOO_LONG = "more movements than fit in one piece (about half a million): take a shorter period at a time";

export interface Period { from: string; until: string }
export interface Positions { first?: string; last?: string }
export interface ReadRequest {
    version: "read-request/0";
    action: "read" | "check" | "watch";
    grant: Grant;
    material: string | null;
    period: Period;
    positions?: Positions;
    endpoints: string[];
    settings: Record<string, unknown>;
    state?: string;
    references?: string[];          // invoices whose own addresses are the account's too (spec/payment-request.md)
    prove?: "movements" | Shows;    // answer with a proof of what is read (spec/proof.md), showing this much: asked only of a method that makes one, for one account
    fees?: true;                    // list the network fees as well: asked only of a method whose account pays them in another coin than what is read
}
/** A network fee that was paid for what the account did, in another coin than what is read. It moved nothing of what is read, and what it
    was worth is for whoever has a price. */
export interface NetworkFee { time_utc: string; transaction: string; asset: string; amount: string }
/** What lets someone with no key read the same again (spec/proof.md). What is in it is the adapter's own. */
export type Proof = Record<string, unknown>;
/** What `confirm` is asked with: the same read, with a proof where the key was, and no one's key. */
export interface ConfirmRequest { version: "confirm-request/0"; method: string; grant: string; account: string; assets?: string[]; period: Period; proof: Proof; shows: "movements" | Shows; endpoints: string[]; settings: Record<string, unknown>; state?: string }
/** What is shown where it is less than every movement (spec/summary.md): what came and went, of each kind together; what was held
    before and after; or only that at least so much was, at the end or at every moment of the period. */
export type Shows = "totals" | "balances" | { at_least: string } | { never_below: string };
export type Kind = "movements" | "totals" | "balances" | "at_least" | "never_below";
export const kindOf = (shows: "movements" | Shows): Kind => typeof shows === "string" ? shows : "at_least" in shows ? "at_least" : "never_below";
/** The amount of the last two; none of the others. */
export const floorOf = (shows: "movements" | Shows): string | undefined => typeof shows === "string" ? undefined : "at_least" in shows ? shows.at_least : shows.never_below;
/** In words: "at least". */
export const called = (shows: "movements" | Shows) => kindOf(shows).replace("_", " ");
/** One account in one asset, shown so. What a proof does not show of it is not there. */
export interface Line { account: string; asset: string; opening?: string; closing?: string; totals?: Total[]; at_least?: string; never_below?: string }
/** The movements of one kind: how many, and what they come to, signed as they are. */
export interface Total { movement: string; count: number; amount?: string }
/** What `confirm` answers where it is asked for less than every movement. */
export interface LessAnswer { summary: Line[]; covered: Covered; notes?: string[] }
/** What `receive` is asked with: how a payment of one invoice is to be made, so that the read can tell which it was. */
export interface ReceiveRequest { version: "receive-request/0"; grant: Grant; material: string | null; asset: string; reference: string; amount?: string; endpoints: string[]; settings: Record<string, unknown> }
/** Where to pay, and what says which payment it is: an address of its own, a note the payer puts on it, or nothing. */
export interface Receive { to: string; uri?: string; carry: { in: "address" | "note" | "nothing"; value?: string; how?: string; announcement?: Record<string, string> } }
/** What `sync` is asked with (spec/history.md): a source of public history, and no one's key. */
export interface SyncRequest { version: "sync-request/0"; method: string; network: string; asset?: string; endpoints: string[]; settings: Record<string, unknown>; state: string }
export interface SyncAnswer { source: string; through: string; time: string; added: number }
export interface Balance { account: string; asset: string; opening: string; closing: string }
export interface Covered { from: string; until: string; first?: string; last?: string; stopped?: string; final?: string }   // stopped: why the read ended short; final: the time after which the network can still undo what it shows
export interface ReadAnswer { movements: Movement[]; balances?: Balance[]; covered: Covered; notes?: string[]; problems?: string[]; proof?: Proof; fees?: NetworkFee[] }
export interface CheckAnswer { live: boolean; until: string | null; how: string }

export interface Handlers {
    read: (req: ReadRequest) => Promise<ReadAnswer>;
    check?: (req: ReadRequest) => Promise<CheckAnswer>;
    watch?: (req: ReadRequest) => Promise<void>;
    sync?: (req: SyncRequest) => Promise<SyncAnswer>;
    receive?: (req: ReceiveRequest) => Promise<Receive>;
    confirm?: (req: ConfirmRequest) => Promise<ReadAnswer | LessAnswer>;
}

/** Answer the one request on standard input, then exit. `manifest` is the adapter's adapter.json (a URL from
    import.meta.url, so the adapter can be run from any folder). Nothing secret is ever written: a failure carries only
    its message, which the adapter must word without material. */
export async function serve(manifest: URL, handlers: Handlers): Promise<never> {
    const { name, release } = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; release: string };
    // standard output carries the one result: whatever else is printed (libraries log) goes to the log
    console.log = console.info = console.debug = console.error;
    const write = (result: object, code: number): never => {
        process.stdout.write(JSON.stringify({ version: "read-result/0", ...result }) + "\n", () => process.exit(code));
        return undefined as never;
    };
    try {
        let text = "";
        process.stdin.setEncoding("utf8");            // a character split between two chunks stays whole
        for await (const chunk of process.stdin) text += chunk;
        let req: ReadRequest;
        try { req = JSON.parse(text); } catch { throw new AdapterError("request-invalid", "the request is not JSON"); }
        if ((req as { version?: string })?.version === "sync-request/0") {
            if (!handlers.sync) throw new AdapterError("request-invalid", "this adapter keeps no public history");
            return write({ adapter: { name, release }, sync: await handlers.sync(req as unknown as SyncRequest) }, 0);
        }
        if ((req as { version?: string })?.version === "receive-request/0") {
            if (!handlers.receive) throw new AdapterError("request-invalid", "this adapter does not say how to be paid");
            return write({ adapter: { name, release }, receive: await handlers.receive(req as unknown as ReceiveRequest) }, 0);
        }
        if ((req as { version?: string })?.version === "confirm-request/0") {
            if (!handlers.confirm) throw new AdapterError("request-invalid", "this adapter makes no proofs, and reads none");
            return write({ adapter: { name, release }, ...await handlers.confirm(req as unknown as ConfirmRequest) }, 0);
        }
        if (req?.version !== "read-request/0") throw new AdapterError("request-invalid", "the request is not a read-request/0");
        if (req.action === "check") {
            if (!handlers.check) throw new AdapterError("request-invalid", "this adapter does not answer check");
            return write({ adapter: { name, release }, check: await handlers.check(req) }, 0);
        }
        if (req.action === "watch") {
            if (!handlers.watch) throw new AdapterError("request-invalid", "this adapter does not watch");
            await handlers.watch(req);
            return write({ adapter: { name, release }, movements: [], covered: { from: req.period.from, until: req.period.from } }, 0);
        }
        const answer = await handlers.read(req);
        return write({ adapter: { name, release }, ...answer }, 0);
    } catch (thrown) {
        const e = outgrew(thrown) ? new AdapterError("period-unavailable", `the answer holds ${TOO_LONG}`) : thrown, known = e instanceof AdapterError;
        // a library's own words can hold the address it asked, and an address a key
        const message = known ? withoutPaths(e.message) : reason(e);
        process.stderr.write(`${known ? "" : "unexpected: "}${message}\n`);
        return write({ error: { code: known ? e.code : "internal", message: message.slice(0, 2000) } }, 1);
    }
}

/** Text with no more of an address in it than its host: a name, a path or a query can be a key. */
export const withoutPaths = (text: string) => text.replace(/\b([a-z]+:\/\/)(?:[^\s\/@]*@)?([^\s\/?#"'()]+)[^\s"'()]*/gi, "$1$2");

/** What a failure says, fit for a result: what the endpoint or the library itself said, on one line, without the request
    (which libraries append) and with every URL cut to its host, as a path or query may carry a key. */
export function reason(e: unknown): string {
    const x = e as { message?: string; shortMessage?: string; details?: string; status?: unknown; error?: { message?: string };
        info?: { responseStatus?: string; error?: { message?: string } }; cause?: { message?: string; code?: string } };
    const said = [x?.shortMessage ?? x?.message ?? String(e), x?.details, x?.status && `status ${x.status}`, x?.error?.message, x?.info?.responseStatus, x?.info?.error?.message,
        x?.cause?.code, x?.cause?.message].filter(Boolean).map(s => withoutPaths(String(s).replace(/\s+/g, " ")));
    return [...new Set(said)].join("; ").slice(0, 300);
}

/** Ask an endpoint, and ask again after a wait when it is busy (a rate limit) or briefly unreachable. Any other failure,
    or one that outlasts the waits (in seconds), is thrown to the caller. */
export async function patiently<T>(ask: () => Promise<T>, waits = [1, 2, 4, 8, 16, 32]): Promise<T> {
    for (const s of waits) {
        let asked = 0;                                                  // how long the endpoint itself asks to be left alone for
        try { return await ask(); } catch (e) { if (!isBusy(e)) throw e; asked = Math.min(60, Number((e as { retryAfter?: unknown }).retryAfter) || 0); }
        await new Promise(r => setTimeout(r, Math.max(s, asked) * 1000));
    }
    return ask();
}
/** The one answer of two endpoints: each is asked, at once, and `one` gives what they both say, or nothing where that is nothing. They are
    asked again where they differ, as one can be a moment behind. */
export async function agreed<T>(hosts: [string, string], what: string, ask: [() => Promise<T>, () => Promise<T>], one: (a: T, b: T) => T | undefined): Promise<T> {
    for (const wait of [1, 2, 4, 0]) {
        const [a, b] = await Promise.all(ask.map(f => f())), answer = one(a, b);
        if (answer !== undefined) return answer;
        await new Promise(r => setTimeout(r, wait * 1000));
    }
    throw new AdapterError("endpoint-failed", `${hosts.join(" and ")} do not give the same answer to ${what}: one of them is wrong or behind, and nothing says which. Read again, or with another`);
}
/** Whether an endpoint said it is asked too often, and not that it was asked for too much: the two are worded alike. */
export const isRateLimit = (text: string) => /\b429\b|rate.?limit|request (rate|count) exceeded|too many requests|throttl|compute units/i.test(text);
/** Busy, or briefly unreachable: a connection dropped, or left without an answer until the request gave up on it (an endpoint's
    own "timed out" is of a question too large for it, and is not asked again as it was). A failure named already has been
    waited on. */
const isBusy = (e: unknown) => !(e instanceof AdapterError) && (isRateLimit(reason(e)) || /\b(50[234]|52[0-3])\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket hang up|other side closed|aborted due to timeout/i.test(reason(e)));

/** A setting the request must carry (spec/adapter.md, settings). */
export function setting<T>(req: { settings: Record<string, unknown> }, name: string, fallback?: T): T {
    const v = req.settings?.[name];
    if (v === undefined || v === null || v === "") {
        if (fallback !== undefined) return fallback;
        throw new AdapterError("request-invalid", `the setting "${name}" is required`);
    }
    return v as T;
}

/** The material file's text, trimmed. */
export function materialText(req: { material: string | null }): string {
    if (!req.material) throw new AdapterError("material-refused", "this method needs material and none was given");
    try { return readFileSync(req.material, "utf8").trim(); }
    catch { throw new AdapterError("material-refused", "the material file cannot be read"); }
}

/** A time as the records write it: UTC, to the second. */
export const isoSecond = (t: Date | number | string): string =>
    new Date(typeof t === "number" ? t * 1000 : t).toISOString().replace(/\.\d{3}Z$/, "Z");
export const seconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/** The first position whose time is at or after `t` (unix seconds), between `lo` and `hi` inclusive, or hi + 1 when none
    is. `timeAt` gives a position's time, or null for a position that holds nothing (a skipped slot): such a position is
    passed over towards `hi`. Positions are assumed in time order, as every network's are. Each question is aimed by the pace of
    the last two answers, and a little further each time it falls on the same side, so that the other side closes too; where
    the pace says nothing, or after forty such questions, it halves what is left. */
export async function firstAtOrAfter(t: number, lo: number, hi: number, timeAt: (n: number) => Promise<number | null>): Promise<number> {
    let a = lo, b = hi + 1, side = 0, run = 0;                  // the answer lies in [a, b]; how often in a row it was beyond, or not
    let last: { n: number; time: number } | undefined, pace = 0;
    for (let asked = 0; a < b; asked++) {
        const aimed = pace > 0 && asked < 40 ? Math.round(last!.n + (t - last!.time) / pace) + side * (2 ** run - 1) : NaN;
        const n = asked === 0 ? hi : asked === 1 ? lo : aimed >= a && aimed < b ? aimed : a + Math.floor((b - a) / 2);
        let k = n, time: number | null = null;
        while (k <= hi && (time = await timeAt(k)) === null) k++;
        const beyond = time !== null && time < t;
        if (time !== null) { if (last && last.time !== time) pace = (time - last.time) / (k - last.n); last = { n: k, time }; }
        if (beyond) a = Math.max(a, k + 1); else b = Math.min(b, n);      // nothing at or after n holds an earlier time
        run = side === (beyond ? 1 : -1) ? run + 1 : 1;
        side = beyond ? 1 : -1;
    }
    return a;
}

/** The positions a request covers: the period mapped onto [earliest, latest], narrowed by `positions` when given.
    `first > last` when the period holds no position. `covered.until` is the period's own end when the network has
    passed it, and just after the latest position's time otherwise: a read of a month still running covers what has
    happened, and says so. */
export async function positionsFor(req: Pick<ReadRequest, "period" | "positions">, earliest: number, latest: number, timeAt: (n: number) => Promise<number | null>):
    Promise<{ first: number; last: number; covered: Covered }> {
    const from = seconds(req.period.from), until = seconds(req.period.until);
    const latestTime = await timeAt(latest);
    const reached = latestTime !== null && latestTime >= until;
    let first = await firstAtOrAfter(from, earliest, latest, timeAt);
    let last = reached ? (await firstAtOrAfter(until, first, latest, timeAt)) - 1 : latest;
    if (req.positions?.first !== undefined) first = Math.max(first, Number(req.positions.first));
    if (req.positions?.last !== undefined) last = Math.min(last, Number(req.positions.last));
    const covered: Covered = { from: req.period.from, until: reached ? req.period.until : isoSecond(Math.max(from, (latestTime ?? from) + 1)) };
    return first > last ? { first, last, covered } : { first, last, covered: { ...covered, first: String(first), last: String(last) } };
}
