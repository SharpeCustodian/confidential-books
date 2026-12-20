/* The Hinkal adapter (spec/adapter.md): an account's private balance in Hinkal's shielded pool, read with the account's
   exported nullifying key (hinkal-nullifying-key), which opens its notes and cannot spend.

   The grant names the account (its public address, its Hinkal identity) and the token in its assets, as the pool holds
   it: eip155:<chain>/hinkal:<pool>/<ERC-20>. The material is the nullifying key. The key alone decides which notes are
   read and nothing on the chain says whose it is, so the grant carries the account's signed statement (spec/grant.md),
   checked before anything is read. How each amount is read: read.ts. Endpoints: the first reads the pool's events, the
   second (if given) the public token transfers, and what the pool's contract says. The pool is replayed from its deployment: give a state folder, and only
   what is new is fetched after the first read. */
import { getAddress, hashMessage, verifyMessage } from "ethers";
import { AdapterError, materialText, reason, serve, type ReadRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { checkStatement } from "../../core/evm.js";
import { cut } from "../../core/ledger.js";
import { units } from "../../core/spec.js";
import { syncLogs } from "../../core/history.js";
import { poolLogs, poolOf, readHinkal } from "./read.js";

async function read(req: ReadRequest) {
    const g = req.grant, [, chainRef, account] = g.account!.split(":");
    const chainId = Number(chainRef), pool = poolOf(chainId);
    const m = g.assets?.length === 1 ? /^eip155:(\d+)\/hinkal:(0x[0-9a-fA-F]{40})\/(0x[0-9a-fA-F]{40})$/.exec(g.assets[0]) : null;
    if (!m || Number(m[1]) !== chainId || getAddress(m[2]) !== pool)
        throw new AdapterError("request-invalid", `name the token in the grant's assets as Hinkal's pool holds it: eip155:${chainId}/hinkal:${pool}/<ERC-20>`);
    const asset = g.assets![0], nullifyingKey = materialText(req);
    if (!/^(\d+|0x[0-9a-fA-F]+)$/.test(nullifyingKey)) throw new AdapterError("material-refused", "the material is not a Hinkal nullifying key");

    const both = await endpoints(req, chainId);
    await checkStatement(g, { verifyMessage, hashMessage, call: tx => both[0].call(tx) });
    const r = await readHinkal({ grant: g.id, endpoints: both, chainId, account, asset, token: m[3], nullifyingKey, state: req.state })
        .catch(e => { throw e instanceof AdapterError ? e : new AdapterError("endpoint-failed", reason(e)); });
    const none = r.movements.length ? [] : ["this key opens none of the pool's notes of this token: it never held any"];
    const c = cut(r.movements, req, { asset, start: units(0n, r.decimals), tip: r.tip });
    return { ...c, covered: { ...c.covered, ...(r.final ? { final: r.final } : {}) }, notes: [...none, ...r.notes] };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, async sync(req) {
    const chainId = Number(req.network.split(":")[1]), [a] = await endpoints(req, chainId);
    return syncLogs(a, { ...poolLogs(a, chainId), state: req.state });
} });
