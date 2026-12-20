/* Months made up at random, for the tests: what was held, what moved and when is decided here, and so is known. The same seed makes
   the same months. */
import { bookMoves, type Move } from "../ledger.js";

/** Numbers that look random and come again with the same seed. */
export function random(seed: number) {
    let state = seed;
    const any = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (lo: number, hi: number) => lo + Math.floor(any() * (hi - lo + 1));
    return { int, pick: <T>(list: readonly T[]) => list[int(0, list.length - 1)], chance: (p: number) => any() < p,
        big: (bits: number) => { let x = 0n; for (let i = 0; i < bits; i += 30) x = (x << 30n) | BigInt(int(0, 2 ** 30 - 1)); return x & ((1n << BigInt(bits)) - 1n); } };
}
export type Random = ReturnType<typeof random>;
export const iso = (t: number) => new Date(t * 1000).toISOString().replace(".000Z", "Z"), START = Date.parse("2026-12-01T00:00:00Z") / 1000, END = Date.parse("2027-01-01T00:00:00Z") / 1000;
/** Who a payment was to or from, as a stranger may have written it: for a spreadsheet, for an XML file, and in what no file should hold. */
const PARTIES = ["0xAlice", "0xBob", "hidden", "", "=1+1", 'a "quoted", name', "<&>", "]]><x/>", "two\nlines", "a\tb\r", "\u0000\u0007\u001b[31m", "\ud800 alone", "\ufffe", "Zoë 日本 🧾", "\u202egnp.exe", "@x", "n".repeat(400)];

export interface Month { decimals: number; opening: bigint; moves: { block: number; tx: string; amount: bigint; party: string }[]; first: number; last: number; time(block: number): number; after: bigint[]; least: bigint; account: string; asset: string }
/** A month: how many decimals, how much was held, and what moved, with several moves in one block now and then, and none of them
    ever more than there is. */
export function month({ int, pick, chance, big }: Random, small = false): Month {
    const decimals = pick([0, 2, 6, 6, 6, 7, 8, 18]), size = () => pick([() => 1n, () => big(8), () => big(30), () => big(40), ...(small ? [] : [() => big(64), () => big(100)]), () => 0n, () => 10n ** BigInt(decimals) * BigInt(int(1, 5000))])();
    const first = int(100, 10_000), pace = pick([1, 2, 12, 600]), from = START + int(0, 3 * 86400), time = (b: number) => from + (b - first) * pace, room = Math.floor((END - 1 - from) / pace);
    const n = pick([0, 1, 2, int(3, 12), int(13, 60)]), blocks = Array.from({ length: n }, () => first + int(0, Math.min(room, 5_000))).sort((a, b) => a - b);
    for (let i = 1; i < n; i++) if (chance(0.25)) blocks[i] = blocks[i - 1];
    blocks.sort((a, b) => a - b);
    const opening = chance(0.2) ? 0n : size(); let held = opening, least = opening; const after: bigint[] = [];
    const moves = blocks.map((block, i) => {
        const want = size(), out = chance(0.5) && held > 0n, amount = out ? -(want > held ? held : want) : want;
        held += amount; after.push(held); if (held < least) least = held;
        return { block, tx: chance(0.1) ? "" : `0x${(i + 1).toString(16)}${block}`, amount, party: pick(PARTIES) };
    });
    return { decimals, opening, moves, first, last: Math.max(first, ...blocks) + int(0, 5), time, after, least, account: "eip155:1:0x00000000000000000000000000000000000000a1", asset: "eip155:1/erc7984:0x00000000000000000000000000000000000000c1" };
}
/** The books a reader makes of it; `balance` is what the network says was held at the end of a block. */
export const book = (m: Month, balance: (block: number) => bigint = b => m.moves.reduce((s, x, i) => (x.block <= b ? m.after[i] : s), m.opening)) => bookMoves(m.moves.map((x): Move => ({ block: x.block, tx: x.tx, movement: x.amount < 0n ? "paid" : "received", party: x.party, amount: x.amount, read: { what: "transfer", how: "made up", source: "one" } })), {
    record: { network: "eip155:1", rail: "made-up", family: "decrypt", account: m.account, asset: m.asset, grant: "g" }, decimals: m.decimals, first: m.first, last: m.last, balance: { how: "balance", source: "two" },
    balanceAt: async b => balance(b), timeOf: async b => iso(m.time(b)) });
