// Check a sealed period without trusting the software that made it:  node verify.mjs <close-dir> [--rpc URL]
//
// --rpc (or ANCHOR_RPC_URL) is an endpoint for the chain the anchor is on; without one the anchor is not checked.
// Needs OpenSSL 3.5 or later as OPENSSL (see lib.mjs).
//
// 1. every file's SHA-256 and the fingerprint are recomputed from the files on disk;
// 2. the signed statement is rebuilt from those and must match the one in the seal;
// 3. the SLH-DSA signature must verify in TWO independent implementations (noble in JS, OpenSSL in C);
// 4. the Ed25519 signature must verify;
// 5. the anchor transaction must exist on chain, sent from the account, carrying exactly this fingerprint.
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { ethers } from "ethers";
import { FORMAT, manifest, fingerprintOf, statement, anchorText, sha256, osslVerify, rawSlhPub, edVerifyDer, requireSlhDsa } from "./lib.mjs";

requireSlhDsa();

const args = process.argv.slice(2);
const dir = resolve(args[0]);
const rpc = args.includes("--rpc") ? args[args.indexOf("--rpc") + 1] : process.env.ANCHOR_RPC_URL;
const seal = JSON.parse(readFileSync(join(dir, "seal.json"), "utf8"));
const out = [];
const check = (what, ok, detail = "") => { out.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`); };

check("format", seal.format === FORMAT, seal.format);

// 1. files
const now = manifest(dir);
const was = new Map(seal.files.map((f) => [f.name, f]));
for (const f of now) {
  const s = was.get(f.name);
  if (!s) check(`file ${f.name}`, false, "not in the seal (added after sealing)");
  else if (s.sha256 !== f.sha256) check(`file ${f.name}`, false, "CHANGED since sealing");
  was.delete(f.name);
}
for (const name of was.keys()) check(`file ${name}`, false, "MISSING (in the seal, not on disk)");
const fingerprint = fingerprintOf(now);
check(`fingerprint of the ${now.length} file${now.length === 1 ? "" : "s"} on disk`, fingerprint === seal.fingerprint, fingerprint.slice(0, 16) + "…");

// 2. statement
const [slh, ed] = seal.signatures;
const slhDer = Buffer.from(slh.publicKeySpkiDer, "base64"), edDer = Buffer.from(ed.publicKeySpkiDer, "base64");
check("key fingerprints match the keys in the seal", sha256(slhDer) === slh.publicKeySha256 && sha256(edDer) === ed.publicKeySha256);
const msg = statement({ account: seal.account, period: seal.period, fingerprint, pqKeyHash: sha256(slhDer), edKeyHash: sha256(edDer) });
check("signed statement rebuilt from the files", msg.toString() === seal.statement);

// 3. SLH-DSA, two implementations
const sig = Buffer.from(slh.signature, "base64");
check("SLH-DSA-SHA2-128s signature, noble (JS)", slh_dsa_sha2_128s.verify(sig, msg, rawSlhPub(slhDer)));
const tmp = mkdtempSync(join(tmpdir(), "verify-"));
writeFileSync(join(tmp, "statement"), msg); writeFileSync(join(tmp, "slh.sig"), sig); writeFileSync(join(tmp, "pub.der"), slhDer);
check("SLH-DSA-SHA2-128s signature, OpenSSL (C)", osslVerify(join(tmp, "pub.der"), join(tmp, "statement"), join(tmp, "slh.sig")));
rmSync(tmp, { recursive: true });

// 4. Ed25519
check("Ed25519 signature", edVerifyDer(edDer, msg, Buffer.from(ed.signature, "base64")));

// 5. anchor
if (!seal.anchor) console.log("----  no on-chain anchor in this seal");
else if (!rpc) console.log("----  anchor not checked (no --rpc / ANCHOR_RPC_URL)");
else {
  const p = new ethers.JsonRpcProvider(rpc);
  const net = await p.getNetwork();
  check("anchor endpoint is on the anchor's chain", Number(net.chainId) === seal.anchor.chainId, `chain ${net.chainId}`);
  const tx = await p.getTransaction(seal.anchor.tx);
  const expect = anchorText({ account: seal.account, period: seal.period, fingerprint, pqKeyHash: sha256(slhDer) });
  const data = tx ? ethers.toUtf8String(tx.data) : null;
  check("anchor transaction exists on chain", Boolean(tx && tx.blockNumber), seal.anchor.tx.slice(0, 12) + "…");
  if (tx) {
    check("anchor sent from the account", tx.from === seal.account, tx.from);
    check("anchor carries this fingerprint and key", data === expect);
    const b = await p.getBlock(tx.blockNumber);
    const t = new Date(b.timestamp * 1000).toISOString();
    check("anchor block is after the period ended", b.timestamp * 1000 >= Date.parse(seal.period.to), `block ${tx.blockNumber}, ${t}`);
    console.log(`      these files existed, exactly as they are, no later than ${t}`);
  }
}
const ok = out.every(Boolean);
console.log(ok ? "\nSEAL VALID" : "\nSEAL NOT VALID");
process.exitCode = ok ? 0 : 1;
