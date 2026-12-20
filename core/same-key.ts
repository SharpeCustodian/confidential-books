/* THE SAME KEY, SHOWN WITHOUT IT (Chaum and Pedersen, 1992, in one message as Fiat and Shamir make it).

   Many encrypted amounts are locked with a secret two sides can work out: a point B that the payment carries, times the
   receiver's private key k. Whoever is handed k·B opens that payment and no other, and k stays where it is. What has to be shown
   is that the point handed over is the right one: that the same k which makes the account's public key X of a public point A
   makes it of B. Node built-ins only: a reader brings its own curve. */
import { createHash, randomBytes } from "node:crypto";

/** A group of points of prime order, as much of it as this takes. */
export interface Group<P> {
    /** the curve and what it is used for: something shown on one says nothing on another */
    name: string;
    order: bigint;
    times(p: P, k: bigint): P;
    plus(a: P, b: P): P;
    xy(p: P): [bigint, bigint];
    /** the point at these coordinates; fails where the group has none there */
    at(x: bigint, y: bigint): P;
}
/** k·B, and what shows that it is: each number 32 bytes in hex. */
export interface SameKey { point: string; e: string; z: string }

const hex = (x: bigint) => x.toString(16).padStart(64, "0");
const number = (text: unknown): bigint => { if (typeof text !== "string" || !/^[0-9a-f]{64}$/.test(text)) throw new Error("not 32 bytes in hex"); return BigInt(`0x${text}`); };
const wide = (b: Buffer) => BigInt(`0x${b.toString("hex")}`);
/** A point as text. */
export const written = <P>(g: Group<P>, p: P): string => g.xy(p).map(hex).join("");
const challenge = <P>(g: Group<P>, ...points: P[]) => wide(createHash("sha512").update(["confidential-books/same-key/1", g.name, ...points.map(p => written(g, p))].join(" ")).digest()) % g.order;

/** k·B, shown to be of the same k as k·A. */
export function show<P>(g: Group<P>, k: bigint, A: P, B: P): SameKey {
    const Y = g.times(B, k), w = wide(randomBytes(64)) % g.order, e = challenge(g, A, B, g.times(A, k), Y, g.times(A, w), g.times(B, w));
    return { point: written(g, Y), e: hex(e), z: hex((w + e * k) % g.order) };
}
/** The point, where it is shown to be k·B for the k that makes X of A; null where it is not. A, B and X are the checker's own, and points
    of the group: anything else (a key that was never registered, read as two zeros) would prove whatever is asked of it. */
export function shown<P>(g: Group<P>, s: SameKey, A: P, B: P, X: P): P | null {
    try {
        const Y = g.at(number(s.point.slice(0, 64)), number(s.point.slice(64))), e = number(s.e), z = number(s.z), less = g.order - e;
        return e < g.order && z < g.order && challenge(g, A, B, X, Y, g.plus(g.times(A, z), g.times(X, less)), g.plus(g.times(B, z), g.times(Y, less))) === e ? Y : null;
    } catch { return null; }
}
