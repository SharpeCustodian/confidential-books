/* ONE ACCOUNT ON A CONFIDENTIAL TOKEN (ERC-7984) whose amounts a service of the network's own opens for whoever the owner
   let read: Zama's relayer, Fhenix's threshold network, Inco's covalidators. The steps are the same on all three; a reader
   brings its service, and what the token calls a mint and a burn.

   Every movement is read twice, both opened by the service: the transfer's own encrypted amount, and the step in the
   account's encrypted balance across its block (from the second endpoint when one is given). Node built-ins only. */
import { AdapterError, patiently, reason, type Balance, type Line, type Proof } from "./adapter.js";
import type { Abi, Evm } from "./endpoint.js";
import { each, addressOf } from "./evm.js";
import { bookMoves, sidesOf, unpaid } from "./ledger.js";
import { units, type Movement, type Read } from "./spec.js";

/** keccak256("ConfidentialTransfer(address,address,bytes32)") */
export const TRANSFER = "0x67500e8d0ed826d2194f514dd0d8124f35648ab6e3fb5e6ed867134cffe661e9";
/** A value never set: an empty balance. */
export const ZERO_HANDLE = "0x" + "0".repeat(64);

/** What opens encrypted values for a reader. */
export interface Service {
    /** who it is, in a sentence: "Zama's relayer" */
    name: string;
    /** Open several values together, in their order. One that does not open may fail them all. */
    open(handles: string[]): Promise<bigint[]>;
    /** how many it takes together */
    most: number;
    /** its own words for a value this reader may not open, as against a failure of the service */
    refuses: RegExp;
}

/** Values opened by a service, each asked for once. Together, and where that fails each alone, so that one the service cannot
    open costs that one and not the rest. */
export class Opened {
    private readonly values = new Map<string, bigint>([[ZERO_HANDLE, 0n]]);
    private readonly failures = new Map<string, string>();
    /** `waits`: the seconds before each further try of a value that failed alone. */
    constructor(private readonly service: Service, private readonly waits = [1.5, 3]) {}

    /** The value, or null where it did not open; `why` then says why, in a sentence. */
    value(handle: string): bigint | null { return this.values.get(handle) ?? null; }
    why(handle: string): string { return `${this.service.name} did not open it: ${this.failures.get(handle) ?? "it was never asked for"}`; }
    /** Whether it is one this reader may not open, as against one the service failed on. */
    refused(handle: string): boolean { return this.service.refuses.test(this.failures.get(handle) ?? ""); }

    /** Open all of these. Fails only where not one of them opens: the service is down, or lets this reader open nothing. */
    async all(handles: string[]): Promise<void> {
        const { name, most } = this.service, todo = [...new Set(handles)].filter(h => !this.values.has(h) && !this.failures.has(h));
        let some = false;
        for (let i = 0; i < todo.length; i += most) {
            const batch = todo.slice(i, i + most);
            try { await this.together(batch); some = true; continue; } catch { /* each alone, below, says which and why */ }
            await each(batch, 4, h => this.alone(h));
            some ||= batch.some(h => this.values.has(h));
            // nothing at all, and not because it may not: no use asking for the rest
            if (!some && batch.some(h => !this.refused(h))) break;
        }
        if (some || !todo.length) return;
        const failed = todo.filter(h => this.failures.has(h)), down = failed.find(h => !this.refused(h));
        throw down ? new AdapterError("endpoint-failed", `${name} opened none of the amounts: ${this.failures.get(down)}`)
            : new AdapterError("access-refused", `${name} opens nothing of this account's for this reader: ${this.failures.get(failed[0])}`);
    }
    private async together(handles: string[]): Promise<void> {
        const opened = await patiently(() => this.service.open(handles));
        if (opened.length !== handles.length) throw new Error(`it gave ${opened.length} values for ${handles.length}`);
        handles.forEach((h, i) => this.values.set(h, opened[i]));
    }
    private async alone(handle: string): Promise<void> {
        for (let tried = 0; ; tried++) {
            try { return await this.together([handle]); }
            catch (e) {
                const why = reason(e);
                if (tried < this.waits.length && !this.service.refuses.test(why)) { await new Promise(r => setTimeout(r, this.waits[tried] * 1000)); continue; }
                this.failures.set(handle, why);
                return;
            }
        }
    }
}

/** What a proof of such a read is: the values it opened, by their encrypted value's handle, each with what the network's servers signed
    of it (`T`, the network's own). Whose signatures count is the chain's to say, as it stood at `block`. */
export type Shown<T> = { block: string; values: Record<string, T> };
/** A proof's block and values, as far as they can be believed unread. `last` is the last block of the books it is of: it was not made before. */
export async function shownBy<T>(proof: Proof, chain: Evm, last: number): Promise<{ block: number; values: Map<string, T> }> {
    const { block, values } = proof as Partial<Shown<T>>, bad = (why: string) => new AdapterError("material-refused", `the proof is not one: ${why}`);
    if (typeof block !== "string" || !/^\d{1,15}$/.test(block) || !values || typeof values !== "object") throw bad("it names no block, or no values");
    if (Number(block) < last || Number(block) > await chain.getBlockNumber()) throw bad(`it says it was made at block ${block}, and the books it is of end at ${last}`);
    return { block: Number(block), values: new Map(Object.entries(values).map(([h, v]) => [h.toLowerCase(), v])) };
}
/** A service that opens what a proof shows and nothing else. `check` gives the value that is proven of a handle, or fails with one of the
    three: "it says nothing…", "what it says…", "its signatures…". */
export const proven = <T>(values: Map<string, T>, check: (handle: string, shown: T) => bigint | Promise<bigint>): Service => ({
    name: "The proof", most: 100, refuses: /^(it says nothing|what it says|its signatures)/,
    open: handles => Promise.all(handles.map(async h => check(h, values.get(h.toLowerCase()) ?? (() => { throw new Error("it says nothing of this amount"); })()))),
});

export interface ConfidentialRead {
    endpoints: [Evm, Evm]; service: Service;
    /** `confidentialBalanceOf(address)`, and the network's way to write an address */
    abi: Abi; address(a: string): string;
    /** CAIP ids, the grant's id, and the network's name in the records */
    network: string; asset: string; grant: string; rail: string;
    token: string; account: string; decimals: number; first: number; last: number;
    /** what a mint and a burn are on this token */
    names: { mint: Movement["movement"]; burn: Movement["movement"] };
    /** how the amounts were opened, as the records say it: "through the voucher" */
    how: string;
    /** further reads of one transfer, where the token says its amount in public too */
    also?(t: { block: number; tx: string; from: string; to: string }): Promise<Read[]>;
}

/** The account's movements, blocks `first` to `last`, and its balance before and after them, where both open. `refusal` is there
    where some value is one this reader may not open; `ends` are the two balances, encrypted. */
export async function readConfidential(o: ConfidentialRead): Promise<{ movements: Movement[]; balances: Balance[]; opening: bigint | null; closing: bigint | null; notes: string[]; refusal: string | null; ends: string[] }> {
    const [a, b] = o.endpoints, me = o.address(o.account), opened = new Opened(o.service);
    const transfers = (await a.accountLogs(o.token, TRANSFER, me, o.first, o.last))
        .map(l => ({ block: l.blockNumber, tx: l.transactionHash, from: o.address(addressOf(l.topics[1])), to: o.address(addressOf(l.topics[2])), handle: l.topics[3] }));
    // every balance the books need, so that all of it is asked for together
    const balances = new Map<number, string>();
    await each([...new Set([o.first - 1, o.first, ...transfers.flatMap(t => [t.block - 1, t.block]), o.last])], 4, async n => { balances.set(n, await b.held(o.abi, o.token, "confidentialBalanceOf", [me], n, ZERO_HANDLE)); });
    await opened.all([...transfers.map(t => t.handle), ...balances.values()]);

    const moves = await sidesOf(me, transfers, async t => opened.value(t.handle), o.names,
        { what: "transfer amount", how: `the transfer's encrypted amount, opened ${o.how}`, source: a.host }, o.also, t => `the transfer's amount: ${opened.why(t.handle)}`);
    const { movements, opening, closing } = await bookMoves(moves, {
        record: { network: o.network, rail: o.rail, family: "decrypt", account: `${o.network}:${me}`, asset: o.asset, grant: o.grant },
        decimals: o.decimals, first: o.first, last: o.last, timeOf: n => a.timeOf(n),
        balanceAt: async n => opened.value(balances.get(n)!), unopened: n => opened.why(balances.get(n)!),
        balance: { how: `the account's encrypted balance, opened ${o.how},`, source: b.host } });
    const notes = unpaid(movements);
    for (const [what, value, n] of [["opening", opening, o.first - 1], ["closing", closing, o.last]] as const)
        if (value === null) notes.push(`no balance is stated for ${o.asset}: the ${what} one could not be read. ${opened.why(balances.get(n)!)}`);
    const refused = [...transfers.map(t => t.handle), ...balances.values()].find(h => opened.refused(h));
    return { movements, opening, closing, notes, refusal: refused ? opened.why(refused) : null, ends: [balances.get(o.first - 1)!, balances.get(o.last)!], balances: opening === null || closing === null ? []
        : [{ account: `${o.network}:${me}`, asset: o.asset, opening: units(opening, o.decimals), closing: units(closing, o.decimals) }] };
}

/** Only what the account held before the first block and at the last, each where it opens: no movement is looked at. */
export async function readEnds(o: Pick<ConfidentialRead, "endpoints" | "service" | "abi" | "address" | "network" | "asset" | "token" | "account" | "decimals" | "first" | "last">): Promise<{ line: Line; notes: string[] }> {
    const [, b] = o.endpoints, me = o.address(o.account), opened = new Opened(o.service), line: Line = { account: `${o.network}:${me}`, asset: o.asset }, notes: string[] = [];
    const ends = await Promise.all(([["opening", o.first - 1], ["closing", o.last]] as const).map(async ([which, n]) => [which, await b.held(o.abi, o.token, "confidentialBalanceOf", [me], n, ZERO_HANDLE)] as const));
    await opened.all(ends.map(([, handle]) => handle)).catch(e => { if (!(e instanceof AdapterError) || e.code !== "access-refused") throw e; });      // not one of them: said below
    for (const [which, handle] of ends) { const v = opened.value(handle); if (v === null) notes.push(`the ${which} balance: ${opened.why(handle)}`); else line[which] = units(v, o.decimals); }
    return { line, notes };
}
