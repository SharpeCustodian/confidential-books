/* A test account's derivation seed, made as its wallet makes it: the account's Ed25519 signature over the derivation message
   (the protocol's spec, "Solana wallet"). Written readable by this user only, never printed: it reads the account. */
import { createPrivateKey, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { initializePoseidon, LocalShieldedKeys, type Bytes32 } from "@heliuslabs/spr";
import { ed25519DerivationMessage } from "@heliuslabs/spr/keypair";
import { keypair } from "./setup.js";

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");   // an Ed25519 private key's DER, before its 32-byte seed

export async function derivationSeed(name: string, seedHex: string): Promise<string> {
    await initializePoseidon();
    const k = keypair(name), address = k.toSolanaSigner().address;
    const publicKey = Uint8Array.from(Buffer.from(base58Decode(String(address)))) as Bytes32;
    const signature = sign(null, ed25519DerivationMessage(publicKey), createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" }));
    // the seed must give the account's own keys, or the reader would read another account
    const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: address, derivationSeed: signature });
    if (keys.address().solanaAddress() !== address || Buffer.compare(Buffer.from(keys.address().ownerHash()), Buffer.from(k.shieldedAddress().ownerHash())) !== 0)
        throw new Error(`the derivation seed of ${name} does not give its own keys`);
    return signature.toString("hex");
}

/** Writes a test account's derivation seed to a file readable by this user only, and returns its path. */
export async function seedFile(name: string, seedHex: string, path: string): Promise<string> {
    writeFileSync(path, await derivationSeed(name, seedHex), { mode: 0o600 });
    return path;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Decode(s: string): Uint8Array {
    let n = 0n; for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
    const out: number[] = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
    for (const c of s) { if (c !== "1") break; out.unshift(0); }
    return Uint8Array.from(out);
}
