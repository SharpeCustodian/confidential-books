/* The key registries that tie an account to its stealth keys. An owner publishes the PUBLIC half of its stealth keys under
   an address of its own (the registrant); a grant names that address, so the reader takes the keys from the registry and
   refuses a viewing key that is not the published one. Fluidkey keeps no registry: its grants carry the owner's signed
   statement instead, over material that holds the spending public key beside the viewing key. */
import { Interface } from "ethers";
import { secp256k1 } from "@noble/curves/secp256k1";
import { AdapterError } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { toHex } from "./keys.js";

/** ERC-6538's registry, at one address on every chain it is deployed to. */
export const ERC6538 = "0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538";
/** Umbra's StealthKeyRegistry on Ethereum mainnet. */
export const UMBRA_REGISTRY = "0x31fe56609C65Cd0C510E7125f051D440424D38f3";

const ABI = new Interface(["function stealthMetaAddressOf(address registrant, uint256 schemeId) view returns (bytes)",
    "function stealthKeys(address) view returns (uint256 spendingPubKeyPrefix, uint256 spendingPubKey, uint256 viewingPubKeyPrefix, uint256 viewingPubKey)"]);
const gone = (what: string, registry: string): never => { throw new AdapterError("request-invalid", `there is no ${what} at ${registry}`); };

export interface StealthKeys { spendingPublicKey: Uint8Array; viewingPublicKey: Uint8Array }

/** The stealth meta-address a registrant published in an ERC-6538 registry for scheme 1 (secp256k1, ERC-5564): the
    spending public key, then the viewing public key, each compressed. */
export async function erc6538Keys(a: Evm, registry: string, registrant: string): Promise<StealthKeys> {
    const meta = await a.ask<string>(ABI, registry, "stealthMetaAddressOf", [registrant, 1]) ?? gone("ERC-6538 registry", registry);
    const b = Buffer.from(meta.slice(2), "hex");
    if (b.length !== 66) throw new AdapterError("request-invalid", `${registrant} has no scheme 1 stealth meta-address in the ERC-6538 registry at ${registry}`);
    return { spendingPublicKey: new Uint8Array(b.subarray(0, 33)), viewingPublicKey: new Uint8Array(b.subarray(33)) };
}

/** The keys a registrant published in Umbra's StealthKeyRegistry: each a prefix (2 or 3) and an x coordinate. */
export async function umbraKeys(a: Evm, registry: string, registrant: string): Promise<StealthKeys> {
    const k = await a.ask<Record<string, bigint>>(ABI, registry, "stealthKeys", [registrant]) ?? gone("Umbra key registry", registry);
    const point = (prefix: bigint, x: bigint) => Uint8Array.from(Buffer.from(prefix.toString(16).padStart(2, "0") + x.toString(16).padStart(64, "0"), "hex"));
    if (BigInt(k.spendingPubKeyPrefix) === 0n) throw new AdapterError("request-invalid", `${registrant} has no keys in Umbra's registry at ${registry}`);
    return { spendingPublicKey: point(BigInt(k.spendingPubKeyPrefix), BigInt(k.spendingPubKey)), viewingPublicKey: point(BigInt(k.viewingPubKeyPrefix), BigInt(k.viewingPubKey)) };
}

/** The viewing key must be the one whose public half the registrant published. */
export function checkViewingKey(viewingPrivateKey: Uint8Array, published: Uint8Array, where: string): void {
    const ours = toHex(secp256k1.getPublicKey(viewingPrivateKey, true));
    const theirs = toHex(secp256k1.ProjectivePoint.fromHex(published).toRawBytes(true));
    if (ours !== theirs) throw new AdapterError("material-refused", `this viewing key is not the one the account published in ${where}`);
}
