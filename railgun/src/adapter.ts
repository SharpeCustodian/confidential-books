/* The Railgun adapter (spec/adapter.md): an account's private balance in Railgun's shielded pool, read with the wallet's
   shareable viewing key (railgun-viewing-key), which decrypts every note it sends or receives and can spend nothing.

   The grant names the account, railgun:<chain id>:<0zk address>, and the token in its assets, railgun:<chain id>/erc20:
   <token>. The material is the shareable viewing key; it must open the grant's own 0zk address. The wallet is read from
   the pool's deployment (Railgun's own network configuration gives it) to the present, and the period is cut from that.
   How each amount is read: read.ts. Endpoints: the first feeds Railgun's engine, the second (if given) reads the public
   token transfers. */
import { getAddress } from "ethers";
import { AdapterError, materialText, reason, serve, type ReadRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { finalAt } from "../../core/evm.js";
import { syncLogs } from "../../core/history.js";
import { cut } from "../../core/ledger.js";
import { units } from "../../core/spec.js";
import { NETWORK_CONFIG, type NetworkName } from "./engine.js";
import { poolLogs, readRailgun } from "./read.js";

function networkOn(chainId: number): NetworkName {
    return (Object.keys(NETWORK_CONFIG) as NetworkName[]).find(n => NETWORK_CONFIG[n].chain.type === 0 && NETWORK_CONFIG[n].chain.id === chainId) ?? (() => { throw new AdapterError("method-unsupported", `Railgun does not run on chain ${chainId}`); })();
}

async function read(req: ReadRequest) {
    const g = req.grant;
    const m = g.account ? /^railgun:(\d+):(0zk[0-9a-z]+)$/.exec(g.account) : null;
    if (!m) throw new AdapterError("request-invalid", "the grant names the account as railgun:<chain id>:<0zk address>");
    const chainId = Number(m[1]), network = networkOn(chainId);
    const t = g.assets?.length === 1 ? new RegExp(`^railgun:${chainId}/erc20:(0x[0-9a-fA-F]{40})$`).exec(g.assets[0]) : null;
    if (!t) throw new AdapterError("request-invalid", `name the token in the grant's assets, as railgun:${chainId}/erc20:<token>`);
    const asset = g.assets![0], viewingKey = materialText(req);

    // the time the read reaches is taken before the pool is scanned, so that it is never overstated
    const both = await endpoints(req, chainId), last = await both[0].getBlockNumber(), tip = await both[0].timeOf(last);
    const r = await readRailgun({ grant: g.id, network, endpoints: both, url: req.endpoints[0], viewingKey, address: m[2], token: getAddress(t[1]), asset, last, state: req.state })
        .catch(e => { throw e instanceof AdapterError ? e : new AdapterError("endpoint-failed", reason(e)); });
    const notes = r.made === r.held ? [] : [`the movements add up to ${r.made}, and the unspent notes hold ${r.held}: the movements without a second read say so`];
    const c = cut(r.movements, req, { asset, start: units(0n, r.decimals), tip });
    return { ...c, covered: { ...c.covered, ...await finalAt(both[0], last) }, notes };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, async receive(req) {
    return { to: req.grant.account!.split(":")[2], carry: { in: "note", value: req.reference, how: "Pay from a Railgun private balance, the note as the payment's memo. It is encrypted to the two of you." } };
}, async sync(req) {
    const chainId = Number(req.network.split(":")[1]), [a] = await endpoints(req, chainId);
    return syncLogs(a, { ...poolLogs(networkOn(chainId)), state: req.state });
} });
