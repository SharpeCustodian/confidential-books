/* The reader's cryptography against the specification's conformance vectors (packages/confidential/circuits/lib/testdata): a port
   is correct iff it reproduces every output. VECTORS=<that folder>. */
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import { G, H, Q, commit, ecdh, poseidon, spongeSqueeze, mul, affine, addressToField, D } from "../src/crypto.js";

const dir = process.env.VECTORS!;
const hex = (x: bigint) => "0x" + x.toString(16).padStart(64, "0");
const eq = (a: string, b: bigint) => BigInt(a) === b;
const pt = (s: string) => (s === "H" ? H : s === "G" ? G : (() => { throw new Error(s); })());
let n = 0;
const check: Record<string, (i: any) => any> = {
    poseidon_with_domain: i => poseidon(BigInt(i.domain), ...i.inputs.map(BigInt)),
    ecdh: i => ecdh(BigInt(i.scalar), typeof i.point === "string" ? pt(i.point) : null as never),
    sponge_squeeze_2: i => spongeSqueeze(2, BigInt(i.d), BigInt(i.s), BigInt(i.sigma)),
    sponge_squeeze_3: i => spongeSqueeze(3, BigInt(i.d), BigInt(i.s), BigInt(i.sigma)),
    encrypt_amount: i => BigInt(i.v_transfer) + poseidon(D.transfer_amount, BigInt(i.s), BigInt(i.sigma)),
    encrypt_balance: i => BigInt(i.v_new ?? i.v ?? i.value) + poseidon(D.enc_bal, BigInt(i.vk), BigInt(i.sigma)),
    address_to_field: i => addressToField(i.strkey),
    vk_from_sk: i => poseidon(D.vk, BigInt(i.sk), BigInt(i.wrap ?? i.addr_f)),
    pvk_from_vk: i => affine(mul(H, BigInt(i.vk))),
    commit: i => affine(commit(BigInt(i.value), BigInt(i.randomness))),
    derive_spend_r: i => poseidon(D.spend_r, BigInt(i.vk), BigInt(i.sigma)),
    derive_transfer_blind: i => poseidon(D.transfer_blind, BigInt(i.s), BigInt(i.sigma)),
    scalar_mul: i => affine(mul(typeof i.point === "string" ? pt(i.point) : null as never, BigInt(i.scalar))),
};
const same = (want: any, got: any): boolean => Array.isArray(want) ? want.every((w, k) => same(w, got[k])) : typeof want === "object" ? same(want.x, got.x) && same(want.y, got.y) : eq(want, BigInt(got) % (want.length > 66 ? 1n << 300n : 1n << 300n));
for (const f of readdirSync(dir).filter(f => f.endsWith(".json"))) {
    const name = f.replace(".json", ""), fn = check[name];
    const d = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
    if (!fn) { console.log(`  - ${name}: not used by the reader (${d.vectors.length} vectors)`); continue; }
    for (const v of d.vectors) {
        let got; try { got = fn(v.inputs); } catch (e) { throw new Error(`${name} ${JSON.stringify(v.inputs)}: ${e}`); }
        if (got === null) continue;
        assert.ok(same(v.output, got), `${name}: ${JSON.stringify(v.inputs)} → want ${JSON.stringify(v.output)}, got ${JSON.stringify(got, (_, x) => typeof x === "bigint" ? hex(x) : x)}`);
        n++;
    }
    console.log(`  ✓ ${name}: ${d.vectors.length} vectors`);
}
console.log(`✓ ${n} conformance vectors reproduced`);
