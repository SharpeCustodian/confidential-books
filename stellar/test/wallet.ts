/* A minimal TEST wallet for OpenZeppelin's Stellar confidential token: enough to register, deposit, merge, transfer and
   withdraw on testnet so the reader has real events to read. It follows the protocol's wallet rules
   (docs/protocol/wallet-state.md) and builds each circuit's inputs from docs/protocol/operations; proofs are made with
   the pinned toolchain (nargo 1.0.0-beta.11, bb 0.87.0, UltraHonk, Keccak transcript, non-zk). Not a reader: it holds
   the spending key. Used by test/scenario.ts only. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { xdr } from "@stellar/stellar-sdk";
import { D, H, Q, R, addressToField, affine, commit, ecdh, mul, poseidon, spongeSqueeze, vkFromSk, type Point } from "../src/crypto.js";

export const OZ = process.env.OZ!, CFG = process.env.CFG!;
const CIRCUITS = `${OZ}/packages/confidential/circuits`;
const HOME = process.env.HOME!;
const modr = (x: bigint) => ((x % R) + R) % R;
export const sample = (): bigint => { for (;;) { const b = randomBytes(32); b[0] &= 0x3f; const x = BigInt("0x" + b.toString("hex")); if (x < R && x !== 0n) return x; } };
const h32 = (x: bigint) => Buffer.from(modr(x).toString(16).padStart(64, "0"), "hex");
const p64 = (P: Point) => { const a = affine(P); return Buffer.concat([h32(a.x), h32(a.y)]); };
const hex = (x: bigint) => "0x" + x.toString(16).padStart(64, "0");

/** Prove one circuit: inputs → Prover.toml → nargo execute → bb prove (Keccak transcript, non-zk). */
function prove(circuit: "register" | "transfer" | "withdraw", inputs: Record<string, bigint>): Buffer {
    const tag = `p${Date.now()}${randomBytes(3).toString("hex")}`;
    writeFileSync(`${CIRCUITS}/${circuit}/${tag}.toml`, Object.entries(inputs).map(([k, v]) => `${k} = "${hex(modr(v))}"`).join("\n") + "\n");
    const env = { ...process.env, PATH: `${HOME}/.nargo/bin:${HOME}/.bb:${process.env.PATH}` };
    execFileSync("nargo", ["execute", "--package", `circuit_${circuit}`, "--prover-name", tag, tag], { cwd: CIRCUITS, env, stdio: "pipe" });
    const out = mkdtempSync(`${tmpdir()}/proof-`);
    execFileSync("bb", ["prove", "-s", "ultra_honk", "--oracle_hash", "keccak", "-b", `target/circuit_${circuit}.json`, "-w", `target/${tag}.gz`, "-o", out], { cwd: CIRCUITS, env, stdio: "pipe" });
    return readFileSync(`${out}/proof`);
}

/** A contracttype struct as Soroban encodes it: a map with symbol keys in sorted order. */
const struct = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(fields).sort().map(k => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k] })));
const bytes = (b: Buffer) => xdr.ScVal.scvBytes(b);
const data = (payload: Record<string, Buffer>, proof: Buffer) => struct({ payload: struct(Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, bytes(v)]))), proof: bytes(proof) }).toXDR();

function cli(args: string[]): string {
    try { return execFileSync("stellar", ["--config-dir", CFG, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 }).toString().trim(); }
    catch (e) { const err = e as { stderr?: Buffer }; throw new Error(`stellar ${args.slice(0, 8).join(" ")} …: ${err.stderr?.toString().split("\n").filter(l => !/dotenv|^\s*\+|^\s*$/.test(l)).slice(-12).join("\n")}`); }
}
export const invoke = (id: string, source: string, fn: string, args: string[], payload?: Uint8Array) => {
    const extra: string[] = [];
    if (payload) { const f = `${mkdtempSync(`${tmpdir()}/data-`)}/data.bin`; writeFileSync(f, payload); extra.push("--data-file-path", f); }
    return cli(["contract", "invoke", "--id", id, "--source", source, "--network", "testnet", "--send", "yes", "--", fn, ...args, ...extra]);
};

export class Wallet {
    sk = sample(); vk: bigint; Y: Point; PVK: Point;
    vs = 0n; rs = 0n; vr = 0n; rr = 0n;      // the openings of the spendable and receiving commitments
    constructor(public name: string, public address: string, public token: string, public addrF: bigint, public audKey: Point) {
        this.vk = vkFromSk(this.sk, addrF); this.Y = mul(H, this.sk); this.PVK = mul(H, this.vk);
    }
    register() {
        const Ya = affine(this.Y), Pa = affine(this.PVK);
        const proof = prove("register", { sk: this.sk, y_x: Ya.x, y_y: Ya.y, pvk_x: Pa.x, pvk_y: Pa.y, addr_f: this.addrF, _acct_f: addressToField(this.address) });
        invoke(this.token, this.name, "register", ["--account", this.address, "--auditor_id", "0"], data({ y: p64(this.Y), pvk: p64(this.PVK) }, proof));
    }
    deposit(amount: bigint) { invoke(this.token, this.name, "deposit", ["--from", this.address, "--to", this.address, "--amount", String(amount)]); this.vr += amount; }
    merge() { invoke(this.token, this.name, "merge", ["--account", this.address]); this.vs += this.vr; this.rs = (this.rs + this.rr) % Q; this.vr = this.rr = 0n; }
    receive(vt: bigint, r: bigint) { this.vr += vt; this.rr = (this.rr + r) % Q; }
    private spendInputs() { const Ya = affine(this.Y), C = affine(commit(this.vs, this.rs)); return { sk: this.sk, v: this.vs, r_lo: this.rs & ((1n << 128n) - 1n), r_hi: this.rs >> 128n, c_spend_x: C.x, c_spend_y: C.y, y_x: Ya.x, y_y: Ya.y, addr_f: this.addrF }; }
    transfer(to: Wallet, vt: bigint) {
        const sigma = sample(), re = poseidon(D.eph, this.vk, sigma), Re = mul(H, re);
        const s = ecdh(re, to.PVK), rT = poseidon(D.transfer_blind, s, sigma), CT = commit(vt, rT);
        const vTilde = modr(vt + poseidon(D.transfer_amount, s, sigma));
        const vNew = this.vs - vt, rNew = poseidon(D.spend_r, this.vk, sigma), CN = commit(vNew, rNew);
        const bTilde = modr(vNew + poseidon(D.enc_bal, this.vk, sigma));
        const mr = spongeSqueeze(2, D.aud_r, ecdh(re, to.audKey), sigma), ms = spongeSqueeze(3, D.aud_s, ecdh(re, this.audKey), sigma);
        const c = { v_tilde_aud_r: modr(vt + mr[0]), r_tilde_aud_r: modr(rT + mr[1]), v_tilde_aud_s: modr(vt + ms[0]), b_tilde_aud_s: modr(vNew + ms[1]), r_tilde_aud_s: modr(rNew + ms[2]) };
        const [Pb, Kr, Ks, Na, Ta, Ra] = [to.PVK, to.audKey, this.audKey, CN, CT, Re].map(affine);
        const proof = prove("transfer", { ...this.spendInputs(), v_transfer: vt, r_e: re, pvk_b_x: Pb.x, pvk_b_y: Pb.y,
            k_aud_r_x: Kr.x, k_aud_r_y: Kr.y, k_aud_s_x: Ks.x, k_aud_s_y: Ks.y, c_spend_new_x: Na.x, c_spend_new_y: Na.y, c_transfer_x: Ta.x, c_transfer_y: Ta.y,
            r_e_x: Ra.x, r_e_y: Ra.y, v_tilde: vTilde, b_tilde: bTilde, sigma, ...c });
        invoke(this.token, this.name, "confidential_transfer", ["--from", this.address, "--to", to.address], data({ c_spend_new: p64(CN), c_transfer: p64(CT), r_e_point: p64(Re),
            v_tilde: h32(vTilde), b_tilde: h32(bTilde), sigma: h32(sigma), v_tilde_aud_r: h32(c.v_tilde_aud_r), r_tilde_aud_r: h32(c.r_tilde_aud_r),
            v_tilde_aud_s: h32(c.v_tilde_aud_s), b_tilde_aud_s: h32(c.b_tilde_aud_s), r_tilde_aud_s: h32(c.r_tilde_aud_s) }, proof));
        this.vs = vNew; this.rs = rNew;
        to.receive(vt, rT);
    }
    withdraw(amount: bigint) {
        const sigma = sample(), re = poseidon(D.eph, this.vk, sigma), Re = mul(H, re);
        const vNew = this.vs - amount, rNew = poseidon(D.spend_r, this.vk, sigma), CN = commit(vNew, rNew);
        const bTilde = modr(vNew + poseidon(D.enc_bal, this.vk, sigma));
        const ms = spongeSqueeze(3, D.aud_s, ecdh(re, this.audKey), sigma);
        const c = { b_tilde_aud_s: modr(vNew + ms[1]), r_tilde_aud_s: modr(rNew + ms[2]) };
        const [Ks, Na, Ra] = [this.audKey, CN, Re].map(affine);
        const proof = prove("withdraw", { ...this.spendInputs(), r_e: re, k_aud_s_x: Ks.x, k_aud_s_y: Ks.y, a: amount, c_spend_new_x: Na.x, c_spend_new_y: Na.y,
            sigma, b_tilde: bTilde, r_e_x: Ra.x, r_e_y: Ra.y, ...c });
        invoke(this.token, this.name, "withdraw", ["--from", this.address, "--to", this.address, "--amount", String(amount)], data({ c_spend_new: p64(CN), b_tilde: h32(bTilde),
            r_e_point: p64(Re), sigma: h32(sigma), b_tilde_aud_s: h32(c.b_tilde_aud_s), r_tilde_aud_s: h32(c.r_tilde_aud_s) }, proof));
        this.vs = vNew; this.rs = rNew;
    }
}
export { addressToField };
