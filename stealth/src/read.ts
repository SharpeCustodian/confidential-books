/* Reading a stealth-address owner's books into movement/2: what every stealth method shares.
   1. Find the owner's one-time addresses (ERC-5564: every Announcement from the announcer, matched with the viewing key;
      Umbra and Fluidkey find theirs in umbra.ts and fluidkey.ts). All of them, whenever they were first paid: one paid
      before the period, or before the grant began, can spend in it. The announcements are public and the same for every
      owner, so they are kept between runs where a state folder is given (core/history.ts).
   2. Read each token's moves to and from those addresses; each movement is the OWNER's (its account), through the
      one-time address it touched (its `via`).
   3. Confirm every amount twice: the move's own event, and the step in the one-time address's balance across its block,
      from the second endpoint where one is given (core/ledger.ts).
   Amounts, senders and tokens are public on these networks: what the viewing key adds is WHICH payments are the owner's. */
import { Interface, getAddress, id } from "ethers";
import { AdapterError } from "../../core/adapter.js";
import type { Evm, Log } from "../../core/endpoint.js";
import { each, addressOf, logsIn, topicOf } from "../../core/evm.js";
import type { LogsOf, PublicLog } from "../../core/history.js";
import { bookMoves, type Move } from "../../core/ledger.js";
import { units, type Movement } from "../../core/spec.js";
import { matchAnnouncement } from "./keys.js";

/** The canonical ERC-5564 announcer, at one address on every chain it is deployed to. */
export const ANNOUNCER_ADDRESS = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";
const ANNOUNCER = new Interface(["event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)"]);
const ERC20 = new Interface(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);
const TRANSFER = id("Transfer(address,address,uint256)");

/** A move of the owner's, through one of its one-time addresses; `index` orders those of one block. */
export interface OwnMove extends Move { via: string; index: number }

/** The logs of an announcer or of Umbra: all of them, or those from a later block the owner gives. */
export const allLogs = (a: Evm, network: string, contract: string, from: number | null): LogsOf =>
    ({ network, contract, begins: async () => from === null ? { block: await a.deployedAt(contract, await a.getBlockNumber()), whole: true } : { block: from, whole: false } });

/** The owner's ERC-5564 one-time addresses among the announcer's logs: each announcement's view tag checked with the
    viewing key (it rejects 255 in 256 others with one hash), then the address rebuilt from the spending PUBLIC key. */
export function findErc5564(logs: PublicLog[], viewingPrivateKey: Uint8Array, spendingPublicKey: Uint8Array): string[] {
    const [event, scheme] = [ANNOUNCER.getEvent("Announcement")!.topicHash, `0x${"1".padStart(64, "0")}`], mine = new Set<string>();
    for (const l of logs.filter(l => l.topics[0] === event && l.topics[1] === scheme)) {
        const e = ANNOUNCER.parseLog(l)!, meta: string = e.args.metadata;
        if (meta.length < 4) continue;
        if (matchAnnouncement({ stealthAddress: e.args.stealthAddress, ephemeralPublicKey: e.args.ephemeralPubKey, viewTag: parseInt(meta.slice(2, 4), 16) }, viewingPrivateKey, spendingPublicKey))
            mine.add(getAddress(e.args.stealthAddress));
    }
    return [...mine];
}

/** Every transfer of an ERC-20 to or from the owner's addresses in the blocks; one between two of them, at both ends. */
export async function transferMoves(a: Evm, token: string, addresses: string[], first: number, last: number): Promise<OwnMove[]> {
    const mine = new Set(addresses), read = { what: "transfer log", how: "public event", source: a.host };
    const side = (l: Log, out: boolean): OwnMove => {
        const [from, to] = [l.topics[1], l.topics[2]].map(t => getAddress(addressOf(t))), own = mine.has(from) && mine.has(to), amount = BigInt(l.data);
        return { block: l.blockNumber, index: l.index, tx: l.transactionHash, via: out ? from : to, party: own ? "" : out ? to : from, amount: out ? -amount : amount, read,
            movement: own ? (out ? "to own account" : "from own account") : out ? "paid" : "received" };
    };
    const moves: OwnMove[] = [];
    for (let i = 0; i < addresses.length; i += 200) {                        // endpoints cap how many addresses a query may name
        const some = addresses.slice(i, i + 200).map(topicOf);
        for (const out of [true, false]) {
            const topics = out ? [TRANSFER, some] : [TRANSFER, null, some];
            for (const l of await logsIn((fromBlock, toBlock) => a.getLogs({ address: token, topics, fromBlock, toBlock }), first, last)) moves.push(side(l, out));
        }
    }
    return moves;
}

export const tokenDecimals = async (a: Evm, token: string): Promise<number> =>
    Number(await a.ask<bigint>(ERC20, token, "decimals") ?? (() => { throw new AdapterError("request-invalid", `${token} is not an ERC-20 (it gives no decimals)`); })());
/** What an address holds of an ERC-20 at a block. */
export const tokenBalance = (b: Evm, token: string) => (address: string, block: number) => b.held<bigint>(ERC20, token, "balanceOf", [address], block, 0n);

/** The owner's books of one asset across its one-time addresses: each address's moves confirmed by the steps in that
    address's own balance, then put together in the order they happened, each with the owner's balance across all the
    addresses after it. */
export async function ownerBooks(o: { a: Evm; b: Evm; record: Pick<Movement, "network" | "rail" | "account" | "asset" | "grant">; addresses: string[]; moves: OwnMove[]; decimals: number;
    first: number; last: number; balanceAt(address: string, block: number): Promise<bigint>; held: string }): Promise<{ movements: Movement[]; opening: string; closing: string }> {
    const rows: { move: OwnMove; m: Movement }[] = [];
    let opening = 0n, closing = 0n;
    const of = new Map<string, OwnMove[]>(o.addresses.map(via => [via, []]));
    for (const m of o.moves) of.get(m.via)?.push(m);
    await each(o.addresses, 8, async via => {
        const moves = of.get(via)!.sort(inOrder);
        const r = await bookMoves(moves, { record: { ...o.record, family: "stealth", visibility: "public", via: `${o.record.network}:${via}` }, decimals: o.decimals, first: o.first, last: o.last,
            timeOf: n => o.a.timeOf(n), balanceAt: n => o.balanceAt(via, n), balance: { how: `${o.held} ${via}`, source: o.b.host } });
        opening += r.opening!; closing += r.closing!;                       // public balances: there is nothing to open
        for (const [i, m] of r.movements.entries()) rows.push({ move: moves[i], m });
    });
    let running = opening;
    const movements = rows.sort((x, y) => inOrder(x.move, y.move)).map(({ move, m }) => ({ ...m, balance_after: units(running += move.amount!, o.decimals) }));
    return { movements, opening: units(opening, o.decimals), closing: units(closing, o.decimals) };
}
/** By block, then by place in it; the two ends of one transfer, money out first. */
const inOrder = (x: OwnMove, y: OwnMove) => x.block - y.block || x.index - y.index || Number(x.amount! > 0n) - Number(y.amount! > 0n);
