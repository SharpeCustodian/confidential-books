/* What every adapter on an EVM chain shares: reading logs from endpoints that cap a query, mapping a period onto blocks,
   and checking an account's signed statement. Written against the little of a provider it needs (ethers' JsonRpcProvider
   has it), with Node built-ins only, as adapters import it from their own folders. */
import { AdapterError, add, isRateLimit, isoSecond, patiently, positionsFor, reason, seconds, type Covered, type NetworkFee, type ReadRequest } from "./adapter.js";
import { statementText, units, type Grant, type Movement } from "./spec.js";

export interface BlockSource {
    getBlockNumber(): Promise<number>;
    getBlock(n: number | "finalized"): Promise<{ number: number; hash: string | null; timestamp: number | bigint } | null>;
}

/** What was said, without the name of who said it: a host's name is no part of its answer. */
const said = (e: unknown) => reason(e instanceof AdapterError && e.cause ? e.cause : e);

/** Whether an endpoint refused a log query for its size (each words it differently: a range cap, a result cap, a query
    that ran too long). */
export const isRangeRefusal = (e: unknown): boolean => !isRateLimit(said(e)) &&
    /range|limit|too (large|many|big|wide)|\b413\b|exceed|more than \d+ results|time(d )?-?out|took too long/i.test(said(e));

/** The number of blocks an endpoint says it takes at once, where its refusal says one and it is less than was asked. One that
    counts results, not blocks, says nothing of the next stretch. */
export function statedRange(e: unknown, asked: number): number | undefined {
    const text = said(e).replace(/\bstatus \d+/g, "");
    if (!/range|blocks/i.test(text) || /results?\b|\blogs\b|events|response/i.test(text)) return undefined;
    const numbers = [...text.matchAll(/(?<![\w.-])(\d{1,3}(?:,\d{3})+|\d+)(k)?\b/gi)].map(m => Number(m[1].replaceAll(",", "")) * (m[2] ? 1000 : 1)).filter(n => n >= 10 && n < asked);
    return numbers.length ? Math.min(...numbers) : undefined;
}

/** Whether an endpoint refused a call at a past block because it no longer keeps that block's state (it is not an
    archive node: public endpoints often keep only the last few minutes, or hours). */
export const isPrunedState = (e: unknown): boolean =>
    /missing trie node|historical state .*(not available|unavailable)|state (is )?(not available|unavailable|pruned)|required historical state|archive (node|request|access|data)/i.test(said(e));

/** Every log from `from` to `to`, in order, in pages the endpoint accepts: a page it refuses for its size is asked again at the size
    it says it takes, or halved where it says none; a busy endpoint is asked again after a wait, at the same size. After a run of good pages a larger one is
    tried again (one crowded stretch must not slow the rest), each time after a longer run. A single block it still refuses
    fails the read. Nothing is skipped. `span`, where the network's page size is known, is the first page's size: some
    endpoints answer an oversized query slowly rather than refuse it. With `onPage`, each page is given to it as it arrives,
    with the block it reaches, and nothing is returned. */
export async function logsIn<T>(get: (from: number, to: number) => Promise<T[]>, from: number, to: number, span = to - from + 1,
    onPage?: (page: T[], through: number) => void | Promise<void>): Promise<T[]> {
    const out: T[] = [];
    let largest = span, good = 0, patience = 16, grown = false;
    for (let at = from; at <= to;) {
        const end = Math.min(to, at + span - 1);
        let page: T[];
        try { page = await patiently(() => get(at, end)); }
        catch (e) {
            if (e instanceof AdapterError && e.code !== "endpoint-failed") throw e;      // named already: the endpoint keeps no logs that old
            if (!isRangeRefusal(e)) throw new AdapterError("endpoint-failed", `the endpoint failed a log query (blocks ${at} to ${end}): ${reason(e)}`);
            if (end === at) throw new AdapterError("endpoint-failed", `the endpoint refuses the logs of block ${at} even alone: ${reason(e)}`);
            const asked = end - at + 1, stated = statedRange(e, asked);
            if (stated) largest = stated;                            // no use trying a larger one again
            else if (grown) patience *= 2;                           // a larger page was tried too soon
            span = stated ?? Math.max(1, Math.floor(asked / 2)); good = 0; grown = false;
            continue;
        }
        if (onPage) await onPage(page, end);
        else add(out, page);
        at = end + 1; grown = false;
        if (++good >= patience && span < largest) { span = Math.min(largest, span * 2); good = 0; grown = true; }
    }
    return out;
}

/** The earliest block the endpoint still answers for: 0 on an archive node; later on a node that prunes old history (Base
    Sepolia's public endpoint answers from block 60,000,000). A block it refuses twice counts as pruned. */
export async function earliestBlock(chain: BlockSource, latest: number): Promise<number> {
    const answers = async (n: number) => {
        for (let tries = 0; tries < 2; tries++) { try { return (await patiently(() => chain.getBlock(n))) !== null; } catch { /* asked again once, then taken as pruned */ } }
        return false;
    };
    if (await answers(0)) return 0;
    if (!(await answers(latest))) throw new AdapterError("endpoint-failed", "the endpoint answers for no block, not even its latest");
    let lo = 0, hi = latest;                                // lo refused, hi answered
    while (hi - lo > 1) { const mid = lo + Math.floor((hi - lo) / 2); if (await answers(mid)) hi = mid; else lo = mid; }
    return hi;
}

/** The blocks a request covers, by the blocks' own timestamps (spec/adapter.md, period and positions), within what the
    endpoint keeps: a period that begins before its earliest block is covered from that block, and the coverage says so. */
export async function blocksFor(req: Pick<ReadRequest, "period" | "positions">, chain: BlockSource) {
    const latest = await patiently(() => chain.getBlockNumber()).catch(e => { throw new AdapterError("endpoint-failed", `the endpoint did not give its latest block: ${reason(e)}`); });
    const earliest = await earliestBlock(chain, latest);
    const times = new Map<number, number>();
    const timeAt = async (n: number) => {
        if (!times.has(n)) {
            const given = () => patiently(() => chain.getBlock(n)).catch(e => { throw new AdapterError("endpoint-failed", `the endpoint did not give block ${n}: ${reason(e)}`); });
            let b = await given();
            // one of an endpoint's nodes can be a moment behind the one that named its latest block
            for (const wait of n === latest ? [1, 2, 4] : []) { if (b) break; await new Promise(r => setTimeout(r, wait * 1000)); b = await given(); }
            // an EVM chain skips no number: passed over, a block that is missing would move the period's edge without a word
            if (!b) throw new AdapterError("endpoint-failed", `the endpoint has no block ${n}, though it has those on both sides of it`);
            times.set(n, Number(b.timestamp));
        }
        return times.get(n)!;
    };
    const span = await positionsFor(req, earliest, latest, timeAt);
    const kept = earliest > 0 ? await timeAt(earliest) : null;
    if (kept !== null && kept > seconds(req.period.from)) span.covered.from = isoSecond(kept);
    if (span.first <= span.last) Object.assign(span.covered, await finalAt(chain, span.last));
    return span;
}
/** The time up to which a read covers whose last block is `last`, short of the network's present: the next block's, or, where the two
    share a second, the second after it. */
export async function endOf(chain: { timeOf(block: number): Promise<string> }, last: number): Promise<string> {
    const [own, next] = [seconds(await chain.timeOf(last)), seconds(await chain.timeOf(last + 1))];
    return isoSecond(Math.max(own + 1, next));
}
/** Where a read reaches past the last block the network calls final, that block's time: what came after can still be undone. Nothing
    where all of it is final, or the endpoint does not know the word. */
export async function finalAt(chain: BlockSource, last: number): Promise<Pick<Covered, "final">> {
    const b = await patiently(() => chain.getBlock("finalized")).catch(() => null);
    return b && Number(b.number) < last ? { final: isoSecond(Number(b.timestamp)) } : {};
}

/** The account's signed statement (spec/grant.md): its own signature over the grant, checked for an ordinary account by
    recovering the signer, and for a contract wallet by asking the contract (EIP-1271). `eth` is what the check needs of
    the adapter's own library: ethers' verifyMessage and hashMessage, and its provider's call. */
export async function checkStatement(grant: Grant, eth: { verifyMessage(text: string, signature: string): string; hashMessage(text: string): string;
    call(tx: { to: string; data: string }): Promise<string> }): Promise<void> {
    const account = grant.account!.split(":")[2], text = statementText(grant), signature = grant.statement!;
    try { if (eth.verifyMessage(text, signature).toLowerCase() === account.toLowerCase()) return; } catch { /* not an ordinary signature: perhaps a contract wallet's */ }
    const body = signature.slice(2), word = (n: number) => n.toString(16).padStart(64, "0");
    const data = "0x1626ba7e" + eth.hashMessage(text).slice(2) + word(64) + word(body.length / 2) + body.padEnd(Math.ceil(body.length / 64) * 64, "0");
    const answer = await patiently(() => eth.call({ to: account, data })).catch(e => {
        if (/revert/i.test(reason(e))) return "0x";              // the contract refuses the signature, or answers no such question
        throw new AdapterError("endpoint-failed", `the endpoint did not answer whether ${account} signed the grant's statement: ${reason(e)}`);
    });
    if (!answer.startsWith("0x1626ba7e")) throw new AdapterError("material-refused", `the grant's statement is not signed by ${account}: nothing shows that this key is the account's`);
}

/** A 32-byte topic for an address (an indexed address in a log). */
export const topicOf = (address: string) => "0x" + address.slice(2).toLowerCase().padStart(64, "0");
/** The address in a 32-byte topic. */
export const addressOf = (topic: string) => "0x" + topic.slice(26);

/** Run over a list, `n` at a time. */
export async function each<T>(all: Iterable<T>, n: number, f: (x: T) => Promise<void>): Promise<void> {
    const left = all[Symbol.iterator]();
    await Promise.all(Array.from({ length: n }, async () => { for (let x = left.next(); !x.done; x = left.next()) await f(x.value); }));
}
/** The network fees of the transactions an account's movements are in, in the chain's own coin (`coin`, a CAIP-19 id; 18 decimals): of those the
    account sent itself, as one that another sent for it cost it nothing. */
export async function feesOf(chain: { receipt(tx: string): Promise<{ from: string; fee: bigint }> }, account: string, movements: Movement[], coin: string): Promise<NetworkFee[]> {
    const times = new Map(movements.map(m => [m.transaction, m.time_utc])), fees = new Map<string, NetworkFee>();
    await each(times, 8, async ([tx, time_utc]) => {
        const { from, fee } = await chain.receipt(tx);
        if (from.toLowerCase() === account.toLowerCase()) fees.set(tx, { time_utc, transaction: tx, asset: coin, amount: units(fee, 18) });
    });
    return [...times.keys()].flatMap(tx => fees.get(tx) ?? []);
}
