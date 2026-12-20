/* The confidential token's cryptography, as the reader needs it (OpenZeppelin stellar-contracts, packages/confidential,
   docs/protocol): Grumpkin over BN254's scalar field, Barretenberg's Pedersen generators, Poseidon2 (width 4, rate 3, the
   spec's sponge with iv = M·2^64), ECDH, the address encoding, and the decryptions. Written from the specification and
   checked against its conformance vectors (test/crypto.ts). Nothing here spends: no spending key is ever used. */
import { Field } from "@noble/curves/abstract/modular";
import { weierstrassPoints } from "@noble/curves/abstract/weierstrass";
import { permute } from "@zkpassport/poseidon2";
import { StrKey } from "@stellar/stellar-sdk";
import { AdapterError } from "../../core/adapter.js";

export const R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;   // BN254 Fr = Grumpkin's base field
export const Q = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47n;   // BN254 Fq = Grumpkin's order
const Fr = Field(R);
const mod = (x: bigint) => ((x % R) + R) % R;

export const Grumpkin = weierstrassPoints({
    a: 0n, b: Fr.neg(17n), Fp: Fr, n: Q, h: 1n,
    Gx: 0x083e7911d835097629f0067531fc15cafd79a89beecb39903f69572c636f4a5an,   // G: derive_generators("DEFAULT_DOMAIN_SEPARATOR")[0]
    Gy: 0x1a7f5efaad7f315c25a918f30cc8d7333fccab7ad7c90f14de81bcc528f9935dn,
    allowInfinityPoint: true,
});
export type Point = InstanceType<typeof Grumpkin.ProjectivePoint>;
export const G: Point = Grumpkin.ProjectivePoint.BASE;
export const H: Point = Grumpkin.ProjectivePoint.fromAffine({                  // index 1: no known discrete log to G
    x: 0x054aa86a73cb8a34525e5bbed6e43ba1198e860f5f3950268f71df4591bde402n,
    y: 0x209dcfbf2cfb57f9f6046f44d71ac6faf87254afc7407c04eb621a6287cac126n,
});
export const ZERO: Point = Grumpkin.ProjectivePoint.ZERO;

/** Scalar multiplication for any scalar, zero included (the identity). */
export const mul = (P: Point, k: bigint): Point => { const n = ((k % Q) + Q) % Q; return n === 0n || P.equals(ZERO) ? ZERO : P.multiply(n); };
/** A point as the chain stores it: 64 bytes, x then y, big-endian; the identity is (0, 0). */
export const pointFromBytes = (b: Uint8Array): Point => {
    const x = BigInt("0x" + Buffer.from(b.slice(0, 32)).toString("hex")), y = BigInt("0x" + Buffer.from(b.slice(32, 64)).toString("hex"));
    if (x === 0n && y === 0n) return ZERO;
    const P = Grumpkin.ProjectivePoint.fromAffine({ x, y }); P.assertValidity(); return P;
};
export const affine = (P: Point) => (P.equals(ZERO) ? { x: 0n, y: 0n } : P.toAffine());
export const fieldFromBytes = (b: Uint8Array) => BigInt("0x" + Buffer.from(b).toString("hex"));

/** Poseidon2 as the spec defines it: absorb the domain tag and inputs in rate-3 blocks (added, not assigned), iv = M·2^64
 *  in the capacity lane, a trailing permutation for a partial block. */
export function poseidon(domain: bigint, ...inputs: bigint[]): bigint {
    const all = [domain, ...inputs].map(mod);
    let state = [0n, 0n, 0n, BigInt(all.length) << 64n];
    let i = 0;
    for (; i + 3 <= all.length; i += 3) state = permute([mod(state[0] + all[i]), mod(state[1] + all[i + 1]), mod(state[2] + all[i + 2]), state[3]]);
    if (i < all.length || all.length === 0) { const s = [...state]; for (let j = 0; i + j < all.length; j++) s[j] = mod(s[j] + all[i + j]); state = permute(s); }
    return state[0];
}
/** The auditor channels' masks: lanes of one permutation of [δ, s, σ, 3·2^64]. */
export const spongeSqueeze = (n: 2 | 3, domain: bigint, s: bigint, sigma: bigint): bigint[] => permute([mod(domain), mod(s), mod(sigma), 3n << 64n]).slice(0, n);

export const D = { addr: 1n, vk: 2n, dvk: 3n, spend_r: 4n, transfer_blind: 5n, transfer_amount: 6n, enc_bal: 7n, enc_allow: 8n, allow_r: 9n,
    esc_dvk: 10n, aud_s: 11n, aud_r: 12n, ecdh: 13n, eph: 14n, esc_allow_r_aud: 17n } as const;

/** ECDH: the shared scalar Poseidon(δ_ecdh, S.x, S.y) of S = a·B. */
export const ecdh = (a: bigint, B: Point): bigint => { const S = affine(mul(B, a)); return poseidon(D.ecdh, S.x, S.y); };
export const commit = (v: bigint, r: bigint): Point => mul(G, v).add(mul(H, r));

/** A Stellar address (G… account or C… contract) as one field: Poseidon(δ_addr, lo, hi) of its 56 ASCII strkey bytes. */
export function addressToField(strkey: string): bigint {
    if (!(StrKey.isValidEd25519PublicKey(strkey) || StrKey.isValidContract(strkey))) throw new Error(`not an account or contract address: ${strkey}`);
    const b = Buffer.from(strkey, "ascii");
    const limb = (o: number) => { let x = 0n; for (let i = 27; i >= 0; i--) x = x * 256n + BigInt(b[o + i]); return x; };
    return poseidon(D.addr, limb(0), limb(28));
}

/** The values the viewing key opens, a field element read as an amount (below 2^127, the token's i128 range). */
export const amountOf = (x: bigint) => { const v = mod(x); if (v >= 1n << 127n) throw new AdapterError("endpoint-failed", "an amount opens to no amount: the event is not as the network took it"); return v; };
export const vkFromSk = (sk: bigint, addrF: bigint) => poseidon(D.vk, sk, addrF);   // used only to make test accounts
