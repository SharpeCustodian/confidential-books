/* Reading an Inco confidential token without a voucher (spec/proof.md), by what a reader with one left behind.

   Inco's covalidators sign every value they open: (the encrypted value's handle, the value). The proof is those signatures.
   Anyone can check them against the signers Inco's verifier contract names, and they open the values in the proof and no
   others. The handles are the network's own: which payments there were, and what the account held at any block, is read from
   the chain again. The signers are those of the block the proof was made at: Inco may change them since. */
import { pad, parseAbi, recoverTypedDataAddress, toHex, type Hex } from "viem";
import { AdapterError, type Proof } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { proven, shownBy, type Service, type Shown } from "../../core/erc7984.js";
import { codec } from "./read.js";

const VERIFIER = codec(parseAbi(["function incoVerifier() view returns (address)", "function getThreshold() view returns (uint256)", "function getSignersCount() view returns (uint256)", "function getSignerAtIndex(uint256) view returns (address)",
    "function eip712Domain() view returns (bytes1, string, string, uint256, address, bytes32, uint256[])"]));
/** What Inco's covalidators sign (EIP-712). */
const TYPES = { DecryptionAttestation: [{ name: "handle", type: "bytes32" }, { name: "value", type: "bytes32" }] } as const;

/** An opened value, and what was signed of it. */
interface Signed { value: string; signatures: Hex[] }
export type Values = Record<string, Signed>;

/** An account that held and moved nothing needs no value opened, and that is shown too. */
export const proofOf = (block: number, values: Values): Proof => ({ block: String(block), values }) satisfies Shown<Signed>;

/** A service that opens what a proof shows, and nothing else. `last` is the last block of the books it is of. */
export async function byProof(proof: Proof, chain: Evm, executor: string, last: number): Promise<Service> {
    const { block, values } = await shownBy<Signed>(proof, chain, last);
    const ask = async <T>(to: string, fn: string, args: unknown[] = []): Promise<T> => await chain.ask<T>(VERIFIER, to, fn, args, block) ?? (() => { throw new AdapterError("endpoint-failed", `Inco's contracts did not answer ${fn} at block ${block} (${chain.host})`); })();
    const verifier = await ask<string>(executor, "incoVerifier"), [threshold, count, d] = await Promise.all([ask<bigint>(verifier, "getThreshold"), ask<bigint>(verifier, "getSignersCount"), ask<[string, string, string, bigint, Hex]>(verifier, "eip712Domain")]);
    const signers = new Set((await Promise.all(Array.from({ length: Number(count) }, (_, i) => ask<string>(verifier, "getSignerAtIndex", [BigInt(i)])))).map(a => a.toLowerCase()));
    if (threshold < 1n || BigInt(signers.size) < threshold) throw new AdapterError("endpoint-failed", `Inco's verifier names ${signers.size} signers and wants ${threshold} (${chain.host})`);
    const domain = { name: d[1], version: d[2], chainId: d[3], verifyingContract: d[4] };
    return proven(values, async (handle, v) => {
        const value = typeof v.value === "string" && /^\d{1,78}$/.test(v.value) ? BigInt(v.value) : -1n;
        if (value < 0n || value >= 1n << 256n || !Array.isArray(v.signatures)) throw new Error("what it says of this amount is not a value and its signatures");
        const message = { handle: handle as Hex, value: pad(toHex(value), { size: 32 }) };
        const by = await Promise.all(v.signatures.slice(0, 64).map(signature => recoverTypedDataAddress({ domain, types: TYPES, primaryType: "DecryptionAttestation", message, signature }).catch(() => "")));
        if (BigInt(new Set(by.map(a => a.toLowerCase()).filter(a => signers.has(a))).size) < threshold) throw new Error("its signatures are not Inco's for this amount");
        return value;
    });
}
