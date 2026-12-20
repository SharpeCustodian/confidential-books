/* The Aztec adapter (spec/adapter.md): an Aztec account's private balance of a token (Aztec's standard Token contract),
   read with the account's privacy keys (aztec-privacy-keys): Aztec's own account export without the signing key, which
   discovers the account's notes and events and cannot spend.

   The grant names the account, aztec:<rollup version>:<address>, and the token in its assets, aztec:<rollup version>/
   token:<address>. The material is JSON: {"keys": <the four privacy secret keys>, "publicKeys": <the public signing and
   fallback keys>, "partialAddress": …}; it must rebuild the grant's own address. The endpoint is an Aztec node; with two, the whole
   read is made from each on its own, and both must give the same books. The account's whole history is read, and the period is cut from
   it. How each amount is read: read.ts. */
import { AdapterError, materialText, reason, serve, type ReadRequest } from "../../core/adapter.js";
import { cut } from "../../core/ledger.js";
import { units } from "../../core/spec.js";
import { readAztec, type PrivacyKeys } from "./read.js";

async function read(req: ReadRequest) {
    const g = req.grant;
    const m = g.account ? /^(aztec:\d+):(0x[0-9a-fA-F]{64})$/.exec(g.account) : null;
    if (!m) throw new AdapterError("request-invalid", "the grant names the account as aztec:<rollup version>:<address>");
    const t = g.assets?.length === 1 ? new RegExp(`^${m[1]}/token:(0x[0-9a-fA-F]{64})$`).exec(g.assets[0]) : null;
    if (!t) throw new AdapterError("request-invalid", `name the token in the grant's assets, as ${m[1]}/token:<address>`);
    let material: PrivacyKeys;
    try { material = JSON.parse(materialText(req)); if (!material.keys || !material.publicKeys || !material.partialAddress) throw new Error(); }
    catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not an account's privacy keys ({keys, publicKeys, partialAddress})"); }

    // all that is known of the account's notes is what a node gives: one that leaves a payment out is found out by the other only
    const from = async (node: string) => {
        const r = await readAztec({ ...material, grant: g.id, node, token: t[1], account: m[2] }).catch(e => { throw e instanceof AdapterError ? e : new AdapterError("endpoint-failed", reason(e)); });
        if (r.network !== m[1]) throw new AdapterError("method-unsupported", `the node serves ${r.network}, the grant's account is on ${m[1]}`);
        return r;
    };
    const [r, other] = await Promise.all([...new Set(req.endpoints.slice(0, 2))].map(from));
    if (other) agreed(r, other, [req.endpoints[0], req.endpoints[1]].map(u => new URL(u).host));
    const notes = r.tiesOut ? [] : [`the movements do not add up to the account's private balance (${r.balance}): every movement says so`];
    const c = cut(r.movements, req, { asset: g.assets![0], start: units(0n, r.decimals), tip: r.tip });
    return { ...c, covered: { ...c.covered, ...(r.final ? { final: r.final } : {}) }, notes };
}

type Books = Awaited<ReturnType<typeof readAztec>>;
/** Two reads, each from one node: the same books, as far as both nodes reach. The first becomes what both have. */
function agreed(a: Books, b: Books, hosts: string[]): void {
    const tip = Date.parse(a.tip) < Date.parse(b.tip) ? a.tip : b.tip, upTo = (r: Books) => r.movements.filter(x => Date.parse(x.time_utc) <= Date.parse(tip));
    const says = (r: Books) => JSON.stringify([r.decimals, upTo(r).map(x => [x.block, x.transaction, x.time_utc, x.movement, x.party, x.amount, x.balance_after])]);
    if (says(a) !== says(b)) throw new AdapterError("endpoint-failed", `${hosts.join(" and ")} do not give the same books (${upTo(a).length} movements, and ${upTo(b).length}): one of them is wrong or behind, and nothing says which. Read again, or with another`);
    const final = [a, b].filter(r => r.final).map(r => r.final!).sort()[0];
    Object.assign(a, { movements: upTo(a), tip, ...(final ? { final } : {}), tiesOut: a.tiesOut && b.tiesOut });
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read });
