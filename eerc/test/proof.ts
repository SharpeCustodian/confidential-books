/* eERC's ciphertexts opened by a proof (src/proof.ts), each made here as eERC's contracts keep them: what is shown opens, nothing
   else does, and nothing in it can be changed. No network.
     npx tsx test/proof.ts */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Base8, subOrder } from "@zk-kit/baby-jubjub";
import { poseidonEncrypt } from "maci-crypto";
import { written } from "../../core/same-key.js";
import { BABYJUB, byKey, egctHolds, openPCT, publicKeyOf, scalarOf, type EGCT, type PCT, type Pt } from "../src/crypto.js";
import { auditorOf, byOwnerProof, byProof, proofOfAuditor, proofOfOwner } from "../src/proof.js";
import { byOwnerKey, type Stored } from "../src/read.js";

const any = () => BigInt("0x" + randomBytes(40).toString("hex")) % subOrder;
let n = 0; const check = (what: string, ok: boolean) => { assert.ok(ok, what); n++; };
const s = scalarOf(any()), pub = publicKeyOf(s);
/** An amount as eERC encrypts it to a public key, both ways. */
const pct = (amount: bigint, to = pub): PCT => { const r = any(), nonce = BigInt("0x" + randomBytes(16).toString("hex")), lock = BABYJUB.times(Base8, r); return [...poseidonEncrypt([amount], BABYJUB.times(to, r) as [bigint, bigint], nonce), ...lock, nonce]; };
const egct = (amount: bigint, to = pub): EGCT => { const r = any(); return { c1: BABYJUB.times(Base8, r), c2: BABYJUB.plus(BABYJUB.times(Base8, amount), BABYJUB.times(to, r)) }; };

// an owner's account: 700 held, of which 200 and 300 came in one by one (the first of them before the period)
const earlier = pct(200n), received = pct(300n), stored: Stored = { balance: pct(200n), received: new Map([[4n, earlier], [5n, received]]), egct: egct(700n) };
const key = byOwnerKey(byKey(s)), held = key.held(10, stored), notes: string[] = [];
check("the key reads the balance both ways", held.total === 700n && held.pcts && held.elgamal);
const proof = proofOfOwner(s, { balances: new Map([[10, { egct: stored.egct, total: 700n }]]), amounts: [received] }, notes) as { products: Record<string, { point: string; e: string; z: string }>; held: Record<string, string> };
const by = (p: object, of = pub) => byOwnerProof(p as never, of);
check("the proof shows the same balance, by its ElGamal ciphertext", by(proof).held(10, stored).total === 700n && !by(proof).held(10, stored).pcts && !notes.length);
check("and the amount received in the period", openPCT(by(proof).product, received) === 300n);
check("the one from before the period stays shut", openPCT(by(proof).product, earlier) === null && openPCT(by(proof).product, stored.balance) === null);
check("as does anything made since", openPCT(by(proof).product, pct(1n)) === null && by(proof).held(11, stored).total === null);
check("another amount is not what the balance holds", by({ ...proof, held: { 10: "701" } }).held(10, stored).total === null);
for (const said of ["-700", "0x2bc", "7e2", "", "9".repeat(79), String(700n + subOrder), 700, null]) check(`nor is ${JSON.stringify(said)} an amount`, by({ ...proof, held: { 10: said } }).held(10, stored).total === null);
check("it is of no other account", by(proof, publicKeyOf(any())).held(10, stored).total === null);
check("nor of another balance", by(proof).held(10, { ...stored, egct: egct(700n) }).total === null);
for (const k of Object.keys(proof.products)) for (const f of ["point", "e", "z"] as const) {
    const was = proof.products[k][f], changed = { ...proof, products: { ...proof.products, [k]: { ...proof.products[k], [f]: was.slice(0, 30) + (was[30] === "1" ? "2" : "1") + was.slice(31) } } };
    check(`one digit of ${f} changed opens nothing`, by(changed).held(10, stored).total === null || openPCT(by(changed).product, received) === null);
}
check("one product given for another ciphertext opens nothing", (() => { const [a, b] = Object.keys(proof.products), x = by({ ...proof, products: { [a]: proof.products[b], [b]: proof.products[a] } }); return x.held(10, stored).total === null && openPCT(x.product, received) === null; })());
check("an account that never held anything holds zero for all to see, and no more", by({ products: {}, held: { 1: "0" } }).held(1, { balance: [], received: new Map(), egct: { c1: [0n, 0n], c2: [0n, 0n] } }).total === 0n
    && by({ products: {}, held: { 1: "5" } }).held(1, { balance: [], received: new Map(), egct: { c1: [0n, 0n], c2: [0n, 0n] } }).total === null);
proofOfOwner(s, { balances: new Map([[10, { egct: stored.egct, total: null }]]), amounts: [] }, notes);
check("a balance whose two ciphertexts disagree is said not to be shown", notes.length === 1 && /1 of the 1 balances/.test(notes[0]));

// an auditor's: two payments shown of three
const paid = [pct(11n), pct(22n), pct(33n)], audit = proofOfAuditor(s, pub, paid.slice(0, 2)), product = byProof(audit, auditorOf(audit));
check("an auditor's proof opens the payments shown, and not the third", openPCT(product, paid[0]) === 11n && openPCT(product, paid[1]) === 22n && openPCT(product, paid[2]) === null);
const other = publicKeyOf(any()), forged = { ...audit, public_key: auditorOf(audit) && BABYJUB.xy(other).map(x => x.toString(16).padStart(64, "0")).join("") };
{
    // two zeros, what the registrar gives for an address without a key: the same equation holds for any product at all
    const B = BABYJUB.times(Base8, 12345n), k = 777n, w = 99n, Y = BABYJUB.times(B, k), none: Pt = [0n, 0n], hex = (x: bigint) => x.toString(16).padStart(64, "0");
    const e = BigInt("0x" + createHash("sha512").update(["confidential-books/same-key/1", BABYJUB.name, ...[Base8, B, none, Y, none, BABYJUB.times(B, w)].map(p => written(BABYJUB, p as Pt))].join(" ")).digest("hex")) % BABYJUB.order;
    const made = { products: { [written(BABYJUB, B)]: { point: written(BABYJUB, Y), e: hex(e), z: hex((w + e * k) % BABYJUB.order) } } };
    check("an account without a registered key is shown to have received nothing", (() => { try { byOwnerProof(made as never, none); return false; } catch (x) { return /registered none/.test((x as Error).message); } })());
}
check("and nothing under another auditor's name", openPCT(byProof(forged, auditorOf(forged)), paid[0]) === null);
for (const k of [undefined, "", "0".repeat(128), "1".repeat(128), 7]) check(`${JSON.stringify(k)} is no public key`, (() => { try { auditorOf({ ...audit, public_key: k } as never); return false; } catch { return true; } })());
check("a key the contract holds twice over, one digit apart, is two keys", egctHolds(byKey(s), stored.egct, 700n) && !egctHolds(byKey(s + 1n), stored.egct, 700n));
console.log(`${n} passed, 0 failed`);
