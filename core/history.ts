/* Public history kept between runs (spec/history.md): every log of one contract, so that a read which must replay the
   contract from its deployment fetches only what is new. The file holds what anyone can fetch, for the whole contract and
   never for one account; only blocks the network calls final; and nothing decrypted. Its marks are a chain: a read checks
   all of it, and `syncLogs`, which keeps it up to date, its end alone. Node built-ins only, as adapters import it. */
import { createHash, type Hash } from "node:crypto";
import { closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AdapterError, isRateLimit, isoSecond, patiently, reason } from "./adapter.js";
import { logsIn, type BlockSource } from "./evm.js";
import { letGo, still, take } from "./lock.js";

export interface PublicLog { blockNumber: number; index: number; transactionHash: string; topics: readonly string[]; data: string }
export interface LogSource extends BlockSource { getLogs(filter: { address: string; fromBlock: number; toBlock: number }): Promise<readonly PublicLog[]> }
/** Where a source's history begins: the block, and whether the source has nothing older. */
export interface Beginning { block: number; whole: boolean }

// ---- the file ---------------------------------------------------------------------------------------------------------

interface Mark { through: number; hash: string; sha256: string }
/** Where a file holds up to: its last sound mark, which begins at byte `last` (none yet: the header alone), and the byte it
    ends at. */
interface Sound { mark?: Mark; sha: string; last: number; end: number }

const MB = 1 << 20;
const digest = (before: string, lines: Buffer) => createHash("sha256").update(before).update(lines).digest("hex");
const markOf = (line: string): Mark | null => { if (!line.startsWith('{"through":')) return null; try { return JSON.parse(line); } catch { return null; } };

/** One source's kept history. `lock` is held while it may be written. */
export class History {
    private constructor(private readonly path: string, private header: string, private sound: Sound, readonly first: number, private readonly lock: string | null) {}

    /** The history of `source` in a folder, up to its last sound mark. A file that holds another source, or nothing yet, or
        begins too late for what is asked, is begun again. `begins` is asked only where the file does not say. */
    static async open(state: string, network: string, source: string, begins: () => Promise<Beginning>): Promise<History> {
        mkdirSync(state, { recursive: true });
        const path = join(state, `history-${network}-${source}`.replace(/[^\w.-]/g, "_") + ".jsonl"), lock = take(path.replace(/jsonl$/, "lock"));
        try { return await History.at(path, lock, network, source, begins); } catch (e) { if (lock) letGo(lock); throw e; }
    }
    private static async at(path: string, lock: string | null, network: string, source: string, begins: () => Promise<Beginning>): Promise<History> {
        const header = existsSync(path) ? firstLine(path) : "";
        let is: { version?: string; network?: string; source?: string; first?: number; whole?: boolean } = {};
        try { is = JSON.parse(header); } catch { /* not a header: begun again below */ }
        if (is.version === "public-history/0" && is.network === network && is.source === source) {
            const sound = tail(path, header);
            if (sound.mark && (is.whole || is.first! <= (await begins()).block)) return new History(path, header, sound, is.first!, lock);
        }
        const at = await begins(), fresh = JSON.stringify({ version: "public-history/0", network, source, first: at.block, whole: at.whole }) + "\n";
        if (lock) writeFileSync(path, fresh);                          // another process is writing it: what is read here stays in memory
        return new History(path, fresh, start(fresh), at.block, lock);
    }
    get through(): Mark | undefined { return this.sound.mark; }
    /** Whether this process may write the file: another that is keeping it has it to itself. */
    get ours(): boolean { return this.lock !== null; }
    /** Nothing in the file holds: begin it again. */
    reset(): void { this.sound = start(this.header); }

    /** The items of the file, every line of it checked. Where it breaks off before its end, it counts from there. */
    items<T>(): T[] {
        const out: T[] = [];
        if (this.sound.mark) this.sound = walk(this.path, this.header, line => out.push(JSON.parse(line)));
        return out;
    }
    /** Items, and the mark that closes them; with no items, the last mark is moved there. Without the lock nothing is written. */
    append(items: readonly unknown[], through: number, hash: string): void {
        if (!this.lock || !still(this.lock)) return;                  // another's by now: it keeps the file, and what is read here stays in memory
        // a mark's digest is of the one before it and the lines between, which a mark that only moves leaves as they are
        const moves = !items.length && !!this.sound.mark, from = moves ? this.sound.last : this.sound.end;
        const lines = Buffer.from(items.map(i => JSON.stringify(i) + "\n").join("")), mark = { through, hash, sha256: moves ? this.sound.sha : digest(this.sound.sha, lines) };
        const all = Buffer.concat([lines, Buffer.from(JSON.stringify(mark) + "\n")]), fd = openSync(this.path, "r+");
        ftruncateSync(fd, from);                                       // what a run cut off left after the last mark, too
        for (let at = 0; at < all.length;) at += writeSync(fd, all, at, all.length - at, from + at);
        closeSync(fd);
        this.sound = { mark, sha: mark.sha256, last: from + lines.length, end: from + all.length };
        utimesSync(this.lock, new Date(), new Date());
    }
    close(): void { if (this.lock) letGo(this.lock); }
}
const start = (header: string): Sound => ({ sha: digest("", Buffer.from(header)), last: 0, end: Buffer.byteLength(header) });

function firstLine(path: string): string {
    const fd = openSync(path, "r"), b = Buffer.alloc(4096), n = readSync(fd, b, 0, b.length, 0);
    closeSync(fd);
    const end = b.subarray(0, n).indexOf(10);
    return end < 0 ? "" : b.toString("utf8", 0, end + 1);
}
/** The last mark, checked against the one before it. Where the end does not hold, the whole file is checked for the last
    mark that does. */
function tail(path: string, header: string): Sound {
    const fd = openSync(path, "r"), size = fstatSync(fd).size, begin = start(header);
    try {
        for (let window = MB; ; window *= 4) {
            const from = Math.max(begin.end, size - window), bytes = Buffer.alloc(size - from);
            for (let at = 0, n; at < bytes.length && (n = readSync(fd, bytes, at, bytes.length - at, from + at)) > 0;) at += n;
            const marks: { start: number; end: number; mark: Mark }[] = [];
            for (let at = 0, end: number; (end = bytes.indexOf(10, at) + 1) > 0; at = end) { const mark = markOf(bytes.toString("utf8", at, end)); if (mark) marks.push({ start: at, end, mark }); }
            const all = from === begin.end;
            if (!marks.length && all) return begin;
            if (marks.length < 2 && !all) continue;
            const last = marks.at(-1)!, before = marks.at(-2);
            if (digest(before?.mark.sha256 ?? begin.sha, bytes.subarray(before?.end ?? 0, last.start)) === last.mark.sha256) return { mark: last.mark, sha: last.mark.sha256, last: from + last.start, end: from + last.end };
            return walk(path, header, () => {});
        }
    } finally { closeSync(fd); }
}
/** Every line of the file up to its last sound mark, checked from the beginning. */
function walk(path: string, header: string, item: (line: string) => void): Sound {
    const fd = openSync(path, "r"), chunk = Buffer.alloc(8 * MB);
    let sound = start(header), hash: Hash = createHash("sha256").update(sound.sha), since: string[] = [], rest = Buffer.alloc(0), read = sound.end, at = sound.end;
    try {
        for (let n: number; (n = readSync(fd, chunk, 0, chunk.length, read)) > 0;) {
            read += n;
            const bytes = Buffer.concat([rest, chunk.subarray(0, n)]);
            let from = 0;
            for (let end: number; (end = bytes.indexOf(10, from) + 1) > 0; from = end) {
                const line = bytes.toString("utf8", from, end), mark = markOf(line);
                at += end - from;
                if (!mark) { hash.update(bytes.subarray(from, end)); since.push(line); continue; }
                if (hash.digest("hex") !== mark.sha256) return sound;
                since.forEach(item);
                since = []; sound = { mark, sha: mark.sha256, last: at - (end - from), end: at }; hash = createHash("sha256").update(mark.sha256);
            }
            rest = Buffer.from(bytes.subarray(from));
        }
        return sound;
    } finally { closeSync(fd); }
}

// ---- a contract's logs --------------------------------------------------------------------------------------------------

export interface LogsOf { network: string; contract: string; begins: () => Promise<Beginning>; span?: number }
const PAGES_A_MARK = 50;

/** Every log of a contract from its beginning to block `last`: from the history kept in `state`, as far as it reaches (when
    a state folder is given), and from the network after that. */
export async function contractLogs(chain: LogSource, o: LogsOf & { last: number; state?: string }): Promise<PublicLog[]> {
    const get = logsOf(chain, o.contract), settled = o.state ? await lastToKeep(chain) : null;
    if (settled === null) return logsIn(get, (await o.begins()).block, o.last, o.span);
    const kept = await History.open(o.state!, o.network, o.contract, o.begins);
    try {
        let logs = kept.items<PublicLog>();
        if (!(await holds(chain, kept))) { kept.reset(); logs = []; }
        // what is to be kept, as it arrives, then the few newer blocks; the file may reach past what this endpoint has as
        // final, where another read was ahead of it
        await bringTo(chain, kept, o, Math.min(settled, o.last), page => { for (const l of page) logs.push(l); });
        const reached = Math.max(kept.through?.through ?? kept.first - 1, Math.min(settled, o.last));
        if (reached < o.last) for (const l of await logsIn(get, reached + 1, o.last, o.span)) logs.push(l);
        return logs.filter(l => l.blockNumber <= o.last);
    } finally { kept.close(); }
}

/** Bring the history kept in `state` up to the last block to keep, without reading what is there already (spec/history.md,
    sync). Where another process is keeping it, this says how far that one is. */
export async function syncLogs(chain: LogSource, o: LogsOf & { state: string }): Promise<{ source: string; through: string; time: string; added: number }> {
    const settled = await lastToKeep(chain);
    if (settled === null) throw new AdapterError("endpoint-failed", "the endpoint does not say which blocks are final, and only those are kept");
    const kept = await History.open(o.state, o.network, o.contract, o.begins);
    try {
        let added = 0;
        if (kept.ours) {
            if (!(await holds(chain, kept))) kept.reset();
            await bringTo(chain, kept, o, settled, page => { added += page.length; });
        } else process.stderr.write(`${o.contract}: another process is keeping this history\n`);
        const through = kept.through?.through ?? Math.max(0, kept.first - 1);
        return { source: o.contract, through: String(through), time: isoSecond(Number((await blockAt(chain, through)).timestamp)), added };
    } finally { kept.close(); }
}

const logsOf = (chain: LogSource, contract: string) => async (fromBlock: number, toBlock: number) => (await chain.getLogs({ address: contract, fromBlock, toBlock }))
    .map(({ blockNumber, index, transactionHash, topics, data }) => ({ blockNumber, index, transactionHash, topics: [...topics], data }));
/** Behind a load balancer some nodes lag, and a node answers for blocks it does not have yet with an empty list. A read's
    balances show that; kept, it would be a hole for good. So what is kept is final, and this many seconds older than the
    network's latest block. */
const SETTLED = 120;
/** The last block whose logs are kept; null where the network does not say what is final. */
async function lastToKeep(chain: LogSource): Promise<number | null> {
    const latest = await patiently(() => chain.getBlockNumber());
    // an endpoint that answers, as it just did, and not this, does not know the word
    const final = await patiently(() => chain.getBlock("finalized")).catch(e => { if (isRateLimit(reason(e))) throw e; return null; });
    if (!final) return null;
    const now = Number((await blockAt(chain, latest)).timestamp);
    let b = final;
    for (let back = 1; now - Number(b.timestamp) < SETTLED && b.number > 0; back *= 4) b = await blockAt(chain, Math.max(0, final.number - back));
    return b.number;
}
/** A block the endpoint should have: where one of its nodes lags, it is asked again. */
async function blockAt(chain: LogSource, n: number) {
    for (const wait of [1, 2, 4, 0]) {
        const b = await patiently(() => chain.getBlock(n)).catch(e => { throw new AdapterError("endpoint-failed", `the endpoint did not give block ${n}: ${reason(e)}`); });
        if (b) return b;
        await new Promise(r => setTimeout(r, wait * 1000));
    }
    throw new AdapterError("endpoint-failed", `the endpoint does not have block ${n}: it is behind, or another network's`);
}
/** Whether the last block kept is still the network's. Where its hash is another, the history is another chain's, or of a past
    the network gave up, and is begun again; an endpoint that does not have the block says nothing about it, and fails. */
const holds = async (chain: LogSource, kept: History): Promise<boolean> => !kept.through || (await blockAt(chain, kept.through.through)).hash === kept.through.hash;

async function bringTo(chain: LogSource, kept: History, o: LogsOf, to: number, each: (page: PublicLog[]) => void): Promise<void> {
    const from = (kept.through?.through ?? kept.first - 1) + 1;
    let waiting: PublicLog[] = [], pages = 0;
    if (from <= to) await logsIn(logsOf(chain, o.contract), from, to, o.span, async (page, through) => {
        each(page);
        for (const l of page) waiting.push(l);
        if (++pages % PAGES_A_MARK && through < to) return;
        const hash = (await patiently(() => chain.getBlock(through)))?.hash;
        if (!hash) return;                                             // no mark now: the next one covers these pages too
        kept.append(waiting, through, hash);
        waiting = [];
        if (through < to) process.stderr.write(`${o.contract}: public events read to block ${through} of ${to}\n`);
    });
}
