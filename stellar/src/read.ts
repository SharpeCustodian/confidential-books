/* Reading an account of a Stellar confidential token (OpenZeppelin's, packages/confidential) into movement/2, with one
   of two keys, neither of which can spend:
   - the account's VIEWING key: vk opens every amount the account sends or receives and every balance checkpoint
     (spending needs sk, from which vk is derived one way);
   - its AUDITOR's key (docs/protocol/auditing.md): every account names an auditor id at registration, and every
     transfer and withdrawal carries channels to the sender's and the recipient's auditors, keyed by ECDH with R_e. The
     sender channel opens the amount, the new balance and its blinding; the recipient channel the amount and its
     blinding. One auditor key so reads every account bound to its id, forward from when it was the registry's key.
   The reader replays the account's events with the wallet's own update rules (docs/protocol/wallet-state.md):
     deposit             public amount, into the receiving balance
     transfer in         amount from ṽ with ECDH(vk, R_e); its blinding too
     transfer out        amount from ṽ with the sender's ephemeral key r_e = Poseidon(δ_eph, vk, σ) and the recipient's
                         public viewing key; the new balance from b̃
     withdraw            public amount; the new balance from b̃
     merge               receiving folds into spendable (no movement)
   The replay begins at the account's registration. Where that is out of reach (the endpoint no longer keeps it, or an
   auditor's key was named after it), it begins at the first event the key can read, not knowing what the account held.
   A merge empties the receiving balance, and the next outgoing proof publishes the spendable one: from there both are
   known, and what the account held where the replay began is worked back from them, as every amount in between was read.
   What no balance step could confirm by then says so.
   Each movement is read twice: its own amount (decrypted, or public), and the account's committed balance, which the
   chain binds: every outgoing proof publishes the new balance (b̃), so balance before − balance after must equal the
   amount; and the Pedersen commitments the contract stores must open to the replayed balances (value AND blinding), which
   confirms every incoming amount since. Delegated spending (spenders) is not read by this method: its amounts open to the
   spender's key and the auditor's, not the owner's viewing key. */
import { Account, Address, Contract, Networks, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { D, addressToField, amountOf, commit, ecdh, fieldFromBytes, mul, pointFromBytes, poseidon, spongeSqueeze, H, type Point } from "./crypto.js";
import { checkReads, rawUnits, units, type Grant, type Movement, type Read } from "../../core/spec.js";
import { AdapterError, agreed, patiently, reason } from "../../core/adapter.js";

export interface StellarOptions {
    grant: Grant;
    rpc: string; rpc2?: string;
    network: "testnet" | "pubnet";
    token: string;                 // the confidential token contract (C…)
    account: string;               // the account read (G… or C…)
    viewingKey?: bigint;           // one of these two
    auditorKey?: bigint;
    fromLedger: number; fromTime: string;      // the oldest ledger the endpoint keeps, and its time
    decimals: number;              // the underlying's; a classic asset's contract has 7
}

/** A Stellar RPC endpoint: each request given up after a minute, as without a limit one that never answers holds the read, and asked
    again while the endpoint is busy. */
const alone = (url: string): rpc.Server => new Proxy(new rpc.Server(url, { timeout: 60_000, allowHttp: /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(`${url}/`) }), { get: (server, name) => {
    const f = server[name as keyof rpc.Server] as unknown;
    return typeof f === "function" ? (...args: unknown[]) => patiently(async () => f.apply(server, args)) : f;
} });
/** Two endpoints, where a request gives two: from here on each is asked whatever the other is, and the two must give one answer. */
const others = new Map<string, string>();
export function confirmedBy(a: string, b?: string): void { if (b && a !== b) { others.set(a, b); others.set(b, a); } }
const bytes = (x: { toXDR(format: "base64"): string } | undefined) => x?.toXDR("base64");
/** What both endpoints say to each question, but for events, which each gives in pages of its own (contractEvents), and a contract's
    entries, of which only what is used must be the same (entryOf). */
const ONE: { [K in "getHealth" | "getLedgers" | "simulateTransaction"]: (a: Awaited<ReturnType<rpc.Server[K]>>, b: Awaited<ReturnType<rpc.Server[K]>>) => Awaited<ReturnType<rpc.Server[K]>> | undefined } = {
    getHealth: (a, b) => ({ ...a, latestLedger: Math.min(a.latestLedger, b.latestLedger), oldestLedger: Math.max(a.oldestLedger, b.oldestLedger) }),
    getLedgers: (a, b) => [a, b].map(x => JSON.stringify(x.ledgers.map(l => [l.sequence, l.hash, String(l.ledgerCloseTime)]))).every((x, _, all) => x === all[0]) ? a : undefined,
    simulateTransaction: (a, b) => rpc.Api.isSimulationError(a) ? (rpc.Api.isSimulationError(b) ? a : undefined) : !rpc.Api.isSimulationError(b) && bytes(a.result?.retval) === bytes(b.result?.retval) ? a : undefined,
};
export const connect = (url: string): rpc.Server => {
    const own = alone(url), with_ = others.get(url);
    if (!with_) return own;
    const other = alone(with_), hosts: [string, string] = [new URL(url).host, new URL(with_).host];
    return new Proxy(own, { get: (server, name) => name === "other" ? { server: other, hosts } : name in ONE
        ? (...args: never[]) => agreed(hosts, String(name), [server, other].map(s => () => (s[name as "getHealth"] as (...a: never[]) => Promise<never>)(...args)) as never, ONE[name as "getHealth"] as never) : server[name as keyof rpc.Server] });
};
const otherOf = (server: rpc.Server) => (server as unknown as { other?: { server: rpc.Server; hosts: [string, string] } }).other;
/** Decoded values as text: the same text, the same values. */
const told = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v));
/** What `used` takes out of an entry of a contract's, given what it holds and the ledger that last changed it. Two endpoints are each at a
    ledger of their own: what is taken must be the same, and the rest of a busy entry may have moved between them. An entry that is not
    there is told as `missing`; an endpoint that fails is not. */
async function entryOf<T>(server: rpc.Server, contract: string, key: xdr.ScVal, missing: string, used: (held: xdr.ScVal, ledger: number) => T): Promise<T> {
    const from = (s: rpc.Server) => async () => {
        const entry = await s.getContractData(contract, key, rpc.Durability.Persistent).catch((e: unknown) => {
            throw (e as { code?: unknown }).code === 404 ? new AdapterError("request-invalid", missing) : new AdapterError("endpoint-failed", `the endpoint did not give an entry of ${contract}: ${reason(e)}`);
        });
        // stellar-sdk 17: the entry is a class whose value holds the contract data entry; earlier versions: a union with contractData()
        const raw = entry.val as unknown as { value?: { val: xdr.ScVal }; contractData?: () => { val(): xdr.ScVal } };
        return used(raw.value ? raw.value.val : raw.contractData!().val(), entry.lastModifiedLedgerSeq ?? 0);
    };
    const pair = otherOf(server);
    return pair ? agreed(pair.hosts, `getContractData (${contract})`, [from(server), from(pair.server)], (a, b) => told(a) === told(b) ? a : undefined) : from(server)();
}

export type Ev = { type: string; ledger: number; time: string; tx: string; id: string; topics: string[]; data: Record<string, unknown> };
const NAMES = new Set(["register", "deposit", "merge", "withdraw", "transfer", "spender_transfer", "set_spender", "revoke_spender", "clawback", "recovered"]);
export const f = (b: unknown) => fieldFromBytes(b as Uint8Array);
const FIELD = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
export const mod = (x: bigint) => ((x % FIELD) + FIELD) % FIELD;
const ORDER = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;

/** Every event a contract emitted from a ledger on, in order (event ids sort in the order the events happened). Of two endpoints, what
    both give, as far as both have got. */
export async function contractEvents(server: rpc.Server, contract: string, fromLedger: number, names: Set<string>): Promise<Ev[]> {
    const pair = otherOf(server), ask = (s: rpc.Server) => () => eventsOf(s, contract, fromLedger, names);
    if (!pair) return (await ask(server)()).events;
    return (await agreed(pair.hosts, `getEvents (${contract}, from ledger ${fromLedger})`, [ask(server), ask(pair.server)], (a, b) => {
        const through = Math.min(a.through, b.through), [x, y] = [a, b].map(r => r.events.filter(e => e.ledger <= through));
        return told(x) === told(y) ? { events: x, through } : undefined;
    })).events;
}
async function eventsOf(server: rpc.Server, contract: string, fromLedger: number, names: Set<string>): Promise<{ events: Ev[]; through: number }> {
    const out: Ev[] = [];
    let cursor: string | undefined;
    for (;;) {
        const page = await server.getEvents(cursor ? { cursor, filters: [{ type: "contract", contractIds: [contract] }], limit: 1000 }
            : { startLedger: fromLedger, filters: [{ type: "contract", contractIds: [contract] }], limit: 1000 })
            .catch((e: Error) => { throw new AdapterError("endpoint-failed", `the endpoint would not give ${contract}'s events from ledger ${fromLedger}: ${reason(e)}`); });
        for (const e of page.events) {
            const topics = e.topic.map(t => scValToNative(t));
            if (typeof topics[0] !== "string" || !names.has(topics[0])) continue;
            out.push({ type: topics[0], ledger: e.ledger, time: e.ledgerClosedAt.replace(/\.\d+Z$/, "Z"), tx: e.txHash, id: e.id,
                topics: topics.slice(1).map(String), data: (scValToNative(e.value) ?? {}) as Record<string, unknown> });
        }
        // a page ends where the endpoint stopped scanning (about ten thousand ledgers a request), however few events it
        // found: keep asking until the cursor reaches the latest ledger, or the history is cut short without a word
        if (page.cursor === cursor) throw new AdapterError("endpoint-failed", `the endpoint gives the same page of ${contract}'s events again`);
        cursor = page.cursor;
        if (Number(BigInt(cursor.split("-")[0]) >> 32n) >= page.latestLedger) return { events: out, through: page.latestLedger };
    }
}
/** Every event the token emitted from a ledger on, in order. */
export const tokenEvents = (server: rpc.Server, token: string, fromLedger: number) => contractEvents(server, token, fromLedger, NAMES);

/** An account's record as the contract stores it (persistent storage, key Account(address)). */
const recordOf = <T>(server: rpc.Server, token: string, account: string, used: (v: Record<string, Uint8Array | number>, ledger: number) => T): Promise<T> => entryOf(server, token,
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Account"), new Address(account).toScVal()]), `${account} has no account on the confidential token ${token}`, (held, ledger) => used(scValToNative(held), ledger));
/** The public viewing key of who was paid, or paid: all that is used of another's record, whose balances move whenever it is paid. */
export const viewingKeyOf = async (server: rpc.Server, token: string, account: string): Promise<Point> => pointFromBytes(await recordOf(server, token, account, v => v.viewing_public_key as Uint8Array));
/** The whole record of the account that is read. */
export async function accountRecord(server: rpc.Server, token: string, account: string) {
    const { v, ledger } = await recordOf(server, token, account, (v, ledger) => ({ v, ledger }));
    return { y: pointFromBytes(v.spending_public_key as Uint8Array), pvk: pointFromBytes(v.viewing_public_key as Uint8Array),
        spend: pointFromBytes(v.spendable_commitment as Uint8Array), receive: pointFromBytes(v.receiving_commitment as Uint8Array), auditorId: v.auditor_id as number, ledger };
}

/** A value from the token's instance storage, by its key's enum variant (Auditor, UnderlyingAsset), decoded with
    scValToNative, which is stable across the SDK's XDR models. */
export async function tokenSetting(server: rpc.Server, token: string, variant: string): Promise<unknown> {
    return entryOf(server, token, xdr.ScVal.scvLedgerKeyContractInstance(), `${token} is not a contract on this network`, held => {
        const inner = held as unknown as { type?: string; instance?: { storage: { key: xdr.ScVal; val: xdr.ScVal }[] | null } };
        if (inner.type !== "scvContractInstance" || !inner.instance) throw new AdapterError("request-invalid", `${token} is not a contract instance`);
        const entry = (inner.instance.storage ?? []).find(en => { const key = scValToNative(en.key); return Array.isArray(key) && key[0] === variant; });
        if (!entry) throw new AdapterError("request-invalid", `${token} holds no ${variant}: it is not a confidential token`);
        return scValToNative(entry.val);
    });
}

/** A read-only call, simulated (nothing is sent). `source` is any existing account. */
export async function simulate(server: rpc.Server, contract: string, fn: string, args: xdr.ScVal[], source: string, network: "testnet" | "pubnet"): Promise<unknown> {
    const tx = new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: network === "testnet" ? Networks.TESTNET : Networks.PUBLIC })
        .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new AdapterError("endpoint-failed", `${fn} on ${contract} failed: ${sim.error}`);
    return scValToNative(sim.result!.retval);
}

/** The key the token's auditor registry holds for an auditor id now: the registry is the one the token names in its
    instance storage (key Auditor), read with get_key, as the token itself reads it when it builds a proof's inputs. */
export async function auditorKeyFor(server: rpc.Server, token: string, auditorId: number, source: string, network: "testnet" | "pubnet"): Promise<Point> {
    const registry = String(await tokenSetting(server, token, "Auditor"));
    return pointFromBytes(await simulate(server, registry, "get_key", [nativeToScVal(auditorId, { type: "u32" })], source, network) as Uint8Array);
}

/** When a key was an auditor id's key (spec/grant.md: `forward`): the registry's events give each registration and
    rotation, so the key reads from where it became the id's key (null: before what the endpoint keeps) until it was
    rotated away (null: it still is). A key the registry never held for the id is refused. */
export async function auditorWindow(server: rpc.Server, token: string, auditorId: number, K: Point, source: string, network: "testnet" | "pubnet", fromLedger: number):
    Promise<{ from: Ev | null; until: Ev | null }> {
    const registry = String(await tokenSetting(server, token, "Auditor"));
    const events = (await contractEvents(server, registry, fromLedger, new Set(["auditor_registered", "auditor_rotated"])))
        .filter(e => Number(e.topics[0]) === auditorId);
    const point = (b: unknown) => pointFromBytes(b as Uint8Array);
    let from: Ev | null = null, until: Ev | null = null;
    for (const e of events) {
        const became = e.type === "auditor_registered" ? point(e.data.point) : point(e.data.new_point);
        if (became.equals(K) && !from) { from = e; continue; }
        if (from && e.type === "auditor_rotated" && point(e.data.old_point).equals(K)) { until = e; break; }
    }
    if (!from) {
        // no event in what the endpoint keeps made it the key: it must be the key now, held since before
        const current = await auditorKeyFor(server, token, auditorId, source, network);
        if (!current.equals(K)) throw new AdapterError("material-refused", `this key is not auditor ${auditorId}'s: k·H is neither the registry's key nor one it held`);
        if (events.some(e => e.type === "auditor_rotated"))
            throw new AdapterError("material-refused", `this key is auditor ${auditorId}'s now, but the registry's events do not show when it became so`);
    }
    return { from, until };
}

/** What an event moved of the account's private balance: in, out, or both for a transfer to itself; nothing for a merge. One paid by
    a delegate, out of what another account set aside for it, comes in as any other does. What the account itself sets aside, and what
    the token's administrator takes or moves, this reader does not follow: its balance could not be told after it. */
export function sidesOf(e: Ev, me: string): { out: boolean; movement: Movement["movement"]; party: string }[] {
    const [from, to] = e.type === "spender_transfer" ? e.topics.slice(1) : e.topics, with_ = (other: string) => (other === me ? "" : other);
    if ((["set_spender", "revoke_spender", "spender_transfer", "clawback"].includes(e.type) && from === me) || (e.type === "recovered" && e.topics.includes(me)))
        throw new AdapterError("method-unsupported", `${e.type} at ledger ${e.ledger}: ${me} has set money aside for a delegate, or the token's administrator has moved it, which this reader does not follow yet`);
    if (e.type === "spender_transfer") return to === me ? [{ out: false, movement: "received", party: from }] : [];
    if (e.type === "deposit" && to === me) return [{ out: false, movement: from === me ? "public to private" : "received", party: with_(from) }];
    if (e.type === "withdraw" && from === me) return [{ out: true, movement: to === me ? "private to public" : "paid", party: with_(to) }];
    if (e.type !== "transfer") return [];
    return [...(from === me ? [{ out: true, movement: to === me ? "to own account" as const : "paid" as const, party: with_(to) }] : []),
        ...(to === me ? [{ out: false, movement: from === me ? "from own account" as const : "received" as const, party: with_(from) }] : [])];
}
/** A transfer's amount and the blinding of its commitment, from the secret its two sides share. */
export const unmask = (s: bigint, e: Ev): Opening => ({ v: amountOf(mod(f(e.data.v_tilde) - poseidon(D.transfer_amount, s, saltOf(e)))), r: poseidon(D.transfer_blind, s, saltOf(e)) });
/** The number a payment's masks are made with. */
export const saltOf = (e: Ev) => f(e.data.sigma ?? e.data.sigma_a_new);

/** A transfer's amount from the channel it carries for the payer's auditor, with the secret the auditor's key shares with it. */
export const auditedOut = (s: bigint, e: Ev): bigint => amountOf(mod(f(e.data.v_tilde_aud_s) - spongeSqueeze(3, D.aud_s, s, saltOf(e))[0]));
/** The same from the channel for the payee's auditor, with the blinding of its commitment. */
export const auditedIn = (s: bigint, e: Ev): Opening => {
    const [mv, mr] = spongeSqueeze(2, D.aud_r, s, saltOf(e));
    return { v: amountOf(mod(f(e.data.v_tilde_aud_r) - mv)), r: mod(f(e.data.r_tilde_aud_r) - mr) };
};

/** A balance and the blinding of its commitment. */
export interface Opening { v: bigint; r: bigint }
export interface StellarRead {
    movements: Movement[];                    // each with the balance after it, empty where the history never tells it
    from: string | null;                      // the time the replay begins, when that is after the account's registration
    opening: string | null;                   // what the account held there; null where the history never tells it
    stoppedAt: string | null;                 // the time the read stopped, when an auditor key was rotated away
    /** every event that names the account, and what its two balances opened to before each and after the last, where known: for
        a proof (proof.ts), and never in the books */
    own: Ev[]; held: { spend: Opening | null; receive: Opening | null }[];
}
const LATE = "what the account held where this history begins is not known, so no step in its balance could confirm it";


export async function readStellar(o: StellarOptions): Promise<StellarRead> {
    const a = connect(o.rpc), b = connect(o.rpc2 ?? o.rpc);
    const srcA = new URL(o.rpc).host, srcB = new URL(o.rpc2 ?? o.rpc).host;
    const d = o.decimals, me = o.account;
    // the asset is the confidential token itself (spec/README.md, provisional names), whose balances are 1:1 the underlying's
    const network = `stellar:${o.network}`, asset = `${network}/ctoken:${o.token}`;
    if ((o.viewingKey === undefined) === (o.auditorKey === undefined)) throw new AdapterError("request-invalid", "give the account's viewing key or its auditor's key: one of them");
    const auditor = o.auditorKey !== undefined, vk = o.viewingKey ?? 0n, k = o.auditorKey ?? 0n;

    // the key must be the account's: its public viewing key on chain must be vk·H, or the auditor registry must have held
    // k·H for the account's auditor id; a key since rotated away reads until its rotation, and the read says so
    const mine = await accountRecord(a, o.token, me);
    let held: Awaited<ReturnType<typeof auditorWindow>> = { from: null, until: null };
    if (auditor) held = await auditorWindow(a, o.token, mine.auditorId, mul(H, k), StrKey.isValidEd25519PublicKey(me) ? me : o.grant.reader ?? me, o.network, o.fromLedger);
    else if (!mine.pvk.equals(mul(H, vk))) throw new AdapterError("material-refused", "this viewing key is not the account's (vk·H differs from its registered public viewing key)");
    const pvks = new Map<string, Point>();
    const pvkOf = async (acct: string) => { if (!pvks.has(acct)) pvks.set(acct, await viewingKeyOf(a, o.token, acct)); return pvks.get(acct)!; };

    // the account's events while the key could read them. Where its registration is not among them, what it held is not known
    const own = (await tokenEvents(a, o.token, o.fromLedger)).filter(e => e.topics.includes(me) && (!held.until || e.id < held.until.id));
    const registration = own.find(e => e.type === "register"), late = !registration || (held.from !== null && registration.id < held.from.id);
    const events = late && held.from ? own.filter(e => e.id >= held.from!.id) : own;
    const zero = (): Opening => ({ v: 0n, r: 0n });
    let spend = late ? null : zero(), receive = late ? null : zero();
    // incoming movements wait for the chain to confirm them: in receiving, or merged into spendable
    let waiting: { m: Movement; where: "receive" | "spend" }[] = [];
    const out: Movement[] = [];
    const row = (e: Ev, movement: Movement["movement"], party: string, amount: bigint, reads: Read[]): Movement => ({
        version: "movement/2", network, rail: "stellar-confidential", family: "decrypt", account: `${network}:${me}`, asset, time_utc: e.time, block: String(e.ledger),
        transaction: e.tx, movement, visibility: "private", party, amount: units(amount, d), balance_after: spend && receive ? units(spend.v + receive.v, d) : "",
        matched: "-", grant: o.grant.id, reads, checks: checkReads(reads, LATE),
    });
    /** What waits in one of the two balances is confirmed by it, or not; `ok` null where that balance was not known. */
    const settle = (where: "receive" | "spend", ok: boolean | null, how: string, source: string) => {
        for (const { m } of waiting.filter(w => w.where === where)) {
            if (ok) m.reads.push({ what: "committed balance", how, amount: m.reads[0].amount, source, of: "total" });
            m.checks = ok === false ? `COULD NOT CONFIRM: ${how}: it does not` : checkReads(m.reads, LATE);
        }
        waiting = waiting.filter(w => w.where !== where);
    };
    // an outgoing proof publishes the new spendable balance and its blinding: for the viewing key in b̃ (the blinding
    // derived from vk and σ); for the auditor in the sender channel (b̃_aud,s and r̃_aud,s, lanes 1 and 2)
    const opened = (e: Ev): { vNew: bigint; rNew: bigint; via: string } => {
        const sigma = f(e.data.sigma);
        if (!auditor) return { vNew: amountOf(mod(f(e.data.b_tilde) - poseidon(D.enc_bal, vk, sigma))), rNew: poseidon(D.spend_r, vk, sigma), via: "b̃" };
        const [, mb, mr] = spongeSqueeze(3, D.aud_s, ecdh(k, pointFromBytes(e.data.r_e_point as Uint8Array)), sigma);
        return { vNew: amountOf(mod(f(e.data.b_tilde_aud_s) - mb)), rNew: mod(f(e.data.r_tilde_aud_s) - mr), via: "b̃_aud,s" };
    };
    // it confirms the amount and everything merged before it, where the balance before it was known
    const checkpoint = (e: Ev, amount: bigint | null): Read[] => {
        let shown: ReturnType<typeof opened>;
        try { shown = opened(e); } catch { spend = null; settle("spend", null, "", srcA); return []; }
        const { vNew, rNew, via } = shown, step = spend && amount !== null ? spend.v - vNew : null;
        settle("spend", step === null ? null : step === amount, `the balance checkpoint at ledger ${e.ledger} (${via}) equals the replay`, srcA);
        spend = { v: vNew, r: rNew };
        return step === null ? [] : [{ what: "balance step", how: `spendable before (replayed) − after (${via}, proof-bound) at ledger ${e.ledger}`, amount: units(-step, d), source: srcA }];
    };
    /** An event whose amount does not open, whatever the reason: a movement all the same, and the balance is not known after it. */
    const unopened = (e: Ev, movement: Movement["movement"], party: string, why: unknown) => {
        const m = row(e, movement, party, 0n, []);
        m.checks = `COULD NOT READ: the transfer's amount (${reason(why)})`;
        out.push(m);
    };
    const incoming = (e: Ev, movement: Movement["movement"], party: string, amount: bigint, blinding: bigint, read: Omit<Read, "amount">) => {
        if (receive) receive = { v: receive.v + amount, r: (receive.r + blinding) % ORDER };
        const m = row(e, movement, party, amount, [{ ...read, amount: units(amount, d) }]);
        out.push(m); waiting.push({ m, where: "receive" });
    };

    const at = own.slice(0, own.length - events.length).map(() => ({ spend: null, receive: null } as StellarRead["held"][number]));
    for (const e of events) {
        at.push({ spend, receive });
        const sides = sidesOf(e, me);
        if (e.type === "merge") {
            spend = spend && receive ? { v: spend.v + receive.v, r: (spend.r + receive.r) % ORDER } : null;
            receive = zero();
            for (const w of waiting) w.where = "spend";
        }
        for (const { out: paying, movement, party } of sides) {
            if (e.type === "deposit") { incoming(e, movement, party, BigInt(e.data.amount as bigint), 0n, { what: "deposit amount", how: "public event", source: srcA }); continue; }
            if (e.type === "withdraw") {
                const amount = BigInt(e.data.amount as bigint), step = checkpoint(e, amount);
                out.push(row(e, movement, party, -amount, [{ what: "withdrawal amount", how: "public event", amount: units(-amount, d), source: srcA }, ...step]));
                continue;
            }
            if (paying) {
                let amount: bigint | null = null, how = "", why: unknown;
                try {
                    const sigma = saltOf(e), Re = pointFromBytes(e.data.r_e_point as Uint8Array);
                    if (auditor) {
                    amount = auditedOut(ecdh(k, Re), e);
                    how = "ṽ_aud,s opened with the auditor's key (the sender's auditor channel, ECDH with R_e)";
                } else {
                    const re = poseidon(D.eph, vk, sigma);
                    if (!mul(H, re).equals(Re)) throw new AdapterError("internal", `transfer ${e.tx}: R_e is not this account's ephemeral key: the event is not its own`);
                    amount = unmask(ecdh(re, await pvkOf(e.topics[1])), e).v;
                    how = "ṽ opened with the account's ephemeral key (from vk and σ) and the payee's public viewing key";
                    }
                } catch (x) { if (x instanceof AdapterError && x.code === "internal") throw x; why = x; }
                const step = checkpoint(e, amount);
                if (amount === null) { unopened(e, movement, party, why); continue; }
                out.push(row(e, movement, party, -amount, [{ what: "transfer amount", how, amount: units(-amount, d), source: srcA }, ...step]));
            } else {
                let opening: Opening, how: string;
                try {
                const Re = pointFromBytes(e.data.r_e_point as Uint8Array);
                if (auditor) {
                    opening = auditedIn(ecdh(k, Re), e);
                    how = "ṽ_aud,r opened with the auditor's key (the recipient's auditor channel)";
                } else { opening = unmask(ecdh(vk, Re), e); how = "ṽ opened with ECDH(vk, R_e)"; }
                } catch (x) { receive = null; unopened(e, movement, party, x); continue; }
                incoming(e, movement, party, opening.v, opening.r, { what: "transfer amount", how, source: srcA });
            }
        }
    }
    at.push({ spend, receive });

    // where the replay began not knowing the balance: worked back from the first movement after which it is known
    let opening = late ? null : 0n;
    const known = late ? out.findIndex(m => m.balance_after !== "") : -1;
    if (known >= 0) {
        opening = rawUnits(out[known].balance_after, d);
        for (let i = known; i >= 0; i--) { out[i].balance_after = units(opening, d); opening -= rawUnits(out[i].amount, d); }
    }
    const read = { movements: out, from: late ? held.from?.time ?? o.fromTime : null, opening: opening === null ? null : units(opening, d), stoppedAt: held.until?.time ?? null, own, held: at };
    if (held.until) {
        // the key was rotated away: what came after is encrypted to the next key, so the chain's commitments now cannot
        // confirm this replay; movements still waiting keep their one read, and say why
        for (const w of waiting) w.m.checks = checkReads(w.m.reads, `the auditor key was rotated away at ${held.until.time} before a checkpoint confirmed it`);
        return read;
    }
    // the chain's own commitments, from the second endpoint: they must open to the replayed balances, value and blinding
    const now = await accountRecord(b, o.token, me), opens = (c: Point, to: Opening | null) => to && c.equals(commit(to.v, to.r));
    settle("spend", opens(now.spend, spend), `the spendable commitment on chain opens to the replay (ledger ${now.ledger})`, srcB);
    settle("receive", opens(now.receive, receive), `the receiving commitment on chain opens to the replay (ledger ${now.ledger})`, srcB);
    return read;
}
export { addressToField, StrKey };
