/* The Zama adapter (spec/adapter.md): ERC-7984 confidential tokens (Zama's own, and the tokens of its confidential vaults),
   read as the account's named decryption delegate (zama-acl-delegation).

   The grant names the account, the token(s) in its assets (eip155:<chain>/erc7984:<contract>), and its reader: the
   delegate's address. The material is the delegate's key, which signs requests to read and holds no funds; the
   account's own key, which can spend, is refused. The owner names the delegate on Zama's ACL, per token and with an
   expiry, and removes it there: with no live delegation for a token, nothing is read (access-refused). Endpoints: the
   first reads the transfers, the second (if given) the balances.

   Decryption goes through Zama's relayer for the chains it serves (mainnet takes an API key, from the environment as
   ZAMA_RELAYER_API_KEY: the spec has no channel for secrets). For tests, the setting relayer "mock" reads from a Hardhat
   node running the fhEVM mock (mock.ts). A read that is to be proven leaves what Zama's servers signed (proof.ts). */
import { Interface, Wallet, getAddress } from "ethers";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AdapterError, add, isoSecond, materialText, reason, serve, setting, type Balance, type ConfirmRequest, type ReadRequest } from "../../core/adapter";
import { endpoints, type Evm } from "../../core/endpoint";
import { ZERO_HANDLE, type Service } from "../../core/erc7984";
import { blocksFor, feesOf } from "../../core/evm";
import type { Movement } from "../../core/spec";
import { delegateDecrypt, type FhevmLike } from "./decrypt";
import { byProof, proofOf } from "./proof";
import { readBalances, readToken } from "./read";

const ACL = new Interface(["function getUserDecryptionDelegationExpirationDate(address delegator, address delegate, address contractAddress) view returns (uint64)"]);

/** Zama on the chain: its contracts, and, where there is something to decrypt, its relayer. */
async function zamaOn(req: Pick<ReadRequest, "endpoints" | "settings">, chainId: number) {
    const relayer = setting<string>(req, "relayer", "zama");
    if (relayer === "mock") {
        const { fhevm, ...contracts } = await (await import("./mock")).mockNetwork(req.endpoints[0], chainId);
        return { ...contracts, connect: async () => ({ fhevm, bareSignature: false }) };
    }
    if (relayer !== "zama") throw new AdapterError("request-invalid", `the setting "relayer" is "zama" or "mock", not "${relayer}"`);
    const sdk = await import("@zama-fhe/relayer-sdk/node");
    const config = chainId === 11155111 ? sdk.SepoliaConfig : chainId === 1 ? sdk.MainnetConfig : null;
    if (!config) throw new AdapterError("method-unsupported", `Zama's relayer does not serve eip155:${chainId}`);
    return { acl: config.aclContractAddress as string, verifier: config.kmsContractAddress as string, async connect() {
        const key = process.env.ZAMA_RELAYER_API_KEY;
        if (chainId === 1 && !key) throw new AdapterError("request-invalid", "Zama's mainnet relayer takes an API key: set ZAMA_RELAYER_API_KEY where the adapter runs");
        const fhevm = await sdk.createInstance({ ...config, network: req.endpoints[0], ...(key ? { auth: { __type: "ApiKeyHeader", value: key } } : {}) } as never)
            .catch((e: Error) => { throw new AdapterError("endpoint-failed", `Zama's relayer: ${reason(e)}`); });
        return { fhevm: fhevm as unknown as FhevmLike, bareSignature: true };
    } };
}

/** The chain an account is on, and the tokens asked for. */
function whereOf(account: string, assets: string[] | undefined) {
    const [, chain, owner] = account.split(":"), chainId = Number(chain);
    if (!assets?.length) throw new AdapterError("request-invalid", "name the confidential token(s) in the grant's assets, as eip155:<chain>/erc7984:<contract>");
    return { chainId, owner: getAddress(owner), tokens: assets.map(asset => {
        const m = /^eip155:(\d+)\/erc7984:(0x[0-9a-fA-F]{40})$/.exec(asset);
        if (!m || Number(m[1]) !== chainId) throw new AdapterError("request-invalid", `${asset} is not an ERC-7984 token on eip155:${chainId} (eip155:<chain>/erc7984:<contract>)`);
        return { asset, token: getAddress(m[2]) };
    }) };
}

/** The tokens' movements in the period, in the blocks' order, with the balances at its ends. */
async function readTokens(o: { tokens: { asset: string; token: string }[]; service(token: string): Service; how?: string; endpoints: [Evm, Evm]; account: string; span: Awaited<ReturnType<typeof blocksFor>>; network: string; grant: string }) {
    const movements: Movement[] = [], balances: Balance[] = [], notes: string[] = [], ends = new Map<string, string[]>(), { first, last } = o.span;
    if (first <= last) for (const { asset, token } of o.tokens) {
        const r = await readToken({ ...o, asset, token, service: o.service(token), first, last });
        ends.set(token, r.ends);
        add(movements, r.movements);
        add(balances, r.balances);
        add(notes, r.notes);
    }
    movements.sort((x, y) => Number(x.block) - Number(y.block));
    return { movements, balances, covered: o.span.covered, notes, ends };
}

async function read(req: ReadRequest) {
    const g = req.grant;
    if (!g.account) throw new AdapterError("request-invalid", "the grant names the account it reads");
    const { chainId, owner, tokens } = whereOf(g.account, g.assets);
    if (!g.reader) throw new AdapterError("request-invalid", "the grant names its reader: the delegate's address");
    const reader = getAddress(g.reader.split(":")[2]);

    // the material: the reader's key, and nothing that can spend the account's money
    let wallet: Wallet;
    try { wallet = new Wallet(materialText(req)); }
    catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not a private key"); }
    if (wallet.address === owner) throw new AdapterError("material-refused", "the material is the account's own key, which can spend: name a delegate and give its key");
    if (wallet.address !== reader) throw new AdapterError("material-refused", "the material is not the key of the grant's reader");

    const both = await endpoints(req, chainId), [a] = both, { acl, verifier, connect } = await zamaOn(req, chainId);

    // the delegation for each token, as the ACL holds it now: none, or expired, and nothing is read
    const now = (await a.getBlock(await a.getBlockNumber()))?.timestamp ?? Math.floor(Date.now() / 1000);
    for (const { token } of tokens) {
        const until = Number(await a.ask<bigint>(ACL, acl, "getUserDecryptionDelegationExpirationDate", [owner, reader, token]) ?? 0n);
        if (until === 0) throw new AdapterError("access-refused", `the account has not named this reader for ${token}, or has removed it`);
        if (until <= now) throw new AdapterError("access-refused", `the account's delegation to this reader for ${token} expired at ${isoSecond(until)}`);
    }
    const { fhevm, bareSignature } = await connect(), asked = (keep: boolean) => delegateDecrypt(fhevm, wallet, owner, tokens.map(t => t.token), { bareSignature, keep });
    const decrypt = await asked(req.prove === "movements"), { ends, ...books } = await readTokens({ tokens, service: decrypt.service, endpoints: both, account: owner, span: await blocksFor(req, a), network: `eip155:${chainId}`, grant: g.id });
    const r = { ...books, ...(req.fees ? { fees: await feesOf(a, owner, books.movements, `eip155:${chainId}/slip44:60`) } : {}) };
    if (!req.prove) return r;
    // a proof of the balances alone: those are asked for again, one at a time, and nothing else is kept
    const shown = req.prove === "movements" ? decrypt : await asked(true);
    if (shown !== decrypt) for (const [token, handles] of ends) await shown.service(token).open(handles.filter(h => h !== ZERO_HANDLE));
    return { ...r, proof: await proofOf(shown.kept, a, verifier, r.notes) };
}

/** The same read by the proof it left: no key, and Zama's relayer is not asked (proof.ts). */
async function confirm(req: ConfirmRequest) {
    const { chainId, owner, tokens } = whereOf(req.account, req.assets), both = await endpoints(req, chainId), [a] = both, { verifier } = await zamaOn(req, chainId);
    const span = await blocksFor(req, a), { first, last, covered } = span, service = await byProof(req.proof, a, verifier, last), network = `eip155:${chainId}`;
    if (req.shows !== "movements") {
        const ends = first > last ? [] : await Promise.all(tokens.map(t => readBalances({ ...t, endpoints: both, account: owner, service, first, last, network, grant: req.grant })));
        return { summary: ends.map(e => e.line), covered, notes: ends.flatMap(e => e.notes) };
    }
    const { ends, ...r } = await readTokens({ tokens, service: () => service, how: "by Zama's servers, whose signatures the proof carries", endpoints: both, account: owner, span, network, grant: req.grant });
    return r;
}

// last, so that everything above exists before the request is answered (this package is CommonJS, as Hardhat wants it)
void serve(pathToFileURL(join(__dirname, "..", "adapter.json")), { read, confirm });
