/* The MagicBlock adapter (spec/adapter.md). MagicBlock's private network answers only for the present, so this adapter
   WATCHES (action watch: it keeps a journal per account and token in its state folder), and READS from its journals
   (action read: the period, as far as the journals cover it). Both, and `check`, first ask Solana whether the grant's
   reader is still a member of the account's permission record: a reader removed reads nothing more. The grant names
   the owner (account), the token (assets, solana:<genesis>/token:<mint>) and the reader; the material is the reader's
   own Solana keypair file, which signs only its sign-in. */
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getMint } from "@solana/spl-token";
import { AdapterError, add, isoSecond, materialText, reason, serve, setting, type Balance, type ReadRequest } from "../../core/adapter.js";
import { units, type Movement } from "../../core/spec.js";
import { putWhole } from "../../core/whole.js";
import { isReader } from "./grant.js";
import { PRIVATE_NETWORK, Session, Watch, books, connect, vaultMoves, visibleTransfers, type Journal } from "./read.js";

const NETWORKS: Record<string, keyof typeof PRIVATE_NETWORK> = { "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "devnet", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "mainnet" };

/** What every action needs: the grant's parts, the reader's key (checked against the grant), the endpoints. */
async function setup(req: ReadRequest) {
    const g = req.grant;
    const network = (g.account ?? "").split(":").slice(0, 2).join(":"), net = NETWORKS[network];
    if (!net) throw new AdapterError("method-unsupported", `this adapter reads ${Object.keys(NETWORKS).join(" and ")}`);
    if (!g.account || !g.reader) throw new AdapterError("request-invalid", "the grant must name the account (the owner) and the reader");
    if (!g.assets?.length) throw new AdapterError("request-invalid", "name the token in the grant's assets, as solana:<genesis>/token:<mint>");
    const mints = g.assets.map(a => { const m = /^solana:[^/]+\/token:([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(a); if (!m) throw new AdapterError("request-invalid", `${a} is not a Solana token`); return new PublicKey(m[1]); });
    let reader: Keypair;
    try { reader = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(materialText(req)))); }
    catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not a Solana keypair file"); }
    if (reader.publicKey.toBase58() !== g.reader.split(":")[2]) throw new AdapterError("material-refused", "the material is not the grant's reader's key");
    const owner = new PublicKey(g.account.split(":")[2]);
    const base = connect(req.endpoints[0]);
    const genesis = (await base.getGenesisHash().catch(() => { throw new AdapterError("endpoint-failed", "the Solana endpoint did not answer"); })).slice(0, 32);
    if (`solana:${genesis}` !== network) throw new AdapterError("request-invalid", `the endpoint is on solana:${genesis}, the grant on ${network}`);
    const tee = setting(req, "private_network", PRIVATE_NETWORK[net]);
    return { g, network, mints, reader, owner, base, session: new Session(tee, reader) };
}

/** The reader must still be a member of the account's permission record, for every token, before anything is read. */
async function member(s: Awaited<ReturnType<typeof setup>>): Promise<void> {
    for (const mint of s.mints)
        if (!(await isReader(s.base, s.owner, mint, s.reader.publicKey).catch(e => { throw new AdapterError("endpoint-failed", `the Solana endpoint did not give the account's permission record: ${reason(e)}`); })))
            throw new AdapterError("access-refused", `the account's permission record for ${mint.toBase58()} does not name this reader with the read flags`);
}

async function check(req: ReadRequest) {
    const s = await setup(req);
    try { await member(s); return { live: true, until: null, how: "the account's permission record on Solana names the reader with the read flags" }; }
    catch (e) { if (e instanceof AdapterError && e.code === "access-refused") return { live: false, until: null, how: e.message }; throw e; }
}

const journalsIn = (state: string) => { mkdirSync(state, { recursive: true, mode: 0o700 }); return state; };

async function watch(req: ReadRequest) {
    const s = await setup(req);
    await member(s);
    const state = journalsIn(req.state ?? fail("watch keeps its journals in the state folder"));
    const until = req.settings.watch_until ? Date.parse(String(req.settings.watch_until)) : Infinity;
    const watches: Watch[] = [];
    for (const [i, mint] of s.mints.entries()) {
        const decimals = (await getMint(s.base, mint)).decimals, account = getAssociatedTokenAddressSync(mint, s.owner);
        const file = join(state, `${s.owner.toBase58()}-${mint.toBase58()}-${Date.now()}.json`);
        const w = new Watch(s.session, account, { network: s.network, account: s.g.account!, asset: s.g.assets![i], decimals }, j => putWhole(file, JSON.stringify(j, null, 2)));
        await w.start();
        watches.push(w);
        process.stderr.write(`watching ${s.g.assets![i]} for ${s.g.account}: journal ${file}\n`);
    }
    await new Promise<void>(done => {
        const stop = () => done();
        process.once("SIGINT", stop); process.once("SIGTERM", stop);
        const tick = setInterval(() => { if (Date.now() >= until || watches.every(w => w.ended)) { clearInterval(tick); done(); } }, 500);
    });
    for (const w of watches) await w.stop();
}

async function read(req: ReadRequest) {
    const s = await setup(req);
    await member(s);
    const state = journalsIn(req.state ?? fail("a read is built from the watch's journals: give its state folder"));
    const from = Date.parse(req.period.from), until = Date.parse(req.period.until);
    const movements: Movement[] = [], balances: Balance[] = [], notes: string[] = [];
    // what was watched of each token, and the one span in which all of them were: a read covers one, and gives nothing outside it
    const end = (j: Journal) => Date.parse(j.ended?.time ?? j.heartbeat);
    const watched = s.mints.map((mint, i) => {
        const asset = s.g.assets![i];
        const journals = readdirSync(state).filter(f => f.endsWith(".json")).map(f => JSON.parse(readFileSync(join(state, f), "utf8")) as Journal)
            .filter(j => j.version === "watch-journal/0" && j.account === s.g.account && j.asset === asset)
            .sort((a, b) => Date.parse(a.started.time) - Date.parse(b.started.time));
        // the watched stretch the period begins in (or the first after its start), joined with the journals that follow it
        // without a gap; the first gap ends the read, and says so
        let k = journals.findIndex(j => end(j) > from);
        if (k < 0 || Date.parse(journals[k].started.time) >= until)
            throw new AdapterError("period-unavailable", `nothing was watched between ${req.period.from} and ${req.period.until} for ${asset}`);
        const stretch = [journals[k]];
        while (k + 1 < journals.length && Date.parse(journals[k + 1].started.time) <= end(journals[k]) + 2_000 && end(journals[k]) < until) stretch.push(journals[++k]);
        return { mint, asset, stretch, starts: Date.parse(stretch[0].started.time), stops: end(stretch.at(-1)!) };
    });
    const startAt = Math.max(from, ...watched.map(w => w.starts)), stopAt = Math.min(until, ...watched.map(w => w.stops));
    if (startAt >= stopAt) throw new AdapterError("period-unavailable", `the grant's tokens were not all watched at one time between ${req.period.from} and ${req.period.until}: read each with a grant of its own`);
    let stopped: string | undefined, first: number | undefined, last: number | undefined;
    if (stopAt < until) {   // the watch ended first; where the period does, the watch may well go on
        const ends = watched.find(w => w.stops === stopAt)!, tail = ends.stretch.at(-1)!;
        if (tail.ended) stopped = `the watch of ${ends.asset} ended at ${tail.ended.time} (${tail.ended.why})`;
        else if (Date.now() - stopAt > 60_000) stopped = `the watch of ${ends.asset} went quiet after ${tail.heartbeat} and did not say why`;
    }
    for (const { mint, asset, stretch } of watched) {
        // the balance where the read begins, the steps inside it, and the balance where it ends
        const all = stretch.flatMap(j => j.steps);
        const inside = all.filter(x => Date.parse(x.time) >= startAt && Date.parse(x.time) < stopAt);
        const before = all.filter(x => Date.parse(x.time) < startAt).at(-1);
        const opening = BigInt(before?.after ?? stretch[0].started.amount), closing = BigInt(inside.at(-1)?.after ?? opening.toString());
        const decimals = stretch[0].decimals, startSlot = before?.slot ?? stretch[0].started.slot;
        const account = getAssociatedTokenAddressSync(mint, s.owner);
        const within = (t: string) => Date.parse(t) >= startAt && Date.parse(t) < stopAt;
        const seen = (await visibleTransfers(await s.session.connection(), account, startSlot)).filter(x => within(x.time));
        const vault = (await vaultMoves(s.base, s.owner, mint, Math.floor(startAt / 1000) - 180)).filter(v => within(v.time));
        add(movements, books({ grant: s.g, network: s.network, mint, decimals, owner: s.owner, from: { slot: startSlot },
            steps: inside.map(x => ({ slot: x.slot, time: x.time, before: BigInt(x.before), after: BigInt(x.after) })), seen, vault }));
        balances.push({ account: s.g.account!, asset, opening: units(opening, decimals), closing: units(closing, decimals) });
        first = Math.min(first ?? startSlot, startSlot); last = Math.max(last ?? 0, inside.at(-1)?.slot ?? startSlot);
        if (stretch.length > 1) notes.push(`${asset}: ${stretch.length} watches joined without a gap`);
    }
    movements.sort((x, y) => Date.parse(x.time_utc) - Date.parse(y.time_utc));
    const covered = { from: startAt > from ? isoSecond(startAt / 1000) : req.period.from, until: stopAt < until ? isoSecond(stopAt / 1000) : req.period.until, ...(first !== undefined ? { first: String(first), last: String(last) } : {}), ...(stopped ? { stopped } : {}) };
    return { movements, balances, covered, notes };
}

function fail(message: string): never { throw new AdapterError("request-invalid", message); }

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, watch, check });
