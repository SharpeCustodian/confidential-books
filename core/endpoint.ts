/* An EVM endpoint as a reader uses it: the few JSON-RPC questions reading takes, each asked again while the endpoint is
   busy, each failure worded without the key its address may carry and named for what it is (spec/adapter.md, errors): a
   past state the endpoint no longer keeps is period-unavailable, anything else is endpoint-failed. Where a request gives two
   endpoints, every question is put to both and they must give one answer: one that leaves a payment out of a list, or is behind, is
   found out by the other, and not by whoever reads the books. Libraries that need a provider of their own keep theirs; what the reader
   itself asks goes through here. Node built-ins only. */
import { AdapterError, isRateLimit, isoSecond, patiently, reason } from "./adapter.js";
import { earliestBlock, isPrunedState, logsIn, topicOf, type BlockSource } from "./evm.js";

/** What encodes a question to a contract and decodes its answer: ethers' Interface is one. */
export interface Abi { encodeFunctionData(fn: string, args: unknown[]): string; decodeFunctionResult(fn: string, data: string): ArrayLike<unknown> }
export interface Log { address: string; blockNumber: number; index: number; transactionHash: string; topics: string[]; data: string }
/** `fee`: what it cost its sender, in the chain's own coin: the gas, and what a rollup takes besides for the chain it settles on. */
export interface Receipt { from: string; to: string | null; logs: Log[]; fee: bigint }
type Raw = Record<string, string>;
type RawLog = Raw & { topics: string[] };

/** A number as JSON-RPC writes it. What is none is no answer, and above all not zero. */
const number = (x: unknown): number => { if (typeof x !== "string" || !/^0x[0-9a-f]+$/i.test(x)) throw new AdapterError("endpoint-failed", `the endpoint gave ${JSON.stringify(x) ?? "nothing"} where a number belongs`); return Number(x); };
const hex = (n: number | string) => typeof n === "number" ? `0x${n.toString(16)}` : n;
const logOf = (l: RawLog): Log => {
    if (![l?.address, l?.transactionHash, l?.data, ...(Array.isArray(l?.topics) ? l.topics : [null])].every(x => typeof x === "string" && /^0x([0-9a-f]{2})*$/i.test(x))) throw new AdapterError("endpoint-failed", "the endpoint gave a log that is none");
    return { address: l.address, blockNumber: number(l.blockNumber), index: number(l.logIndex), transactionHash: l.transactionHash, topics: l.topics, data: l.data };
};
/** A contract that refused the question, or has no such function. */
const isRevert = (e: unknown) => /revert|invalid opcode|invalid jump|out of gas/i.test(reason(e));
const sleep = (seconds: number) => new Promise(r => setTimeout(r, seconds * 1000));

/** What an answer says, without what endpoints may word or order each in its own way. */
function essence(method: string, answer: any): string {
    const logs = (list: RawLog[]) => list.map(l => [l.blockNumber, l.logIndex, l.address, l.transactionHash, l.topics, l.data]).sort((a, b) => Number(a[0]) - Number(b[0]) || Number(a[1]) - Number(b[1]));
    const what = !answer ? answer : method === "eth_getLogs" && Array.isArray(answer) ? logs(answer) : method === "eth_getBlockByNumber" ? [answer.number, answer.hash, answer.timestamp]
        : method === "eth_getTransactionReceipt" && Array.isArray(answer.logs) ? [answer.status, answer.from, answer.to, answer.gasUsed, answer.effectiveGasPrice, answer.l1Fee, logs(answer.logs)] : method === "eth_getTransactionByHash" ? [answer.hash, answer.from, answer.to, answer.input] : answer;
    return JSON.stringify(what)?.toLowerCase() ?? "nothing";
}
/** The one answer of two endpoints; nothing where there is none. The network's latest block, and its last final one, are the further one
    behind: what both have. */
function oneOf<T>(method: string, params: unknown[], a: T, b: T): { answer: T } | undefined {
    if (method === "eth_blockNumber") return { answer: number(a) <= number(b) ? a : b };
    if (method === "eth_getBlockByNumber" && params[0] === "finalized" && a && b) return { answer: number((a as Raw).number) <= number((b as Raw).number) ? a : b };
    return essence(method, a) === essence(method, b) ? { answer: a } : undefined;
}

export class Evm implements BlockSource {
    readonly host: string;
    private readonly times = new Map<number, Promise<string>>();
    /** The least time between one question and the next, in milliseconds; when the next may be asked; and when the endpoint
        last refused, until it has answered a question asked since. */
    private gap = 0;
    private next = 0;
    private refused = 0;
    /** The other endpoint, where there are two. */
    private other?: Evm;
    /** The latest block this was told of. */
    private head = 0;
    /** `transport` is JSON-RPC over HTTP unless a network signs its reader in some other way; `caller` is who asks, where the
        network answers by who is asking. */
    constructor(url: string, private readonly transport: (method: string, params: unknown[]) => Promise<unknown> = post(url), private readonly caller?: string) { this.host = new URL(url).host; }

    /** From here on each of the two answers only with what the other says too. */
    confirmedBy(other: Evm): void { this.other = other; other.other = this; }

    async send<T>(method: string, params: unknown[]): Promise<T> {
        const other = this.other;
        if (!other) return this.own(method, params);
        for (const wait of [1, 2, 4, 0]) {
            const [mine, theirs] = await Promise.allSettled([this.own<T>(method, params), other.own<T>(method, params)]), failed = [mine, theirs].flatMap(r => r.status === "rejected" ? [r.reason] : []);
            // one that cannot answer is said so by name; a contract's refusal is an answer, where both give it
            const cannot = failed.find(e => !isRevert(e)) ?? (failed.length === 2 ? failed[0] : undefined);
            if (cannot) throw cannot;
            if (mine.status === "fulfilled" && theirs.status === "fulfilled") {
                const one = oneOf(method, params, mine.value, theirs.value);
                if (one) return one.answer;
                // a block only one of them has, and long past: the other keeps none so old, and will not have it in a moment either
                if (method === "eth_getBlockByNumber" && (!mine.value || !theirs.value) && Number(params[0]) < Math.min(this.head, other.head) - 1000) throw new AdapterError("period-unavailable", `${(mine.value ? other : this).host} does not have block ${Number(params[0])}: read with one that keeps every block`);
            }
            await sleep(wait);                                      // one of them can be a moment behind
        }
        throw new AdapterError("endpoint-failed", `${this.host} and ${other.host} do not give the same answer to ${method}${method === "eth_getLogs" ? ` (blocks ${Number((params[0] as Raw).fromBlock)} to ${Number((params[0] as Raw).toBlock)})` : ""}: one of them is wrong or behind, and nothing says which. Read again, or with another`);
    }
    private async own<T>(method: string, params: unknown[]): Promise<T> {
        try { return await patiently(() => this.paced(method, params)) as T; }
        catch (e) {
            if (e instanceof AdapterError || isRevert(e)) throw e;
            const what = method === "eth_getLogs" ? "logs that old" : /^eth_(call|getBalance|getCode)$/.test(method) ? `the state at block ${Number(params.at(-1))}` : "anything that old";
            if (isPrunedState(e)) throw new AdapterError("period-unavailable", `${this.host} does not give ${what} (it is not an archive node, or asks for a plan that is one): read with one that does`, e);
            throw new AdapterError("endpoint-failed", `${this.host} did not answer ${method}: ${reason(e)}`, e);
        }
    }
    /** One question, at the endpoint's own pace. Public endpoints allow so many a minute and refuse the rest until it is over:
        each time one begins to refuse, it is asked half as often from then on, or a quarter less often once that is every second,
        down to once in two seconds. */
    private async paced(method: string, params: unknown[]): Promise<unknown> {
        const at = Math.max(Date.now(), this.next), wait = at - Date.now();
        this.next = at + this.gap;
        if (wait > 0) await sleep(wait / 1000);
        const asked = Date.now();
        try {
            const answer = await this.transport(method, params);
            if (asked > this.refused) this.refused = 0;
            if (method === "eth_blockNumber") this.head = number(answer);
            return answer;
        } catch (e) {
            if (isRateLimit(reason(e))) {
                if (!this.refused) this.gap = Math.min(2000, Math.max(250, this.gap * (this.gap < 1000 ? 2 : 1.25)));
                this.refused = Date.now();
                // the refusal is the endpoint's, not this question's: the others wait too
                this.next = Math.max(this.next, this.refused + Math.min(60, Number((e as { retryAfter?: unknown }).retryAfter) || 0) * 1000);
            }
            throw e;
        }
    }
    async getBlockNumber(): Promise<number> { return number(await this.send("eth_blockNumber", [])); }
    async getBlock(n: number | "finalized") {
        const b = await this.send<Raw | null>("eth_getBlockByNumber", [hex(n), false]);
        if (b && typeof n === "number" && number(b.number) !== n) throw new AdapterError("endpoint-failed", `${this.host} was asked for block ${n}, and gave block ${number(b.number)}`);
        return b && { number: number(b.number), hash: b.hash, timestamp: number(b.timestamp) };
    }
    async getLogs(o: { address: string; fromBlock: number; toBlock: number; topics?: (string | string[] | null)[] }): Promise<Log[]> {
        const logs = await this.send<RawLog[]>("eth_getLogs", [{ address: o.address, fromBlock: hex(o.fromBlock), toBlock: hex(o.toBlock), ...(o.topics ? { topics: o.topics } : {}) }]);
        if (!Array.isArray(logs)) throw new AdapterError("endpoint-failed", `${this.host} gave no list of logs`);
        const list = logs.map(logOf).sort((x, y) => x.blockNumber - y.blockNumber || x.index - y.index);
        // what was asked for, and each once: one that takes no notice of `topics` would give the payments of others
        const names = (l: Log) => (o.topics ?? []).every((t, i) => t === null || [t].flat().some(x => x.toLowerCase() === l.topics[i]?.toLowerCase()));
        const stray = list.find((l, i) => !names(l) || l.address.toLowerCase() !== o.address.toLowerCase() || l.blockNumber < o.fromBlock || l.blockNumber > o.toBlock || (i > 0 && l.blockNumber === list[i - 1].blockNumber && l.index === list[i - 1].index));
        if (stray) throw new AdapterError("endpoint-failed", `${this.host} gave a log that was not asked for, or one twice (block ${stray.blockNumber}, number ${stray.index})`);
        return list;
    }
    /** What an address holds of the network's own coin. */
    async getBalance(address: string, block: number): Promise<bigint> { return block < 0 ? 0n : BigInt(await this.send<string>("eth_getBalance", [address, hex(block)])); }
    getCode(address: string, block: number | "latest" = "latest"): Promise<string> { return this.send("eth_getCode", [address, hex(block)]); }
    call(tx: { to: string; data: string }, block: number | "latest" = "latest"): Promise<string> { return this.send("eth_call", [{ ...tx, ...(this.caller ? { from: this.caller } : {}) }, hex(block)]); }

    /** A transaction's receipt. One the endpoint does not have fails the read: taken as "nothing moved", it would book a
        public deposit or withdrawal as something it is not. */
    async receipt(tx: string): Promise<Receipt> {
        const r = await this.send<(Raw & { logs: RawLog[] }) | null>("eth_getTransactionReceipt", [tx]);
        if (!r) throw new AdapterError("endpoint-failed", `${this.host} has no receipt for ${tx}`);
        return { from: r.from, to: r.to, logs: r.logs.map(logOf), fee: BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? 0) + BigInt(r.l1Fee ?? 0) };
    }
    async transaction(tx: string): Promise<{ to: string | null; data: string }> {
        const t = await this.send<Raw | null>("eth_getTransactionByHash", [tx]);
        if (!t) throw new AdapterError("endpoint-failed", `${this.host} has no transaction ${tx}`);
        return { to: t.to, data: t.input };
    }
    /** A block's time as the records write it; asked once a block. */
    timeOf(block: number): Promise<string> {
        const known = this.times.get(block) ?? this.getBlock(block).then(b => {
            if (!b) throw new AdapterError("endpoint-failed", `${this.host} does not have block ${block}`);
            return isoSecond(b.timestamp);
        });
        this.times.set(block, known);
        return known;
    }

    /** What a contract answers (its value, or all of them where it gives several): undefined where it refuses, has no such function, or is not there. An
        endpoint that fails is never taken for such an answer. */
    async ask<T>(abi: Abi, to: string, fn: string, args: unknown[] = [], block: number | "latest" = "latest"): Promise<T | undefined> {
        const data = await this.call({ to, data: abi.encodeFunctionData(fn, args) }, block).catch(e => { if (isRevert(e)) return "0x"; throw e; });
        if (data === "0x") return undefined;
        try {
            // what does not decode is found where it is read, not here: each value is looked at now
            const values = abi.decodeFunctionResult(fn, data);
            for (const v of Array.from({ length: values.length }, (_, i) => values[i])) JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x));
            return (values.length === 1 ? values[0] : values) as T;
        } catch (e) { throw new AdapterError("endpoint-failed", `${this.host} gave an answer to ${fn} that does not decode: ${reason(e)}`); }
    }
    /** What a contract held for an account at a block: `none` before the contract existed. One that is there and does not
        answer fails the read. */
    async held<T>(abi: Abi, contract: string, fn: string, args: unknown[], block: number, none: T): Promise<T> {
        if (block < 0) return none;
        const v = await this.ask<T>(abi, contract, fn, args, block);
        if (v !== undefined) return v;
        if ((await this.getCode(contract, block)) === "0x") return none;
        throw new AdapterError("endpoint-failed", `${contract} did not answer ${fn} at block ${block} (${this.host})`);
    }
    /** The first block a contract's events can be in: the one it was deployed in, or, where the endpoint keeps every block and
        not the old state to find that by, the first of them. An endpoint that can tell neither refuses: a history that
        begins late is not whole, and nothing in it would say so. */
    async deployedAt(contract: string, last: number): Promise<number> {
        const there = async (n: number) => (await this.getCode(contract, n)) !== "0x";
        if (!(await there(last))) throw new AdapterError("request-invalid", `there is no contract at ${contract} (${this.host})`);
        try {
            let lo = -1, hi = last;                                  // not there at lo, there at hi
            while (hi - lo > 1) { const mid = lo + Math.floor((hi - lo) / 2); if (await there(mid)) hi = mid; else lo = mid; }
            return hi;
        } catch (e) {
            if (!(e instanceof AdapterError && e.code === "period-unavailable")) throw e;
            const earliest = await earliestBlock(this, last);
            if (earliest === 0) return 0;
            throw new AdapterError("period-unavailable", `${this.host} keeps no blocks before ${earliest}, nor the state to tell when ${contract} was deployed: read its history with an archive endpoint`);
        }
    }
    /** Every log of `topic` on a contract that names the account first (out) or second (in), in order; one that names it in
        both places, once. */
    async accountLogs(address: string, topic: string, account: string, first: number, last: number): Promise<Log[]> {
        const of = (topics: (string | null)[]) => logsIn((fromBlock, toBlock) => this.getLogs({ address, topics, fromBlock, toBlock }), first, last);
        const own = topicOf(account), into = (await of([topic, null, own])).filter(l => l.topics[1].toLowerCase() !== own);
        return [...await of([topic, own]), ...into].sort((x, y) => x.blockNumber - y.blockNumber || x.index - y.index);
    }
}

/** The request's endpoints: the one read from and the second source (the same one when the request gives one), each
    checked to serve the grant's chain, and from then on each confirmed by the other. */
export async function endpoints(req: { endpoints: string[] }, chainId: number): Promise<[Evm, Evm]> {
    const all = req.endpoints.map(url => new Evm(url));
    for (const e of all) {
        const served = number(await e.send("eth_chainId", []));
        if (served !== chainId) throw new AdapterError("method-unsupported", `${e.host} serves eip155:${served}, the grant is on eip155:${chainId}`);
    }
    if (all.length > 1 && req.endpoints[0] !== req.endpoints[1]) all[0].confirmedBy(all[1]);
    return [all[0], all[1] ?? all[0]];
}

/** JSON-RPC over HTTP. A name and password in the address are sent as the header they stand for. */
function post(url: string) {
    const u = new URL(url), headers: Record<string, string> = { "content-type": "application/json" };
    if (u.username || u.password) headers.authorization = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`;
    u.username = u.password = "";
    return async (method: string, params: unknown[]): Promise<unknown> => {
        const r = await fetch(u, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(60_000) });
        const text = await r.text(), retryAfter = r.headers.get("retry-after");
        let body: { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | undefined;
        try { body = JSON.parse(text); } catch { /* an error page, named by its status below */ }
        if (body?.error) throw Object.assign(new Error(body.error.message ?? `error ${body.error.code}`), { status: r.ok ? undefined : r.status, details: typeof body.error.data === "string" ? body.error.data.slice(0, 200) : undefined, retryAfter });
        if (body && r.ok && !("result" in body)) throw new Error("it answered with neither a result nor an error");
        if (!body || !r.ok) throw Object.assign(new Error(`status ${r.status}: ${text.slice(0, 120)}`), { retryAfter });
        return body.result;
    };
}
