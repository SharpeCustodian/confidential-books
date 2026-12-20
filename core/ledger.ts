/* How books are made from what a reader opened, the same on every network: the account's moves confirmed by the steps in
   its balance (bookMoves, where the network gives a balance at a past position), and a period cut from an account's whole
   history (cut, where the network must be replayed). Node built-ins only. */
import { isoSecond, seconds, type Balance, type ReadAnswer, type ReadRequest } from "./adapter.js";
import { checkReads, rawUnits, units, type Movement, type Read } from "./spec.js";

/** One side of a transfer, for the account: its signed amount (null: this reader could not open it, and `unread` says what)
    and how that was read. `also` holds further reads of the same amount. */
export interface Move {
    block: number; tx: string; movement: Movement["movement"]; party: string;
    amount: bigint | null; unread?: string;
    /** what the payment says it is for (spec/movement.md, reference) */
    reference?: string;
    read: Omit<Read, "amount">; also?: Read[];
}
export interface BooksOf {
    /** what every movement of these books says the same; the balance is private unless it says otherwise */
    record: Pick<Movement, "network" | "rail" | "family" | "account" | "asset" | "grant"> & Partial<Pick<Movement, "via" | "visibility">>;
    decimals: number; first: number; last: number;
    /** the account's balance at the end of a block; null where it does not open for this reader */
    balanceAt(block: number): Promise<bigint | null>;
    /** why it does not, where the reader can say */
    unopened?(block: number): string;
    timeOf(block: number): Promise<string>;
    /** how the balance was read, and from where */
    balance: { how: string; source: string };
    /** why a balance from before the reader's time does not open, where the network means it not to: such a step is then a
        read the network does not allow, and not a failed one */
    closedBefore?: string;
}

/** The moves as movements, each read twice: its own amount, and the step in the account's balance across its block. Moves
    that share a block share its step, which confirms each when it equals their sum. With the balance before the first
    block and at the last, null where it does not open. */
export async function bookMoves(moves: Move[], o: BooksOf): Promise<{ movements: Movement[]; opening: bigint | null; closing: bigint | null }> {
    const u = (n: bigint) => units(n, o.decimals), opened = new Map<number, bigint | null>();
    const at = async (block: number) => { if (!opened.has(block)) opened.set(block, await o.balanceAt(block)); return opened.get(block) as bigint | null; };
    const sumOf = (all: Move[]) => all.reduce<bigint | null>((s, m) => s === null || m.amount === null ? null : s + m.amount, 0n);

    let opening = await at(o.first - 1);
    if (opening === null) {
        // closed before the first block: where it opens at the first, what it held before is that less the block's moves
        const there = await at(o.first), moved = sumOf(moves.filter(m => m.block === o.first));
        if (there !== null && moved !== null) opening = there - moved;
    }
    const movements: Movement[] = [];
    let running = opening;
    const blocks = new Map<number, Move[]>();
    for (const m of moves) blocks.set(m.block, [...(blocks.get(m.block) ?? []), m]);
    for (const [block, group] of blocks) {
        const sum = sumOf(group), alone = group.length === 1;
        const before = await at(block - 1), after = await at(block), step = before === null || after === null ? null : after - before;
        for (const m of group) {
            const amount = m.amount ?? (alone ? step : null);          // a move alone in its block moved what the balance did
            const reads: Read[] = m.amount === null ? [] : [{ ...m.read, amount: u(m.amount) }, ...(m.also ?? [])];
            const how = `${o.balance.how} across block ${block}${alone ? "" : `: it moved by the sum of the block's ${group.length} moves`}`;
            if (step !== null && (alone || step === sum)) reads.push({ what: "balance step", how, amount: u(alone ? step : m.amount!), source: o.balance.source, ...(alone ? {} : { of: "total" as const }) });
            const unsettled = m.amount === null ? `COULD NOT READ: ${m.unread ?? "the amount"}`
                : step === null ? (o.closedBefore && before === null && after !== null ? null : `COULD NOT READ: the balance step across block ${block} (${o.unopened?.(before === null ? block - 1 : block) ?? "the balance does not open for this reader"})`)
                : sum === null ? `COULD NOT CONFIRM: another of the moves in block ${block} could not be read, so the block's balance step cannot confirm this one`
                : !alone && step !== sum ? `COULD NOT CONFIRM: the balance moved ${u(step)} across block ${block}; the block's ${group.length} moves add up to ${u(sum)}` : null;
            running = running === null || amount === null ? null : running + amount;
            movements.push({ version: "movement/2", visibility: "private", ...o.record, time_utc: await o.timeOf(block), block: String(block), transaction: m.tx, movement: m.movement, ...(m.reference ? { reference: m.reference } : {}),
                party: m.party, amount: u(amount ?? 0n), balance_after: running === null ? "" : u(running), matched: "-", reads, checks: unsettled ?? checkReads(reads, o.closedBefore) });
        }
        running ??= after;                                              // known again, where it opens again
    }
    return { movements, opening, closing: await at(o.last) };
}

const ZERO = "0x0000000000000000000000000000000000000000";
/** The account's side of each transfer on an EVM token: out, in, or both for a transfer to itself. From the zero address is
    a mint and to it a burn, which `names` calls what they are on this token. `open` gives the transfer's amount as that
    side may read it (null: it does not open, and `why` says why). */
export async function sidesOf<T extends { block: number; tx: string; from: string; to: string }>(account: string, transfers: T[], open: (t: T, out: boolean) => Promise<bigint | null>,
    names: { mint: Movement["movement"]; burn: Movement["movement"] }, read: Move["read"], also?: (t: T) => Promise<Read[]>,
    why: (t: T) => string = () => "the transfer's amount, which does not open for this reader"): Promise<Move[]> {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase(), moves: Move[] = [];
    for (const t of transfers) for (const out of same(t.from, t.to) ? [true, false] : [same(t.from, account)]) {
        const other = out ? t.to : t.from, value = await open(t, out), own = same(t.from, t.to);
        moves.push({ block: t.block, tx: t.tx, party: own || other === ZERO ? "" : other, read, amount: value === null ? null : out ? -value : value,
            unread: why(t), also: await also?.(t),
            movement: own ? (out ? "to own account" : "from own account") : other === ZERO ? (out ? names.burn : names.mint) : out ? "paid" : "received" });
    }
    return moves;
}
/** An ERC-7984 payment its sender cannot cover does not fail: it moves 0 and the transaction succeeds. */
export const unpaid = (movements: Movement[]): string[] => movements.filter(m => m.movement === "paid" && /^-?0(\.0+)?$/.test(m.amount) && !m.checks.startsWith("COULD NOT READ"))
    .map(m => `a payment of 0 in ${m.transaction}: the token moves 0, and the transaction succeeds, when the sender cannot cover a payment`);

/** What of a period can be read, in unix seconds: not before where the history begins (`from`), nor after the last position read,
    whose time is `tip`. */
export function spanOf(period: ReadRequest["period"], o: { tip: string; from?: string | null }): { from: number; until: number } {
    const asked = [seconds(period.from), seconds(period.until)], from = Math.min(asked[1], Math.max(asked[0], o.from ? seconds(o.from) : 0));
    return { from, until: Math.max(from, Math.min(asked[1], seconds(o.tip) + 1)) };
}

/** A period cut from an account's whole history of one asset: the movements in it, and the balance before it and at its
    end, which are the balances after the last movement before each (`start`, where there is none). No balance is stated
    where one of them is not known. `from` is where the history begins, when that is not the account's own beginning; `tip`
    is the time of the last position read; and `held`, where the network can be asked, what it says itself is held there: a movement
    that it left out of the history is nowhere else to be seen. */
export function cut(history: Movement[], req: ReadRequest, o: { account?: string; asset: string; start: string | null; tip: string; from?: string | null; held?: string }): ReadAnswer & { movements: Movement[]; balances: Balance[] } {
    const { from, until } = spanOf(req.period, o), { first, last } = req.positions ?? {};
    const begun = (m: Movement) => seconds(m.time_utc) >= from && (first === undefined || BigInt(m.block) >= BigInt(first));
    const over = (m: Movement) => seconds(m.time_utc) >= until || (last !== undefined && BigInt(m.block) > BigInt(last));
    const after = (all: Movement[]) => (all.length ? all.at(-1)!.balance_after : o.start);
    const opening = after(history.filter(m => !begun(m) && !over(m))), closing = after(history.filter(m => !over(m))), made = after(history);
    const missing = o.held !== undefined && made && rawUnits(made, 38) !== rawUnits(o.held, 38) ? [`COULD NOT CONFIRM: the network holds ${o.held} of ${o.asset} for the account, and all it shows to have moved makes ${made}: something that moved is not shown, and when is not known`] : [];
    return { movements: history.filter(m => begun(m) && !over(m)), balances: opening && closing ? [{ account: o.account ?? req.grant.account!, asset: o.asset, opening, closing }] : [],
        covered: { from: isoSecond(from), until: isoSecond(until), ...(first === undefined ? {} : { first }), ...(last === undefined ? {} : { last }) }, ...(missing.length ? { problems: missing } : {}) };
}
