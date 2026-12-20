/* Reading a confidential token without being named its reader (spec/proof.md), by what a reader who was named left behind.

   Zama's servers sign what they answer (kms.ts), and the proof is those signatures, with what they signed, for each amount and
   balance the books needed. Whose signatures count is on the chain, in Zama's KMSVerifier contract, as it stood when the proof
   was made; which payments there were, and what the account held at any block, is read from the chain again.

   WHAT IS LEFT OUT. The signed request to the servers and the one-time key they answered to would do as a proof too, and are in
   no file: while such a request lives (a day at least) whoever holds both can open whatever else its reader may open. */
import { Interface, getAddress } from "ethers";
import { AdapterError, type Proof } from "../../core/adapter";
import type { Evm } from "../../core/endpoint";
import { proven, shownBy, type Service, type Shown } from "../../core/erc7984";
import type { Kept } from "./decrypt";
import { check, show, type Servers, type ShownAmount } from "./kms";

const VERIFIER = new Interface(["function getKmsSigners() view returns (address[])",
    "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)"]);

/** Besides the amounts: who asked the servers for them, and the public half of the one-time key they were sealed to. Both are signed. */
type ZamaProof = Shown<ShownAmount> & { user: string; public_key: string };

/** Zama's servers, as the chain names them at a block. */
async function serversAt(chain: Evm, verifier: string, block: number): Promise<Servers> {
    const [signers, d] = await Promise.all([chain.ask<string[]>(VERIFIER, verifier, "getKmsSigners", [], block),
        chain.ask<[string, string, string, bigint, string]>(VERIFIER, verifier, "eip712Domain", [], block)]);
    if (!signers?.length || !d) throw new AdapterError("endpoint-failed", `${verifier} does not name Zama's servers at block ${block} (${chain.host})`);
    return { signers: [...signers], domain: { name: d[1], version: d[2], chainId: d[3], verifyingContract: d[4] } };
}

/** The proof of what was read, out of what the servers answered. `notes` gains how many amounts it does not show, if any. */
export async function proofOf(kept: Kept, chain: Evm, verifier: string, notes: string[]): Promise<Proof> {
    const { user, publicKey, privateKey, answers } = kept, block = await chain.getBlockNumber(), servers = await serversAt(chain, verifier, block);
    const values: Record<string, ShownAmount> = {};
    for (const [handle, a] of answers) { const shown = show(a, privateKey, { user, publicKey, handle }, servers); if (shown) values[handle] = shown; }
    const lost = answers.size - Object.keys(values).length;
    if (lost) notes.push(`the proof does not show ${lost} of the ${answers.size} amounts opened: too few of Zama's servers signed the same`);
    return { block: String(block), user, public_key: publicKey, values } satisfies ZamaProof;
}

/** A service that opens what a proof shows, and nothing else. `last` is the last block of the books it is of. */
export async function byProof(proof: Proof, chain: Evm, verifier: string, last: number): Promise<Service> {
    const { block, values } = await shownBy<ShownAmount>(proof, chain, last), { user, public_key: publicKey } = proof as Partial<ZamaProof>;
    if (typeof user !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(user) || typeof publicKey !== "string" || !/^0x([0-9a-f]{2}){800,2000}$/.test(publicKey))
        throw new AdapterError("material-refused", "the proof is not one: it does not say who asked Zama's servers, or with which public key");
    const servers = await serversAt(chain, verifier, block), asked = { user: getAddress(user.toLowerCase()), publicKey };
    return proven(values, (handle, shown) => check(shown, { ...asked, handle }, servers));
}
