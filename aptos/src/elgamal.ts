/* Aptos's twisted ElGamal, as its confidential asset module uses it (aptos-framework, confidential_balance and
   confidential_amount): the encryption key of a decryption key s is H · s⁻¹, a chunk is (C, D) = (m·G + r·H, r·ek), and
   m·G = C − s·D, whose m (below 2^32) is found by baby steps and giant steps. Only decryption is here: nothing in this reader
   encrypts or proves. */
import { ristretto255 } from "@noble/curves/ed25519.js";

const Point = ristretto255.Point;
type Pt = InstanceType<typeof Point>;
export const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const H = Point.fromHex("8c9240b456a9e6dc65c377a1048d745f94a08cdb7f44cbcd7b46f34048871134");   // the module's second base point
const CHUNK = 16n;
export const leScalar = (b: Uint8Array) => b.reduceRight((n, x) => n * 256n + BigInt(x), 0n);
const powMod = (b: bigint, e: bigint, m: bigint) => { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; };

/** m from m·G, for m below 2^32: baby steps of 2^16 (made once) and up to 2^16 giant steps. Null where there is none, as when
    the ciphertext is under another key. */
let baby: Map<string, number> | undefined;
function dlog(mG: Pt): bigint | null {
    if (mG.equals(Point.ZERO)) return 0n;
    if (!baby) { baby = new Map(); let q = Point.ZERO; for (let j = 0; j < 65536; j++) { baby.set(q.toHex(), j); q = q.add(Point.BASE); } }
    const giant = Point.BASE.multiply(65536n);
    let q = mG;
    for (let i = 0; i < 65536; i++) { const j = baby.get(q.toHex()); if (j !== undefined) return BigInt(i) * 65536n + BigInt(j); q = q.subtract(giant); }
    return null;
}
export type Hexed = { data: string };
/** An amount in chunks, each (C, D) with D under the key: Σ m_i · 2^(16 i), or null where a chunk does not open. */
export function open(s: bigint, C: Hexed[], D: Hexed[]): bigint | null {
    if (C.length !== D.length) return null;
    let total = 0n;
    for (let i = 0; i < C.length; i++) {
        let c: Pt, d: Pt;
        try { d = Point.fromHex(D[i].data.replace(/^0x/, "")); c = Point.fromHex(C[i].data.replace(/^0x/, "")); }
        catch { return null; }   // an endpoint gave bytes that are no point: the value does not open
        const m = dlog(d.equals(Point.ZERO) ? c : c.subtract(d.multiply(s)));
        if (m === null) return null;
        total += m << (CHUNK * BigInt(i));
    }
    return total;
}
export const balanceOf = (s: bigint, b: { P: Hexed[]; R: Hexed[] }) => open(s, b.P, b.R);

/** The encryption key of a decryption key s, in the 32 bytes the module keeps (hex). */
export const ekOf = (s: bigint): string => H.multiply(powMod(s, ORDER - 2n, ORDER)).toHex();
