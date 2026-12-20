/* The Fhenix CoFHE adapter (spec/adapter.md): a grant and a period in, movements and balances out. The grant names the
   confidential token(s) in its assets (eip155:<chain>/erc7984:<contract>). The material is the reader's ACP, serialized
   as @cofhe/sdk writes it: for the sharing method the share the grant's account gave the grant's reader, imported by
   the reader; for the observer method the observer's own permit. An observer grant without an account reads every
   account with a confidential transfer on the token in the period, up to the block the token named another observer. */
import { getAddress } from "ethers";
import * as chains from "@cofhe/sdk/chains";
import { AdapterError, add, isoSecond, materialText, serve, type Balance, type ConfirmRequest, type ReadRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { ZERO_HANDLE } from "../../core/erc7984.js";
import { blocksFor, endOf } from "../../core/evm.js";
import type { Movement } from "../../core/spec.js";
import { byProof, proofOf, type Values } from "./proof.js";
import { accountsActive, byAcp, observerUntil, readAccount, readBalances, type CofheChain } from "./read.js";

/** The chain the tokens are on, as CoFHE's SDK has it, and their contracts. */
function whereOf(assets: string[] | undefined) {
    if (!assets?.length) throw new AdapterError("request-invalid", "name the confidential token in the grant's assets, as eip155:<chain>/erc7984:<contract>");
    const chainId = Number(assets[0].split(/[:/]/)[1]), chain = (Object.values(chains) as unknown[]).find(c => (c as { id?: number })?.id === chainId) as CofheChain | undefined;
    if (!chain) throw new AdapterError("method-unsupported", `CoFHE does not run on eip155:${chainId}`);
    return { chain, chainId, network: `eip155:${chainId}`, tokens: assets.map(asset => {
        const m = /^eip155:(\d+)\/erc7984:(0x[0-9a-fA-F]{40})$/.exec(asset);
        if (!m || Number(m[1]) !== chainId) throw new AdapterError("request-invalid", `${asset} is not an ERC-7984 token on eip155:${chainId} (eip155:<chain>/erc7984:<contract>)`);
        return { asset, token: m[2] };
    }) };
}
/** In the blocks' order; within one transaction, money out before money in. */
const inOrder = (movements: Movement[]) => movements.sort((x, y) => Number(x.block) - Number(y.block)
    || (x.transaction === y.transaction ? Number(!x.amount.startsWith("-")) - Number(!y.amount.startsWith("-")) : 0));

async function read(req: ReadRequest) {
    const g = req.grant, observer = g.method === "fhenix-token-observer", { chain, chainId, network, tokens } = whereOf(g.assets);
    if (!g.reader) throw new AdapterError("request-invalid", "the grant must name its reader: the address the ACP was given to");
    const reader = getAddress(g.reader.split(":")[2]);

    // the material must be the grant's: a share from the grant's account to its reader, or the reader's own permit
    let acp: { type?: string; issuer?: string; recipient?: string; expiration?: number };
    try { acp = JSON.parse(materialText(req)); } catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not a serialized CoFHE ACP"); }
    if (observer) {
        if (acp.type !== "self" || !acp.issuer || getAddress(acp.issuer) !== reader)
            throw new AdapterError("material-refused", "the material is not the observer's own permit: an observer reads with a self ACP its own address signed");
    } else {
        const owner = g.account ? getAddress(g.account.split(":")[2]) : null;
        if (acp.type !== "recipient" || !acp.issuer || !acp.recipient || getAddress(acp.issuer) !== owner || getAddress(acp.recipient) !== reader)
            throw new AdapterError("material-refused", "the material is not the grant's share: it must be an imported ACP the grant's account gave the grant's reader");
    }
    if (acp.expiration && acp.expiration * 1000 < Date.now())
        throw new AdapterError("access-refused", `the ACP expired at ${isoSecond(acp.expiration)}`);
    const signed: Values = {}, asked = (signed?: Values) => byAcp(chain, req.endpoints[0], acp, g.method, signed);
    const both = await endpoints(req, chainId), [a] = both, opens = await asked(req.prove === "movements" ? signed : undefined), span = await blocksFor(req, a);
    const movements: Movement[] = [], balances: Balance[] = [], notes: string[] = [];
    // what an observer may read ends where a token named another: all its tokens' at once, as the read covers one span
    let last = span.last, stopped: string | undefined;
    if (observer && span.first <= span.last) for (const { token } of tokens) {
        const until = await observerUntil(a, token, reader, span.first, last);
        if (until === null) { stopped = `the token ${token} named this observer neither when the period began nor where the read would end`; last = span.first - 1; break; }
        if (until < last) { stopped = `the token ${token} named another observer at block ${until + 1}: what came after is not this observer's to read`; last = until; }
    }
    if (span.first <= last) for (const { asset, token } of tokens) {
        const accounts = g.account ? [g.account.split(":")[2]] : await accountsActive(a, token, span.first, last);
        for (const account of accounts) {
            const r = await readAccount({ grant: g.id, opens, endpoints: both, network, token, account, asset, first: span.first, last });
            add(movements, r.movements);
            add(balances, r.balances);
            add(notes, r.notes);
            // a proof of the balances alone: only those are asked for with a signature
            if (req.prove && req.prove !== "movements") await (await asked(signed)).service.open(r.ends.filter(h => h !== ZERO_HANDLE));
        }
    }
    const covered = !stopped ? span.covered : span.first <= last ? { ...span.covered, until: await endOf(a, last), last: String(last), stopped } : { from: span.covered.from, until: span.covered.from, stopped };
    return { movements: inOrder(movements), balances, covered, notes, ...(req.prove ? { proof: await proofOf(a, signed) } : {}) };
}

/** The same read by the proof it left: no ACP, and CoFHE's network is not asked (proof.ts). */
async function confirm(req: ConfirmRequest) {
    const { chainId, network, tokens } = whereOf(req.assets), both = await endpoints(req, chainId), [a] = both, { first, last, covered } = await blocksFor(req, a);
    const opens = { service: await byProof(req.proof, a, chainId, last), how: "by CoFHE's threshold network, whose signatures the proof carries" };
    const each = first > last ? [] : tokens.map(t => ({ ...t, grant: req.grant, opens, endpoints: both, network, account: req.account.split(":")[2], first, last }));
    if (req.shows !== "movements") { const ends = await Promise.all(each.map(readBalances)); return { summary: ends.map(e => e.line), covered, notes: ends.flatMap(e => e.notes) }; }
    const read = await Promise.all(each.map(readAccount));
    return { movements: inOrder(read.flatMap(r => r.movements)), balances: read.flatMap(r => r.balances), covered, notes: read.flatMap(r => r.notes) };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, confirm });
