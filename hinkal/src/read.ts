/* Reading a Hinkal private balance into movement/2 with the account's exported NULLIFYING KEY, which opens the account's notes
   and computes their nullifiers (so it sees what was spent), and cannot spend. The pool's own events are read from the
   endpoints given, and opened here (notes.ts). Nothing is asked of Hinkal, and nothing is told it.
     NewCommitment(commitment, index, encryptedOutput)   a new note
     Nullified(nullifier)                                  a spent note; the account's match the nullifiers of its notes
   (Some deployments also emit NewTransaction with the public amount; Arc testnet's does not, so the reader does not rely on it.)
   Per transaction: notes created for the account, less notes it spent, less what left publicly, is what it paid or
   received privately. Reads: each public flow (a deposit, a withdrawal, a payment to a public address, the relayer's fee)
   against the account's notes, which must account for it; private payments and receipts, and the fee beside one, against
   the pool's contract, at the last block read: it numbers every note, so that none can be missing among those read, and says
   of each of the account's that is left whether it was spent.

   A note made before a period can be spent in it, so the read replays the pool from its deployment to the chain's
   present, and the adapter cuts the period out of it. The pool's events are public and the same for every account, so they are
   kept between runs where a state folder is given (core/history.ts); the notes are opened afresh on every read and never
   written. */
import { ethers } from "ethers";
import { AdapterError } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { addressOf, finalAt } from "../../core/evm.js";
import { contractLogs, type LogsOf } from "../../core/history.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";
import { keysFrom, networkRegistry, openNote, type Note } from "./notes.js";

const EV = new ethers.Interface(["event NewCommitment(uint256 commitment, int256 index, bytes encryptedOutput)", "event Nullified(uint256 nullifier)", "event BlockedUtxosCreated()",
    "function m_index() view returns (uint256)", "function nullifiers(uint256) view returns (bool)"]);
const ERC20 = new ethers.Interface(["function decimals() view returns (uint8)"]), TRANSFER = ethers.id("Transfer(address,address,uint256)");

export interface HinkalOptions {
    grant: string;
    endpoints: [Evm, Evm];            // the pool's events; the public token transfers, and what the pool's contract says
    chainId: number;
    account: string;                  // the account's public address (its Hinkal identity)
    asset: string; token: string;     // the token read, as the grant names it and its ERC-20
    nullifyingKey: string;
    state?: string;
}
export interface HinkalBooks {
    movements: Movement[];            // from the pool's deployment to the present, each with the balance after it
    decimals: number; tip: string;    // the time of the last block read
    final?: string;                   // the time after which what was read can still be undone
    notes: string[];
}

/** Hinkal's pool contract on a chain. */
export function poolOf(chainId: number): string {
    const n = networkRegistry[chainId];
    if (!n?.contractData?.hinkalAddress) throw new AdapterError("method-unsupported", `Hinkal does not run on eip155:${chainId}`);
    return ethers.getAddress(n.contractData.hinkalAddress);
}

/** The pool's public events: the whole of them, in the page size Hinkal's own client uses on the network. */
export const poolLogs = (a: Evm, chainId: number): LogsOf => ({ network: `eip155:${chainId}`, contract: poolOf(chainId), span: Number(networkRegistry[chainId].maxPageSize ?? 9999),
    begins: async () => ({ block: await a.deployedAt(poolOf(chainId), await a.getBlockNumber()), whole: true }) });

/** Every movement of the account's balance of one token in the pool. */
export async function readHinkal(o: HinkalOptions): Promise<HinkalBooks> {
    const { endpoints: [a, b], chainId } = o, network = `eip155:${chainId}`, pool = poolOf(chainId);
    const me = ethers.getAddress(o.account), token = ethers.getAddress(o.token);
    const keys = await keysFrom(o.nullifyingKey);

    // the last block that both endpoints have: one may be a block or two behind the other
    const latest = Math.min(...await Promise.all([a, b].map(e => e.getBlockNumber())));
    const says = async <T>(fn: string, args: unknown[], block: number | "latest"): Promise<T> =>
        await b.ask<T>(EV, pool, fn, args, block) ?? (() => { throw new AdapterError("endpoint-failed", `Hinkal's pool did not answer ${fn} (${b.host})`); })();
    // the number its next note will have, asked now: an endpoint soon forgets a past state
    const next = await says<bigint>("m_index", [], latest), logs = await contractLogs(a, { ...poolLogs(a, chainId), last: latest, state: o.state });

    // the account's notes of this token among the pool's events, and the transaction that spent each
    type Tx = { tx: string; block: number; index: number; created: bigint; spent: bigint };
    const notes: (Note & { tx: string })[] = [], nullified = new Map<bigint, { tx: string; block: number; index: number }>(), blocked = new Set<string>(), txs = new Map<string, Tx>(), numbers = new Set<bigint>();
    const at = (tx: string, block: number, index: number): Tx => { const t = txs.get(tx) ?? { tx, block, index, created: 0n, spent: 0n }; t.index = Math.min(t.index, index); txs.set(tx, t); return t; };
    for (const l of logs) {
        const e = EV.parseLog(l);                                            // null for the pool's other events
        if (e?.name === "Nullified") nullified.set(BigInt(e.args.nullifier), { tx: l.transactionHash, block: l.blockNumber, index: l.index });
        if (e?.name === "BlockedUtxosCreated") blocked.add(l.transactionHash);
        if (e?.name !== "NewCommitment") continue;
        numbers.add(e.args.index < 0n ? -e.args.index : e.args.index);
        const note = openNote({ commitment: e.args.commitment, index: e.args.index, encryptedOutput: e.args.encryptedOutput }, keys);
        if (note?.token !== token) continue;
        notes.push({ ...note, tx: l.transactionHash });
        at(l.transactionHash, l.blockNumber, l.index).created += note.amount;
    }

    // none may be missing. The contract numbers its notes one after another, from a power of two (the first leaf of its tree);
    // and of each note these events leave the account, it says whether it was spent. A spent note stays spent: one that is not
    // now was not at the last block read either, and only one that is has to be asked about then
    const short = (why: string) => new AdapterError("endpoint-failed", `not all of Hinkal's pool was read (${a.host}): ${why}${o.state ? "; if reading again says the same, remove its kept history and read it anew" : ""}`);
    const first = 1n << BigInt(next.toString(2).length - 1), left = notes.filter(n => !nullified.has(n.nullifier));
    if (BigInt(numbers.size) !== next - first || [...numbers].some(n => n < first || n >= next)) throw short(`${numbers.size} notes, and its contract has made ${next - first}`);
    const spent = (n: Note, block: number | "latest") => says<boolean>("nullifiers", [n.nullifier], block);
    for (const n of left) if (await spent(n, "latest") && await spent(n, latest)) throw short("its contract says that a note of the account's was spent, and no event here does");

    for (const n of notes) { const s = nullified.get(n.nullifier); if (s) at(s.tx, s.block, s.index).spent += n.amount; }

    const decimals = Number(await a.ask<bigint>(ERC20, token, "decimals") ?? (() => { throw new AdapterError("request-invalid", `${token} is not an ERC-20`); })());
    const u = (n: bigint) => units(n, decimals);
    const movements: Movement[] = [];
    let running = 0n;
    for (const t of [...txs.values()].sort((x, y) => x.block - y.block || x.index - y.index)) {
        const receipt = await b.receipt(t.tx), time = await a.timeOf(t.block), net = t.created - t.spent;
        // the public flows that are the account's: in from its address; out wherever it spent its own notes (in another's
        // payment to it, what leaves is the payer's). Out to its address is a withdrawal, out to the transaction's sender the
        // relayer's fee, out to anyone else a payment from the private balance to a public address
        const flows: { movement: Movement["movement"]; party: string; amount: bigint; what: string }[] = [];
        for (const l of receipt.logs) {
            if (l.topics[0] !== TRANSFER || ethers.getAddress(l.address) !== token) continue;
            const from = ethers.getAddress(addressOf(l.topics[1])), to = ethers.getAddress(addressOf(l.topics[2])), amount = BigInt(l.data);
            if (from === me && to === pool) flows.push({ movement: "public to private", party: "", amount, what: "public transfer into Hinkal" });
            else if (from === pool && t.spent > 0n)
                flows.push({ ...(to === me ? { movement: "private to public", party: "" } as const : { movement: to === ethers.getAddress(receipt.from) ? "fee" : "paid", party: to } as const), amount: -amount, what: "public transfer out of Hinkal" });
        }
        // what the notes gained and lost beyond the public flows was received or paid privately
        const open = flows.reduce((s, f) => s + f.amount, 0n), hidden = net - open;
        const push = (movement: Movement["movement"], party: string, amount: bigint, reads: Read[]) => {
            running += amount;
            const m: Movement = { version: "movement/2", network, rail: "hinkal", family: "view", account: `${network}:${me}`, asset: o.asset, time_utc: time, block: String(t.block),
                transaction: t.tx, movement, visibility: "private", party, amount: u(amount), balance_after: u(running), matched: "-", grant: o.grant, reads, checks: checkReads(reads) };
            movements.push(m);
        };
        // what nothing public shows stands on the notes, and on the pool's contract, which says that they are all here
        const whole = (amount: bigint): Read => ({ what: "the pool's contract", how: "none of its notes is missing here, and none of the account's that are left was spent", amount: u(amount), source: b.host, of: "total" });
        for (const f of flows) push(f.movement, f.party, f.amount, [{ what: f.what, how: "the token's Transfer log", amount: u(f.amount), source: b.host },
            // with nothing hidden beside them, the notes account for each public flow exactly
            hidden === 0n ? { what: "the notes' net change, less the other public flows", how: "the account's decrypted notes and nullifiers", amount: u(net - (open - f.amount)), source: a.host, ...(flows.length > 1 ? { of: "total" as const } : {}) } : whole(f.amount)]);
        if (hidden !== 0n) push(hidden > 0n ? "received" : "paid", "hidden", hidden, [{ what: hidden > 0n ? "notes received" : "notes spent, less change and the public flows",
            how: "the account's decrypted notes and nullifiers", amount: u(hidden), source: a.host }, whole(hidden)]);
    }

    const held = left.filter(n => blocked.has(n.tx)).reduce((s, n) => s + n.amount, 0n);
    return { movements, decimals, tip: await a.timeOf(latest), ...await finalAt(a, latest), notes: held ? [`${u(held)} of what the account holds now is in notes Hinkal made blocked, which its own app leaves out of the balance it shows`] : [] };
}
