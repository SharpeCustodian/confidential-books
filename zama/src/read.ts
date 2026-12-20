/* THE READ OF ONE ACCOUNT IN AN ERC-7984 CONFIDENTIAL TOKEN, as the adapter and its proof use it.
 *
 * Every amount is read two ways, both decrypted by Zama's relayer for the reader: the transfer's own, and the step in the
 * account's encrypted balance. How, is core's (core/erc7984.ts), as it is for every ERC-7984 token.
 *
 * A mint is money in from outside the token and a burn money out of it: on a wrapper (an ERC-7984 over an ERC-20, such
 * as cUSDC over USDC) they are wrapping and unwrapping, `public to private` and `private to public`; on a token issued
 * confidential, `funded` and a payment out with no party. */
import { Interface, getAddress } from "ethers";
import { AdapterError } from "../../core/adapter";
import type { Evm } from "../../core/endpoint";
import { readConfidential, readEnds, type Service } from "../../core/erc7984";
import { ERC7984_ABI } from "./abi";

const ERC7984 = new Interface([...ERC7984_ABI, "function decimals() view returns (uint8)", "function underlying() view returns (address)"]);

export interface TokenReadOptions {
    endpoints: [Evm, Evm];
    token: string;
    account: string;
    service: Service;
    first: number;
    last: number;
    /** CAIP ids, and the grant's id */
    network: string;
    asset: string;
    grant: string;
    rail?: string;
    /** what opened the amounts, where it was not Zama's relayer for the reader */
    how?: string;
}

const decimalsOf = async (chain: Evm, token: string): Promise<number> => Number(await chain.ask<bigint>(ERC7984, token, "decimals")
    ?? (() => { throw new AdapterError("request-invalid", `${token} is not an ERC-7984 token (it gives no decimals)`); })());

/** What the account held before the first block and at the last, and nothing of what moved. */
export const readBalances = async (o: TokenReadOptions) => readEnds({ ...o, abi: ERC7984, address: getAddress, decimals: await decimalsOf(o.endpoints[0], o.token) });

/** The account's movements, with its balance before the first block and at the last: null where it does not decrypt. */
export async function readToken(o: TokenReadOptions) {
    const [a] = o.endpoints, token = getAddress(o.token), decimals = await decimalsOf(a, token);
    const wrapper = (await a.ask(ERC7984, token, "underlying")) !== undefined;
    return { decimals, ...await readConfidential({ ...o, token, abi: ERC7984, address: getAddress, decimals, rail: o.rail ?? "zama", how: o.how ?? "by Zama's relayer",
        names: wrapper ? { mint: "public to private", burn: "private to public" } : { mint: "funded", burn: "paid" } }) };
}
