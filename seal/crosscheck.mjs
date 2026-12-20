// Two independent SLH-DSA-SHA2-128s implementations must agree: noble (JS, self-audited) and OpenSSL (C).
// OpenSSL signs -> noble verifies; noble signs -> OpenSSL verifies; a changed byte must fail both ways.
//   node crosscheck.mjs [path-to-openssl]   (default: OPENSSL, else `openssl`; needs 3.5 or later)
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const O = process.argv[2] ?? process.env.OPENSSL ?? "openssl";
const dir = mkdtempSync(join(tmpdir(), "slh-"));
const f = (n) => join(dir, n);
const ossl = (...a) => execFileSync(O, a, { stdio: ["ignore", "pipe", "pipe"] }).toString();
const osslVerify = (pubDer, msgFile, sigFile) => {
  try { return /Verified Successfully/.test(ossl("pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", pubDer, "-in", msgFile, "-rawin", "-sigfile", sigFile)); }
  catch { return false; }
};
const results = [];
const check = (what, ok) => { results.push([what, ok]); console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); };

const msg = Buffer.from("cbooks-seal/1 test message " + new Date().toISOString());
writeFileSync(f("m"), msg);
const bad = Buffer.from(msg); bad[5] ^= 1;
writeFileSync(f("bad"), bad);

// 1. OpenSSL signs, noble verifies
ossl("genpkey", "-algorithm", "SLH-DSA-SHA2-128s", "-out", f("o.key"));
ossl("pkey", "-in", f("o.key"), "-pubout", "-outform", "DER", "-out", f("o.pub.der"));
ossl("pkeyutl", "-sign", "-inkey", f("o.key"), "-in", f("m"), "-rawin", "-out", f("o.sig"));
const spki = readFileSync(f("o.pub.der"));
const oPub = spki.subarray(spki.length - 32); // raw key: PK.seed || PK.root
const oSig = readFileSync(f("o.sig"));
check(`OpenSSL signature (${oSig.length} bytes) verified by noble`, slh_dsa_sha2_128s.verify(oSig, msg, oPub));
check("noble rejects OpenSSL's signature on a changed message", !slh_dsa_sha2_128s.verify(oSig, bad, oPub));

// 2. noble signs, OpenSSL verifies (same SPKI header, noble's raw key)
const kp = slh_dsa_sha2_128s.keygen();
const nSig = slh_dsa_sha2_128s.sign(msg, kp.secretKey);
writeFileSync(f("n.sig"), nSig);
writeFileSync(f("n.pub.der"), Buffer.concat([spki.subarray(0, spki.length - 32), Buffer.from(kp.publicKey)]));
check(`noble signature (${nSig.length} bytes) verified by OpenSSL`, osslVerify(f("n.pub.der"), f("m"), f("n.sig")));
check("OpenSSL rejects noble's signature on a changed message", !osslVerify(f("n.pub.der"), f("bad"), f("n.sig")));

console.log(`\nOpenSSL: ${ossl("version").trim()}`);
process.exitCode = results.every(([, ok]) => ok) ? 0 : 1;
