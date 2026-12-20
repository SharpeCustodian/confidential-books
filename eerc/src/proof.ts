/* Reading eERC books without a key (spec/proof.md), by what a reader with one left behind.

   Every ciphertext of eERC's opens with one thing: the private key's product with a point of the ciphertext's own (crypto.ts). The
   proof is those products, each shown to be of the key whose public half the token's registrar holds (core/same-key.ts), and what
   each balance came to, which its ElGamal ciphertext then holds or does not. A product opens its own ciphertext and no other.

   WHAT IS LEFT OUT. The contract keeps an owner's latest receipts each as a ciphertext of its own, those from before the period
   among them: a balance is therefore shown by its ElGamal ciphertext, whole, and of the receipts only those of the period.
   An auditor's key reads payments and no balance: an account's is the sum of all its payments so far, and where some of those
   come before the period the proof says nothing of it. */
import { Base8 } from "@zk-kit/baby-jubjub";
import { AdapterError, type Proof } from "../../core/adapter.js";
import { show, shown, written, type SameKey } from "../../core/same-key.js";
import { BABYJUB, egctHolds, lockOf, type PCT, type Product, type Pt } from "./crypto.js";
import type { Opens, RestsOn } from "./read.js";

/** The products, by the point each is of; what the account held at each block the books needed; and an auditor's public key. */
interface EercProof { products: Record<string, SameKey>; held?: Record<string, string>; public_key?: string }

const at = (p: Pt) => written(BABYJUB, p);
const products = (scalar: bigint, points: Pt[]) => Object.fromEntries(points.map(p => [at(p), show(BABYJUB, scalar, Base8, p)]));

/** What of a read shows only what was held before the first block and at the last. */
export const ends = (r: RestsOn, first: number, last: number): RestsOn => ({ amounts: [], balances: new Map([...r.balances].filter(([block]) => block === first - 1 || block === last)) });
/** The proof of an owner's read; `notes` gains the balances it cannot show. */
export function proofOfOwner(scalar: bigint, r: RestsOn, notes: string[]): Proof {
    const sound = [...r.balances].filter(([, b]) => b.total !== null), lost = r.balances.size - sound.length;
    if (lost) notes.push(`the proof does not show ${lost} of the ${r.balances.size} balances the books rest on: their ElGamal ciphertexts do not hold what their PCTs say`);
    const written = sound.filter(([, b]) => [...b.egct.c1, ...b.egct.c2].some(x => x !== 0n));       // one never written holds zero for all to see
    return { products: products(scalar, [...written.map(([, b]) => b.egct.c1), ...r.amounts.map(lockOf)]), held: Object.fromEntries(sound.map(([block, b]) => [block, String(b.total)])) } satisfies EercProof;
}
/** The proof of an auditor's read: the payments shown, as the auditor was sent them. */
export const proofOfAuditor = (scalar: bigint, pub: Pt, amounts: PCT[]): Proof => ({ public_key: at(pub), products: products(scalar, amounts.map(lockOf)) }) satisfies EercProof;

/** The products a proof shows, for the key whose public half this is. */
export function byProof(proof: Proof, pub: Pt): Product {
    const { products } = proof as Partial<EercProof>, known = new Map<string, Pt | null>();
    // an address that registered none is read as two zeros, which are no point, and of which anything could be shown
    try { BABYJUB.at(pub[0], pub[1]); } catch { throw new AdapterError("material-refused", "there is no public key to hold the proof to: the account registered none with this token"); }
    if (!products || typeof products !== "object") throw new AdapterError("material-refused", "the proof is not one: it shows nothing");
    return p => { const k = at(p); if (!known.has(k)) known.set(k, Object.hasOwn(products, k) ? shown(BABYJUB, products[k], Base8, p, pub) : null); return known.get(k)!; };
}
/** An owner's read by a proof: a balance is what the proof says, where its ElGamal ciphertext holds it. */
export function byOwnerProof(proof: Proof, pub: Pt): Opens {
    const { held } = proof as Partial<EercProof>, product = byProof(proof, pub);
    return { product, why: "is not shown by the proof", held(block, { egct }) {
        const said = held?.[block], total = typeof said === "string" && /^\d{1,78}$/.test(said) ? BigInt(said) : null, elgamal = total !== null && egctHolds(product, egct, total);
        return { total: elgamal ? total : null, pcts: false, elgamal };
    } };
}
/** The auditor's public key a proof is of. Whether it was the token's auditor's, the chain says. */
export function auditorOf(proof: Proof): Pt {
    const k = (proof as Partial<EercProof>).public_key;
    try { if (typeof k === "string" && /^[0-9a-f]{128}$/.test(k)) return BABYJUB.at(BigInt(`0x${k.slice(0, 64)}`), BigInt(`0x${k.slice(64)}`)); } catch { /* below */ }
    throw new AdapterError("material-refused", "the proof is not one: it names no auditor's public key");
}
