/* Reading a Canton party's books from its CIP-56 token holdings, as a READER: a participant user the company's operator
   granted `CanReadAs(company)` and nothing else (it cannot submit; the participant enforces both).
   Every holding of every CIP-56 token is seen through the standard's Holding interface, so one reader serves every
   compliant token (USDCx included). A payment moves the payer's holdings into a locked transfer offer (a holding still
   owned by the payer: no movement) and leaves when the receiver accepts (the movement); a withdrawn offer returns them
   (no movement). Each movement is read twice:
     1. the transaction's own effect on the party's holdings (created minus archived);
     2. the party's whole balance in the participant's snapshot after it, less that after the movement before it: what the
        transactions do not show would show here.
   Anyone can write a template whose contracts say they are USDCx. A token's holdings are signed by whoever administers it: one
   that is not is no holding of that token, is not counted, and is told of. */
import { Ledger } from "./ledger.js";
import { checkReads, noted, units, type Movement, type Read } from "../../core/spec.js";
import { each } from "../../core/evm.js";

/** A Canton id (a party: "hint::fingerprint") inside a CAIP id, which allows only letters, digits, "-" and ".": every
    other character percent-encoded ("::" is "%3A%3A"). */
export const caip = (id: string) => id.replace(/[^-.a-zA-Z0-9]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
export const uncaip = (id: string) => decodeURIComponent(id);
/** A synchronizer as a CAIP-2 network: the first 32 characters of its fingerprint (after its "::"). */
export const networkOf = (synchronizerId: string) => `canton:${String(synchronizerId).split("::").pop()!.slice(0, 32)}`;

export const HOLDING = "#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding";
export const INSTRUCTION = "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction";
const isHolding = (id: string) => id.endsWith(":Splice.Api.Token.HoldingV1:Holding");
const isInstruction = (id: string) => id.endsWith(":Splice.Api.Token.TransferInstructionV1:TransferInstruction");

type HoldingView = { owner: string; instrumentId: { admin: string; id: string }; amount: string; lock: unknown };
type Transfer = { sender: string; receiver: string; amount: string; instrumentId: { admin: string; id: string }; meta?: { values?: Record<string, string> } };
/** Where the token standard keeps what a transfer is for. */
export const REASON = "splice.lfdecentralizedtrust.org/reason";
/** Daml decimals carry ten places: amounts are kept as integers of 10⁻¹⁰, never floats. */
const SCALE = 10;
const raw = (d: string) => { const [i, f = ""] = d.split("."); return BigInt(i + f.padEnd(SCALE, "0").slice(0, SCALE)); };

const format = (party: string) => ({
    filtersByParty: { [party]: { cumulative: [HOLDING, INSTRUCTION].map(interfaceId => ({ identifierFilter: { InterfaceFilter: { value: { interfaceId, includeInterfaceView: true } } } })) } },
    verbose: false,
});
interface Views { holding?: HoldingView; transfer?: Transfer; unsigned?: HoldingView }
const views = (e: any): Views => {
    if (!Array.isArray(e.signatories)) throw new Error("the participant does not say who signed a contract: no holding can be told from one that only says it is");
    const out: Views = {}, signed = (admin?: string) => e.signatories.includes(admin);
    for (const { interfaceId, viewValue: v } of e.interfaceViews ?? []) {
        if (isHolding(interfaceId) && v) out[signed(v.instrumentId.admin) ? "holding" : "unsigned"] = v;
        if (isInstruction(interfaceId) && v && signed(v.transfer.instrumentId.admin)) out.transfer = v.transfer;
    }
    return out;
};
const instrument = (x: { instrumentId: { admin: string; id: string } }) => `${x.instrumentId.admin}/${x.instrumentId.id}`;
/** The contracts a party could see at an offset. */
const contractsAt = async (l: Ledger, party: string, offset: number): Promise<{ createdEvent: any; synchronizerId: string }[]> => {
    const ask = { activeAtOffset: offset, eventFormat: format(party) };
    return (await l.pages("/v2/state/active-contracts-page", ask, "activeContracts", { path: "/v2/state/active-contracts", body: ask })).map(r => r.contractEntry?.JsActiveContract).filter(c => c?.createdEvent);
};

export interface ReadOptions {
    grant: string;
    ledger: Ledger;                 // the JSON Ledger API, with the READER's token
    party: string;                  // the company's party
    network: string;                // the synchronizer read, as networkOf has it
    fromOffset: number;             // exclusive
    toOffset: number;               // inclusive
}

/** The party's holdings on a network at an offset, from the participant's snapshot: per instrument, in 10⁻¹⁰ units. */
export async function balancesAt(l: Ledger, party: string, network: string, offset: number): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    if (offset > 0) for (const c of await contractsAt(l, party, offset)) {
        const h = views(c.createdEvent).holding;
        if (h?.owner === party && networkOf(c.synchronizerId) === network) out.set(instrument(h), (out.get(instrument(h)) ?? 0n) + raw(h.amount));
    }
    return out;
}

/** The party's movements on a network between two offsets, the time of the first transaction the participant shows it there, and the
    contracts that say they are holdings of the party's and are not signed by the token's administrator, by the token they name. */
export async function readCanton(o: ReadOptions): Promise<{ movements: Movement[]; first?: string; unsigned: Map<string, number> }> {
    const P = o.party, unsigned = new Map<string, number>();
    // what the party could see before the range: holdings and offers it may later see archived
    const known = new Map<string, Views>();
    if (o.fromOffset > 0) for (const { createdEvent: e } of await contractsAt(o.ledger, P, o.fromOffset)) known.set(e.contractId, views(e));
    const updateFormat = { includeTransactions: { transactionShape: "TRANSACTION_SHAPE_ACS_DELTA", eventFormat: format(P) } };
    const updates = await o.ledger.pages("/v2/updates/get-updates-page", { beginOffsetExclusive: o.fromOffset, endOffsetInclusive: o.toOffset, updateFormat }, "updates",
        { path: "/v2/updates", body: { beginExclusive: o.fromOffset, endInclusive: o.toOffset, updateFormat } });
    let first: string | undefined;
    const moved: { tx: any; time: string; key: string; d: bigint; transfers: Transfer[] }[] = [];
    for (const u of updates) {
        const tx = u.update?.Transaction?.value ?? u.update?.Transaction;
        if (!tx?.events || networkOf(tx.synchronizerId) !== o.network) continue;
        // when the network recorded it: in the order of the offsets, which the time a submitter gives it need not be
        const time = String(tx.recordTime ?? tx.effectiveAt).replace(/\.\d+Z$/, "Z"), delta = new Map<string, bigint>(), transfers: Transfer[] = [];
        first ??= time;
        for (const { CreatedEvent: c, ArchivedEvent: a } of tx.events) {
            const v = c ? views(c) : known.get(a?.contractId), h = v?.holding;
            if (c) known.set(c.contractId, v!);
            if (c && v!.unsigned?.owner === P) unsigned.set(instrument(v!.unsigned), (unsigned.get(instrument(v!.unsigned)) ?? 0) + 1);
            if (v?.transfer) transfers.push(v.transfer);
            if (h?.owner === P) delta.set(instrument(h), (delta.get(instrument(h)) ?? 0n) + (c ? raw(h.amount) : -raw(h.amount)));
        }
        for (const [key, d] of delta) if (d !== 0n) moved.push({ tx, time, key, d, transfers });
    }
    // the party's whole balance where the range begins, and after each transaction that moved it
    const offsets = [...new Set([o.fromOffset, ...moved.map(m => Number(m.tx.offset))])], snapshots = new Map<number, Map<string, bigint>>();
    await each(offsets, 8, async at => { snapshots.set(at, await balancesAt(o.ledger, P, o.network, at)); });
    const out: Movement[] = [], latest = new Map<string, number>();
    for (const { tx, time, key, d, transfers } of moved) {
        const at = Number(tx.offset), before = latest.get(key) ?? o.fromOffset, held = (n: number) => snapshots.get(n)!.get(key) ?? 0n, step = held(at) - held(before);
        latest.set(key, at);
        // whose it was: the transfers the transaction settled, where they come to what moved; they may be several. Where they do not, an
        // offer was only made, or something else moved it, and none of them is named
        const mine = transfers.filter(t => instrument(t) === key && (t.sender === P) !== (t.receiver === P)).map(t => ({ t, amount: t.sender === P ? -raw(t.amount) : raw(t.amount) }));
        const whole = mine.length > 0 && mine.reduce((s, x) => s + x.amount, 0n) === d, parts = whole ? mine : [{ t: undefined, amount: d }];
        const [admin, id] = [key.slice(0, key.lastIndexOf("/")), key.slice(key.lastIndexOf("/") + 1)], together = parts.length > 1 ? `; its ${parts.length} transfers together` : "";
        let running = held(at) - d;
        for (const { t, amount } of parts) {
            const reference = noted(t?.meta?.values?.[REASON]);
            running += amount;
            const reads: Read[] = [
                { what: "transaction's holdings", how: `created minus archived, as the participant reports them to the reader${together}`, amount: units(amount, SCALE), source: "participant", ...(parts.length > 1 ? { of: "total" as const } : {}) },
                { what: "balance step", how: `the party's holdings in the snapshots at offsets ${before} and ${at}${together}`, amount: units(step === d ? amount : step, SCALE), source: "participant", ...(parts.length > 1 ? { of: "total" as const } : {}) },
                // of several, each says its own amount
                ...(parts.length > 1 ? [{ what: "the transfer's amount", how: "as the transfer itself states it", amount: units(amount, SCALE), source: "participant" }] : []),
            ];
            out.push({
                version: "movement/2", network: o.network, rail: "canton", family: "observer", account: `${o.network}:${caip(P)}`, asset: `${o.network}/cip56:${caip(admin)}/${caip(id)}`,
                time_utc: time, block: String(at), transaction: tx.updateId,
                movement: amount < 0n ? "paid" : "received", visibility: "private",
                // a mint, a burn, or a transfer in one step: the party is shown the holding, and not whose it was
                party: t ? (amount < 0n ? t.receiver : t.sender) : "hidden", amount: units(amount, SCALE),
                balance_after: units(running, SCALE), matched: "-", ...(reference ? { reference } : {}), grant: o.grant, reads, checks: checkReads(reads),
            });
        }
    }
    return { movements: out, first, unsigned };
}
