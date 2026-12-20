// cbooks-seal/1: a closed period of books, sealed so that anyone can check it later without trusting whoever sealed it.
//
//   fingerprint  SHA-256 over a manifest of every file in the close (name, size, SHA-256 of each)
//   signatures   SLH-DSA-SHA2-128s (FIPS 205: hash-based, post-quantum) and Ed25519 (classic, for today's tools),
//                both over the same short statement; the seal is valid only if BOTH verify
//   anchor       the fingerprint written on chain from the company's own address: a timestamp that the period's
//                files existed, in this form, no later than that block
//   cbom         which cryptography protects each part of the books ("cryptographic bill of materials")
import { createHash, createPublicKey, randomUUID, verify as edVerify } from "crypto";
import { execFileSync } from "child_process";
import { chmodSync, constants, copyFileSync, existsSync, linkSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";

export const FORMAT = "cbooks-seal/1";
export const SEAL_FILES = new Set(["seal.json", "seal.txt"]);
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Every file of the close except the seal itself, sorted by name. */
export function manifest(dir) {
  return readdirSync(dir)
    .filter((n) => !SEAL_FILES.has(n) && statSync(join(dir, n)).isFile())
    .map((n) => { if (/[\x00-\x1f\x7f]/.test(n)) throw new Error(`a file's name is one line of text: ${JSON.stringify(n)}`); return n; })
    .sort()
    .map((name) => {
      const b = readFileSync(join(dir, name));
      return { name, bytes: b.length, sha256: sha256(b) };
    });
}
/** One line per file, fixed format, then hashed. */
export const fingerprintOf = (files) => sha256(files.map((f) => `${f.sha256}  ${f.bytes}  ${f.name}\n`).join(""));

/** The exact bytes both signatures cover. */
export function statement({ account, period, fingerprint, pqKeyHash, edKeyHash }) {
  return Buffer.from(
    `${FORMAT}\naccount: ${account}\nperiod: ${period.from} to ${period.to}\nfingerprint: ${fingerprint}\n` +
      `slh-dsa key: ${pqKeyHash}\ned25519 key: ${edKeyHash}\n`,
  );
}
/** What goes on chain: short enough for one transaction's data field. */
export const anchorText = ({ account, period, fingerprint, pqKeyHash }) =>
  `cbooks:v1:${account}:${period.from.slice(0, 10)}..${period.to.slice(0, 10)}:${fingerprint}:${pqKeyHash.slice(0, 16)}`;

// --- OpenSSL helpers (the auditor can run these same commands by hand)
// OpenSSL 3.5 or later (the first with SLH-DSA). macOS ships LibreSSL as `openssl`: point OPENSSL at a real one
// (Homebrew: /opt/homebrew/bin/openssl).
export const OPENSSL = process.env.OPENSSL ?? "openssl";
export const ossl = (...a) => execFileSync(OPENSSL, a, { stdio: ["ignore", "pipe", "pipe"] }).toString();
/** Stops with a plain message when the OpenSSL found cannot do SLH-DSA. */
export function requireSlhDsa() {
  let v = "";
  try { v = ossl("version").trim(); } catch { throw new Error(`no OpenSSL at "${OPENSSL}": set OPENSSL to OpenSSL 3.5 or later`); }
  const m = /^OpenSSL (\d+)\.(\d+)/.exec(v);
  if (!m || Number(m[1]) < 3 || (Number(m[1]) === 3 && Number(m[2]) < 5)) throw new Error(`${v} cannot do SLH-DSA: set OPENSSL to OpenSSL 3.5 or later`);
  return v;
}
export function osslVerify(pubDerFile, msgFile, sigFile) {
  try {
    return /Verified Successfully/.test(ossl("pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", pubDerFile, "-in", msgFile, "-rawin", "-sigfile", sigFile));
  } catch {
    return false;
  }
}
export const rawSlhPub = (spkiDer) => spkiDer.subarray(spkiDer.length - 32);
export function edVerifyDer(spkiDer, msg, sig) {
  return edVerify(null, msg, createPublicKey({ key: spkiDer, format: "der", type: "spki" }), sig);
}

/** Cryptographic bill of materials: what protects the seal itself. */
export const CBOM_SEAL = [
  { part: "file fingerprint", crypto: "SHA-256", quantum: "post-quantum at 128-bit strength (Grover)" },
  { part: "seal signature", crypto: "SLH-DSA-SHA2-128s (FIPS 205, hash-based only)", quantum: "post-quantum" },
  { part: "seal signature, for today's tools", crypto: "Ed25519", quantum: "classic" },
];
/** The same for books read from Zama confidential tokens on Ethereum, with what protects the amounts and the anchor. */
export const CBOM_ZAMA = [
  { part: "amounts on chain (balances, transfers, batch deposits)", crypto: "Zama TFHE (LWE, lattice-based)", quantum: "no known quantum attack; lattices are under active new research (Nov 2026)" },
  { part: "decrypted amounts sent to Books (Zama key service, delegated user decryption)", crypto: "ML-KEM-512 (FIPS 203), read in the relayer SDK", quantum: "post-quantum" },
  { part: "permission for Books to read (ACL delegation, signed by the depositor)", crypto: "Ethereum transaction, secp256k1 ECDSA", quantum: "classic: a large quantum computer could forge it" },
  { part: "Books' decryption request (EIP-712 signature by the delegate)", crypto: "secp256k1 ECDSA", quantum: "classic" },
  ...CBOM_SEAL,
  { part: "on-chain anchor (timestamp)", crypto: "Ethereum transaction (secp256k1) + the chain's history", quantum: "the signature is classic; the time rests on the chain's history" },
];

/** A file that is made once and then never replaced, whoever else is making it at that moment: `make` writes it under a name of its own,
    beside its place, and the first to be put there stays (core/whole.ts does the same). No one but its owner can read it. */
export function once(path, make) {
  if (existsSync(path)) return;
  const part = `${path}.${randomUUID().slice(0, 8)}.part`, first = (put) => { try { put(); } catch (e) { if (e.code !== "EEXIST") throw e; } };
  try {
    writeFileSync(part, "", { mode: 0o600, flag: "wx" });          // readable by no one else before there is anything in it
    make(part);
    chmodSync(part, 0o600);
    try { first(() => linkSync(part, path)); }
    // a disk that knows no second name for a file: once still, though not whole
    catch (e) { if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes(e.code)) throw e; first(() => copyFileSync(part, path, constants.COPYFILE_EXCL)); }
  } finally { rmSync(part, { force: true }); }
}
