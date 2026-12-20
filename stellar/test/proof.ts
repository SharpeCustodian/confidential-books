/* The secret a payment's two sides share, shown without the key behind it (src/proof.ts): shown for what it is, and for nothing
   else. No network.
     npx tsx test/proof.ts */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { D, G, H, Q, R, ZERO, affine, commit, ecdh, mul, poseidon, spongeSqueeze, type Point } from "../src/crypto.js";
import { show, shown } from "../../core/same-key.js";
import { GRUMPKIN, opened, opens, prove } from "../src/proof.js";
import { auditedOut, sidesOf, type Ev } from "../src/read.js";

const secret = () => BigInt("0x" + randomBytes(40).toString("hex")) % Q, same = (a: Point | null, b: Point) => a !== null && a.equals(b);
const vk = secret(), PVK = mul(H, vk), Re = mul(H, secret()), p = show(GRUMPKIN, vk, H, Re);
let n = 0; const check = (what: string, ok: boolean) => { assert.ok(ok, what); n++; };

check("the account's own secret is shown", same(shown(GRUMPKIN, p, H, Re, PVK), mul(Re, vk)));
check("each time differently: nothing in it repeats to be compared", show(GRUMPKIN, vk, H, Re).e !== p.e && show(GRUMPKIN, vk, H, Re).point === p.point);
check("another account's is not", shown(GRUMPKIN, p, H, Re, mul(H, secret())) === null);
check("nor another payment's", shown(GRUMPKIN, p, H, mul(H, secret()), PVK) === null);
check("nor one over another generator", shown(GRUMPKIN, p, G, Re, PVK) === null);
const other = affine(mul(Re, secret())), text = other.x.toString(16).padStart(64, "0") + other.y.toString(16).padStart(64, "0");
check("a made-up secret is not taken with a sound proof beside it", shown(GRUMPKIN, { ...p, point: text }, H, Re, PVK) === null);
check("nor one made with another key, whoever made it", shown(GRUMPKIN, show(GRUMPKIN, secret(), H, Re), H, Re, PVK) === null);
for (const k of ["point", "e", "z"] as const) check(`one digit of ${k} changed`, shown(GRUMPKIN, { ...p, [k]: p[k].slice(0, -1) + (p[k].endsWith("1") ? "2" : "1") }, H, Re, PVK) === null);
check("a number written a second way is no second proof", shown(GRUMPKIN, { ...p, z: (BigInt(`0x${p.z}`) + Q).toString(16).padStart(64, "0") }, H, Re, PVK) === null);
check("a point off the curve, or nothing at all, is refused and breaks nothing", shown(GRUMPKIN, { ...p, point: "1".padStart(128, "0") }, H, Re, PVK) === null && shown(GRUMPKIN, { ...p, point: "" }, H, Re, PVK) === null && shown(GRUMPKIN, {} as never, H, Re, PVK) === null);
check("an empty payment key proves nothing of it", shown(GRUMPKIN, { ...p, point: "0".repeat(128) }, H, ZERO, PVK) === null);

// what the account held: its two commitments, opened by an amount and a blinding each
const hex = (x: bigint) => x.toString(16).padStart(64, "0"), [b1, b2] = [secret(), secret()], held = { spend: commit(500n, b1), receive: commit(20n, b2) };
const said = { spend: { amount: "500", blinding: hex(b1) }, receive: { amount: "20", blinding: hex(b2) } }, with_ = (amount: unknown) => ({ ...said, spend: { ...said.spend, amount } }) as typeof said;
check("the balance is what its commitments hold", opened(held, said) === 520n);
for (const x of ["501", "-500", "0x1f4", "", null, String(500n + Q)]) check(`${JSON.stringify(x)} is not what it holds`, opened(held, with_(x)) === null);
check("nor is it, with another blinding, or the two changed over, or with nothing said", opened(held, { ...said, spend: { ...said.spend, blinding: hex(b2) } }) === null && opened(held, { spend: said.receive, receive: said.spend }) === null && opened(held, undefined) === null);

// an auditor both sides are bound to proves what came in: the payment's amount, and nothing of what the payer had left
const bytes = (x: bigint) => Buffer.from(hex(((x % R) + R) % R), "hex"), k = secret(), sigma = secret(), re = secret(), v = 250n, left = 8_750n, A = "GA", B = "GB";
const shared = ecdh(re, mul(H, k)), [mv, mr] = spongeSqueeze(2, D.aud_r, shared, sigma), [sv, sb, sr] = spongeSqueeze(3, D.aud_s, shared, sigma), rT = poseidon(D.transfer_blind, ecdh(re, PVK), sigma), P = affine(mul(H, re));
const paid = (type: string, topics: string[], over = {}): Ev => ({ type, ledger: 1, time: "2026-12-19T00:00:00Z", tx: "t", id: "1", topics, data: { r_e_point: Buffer.concat([bytes(P.x), bytes(P.y)]), sigma: bytes(sigma),
    v_tilde_aud_r: bytes(v + mv), r_tilde_aud_r: bytes(rT + mr), v_tilde_aud_s: bytes(v + sv), b_tilde_aud_s: bytes(left + sb), r_tilde_aud_s: bytes(sr), ...over } });
const proofOf = async (e: Ev, account: string) => (await prove({ own: [e], held: [{ spend: null, receive: null }, { spend: null, receive: null }] } as never, { url: "https://example.org", token: "C", account, key: k, auditor: true, from: 0, until: 4e9, payments: true }, [])).payments[0];
const e = paid("transfer", [A, B]), came = await proofOf(e, B) as { amount: string; blinding: string };
check("what came in is shown by its commitment", opens(commit(v, rT), came) === v && opens(commit(v + 1n, rT), came) === null && opens(commit(v, rT), { ...came, amount: String(v + Q) }) === null && opens(commit(v, rT), undefined) === null);
check("and the proof has nothing else in it: not the secret that opens what the payer had left", Object.keys(came).sort().join() === "amount,blinding,event" && !Object.values(affine(mul(mul(H, re), k))).some(x => JSON.stringify(came).includes(hex(x))));
const went = shown(GRUMPKIN, await proofOf(e, A) as never, H, mul(H, re), mul(H, k))!, Y = affine(went);
check("what the account itself paid is shown by the secret", auditedOut(poseidon(D.ecdh, Y.x, Y.y), e) === v);

// payments by a delegate: the payee's like any other; who set the money aside is not followed, and says so
const by = paid("spender_transfer", ["GS", A, B], { sigma: undefined, sigma_a_new: bytes(sigma) });
check("a delegate's payment is received as any other", JSON.stringify(sidesOf(by, B)) === JSON.stringify([{ out: false, movement: "received", party: A }]) && opens(commit(v, rT), await proofOf(by, B) as never) === v);
check("it is nothing to the delegate's own balance", sidesOf(by, "GS").length === 0 && sidesOf(paid("set_spender", [A, "GS"]), "GS").length === 0);
for (const [type, topics] of [["spender_transfer", ["GS", A, B]], ["set_spender", [A, "GS"]], ["revoke_spender", [A, "GS"]], ["clawback", [A]], ["recovered", ["GO", A]]] as const) assert.throws(() => sidesOf(paid(type, [...topics]), A), /does not follow/, type);
console.log(`${n} passed, 0 failed`);
