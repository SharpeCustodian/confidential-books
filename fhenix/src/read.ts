/* Reading a confidential token on Fhenix CoFHE (ERC-7984: FHERC20 and its ERC-20 wrappers, and ERC20Confidential
   tokens) into movement/2, by one of two methods:
   - SHARING: the reader holds only what the owner shared, a SHARING ACP the owner signed naming the reader's address,
     imported with the reader's own signature (revocable on chain, with an expiry: the ACL refuses it once expired or
     revoked);
   - OBSERVER: a token may name a compliance observer; every balance and amount it produces is then opened to that
     address too, and the token can grant it the values from before. The observer reads with its own permit (a self
     ACP it signs), every account on the token, holding no one's key.
   Every movement of the account's is read twice, both times decrypted by CoFHE's threshold network through the ACP
   (core/erc7984.ts).
   Shields (from the zero address) and unshields (to it) are the movements between public and private. */
import { Interface, ZeroAddress, getAddress } from "ethers";
import { createPublicClient, createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FheTypes } from "@cofhe/sdk";
import { createCofheClient, createCofheConfig } from "@cofhe/sdk/node";
import { ACPUtils } from "@cofhe/sdk/acps";
import { AdapterError } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { TRANSFER, readConfidential, readEnds, type Service } from "../../core/erc7984.js";
import { addressOf, logsIn } from "../../core/evm.js";
import type { Values } from "./proof.js";

const TOKEN = new Interface(["function confidentialBalanceOf(address account) view returns (bytes32)", "function decimals() view returns (uint8)",
    "function confidentialDecimals() view returns (uint8)", "function observer() view returns (address)"]);

export type CofheChain = Parameters<typeof createCofheConfig>[0]["supportedChains"][number];

/** What opens an account's values, how the records say it, and, where a value it does not open ends the read, why that may be. */
export interface Opens { service: Service; how: string; refused?: string }

/** CoFHE as the reader, through the ACP alone: the wallet here is throwaway and signs nothing. Where `signed` is given, each value is
    asked for with the network's signature, and both are put there: what a proof is made of (proof.ts). */
export async function byAcp(chain: CofheChain, rpc: string, serializedAcp: unknown, method: string, signed?: Values): Promise<Opens> {
    const viemChain = { id: chain.id, name: `chain ${chain.id}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
    const client = createCofheClient(createCofheConfig({ supportedChains: [chain] }));
    await client.connect(createPublicClient({ chain: viemChain, transport: http(rpc) }) as never,
        createWalletClient({ chain: viemChain, transport: http(rpc), account: privateKeyToAccount(generatePrivateKey()) }) as never);
    let acp: ReturnType<typeof ACPUtils.deserialize>;
    try { acp = ACPUtils.deserialize(serializedAcp as never); }
    catch { throw new AdapterError("material-refused", "the material is not a serialized CoFHE ACP"); }
    const open = async (handle: string): Promise<bigint> => {
        if (!signed) return BigInt(await client.decryptForView(BigInt(handle), FheTypes.Uint64).withACP(acp).execute());
        const { decryptedValue, signature } = await client.decryptForTx(BigInt(handle)).withACP(acp).execute(), value = BigInt(decryptedValue);
        signed[handle.toLowerCase()] = { value: String(value), signature };
        return value;
    };
    const observer = method === "fhenix-token-observer";
    return { service: { name: "CoFHE's threshold network", most: 1, refuses: /access denied|not ?allowed|forbidden|permission ?invalid|\b40[13]\b/i, open: handles => Promise.all(handles.map(open)) },
        how: `by CoFHE through ${observer ? "the token observer's own permit" : "the shared ACP"}`,
        refused: observer ? "a value from before the token named this observer opens only once the token grants it the past" : "the share has expired, was revoked, or never covered it" };
}

export interface AccountRead { grant: string; opens: Opens; endpoints: [Evm, Evm]; network: string; token: string; account: string; asset: string; first: number; last: number }
const tokenOf = async (o: AccountRead) => {
    // an ERC20Confidential token keeps its confidential amounts in their own decimals; an ERC-7984 wrapper in decimals()
    const [a] = o.endpoints, decimals = await a.ask<bigint>(TOKEN, o.token, "confidentialDecimals") ?? await a.ask<bigint>(TOKEN, o.token, "decimals");
    if (decimals === undefined) throw new AdapterError("request-invalid", `${o.token} is not a confidential token (it gives no decimals)`);
    return { ...o, service: o.opens.service, abi: TOKEN, address: getAddress, decimals: Number(decimals) };
};
/** What the account held before the first block and at the last, and nothing of what moved. */
export const readBalances = async (o: AccountRead) => readEnds(await tokenOf(o));

/** One account's movements on one token, blocks `first` to `last`, with its balance before and after them. */
export async function readAccount(o: AccountRead) {
    const { how, refused } = o.opens, r = await readConfidential({ ...await tokenOf(o), rail: "fhenix", names: { mint: "public to private", burn: "private to public" }, how });
    // a value the network will not open for this reader is the network refusing the reader, whatever else it opened
    if (r.refusal && refused) throw new AdapterError("access-refused", `${r.refusal} (${refused})`);
    return r;
}

/** Every account with a confidential transfer on the token in the blocks, for an observer reading the whole token. */
export async function accountsActive(a: Evm, token: string, first: number, last: number): Promise<string[]> {
    const logs = await logsIn((fromBlock, toBlock) => a.getLogs({ address: token, topics: [TRANSFER], fromBlock, toBlock }), first, last);
    return [...new Set(logs.flatMap(l => [l.topics[1], l.topics[2]].map(t => getAddress(addressOf(t)))))].filter(x => x !== ZeroAddress);
}

/** The last block, from `first` to `last`, at which the token still named `observer` (asked of the token at past blocks):
    the observer reads up to there; null when it was not the observer at `first`. A change and change back inside the
    blocks is not looked for: observers change rarely, and a read across such a change says so (the values of the stretch
    between do not open). */
export async function observerUntil(a: Evm, token: string, observer: string, first: number, last: number): Promise<number | null> {
    const named = async (n: number) => getAddress(await a.ask<string>(TOKEN, token, "observer", [], n) ?? ZeroAddress) === observer;
    if (await named(last)) return last;
    if (!(await named(first))) return null;
    let lo = first, hi = last;                            // observer at lo, not at hi
    while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (await named(mid)) lo = mid; else hi = mid; }
    return lo;
}
