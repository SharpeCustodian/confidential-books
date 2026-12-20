/* Reading a Fhenix confidential token without a share of it (spec/proof.md), by what a reader with one left behind.

   CoFHE's threshold network opens a value in either of two ways: sealed to the reader, or in the open with a signature over
   (the value, its type, the chain, the encrypted value's handle), which the chain's contracts take as the network's word. A read
   that is to be proven asks in the second way, and the proof is those signatures. Anyone can check them against the signer the
   chain's Task Manager names, as it stood when the proof was made, and they open the values in the proof and no others. Which
   payments there were, and what the account held at any block, is read from the chain again.

   In the open means to CoFHE's own servers too: sealed, a value is readable by the reader alone; signed, by whoever runs the
   service that answers as well. */
import { COFHE_ADDRESS_BOOK_ADDRESS, TASK_MANAGER_ID } from "@cofhe/sdk";
import { Interface, ZeroAddress, recoverAddress, solidityPackedKeccak256 } from "ethers";
import { AdapterError, type Proof } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { proven, shownBy, type Service, type Shown } from "../../core/erc7984.js";

const COFHE = new Interface(["function getTm(uint256 id) view returns (address)", "function decryptResultSigner() view returns (address)"]);

/** An opened value, and the network's signature of it. */
export interface Signed { value: string; signature: string }
export type Values = Record<string, Signed>;

export const proofOf = async (chain: Evm, values: Values): Promise<Proof> => ({ block: String(await chain.getBlockNumber()), values }) satisfies Shown<Signed>;

/** A service that opens what a proof shows, and nothing else. `last` is the last block of the books it is of. */
export async function byProof(proof: Proof, chain: Evm, chainId: number, last: number): Promise<Service> {
    const { block, values } = await shownBy<Signed>(proof, chain, last);
    const manager = await chain.ask<string>(COFHE, COFHE_ADDRESS_BOOK_ADDRESS, "getTm", [TASK_MANAGER_ID], block), signer = manager && await chain.ask<string>(COFHE, manager, "decryptResultSigner", [], block);
    if (!signer || signer === ZeroAddress) throw new AdapterError("endpoint-failed", `CoFHE's Task Manager names no signer of its results at block ${block} (${chain.host})`);
    return proven(values, (handle, v) => {
        const value = typeof v.value === "string" && /^\d{1,20}$/.test(v.value) ? BigInt(v.value) : -1n;
        if (value < 0n || value >= 1n << 64n || typeof v.signature !== "string") throw new Error("what it says of this amount is not a value and its signature");
        // the value's type is in its handle: the last byte but one, without its first bit
        const hash = solidityPackedKeccak256(["uint256", "uint32", "uint64", "uint256"], [value, (BigInt(handle) >> 8n) & 0x7fn, chainId, BigInt(handle)]);
        let by; try { by = recoverAddress(hash, v.signature); } catch { /* not a signature */ }
        if (by !== signer) throw new Error("its signatures are not CoFHE's for this amount");
        return value;
    });
}
