/* Read a MagicBlock private token account (an Ephemeral SPL token balance on MagicBlock's Private Ephemeral Rollup, a TEE
   on Solana) as a read-only member its owner named (src/grant.ts). What that grant opens:
   - the account's private balance, now (the private network answers for the present; it keeps no past balance to ask);
   - in full, only a transaction whose every account the reader may see. A payment with someone who has not named the
     reader is not shown, not even listed: the reader learns of it only from the balance stepping, with no counterparty;
   - moves into and out of the private network pass through MagicBlock's vault on Solana, in the clear, read with no grant.
   So the reader WATCHES. It records every step of the balance while it runs, then pairs each step with a second read
   where one exists: the transfer itself, when it may see both sides, or the vault's public transaction on Solana.
   A step nothing else confirms is booked as it is: ONE READ ONLY, its counterparty hidden. The watch keeps a journal in
   the adapter's state folder; a read is built from the journals, and covers only what they cover. */
import { Connection, Keypair, PublicKey, type ConfirmedSignatureInfo } from "@solana/web3.js";
import { AccountLayout, getAssociatedTokenAddressSync } from "@solana/spl-token";
import nacl from "tweetnacl";
import { getAuthToken, deriveVault, deriveVaultAta } from "@magicblock-labs/ephemeral-rollups-sdk";
import { AdapterError, isoSecond } from "../../core/adapter.js";
import { checkReads, units, type Grant, type Movement, type Read } from "../../core/spec.js";

export const PRIVATE_NETWORK = { devnet: "https://devnet-tee.magicblock.app", mainnet: "https://tee.magicblock.app" } as const;

/** A request to a node, given up after a minute: without a limit, one that never answers holds the read for good. */
const ask: typeof fetch = (to, init) => fetch(to, { ...init, signal: AbortSignal.timeout(60_000) });
export const connect = (rpc: string) => new Connection(rpc, { commitment: "confirmed", fetch: ask as never });

/** The reader's own sign-in to the private network: it signs a challenge with its own key, never the owner's. The
    sign-in lasts a while, then must be made again: `Session` keeps one fresh. */
export async function signIn(rpc: string, reader: Keypair): Promise<{ connection: Connection; expiresAt: number }> {
    const { token, expiresAt } = await getAuthToken(rpc, reader.publicKey, async m => nacl.sign.detached(m, reader.secretKey));
    return { connection: connect(`${rpc}?token=${token}`), expiresAt };
}
export class Session {
    private current?: { connection: Connection; expiresAt: number };
    constructor(private rpc: string, private reader: Keypair) {}
    /** A signed-in connection, signed in again a minute before the last one would lapse. */
    async connection(): Promise<Connection> {
        if (!this.current || Date.now() > this.current.expiresAt - 60_000) this.current = await signIn(this.rpc, this.reader);
        return this.current.connection;
    }
}

/** The private balance as the private network shows it to this sign-in, or null when it shows nothing. */
export async function privateBalance(c: Connection, account: PublicKey): Promise<{ slot: number; amount: bigint } | null> {
    const r = await c.getAccountInfoAndContext(account);
    if (!r.value) return null;
    if (r.value.data.length !== AccountLayout.span) throw new Error(`${account.toBase58()} is not a token account here`);
    return { slot: r.context.slot, amount: AccountLayout.decode(r.value.data).amount };
}

export interface Step { slot: number; time: string; before: bigint; after: bigint }

/** What a watch saw, kept in the adapter's state folder: the balance where it began, every step, the last time it
    confirmed the balance (its heartbeat), and how it ended. Amounts in base units, as decimal strings. A read is built
    from these, and covers only what they cover. */
export interface Journal {
    version: "watch-journal/0";
    network: string; account: string; asset: string; decimals: number;
    started: { time: string; slot: number; amount: string };
    steps: { slot: number; time: string; before: string; after: string }[];
    heartbeat: string;
    ended: { time: string; why: string } | null;
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** Watches one private balance and keeps its journal: every change, with the private network's slot and the time seen;
    the heartbeat every few seconds; how it ended. Two movements inside one poll would show as one step: the poll is
    faster than a person or a payment run, and a merged step never matches a single second read, so it is booked as one
    read, never hidden. */
export class Watch {
    journal?: Journal;
    errors = 0;
    private last?: { slot: number; amount: bigint };
    private timer?: ReturnType<typeof setInterval>;
    private busy = false;
    private lastSaved = 0;
    constructor(private session: Session, private account: PublicKey, private names: { network: string; account: string; asset: string; decimals: number },
        private save: (j: Journal) => void, private everyMs = 300) {}

    async start(): Promise<void> {
        const b = await privateBalance(await this.session.connection(), this.account);
        if (!b) throw new Error("the private network shows this reader nothing of the account: no grant, or it was removed");
        const t = now();
        this.journal = { version: "watch-journal/0", ...this.names, started: { time: t, slot: b.slot, amount: b.amount.toString() }, steps: [], heartbeat: t, ended: null };
        this.last = b;
        this.save(this.journal);
        this.timer = setInterval(() => void this.tick(), this.everyMs);
    }

    get ended(): boolean { return this.journal?.ended !== null; }

    private async tick(): Promise<void> {
        if (this.busy || !this.journal || this.journal.ended) return;
        this.busy = true;
        try {
            const b = await privateBalance(await this.session.connection(), this.account);
            if (b === null) { this.end("access ended: the private network stopped showing the account to the reader"); return; }
            if (b.slot >= this.last!.slot) {
                const t = now();
                if (b.amount !== this.last!.amount) {
                    this.journal.steps.push({ slot: b.slot, time: t, before: this.last!.amount.toString(), after: b.amount.toString() });
                    this.journal.heartbeat = t; this.save(this.journal); this.lastSaved = Date.now();
                } else if (Date.now() - this.lastSaved > 5_000) { this.journal.heartbeat = t; this.save(this.journal); this.lastSaved = Date.now(); }
                this.last = b;
            }
            this.errors = 0;
        } catch { if (++this.errors > 100) this.end("the private network stopped answering"); }
        finally { this.busy = false; }
    }

    /** Ends the watch, with why; one last look first, so nothing between the last poll and the stop is missed. */
    async stop(why = "stopped"): Promise<void> {
        clearInterval(this.timer);
        while (this.busy) await new Promise(r => setTimeout(r, 50));
        if (this.journal && !this.journal.ended) { await this.tick(); this.end(why); }
    }

    private end(why: string): void {
        clearInterval(this.timer);
        if (!this.journal || this.journal.ended) return;
        this.journal.ended = { time: this.journal.heartbeat, why };
        this.save(this.journal);
    }
}

/** A transaction as the node returns it, parsed, in any version it serves (Solana's library decodes only versions up to 0,
    and the network now carries version 1: a reader that skipped what it cannot decode would lose movements quietly). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function transaction(c: Connection, signature: string): Promise<any | null> {
    const r = await ask(c.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }) });
    const j = await r.json();
    if (j.error) throw new Error(`getTransaction ${signature}: ${j.error.message}`);
    return j.result;
}

/** The signatures on an account from the newest back to `until` says stop, oldest first: a page at a time, as the network
    gives at most a thousand at once and says nothing of the rest. Failed transactions moved nothing. */
async function signaturesOf(c: Connection, account: PublicKey, until: (s: ConfirmedSignatureInfo) => boolean): Promise<(ConfirmedSignatureInfo & { blockTime: number })[]> {
    const out: (ConfirmedSignatureInfo & { blockTime: number })[] = [];
    for (let before: string | undefined; ;) {
        const page = await c.getSignaturesForAddress(account, { limit: 1000, before });
        for (const s of page) {
            if (until(s)) return out.reverse();
            if (s.err) continue;
            const blockTime = s.blockTime ?? await c.getBlockTime(s.slot);
            if (!blockTime) throw new AdapterError("endpoint-failed", `the endpoint gave no time for slot ${s.slot}`);
            out.push({ ...s, blockTime });
        }
        if (page.length < 1000) return out.reverse();
        before = page.at(-1)!.signature;
    }
}

export interface Seen { signature: string; slot: number; time: string; amount: bigint; otherAccount: string; otherOwner?: string }

/** Every token transfer on the account that the private network shows this reader in full (it lists no other). */
export async function visibleTransfers(c: Connection, account: PublicKey, sinceSlot: number): Promise<Seen[]> {
    const out: Seen[] = [];
    const me = account.toBase58();
    for (const s of await signaturesOf(c, account, s => s.slot < sinceSlot)) {
        const tx = await transaction(c, s.signature);
        if (!tx || tx.transaction.message.accountKeys.length === 0) continue;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const all: any[] = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i: { instructions: unknown[] }) => i.instructions)];
        for (const ix of all) {
            if (ix.program !== "spl-token" || !["transfer", "transferChecked"].includes(ix.parsed?.type)) continue;
            const info = ix.parsed.info, amount = BigInt(info.amount ?? info.tokenAmount.amount);
            if (info.source !== me && info.destination !== me) continue;
            const other = info.source === me ? info.destination : info.source;
            const o = await c.getAccountInfo(new PublicKey(other)).catch(() => null);
            out.push({ signature: s.signature, slot: s.slot, time: isoSecond(s.blockTime), amount: info.source === me ? -amount : amount,
                otherAccount: other, otherOwner: o && o.data.length === AccountLayout.span ? new PublicKey(AccountLayout.decode(o.data).owner).toBase58() : undefined });
        }
    }
    return out;
}

export interface VaultMove { signature: string; slot: number; time: string; privateSide: bigint }

/** Moves between the owner's public token account and MagicBlock's vault on Solana: public, no grant needed. A withdrawal
    raises the public balance (the private balance falls by as much); a deposit lowers it. */
export async function vaultMoves(base: Connection, owner: PublicKey, mint: PublicKey, sinceTime: number): Promise<VaultMove[]> {
    const pub = getAssociatedTokenAddressSync(mint, owner), vaultAta = deriveVaultAta(mint, deriveVault(mint)[0]);
    const out: VaultMove[] = [];
    for (const s of await signaturesOf(base, pub, s => (s.blockTime ?? Infinity) < sinceTime)) {
        const tx = await transaction(base, s.signature);
        if (!tx?.meta) throw new AdapterError("endpoint-failed", `the Solana endpoint does not have transaction ${s.signature}`);
        const keys: string[] = tx.transaction.message.accountKeys.map((k: { pubkey: string }) => k.pubkey);
        const delta = (acct: PublicKey) => {
            const i = keys.indexOf(acct.toBase58());
            const pick = (l?: { accountIndex: number; uiTokenAmount: { amount: string } }[]) => BigInt(l?.find(b => b.accountIndex === i)?.uiTokenAmount.amount ?? "0");
            return i < 0 ? 0n : pick(tx.meta.postTokenBalances) - pick(tx.meta.preTokenBalances);
        };
        const dPub = delta(pub), dVault = delta(vaultAta);
        if (dPub !== 0n && dVault === -dPub) out.push({ signature: s.signature, slot: s.slot, time: isoSecond(s.blockTime), privateSide: -dPub });
    }
    return out;
}

export interface Watched {
    grant: Grant; network: string; mint: PublicKey; decimals: number; owner: PublicKey;
    from: { slot: number }; steps: Step[]; seen: Seen[]; vault: VaultMove[];
    names?: Record<string, string>; vaultWindowSeconds?: number;
}

/** The books of a watched stretch: one movement/2 record per step, each paired with what else the reader could read.
    Transfers and vault moves that no step accounts for are listed as NOT SEEN IN THE BALANCE, never dropped. */
export function books(w: Watched): Movement[] {
    const u = (x: bigint) => units(x, w.decimals), name = (k?: string) => (k && w.names?.[k]) ?? k ?? "unknown";
    const base = { version: "movement/2" as const, network: w.network, rail: "magicblock-private", family: "observer" as const,
        account: `${w.network}:${w.owner.toBase58()}`, asset: `${w.network}/token:${w.mint.toBase58()}`, visibility: "private" as const, matched: "-", grant: w.grant.id };
    const step: Read = { what: "balance step", how: "the private balance, watched through the reader's own sign-in to MagicBlock's private network", amount: "", source: "magicblock" };
    const out: Movement[] = [];
    const seen = [...w.seen], vault = [...w.vault], window = (w.vaultWindowSeconds ?? 180) * 1000;
    let prevSlot = w.from.slot;
    for (const s of w.steps) {
        const d = s.after - s.before, reads: Read[] = [{ ...step, amount: u(d) }];
        let movement: Movement["movement"] = d < 0n ? "paid" : "received", party = "hidden", tx = "";
        let oneRead = "the private network shows the reader only the balance step: the other side has not named it";
        const i = seen.findIndex(x => x.amount === d && x.slot > prevSlot && x.slot <= s.slot);
        const j = i >= 0 ? -1 : vault.findIndex(v => v.privateSide === d && Math.abs(Date.parse(v.time) - Date.parse(s.time)) <= window);
        if (i >= 0) {
            // A move out to Solana (or in) is also a transfer inside the private network, to or from MagicBlock's own
            // account, which the reader sees in full: with the vault's public transaction beside it, it is that move.
            const x = seen.splice(i, 1)[0];
            reads.push({ what: "transfer", how: "the transfer itself, shown in full because the reader may see both accounts", amount: u(x.amount), source: "magicblock" });
            const k = vault.findIndex(v => v.privateSide === d && Math.abs(Date.parse(v.time) - Date.parse(s.time)) <= window);
            if (k >= 0) {
                const v = vault.splice(k, 1)[0];
                reads.push({ what: "vault on Solana", how: `MagicBlock's vault moving the token on Solana in the clear (transaction ${v.signature}, slot ${v.slot})`, amount: u(v.privateSide), source: "solana" });
                movement = d < 0n ? "private to public" : "public to private"; party = "";
            } else party = x.otherOwner ? name(x.otherOwner) : `token account ${x.otherAccount}`;
            tx = x.signature;
        } else if (j >= 0) {
            const v = vault.splice(j, 1)[0];
            reads.push({ what: "vault on Solana", how: `MagicBlock's vault moving the token on Solana in the clear (transaction ${v.signature}, slot ${v.slot})`, amount: u(v.privateSide), source: "solana" });
            movement = d < 0n ? "private to public" : "public to private"; party = ""; tx = v.signature;
        }
        out.push({ ...base, time_utc: s.time, block: String(s.slot), transaction: tx, movement, party, amount: u(d), balance_after: u(s.after), reads, checks: checkReads(reads, oneRead) });
        prevSlot = s.slot;
    }
    for (const x of seen) out.push({ ...base, time_utc: x.time, block: String(x.slot), transaction: x.signature, movement: x.amount < 0n ? "paid" : "received",
        party: x.otherOwner ? name(x.otherOwner) : `token account ${x.otherAccount}`, amount: u(x.amount), balance_after: "-",
        reads: [{ what: "transfer", how: "the transfer itself", amount: u(x.amount), source: "magicblock" }], checks: "NOT SEEN IN THE BALANCE: a transfer no watched step accounts for" });
    for (const v of vault) out.push({ ...base, time_utc: v.time, block: String(v.slot), transaction: v.signature, movement: v.privateSide < 0n ? "private to public" : "public to private",
        party: "", amount: u(v.privateSide), balance_after: "-", reads: [{ what: "vault on Solana", how: "MagicBlock's vault on Solana", amount: u(v.privateSide), source: "solana" }],
        checks: "NOT SEEN IN THE BALANCE: a vault move no watched step accounts for" });
    return out;
}
