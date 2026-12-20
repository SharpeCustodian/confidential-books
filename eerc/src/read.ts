/* Reading an eERC token (Avalanche's encrypted ERC-20) into movement/2.

   THE OWNER'S KEY reads the owner's movements. Its balance is read at the block before and after each of its blocks,
   two independent ways: the balance's PCTs opened and summed, and its ElGamal ciphertext, which confirms the same
   number. The step is the movement. An amount received also arrives as its own PCT for the owner, opened on its own;
   a deposit and a withdrawal state their amounts in public, and in converter mode the wrapped ERC-20 moves the same
   amount in the same transaction. Several of the owner's movements in one block share the step.

   THE AUDITOR'S KEY reads every movement on the token while it is the token's auditor: each private mint, transfer,
   burn and withdrawal carries its amount for the auditor named at the time (the event names it). A withdrawal is also
   public; a deposit is public only (and, in converter mode, in the ERC-20's own transfers). The token's AuditorChanged
   events say when the key was the auditor. */
import { Interface, ZeroAddress, getAddress } from "ethers";
import { AdapterError, seconds } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { logsIn } from "../../core/evm.js";
import { contractLogs, type LogsOf } from "../../core/history.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";
import { egctHolds, openPCT, type EGCT, type PCT, type Product, type Pt } from "./crypto.js";

const BALANCE = "tuple(tuple(uint256 x, uint256 y) c1, tuple(uint256 x, uint256 y) c2) eGCT, uint256 nonce, tuple(uint256[7] pct, uint256 index)[] amountPCTs, uint256[7] balancePCT, uint256 transactionIndex";
export const EERC = new Interface([
    "event PrivateMint(address indexed user, uint256[7] auditorPCT, address indexed auditorAddress)",
    "event PrivateBurn(address indexed user, uint256[7] auditorPCT, address indexed auditorAddress)",
    "event PrivateTransfer(address indexed from, address indexed to, uint256[7] auditorPCT, address indexed auditorAddress)",
    "event Deposit(address indexed user, uint256 amount, uint256 dust, uint256 tokenId)",
    "event Withdraw(address indexed user, uint256 amount, uint256 tokenId, uint256[7] auditorPCT, address indexed auditorAddress)",
    "event AuditorChanged(address indexed oldAuditor, address indexed newAuditor)",
    "function decimals() view returns (uint8)",
    "function isConverter() view returns (bool)",
    "function registrar() view returns (address)",
    "function getTokens() view returns (address[])",
    "function tokenIds(address) view returns (uint256)",
    "function tokenDecimals(uint256) view returns (uint8)",
    `function getBalanceFromTokenAddress(address user, address tokenAddress) view returns (${BALANCE})`,
    `function balanceOfStandalone(address user) view returns (${BALANCE})`,
    "function transfer(address to, uint256 tokenId, ((uint256[2] a, uint256[2][2] b, uint256[2] c) proofPoints, uint256[32] publicSignals) proof, uint256[7] balancePCT)",
    "function transfer(address to, uint256 tokenId, ((uint256[2] a, uint256[2][2] b, uint256[2] c) proofPoints, uint256[32] publicSignals) proof, uint256[7] balancePCT, bytes message)",
]);
const ERC20 = new Interface(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const REGISTRAR = new Interface(["function getUserPublicKey(address user) view returns (uint256[2])"]);

/** What the token's contract says about itself, for the asset a grant names. */
export interface Token {
    address: string; network: string; asset: string; decimals: number; registrar: string;
    /** converter mode: the ERC-20 it wraps, its id in the contract, its decimals; and whether it is the only one */
    underlying?: string; tokenId: bigint; underlyingDecimals?: number; only: boolean;
}

export async function tokenOf(a: Evm, asset: string): Promise<Token> {
    const m = /^(eip155:\d+)\/eerc:(0x[0-9a-fA-F]{40})(?:\/(0x[0-9a-fA-F]{40}))?$/.exec(asset);
    if (!m) throw new AdapterError("request-invalid", `${asset} is not an eERC asset (eip155:<chain>/eerc:<contract>, and /<ERC-20> for a converter)`);
    const address = getAddress(m[2]);
    const said = async <T>(fn: string, args: unknown[] = []) => await a.ask<T>(EERC, address, fn, args) ?? (() => { throw new AdapterError("request-invalid", `${address} is not an eERC contract (it does not answer ${fn})`); })();
    const converter = await said<boolean>("isConverter");
    if (converter !== Boolean(m[3])) throw new AdapterError("request-invalid", converter
        ? `${address} is a converter eERC: name the ERC-20 it wraps in the asset (…/eerc:<contract>/<ERC-20>)` : `${address} is a standalone eERC: its asset names no ERC-20`);
    const underlying = m[3] ? getAddress(m[3]) : undefined;
    const tokenId = underlying ? await said<bigint>("tokenIds", [underlying]) : 0n;
    return {
        address, network: m[1], asset, decimals: Number(await said("decimals")), registrar: await said("registrar"), underlying, tokenId,
        underlyingDecimals: underlying && tokenId ? Number(await said("tokenDecimals", [tokenId])) : undefined,
        only: !underlying || (await said<string[]>("getTokens")).length <= 1,
    };
}
/** The public key an address registered with the token's registrar: zeros where it registered none. */
export async function registeredKey(a: Evm, t: Token, address: string): Promise<Pt> {
    const [x, y] = await a.ask<bigint[]>(REGISTRAR, t.registrar, "getUserPublicKey", [address]) ?? [0n, 0n];
    return [x, y];
}
/** Whether an address registered this public key. */
export async function holdsKey(a: Evm, t: Token, address: string, pub: Pt): Promise<boolean> { return (await registeredKey(a, t, address)).join() === pub.join(); }

/** An amount of the wrapped ERC-20 in the eERC's own units, as the contract converts it (a remainder was returned as dust). */
const toEerc = (t: Token, raw: bigint) => {
    const d = (t.underlyingDecimals ?? t.decimals) - t.decimals;
    return d > 0 ? raw / 10n ** BigInt(d) : raw * 10n ** BigInt(-d);
};

/** One event of the token, as the reader uses it. */
export interface Ev {
    name: string; block: number; tx: string;
    user?: string; from?: string; to?: string; auditor?: string; pct?: bigint[];
    /** a deposit's or withdrawal's public amount, in the eERC's units */
    amount?: bigint;
    /** the token a converter's private transfer moved could not be told (it was made through another contract) */
    unknownToken?: boolean;
}

const USED = new Set(["PrivateMint", "PrivateBurn", "PrivateTransfer", "Deposit", "Withdraw", "AuditorChanged"]);
/** The token's events among its contract's logs, those of its asset only (a converter holds several ERC-20s). */
async function eventsOf(a: Evm, t: Token, logs: { topics: readonly string[]; data: string; blockNumber: number; transactionHash: string }[]): Promise<Ev[]> {
    const out: Ev[] = [];
    for (const log of logs) {
        const e = EERC.parseLog(log);
        if (!e || !USED.has(e.name)) continue;
        const ev: Ev = { name: e.name, block: log.blockNumber, tx: log.transactionHash };
        const args = e.args as unknown as Record<string, unknown>;
        const addr = (k: string) => (args[k] ? getAddress(args[k] as string) : undefined);
        Object.assign(ev, { user: addr("user"), from: addr("from"), to: addr("to"), auditor: addr("auditorAddress") ?? addr("newAuditor") });
        if (args.auditorPCT) ev.pct = (args.auditorPCT as bigint[]).map(BigInt);
        if (e.name === "Deposit" || e.name === "Withdraw") {
            if (args.tokenId !== t.tokenId) continue;
            const raw = args.amount as bigint;
            ev.amount = e.name === "Deposit" ? toEerc(t, raw) : raw;          // a deposit states the ERC-20's units, a withdrawal the eERC's
        }
        if (e.name === "PrivateTransfer" && !t.only) {
            // the event does not say which of the converter's ERC-20s moved: the call does, when it is made to the eERC itself
            const tx = await a.transaction(log.transactionHash);
            const call = getAddress(tx.to ?? ZeroAddress) === t.address ? EERC.parseTransaction({ data: tx.data }) : null;
            if (call?.name === "transfer") { if (BigInt(call.args[1]) !== t.tokenId) continue; }
            else ev.unknownToken = true;
        }
        out.push(ev);
    }
    return out;
}

/** What moved in or out of the eERC contract in the wrapped ERC-20 in one transaction (net, in the eERC's units): the
    public second read of a deposit (positive) or a withdrawal (negative). */
async function wrappedMoved(b: Evm, t: Token, tx: string): Promise<bigint | null> {
    if (!t.underlying) return null;
    let net = 0n;
    for (const l of (await b.receipt(tx)).logs) {
        if (getAddress(l.address) !== t.underlying) continue;
        const e = ERC20.parseLog(l);
        if (e?.name !== "Transfer") continue;
        const [from, to, value] = e.args as unknown as [string, string, bigint];
        if (getAddress(to) === t.address) net += value;
        if (getAddress(from) === t.address) net -= value;
    }
    return toEerc(t, net);
}

const movementOf = (ev: Ev, out: boolean): Movement["movement"] =>
    ev.name === "Deposit" ? "public to private" : ev.name === "Withdraw" ? "private to public" : ev.name === "PrivateMint" ? "funded" : out ? "paid" : "received";

/** One side of an event, for one account: its direction, its party, and the reads of its amount gathered so far. */
interface Side { ev: Ev; account: string; out: boolean; party: string; reads: Read[]; failed: string[]; unconfirmed?: string; amount?: bigint; balance?: bigint | null }

function movement(t: Token, s: Side, grant: string, time: string, oneRead: string): Movement {
    const u = (x: bigint) => units(x, t.decimals);
    const checks = s.failed.length ? `COULD NOT READ: ${s.failed.join("; ")}` : s.unconfirmed ? `COULD NOT CONFIRM: ${s.unconfirmed}` : checkReads(s.reads, oneRead);
    return {
        version: "movement/2", network: t.network, rail: "eerc", family: "decrypt", account: `${t.network}:${s.account}`, asset: t.asset,
        time_utc: time, block: String(s.ev.block), transaction: s.ev.tx, movement: movementOf(s.ev, s.out), visibility: "private",
        party: s.party, amount: u(s.amount ?? 0n), balance_after: s.balance === undefined || s.balance === null ? "" : u(s.balance),
        matched: "-", grant, reads: s.reads, checks,
    };
}

// ---- the owner's read -------------------------------------------------------------------------------------------------

/** What the contract stores of an owner's balance: one amount in two ways, a sum of PCTs (the balance as of the owner's last payment, and
    each amount received since, by its number) and an ElGamal ciphertext. */
export interface Stored { balance: PCT; received: Map<bigint, PCT>; egct: EGCT }
/** What opens an owner's read: the key (byOwnerKey), or a proof of such a read (proof.ts). */
export interface Opens {
    product: Product;
    /** What was held, or null where it cannot be told, and by which of the two ways. */
    held(block: number, stored: Stored): { total: bigint | null; pcts: boolean; elgamal: boolean };
    /** why it cannot be told */
    why: string;
}
const nothing = (pct: PCT) => pct.every(x => x === 0n);
export const byOwnerKey = (product: Product): Opens => ({ product, why: "does not open with this key", held(_, s) {
    const parts = [s.balance, ...s.received.values()].map(pct => nothing(pct) ? 0n : openPCT(product, pct));
    const total = parts.includes(null) ? null : (parts as bigint[]).reduce((x, v) => x + v, 0n);
    return { total, pcts: total !== null, elgamal: total !== null && egctHolds(product, s.egct, total) };
} });
/** The ciphertexts an owner's read rests on, with what was found in each balance: what a proof has to open, and no more. */
export interface RestsOn { balances: Map<number, { egct: EGCT; total: bigint | null }>; amounts: PCT[] }

export interface OwnerRead { endpoints: [Evm, Evm]; token: Token; owner: string; opens: Opens; first: number; last: number; grant: string }
/** The owner's balance after any block, each asked for once; `rests` gains them. */
function balances(o: Pick<OwnerRead, "endpoints" | "token" | "owner" | "opens">, rests: RestsOn) {
    const [, b] = o.endpoints, t = o.token, owner = getAddress(o.owner), asked = new Map<number, ReturnType<typeof at>>();
    const at = async (block: number): Promise<ReturnType<Opens["held"]> & { received: Map<bigint, PCT> }> => {
        type Raw = { eGCT: { c1: { x: bigint; y: bigint }; c2: { x: bigint; y: bigint } }; amountPCTs: { pct: bigint[]; index: bigint }[]; balancePCT: bigint[] };
        const r = t.underlying ? await b.held<Raw | null>(EERC, t.address, "getBalanceFromTokenAddress", [owner, t.underlying], block, null)
            : await b.held<Raw | null>(EERC, t.address, "balanceOfStandalone", [owner], block, null);
        if (!r) return { total: 0n, pcts: true, elgamal: true, received: new Map() };
        const numbers = (p: bigint[]) => p.map(BigInt), point = (p: { x: bigint; y: bigint }): Pt => [BigInt(p.x), BigInt(p.y)];
        const stored: Stored = { balance: numbers(r.balancePCT), received: new Map(r.amountPCTs.map(x => [BigInt(x.index), numbers(x.pct)])), egct: { c1: point(r.eGCT.c1), c2: point(r.eGCT.c2) } };
        const held = o.opens.held(block, stored);
        rests.balances.set(block, { egct: stored.egct, total: held.elgamal ? held.total : null });
        return { ...held, received: stored.received };
    };
    return (block: number) => { if (!asked.has(block)) asked.set(block, at(block)); return asked.get(block)!; };
}
/** Only what the owner held before the first block and at the last. */
export async function readHeld(o: Pick<OwnerRead, "endpoints" | "token" | "owner" | "opens" | "first" | "last">) {
    const at = balances(o, { balances: new Map(), amounts: [] });
    return { opening: (await at(o.first - 1)).total, closing: (await at(o.last)).total };
}

export async function readOwner(o: OwnerRead) {
    const [a, b] = o.endpoints, t = o.token, owner = getAddress(o.owner), u = (x: bigint) => units(x, t.decimals), rests: RestsOn = { balances: new Map(), amounts: [] }, balanceAt = balances(o, rests);

    const logs = await logsIn((fromBlock, toBlock) => a.getLogs({ address: t.address, fromBlock, toBlock }), o.first, o.last);
    const events = (await eventsOf(a, t, logs)).filter(e => [e.user, e.from, e.to].includes(owner));
    const opening = (await balanceAt(o.first - 1)).total;
    let running = opening;
    const movements: Movement[] = [];
    for (let i = 0; i < events.length;) {
        const block = events[i].block;
        let j = i;
        while (j < events.length && events[j].block === block) j++;
        const group = events.slice(i, j);
        i = j;
        const [before, after] = [await balanceAt(block - 1), await balanceAt(block)];
        const step = before.total === null || after.total === null ? null : after.total - before.total;
        // the amounts received in the block, as their own PCTs (each new since the block before), in order
        const fresh = [...after.received.entries()].filter(([k]) => !before.received.has(k)).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, pct]) => pct);
        const sides: Side[] = [];
        for (const ev of group) {
            for (const out of ev.from && ev.from === ev.to ? [true, false] : [ev.user ? ev.name === "Withdraw" || ev.name === "PrivateBurn" : ev.from === owner]) {
                const s: Side = { ev, account: owner, out, party: ev.name === "PrivateTransfer" ? (out ? ev.to! : ev.from!) : "", reads: [], failed: [] };
                if (ev.unknownToken) s.failed.push("which of the converter's ERC-20s moved: the transfer was made through another contract");
                if (ev.amount !== undefined) {
                    const signed = out ? -ev.amount : ev.amount;
                    s.reads.push({ what: ev.name === "Deposit" ? "deposit amount" : "withdrawal amount", how: "the event (public)", amount: u(signed), source: a.host });
                    const w = await wrappedMoved(b, t, ev.tx);
                    if (w !== null) s.reads.push({ what: "the wrapped ERC-20's transfers", how: "the ERC-20's own transfers to and from the eERC in the transaction", amount: u(w), source: b.host });
                    s.amount = signed;
                } else if (!out) {
                    const pct = fresh.shift(), v = pct ? openPCT(o.opens.product, pct) : null;
                    if (pct) rests.amounts.push(pct);
                    if (v === null) s.failed.push("the amount received, as the owner's own PCT");
                    else { s.reads.push({ what: "amount received", how: "the amount's own PCT for the owner, opened", amount: u(v), source: b.host }); s.amount = v; }
                }
                sides.push(s);
            }
        }
        // the balance step: each side's alone, or the block's shared
        const stepReads = (value: bigint, note: string, of?: "total") => {
            const r: Read[] = [], total = of ? { of } : {};
            if (before.pcts && after.pcts) r.push({ what: "balance step (PCTs)", how: `the owner's balance PCTs at blocks ${block - 1} and ${block}${note}`, amount: u(value), source: b.host, ...total });
            if (before.elgamal && after.elgamal) r.push({ what: "balance step (ElGamal)", how: `the balance's ElGamal ciphertext holds both balances${note}`, amount: u(value), source: b.host, ...total });
            return r;
        };
        const unknown = sides.filter(s => s.amount === undefined && !s.failed.length), held = before.elgamal && after.elgamal;
        if (step !== null && !held) for (const s of sides) s.unconfirmed = "the balance's ElGamal ciphertext does not hold the balance its PCTs give";
        if (step === null) for (const s of sides) s.failed.push(`the balance step (the owner's balance ${o.opens.why})`);
        else if (sides.length === 1 && !sides[0].failed.length) {
            const s = sides[0];
            s.amount ??= step;
            s.reads.push(...stepReads(step, ""));
        } else if (unknown.length <= 1) {
            const known = sides.filter(s => s.amount !== undefined).reduce((x, s) => x + s.amount!, 0n);
            if (unknown.length === 1) {
                unknown[0].amount = step - known;
                unknown[0].reads.push(...stepReads(step - known, ", less the block's other movements", "total"));
            } else if (step === known) {
                for (const s of sides.filter(s => s.amount !== undefined)) s.reads.push(...stepReads(s.amount!, `: it moved by the sum of the block's ${sides.length} movements`, "total"));
            } else for (const s of sides) s.unconfirmed = `the balance moved ${u(step)} across block ${block}; the block's movements add up to ${u(known)}`;
        } else for (const s of unknown) s.failed.push(`the amount: ${unknown.length} payments out in block ${block}, and the balance step gives only their sum`);

        const time = await a.timeOf(block);
        for (const s of sides) {
            running = running === null || s.amount === undefined ? null : running + s.amount;     // every amount is signed already
            s.balance = running;
            movements.push(movement(t, s, o.grant, time, "the balance's ElGamal ciphertext, which holds no other amount, is all a proof opens"));
        }
    }
    const ends = [await balanceAt(o.first - 1), await balanceAt(o.last)];
    return { movements, opening, closing: ends[1].total, held: ends.every(e => e.total === null || e.elgamal), rests };
}

// ---- the auditor's read -----------------------------------------------------------------------------------------------

export const ONE_READ = "the auditor reads a private amount once: the event carries it for the auditor alone";

/** A row of an account's history: a movement, or (m null) a private movement this key could not read, after which the
    account's balance is not known to it. `balance` is the account's balance after the row, while known; `pct` the amount as the
    auditor was sent it. */
export interface AuditRow { account: string; time: number; block: number; balance: bigint | null; m: Movement | null; pct?: PCT }

/** From when an auditor's books of some accounts can be told (unix seconds), in a period that begins at `from`, by a key named at `named`: after
    the last private movement in it that the key could not read, which was before it was the auditor. Several blocks can share a second, and
    what a read covers is told in seconds, so one in the very second of the change counts as before it. */
export const tellsFrom = (rows: Pick<AuditRow, "m" | "time">[], from: number, named: number): number => rows.reduce((after, x) => (!x.m && x.time >= from && x.time <= named ? Math.max(after, x.time + 1) : after), from);

/** The public events of an eERC contract: the whole of them. */
export const tokenLogs = (a: Evm, network: string, contract: string): LogsOf =>
    ({ network, contract, begins: async () => ({ block: await a.deployedAt(contract, await a.getBlockNumber()), whole: true }) });

/** Every movement on the token from its first block, for every account, with the times the key was the auditor. The
    contract's events are public and the same for every reader, so they are kept between runs where a state folder is given
    (core/history.ts); the amounts are opened afresh on every read. */
export async function readAuditor(o: { endpoints: [Evm, Evm]; token: Token; product: Product; pub: Pt; last: number; grant: string; state?: string }) {
    const [a, b] = o.endpoints, t = o.token, u = (x: bigint) => units(x, t.decimals);
    const logs = await contractLogs(a, { ...tokenLogs(a, t.network, t.address), last: o.last, state: o.state });
    const events = await eventsOf(a, t, logs);
    // which of the addresses the token named its auditor holds this key
    let auditor: string | undefined;
    for (const named of new Set(events.filter(e => e.name === "AuditorChanged").map(e => e.auditor!))) if (await holdsKey(a, t, named, o.pub)) { auditor = named; break; }
    if (!auditor) throw new AdapterError("material-refused", "this key has never been the token's auditor");
    const rows: AuditRow[] = [];
    const windows: { from: number; until: number | null }[] = [];
    const running = new Map<string, bigint | null>();
    for (const ev of events) {
        const time = seconds(await a.timeOf(ev.block));
        if (ev.name === "AuditorChanged") {
            const last = windows.at(-1);
            if (last && last.until === null && ev.auditor !== auditor) last.until = time;
            if (ev.auditor === auditor && (!last || last.until !== null)) windows.push({ from: time, until: null });
            continue;
        }
        const ours = ev.auditor === auditor;
        const audited = ev.pct && ours ? openPCT(o.product, ev.pct) : null;
        const accounts = ev.name === "PrivateTransfer" ? [ev.from!, ev.to!] : [ev.user!];
        if (ev.amount === undefined && !ours) {
            // a private amount for another auditor: this key cannot read it, and the accounts' balances are not known after
            for (const account of accounts) { running.set(account, null); rows.push({ account, time, block: ev.block, balance: null, m: null }); }
            continue;
        }
        for (const [k, account] of accounts.entries()) {
            const out = ev.name === "PrivateTransfer" ? k === 0 : ev.name === "Withdraw" || ev.name === "PrivateBurn";
            const s: Side = { ev, account, out, party: ev.name === "PrivateTransfer" ? accounts[1 - k] : "", reads: [], failed: [] };
            const sign = out ? -1n : 1n;
            if (ev.unknownToken) s.failed.push("which of the converter's ERC-20s moved: the transfer was made through another contract");
            if (ev.amount !== undefined) {
                s.reads.push({ what: ev.name === "Deposit" ? "deposit amount" : "withdrawal amount", how: "the event (public)", amount: u(sign * ev.amount), source: a.host });
                const w = await wrappedMoved(b, t, ev.tx);
                if (w !== null) s.reads.push({ what: "the wrapped ERC-20's transfers", how: "the ERC-20's own transfers to and from the eERC in the transaction", amount: u(w), source: b.host });
            }
            if (audited !== null) s.reads.push({ what: "auditor PCT", how: "the event's amount for the auditor, opened with the auditor key", amount: u(sign * audited), source: a.host });
            else if (ours && ev.pct) s.failed.push("the event's amount for the auditor: its PCT does not open with this key");
            s.amount = sign * (ev.amount ?? audited ?? 0n);
            const before = running.has(account) ? running.get(account)! : 0n;
            s.balance = before === null || s.failed.length ? null : before + s.amount;
            running.set(account, s.balance);
            rows.push({ account, time, block: ev.block, balance: s.balance, m: movement(t, s, o.grant, await a.timeOf(ev.block), ONE_READ), ...(ours && ev.pct ? { pct: ev.pct } : {}) });
        }
    }
    return { rows, windows };
}
