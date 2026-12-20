/* The Stellar confidential token adapter (spec/adapter.md): a grant and a period in, movements and balances out.
   The grant names the confidential token(s) in its assets (stellar:<network>/ctoken:<contract>) and, for the viewing
   key, the account; an auditor-key grant without an account reads every account on the token bound to the key's
   auditor id. Each account is replayed from its registration, or from the first event the key can read where that is
   later (Stellar RPC keeps days; an archive endpoint keeps more), then its movements in the period are returned. */
import { AdapterError, add, isoSecond, materialText, seconds, serve, type Balance, type Covered, type Line, type ReadRequest, type ConfirmRequest, type Proof } from "../../core/adapter.js";
import { cut } from "../../core/ledger.js";
import type { Movement } from "../../core/spec.js";
import { confirmedBy, connect, readStellar, simulate, tokenEvents, tokenSetting } from "./read.js";
import { prove, readProven, readProvenBalances, type ProvenRequest } from "./proof.js";

const NETWORKS: Record<string, "testnet" | "pubnet"> = { "stellar:testnet": "testnet", "stellar:pubnet": "pubnet" };

const NO_TOKEN = "name the confidential token in the grant's assets, as stellar:<network>/ctoken:<contract>";
const tokensOf = (assets: string[]) => assets.map(a => /\/ctoken:(C[A-Z2-7]{55})$/.exec(a)?.[1] ?? fail(`${a} is not a confidential token (stellar:<network>/ctoken:<contract>)`));
const netOf = (id: string) => NETWORKS[id.split(/[:/]/).slice(0, 2).join(":")] ?? (() => { throw new AdapterError("method-unsupported", "this adapter reads stellar:testnet and stellar:pubnet"); })();
/** An endpoint, and the span of ledgers it keeps. It drops its oldest as new ones close: a read starts a few minutes inside what it
    keeps, so that the window does not move out from under it. */
async function opened(url: string) {
    const server = connect(url), health = await server.getHealth().catch(() => { throw new AdapterError("endpoint-failed", `${host(url)} did not answer getHealth`); });
    const timeOf = async (n: number) => {
        const l = (await server.getLedgers({ startLedger: n, pagination: { limit: 1 } })).ledgers[0];
        if (l?.sequence !== n) throw new AdapterError("endpoint-failed", `${host(url)} does not have ledger ${n}`);
        return isoSecond(Number(l.ledgerCloseTime));
    };
    const oldest = health.oldestLedger + 60;
    return { server, oldest, fromTime: await timeOf(oldest), tip: await timeOf(health.latestLedger) };
}
const decimalsOf = async (server: Awaited<ReturnType<typeof opened>>["server"], token: string, source: string, net: "testnet" | "pubnet") =>
    Number(await simulate(server, String(await tokenSetting(server, token, "UnderlyingAsset")), "decimals", [], source, net));
/** In the ledgers' order; within one transaction, money out before money in. */
const inOrder = (x: Movement, y: Movement) => Number(x.block) - Number(y.block) || (x.transaction === y.transaction ? Number(!x.amount.startsWith("-")) - Number(!y.amount.startsWith("-")) : 0);

async function read(req: ReadRequest) {
    const g = req.grant, auditor = g.method === "stellar-confidential-auditor-key";
    const net = netOf(g.account ?? g.assets?.[0] ?? "");
    if (!g.assets?.length) fail(NO_TOKEN);
    const tokens = tokensOf(g.assets!);
    let key: bigint;
    try { key = BigInt(materialText(req)); } catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not one field element"); }

    confirmedBy(req.endpoints[0], req.endpoints[1]);
    const { server, oldest, fromTime, tip } = await opened(req.endpoints[0]);
    const movements: Movement[] = [], balances: Balance[] = [], notes: string[] = [], problems: string[] = [], reads: { token: string; account: string; r: Awaited<ReturnType<typeof readStellar>> }[] = [];
    const proof: Proof = {};
    for (const token of tokens) {
        // the accounts: the grant's, or every account the token's events name as holding a private balance
        const accounts = g.account ? [g.account.split(":")[2]] : [...new Set((await tokenEvents(server, token, oldest)).flatMap(e =>
            e.type === "deposit" ? [e.topics[1]] : e.type === "transfer" ? e.topics.slice(0, 2) : ["register", "merge", "withdraw"].includes(e.type) ? [e.topics[0]] : []))];
        if (!g.account) notes.push(`${token}: ${accounts.length} accounts moved since ${fromTime}, the oldest the endpoint keeps; one that has not moved since then is not seen`);
        if (!accounts.length) continue;
        const decimals = await decimalsOf(server, token, accounts[0], net);
        for (const account of accounts) {
            let r;
            try {
                r = await readStellar({ grant: g, rpc: req.endpoints[0], rpc2: req.endpoints[1], network: net, token, account, fromLedger: oldest, fromTime, decimals,
                    ...(auditor ? { auditorKey: key } : { viewingKey: key }) });
            } catch (e) {
                // reading every account on the token: one bound to another auditor id is not this key's to read
                if (!g.account && e instanceof AdapterError && e.code === "material-refused") { notes.push(`${account} is bound to another auditor: not read`); continue; }
                if (!g.account && e instanceof AdapterError && e.code === "method-unsupported") { problems.push(`${account} could not be read: ${e.message}`); continue; }
                throw e;
            }
            reads.push({ token, account, r });
        }
    }
    // one span for all of them: from where the last of them begins, to where an auditor's key was first rotated away
    const from = reads.map(x => x.r.from).filter(x => x !== null).sort().at(-1) ?? null, stopped = reads.map(x => x.r.stoppedAt).filter(x => x !== null).sort()[0];
    const asked = stopped && stopped < isoSecond(seconds(req.period.until)) ? { ...req, period: { ...req.period, until: stopped > isoSecond(seconds(req.period.from)) ? stopped : req.period.from } } : req;
    let covered: Covered = { from: req.period.from, until: isoSecond(Math.max(seconds(asked.period.from), Math.min(seconds(asked.period.until), seconds(tip) + 1))) };
    for (const { token, account, r } of reads) {
        const c = cut(r.movements, asked, { account: `stellar:${net}:${account}`, asset: `stellar:${net}/ctoken:${token}`, start: r.opening, tip, from });
        covered = c.covered;
        add(movements, c.movements);
        add(balances, c.balances);
        if (req.prove) proof[token] = await prove(r, { url: req.endpoints[0], token, account, key, auditor, from: seconds(covered.from), until: seconds(covered.until), payments: req.prove === "movements" }, notes);
        if (!c.balances.length) notes.push(`${account}: its balance is not known: its registration is before what this key can read here, and no payment out after a merge has shown it since`);
    }
    movements.sort(inOrder);
    if (asked !== req) covered = { ...covered, stopped: "the auditor key was rotated away: what came after is encrypted to the next key" };
    return { movements, balances, covered, notes, problems, ...(Object.keys(proof).length ? { proof } : {}) };
}

/** A read of one account again, by the proof it left and with no key (proof.ts). */
async function confirm(req: ConfirmRequest) {
    confirmedBy(req.endpoints[0], req.endpoints[1]);
    const net = netOf(req.account), account = req.account.split(":")[2], tokens = tokensOf(req.assets ?? fail(NO_TOKEN)), { server, oldest, fromTime, tip } = await opened(req.endpoints[0]);
    const movements: Movement[] = [], balances: Balance[] = [], summary: Line[] = [];
    let covered: Covered | undefined;
    for (const token of tokens) {
        const o: ProvenRequest = { grant: req.grant, network: net, token, account, url: req.endpoints[0], decimals: await decimalsOf(server, token, account, net), period: req.period, auditor: req.method === "stellar-confidential-auditor-key", oldest, fromTime, tip, proof: req.proof };
        if (req.shows !== "movements") { const r = await readProvenBalances(o); summary.push(r.line); if (!covered || r.covered.from > covered.from) covered = r.covered; continue; }
        const r = await readProven(o);
        add(movements, r.movements);
        add(balances, r.balances);
        if (!covered || r.covered.from > covered.from) covered = r.covered;
    }
    return req.shows !== "movements" ? { summary, covered: covered! } : { movements: movements.sort(inOrder), balances, covered: covered! };
}

function fail(message: string): never { throw new AdapterError("request-invalid", message); }
const host = (u: string) => { try { return new URL(u).host; } catch { return "the endpoint"; } };

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, confirm });
