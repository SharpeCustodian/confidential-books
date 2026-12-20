// Seal a closed period:  node seal.mjs <close-dir> --account <account> --from ISO --to ISO [--keys DIR] [--rail zama] [--anchor --rpc URL]
// Make the keys only, and print which they are (the SHA-256 of the SLH-DSA key), or find that they cannot be made here:
//   node seal.mjs --ready --keys DIR
//
// The account is an EVM address, or any network's account as one line of text (CAIP-10). --rail zama adds to the cbom what
// protects Zama's own amounts; without it the cbom speaks for the seal alone.
//
// Keys: an SLH-DSA-SHA2-128s key made by OpenSSL and an Ed25519 key, created on first use in --keys (default
// ~/.cbooks/seal/<account>). Keep them out of any repository. With --anchor, the fingerprint is written on chain in a
// zero-value transaction from the account's own address to itself: --rpc (or ANCHOR_RPC_URL) names the chain, and the
// account's key comes from ANCHOR_MNEMONIC_FILE at index ANCHOR_INDEX (0 by default).
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign as edSign } from "crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";
import { ethers } from "ethers";
import { FORMAT, CBOM_SEAL, CBOM_ZAMA, manifest, fingerprintOf, statement, anchorText, sha256, ossl, OPENSSL, rawSlhPub, edVerifyDer, once, requireSlhDsa } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const ready = args.includes("--ready"), dir = ready ? null : resolve(args[0]);
const account = /^0x[0-9a-fA-F]{40}$/.test(opt("account") ?? "") ? ethers.getAddress(opt("account")) : opt("account");
const period = { from: opt("from"), to: opt("to") };
if (!ready && !/^[!-~]+( [!-~]+)*$/.test(account ?? "")) throw new Error("--account is required: an account, on one line");
if (!ready && (!period.from || !period.to)) throw new Error("--from and --to are required (ISO times)");
if (ready && !opt("keys")) throw new Error("--ready needs --keys");
if (opt("rail") && opt("rail") !== "zama") throw new Error(`no cbom is written for the rail ${opt("rail")}`);

// --- keys (made once, kept out of git)
requireSlhDsa();
const kdir = resolve(opt("keys") ?? join(homedir(), ".cbooks", "seal", account.toLowerCase()));
mkdirSync(kdir, { recursive: true, mode: 0o700 });
const slhKey = join(kdir, "slh-dsa-sha2-128s.key.pem"), slhPub = join(kdir, "slh-dsa-sha2-128s.pub.der");
// each is put in its place whole, and once: half a key would never be replaced, and one that another has begun to use must not be
once(slhKey, (part) => ossl("genpkey", "-algorithm", "SLH-DSA-SHA2-128s", "-out", part));
// the public half follows from the other: one that was stopped before it was written is made again
once(slhPub, (part) => ossl("pkey", "-in", slhKey, "-pubout", "-outform", "DER", "-out", part));
const edKey = join(kdir, "ed25519.key.pem"), edPub = join(kdir, "ed25519.pub.der");
once(edKey, (part) => writeFileSync(part, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })));
once(edPub, (part) => writeFileSync(part, createPublicKey(readFileSync(edKey)).export({ type: "spki", format: "der" })));
const slhPubDer = readFileSync(slhPub), edPubDer = readFileSync(edPub);
const pqKeyHash = sha256(slhPubDer), edKeyHash = sha256(edPubDer);
if (ready) { console.log(pqKeyHash); process.exit(0); }

// --- fingerprint and the statement both signatures cover
const files = manifest(dir);
const fingerprint = fingerprintOf(files);
const msg = statement({ account, period, fingerprint, pqKeyHash, edKeyHash });
const tmp = mkdtempSync(join(tmpdir(), "seal-"));
writeFileSync(join(tmp, "statement"), msg);
ossl("pkeyutl", "-sign", "-inkey", slhKey, "-in", join(tmp, "statement"), "-rawin", "-out", join(tmp, "slh.sig"));
const slhSig = readFileSync(join(tmp, "slh.sig"));
rmSync(tmp, { recursive: true });
const edSig = edSign(null, msg, createPrivateKey(readFileSync(edKey)));

// self-check with the second implementation before anything is written
if (!slh_dsa_sha2_128s.verify(slhSig, msg, rawSlhPub(slhPubDer))) throw new Error("noble does not accept OpenSSL's SLH-DSA signature");
if (!edVerifyDer(edPubDer, msg, edSig)) throw new Error("Ed25519 self-check failed");

const seal = {
  format: FORMAT,
  account,
  period,
  files,
  fingerprint,
  statement: msg.toString(),
  signatures: [
    { alg: "SLH-DSA-SHA2-128s", standard: "FIPS 205", signedWith: ossl("version").trim(), publicKeySpkiDer: slhPubDer.toString("base64"), publicKeySha256: pqKeyHash, signature: slhSig.toString("base64") },
    { alg: "Ed25519", standard: "RFC 8032", publicKeySpkiDer: edPubDer.toString("base64"), publicKeySha256: edKeyHash, signature: edSig.toString("base64") },
  ],
  anchor: null,
  cbom: opt("rail") === "zama" ? CBOM_ZAMA : CBOM_SEAL,
  howToCheckByHand: [
    "save `statement` exactly as a file, the SLH-DSA signature (base64-decoded) as slh.sig and its key as pub.der",
    `${OPENSSL.split("/").pop()} pkeyutl -verify -pubin -keyform DER -inkey pub.der -in statement -rawin -sigfile slh.sig`,
    "recompute each file's SHA-256, then SHA-256 of the lines '<sha256>  <bytes>  <name>\\n' sorted by name = fingerprint",
  ],
};

// --- anchor on chain, from the account's own address
if (args.includes("--anchor")) {
  const rpc = opt("rpc") ?? process.env.ANCHOR_RPC_URL;
  if (!rpc) throw new Error("--anchor needs --rpc URL or ANCHOR_RPC_URL");
  const phrase = readFileSync(process.env.ANCHOR_MNEMONIC_FILE, "utf8").trim();
  const provider = new ethers.JsonRpcProvider(rpc);
  const w = ethers.HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/0'/0/${process.env.ANCHOR_INDEX ?? "0"}`).connect(provider);
  if (w.address !== account) throw new Error(`the anchoring key is ${w.address}, not the account ${account}`);
  const net = await provider.getNetwork();
  const text = anchorText({ account, period, fingerprint, pqKeyHash });
  const tx = await w.sendTransaction({ to: account, value: 0n, data: ethers.hexlify(ethers.toUtf8Bytes(text)) });
  const r = await tx.wait();
  const b = await provider.getBlock(r.blockNumber);
  seal.anchor = { chain: net.name, chainId: Number(net.chainId), tx: r.hash, block: r.blockNumber, blockTime: new Date(b.timestamp * 1000).toISOString(), from: account, data: text };
}

writeFileSync(join(dir, "seal.json"), JSON.stringify(seal, null, 2) + "\n");
console.log(`sealed ${files.length} file${files.length === 1 ? "" : "s"}, fingerprint ${fingerprint}`);
console.log(`SLH-DSA signature ${slhSig.length} bytes, Ed25519 ${edSig.length} bytes; key ${pqKeyHash.slice(0, 16)}…`);
if (seal.anchor) console.log(`anchored on chain ${seal.anchor.chainId}: tx ${seal.anchor.tx}, block ${seal.anchor.block} (${seal.anchor.blockTime})`);
