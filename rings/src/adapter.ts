/* The Solana Privacy Rings adapter (spec/adapter.md). An account's private balance in the Default Ring, where the asset and the
   amount of each payment are encrypted and who paid whom is public. It is read with the keys the account's wallet derives from
   one signature, its derivation seed (the protocol's spec, "Derivation seed"): the viewing key opens the account's outputs and
   the transactions it sent, the nullifier key says which of its outputs it spent. Neither signs a transaction, so nothing here
   can spend.

   The grant names the account (solana:<genesis>:<owner>) and the token (solana:<genesis>/token:<mint>, or solana:<genesis>/
   slip44:501 for SOL); the material is the derivation seed, in hex. The first endpoint is a Helius RPC, whose indexer is the
   one that keeps the protocol's encrypted state: it finds the account's transactions (every output of the Default Ring is
   tagged with its owner's key, so they are found by the account's address). Each transaction is then confirmed on Solana
   itself, with its time and its public parts, at the second endpoint where one is given, else at the first.

   Every amount is read twice. What was deposited or withdrawn is public on Solana: the decrypted amount, and the token's own
   balances in the transaction. What was paid privately: the payment the account's transaction viewing key opens, and the
   account's outputs it spent less the change it made itself. What was received privately: the output, and the closing tie-out,
   that the movements add up to the outputs the account has not spent. */
import { createSprClient, initializePoseidon, LocalShieldedKeys, SOL_MINT, Wallet, syncWallet } from "@heliuslabs/spr";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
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
interface ChainTx {
    slot: number; blockTime: number | null;
    meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] };
    transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } };
}

/** What a transaction moved publicly of one token, by owner: positive where the owner's balance rose. */
function publicChange(t: ChainTx, mint: string): Map<string, bigint> {
    const change = new Map<string, bigint>(), keys = t.transaction.message.accountKeys;
    if (mint === SOL_MINT) {
        keys.forEach((k, i) => { const d = BigInt(t.meta.postBalances[i]) - BigInt(t.meta.preBalances[i]) + (i === 0 ? BigInt(t.meta.fee) : 0n); if (d) change.set(k.pubkey, d); });
        return change;
    }
    const of = (list: TokenBalance[] | undefined, sign: bigint) => { for (const b of list ?? []) if (b.mint === mint && b.owner) change.set(b.owner, (change.get(b.owner) ?? 0n) + sign * BigInt(b.uiTokenAmount.amount)); };
    of(t.meta.postTokenBalances, 1n); of(t.meta.preTokenBalances, -1n);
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
    const genesis = (await rpc<string>(chain, "getGenesisHash", [])).slice(0, 32);
    if (`solana:${genesis}` !== network) throw new AdapterError("request-invalid", `the endpoint is on solana:${genesis}, the grant on ${network}`);
    return { g, network, owner, asset, mint, keys, indexed, chain };
}

/** Everything the account's keys open, from the indexer: its outputs (spent or not) and its history. */
async function synced(s: Awaited<ReturnType<typeof setup>>) {
    const client = await createSprClient({ solanaRpcUrl: s.indexed });
    const wallet = new Wallet({ identity: s.keys.address(), registry: new AssetRegistry() });
    const report = await syncWallet({ wallet, keys: s.keys, client }).catch(e => { throw new AdapterError("endpoint-failed", `the indexer at ${host(s.indexed)} did not give the account's history: ${(e as Error).message}`); });
    return { client, wallet, report };
}

async function read(req: ReadRequest) {
    const s = await setup(req);
    const { client, wallet, report } = await synced(s);
    const from = Date.parse(req.period.from), until = Date.parse(req.period.until);
    const notes: string[] = [], problems: string[] = [];
    if (report.unparsedTransactions) problems.push(`COULD NOT READ: ${report.unparsedTransactions} of the account's transactions could not be parsed`);
    if (report.undecryptableCandidates) notes.push(`${report.undecryptableCandidates} outputs tagged with the account's key did not open with its viewing key: outputs another wallet made out to it in a form it cannot read are not its money until they open`);

    const decimals = s.mint === SOL_MINT ? 9 : (await rpc<{ value: { decimals: number } }>(s.chain, "getTokenSupply", [s.mint])).value.decimals;
    const u = (n: bigint) => units(n, decimals);
    const rows = wallet.privateTransactions().filter(t => String(t.asset) === s.mint);
    const mine = wallet.utxos().filter(w => String(w.utxo.asset) === s.mint && !w.utxo.ringProgramId);
    const ring = rows.filter(t => t.kind === "ringEntry");
    if (ring.length) problems.push(`COULD NOT READ: the account moved this token into a Custom Ring ${ring.length} time(s), and this reader reads the Default Ring only`);

    // each transaction once, in Solana's order, with what the account's own outputs made and spent in it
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
        const at = (t.blockTime ?? 0) * 1000, time = isoSecond(t.blockTime ?? 0), inside = at >= from && at < until;
        if (opening === undefined && at >= from) opening = running;
        if (closing === undefined && at >= until) closing = running;
        const ix = (await client.getShieldedTransactionsBySignature(sig as never)).transactions.map(x => x.transaction);
        const spentHere = new Set(ix.flatMap(x => x.nullifiers.map(hex))), madeHere = new Set(ix.flatMap(x => x.outputSlots.map(o => hex(o.outputContext.hash))));
        const made = mine.filter(w => madeHere.has(hex(w.outputContext.hash))).reduce((n, w) => n + w.utxo.amount, 0n);
        const spent = mine.filter(w => spentHere.has(hex(w.nullifier))).reduce((n, w) => n + w.utxo.amount, 0n);
        const pub = publicChange(t, s.mint), signers = t.transaction.message.accountKeys.filter(k => k.signer).map(k => k.pubkey);
        if (inside && signers[0] === s.owner && req.fees) fees.push({ time_utc: time, transaction: sig, asset: `${s.network}/slip44:501`, amount: units(BigInt(t.meta.fee), 9) });

        const push = (movement: Movement["movement"], party: string, amount: bigint, reads: Read[]) => {
            running += amount;
            if (!inside) return;
            movements.push({ version: "movement/2", network: s.network, rail: "privacy-rings", family: "view", account: s.g.account!, asset: s.asset, time_utc: time,
                block: String(t.slot), transaction: sig, movement, visibility: movement === "public to private" || movement === "private to public" ? "public" : "private",
                party, amount: u(amount), balance_after: u(running), matched: "-", grant: s.g.id, reads, checks: checkReads(reads) });
            first = Math.min(first ?? t.slot, t.slot); last = Math.max(last ?? 0, t.slot);
        };
        const opened = (amount: bigint, what: string): Read => ({ what, how: "decrypted with the account's viewing key", amount: u(amount), source: host(s.indexed) });
        const onChain = (amount: bigint, what: string): Read => ({ what, how: "the token's balances in the transaction", amount: u(amount), source: host(s.chain) });
        for (const r of txRows) {
            const amount = r.amount;
            if (r.kind === "split" || r.kind === "merge" || r.direction === "selfTransfer" || r.kind === "ringEntry") continue;   // nothing leaves or comes in
            if (r.kind === "deposit") {
                // a deposit's source and amount are public: the account's own public balance, or a payer's
                const payer = [...pub.entries()].find(([k, v]) => v < 0n && k !== s.owner)?.[0];
                const own = (pub.get(s.owner) ?? 0n) < 0n;
                push(own ? "public to private" : "received", own ? "" : payer ?? "", amount,
                    [opened(amount, "the deposited output"), onChain(own ? -(pub.get(s.owner) ?? 0n) : -(pub.get(payer ?? "") ?? 0n), "the public balance that paid it")]);
            } else if (r.kind === "publicWithdrawal") {
                const to = [...pub.entries()].find(([, v]) => v > 0n)?.[0] ?? "";
                push(to === s.owner ? "private to public" : "paid", to === s.owner ? "" : to, -amount,
                    [opened(-amount, "the withdrawal"), onChain(-(pub.get(to) ?? 0n), "the public balance it reached")]);
            } else if (r.direction === "outbound") {
                // to whom: the output this transaction made that is not the account's own, by its owner tag
                const own = s.keys.address().confidentialViewTag(), to = ix.flatMap(x => x.outputSlots).find(o => hex(o.viewTag) !== hex(own as unknown as Uint8Array));
                push("paid", to ? base58(to.viewTag) : "", -amount, [opened(-amount, "the payment, opened with the transaction's viewing key"),
                    { what: "the account's outputs spent, less the change it made itself", how: "the account's outputs and nullifiers", amount: u(made - spent), source: host(s.indexed) }]);
            } else {
                const payer = signers.find(k => k !== s.owner) ?? signers[0] ?? "";
                push("received", payer, amount, [opened(amount, "the output received")]);
            }
        }
    }
    opening ??= running; closing ??= running;

    // the tie-out: the movements add up to what the account's unspent outputs hold now
    const unspent = mine.filter(w => !w.spent).reduce((n, w) => n + w.utxo.amount, 0n);
    const total: Omit<Read, "amount"> = { what: `the account's unspent outputs now, ${u(unspent)}, which the movements add up to`, how: "every output its viewing key opens, less those its nullifier key finds spent", source: host(s.indexed), of: "total" };
    if (running !== unspent) problems.push(`NOT SEEN IN THE BALANCE: the account's movements add up to ${u(running)}, and its unspent outputs hold ${u(unspent)}`);
    else if (closing !== running) notes.push(`the tie-out with the account's unspent outputs is made now, after the period, with the movements since in it`);
    // a payment received privately has one read of its own; the tie-out is its second, as a total it is part of, where it holds
    if (running === unspent) for (const m of movements) if (m.movement === "received" && m.reads.length < 2) { m.reads.push({ ...total, amount: m.amount }); m.checks = checkReads(m.reads); }

    notes.push(`which transactions are the account's is the word of Helius's indexer (${host(s.indexed)}), the one that keeps the protocol's encrypted state; each was confirmed on Solana at ${host(s.chain)}`);
    const balances: Balance[] = [{ account: s.g.account!, asset: s.asset, opening: u(opening), closing: u(closing) }];
    return { movements, balances, covered: { from: req.period.from, until: req.period.until, ...(first !== undefined ? { first: String(first), last: String(last) } : {}) }, notes, problems, ...(req.fees ? { fees } : {}) };
}

async function check(req: ReadRequest) {
    await setup(req);
    return { live: true, until: null, how: "a derivation seed cannot be withdrawn: it reads for as long as the account uses the keys it derives (the wallet can move to fresh ones)" };
}

await serve(new URL("../adapter.json", import.meta.url), { read, check });
