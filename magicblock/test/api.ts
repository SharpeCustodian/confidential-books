/* MagicBlock's hosted payments API (payments.magicblock.app): it builds unsigned transactions, which the test signs and submits. The
   TEE-backed private rollup is reached with cluster "devnet-private" and a bearer token from a signed challenge. */
import { Keypair, Transaction, VersionedTransaction } from "@solana/web3.js";
import nacl from "tweetnacl";
import bs58 from "bs58";

export const API = "https://payments.magicblock.app", CLUSTER = "devnet-private";

export async function call(path: string, body?: Record<string, unknown>, token?: string, query?: Record<string, string>) {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const r = await fetch(url, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path} → HTTP ${r.status}: ${text.slice(0, 12000)}`);
    return JSON.parse(text);
}

/** A bearer token for the private rollup: sign the API's challenge with the account's own key. */
export async function login(kp: Keypair): Promise<string> {
    const { challenge } = await call("/v1/spl/challenge", undefined, undefined, { pubkey: kp.publicKey.toBase58(), cluster: CLUSTER });
    const signature = bs58.encode(nacl.sign.detached(new TextEncoder().encode(challenge), kp.secretKey));
    return (await call("/v1/spl/login", { pubkey: kp.publicKey.toBase58(), challenge, signature, cluster: CLUSTER })).token;
}

/** Sign a built transaction with the account's key and submit it where the build said. */
export async function signAndSend(built: { transactionBase64: string; sendTo?: string; version?: string }, kp: Keypair, token?: string) {
    const raw = Buffer.from(built.transactionBase64, "base64");
    let signed: Buffer;
    if (built.version === "legacy") { const tx = Transaction.from(raw); tx.partialSign(kp); signed = tx.serialize({ requireAllSignatures: false }); }
    else { const tx = VersionedTransaction.deserialize(raw); tx.sign([kp]); signed = Buffer.from(tx.serialize()); }
    return call("/v1/transaction/send", { transactionBase64: signed.toString("base64"), sendTo: built.sendTo ?? "base", cluster: CLUSTER }, token);
}
