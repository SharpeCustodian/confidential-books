/* ERC-5564, scheme 1 (secp256k1 with view tags), the recipient's side. The reader holds the VIEWING private key and the
   SPENDING public key: enough to recognise every payment to the owner and to name its one-time address, never enough to
   spend from it (that needs the spending private key, which the reader is never given). */
import { createHmac } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

const strip = (h: string) => (h.startsWith("0x") ? h.slice(2) : h);
export const toBytes = (h: string) => hexToBytes(strip(h));
export const toHex = (b: Uint8Array) => `0x${bytesToHex(b)}`;

/** The Ethereum address of a public key (any encoding noble accepts). */
export function addressOf(pub: Uint8Array): string {
    const full = secp256k1.ProjectivePoint.fromHex(pub).toRawBytes(false).slice(1);
    return toHex(keccak_256(full).slice(-20));
}

/** A stealth meta-address `st:<chain>:0x<spending pub 33><viewing pub 33>` split into its two keys. */
export function parseMetaAddress(uri: string): { spendingPublicKey: Uint8Array; viewingPublicKey: Uint8Array } {
    const hex = strip(uri.slice(uri.lastIndexOf(":") + 1));
    if (hex.length !== 132) throw new Error("a scheme-1 stealth meta-address holds two 33-byte public keys");
    return { spendingPublicKey: hexToBytes(hex.slice(0, 66)), viewingPublicKey: hexToBytes(hex.slice(66)) };
}

/** The hashed shared secret for one announcement, as the recipient computes it. */
function hashedSecret(viewingPrivateKey: Uint8Array, ephemeralPublicKey: Uint8Array): Uint8Array {
    return keccak_256(secp256k1.getSharedSecret(viewingPrivateKey, ephemeralPublicKey, true));
}

/** Is this announcement the owner's? The view tag rejects 255 of 256 others with one hash; the address confirms. Anyone can announce
    anything: one whose key is no point of the curve is nobody's. */
export function matchAnnouncement(a: { stealthAddress: string; ephemeralPublicKey: string; viewTag: number },
    viewingPrivateKey: Uint8Array, spendingPublicKey: Uint8Array): boolean {
    let s: Uint8Array;
    try { s = hashedSecret(viewingPrivateKey, toBytes(a.ephemeralPublicKey)); } catch { return false; }
    if (s[0] !== a.viewTag) return false;
    const tweak = secp256k1.ProjectivePoint.BASE.multiply(BigInt(toHex(s)) % secp256k1.CURVE.n);
    const stealthPub = secp256k1.ProjectivePoint.fromHex(spendingPublicKey).add(tweak).toRawBytes(false);
    return addressOf(stealthPub).toLowerCase() === a.stealthAddress.toLowerCase();
}

/** The sender's side, for tests and for anyone paying: a one-time address for a meta-address. */
export function newStealthAddress(meta: { spendingPublicKey: Uint8Array; viewingPublicKey: Uint8Array }, ephemeralPrivateKey = secp256k1.utils.randomPrivateKey()) {
    const shared = secp256k1.getSharedSecret(ephemeralPrivateKey, meta.viewingPublicKey, true);
    const s = keccak_256(shared);
    const tweak = secp256k1.ProjectivePoint.BASE.multiply(BigInt(toHex(s)) % secp256k1.CURVE.n);
    const stealthPub = secp256k1.ProjectivePoint.fromHex(meta.spendingPublicKey).add(tweak).toRawBytes(false);
    return { stealthAddress: addressOf(stealthPub), ephemeralPublicKey: toHex(secp256k1.getPublicKey(ephemeralPrivateKey, true)), viewTag: s[0] };
}

/** The one-time address of one invoice (spec/payment-request.md): made by whoever is paid, not by the payer, with an ephemeral
    key that follows from the viewing key and the invoice's number. Whoever holds the viewing key finds it again from the number
    alone; to anyone else it is an address like any other. `reference` is canonical (core/requests.ts). */
export function invoiceAddress(reference: string, viewingPrivateKey: Uint8Array, spendingPublicKey: Uint8Array) {
    const n = secp256k1.CURVE.n, seed = createHmac("sha256", viewingPrivateKey).update(`payment-request/0 erc5564:1 ${reference}`).digest("hex");
    const ephemeral = (BigInt(`0x${seed}`) % (n - 1n)) + 1n;
    return newStealthAddress({ spendingPublicKey, viewingPublicKey: secp256k1.getPublicKey(viewingPrivateKey, true) }, hexToBytes(ephemeral.toString(16).padStart(64, "0")));
}

/** The owner's side only (never the reader's): the key that spends from a one-time address. Used by tests. */
export function stealthPrivateKey(spendingPrivateKey: Uint8Array, viewingPrivateKey: Uint8Array, ephemeralPublicKey: string): string {
    const s = BigInt(toHex(hashedSecret(viewingPrivateKey, toBytes(ephemeralPublicKey))));
    const k = (BigInt(toHex(spendingPrivateKey)) + s) % secp256k1.CURVE.n;
    return `0x${k.toString(16).padStart(64, "0")}`;
}
