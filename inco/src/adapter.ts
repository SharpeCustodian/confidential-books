/* The Inco adapter (spec/adapter.md): Inco's confidential tokens on Base (cTokens: ERC-7984 wrappers of ERC-20s,
   encrypted by Inco Lightning), read through a session voucher the owner granted to the reader (inco-ctoken-session).

   The grant names the account, the cToken in its assets (eip155:<chain>/erc7984:<cToken>) and its reader. The material
   is one JSON file: the reader's own key (it signs decryption requests and holds nothing) and the owner's voucher,
   {"key": "0x…", "voucher": <AllowanceVoucherWithSig>}. Before anything is decrypted the voucher is checked against
   the chain: it must be the account's, through Inco's cToken session verifier (a voucher through Inco's default
   verifier would open every encrypted value the owner has, and is refused), and for this reader; it must not have
   expired, it must name this token, and the owner must not have revoked it (one transaction revokes every voucher the
   owner has issued). Endpoints: the first reads the transfers, the second (if given) the balances. */
import { decodeAbiParameters, getAddress, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Lightning } from "@inco/lightning-js/lite";
import { AdapterError, isoSecond, materialText, serve, type ConfirmRequest, type ReadRequest } from "../../core/adapter.js";
import { endpoints, type Evm } from "../../core/endpoint.js";
import { blocksFor } from "../../core/evm.js";
import { byProof, proofOf, type Values } from "./proof.js";
import { CTOKEN, byVoucher, codec, readBalances, readInco } from "./read.js";

/** Inco's cToken session verifier: it allows only the factory's cTokens, and only the ERC-20s a voucher names. */
export const CTOKEN_VERIFIER = "0x8D762303c41F822D3f38f8CE0f0fD1855d602c2A";
/** Inco's executor names its verifier, which holds each owner's active voucher session. */
const VERIFIER = codec(parseAbi(["function incoVerifier() view returns (address)", "function getActiveVouchersSessionNonce(address account) view returns (bytes32)"]));
type Voucher = { sharer: Hex; voucher: { sessionNonce: Hex; verifyingContract: Hex; callFunction: Hex; sharerArgData: Hex; warning: string }; voucherSignature: Hex };

/** The chain an account is on, with Inco's client for it, and the one cToken asked for. */
function whereOf(account: string, assets: string[] | undefined) {
    const [, chainRef, owner] = account.split(":"), chainId = Number(chainRef);
    if (chainId !== 8453 && chainId !== 84532) throw new AdapterError("method-unsupported", `Inco's cTokens run on Base (eip155:8453) and Base Sepolia (eip155:84532), not eip155:${chainRef}`);
    const m = assets?.length === 1 ? new RegExp(`^eip155:${chainId}/erc7984:(0x[0-9a-fA-F]{40})$`).exec(assets[0]) : null;
    if (!m) throw new AdapterError("request-invalid", `name the cToken in the grant's assets, as eip155:${chainId}/erc7984:<cToken>`);
    return { chainId, owner: getAddress(owner), cToken: getAddress(m[1]) };
}
const clientFor = (chainId: number, url: string) => { const o = { hostChainRpcUrls: [url] } as never; return chainId === 8453 ? Lightning.baseMainnet(o) : Lightning.baseSepoliaTestnet(o); };
const underlyingOf = async (a: Evm, cToken: string): Promise<Hex> => await a.ask<Hex>(CTOKEN, cToken, "underlying") ?? (() => { throw new AdapterError("request-invalid", `${cToken} is not an Inco cToken (it names no underlying token)`); })();

async function read(req: ReadRequest) {
    const g = req.grant;
    if (!g.account) throw new AdapterError("request-invalid", "the grant names the account it reads");
    const { chainId, owner, cToken } = whereOf(g.account, g.assets);
    if (!g.reader) throw new AdapterError("request-invalid", "the grant names its reader: the address the voucher was granted to");
    const reader = getAddress(g.reader.split(":")[2]);

    // the material: the reader's key and the owner's voucher, and nothing more
    let key: Hex, voucher: Voucher;
    try {
        ({ key, voucher } = JSON.parse(materialText(req)) as { key: Hex; voucher: Voucher }); privateKeyToAccount(key);
        const { sharer, voucher: v } = voucher; getAddress(sharer); getAddress(v.verifyingContract);
        if (![v.sessionNonce, v.sharerArgData].every(x => /^0x[0-9a-fA-F]*$/.test(x))) throw new Error();
    }
    catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not {\"key\": <the reader's key>, \"voucher\": <the owner's voucher>}"); }
    const refuse = (why: string) => { throw new AdapterError("material-refused", why); };
    if (privateKeyToAccount(key).address !== reader) refuse("the key is not the grant's reader's");
    if (getAddress(voucher.sharer) !== owner) refuse("the voucher is not the account's");
    if (getAddress(voucher.voucher.verifyingContract) !== CTOKEN_VERIFIER)
        refuse("the voucher is not through Inco's cToken session verifier: a voucher through any other would open more than this token");
    let scope: { decrypter: Hex; expiresAt: bigint; erc20Tokens: readonly Hex[] };
    try { scope = decodeAbiParameters([{ type: "tuple", components: [{ name: "decrypter", type: "address" }, { name: "expiresAt", type: "uint256" }, { name: "erc20Tokens", type: "address[]" }] }], voucher.voucher.sharerArgData)[0]; }
    catch { return refuse("the voucher's scope cannot be read"); }
    if (getAddress(scope.decrypter) !== reader) refuse("the voucher was granted to another reader");

    // the voucher against the chain: live, unexpired, and for this token
    const both = await endpoints(req, chainId), [a] = both, inco = await clientFor(chainId, req.endpoints[0]);
    const verifier = await a.ask<Hex>(VERIFIER, inco.executorAddress, "incoVerifier");
    const active = verifier && await a.ask<Hex>(VERIFIER, verifier, "getActiveVouchersSessionNonce", [owner]);
    if (!active) throw new AdapterError("endpoint-failed", "Inco's contracts gave no voucher session for the account");
    if (active.toLowerCase() !== voucher.voucher.sessionNonce.toLowerCase()) throw new AdapterError("access-refused", "the account has revoked this voucher (every voucher it issued before its latest session)");
    const latest = await a.getBlockNumber(), now = (await a.getBlock(latest))?.timestamp ?? Math.floor(Date.now() / 1000);
    if (Number(scope.expiresAt) <= now) throw new AdapterError("access-refused", `the voucher expired at ${isoSecond(Number(scope.expiresAt))}`);
    const underlying = await underlyingOf(a, cToken);
    if (!scope.erc20Tokens.some(t => getAddress(t) === getAddress(underlying))) throw new AdapterError("access-refused", "the voucher does not name this cToken's token");

    const span = await blocksFor(req, a), values: Values = {};
    if (span.first > span.last) return { movements: [], balances: [], covered: span.covered };
    const r = await readInco({ grant: g.id, network: `eip155:${chainId}`, asset: g.assets![0], endpoints: both, cToken, underlying, owner, first: span.first, last: span.last,
        service: byVoucher({ inco, readerKey: key, voucher, underlying, values }), how: "by Inco's covalidators through the voucher" });
    const shown = req.prove === "movements" ? values : Object.fromEntries(r.ends.map(h => h.toLowerCase()).filter(h => values[h]).map(h => [h, values[h]]));
    return { movements: r.movements, balances: r.balances, covered: span.covered, notes: r.notes, ...(req.prove ? { proof: proofOf(await a.getBlockNumber(), shown) } : {}) };
}

/** The same read by the proof it left: no voucher, and Inco's covalidators are not asked (proof.ts). */
async function confirm(req: ConfirmRequest) {
    const { chainId, owner, cToken } = whereOf(req.account, req.assets), both = await endpoints(req, chainId), [a] = both, span = await blocksFor(req, a);
    const { first, last, covered } = span, less = req.shows !== "movements";
    if (first > last) return less ? { summary: [], covered } : { movements: [], balances: [], covered };
    const o = { grant: req.grant, network: `eip155:${chainId}`, asset: req.assets![0], endpoints: both, cToken, underlying: await underlyingOf(a, cToken), owner, first, last,
        service: await byProof(req.proof, a, (await clientFor(chainId, req.endpoints[0])).executorAddress, last), how: "by Inco's covalidators, whose signatures the proof carries" };
    if (less) { const { line, notes } = await readBalances(o); return { summary: [line], covered, notes }; }
    const r = await readInco(o);
    return { movements: r.movements, balances: r.balances, covered, notes: r.notes };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, confirm });
