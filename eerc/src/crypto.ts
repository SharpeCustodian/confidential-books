/* The ways an eERC amount can be read, written against open libraries (maci-crypto, @zk-kit/baby-jubjub), not eERC's
   own code (which is under Ava Labs' Ecosystem License).
   · A PCT (Poseidon ciphertext, 7 numbers: ciphertext[4], authKey[2], nonce): opened with a BabyJubJub private key.
     Every private mint, transfer, withdrawal and burn carries one for the token's AUDITOR; each balance keeps PCTs
     for its OWNER (its balance, and one per amount received since).
   · The balance's ElGamal ciphertext (EGCT: c1, c2): decrypts to the point amount·Base8. It cannot be turned back
     into a number, but it CONFIRMS a number: an independent read of an owner's balance.
   Both take one thing of the private key: its product with a point of the ciphertext's, authKey or c1. Who has that product has that
   ciphertext and no other, which is what a proof is made of (proof.ts). */
import { Base8, addPoint, inCurve, mulPointEscalar, r as FIELD, subOrder, type Point } from "@zk-kit/baby-jubjub";
import { formatPrivKeyForBabyJub, poseidonDecrypt } from "maci-crypto";
import type { Group } from "../../core/same-key.js";

export type PCT = readonly bigint[];
export type Pt = Point<bigint>;
export interface EGCT { c1: Pt; c2: Pt }

const ZERO: Pt = [0n, 1n], same = (a: Pt, b: Pt) => a[0] === b[0] && a[1] === b[1];
const pt = (p: Pt): Pt => [BigInt(p[0]), BigInt(p[1])];
/** BabyJubJub, as core/same-key.ts takes a curve. */
export const BABYJUB: Group<Pt> = { name: "babyjubjub", order: subOrder, times: (p, k) => pt(mulPointEscalar(p, k)), plus: (a, b) => pt(addPoint(a, b)), xy: p => [p[0], p[1]],
    at: (x, y) => { const p: Pt = [x, y]; if (x >= FIELD || y >= FIELD || !inCurve(p) || !same(BABYJUB.times(p, subOrder), ZERO)) throw new Error("not a point of the group"); return p; } };

/** The private key as a number of the curve's, and its public key as eERC's registrar holds it. */
export const scalarOf = (privateKey: bigint): bigint => formatPrivKeyForBabyJub(privateKey);
export const publicKeyOf = (scalar: bigint): Pt => BABYJUB.times(Base8, scalar);

/** A private key's product with a point, or null for one that is not to be had: the key itself, or a proof. */
export type Product = (point: Pt) => Pt | null;
/** Each product worked out once. */
export const byKey = (scalar: bigint): Product => {
    const known = new Map<string, Pt>();
    return p => { const k = p.join(); if (!known.has(k)) known.set(k, BABYJUB.times(p, scalar)); return known.get(k)!; };
};

const empty = (numbers: readonly bigint[]) => numbers.every(x => x === 0n);
/** The point a PCT is locked with. */
export const lockOf = (pct: PCT): Pt => [pct[4], pct[5]];
/** Opens a PCT: null when it is empty (all zeros), or is not this key's (its authentication fails). */
export function openPCT(product: Product, pct: PCT): bigint | null {
    if (empty(pct)) return null;
    try { const shared = product(lockOf(pct)); return shared && BigInt(poseidonDecrypt(pct.slice(0, 4) as bigint[], shared, pct[6], 1)[0]); }
    catch { return null; }
}

/** Does the ElGamal ciphertext hold exactly this amount for this key? One never written (before the account's first movement) is
    all zeros: it holds zero and nothing else. The amount and it plus the curve's order are one point: only the first is an amount. */
export function egctHolds(product: Product, { c1, c2 }: EGCT, amount: bigint): boolean {
    if (amount < 0n || amount >= subOrder) return false;
    if (empty([...c1, ...c2])) return amount === 0n;
    const s = product(c1);
    return s !== null && same(c2, BABYJUB.plus(s, BABYJUB.times(Base8, amount)));
}
