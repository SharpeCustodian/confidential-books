/* The Tempo zone adapter (spec/adapter.md): a grant and a period in, movements and balances out. A zone is an EVM chain
   with its own chain id, so the grant names the account as eip155:<zone chain id>:<address>, the token in its assets
   (…/erc20:<token>), and the reader the account named with ZoneIdentity. The material is the reader's own key (a file
   holding it, or {"privateKey": …}), which signs only its sign-in; the endpoint is the zone's RPC. `tempo-public-account` reads an account
   on Tempo's public chain beside it, as anyone can: no reader and no key. */
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AdapterError, add, materialText, serve, setting, type Balance, type ReadRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { blocksFor } from "../../core/evm.js";
import type { Movement } from "../../core/spec.js";
import { balanceAt, readPublic, readZone, signIn } from "./read.js";

const PUBLIC = "tempo-public-account";

/** The chain, the account and the tokens a grant names. */
function whereOf(g: ReadRequest["grant"]) {
    if (!g.account) throw new AdapterError("request-invalid", "the grant must name the account");
    const [ns, id, address] = g.account.split(":"), chainId = Number(id);
    if (ns !== "eip155" || !Number.isSafeInteger(chainId)) throw new AdapterError("method-unsupported", "Tempo and its zones are EVM chains: the account is eip155:<chain id>:<address>");
    if (!g.assets?.length) throw new AdapterError("request-invalid", "name the token in the grant's assets, as eip155:<chain id>/erc20:<token>");
    const tokens = g.assets.map(a => { const m = new RegExp(`^eip155:${chainId}/erc20:(0x[0-9a-fA-F]{40})$`).exec(a); if (!m) throw new AdapterError("request-invalid", `${a} is not a token on eip155:${chainId}`); return getAddress(m[1]); });
    return { chainId, tokens, network: `eip155:${chainId}`, account: getAddress(address) };
}

async function signedIn(req: ReadRequest) {
    const g = req.grant, where = whereOf(g), zoneChainId = where.chainId;
    if (!g.reader) throw new AdapterError("request-invalid", "the grant must name the reader the account named");
    let key: Hex;
    try { const t = materialText(req); key = (t.startsWith("{") ? JSON.parse(t).privateKey : t) as Hex; privateKeyToAccount(key); }
    catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not a private key, nor a file holding one"); }
    if (privateKeyToAccount(key).address !== getAddress(g.reader.split(":")[2])) throw new AdapterError("material-refused", "the material is not the grant's reader's key");
    const [z, other] = await Promise.all(req.endpoints.slice(0, 2).map(rpc => signIn({ rpc, zoneChainId, tempoChainId: Number(setting(req, "tempo_chain")),
        ...(req.settings.zone_id !== undefined ? { zoneId: Number(req.settings.zone_id) } : {}), privateKey: key })));
    if (other) z.confirmedBy(other);
    const answered = Number(await z.send<string>("eth_chainId", []));
    if (answered !== zoneChainId) throw new AdapterError("request-invalid", `the endpoint is the zone eip155:${answered}, the grant names eip155:${zoneChainId}`);
    return { ...where, z };
}

/** The public chain, its events from one endpoint and the balances from the other. */
async function publicly(req: ReadRequest) {
    const where = whereOf(req.grant), [z, balances] = await endpoints(req, where.chainId);
    return { ...where, z, balances };
}

async function read(req: ReadRequest) {
    const g = req.grant, open = g.method === PUBLIC;
    const { z, balances: held, ...s } = open ? await publicly(req) : { ...await signedIn(req), balances: undefined };
    const span = await blocksFor(req, z), portals = open ? [setting<string | string[]>(req, "portal", [])].flat() : [];
    const movements: Movement[] = [], balances: Balance[] = [];
    if (span.first <= span.last) for (const [i, token] of s.tokens.entries()) {
        const one = { grant: g.id, z, token, account: s.account, asset: g.assets![i], network: s.network, first: span.first, last: span.last };
        const r = held ? await readPublic({ ...one, balances: held, portals }) : await readZone(one);
        add(movements, r.movements);
        balances.push({ account: g.account!, asset: g.assets![i], opening: r.opening, closing: r.closing });
    }
    movements.sort((x, y) => Number(x.block) - Number(y.block));
    return { movements, balances, covered: span.covered };
}

async function check(req: ReadRequest) {
    if (req.grant.method === PUBLIC) return { live: true, until: null, how: "the account is on Tempo's public chain, which anyone can read" };
    const s = await signedIn(req);
    const live = (await balanceAt(s.z, s.tokens[0], s.account, await s.z.getBlockNumber())) !== null;
    return { live, until: null, how: live ? "the zone shows the reader the account's balance" : "the zone shows the reader nothing of the account" };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, check, async receive(req) {
    return { to: getAddress(req.grant.account!.split(":")[2]), carry: { in: "note", value: req.reference,
        how: "Inside the zone, pay with transferWithMemo, the note as its memo. The zone shows the memo to the two of you and its operator." } };
} });
