/* The Aptos Confidential Assets adapter (spec/adapter.md). An account's confidential balance of one fungible asset, in Aptos's
   own module (0x1::confidential_asset), where the amount of each transfer and every balance are encrypted (twisted ElGamal on
   Ristretto255, in 16-bit chunks) and who paid whom is public, as are the amounts of deposits and withdrawals.

   It is read with the account's decryption key, which is not the account's signing key: the module accepts a transaction only
   when the account signs it, so the decryption key cannot spend. The key the account registered for the asset is on chain, and
   the material is refused unless it is that key's own; it is refused too where it is the account's signing key.

   The grant names the account (aptos:<chain id>:<address>, in long form) and the asset (aptos:<chain id>/fungible:<metadata address>).
   The first endpoint is an Aptos indexer (GraphQL), which finds the account's confidential activity, the transfers it received
   among it; the second a fullnode (REST), where each transaction is read again, every amount is opened, the transactions the
   account sent are checked against the indexer's list, and the balance is read now for the tie-out.

   Every private amount is read twice: once from the transfer's own ciphertext, and once from the change it made to the account's
   encrypted balance. A deposit's and a withdrawal's amounts are public, and are read from the event and from the balance. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import { AdapterError, isoSecond, materialText, patiently, reason, serve, withoutPaths, type Balance, type NetworkFee, type ReadRequest } from "../../core/adapter.js";
import { checkReads, noted, units, type Movement, type Read } from "../../core/spec.js";
import { balanceOf, ekOf, leScalar, open, ORDER, type Hexed } from "./elgamal.js";

const host = (url: string) => { try { return new URL(url).host; } catch { return "the endpoint"; } };
const long = (a: string) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

/** An Aptos question, asked again while the endpoint says it is asked too much; an error names it by its host alone. */
async function ask<T>(url: string, path: string, body?: unknown): Promise<T> {
    try {
        return await patiently(async () => {
            const r = await fetch(`${url.replace(/\/+$/, "")}${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
            const text = await r.text();
            let json: unknown;
            try { json = JSON.parse(text); } catch { /* said below by its status */ }
            if (!r.ok || json === undefined) throw Object.assign(new Error(`status ${r.status}: ${text.slice(0, 160)}`), { retryAfter: r.headers.get("retry-after") });
            const errors = (json as { errors?: { message: string }[] }).errors;
            if (errors?.length) throw new Error(errors.map(e => e.message).join("; "));
            return json as T;
        });
    } catch (e) { throw new AdapterError("endpoint-failed", `${host(url)} did not answer: ${withoutPaths(reason(e))}`); }
}
const view = <T>(node: string, fn: string, args: unknown[]) => ask<T>(node, "/view", { function: `0x1::confidential_asset::${fn}`, type_arguments: [], arguments: args });

function setup(req: ReadRequest) {
    const g = req.grant, [ns, chain, address] = (g.account ?? "").split(":");
    if (ns !== "aptos" || !/^\d+$/.test(chain ?? "") || !/^0x[0-9a-f]{64}$/.test(address ?? "")) throw new AdapterError("request-invalid", "the grant must name the account as aptos:<chain id>:<address>, the address in long form (0x and 64 hex digits)");
    if (g.assets?.length !== 1) throw new AdapterError("request-invalid", "name one asset in the grant's assets, as aptos:<chain id>/fungible:<metadata address>");
    const metadata = /^aptos:(\d+)\/fungible:(0x[0-9a-fA-F]{1,64})$/.exec(g.assets[0]);
    if (!metadata || metadata[1] !== chain) throw new AdapterError("request-invalid", `${g.assets[0]} is not a fungible asset on aptos:${chain}`);

    // the material: the decryption key, which reads and cannot sign. A signing key or a recovery phrase is refused
    const text = materialText(req).trim();
    if (/^(ed25519|secp256k1|secp256r1)-priv-/i.test(text)) throw new AdapterError("material-refused", "the material is an account's private key, which can spend: give the account's decryption key for the asset");
    if (/^[a-z]+(\s+[a-z]+){11,23}$/.test(text)) throw new AdapterError("material-refused", "the material is a recovery phrase, which can spend: give the account's decryption key for the asset");
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(text)) throw new AdapterError("material-refused", "the material is not a decryption key: 32 bytes, in hex");
    const bytes = Uint8Array.from(Buffer.from(text.replace(/^0x/, ""), "hex"));
    const authKey = "0x" + Buffer.from(sha3_256(new Uint8Array([...ed25519.getPublicKey(bytes), 0]))).toString("hex");
    if (authKey === address) throw new AdapterError("material-refused", "the material is the account's signing key, which can spend: give the account's decryption key for the asset");
    const s = leScalar(bytes) % ORDER;
    if (s === 0n) throw new AdapterError("material-refused", "the material is not a decryption key");
    const ek = ekOf(s);

    if (req.endpoints.length < 2) throw new AdapterError("request-invalid", "give two endpoints: an Aptos indexer (GraphQL), which finds the account's activity, and a fullnode (REST), where it is read");
    return { g, chain, address, asset: g.assets[0], metadata: long(metadata[2]), s, ek, indexer: req.endpoints[0], node: req.endpoints[1] };
}
type Setup = ReturnType<typeof setup>;

/** The network the endpoints are on, that confidential assets are on there, whether the account has a confidential balance of the
    asset, and whether the material is the key it has on the network now (one it replaced reads what came before). */
async function verified(s: Setup): Promise<{ registered: boolean; current: boolean }> {
    const node = await ask<{ chain_id: number }>(s.node, "");
    if (String(node.chain_id) !== s.chain) throw new AdapterError("request-invalid", `the fullnode is on aptos:${node.chain_id}, the grant on aptos:${s.chain}`);
    const idx = await ask<{ data: { ledger_infos: { chain_id: number }[] } }>(s.indexer, "", { query: "{ ledger_infos { chain_id } }" });
    if (String(idx.data.ledger_infos[0]?.chain_id) !== s.chain) throw new AdapterError("request-invalid", `the indexer is on aptos:${idx.data.ledger_infos[0]?.chain_id}, the grant on aptos:${s.chain}`);
    try { await view(s.node, "is_emergency_paused", []); }
    catch (e) { if (/borrow global resource/i.test(reason(e))) throw new AdapterError("request-invalid", `confidential assets are not switched on on aptos:${s.chain}`); throw e; }
    const [store] = await view<[boolean]>(s.node, "has_confidential_store", [s.address, s.metadata]);
    if (!store) return { registered: false, current: false };
    const [{ data }] = await view<[Hexed]>(s.node, "get_encryption_key", [s.address, s.metadata]);
    return { registered: true, current: data.replace(/^0x/, "") === s.ek };
}
const NOT_ITS_KEY = "the material is not a key the account has had on the network for this asset: it is another account's";

interface Activity { transaction_version: number; event_index: number; event_type: string }

/** Where the fullnode says the account has no confidential balance, the indexer must list nothing of it either: a fullnode that is
    behind says so of an account with a history. */
async function nothingListed(s: Setup) {
    const listed = await activity(s);
    if (listed.length) throw new AdapterError("endpoint-failed", `${host(s.node)} says the account has no confidential balance of this asset, and ${host(s.indexer)} lists ${listed.length} of its events (from version ${listed[0].transaction_version}): the fullnode is behind, or one of them is wrong. Read again, or with another`);
}
interface ChainEvent { type: string; data: Record<string, unknown> & { __variant__?: string } }
interface ChainTx { version: string; success: boolean; timestamp: string; sender?: string; gas_used: string; gas_unit_price: string; events: ChainEvent[]; signature?: { type: string; fee_payer_address?: string }; payload?: { function?: string; arguments?: unknown[] } }

/** The account's confidential activity in the asset, as the indexer lists it: every event where it is the owner or the other side. */
async function activity(s: Setup): Promise<Activity[]> {
    const out: Activity[] = [];
    for (let offset = 0; ; offset += 100) {
        const page = await ask<{ data: { confidential_asset_activities: Activity[] } }>(s.indexer, "", {
            query: `query ($a: String, $t: String, $o: Int) { confidential_asset_activities(where: {asset_type: {_eq: $t}, _or: [{owner_address: {_eq: $a}}, {counterparty_address: {_eq: $a}}]},
                order_by: [{transaction_version: asc}, {event_index: asc}], limit: 100, offset: $o) { transaction_version event_index event_type } }`,
            variables: { a: s.address, t: s.metadata, o: offset } });
        out.push(...page.data.confidential_asset_activities);
        if (page.data.confidential_asset_activities.length < 100) return out;
    }
}

/** Every transaction the account sent that touched its confidential balance of the asset, at the fullnode: what the indexer's list
    is checked against. */
async function sent(s: Setup): Promise<ChainTx[]> {
    const out: ChainTx[] = [];
    for (let start = 0; ; start += 100) {
        const page = await ask<ChainTx[]>(s.node, `/accounts/${s.address}/transactions?start=${start}&limit=100`).catch(e => { if (/account_not_found|404/.test(reason(e))) return []; throw e; });
        // its transactions to the module for this asset: those that moved something, and those that failed (they paid gas)
        out.push(...page.filter(t => t.events?.some(e => touches(s, e)) || (!t.success && /^0x0*1::confidential_asset::/.test(t.payload?.function ?? "") && JSON.stringify(t.payload?.arguments ?? []).toLowerCase().includes(s.metadata.slice(-40)))));
        if (page.length < 100) return out;
    }
}
const kind = (e: ChainEvent) => /^0x0*1::confidential_asset::(\w+)$/.exec(e.type)?.[1];
const assetOf = (e: ChainEvent) => long(((e.data.asset_type as { inner?: string } | undefined)?.inner) ?? "0x0");
function touches(s: Setup, e: ChainEvent): boolean {
    if (!kind(e) || assetOf(e) !== s.metadata) return false;
    const d = e.data as Record<string, string>;
    return [d.addr, d.from, d.to].some(a => a && long(a) === s.address);
}

async function read(req: ReadRequest) {
    const s = setup(req), hosts = { indexer: host(s.indexer), node: host(s.node) };
    const notes: string[] = [], problems: string[] = [];
    const { registered, current } = await verified(s);
    const meta = await ask<{ data: { decimals: number } }>(s.node, `/accounts/${s.metadata}/resource/0x1::fungible_asset::Metadata`);
    const u = (n: bigint) => units(n, meta.data.decimals);
    const balances: Balance[] = [];
    if (!registered) {
        await nothingListed(s);
        notes.push("the account has no confidential balance of this asset on the network: there is nothing to read, and the material could not be checked against it");
        balances.push({ account: s.g.account!, asset: s.asset, opening: u(0n), closing: u(0n) });
        return { movements: [], balances, covered: { from: req.period.from, until: req.period.until }, notes, problems };
    }

    // the indexer's list, checked against what the account sent at the fullnode; what is missing is asked again, as the indexer
    // can be a moment behind
    let listed: Activity[] = [], own: ChainTx[] = [], missing: string[] = [];
    for (const wait of [0, 3, 10]) {
        await new Promise(r => setTimeout(r, wait * 1000));
        [listed, own] = await Promise.all([activity(s), sent(s)]);
        const versions = new Set(listed.map(a => String(a.transaction_version)));
        missing = own.filter(t => t.success && !versions.has(t.version)).map(t => t.version);
        if (!missing.length) break;
    }
    if (missing.length) throw new AdapterError("endpoint-failed", `the indexer at ${hosts.indexer} leaves out ${missing.length} transaction(s) the account sent, which ${hosts.node} has (version ${missing.slice(0, 3).join(", ")}): read again, or with another indexer`);

    // the period, no further than the fullnode's present, and narrowed by the ledger versions asked for (positions)
    const tip = Math.floor(Number((await ask<{ ledger_timestamp: string }>(s.node, "")).ledger_timestamp) / 1e6) + 1;
    const from = Date.parse(req.period.from), until = Math.min(Date.parse(req.period.until), tip * 1000);
    const lo = req.positions?.first !== undefined ? Number(req.positions.first) : -Infinity, hi = req.positions?.last !== undefined ? Number(req.positions.last) : Infinity;
    const coveredUntil = until < Date.parse(req.period.until) ? isoSecond(tip) : req.period.until;
    const movements: Movement[] = [], fees: NetworkFee[] = [];
    // blind: the period's opening was taken while the balance was under a key the material is not, and is set again where a
    // replacement brings the balance under the material's key, before any movement of the period
    let avail = 0n, pend = 0n, keyOk = true, ever = false, blind = false, stopped: { version: number; time: string } | undefined;
    let opening: bigint | undefined, closing: bigint | undefined, first: number | undefined, last: number | undefined;
    const versions = [...new Set(listed.map(a => a.transaction_version))].sort((a, b) => a - b);
    history: for (const version of versions) {
        const t = await ask<ChainTx>(s.node, `/transactions/by_version/${version}`);
        if (!t.success) continue;   // a transaction that failed moved nothing
        const events = t.events.map((e, i) => ({ e, i })).filter(({ e }) => touches(s, e));
        const indexed = listed.filter(a => a.transaction_version === version).map(a => a.event_index);
        for (const { i, e } of events) if (!indexed.includes(i)) problems.push(`COULD NOT CONFIRM: ${hosts.indexer} does not list event ${i} of version ${version}, which ${hosts.node} has`);
        const seconds = Math.floor(Number(t.timestamp) / 1e6), at = seconds * 1000, time = isoSecond(seconds), inside = at >= from && at < until && version >= lo && version <= hi;
        // the period's edges, where positions narrow it as well: its opening before the first version in it, its closing before the first after it
        if (opening === undefined && at >= from && version >= lo) { opening = avail + pend; blind = !keyOk; }
        if (closing === undefined && (at >= until || version > hi)) closing = avail + pend;

        for (const { e } of events) {
            const d = e.data as Record<string, unknown>, k = kind(e)!;
            const opened = (b: unknown) => (keyOk ? balanceOf(s.s, b as { P: Hexed[]; R: Hexed[] }) : null);
            const push = (movement: Movement["movement"], party: string, amount: bigint | null, reads: Read[], visibility: "public" | "private", reference?: string) => {
                if (!inside) return;
                const unreadable = amount === null;
                movements.push({ version: "movement/2", network: `aptos:${s.chain}`, rail: "aptos-confidential-assets", family: "decrypt", account: s.g.account!, asset: s.asset,
                    time_utc: time, block: String(version), transaction: String(version), movement, visibility, party, amount: u(amount ?? 0n), balance_after: u(avail + pend),
                    matched: "-", grant: s.g.id, ...(reference ? { reference } : {}), reads: unreadable ? [] : reads,
                    checks: unreadable ? "COULD NOT READ: the amount is under another key of the account's (it rotated its key after)" : checkReads(reads) });
                first = Math.min(first ?? version, version); last = Math.max(last ?? 0, version);
            };
            const read1 = (what: string, amount: bigint, how = "opened with the account's decryption key"): Read => ({ what, how, amount: u(amount), source: hosts.node });
            // the balance the event carries against what the movements before it make: a movement the indexer did not list shows here,
            // in the period or after it (inside it, the movement's own two reads disagree as well)
            const follows = (which: "pending" | "available", now: bigint | null, expected: bigint) => {
                if (now !== null && now !== expected && !inside)
                    problems.push(`COULD NOT CONFIRM: at version ${version} the account's ${which} balance is ${u(now)}, and the movements before it make ${u(expected)}: a movement between them is missing from ${hosts.indexer}'s list`);
            };
            if (k === "Registered") { keyOk = String(d.ek && (d.ek as Hexed).data).replace(/^0x/, "") === s.ek; ever ||= keyOk; avail = 0n; pend = 0n; }
            else if (k === "KeyRotated") {
                const was = keyOk;
                keyOk = ((d.new_ek as Hexed).data ?? "").replace(/^0x/, "") === s.ek; ever ||= keyOk;
                if (was && !keyOk) { stopped = { version, time }; closing ??= avail + pend; break history; }   // the material reads nothing after its replacement
                const now = opened(d.new_available_balance);
                if (now !== null) { avail = now; pend = 0n; }
                if (now !== null && blind && !movements.length) { opening = avail; blind = false; }   // a replacement moves nothing: the balance it carries is the one before it
            } else if (k === "Deposited") {
                // a deposit is always into the depositor's own balance, from its public one
                const amount = BigInt(d.amount as string), before = pend, now = opened(d.new_pending_balance);
                follows("pending", now, before + amount);
                pend = now ?? before + amount;
                const reads = [read1("the deposit, which is public", amount, "the event"), ...(now !== null ? [read1("what it added to the account's pending balance", now - before)] : [])];
                push("public to private", "", amount, reads, "public");
            } else if (k === "Withdrawn") {
                if (long(d.from as string) !== s.address) continue;   // another's withdrawal to this account's public balance, which is not this one
                const amount = BigInt(d.amount as string), before = avail, now = opened(d.new_available_balance), to = long(d.to as string);
                follows("available", now, before - amount);
                avail = now ?? before - amount;
                const reads = [read1("the withdrawal, which is public", -amount, "the event"), ...(now !== null ? [read1("what it took from the account's available balance", now - before)] : [])];
                push(to === s.address ? "private to public" : "paid", to === s.address ? "" : to, -amount, reads, "public");
            } else if (k === "Transferred") {
                const a = d.amount as { compressed_P: Hexed[]; compressed_R_sender: Hexed[]; compressed_R_recip: Hexed[] };
                const fromA = long(d.from as string), toA = long(d.to as string), memo = Buffer.from(String(d.memo ?? "0x").replace(/^0x/, ""), "hex").toString("utf8");
                const reference = noted(memo);
                if (fromA === s.address) {
                    const amount = keyOk ? open(s.s, a.compressed_P, a.compressed_R_sender) : null, before = avail, now = opened(d.new_sender_available_balance);
                    if (amount !== null) follows("available", now, before - amount);
                    if (now !== null) avail = now; else if (amount !== null) avail -= amount;
                    if (toA === s.address) { const got = opened(d.new_recip_pending_balance); if (amount !== null) follows("pending", got, pend + amount); if (got !== null) pend = got; else if (amount !== null) pend += amount; continue; }   // to itself: nothing leaves
                    push("paid", toA, amount === null ? null : -amount, [read1("the transfer, opened from its own ciphertext", -(amount ?? 0n)), ...(now !== null ? [read1("what it took from the account's available balance", now - before)] : [])], "private", reference);
                } else {
                    const amount = keyOk ? open(s.s, a.compressed_P, a.compressed_R_recip) : null, before = pend, now = opened(d.new_recip_pending_balance);
                    if (amount !== null) follows("pending", now, before + amount);
                    if (now !== null) pend = now; else if (amount !== null) pend += amount;
                    push("received", fromA, amount, [read1("the transfer, opened from its own ciphertext", amount ?? 0n), ...(now !== null ? [read1("what it added to the account's pending balance", now - before)] : [])], "private", reference);
                }
            } else if (k === "RolledOver" || k === "Normalized") {
                const now = opened(d.new_available_balance), expected = k === "RolledOver" ? avail + pend : avail;
                if (now !== null && now !== expected) problems.push(`COULD NOT CONFIRM: at version ${version} the account's available balance is ${u(now)}, and the movements before it make ${u(expected)}`);
                if (now !== null) avail = now; else avail = expected;
                if (k === "RolledOver") pend = 0n;
            }
        }
    }
    if (!ever) throw new AdapterError("material-refused", NOT_ITS_KEY);
    // what the account paid for its own transactions to the module in the period, failed ones too: the gas, less storage refunded
    if (req.fees) for (const t of own) {
        const seconds = Math.floor(Number(t.timestamp) / 1e6), payer = t.signature?.type === "fee_payer_signature" ? long(t.signature.fee_payer_address ?? "0x0") : long(t.sender ?? "0x0");
        if (seconds * 1000 < from || seconds * 1000 >= until || payer !== s.address) continue;
        const refund = BigInt((t.events.find(e => /::transaction_fee::FeeStatement$/.test(e.type))?.data.storage_fee_refund_octas as string | undefined) ?? 0);
        fees.push({ time_utc: isoSecond(seconds), transaction: t.version, asset: `aptos:${s.chain}/slip44:637`, amount: units(BigInt(t.gas_used) * BigInt(t.gas_unit_price) - refund, 8) });
    }
    fees.sort((x, y) => Number(x.transaction) - Number(y.transaction));
    opening ??= avail + pend; closing ??= avail + pend;
    if (stopped) {
        // the read covers up to the replacement, and says it stopped there (the front door reports that as the problem it is)
        const short = Date.parse(stopped.time) < until;
        if (!short) notes.push(`the account replaced its key for this asset after the period (version ${stopped.version}): the tie-out with its balance on the network, which is under the new key, is not made`);
        balances.push({ account: s.g.account!, asset: s.asset, opening: u(opening), closing: u(closing) });
        const end = short ? { until: Date.parse(stopped.time) > from ? stopped.time : req.period.from, stopped: `the account replaced its key for this asset at version ${stopped.version}: what came after is under its new key, which the material is not` } : {};
        return { movements, balances, covered: { from: req.period.from, until: coveredUntil, ...(first !== undefined ? { first: String(first), last: String(last) } : {}), ...end }, notes, problems, ...(req.fees ? { fees } : {}) };
    }
    if (!current) throw new AdapterError("material-refused", NOT_ITS_KEY);

    // the tie-out: the movements add up to the account's balance on the network now, available and pending, opened with the key
    const [[available], [pending]] = await Promise.all([view<[{ P: Hexed[]; R: Hexed[] }]>(s.node, "get_available_balance", [s.address, s.metadata]), view<[{ P: Hexed[]; R: Hexed[] }]>(s.node, "get_pending_balance", [s.address, s.metadata])]);
    const nowA = balanceOf(s.s, available), nowP = balanceOf(s.s, pending);
    if (nowA === null || nowP === null) problems.push(`COULD NOT READ: the account's balance on the network now does not open with the material`);
    else if (nowA + nowP !== avail + pend) problems.push(`NOT SEEN IN THE BALANCE: the account's movements add up to ${u(avail + pend)}, and its balance on the network holds ${u(nowA + nowP)} (${u(nowA)} available, ${u(nowP)} pending)`);
    else if (closing !== avail + pend) notes.push("the tie-out with the account's balance on the network is made now, after the period, with the movements since in it");
    notes.push(`which transactions are the account's is the word of the indexer at ${hosts.indexer}; each was read again at ${hosts.node}, and every transaction the account sent was checked against the indexer's list there`);
    balances.push({ account: s.g.account!, asset: s.asset, opening: u(opening), closing: u(closing) });
    return { movements, balances, covered: { from: req.period.from, until: coveredUntil, ...(first !== undefined ? { first: String(first), last: String(last) } : {}) }, notes, problems, ...(req.fees ? { fees } : {}) };
}

async function check(req: ReadRequest) {
    const s = setup(req), { registered, current } = await verified(s);
    const how = "a decryption key cannot be withdrawn; the account can replace its key on the network, and from then the material reads nothing new (what it could read stays readable)";
    if (!registered) { await nothingListed(s); return { live: false, until: null, how: "the account has no confidential balance of this asset on the network: there is nothing to read, and the key cannot be checked against it" }; }
    if (current) return { live: true, until: null, how };
    // a key the account had: live until it replaced it
    const keys: { ek: string; time: string }[] = [];
    for (const v of [...new Set((await activity(s)).filter(a => a.event_type === "Registered" || a.event_type === "KeyRotated").map(a => a.transaction_version))].sort((a, b) => a - b)) {
        const t = await ask<ChainTx>(s.node, `/transactions/by_version/${v}`);
        for (const e of t.events.filter(e => touches(s, e) && (kind(e) === "Registered" || kind(e) === "KeyRotated")))
            keys.push({ ek: String(((e.data.ek ?? e.data.new_ek) as Hexed | undefined)?.data ?? "").replace(/^0x/, ""), time: isoSecond(Math.floor(Number(t.timestamp) / 1e6)) });
    }
    const at = keys.findIndex(k => k.ek === s.ek);
    if (at < 0) throw new AdapterError("material-refused", NOT_ITS_KEY);
    return { live: false, until: keys[at + 1]?.time ?? null, how };
}

await serve(new URL("../adapter.json", import.meta.url), { read, check });
