/* WHAT ZAMA'S KEY SERVERS ANSWER, AND WHAT THEY SIGN.
 *
 * No server ever has an amount. An amount is 16 digits of 4 bits, kept four to a number of a ring (Z/2^128)[X]/(X^4+X+1); each
 * of the four numbers is where a curve, a polynomial of degree t, crosses zero, and a server has the curve's point at its
 * own place: its piece. Of n = 3t+1 servers t may lie. t+1 pieces fix the curve, so where 2t+1 servers signed pieces of
 * one curve, at least t+1 honest ones did, and the curve is the amount's. On mainnet and Sepolia n is 13: 5 fix it, 9 settle it.
 *
 * A server signs its piece together with who asked, the one-time key they asked with and every encrypted value they asked for,
 * and only then seals it to that key. It does NOT sign which of those values the piece is of: of two amounts asked for together
 * anyone could swap the answers. What is to be shown to others is therefore asked for alone.
 *
 * The formats are those of Zama's open-source KMS, v0.12 to v0.15, as raycash wrote them down (github.com/raycashxyz/
 * erc-7984-single-tx-unwrap, docs/kms-formats.md, MIT), checked here against answers of Sepolia's servers (test/books/Proof.ts). */
import { createDecipheriv, createHash } from "node:crypto";
import { TypedDataEncoder, recoverAddress, type TypedDataDomain } from "ethers";
import { ml_kem512 } from "@noble/post-quantum/ml-kem.js";

/** Who the servers are: their addresses, a server's number being its place (from 1), and the domain they sign in. */
export interface Servers { signers: string[]; domain: TypedDataDomain }
/** A request for one amount, as far as the servers sign it. */
export interface Asked { user: string; publicKey: string; handle: string }
/** One server's answer, as Zama's relayer passes it on (both in hex, without 0x). */
export interface Answer { payload: string; signature: string }
/** An amount shown: the curve (its t+1 coefficients, from the one that holds the amount up), and 2t+1 servers' signatures of their own
 *  points on it. The points need not be written: whoever checks works them out. */
export interface ShownAmount { curve: string; signatures: Record<string, string> }

/** Of n servers, how many may lie. */
const liars = (s: Servers) => Math.floor((s.signers.length - 1) / 3);
const bytes = (hex: string) => Buffer.from(hex.replace(/^0x/, ""), "hex");
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

// ---- the ring, and curves over it -------------------------------------------------------------------------------------

type Num = readonly [bigint, bigint, bigint, bigint];
/** The four numbers of an amount, or of a piece of it. */
export type Four = Num[];
const num = (f: (i: 0 | 1 | 2 | 3) => bigint): Num => [BigInt.asUintN(128, f(0)), BigInt.asUintN(128, f(1)), BigInt.asUintN(128, f(2)), BigInt.asUintN(128, f(3))];
const ZERO = num(() => 0n), ONE = num((i) => (i ? 0n : 1n));
const add = (a: Num, b: Num) => num((i) => a[i] + b[i]), sub = (a: Num, b: Num) => num((i) => a[i] - b[i]);
const mul = ([a, b, c, d]: Num, [e, f, g, h]: Num): Num => {
    const x4 = b * h + c * g + d * f, x5 = c * h + d * g, x6 = d * h; // X^4 = -X-1, X^5 = -X^2-X, X^6 = -X^3-X^2
    const r = [a * e - x4, a * f + b * e - x4 - x5, a * g + b * f + c * e - x5 - x6, a * h + b * g + c * f + d * e - x6];
    return num((i) => r[i]);
};
/** Where a server sits: the number whose four parts are the bits of the server's own. */
const place = (server: number) => num((i) => BigInt((server >> i) & 1));
/** 1/a, for the difference of two places: right modulo 2 by trying all fifteen, then to twice as many bits each time. */
const inverse = (a: Num): Num => {
    let y = Array.from({ length: 15 }, (_, i) => place(i + 1)).find((x) => mul(a, x).every((part, i) => (part & 1n) === ONE[i]))!;
    for (let bits = 1; bits < 128; bits *= 2) y = mul(y, sub(add(ONE, ONE), mul(a, y)));
    return y;
};

/** A curve for each of an amount's four numbers: coefficient k of all four, for every k. Where it crosses zero is the amount. */
export type Curve = Four[];
export const pointOf = (curve: Curve, server: number): Four =>
    curve.reduceRight<Four>((sum, four) => four.map((c, i) => add(mul(sum[i], place(server)), c)), [ZERO, ZERO, ZERO, ZERO]);
/** The one curve of degree n-1 through n pieces. */
export function through(pieces: { server: number; piece: Four }[]): Curve {
    const curve: Curve = pieces.map(() => [ZERO, ZERO, ZERO, ZERO]);
    for (const { server, piece } of pieces) {
        // the curve that is 1 at this server's place and 0 at the others', times the server's piece
        let basis = [ONE], scale = ONE;
        for (const other of pieces) if (other.server !== server) {
            basis = [...basis, ZERO].map((c, k) => sub(k ? basis[k - 1] : ZERO, mul(c, place(other.server))));
            scale = mul(scale, sub(place(server), place(other.server)));
        }
        scale = inverse(scale);
        basis.forEach((c, k) => { curve[k] = curve[k].map((x, i) => add(x, mul(mul(c, scale), piece[i]))); });
    }
    return curve;
}

const FOUR = 4 * 4 * 16; // bytes: four numbers of four parts of 128 bits
export const written = (four: Four): Buffer => Buffer.concat(four.flat().flatMap((x) => [x, x >> 64n].map((half) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, half)); return b; })));
const readFour = (b: Buffer): Four => [0, 1, 2, 3].map((n) => num((i) => { const at = 16 * (4 * n + i); return b.readBigUInt64LE(at) | (b.readBigUInt64LE(at + 8) << 64n); }));

/** A digit sits in the top five bits of 128, above the noise that hides the key: the nearest one, what is just below zero being zero. */
const STEP = 1n << 123n;
const digit = (x: bigint) => (x >= (1n << 128n) - STEP ? 0n : ((x + STEP / 2n) / STEP) & 15n);
const amountOf = (four: Four): bigint => four.flat().reduce((sum, x, k) => sum + (digit(x) << BigInt(4 * k)), 0n);
/** An amount as four numbers, without noise: for the tests' own server. */
export const numbersOf = (amount: bigint): Four => [0, 4, 8, 12].map((first) => num((i) => ((amount >> BigInt(4 * (first + i))) & 15n) * STEP));

// ---- what a server signs, and how it seals it -------------------------------------------------------------------------

const KEY = 800; // an ML-KEM-512 public key ends the request's
const EUINT64 = 5;
/** A server's message: its piece, of a euint64, and the request it answers. */
export function messageOf(piece: Four, asked: Asked, s: Servers): Buffer {
    const link = TypedDataEncoder.hash(s.domain, { UserDecryptionLinker: [{ name: "publicKey", type: "bytes" }, { name: "handles", type: "bytes32[]" }, { name: "userAddress", type: "address" }] },
        { publicKey: asked.publicKey, handles: [asked.handle], userAddress: asked.user });
    return Buffer.concat([u64(8 + FOUR), u64(4), written(piece), u32(EUINT64), u64(32), bytes(link)]);
}
/** What it signs: the message, who asked, and the key it will be sealed to. */
export function digestOf(message: Buffer, asked: Asked): string {
    const key = createHash("shake256", { outputLength: 32 }).update(Buffer.concat([Buffer.from("SIGNCRYP"), u64(KEY), bytes(asked.publicKey).subarray(-KEY)])).digest();
    return "0x" + createHash("sha256").update(Buffer.concat([Buffer.from("USER_DEC"), message, bytes(asked.user), key])).digest("hex");
}

/** Reads a byte string from its start. */
class Reader {
    private at = 0;
    constructor(private readonly b: Buffer) {}
    take(n: number) { if (this.at + n > this.b.length) throw new Error("it ends too early"); return this.b.subarray(this.at, (this.at += n)); }
    u32() { return this.take(4).readUInt32LE(); }
    u64() { return Number(this.take(8).readBigUInt64LE()); }
    string() { return this.take(this.u64()); }
}
/** A server's answer to a request for one amount, opened with the request's one-time key: the server's number, its piece, and its
 *  signature (r and s). Nothing in it is believed yet. */
function unseal(answer: Answer, privateKey: string): { server: number; piece: Four; signature: Buffer } {
    const r = new Reader(bytes(answer.payload));
    r.string(); r.string(); // the server's public key, and a digest of the request
    if (r.u64() !== 1) throw new Error("it answers for more than one amount");
    r.u32(); // the kind of value
    const sealed = new Reader(r.string());
    r.string(); r.u32(); // the encrypted value, and how many digits a part holds
    const server = r.u32();
    const nonce = sealed.take(12), shared = ml_kem512.decapsulate(sealed.string(), new Reader(bytes(privateKey)).string()), body = sealed.string();
    const open = createDecipheriv("aes-256-gcm", shared.subarray(0, 32), nonce, { authTagLength: 16 }).setAuthTag(body.subarray(-16));
    const plain = Buffer.concat([open.update(body.subarray(0, -16)), open.final()]); // the message, the signature, and a hash of the server's key
    return { server, piece: readFour(plain.subarray(16, 16 + FOUR)), signature: plain.subarray(-96, -32) };
}

// ---- an amount shown, and checked -------------------------------------------------------------------------------------

const signerOf = (digest: string, signature: string) => { try { return recoverAddress(digest, signature); } catch { return ""; } };

/** Every choice of n out of a list, one after the other. */
function* choices<T>(list: T[], n: number): Generator<T[]> {
    if (!n) yield [];
    else for (let i = 0; i + n <= list.length; i++) for (const rest of choices(list.slice(i + 1), n - 1)) yield [list[i], ...rest];
}

/** What shows one amount to others, made of the servers' answers; null where too few of them agree. The one-time key opens their answers
 *  and goes no further. */
export function show(answers: Answer[], privateKey: string, asked: Asked, s: Servers): ShownAmount | null {
    const signed = new Map<number, { server: number; piece: Four; signature: string }>(), t = liars(s);
    for (const a of answers) {
        let u; try { u = unseal(a, privateKey); } catch { continue; }
        const digest = digestOf(messageOf(u.piece, asked, s), asked), signature = ["1b", "1c"].map((v) => `0x${u.signature.toString("hex")}${v}`).find((x) => signerOf(digest, x) === s.signers[u.server - 1]);
        if (signature) signed.set(u.server, { ...u, signature });
    }
    // the curve through t+1 of them that 2t+1 lie on: where no server lies, the first t+1 give it
    const all = [...signed.values()];
    for (const some of choices(all, t + 1)) {
        const curve = through(some), on = all.filter((p) => written(pointOf(curve, p.server)).equals(written(p.piece)));
        if (on.length > 2 * t) return { curve: "0x" + Buffer.concat(curve.map(written)).toString("hex"), signatures: Object.fromEntries(on.slice(0, 2 * t + 1).map((p) => [String(p.server), p.signature])) };
    }
    return null;
}

/** The amount that is shown, where the servers signed it for this encrypted value; fails where they did not. */
export function check(shown: ShownAmount, asked: Asked, s: Servers): bigint {
    const t = liars(s), { curve: hex, signatures } = shown ?? {};
    if (typeof hex !== "string" || !/^0x([0-9a-f]{2})+$/.test(hex) || hex.length !== 2 + 2 * FOUR * (t + 1) || !signatures || typeof signatures !== "object") throw new Error("what it says of this amount is not a curve and its signatures");
    const curve = Array.from({ length: t + 1 }, (_, k) => readFour(bytes(hex).subarray(k * FOUR, (k + 1) * FOUR)));
    const signed = s.signers.filter((address, i) => signerOf(digestOf(messageOf(pointOf(curve, i + 1), asked, s), asked), signatures[i + 1]) === address);
    if (signed.length <= 2 * t) throw new Error(`its signatures are not of enough of Zama's servers for this amount: ${signed.length} of the ${2 * t + 1} it takes`);
    return amountOf(curve[0]);
}
