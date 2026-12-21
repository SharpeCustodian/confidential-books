/* The Liquid adapter (spec/adapter.md). A wallet's movements of one asset on Liquid, where Confidential Transactions hide the
   asset and the amount of every output, and the addresses are public. It is read with the wallet's CT descriptor: the
   descriptor's public keys find the wallet's addresses, and its blinding key (SLIP-77) opens the amounts and assets of the
   outputs made out to them. A descriptor with public keys signs nothing, so nothing here can spend; one with a private key in
   it (an xprv or tprv) is refused, as is a recovery phrase.

   Names are Elements' own (ELIP-144): the grant names the account as bip122:<genesis>:<wallet id> (the descriptor's ELIP-152
   wallet id, which is no address and shows none) and the asset as bip122:<genesis>/elip144:<asset id>. The endpoints are two
   Esplora servers of different operators (Blockstream's, and mempool's liquid.network). Each finds the wallet's history on its
   own, with Blockstream's Liquid Wallet Kit, which opens every output locally with the blinding key, and checks that the
   opening fits the output's commitment. What one finds the other must find too: every amount is read twice, once from
   each. The wallet's addresses are found as wallets find them, 20 unused addresses ahead (the gap limit). */
import { EsploraClientBuilder, Network, Wollet, WolletDescriptor, type WalletTx } from "lwk_node";
import { AdapterError, agreed, isoSecond, materialText, patiently, reason, serve, withoutPaths, type Balance, type NetworkFee, type ReadRequest } from "../../core/adapter.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";

const NETWORKS: Record<string, { network: () => Network; name: string }> = {
    "bip122:1466275836220db2944ca059a3a10ef6": { network: () => Network.mainnet(), name: "Liquid" },
    "bip122:a771da8e52ee6ad581ed1e9a99825e5b": { network: () => Network.testnet(), name: "Liquid testnet" },
};
const host = (url: string) => { try { return new URL(url).host; } catch { return "the endpoint"; } };
/** Esplora servers cap how often they are asked (Blockstream's: 3,600 an hour for each address that asks, and less in a burst): one
    that says so is asked again after longer and longer, up to two minutes. */
const WAITS = [2, 4, 8, 16, 30, 60];

/** An Esplora question, asked again while the server says it is asked too much; an error names the server by its host alone. */
async function esplora(url: string, path: string): Promise<string> {
    try {
        return await patiently(async () => {
            const r = await fetch(`${url.replace(/\/+$/, "")}${path}`, { signal: AbortSignal.timeout(30_000) });
            const text = await r.text();
            if (!r.ok) throw Object.assign(new Error(`status ${r.status}: ${text.slice(0, 120)}`), { retryAfter: r.headers.get("retry-after") });
            return text;
        }, WAITS);
    } catch (e) { throw new AdapterError("endpoint-failed", `${host(url)} did not answer ${path.split("/")[1]}: ${withoutPaths(reason(e))}`); }
}

/** One question to every endpoint: their one answer, or the read fails (spec/adapter.md, rule 3). */
async function ofBoth<T>(urls: string[], what: string, ask: (url: string) => Promise<T>, same: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b)): Promise<T> {
    if (urls.length < 2) return ask(urls[0]);
    return agreed([host(urls[0]), host(urls[1])], what, [() => ask(urls[0]), () => ask(urls[1])], (a, b) => (same(a, b) ? a : undefined));
}

function setup(req: ReadRequest) {
    const g = req.grant, parts = (g.account ?? "").split(":");
    const chain = parts.slice(0, 2).join(":"), known = NETWORKS[chain];
    if (!known) throw new AdapterError("method-unsupported", `this adapter reads ${Object.keys(NETWORKS).join(" and ")}`);
    const dwid = parts[2] ?? "";
    if (parts.length !== 3 || !/^[0-9a-f]{4}(-[0-9a-f]{4}){7}$/.test(dwid)) throw new AdapterError("request-invalid", "the grant must name the account as bip122:<genesis>:<wallet id>, the descriptor's ELIP-152 wallet id (ELIP-144)");
    if (g.assets?.length !== 1) throw new AdapterError("request-invalid", "name one asset in the grant's assets, as bip122:<genesis>/elip144:<asset id>");
    const asset = g.assets[0], assetId = /^bip122:[0-9a-f]{32}\/elip144:([0-9a-f]{64})$/.exec(asset)?.[1];
    if (!assetId || !asset.startsWith(`${chain}/`)) throw new AdapterError("request-invalid", `${asset} is not an asset on ${known.name}`);

    // the material: the wallet's CT descriptor, which reads and cannot spend. Anything that can spend is refused
    const text = materialText(req).trim();
    if (/\b[a-z]+(\s+[a-z]+){11,23}\b/.test(text) && !text.includes("(")) throw new AdapterError("material-refused", "the material is a recovery phrase, which can spend: give the wallet's CT descriptor, with its public keys");
    if (/[xtuvyz]prv[1-9A-HJ-NP-Za-km-z]{20,}/.test(text) || /^[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}$/.test(text)) throw new AdapterError("material-refused", "the material holds a private key, which can spend: give the wallet's CT descriptor with its public keys (an xpub or tpub), as a watch-only wallet exports it");
    if (/^ct\(/.test(text) && !/\/<0;1>\/\*|\/<1;0>\/\*/.test(text)) throw new AdapterError("material-refused", "the descriptor gives one chain of the wallet's addresses, not its receiving and its change addresses together (its wallet id is the same either way): give the wallet's whole descriptor, with /<0;1>/*");
    if (!/^ct\(/.test(text)) throw new AdapterError("material-refused", "the material is not a CT descriptor: give the wallet's confidential descriptor, ct(slip77(…),…), as the wallet exports it");
    if (/^ct\(\s*(0[23][0-9a-fA-F]{64}|[xt]pub[1-9A-HJ-NP-Za-km-z]{20,})/.test(text)) throw new AdapterError("material-refused", "the descriptor's blinding key is a public key, which opens nothing: give the descriptor with the wallet's private blinding key (slip77)");
    let descriptor: WolletDescriptor;
    try { descriptor = new WolletDescriptor(text); } catch { throw new AdapterError("material-refused", "the material is not a CT descriptor this adapter can read"); }
    const network = known.network();
    if (descriptor.isMainnet() !== network.isMainnet()) throw new AdapterError("material-refused", `the descriptor is not for ${known.name}`);
    const id = new Wollet(network, descriptor).dwid();
    if (id !== dwid) throw new AdapterError("material-refused", "the material is not this account's descriptor: its wallet id is another");

    if (!req.endpoints.length) throw new AdapterError("request-invalid", "no endpoint: give two Esplora servers of Liquid, of different operators");
    const scanTo = req.settings?.scan_to === undefined ? undefined : Number(req.settings.scan_to);
    if (scanTo !== undefined && !(Number.isInteger(scanTo) && scanTo > 0 && scanTo <= 100_000)) throw new AdapterError("request-invalid", "the scan_to setting is a whole number of addresses, from 1 to 100,000");
    return { g, chain, name: known.name, network, descriptor, asset, assetId, policy: network.policyAsset().toString(), urls: req.endpoints.slice(0, 2), scanTo };
}
type Setup = ReturnType<typeof setup>;

/** An output's place, as one word (the kit's own outpoint does not print as one). */
const key = (o: { txid(): { toString(): string }; vout(): number }) => `${o.txid().toString()}:${o.vout()}`;
/** What one transaction did to the wallet, as one server's history and the blinding key open it. */
interface Seen { txid: string; height: number; time: number; net: bigint; fee: bigint; ours: "all" | "some" | "none"; explicit: boolean; spent: string[]; issued: boolean }

/** The wallet's history at one server, opened locally: each confirmed transaction, what the wallet's unspent outputs of the asset
    hold, the server's tip, and how many of the wallet's transactions are not in a block yet. */
async function scan(s: Setup, url: string) {
    const wollet = new Wollet(s.network, s.descriptor);
    const client = new EsploraClientBuilder(s.network, url.replace(/\/+$/, "")).timeout(30).concurrency(1).build();
    try {
        const update = await patiently(() => (s.scanTo ? client.fullScanToIndex(wollet, s.scanTo) : client.fullScan(wollet)), WAITS);
        if (update) wollet.applyUpdate(update);
    } catch (e) { throw new AdapterError("endpoint-failed", `${host(url)} did not give the wallet's history: ${withoutPaths(reason(e))}`); }
    const seen = new Map<string, Seen>();
    let waiting = 0;
    const of = (o: { get(): { unblinded(): { asset(): { toString(): string }; value(): bigint; isExplicit(): boolean }; outpoint(): { txid(): { toString(): string }; vout(): number } } | undefined }) => o.get();
    for (const t of wollet.transactions() as WalletTx[]) {
        const height = t.height(), time = t.timestamp();
        if (height === undefined || time === undefined) { waiting++; continue; }
        const ins = t.inputs().map(of), outs = t.outputs().map(of);
        const mine = (list: typeof ins) => list.filter(x => x && x.unblinded().asset().toString() === s.assetId) as NonNullable<(typeof ins)[number]>[];
        const sum = (list: typeof ins) => mine(list).reduce((n, x) => n + x.unblinded().value(), 0n);
        const ownInputs = ins.filter(Boolean).length;
        seen.set(t.txid().toString(), {
            txid: t.txid().toString(), height, time, net: sum(outs) - sum(ins), fee: t.fee(),
            ours: ownInputs === 0 ? "none" : ownInputs === ins.length ? "all" : "some",
            explicit: [...mine(ins), ...mine(outs)].some(x => x.unblinded().isExplicit()),
            spent: ins.filter(Boolean).map(x => key(x!.outpoint())), issued: /issuance/.test(t.txType()),
        });
    }
    // what the wallet holds of the asset now, in blocks: its outputs in blocks that no transaction in a block has spent
    const spent = new Set([...seen.values()].flatMap(x => x.spent));
    const unspent = wollet.txos().filter(o => o.height() !== undefined && !spent.has(key(o.outpoint())) && o.unblinded().asset().toString() === s.assetId)
        .reduce((n, o) => n + o.unblinded().value(), 0n);
    const own = new Set(wollet.txos().map(o => o.scriptPubkey().toString()));
    return { seen, unspent, own, tip: wollet.tip().height(), waiting };
}

async function read(req: ReadRequest) {
    const s = setup(req), hosts = s.urls.map(host);
    const genesis = await ofBoth(s.urls, "the network's first block", async u => (await esplora(u, "/block-height/0")).trim().slice(0, 32));
    if (`bip122:${genesis}` !== s.chain) throw new AdapterError("request-invalid", `the endpoint is on bip122:${genesis}, the grant on ${s.chain}`);

    // each server's history on its own; what one has and the other has not is asked again, as one can be a moment behind
    let scans = await Promise.all(s.urls.map(u => scan(s, u)));
    const differ = () => {
        if (scans.length < 2) return [];
        const [a, b] = scans, out: string[] = [];
        for (const [x, y, hx] of [[a, b, hosts[0]], [b, a, hosts[1]]] as const)
            for (const t of x.seen.values()) { const o = y.seen.get(t.txid); if (!o) out.push(`${hx} has ${t.txid}, the other has not`); else if (o.height !== t.height || o.time !== t.time) out.push(`they put ${t.txid} in different blocks`); }
        return [...new Set(out)];
    };
    for (const wait of [3, 10]) {
        if (!differ().length) break;
        await new Promise(r => setTimeout(r, wait * 1000));
        scans = await Promise.all(s.urls.map(u => scan(s, u)));
    }
    const gap = differ();
    if (gap.length) throw new AdapterError("endpoint-failed", `${hosts.join(" and ")} do not give the same history of the wallet (${gap.slice(0, 3).join("; ")}): one of them is wrong or behind, and nothing says which. Read again, or with another`);

    const [a] = scans, b = scans[1];
    const precision = s.assetId === s.policy ? 8 : await ofBoth(s.urls, "the asset's precision", async u => {
        const meta = JSON.parse(await esplora(u, `/asset/${s.assetId}`)) as { precision?: number };
        return typeof meta.precision === "number" ? meta.precision : null;
    });
    const given = (req.settings?.precision ?? undefined) as number | undefined;
    if (given !== undefined && !(Number.isInteger(given) && given >= 0 && given <= 8)) throw new AdapterError("request-invalid", "the precision setting is a whole number from 0 to 8");
    if (given !== undefined && precision !== null && given !== precision) throw new AdapterError("request-invalid", `the precision setting says ${given}, and Liquid's asset registry ${precision}`);
    const places = precision ?? given ?? 0, u = (n: bigint) => units(n, places);
    // the period, no later than the servers' present, narrowed by the blocks asked for (positions)
    const tipTime = Number(await ofBoth(s.urls, "the latest block's time", async url => (JSON.parse(await esplora(url, `/block/${(await esplora(url, `/block-height/${Math.min(...scans.map(x => x.tip))}`)).trim()}`)) as { timestamp: number }).timestamp));
    const from = Date.parse(req.period.from), until = Math.min(Date.parse(req.period.until), (tipTime + 1) * 1000);
    const lo = req.positions?.first !== undefined ? Number(req.positions.first) : -Infinity, hi = req.positions?.last !== undefined ? Number(req.positions.last) : Infinity;
    const notes: string[] = [], problems: string[] = [];
    if (precision === null) notes.push(given === undefined ? "the asset is not in Liquid's asset registry, which keeps each asset's precision: its amounts are in its own units, as issued" : `the asset is not in Liquid's asset registry: its precision, ${given}, is the request's`);
    const waiting = Math.max(...scans.map(x => x.waiting));
    if (waiting) notes.push(`${waiting} of the wallet's transactions are not in a block yet: they are left out until they are`);

    // the transactions that moved the asset or that the wallet paid a fee on, in the network's order: by block, and within a block
    // as the block lists them
    const moved = [...a.seen.values()].filter(t => t.net !== 0n || (t.ours === "all" && t.fee > 0n && (s.assetId === s.policy || req.fees)));
    const inBlock = new Map<number, string[]>();
    for (const h of new Set(moved.map(t => t.height))) if (moved.filter(t => t.height === h).length > 1)
        inBlock.set(h, await ofBoth(s.urls, `the order of block ${h}`, async url => JSON.parse(await esplora(url, `/block/${(await esplora(url, `/block-height/${h}`)).trim()}/txids`)) as string[]));
    const place = (t: Seen) => inBlock.get(t.height)?.indexOf(t.txid) ?? 0;
    moved.sort((x, y) => x.height - y.height || place(x) - place(y));

    const movements: Movement[] = [], fees: NetworkFee[] = [];
    let running = 0n, opening: bigint | undefined, closing: bigint | undefined, first: number | undefined, last: number | undefined;
    for (const t of moved) {
        const at = t.time * 1000, time = isoSecond(t.time), inside = at >= from && at < until && t.height >= lo && t.height <= hi;
        if (opening === undefined && at >= from && t.height >= lo) opening = running;
        if (closing === undefined && (at >= until || t.height > hi)) closing = running;
        // a fee the wallet paid alone is its own; one it shared with others' inputs (a swap) stays in what it paid or received
        const fee = t.ours === "all" ? t.fee : 0n;
        if (t.ours === "some" && inside) notes.push(`${t.txid} was made with inputs of others too (a swap or a payjoin): its fee is not separated from the amount`);
        const reads = (amount: (x: Seen) => bigint, what: string): Read[] => scans.map((x, i) => ({ what, how: "opened with the wallet's blinding key", amount: u(amount(x.seen.get(t.txid)!)), source: hosts[i] }));
        const policyFee = s.assetId === s.policy ? fee : 0n;
        const amount = t.net + policyFee;
        const row = async (movement: Movement["movement"], value: bigint, r: Read[]) => {
            running += value;
            if (!inside) return;
            movements.push({ version: "movement/2", network: s.chain, rail: "liquid", family: "view", account: s.g.account!, asset: s.asset, time_utc: time,
                block: String(t.height), transaction: t.txid, movement, visibility: t.explicit || movement === "fee" ? "public" : "private",
                party: movement === "fee" || movement === "funded" ? "" : await party(s, a.own, t.txid, value > 0n, notes), amount: u(value), balance_after: u(running), matched: "-", grant: s.g.id, reads: r, checks: checkReads(r, "one endpoint was given") });
            first = Math.min(first ?? t.height, t.height); last = Math.max(last ?? 0, t.height);
        };
        // the asset issued by the wallet itself is money that comes from nowhere: funded
        if (amount !== 0n) await row(amount > 0n ? (t.issued && t.ours === "all" ? "funded" : "received") : "paid", amount, reads(x => x.net + (s.assetId === s.policy && x.ours === "all" ? x.fee : 0n), amount > 0n ? "the wallet's outputs less its inputs in the transaction" : "the wallet's inputs less its change in the transaction"));
        if (policyFee) await row("fee", -policyFee, reads(x => -x.fee, "the transaction's fee, which is public"));
        else if (fee && inside && req.fees) fees.push({ time_utc: time, transaction: t.txid, asset: `${s.chain}/elip144:${s.policy}`, amount: units(fee, 8) });
    }
    opening ??= running; closing ??= running;

    // the tie-out: the movements add up to what the wallet's unspent outputs hold, at the other server where there are two
    const tie = b ?? a, tieHost = hosts[b ? 1 : 0];
    if (running !== tie.unspent) problems.push(`NOT SEEN IN THE BALANCE: the wallet's movements of the asset add up to ${u(running)}, and its unspent outputs at ${tieHost} hold ${u(tie.unspent)}`);
    else if (closing !== running) notes.push("the tie-out with the wallet's unspent outputs is made now, after the period, with the movements since in it");
    if (!b && running === tie.unspent) for (const m of movements) if (m.reads.length < 2 && m.movement !== "fee") {
        m.reads.push({ what: `the wallet's unspent outputs of the asset now, ${u(tie.unspent)}, which the movements add up to`, how: "every output the blinding key opens, less those spent", amount: m.amount, source: tieHost, of: "total" });
        m.checks = checkReads(m.reads);
    }
    if (!s.scanTo) notes.push(`the wallet's addresses were looked for 20 unused addresses ahead (the gap limit): a payment to an address further on is not found (the setting scan_to looks further)`);
    if (!b) notes.push(`the wallet's history is ${hosts[0]}'s word alone: give a second server, of another operator, to read it twice`);
    const balances: Balance[] = [{ account: s.g.account!, asset: s.asset, opening: u(opening), closing: u(closing) }];
    return { movements, balances, covered: { from: req.period.from, until: until < Date.parse(req.period.until) ? isoSecond(tipTime + 1) : req.period.until, ...(first !== undefined ? { first: String(first), last: String(last) } : {}) }, notes, problems, ...(req.fees ? { fees } : {}) };
}

/** Whom a payment was with, as the transaction shows it in public: for money in, the first input not the wallet's; for money out,
    every output not the wallet's that is no fee, which a payment to several names all of (what each got is blinded to its own
    recipient, and the wallet's key does not open it: the amount is their sum). An address, without its blinding key. */
async function party(s: Setup, own: Set<string>, txid: string, incoming: boolean, notes: string[]): Promise<string> {
    type Out = { scriptpubkey: string; scriptpubkey_address?: string; scriptpubkey_type?: string };
    const tx = await ofBoth(s.urls, `transaction ${txid}`, async u => JSON.parse(await esplora(u, `/tx/${txid}`)) as { vin: { prevout?: Out | null; is_pegin?: boolean }[]; vout: Out[] },
        (x, y) => JSON.stringify([x.vin.map(i => i.prevout?.scriptpubkey), x.vout.map(o => o.scriptpubkey)]) === JSON.stringify([y.vin.map(i => i.prevout?.scriptpubkey), y.vout.map(o => o.scriptpubkey)]));
    if (incoming) {
        if (tx.vin.some(i => i.is_pegin)) return "peg-in from Bitcoin";
        return tx.vin.map(i => i.prevout).find(o => o && !own.has(o.scriptpubkey))?.scriptpubkey_address ?? "";
    }
    const payees = [...new Set(tx.vout.filter(o => o.scriptpubkey && o.scriptpubkey_type !== "fee" && !own.has(o.scriptpubkey)).map(o => o.scriptpubkey_address ?? o.scriptpubkey))];
    if (payees.length > 1) notes.push(`${txid} paid ${payees.length} outputs not the wallet's (${payees.join(", ")}): the amount booked is their sum; what each got is not readable with the wallet's key`);
    return payees.join(" + ");
}

async function check(req: ReadRequest) {
    setup(req);
    return { live: true, until: null, how: "a CT descriptor cannot be withdrawn: it reads every payment to the wallet's addresses, past and to come, for as long as the wallet is used (a new wallet stops what comes next)" };
}

await serve(new URL("../adapter.json", import.meta.url), { read, check });
