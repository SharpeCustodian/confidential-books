/* Reading an account of an Inco confidential token (a cToken: ERC-7984 on Base, Inco Lightning) into movement/2, with a
   SESSION VOUCHER the owner granted to the reader's own address. The voucher goes through Inco's cToken session verifier,
   which allows only the factory's cTokens and, as granted here, only the named underlying tokens; it expires, and the
   owner revokes every outstanding voucher with one transaction (updateActiveVouchersSessionNonce). The reader's key
   signs decryption requests and holds nothing.
   Each movement is read twice, both opened by Inco's covalidators through the voucher (core/erc7984.ts). A withdrawal also
   has a third, public read: the Unwrapped event's amount. */
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, toEventSelector, toHex, type Abi as ViemAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Lightning } from "@inco/lightning-js/lite";
import type { Abi, Evm } from "../../core/endpoint.js";
import { readConfidential, readEnds, type Service } from "../../core/erc7984.js";
import { topicOf } from "../../core/evm.js";
import { units } from "../../core/spec.js";
import type { Values } from "./proof.js";

const UNWRAPPED = toEventSelector("Unwrapped(address,address,uint256)"), NOBODY = "0x0000000000000000000000000000000000000000";
/** A viem ABI, as core/endpoint.ts asks with it. */
export const codec = (abi: ViemAbi): Abi => ({ encodeFunctionData: (functionName, args) => encodeFunctionData({ abi, functionName, args }),
    decodeFunctionResult: (functionName, data) => [decodeFunctionResult({ abi, functionName, data: data as Hex })] });
export const CTOKEN = codec(parseAbi(["function underlying() view returns (address)", "function decimals() view returns (uint8)", "function confidentialBalanceOf(address) view returns (bytes32)"]));

export interface IncoOptions {
    grant: string; network: string; asset: string;
    endpoints: [Evm, Evm];
    cToken: string; underlying: string; owner: string;
    service: Service; how: string;     // what opens its amounts, and how the records say it
    first: number; last: number;
}

/** Inco's covalidators, through the owner's voucher to the reader's key (which signs decryption requests only). `values` gains all
    they open, with their signatures: what a proof is made of (proof.ts). */
export function byVoucher(o: { inco: Awaited<ReturnType<typeof Lightning.baseMainnet>>; readerKey: Hex; voucher: unknown; underlying: string; values: Values }): Service {
    const reader = privateKeyToAccount(o.readerKey);
    const requesterArgData = encodeAbiParameters([{ type: "tuple", components: [{ name: "erc20Tokens", type: "address[]" }] }], [{ erc20Tokens: [o.underlying as Hex] }]);
    return { name: "Inco's network", most: 50, refuses: /permission ?denied|acl disallowed|not allowed/i,
        // the SDK bundles its own copy of viem: the account is the same object, typed by another copy
        open: async handles => (await o.inco.attestedDecryptWithVoucher(reader as never, o.voucher as never, handles as never, { requesterArgData } as never)).map((r, i) => {
            const { plaintext, covalidatorSignatures } = r as unknown as { plaintext: { value: bigint }; covalidatorSignatures: Uint8Array[] }, value = BigInt(plaintext.value);
            o.values[handles[i].toLowerCase()] = { value: String(value), signatures: covalidatorSignatures.map(x => toHex(x)) };
            return value;
        }) };
}

const tokenOf = async (o: IncoOptions) => ({ ...o, abi: CTOKEN, address: (x: string) => getAddress(x), token: o.cToken, account: o.owner, decimals: Number(await o.endpoints[0].ask(CTOKEN, o.cToken, "decimals")) });
/** What the account held before the first block and at the last, and nothing of what moved. */
export const readBalances = async (o: IncoOptions) => readEnds(await tokenOf(o));

/** The account's movements, and its balance before the first block and at the last. */
export async function readInco(o: IncoOptions) {
    const [, b] = o.endpoints, token = await tokenOf(o);
    return readConfidential({ ...token, rail: "inco",
        names: { mint: "public to private", burn: "private to public" },
        async also(t) {
            if (t.to !== NOBODY) return [];
            const out = (await b.getLogs({ address: o.cToken, topics: [UNWRAPPED, topicOf(o.owner)], fromBlock: t.block, toBlock: t.block })).filter(l => l.transactionHash === t.tx).reduce((s, l) => s + BigInt(l.data), 0n);
            return [{ what: "public amount unwrapped", how: "the Unwrapped event", amount: units(-out, token.decimals), source: b.host }];
        } });
}
