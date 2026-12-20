/* Reading a Stellar confidential account without a key (spec/proof.md), by what a read with one left behind: the account's viewing
   key, or its auditor's. The spending key is never needed, nor is a circuit.

   A PAYMENT. Its amount is masked by a secret its two sides share: S = vk·R_e for what came in, S = r_e·PVK of the payee for
   what went out. The proof gives S, and shows without the key that it is the one (core/same-key.ts: the same number takes H to
   the account's public viewing key and R_e to S; or H to R_e, and the payee's key to S). S opens that payment and no other. The payment's own secret r_e would be simpler to hand over, and must not be: it opens the sender's auditor channel
   too, and with it the balance the payment left behind.

   AN AUDITOR'S KEY k shares S = k·R_e with every payment of the accounts bound to it. Where the account paid, S is shown in the same
   way: it opens the channel the payment carries for that auditor, the amount and how much of the account's balance could be spent
   afterwards. Where the account was paid, S must not be handed over: the payer may be bound to the same auditor, and S would open
   what the PAYER had left. What came in is shown by its commitment instead, which the contract adds to the account's receiving one:
   the amount and the blinding open the step between the two, and tell nothing else. Whether the key was the account's auditor's, and
   when, is the registry's to say.

   THE BALANCES, before the period and after it. The contract keeps two Pedersen commitments for an account, and the network
   shows them as they stood before any transaction. The proof gives the amount and the blinding each opens to: a commitment
   opens to no other amount. The payments must then make up the difference, so that none can be missing; and where the proof can open
   only one of the two ends, the payments between them give the other. */
import { Address, rpc, scValToNative } from "@stellar/stellar-sdk";
import { AdapterError, isoSecond, reason, type Balance, type Line, type Period, type Proof } from "../../core/adapter.js";
import { spanOf } from "../../core/ledger.js";
import { show, shown, written, type Group, type SameKey } from "../../core/same-key.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";
import { D, Grumpkin, H, Q, affine, commit, mul, pointFromBytes, poseidon, type Point } from "./crypto.js";
import { accountRecord, auditedIn, auditedOut, auditorWindow, connect, saltOf, sidesOf, tokenEvents, unmask, viewingKeyOf, type Ev, type Opening, type StellarRead } from "./read.js";

interface Commitments { spend: Point; receive: Point }
/** What is proven of one token: each payment, by its shared secret or by what its commitment opens to, and what the account held at
    both ends, each as hex. */
type Shown = { event: string } & (SameKey | OpeningText);
type OpeningText = { amount: string; blinding: string };
interface TokenProof { payments: Shown[]; opening?: HeldText; closing?: HeldText; auditor?: string }
type HeldText = Record<"spend" | "receive", OpeningText>;

const q = (x: bigint) => ((x % Q) + Q) % Q, hex = (x: bigint) => x.toString(16).padStart(64, "0");
const number = (text: unknown): bigint => { if (typeof text !== "string" || !/^[0-9a-f]{64}$/.test(text)) throw new Error("not 32 bytes in hex"); return BigInt(`0x${text}`); };
/** Grumpkin, as core/same-key.ts takes a curve. */
export const GRUMPKIN: Group<Point> = { name: "grumpkin", order: Q, times: mul, plus: (a, b) => a.add(b), xy: P => { const { x, y } = affine(P); return [x, y]; },
    at: (x, y) => { const P = Grumpkin.ProjectivePoint.fromAffine({ x, y }); P.assertValidity(); return P; } };
const textOf = (x: Opening): OpeningText => ({ amount: String(x.v), blinding: hex(q(x.r)) });
/** The amount a commitment holds, where the text opens it; null where it does not. An amount and it plus the curve's order are one
    commitment: only the first is an amount. */
export function opens(c: Point, said: Partial<OpeningText> | undefined): bigint | null {
    try { const v = /^\d{1,78}$/.test(said!.amount!) ? BigInt(said!.amount!) : Q; return v < Q && c.equals(commit(v, number(said!.blinding))) ? v : null; }
    catch { return null; }
}
const secretOf = (Y: Point): bigint => { const { x, y } = affine(Y); return poseidon(D.ecdh, x, y); };

/** The events whose amounts are hidden, and the point each shares its secrets by. */
const PAYMENTS = ["transfer", "spender_transfer"], eph = (e: Ev) => pointFromBytes(e.data.r_e_point as Uint8Array);
const when = (e: Ev) => Math.floor(Date.parse(e.time) / 1000);
/** The account's events in a span: the first, and the one after the last. */
const within = (own: Ev[], from: number, until: number): [number, number] => { const at = (t: number) => { const i = own.findIndex(e => when(e) >= t); return i < 0 ? own.length : i; }; return [at(from), Math.max(at(from), at(until))]; };
/** Other accounts' public viewing keys, each asked for once. */
const keysOf = (server: rpc.Server, token: string) => { const known = new Map<string, Promise<Point>>(); return (a: string) => { if (!known.has(a)) known.set(a, viewingKeyOf(server, token, a)); return known.get(a)!; }; };

/** The proof of one token's part of an owner's read, of its payments or (`payments` false) of what was held alone; `notes` gains why,
    where something of it cannot be proven. */
export async function prove(r: StellarRead, o: { url: string; token: string; account: string; key: bigint; auditor: boolean; from: number; until: number; payments: boolean }, notes: string[]): Promise<TokenProof> {
    const [i0, i1] = within(r.own, o.from, o.until), pvkOf = keysOf(connect(o.url), o.token), payments: TokenProof["payments"] = [];
    const share = async (e: Ev, out: boolean) => out && !o.auditor ? show(GRUMPKIN, poseidon(D.eph, o.key, saltOf(e)), H, await pvkOf(e.topics[1]))
        : o.auditor && !out ? textOf(auditedIn(secretOf(mul(eph(e), o.key)), e)) : show(GRUMPKIN, o.key, H, eph(e));
    if (o.payments) for (const e of r.own.slice(i0, i1)) if (PAYMENTS.includes(e.type)) for (const { out } of sidesOf(e, o.account))
        await share(e, out).then(p => payments.push({ event: e.id, ...p }), why => notes.push(`the proof does not show the payment in ${e.tx}: ${reason(why)}`));
    const text = ({ spend, receive }: StellarRead["held"][number]): HeldText | undefined => spend && receive ? { spend: textOf(spend), receive: textOf(receive) } : undefined;
    const opening = text(r.held[i0]), closing = text(r.held[i1]);
    if (!opening && (!closing || !o.payments)) notes.push(`the proof does not show what the account held${closing ? " before the period" : ""}: its history here begins too late to tell`);
    return { payments, ...(opening ? { opening } : {}), ...(closing ? { closing } : {}), ...(o.auditor ? { auditor: written(GRUMPKIN, mul(H, o.key)) } : {}) };
}

/** What the two commitments hold, where the proof opens both; null where it does not. */
export function opened(c: Commitments, said: HeldText | undefined): bigint | null {
    const s = opens(c.spend, said?.spend), r = opens(c.receive, said?.receive);
    return s === null || r === null ? null : s + r;
}

/** The account's two commitments as they stood before a transaction (null where it had none yet) and after it. */
async function across(server: rpc.Server, token: string, account: string, tx: string): Promise<{ before: Commitments | null; after: Commitments }> {
    const failed = (why: string) => new AdapterError("endpoint-failed", `the endpoint does not show what transaction ${tx} changed: ${why}`);
    const t = await server.getTransaction(tx).catch((e: Error) => { throw failed(reason(e)); });
    if (t.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw failed(`it is ${t.status}`);
    // the changes to the ledger, each an entry as it was (state) or became: the SDK names an arm by its type
    type Arm = { type: string } & Record<string, any>;
    const meta = t.resultMetaXdr as unknown as Arm, changes = ((meta[meta.type] as { operations?: { changes: Arm[] }[] })?.operations ?? []).flatMap(op => op.changes);
    let first: Commitments | null | undefined, after: Commitments | undefined;
    for (const c of changes) {
        const entry = (c.state ?? c.created ?? c.updated ?? c.restored)?.data?.contractData;
        if (!entry) continue;
        let key: unknown; try { key = scValToNative(entry.key); } catch { continue; }
        if (!Array.isArray(key) || String(key[0]) !== "Account" || String(key[1]) !== account || Address.fromScAddress(entry.contract).toString() !== token) continue;
        const v = scValToNative(entry.val) as Record<string, Uint8Array>;
        after = { spend: pointFromBytes(v.spendable_commitment), receive: pointFromBytes(v.receiving_commitment) };
        if (first === undefined) first = c.created ? null : after;
    }
    if (first === undefined || !after) throw failed("the account's entry is not among its changes");
    return { before: first, after };
}

export interface ProvenRequest { grant: string; network: "testnet" | "pubnet"; token: string; account: string; url: string; decimals: number; period: Period; auditor: boolean;
    /** the oldest ledger the endpoint keeps, with its time, and the time of its newest */
    oldest: number; fromTime: string; tip: string; proof: Proof }

/** The account's events in the period, and what it held at its ends, by a proof. */
async function provenSpan(o: ProvenRequest) {
    const server = connect(o.url), me = o.account, own = (await tokenEvents(server, o.token, o.oldest)).filter(e => e.topics.includes(me)), whole = own.some(e => e.type === "register");
    const { from, until } = spanOf(o.period, { tip: o.tip, from: whole ? null : o.fromTime }), [i0, i1] = within(own, from, until), mine = await accountRecord(server, o.token, me), said = (o.proof[o.token] ?? {}) as Partial<TokenProof>;
    // the commitments the network shows, as they stood before the event after each end, opened by the proof
    const held = async (i: number, t?: HeldText): Promise<bigint | null> => {
        const c = i < own.length ? (await across(server, o.token, me, own[i].tx)).before : mine;
        return c ? opened(c, t) : 0n;                                   // none: it had not registered yet
    };
    return { server, mine, said, events: own.slice(i0, i1), opening: await held(i0, said.opening), closing: await held(i1, said.closing), covered: { from: isoSecond(from), until: isoSecond(until) } };
}
const assetOf = (o: ProvenRequest) => `stellar:${o.network}/ctoken:${o.token}`;

/** Only what the account held at the period's ends, as far as a proof shows it. */
export async function readProvenBalances(o: ProvenRequest): Promise<{ line: Line; covered: { from: string; until: string } }> {
    const { opening, closing, covered } = await provenSpan(o);
    return { covered, line: { account: `stellar:${o.network}:${o.account}`, asset: assetOf(o), ...(opening === null ? {} : { opening: units(opening, o.decimals) }), ...(closing === null ? {} : { closing: units(closing, o.decimals) }) } };
}

/** What opens a payment, given what the proof shows of it: null where that is not shown to be the payment's. */
type Open = (p: Shown, e: Ev, out: boolean) => Promise<bigint | null>;
const byOwner = (server: rpc.Server, token: string, pvk: Point): Open => {
    const pvkOf = keysOf(server, token);
    return async (p, e, out) => { const Y = out ? shown(GRUMPKIN, p as SameKey, H, await pvkOf(e.topics[1]), eph(e)) : shown(GRUMPKIN, p as SameKey, H, eph(e), pvk); return Y && unmask(secretOf(Y), e).v; };
};
/** The auditor's public key is the proof's to say, and the registry's to say whether it was this account's, and for which events. */
async function byAuditor(server: rpc.Server, o: ProvenRequest, said: Partial<TokenProof>, id: number): Promise<Open> {
    let K: Point;
    try { K = GRUMPKIN.at(number(said.auditor?.slice(0, 64)), number(said.auditor?.slice(64))); } catch { throw new AdapterError("material-refused", "the proof is not one: it names no auditor's public key"); }
    const { from, until } = await auditorWindow(server, o.token, id, K, o.account, o.network, o.oldest);
    return async (p, e, out) => {
        if ((from && e.id < from.id) || (until && e.id >= until.id)) return null;
        if (out) { const Y = shown(GRUMPKIN, p as SameKey, H, eph(e), K); return Y && auditedOut(secretOf(Y), e); }
        // the transaction's whole step in what the account was paid: where anything else in it moved that too, this one is not shown
        const { before, after } = await across(server, o.token, o.account, e.tx);
        return opens(before ? after.receive.subtract(before.receive) : after.receive, p as OpeningText);
    };
}

/** One token's movements in a period, and the balances at its ends, by a proof. */
export async function readProven(o: ProvenRequest): Promise<{ movements: Movement[]; balances: Balance[]; covered: { from: string; until: string } }> {
    const { server, mine, said, events, opening: first, closing: last, covered } = await provenSpan(o), source = new URL(o.url).host, me = o.account, asset = assetOf(o), u = (n: bigint) => units(n, o.decimals);
    const left = [...(Array.isArray(said.payments) ? said.payments : [])], open = o.auditor ? await byAuditor(server, o, said, mine.auditorId) : byOwner(server, o.token, mine.pvk);

    const movements: Movement[] = [];
    for (const e of events) for (const { out, movement, party } of sidesOf(e, me)) {
        let amount: bigint | null = null, how = "public event", what = e.type === "withdraw" ? "withdrawal amount" : "deposit amount", why = "";
        if (!PAYMENTS.includes(e.type)) amount = BigInt(e.data.amount as bigint);
        else {
            what = "transfer amount"; how = !o.auditor ? "ṽ opened with the secret the payment's two sides share, shown without the viewing key to be theirs" : out ? "the auditor's channel opened with the secret its key shares with the payment, shown without the key to be that" : "the commitment the payment added to what the account was paid, opened";
            const at = left.findIndex(p => p?.event === e.id), p = at < 0 ? undefined : left.splice(at, 1)[0];
            if (p) try { amount = await open(p, e, out); } catch { why = "its secret opens no amount"; }
            if (amount === null) why ||= p ? "the proof does not show the amount it says" : "the proof says nothing of this payment";
        }
        const signed = amount === null ? 0n : out ? -amount : amount, reads: Read[] = amount === null ? [] : [{ what, how, amount: u(signed), source }];
        movements.push({ version: "movement/2", network: `stellar:${o.network}`, rail: "stellar-confidential", family: "decrypt", account: `stellar:${o.network}:${me}`, asset, time_utc: e.time, block: String(e.ledger), transaction: e.tx,
            movement, visibility: "private", party, amount: u(signed), balance_after: "", matched: "-", grant: o.grant, reads, checks: amount === null ? `COULD NOT READ: ${why}` : "" });
    }

    // both ends shown, and differing by the movements; or one of them, and the movements, which then give the other
    const read = movements.every(m => m.reads.length), sum = movements.reduce((s, m) => s + BigInt(m.amount.replace(".", "")), 0n);
    const tied = first !== null && last !== null && read ? first + sum === last : null, opening = first ?? (read && last !== null ? last - sum : null), closing = last ?? (read && first !== null ? first + sum : null);
    let running = opening;
    for (const m of movements) {
        running = running === null || !m.reads.length ? null : running + BigInt(m.amount.replace(".", ""));
        m.balance_after = running === null ? "" : u(running);
        if (!m.reads.length) continue;
        if (tied) m.reads.push({ what: "proven balances", how: "the account's commitments before the period and after it, both opened, differ by the period's movements", amount: m.amount, source, of: "total" });
        m.checks = tied === false ? "COULD NOT CONFIRM: the proven balances do not differ by the proven movements" : checkReads(m.reads, "its proof does not show the balances too");
    }
    return { movements, covered,
        balances: opening === null || closing === null ? [] : [{ account: `stellar:${o.network}:${me}`, asset, opening: u(opening), closing: u(closing) }] };
}
