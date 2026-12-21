/* The Solana Privacy Rings adapter (spec/adapter.md). An account's private balance in the Default Ring, where the asset and the
   amount of each payment are encrypted and who paid whom is public. It is read with the keys the account's wallet derives from
   one signature, its derivation seed (the protocol's spec, "Derivation seed"): the viewing key opens the account's outputs and
   the transactions it sent, the nullifier key says which of its outputs it spent. Neither signs a transaction, so nothing here
   can spend. The wallet can replace its viewing key in the registry: payments to the account then go to the new key, and the
   seed reads nothing more (it is revoked going forward).

   The grant names the account (solana:<genesis>:<owner>) and the token (solana:<genesis>/token:<mint>, or solana:<genesis>/
   slip44:501 for SOL); the material is the derivation seed, in hex. The first endpoint is a Helius RPC, whose indexer is the
   one that keeps the protocol's encrypted state: it finds the account's transactions (every output of the Default Ring is
   tagged with its owner's key, so they are found by the account's address). Each transaction is then confirmed on Solana
   itself, with its time and its public parts, at the second endpoint where one is given, else at the first. Both must be on the
   grant's network.

   One transaction can pay several: each recipient of what the account sent is opened with the transaction's viewing key and
   booked on its own, and what it paid out to public accounts is booked from Solana's own record of the transaction. Every
   amount is read twice. What was deposited or withdrawn is public on Solana: the decrypted amount, and Solana's record. What
   was paid privately: the payment the transaction viewing key opens, and the account's outputs it spent less the change it made
   itself (where the transaction paid several, a total its payments must come to). What was received privately: the output, and
   the closing tie-out, that the movements add up to the outputs the account has not spent. Money inside a Custom Ring is not
   this balance and is not read: it is named as a problem. */
import { createSprClient, initializePoseidon, LocalShieldedKeys, SOL_MINT, Wallet, syncWallet } from "@heliuslabs/spr";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
import { fetchUserRecord } from "@heliuslabs/spr/wallet";
// the SDK opens a sent transaction's outputs with the sender's transaction key inside its own sync and keeps only their sum; these
// are its own functions, from the release package.json pins (its exports do not name them)
import { confidentialUtxo, decodeProofless, decryptConfidentialAsSender, EncryptedScheme, readOutputData } from "../node_modules/@heliuslabs/spr/dist/transaction/serialization/codecs.js";
import { internalUserRecordAddress } from "../node_modules/@heliuslabs/spr/dist/wallet/registry.js";
import { AdapterError, isoSecond, materialText, patiently, serve, type Balance, type NetworkFee, type ReadRequest } from "../../core/adapter.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";

const NETWORKS: Record<string, "devnet" | "mainnet"> = { "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "devnet", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "mainnet" };
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58 = (bytes: Uint8Array): string => {
    let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
    let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
    for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
    return s;
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const host = (url: string) => { try { return new URL(url).host; } catch { return "the endpoint"; } };
/** An owner tag as a party: the owner's address in the Default Ring; none where the tag is the zero one (no registered owner). */
const tagParty = (tag: Uint8Array) => (tag.every(b => b === 0) ? "" : base58(tag));

/** A Solana JSON-RPC question, asked again while the endpoint says it is asked too much (core's patiently); an error names the
    endpoint by its host alone, never its key. */
async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
    try {
        return await patiently(async () => {
            const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
            const retryAfter = r.headers.get("retry-after"), text = await r.text();
            let body: { result?: T; error?: { message?: string; code?: number } } | undefined;
            try { body = JSON.parse(text); } catch { /* not JSON: said below by its status */ }
            if (body?.error) throw Object.assign(new Error(body.error.message ?? `error ${body.error.code}`), { retryAfter });
            if (!body || !r.ok) throw Object.assign(new Error(`status ${r.status}: ${text.slice(0, 120)}`), { retryAfter });
            return body.result as T;
        });
    } catch (e) { throw new AdapterError("endpoint-failed", `${host(url)} did not answer ${method}: ${(e as Error).message}`); }
}

interface TokenBalance { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }
interface Instruction { program?: string; programId?: string; parsed?: { type?: string; info?: Record<string, unknown> }; accounts?: string[]; data?: string }
interface ChainTx {
    slot: number; blockTime: number | null;
    meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[]; innerInstructions?: { index: number; instructions: Instruction[] }[] };
    transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[]; instructions?: Instruction[] } };
}
interface Slot { viewTag: Uint8Array; payload: Uint8Array; outputContext: { hash: Uint8Array; tree: unknown; leafIndex?: number | bigint } }
interface Event { nullifiers: Uint8Array[]; outputSlots: Slot[]; txViewingPublicKey?: { toBytes(): Uint8Array }; salt?: Uint8Array; proofless: boolean }

/** SOL moved between accounts in the transaction, as Solana's System program moved it: not its balances, where the network fee,
    the tree's fee and the rent of new nullifier accounts are mixed in. */
function solTransfers(t: ChainTx): { from: string; to: string; lamports: bigint }[] {
    const all = [...(t.transaction.message.instructions ?? []), ...(t.meta.innerInstructions ?? []).flatMap(i => i.instructions)];
    return all.filter(i => i.program === "system" && i.parsed?.type === "transfer" && i.parsed.info)
        .map(i => ({ from: String(i.parsed!.info!.source), to: String(i.parsed!.info!.destination), lamports: BigInt(i.parsed!.info!.lamports as number) }));
}

/** What a transaction moved publicly of one token, by owner: positive where the owner's balance rose. SOL from the System program's
    transfers, leaving out what was paid to the protocol's trees (its fee); a token from its balances. */
function publicChange(t: ChainTx, mint: string, trees: Set<string>): Map<string, bigint> {
    const change = new Map<string, bigint>();
    const add = (k: string, v: bigint) => change.set(k, (change.get(k) ?? 0n) + v);
    if (mint === SOL_MINT) for (const x of solTransfers(t)) { if (trees.has(x.to)) continue; add(x.from, -x.lamports); add(x.to, x.lamports); }
    else {
        for (const b of t.meta.postTokenBalances ?? []) if (b.mint === mint && b.owner) add(b.owner, BigInt(b.uiTokenAmount.amount));
        for (const b of t.meta.preTokenBalances ?? []) if (b.mint === mint && b.owner) add(b.owner, -BigInt(b.uiTokenAmount.amount));
    }
    for (const [k, v] of change) if (!v) change.delete(k);
    return change;
}

async function setup(req: ReadRequest) {
    const g = req.grant;
    const network = (g.account ?? "").split(":").slice(0, 2).join(":"), net = NETWORKS[network];
    if (!net) throw new AdapterError("method-unsupported", `this adapter reads ${Object.keys(NETWORKS).join(" and ")}`);
    const owner = (g.account ?? "").split(":")[2] ?? "";
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) throw new AdapterError("request-invalid", "the grant must name the account, as solana:<genesis>:<address>");
    if (g.assets?.length !== 1) throw new AdapterError("request-invalid", "name one token in the grant's assets, as solana:<genesis>/token:<mint>, or solana:<genesis>/slip44:501 for SOL");
    const asset = g.assets[0];
    const mint = asset === `${network}/slip44:501` ? SOL_MINT : /^solana:[^/]+\/token:([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(asset)?.[1];
    if (!mint || !asset.startsWith(`${network}/`)) throw new AdapterError("request-invalid", `${asset} is not a token on ${network}`);

    // the material: the derivation seed, which reads and cannot spend. A Solana keypair file can spend, and is refused
    const text = materialText(req).trim();
    if (/^\[\s*\d+(\s*,\s*\d+){63}\s*\]$/.test(text)) throw new AdapterError("material-refused", "the material is a Solana keypair, which can spend: give the derivation seed alone");
    if (!/^(0x)?[0-9a-fA-F]{128}$/.test(text)) throw new AdapterError("material-refused", "the material is not a derivation seed: the wallet's 64-byte signature over the derivation message, in hex");
    await initializePoseidon();   // the keys' addresses are Poseidon hashes
    let keys: LocalShieldedKeys;
    try { keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: owner as never, derivationSeed: Uint8Array.from(Buffer.from(text.replace(/^0x/, ""), "hex")) }); }
    catch { throw new AdapterError("material-refused", "the material is not this account's derivation seed: it is not the account's signature over the derivation message"); }

    if (!req.endpoints.length) throw new AdapterError("request-invalid", "no endpoint: give a Helius RPC (its indexer keeps the encrypted state), and a second Solana RPC to confirm on");
    const indexed = req.endpoints[0], chain = req.endpoints[1] ?? req.endpoints[0];
    // both endpoints on the grant's network: the indexer decides which transactions there are, and an indexer of another network
    // has nothing of the account's (its address and keys are the same on both)
    for (const url of new Set([indexed, chain])) {
        const genesis = (await rpc<string>(url, "getGenesisHash", [])).slice(0, 32);
        if (`solana:${genesis}` !== network) throw new AdapterError("request-invalid", `${host(url)} is on solana:${genesis}, the grant on ${network}`);
    }
    return { g, network, owner, asset, mint, keys, indexed, chain };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Everything the account's keys open, from the indexer: its outputs (spent or not) and its history. */
async function synced(s: Setup) {
    const client = await createSprClient({ solanaRpcUrl: s.indexed });
    const wallet = new Wallet({ identity: s.keys.address(), registry: new AssetRegistry() });
    const report = await syncWallet({ wallet, keys: s.keys, client }).catch(e => { throw new AdapterError("endpoint-failed", `the indexer at ${host(s.indexed)} did not give the account's history: ${(e as Error).message}`); });
    return { client, wallet, report };
}

/** The times the registry held a viewing key other than the one the seed gives, from the record's own history, oldest first: each
    from the change that put another key there to the change that put the seed's back (null: it is there still). Only the registry
    program's own instructions count, and the whole history is paged through; `known` is false where it could not be. */
interface Other { from: number | null; until: number | null }
async function otherKeys(s: Setup, client: Awaited<ReturnType<typeof createSprClient>>): Promise<{ now: boolean; spans: Other[]; known: boolean }> {
    const record = await fetchUserRecord({ rpc: client, owner: s.owner as never }).catch(e => { throw new AdapterError("endpoint-failed", `the registry could not be read at ${host(s.indexed)}: ${(e as Error).message}`); });
    const own = hex(s.keys.address().viewingPublicKey.toBytes()), now = !!record && hex(record.viewingPublicKey) !== own;
    const address = String(await internalUserRecordAddress(s.owner as never));
    const info = await rpc<{ value: { owner: string } | null }>(s.chain, "getAccountInfo", [address, { encoding: "base64" }]);
    if (!info.value) return { now, spans: [], known: true };
    const registry = info.value.owner, changes: { signature: string; err: unknown; blockTime: number | null }[] = [];
    let before: string | undefined, known = true;
    for (let page = 0; ; page++) {
        const sigs = await rpc<typeof changes>(s.chain, "getSignaturesForAddress", [address, { limit: 1000, ...(before ? { before } : {}) }]);
        changes.push(...sigs);
        if (sigs.length < 1000) break;
        if (page === 19) { known = false; break; }   // twenty thousand transactions name the record: the rest is not looked through
        before = sigs.at(-1)!.signature;
    }
    const spans: Other[] = [];
    let other = false;
    for (const c of changes.reverse()) {
        if (c.err) continue;
        const t = await rpc<ChainTx | null>(s.chain, "getTransaction", [c.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }]);
        const all = [...(t?.transaction.message.instructions ?? []), ...(t?.meta.innerInstructions ?? []).flatMap(i => i.instructions)];
        // what each of the registry's own instructions on this record publishes: a viewing key (a registration, or an update) or none
        for (const d of all.filter(i => i.programId === registry && i.accounts?.includes(address) && i.data).map(i => hex(unbase58(i.data!)))) {
            if (d.length < 66) continue;                                   // a change of the merge setting: no key
            const isOwn = d.includes(own), at = c.blockTime ?? t?.blockTime ?? null;
            if (!isOwn && !other) { spans.push({ from: at, until: null }); other = true; }
            else if (isOwn && other) { spans.at(-1)!.until = at; other = false; }
        }
    }
    if (now !== other) known = false;                                      // the record's key now is not where its history leads: a change was not found
    return { now, spans, known };
}
const unbase58 = (s: string): Uint8Array => {
    let n = 0n; for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
    const out: number[] = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
    for (const c of s) { if (c !== "1") break; out.unshift(0); }
    return Uint8Array.from(out);
};

/** The time of a transaction: Solana's, from the transaction or else from its block, at both endpoints; never none. */
async function timeOf(s: Setup, t: ChainTx, sig: string): Promise<number> {
    if (t.blockTime !== null) return t.blockTime;
    for (const url of new Set([s.chain, s.indexed])) { const time = await rpc<number | null>(url, "getBlockTime", [t.slot]).catch(() => null); if (time !== null) return time; }
    throw new AdapterError("endpoint-failed", `neither endpoint gives the time of slot ${t.slot} (transaction ${sig}): a payment with no time has no place in the books. Read again, or with another endpoint`);
}

async function read(req: ReadRequest) {
    const s = await setup(req);
    const { client, wallet, report } = await synced(s);
    // the registry's history, where the key differs now or some output tagged for the account does not open: a key replaced and put
    // back leaves payments under the other key, which the seed does not open
    const history = (await fetchUserRecord({ rpc: client, owner: s.owner as never }).then(r => !!r && hex(r.viewingPublicKey) !== hex(s.keys.address().viewingPublicKey.toBytes()))) || report.undecryptableCandidates
        ? await otherKeys(s, client) : { now: false, spans: [] as Other[], known: true };
    const open = history.now ? history.spans.at(-1) : undefined, replaced = history.now ? { at: open?.until === null ? open.from ?? null : null } : undefined;
    const from = Date.parse(req.period.from), until = Math.min(Date.parse(req.period.until), replaced?.at != null ? replaced.at * 1000 : Infinity);
    const notes: string[] = [], problems: string[] = [];
    if (report.unparsedTransactions) problems.push(`COULD NOT READ: ${report.unparsedTransactions} of the account's transactions could not be parsed`);
    // each time the registry held another key, before the one it holds now (where that is another, the read stops at it, below)
    for (const x of history.spans.filter(x => x !== open && (x.from === null || x.from * 1000 < until) && (x.until === null || x.until * 1000 > from)))
        problems.push(`COULD NOT READ: from ${x.from === null ? "a time not known" : isoSecond(x.from)} to ${x.until === null ? "a time not known" : isoSecond(x.until)} the registry held another viewing key for the account: what it was paid then was made to that key, which the seed does not open`);
    if (!history.known) problems.push("COULD NOT READ: the registry record's history could not be looked through in full: when the account's viewing key was another is not known");
    if (report.undecryptableCandidates && !history.spans.length) notes.push(`${report.undecryptableCandidates} outputs tagged with the account's key did not open with its viewing key: outputs another wallet made out to it in a form it cannot read are not its money until they open`);

    const decimals = s.mint === SOL_MINT ? 9 : (await rpc<{ value: { decimals: number } }>(s.chain, "getTokenSupply", [s.mint])).value.decimals;
    const u = (n: bigint) => units(n, decimals);
    const rows = wallet.privateTransactions().filter(t => String(t.asset) === s.mint);
    const all = wallet.utxos().filter(w => String(w.utxo.asset) === s.mint);
    const mine = all.filter(w => !w.utxo.ringProgramId);
    // money inside a Custom Ring: the outputs, and what spent them
    const ringLeaves = new Set(all.filter(w => w.utxo.ringProgramId).map(w => String(w.outputContext.leafIndex)));
    const ringNullifiers = new Set(all.filter(w => w.utxo.ringProgramId).map(w => hex(w.nullifier)));
    let inRing = 0;
    const ring = rows.filter(t => t.kind === "ringEntry");
    if (ring.length) problems.push(`COULD NOT READ: the account moved this token into a Custom Ring ${ring.length} time(s), and this reader reads the Default Ring only`);
    const ownTag = hex(s.keys.address().confidentialViewTag() as unknown as Uint8Array), ownView = hex(s.keys.address().viewingPublicKey.toBytes());

    // each transaction once, in Solana's order
    const bySig = new Map<string, typeof rows>();
    for (const t of rows) bySig.set(String(t.id.signature), [...(bySig.get(String(t.id.signature)) ?? []), t]);
    const movements: Movement[] = [], fees: NetworkFee[] = [];
    // one running total over the whole history: the period's opening and closing are where it stands at its edges, and the
    // tie-out compares the whole of it with what the account's unspent outputs hold now
    let running = 0n, opening: bigint | undefined, closing: bigint | undefined, first: number | undefined, last: number | undefined;
    const ordered = [...bySig.entries()].sort((a, b) => Number(a[1][0].id.slot - b[1][0].id.slot) || Number(a[1][0].id.index - b[1][0].id.index));
    for (const [sig, txRows] of ordered) {
        const t = await rpc<ChainTx | null>(s.chain, "getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
        if (!t) { problems.push(`COULD NOT CONFIRM: ${host(s.chain)} does not have the transaction ${sig}, which the indexer gave`); continue; }
        if (t.meta.err) continue;   // a transaction that failed moved nothing
        if (BigInt(t.slot) !== txRows[0].id.slot) problems.push(`COULD NOT CONFIRM: the indexer puts ${sig} at slot ${txRows[0].id.slot}, Solana at ${t.slot}`);
        const seconds = await timeOf(s, t, sig), at = seconds * 1000, time = isoSecond(seconds), inside = at >= from && at < until;
        if (opening === undefined && at >= from) opening = running;
        if (closing === undefined && at >= until) closing = running;
        const events = (await client.getShieldedTransactionsBySignature(sig as never)).transactions.map(x => x.transaction) as unknown as Event[];
        const trees = new Set(events.flatMap(e => e.outputSlots.map(o => String(o.outputContext.tree))));
        const pub = publicChange(t, s.mint, trees), signers = t.transaction.message.accountKeys.filter(k => k.signer).map(k => k.pubkey);
        if (inside && signers[0] === s.owner && req.fees) {
            // what the account paid as the fee payer: Solana's fee, and the tree's fee for the transaction
            const tree = solTransfers(t).filter(x => x.from === s.owner && trees.has(x.to)).reduce((n, x) => n + x.lamports, 0n);
            fees.push({ time_utc: time, transaction: sig, asset: `${s.network}/slip44:501`, amount: units(BigInt(t.meta.fee) + tree, 9) });
        }

        const push = (movement: Movement["movement"], party: string, amount: bigint, reads: Read[], visibility: "public" | "private") => {
            running += amount;
            if (!inside) return;
            movements.push({ version: "movement/2", network: s.network, rail: "privacy-rings", family: "view", account: s.g.account!, asset: s.asset, time_utc: time,
                block: String(t.slot), transaction: sig, movement, visibility, party, amount: u(amount), balance_after: u(running), matched: "-", grant: s.g.id, reads, checks: checkReads(reads) });
            first = Math.min(first ?? t.slot, t.slot); last = Math.max(last ?? 0, t.slot);
        };
        const opened = (amount: bigint, what: string): Read => ({ what, how: "decrypted with the account's viewing key", amount: u(amount), source: host(s.indexed) });
        const onChain = (amount: bigint, what: string): Read => ({ what, how: s.mint === SOL_MINT ? "SOL the System program moved in the transaction" : "the token's balances in the transaction", amount: u(amount), source: host(s.chain) });

        // deposits: the account's entries of the transaction together, held against what their payer paid in public, less the
        // entries of others the same deposit made (a deposit is a batch, and its entries are public)
        const deposits = txRows.filter(r => r.kind === "deposit" && !ringLeaves.has(String(r.id.index)));
        inRing += txRows.filter(r => r.kind === "deposit" && ringLeaves.has(String(r.id.index))).length;
        if (deposits.length) {
            const amount = deposits.reduce((n, r) => n + r.amount, 0n);
            const entries = events.filter(e => e.proofless).flatMap(e => e.outputSlots).flatMap(o => {
                try { const f = readOutputData(o.payload); if (f.scheme !== EncryptedScheme.proofless) return []; const p = decodeProofless(f.body); return String(p.asset) === s.mint ? [p.amount] : []; }
                catch { return []; }
            });
            const payer = [...pub.entries()].find(([k, v]) => v < 0n && signers.includes(k))?.[0] ?? [...pub.entries()].find(([, v]) => v < 0n)?.[0];
            const own = payer === s.owner, paid = payer ? -(pub.get(payer) ?? 0n) : 0n, others = entries.reduce((n, a) => n + a, 0n) - amount;
            push(own ? "public to private" : "received", own ? "" : payer ?? "", amount,
                [opened(amount, deposits.length > 1 ? "the deposited outputs" : "the deposited output"), onChain(paid - (others > 0n ? others : 0n), others > 0n ? "what the payer paid in public, less the deposit's entries for others" : "the public balance that paid it")], "public");
        }

        // what the account received privately: an output each, from the sender its transaction's first output names (its change, real
        // or padding, carries the sender's own tag)
        for (const r of txRows.filter(r => r.kind !== "deposit" && r.direction === "inbound")) {
            if (ringLeaves.has(String(r.id.index))) { inRing++; continue; }
            const slot0 = events.find(e => !e.proofless)?.outputSlots[0], sender = slot0 && hex(slot0.viewTag) !== ownTag ? tagParty(slot0.viewTag) : "";
            push("received", sender, r.amount, [opened(r.amount, "the output received")], "private");
        }

        // what the account sent: every recipient its transaction viewing key opens, and every public account the pool paid
        const out = txRows.filter(r => r.direction === "outbound" && r.kind !== "ringEntry" && r.kind !== "split" && r.kind !== "merge");
        if (out.length) {
            const event = events.find(e => !e.proofless && e.nullifiers.some(n => mine.some(w => hex(w.nullifier) === hex(n)) || ringNullifiers.has(hex(n))));
            if (event && event.nullifiers.some(n => ringNullifiers.has(hex(n)))) { inRing += out.length; continue; }
            const sent = out.reduce((n, r) => n + r.amount, 0n);
            const recipients: { tag: Uint8Array; amount: bigint }[] = [];
            if (event?.txViewingPublicKey && event.salt && event.nullifiers[0]) {
                const txKey = s.keys.transactionKey({ viewingPublicKey: s.keys.address().viewingPublicKey, firstNullifier: event.nullifiers[0] as never });
                event.outputSlots.forEach((slot, position) => {
                    try {
                        const frame = readOutputData(slot.payload);
                        if (frame.encoding !== "encrypted" || (frame.scheme !== EncryptedScheme.confidential && frame.scheme !== EncryptedScheme.ringConfidential)) return;
                        const value = confidentialUtxo(decryptConfidentialAsSender(txKey as never, frame.body, event.salt as never, position), s.keys.address().signingPublicKey, wallet.registry);
                        if (hex(frame.body.slice(0, 33)) === ownView || String(value.asset) !== s.mint) return;   // its own change, or another token
                        recipients.push({ tag: slot.viewTag, amount: value.amount });
                    } catch { /* a dummy slot does not open with the transaction key */ }
                });
            }
            // what the pool paid out in public: SOL the System program moved from an account no signer holds (the pool's), or, of a
            // token, what rose where only accounts no signer owns fell; another public movement in the same transaction is not this balance's
            const publics = s.mint === SOL_MINT
                ? [...solTransfers(t).filter(x => !signers.includes(x.from) && !trees.has(x.to)).reduce((m, x) => m.set(x.to, (m.get(x.to) ?? 0n) + x.lamports), new Map<string, bigint>()).entries()]
                : [...pub.entries()].some(([k, v]) => v < 0n && signers.includes(k))
                    ? (problems.push(`COULD NOT READ: the transaction ${sig} moved the token in public besides what the pool paid out, and the two cannot be told apart: its public payments are not booked`), [])
                    : [...pub.entries()].filter(([, v]) => v > 0n);
            const legs = recipients.length + publics.length, total = recipients.reduce((n, x) => n + x.amount, 0n) + publics.reduce((n, [, v]) => n + v, 0n);
            const spentRead = (amount: bigint): Read => legs === 1
                ? { what: "the account's outputs spent, less the change it made itself", how: "the account's outputs and nullifiers", amount: u(amount), source: host(s.indexed) }
                : { what: `the account's outputs spent less its change, ${u(-sent)}, which the transaction's ${legs} payments come to`, how: "the account's outputs and nullifiers", amount: u(amount), source: host(s.indexed), of: "total" };
            const second = (amount: bigint): Read[] => (legs === 1 ? [spentRead(-sent)] : total === sent ? [spentRead(amount)] : []);
            if (legs > 1 && total !== sent) problems.push(`TWO READS DISAGREE: the transaction ${sig} spent ${u(sent)} of the account's outputs less its change, and its payments come to ${u(total)}`);
            for (const x of recipients) push("paid", tagParty(x.tag), -x.amount, [opened(-x.amount, "the payment, opened with the transaction's viewing key"), ...second(-x.amount)], "private");
            for (const [to, v] of publics) push(to === s.owner ? "private to public" : "paid", to === s.owner ? "" : to, -v, [onChain(-v, "the public balance it reached"), ...second(-v)], "public");
            if (!legs) { problems.push(`COULD NOT READ: the transaction ${sig} spent ${u(sent)} of the account's outputs, and none of its payments opens`); push("paid", "", -sent, [spentRead(-sent)], "private"); }
        }
    }
    opening ??= running; closing ??= running;
    if (inRing) problems.push(`COULD NOT READ: ${inRing} movement(s) of this token inside a Custom Ring, which is not this balance: this reader reads the Default Ring only`);

    // the tie-out: the movements add up to what the account's unspent outputs hold now
    const unspent = mine.filter(w => !w.spent).reduce((n, w) => n + w.utxo.amount, 0n);
    const totalRead: Omit<Read, "amount"> = { what: `the account's unspent outputs now, ${u(unspent)}, which the movements add up to`, how: "every output its viewing key opens, less those its nullifier key finds spent", source: host(s.indexed), of: "total" };
    if (running !== unspent) problems.push(`NOT SEEN IN THE BALANCE: the account's movements add up to ${u(running)}, and its unspent outputs hold ${u(unspent)}`);
    else if (closing !== running) notes.push(`the tie-out with the account's unspent outputs is made now, after the period, with the movements since in it`);
    // a payment received privately has one read of its own; the tie-out is its second, as a total it is part of, where it holds
    if (running === unspent) for (const m of movements) if (m.movement === "received" && m.reads.length < 2) { m.reads.push({ ...totalRead, amount: m.amount }); m.checks = checkReads(m.reads); }

    notes.push(`which transactions are the account's is the word of Helius's indexer (${host(s.indexed)}), the one that keeps the protocol's encrypted state; each was confirmed on Solana at ${host(s.chain)}`);
    const balances: Balance[] = [{ account: s.g.account!, asset: s.asset, opening: u(opening), closing: u(closing) }];
    // a replaced viewing key: the read covers what came before it, and says it stopped there
    const stopped = replaced && until < Date.parse(req.period.until)
        ? { until: isoSecond(Math.max(Math.floor(until / 1000), Math.floor(from / 1000))), stopped: "the wallet replaced its viewing key in the registry: payments to the account since go to the new key, which the seed does not give" }
        : {};
    if (replaced && replaced.at === null) problems.push("COULD NOT READ: the wallet has replaced its viewing key in the registry, and when is not known: payments to the account since are not read");
    return { movements, balances, covered: { from: req.period.from, until: req.period.until, ...(first !== undefined ? { first: String(first), last: String(last) } : {}), ...stopped }, notes, problems, ...(req.fees ? { fees } : {}) };
}

async function check(req: ReadRequest) {
    const s = await setup(req);
    const history = await otherKeys(s, await createSprClient({ solanaRpcUrl: s.indexed }));
    const open = history.now ? history.spans.at(-1) : undefined, replaced = history.now ? { at: open?.until === null ? open.from ?? null : null } : undefined;
    const how = "a derivation seed cannot be withdrawn; the wallet can replace its viewing key in the registry, and from then the seed reads nothing new (what it read stays readable)";
    return replaced ? { live: false, until: replaced.at === null ? null : isoSecond(replaced.at), how } : { live: true, until: null, how };
}

await serve(new URL("../adapter.json", import.meta.url), { read, check });
