// The seal's own test: seal a small close with throwaway keys, check it, then change one amount and one signature
// byte and check that each is caught.   OPENSSL=<3.5+> node test.mjs
import { execFileSync } from "child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const here = import.meta.dirname;
const run = (script, ...a) => {
  try { return { ok: true, out: execFileSync("node", [join(here, script), ...a], { stdio: ["ignore", "pipe", "pipe"] }).toString() }; }
  catch (e) { return { ok: false, out: (e.stdout ?? "").toString() + (e.stderr ?? "").toString() }; }
};
const results = [];
const check = (what, ok) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); };

const work = mkdtempSync(join(tmpdir(), "cbooks-seal-test-"));
const close = join(work, "close"), keys = join(work, "keys");
cpSync(join(here, "..", "samples", "sepolia-vault-month"), close, { recursive: true });
const account = "0x2142017EdA718C95bCDe057CDE531Ee2Cd809f42";
const sealed = run("seal.mjs", close, "--account", account, "--from", "2026-12-03T07:06:00Z", "--to", "2026-12-03T09:10:01Z", "--keys", keys);
check("seals a close with fresh keys", sealed.ok);
check("its seal checks out", run("verify.mjs", close).ok);

const journal = join(close, "journal.csv");
const original = readFileSync(journal, "utf8");
writeFileSync(journal, original.replace("60000.000000", "60000.010000"));
const changed = run("verify.mjs", close);
check("one cent changed in the journal is caught", !changed.ok && /journal\.csv.*CHANGED/.test(changed.out));
writeFileSync(journal, original);

const sealFile = join(close, "seal.json");
const seal = JSON.parse(readFileSync(sealFile, "utf8"));
const sig = Buffer.from(seal.signatures[0].signature, "base64"); sig[100] ^= 1;
seal.signatures[0].signature = sig.toString("base64");
writeFileSync(sealFile, JSON.stringify(seal, null, 2));
const flipped = run("verify.mjs", close);
check("one flipped bit in the post-quantum signature is caught", !flipped.ok && /FAIL\s+SLH-DSA/.test(flipped.out));

check("the two SLH-DSA implementations agree (crosscheck)", run("crosscheck.mjs").ok);
console.log(results.every(Boolean) ? "\nALL PASS" : "\nFAILED");
process.exitCode = results.every(Boolean) ? 0 : 1;
