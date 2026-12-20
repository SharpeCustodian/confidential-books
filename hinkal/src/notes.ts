/* A note in Hinkal's pool, as the holder of an account's nullifying key reads it: with Hinkal's own cryptography (its SDK, MIT),
   and none of its sessions. Starting one tells Hinkal's server which address is being looked at; nothing here asks anyone
   anything.

   NewCommitment announces a note in one of two forms. One made with a proof is encrypted to its owner, and has a positive
   index. One made on chain (a deposit without a proof, what an outside action leaves) has a negative one and says its amount in
   public: it is the account's when its pair of points answers to the account's key. Either must give the commitment the pool
   recorded. */
import { createRequire } from "node:module";
import path from "node:path";
import { ethers } from "ethers";

const req = createRequire(import.meta.url);
// Hinkal's ESM build imports lodash's named exports, which Node's ESM loader rejects: its CommonJS build, by its files
const SRC = path.join(path.dirname(req.resolve("@hinkal/common/providers/prepareEthersHinkal")), "..", "common", "src"), inner = (f: string) => req(path.join(SRC, f));
interface Utxo { amount: bigint; erc20TokenAddress: string; H0?: [bigint, bigint]; getCommitment(): string; getNullifier(): string }
export interface Keys { getShieldedPrivateKey(): string }
const { decryptUtxo } = inner("data-structures/crypto-keys/encryptDecryptUtxo.cjs") as { decryptUtxo(output: Uint8Array, keys: Keys): Utxo };
const { UserKeys } = inner("data-structures/crypto-keys/keys.cjs") as { UserKeys: { new(signature: undefined, nullifyingKey: string): Keys; verifyStealthPair(h0: [bigint, bigint], h1: [bigint, bigint], key: string): boolean } };
const { Utxo } = inner("data-structures/utxo/Utxo.cjs") as { Utxo: new(fields: object) => Utxo };
const { preProcessing } = inner("crypto/preProcessing.cjs") as { preProcessing(): Promise<void> };
export const { networkRegistry } = inner("constants/chains.constants.cjs") as { networkRegistry: Record<number, { contractData?: { hinkalAddress?: string }; maxPageSize?: number }> };

/** The account's keys, from its exported nullifying key: what reads, and cannot spend. */
export async function keysFrom(nullifyingKey: string): Promise<Keys> { await preProcessing(); return new UserKeys(undefined, nullifyingKey); }

const ON_CHAIN = ["tuple(uint256 amount, address token, tuple(uint256 h0x, uint256 h0y, uint256 h1x, uint256 h1y, uint256 stealth) pair, uint256 time)", "bytes"];
/** A note made on chain, rebuilt from what it says in public; `key` is only for its nullifier. */
export function madeOnChain(output: string, key: string): { note: Utxo; h0: [bigint, bigint]; h1: [bigint, bigint] } {
    const [n] = ethers.AbiCoder.defaultAbiCoder().decode(ON_CHAIN, output), p = n.pair, h0: [bigint, bigint] = [p.h0x, p.h0y];
    return { h0, h1: [p.h1x, p.h1y], note: new Utxo({ amount: n.amount, erc20TokenAddress: n.token, timeStamp: n.time.toString(), stealthAddress: ethers.toBeHex(p.stealth), H0: h0, nullifyingKey: key }) };
}

export interface Note { amount: bigint; token: string; nullifier: bigint }
/** The note a NewCommitment announces, where it is the account's; null where it is another's, or holds nothing. */
export function openNote(e: { commitment: bigint; index: bigint; encryptedOutput: string }, keys: Keys): Note | null {
    let note: Utxo;
    try {
        if (e.index < 0n) {
            const n = madeOnChain(e.encryptedOutput, keys.getShieldedPrivateKey());
            // a pair that begins with the curve's neutral point answers to every key, and is no one's
            if (n.h0[0] === 0n && n.h0[1] === 1n || !UserKeys.verifyStealthPair(n.h0, n.h1, keys.getShieldedPrivateKey())) return null;
            note = n.note;
        } else note = decryptUtxo(ethers.getBytes(e.encryptedOutput), keys);
        if (BigInt(note.amount) === 0n || BigInt(note.getCommitment()) !== e.commitment) return null;
    } catch { return null; }                                             // it does not open with this key
    return { amount: BigInt(note.amount), token: ethers.getAddress(note.erc20TokenAddress), nullifier: BigInt(note.getNullifier()) };
}
