// The seal's own test: seal a small close with throwaway keys, check it, then change one amount and one signature
// byte and check that each is caught.   OPENSSL=<3.5+> node test.mjs
import { execFile, execFileSync } from "child_process";
import { createServer } from "http";
import fs, { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { syncBuiltinESMExports } from "module";
import { tmpdir } from "os";
import { join } from "path";
import { ethers } from "ethers";
import { anchorText, fingerprintOf, manifest, once, sha256, statement } from "./lib.mjs";

const here = import.meta.dirname;
const run = (script, ...a) => {
  try { return { ok: true, out: execFileSync("node", [join(here, script), ...a], { stdio: ["ignore", "pipe", "pipe"] }).toString() }; }
  catch (e) { return { ok: false, out: (e.stdout ?? "").toString() + (e.stderr ?? "").toString() }; }
};
const results = [], began = Date.now();
const check = (what, ok) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); };

// the published month as whoever clones this finds it, before anything here touches it: its own seal, not one made in this test
check("the sample month's published seal checks out, as its README says to check it", run("verify.mjs", join(here, "..", "samples", "sepolia-vault-month")).ok);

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
// each signature by itself: what fails is that one, in every implementation that looks at it, and nothing else
for (const [i, what, at, fails] of [[0, "the post-quantum signature is caught, by both that look at it", 100, "SLH-DSA-SHA2-128s signature, noble (JS); SLH-DSA-SHA2-128s signature, OpenSSL (C)"], [1, "the classic one", 10, "Ed25519 signature"]]) {
  const now = structuredClone(seal), sig = Buffer.from(now.signatures[i].signature, "base64"); sig[at] ^= 1; now.signatures[i].signature = sig.toString("base64"); writeFileSync(sealFile, JSON.stringify(now, null, 2));
  const { ok, out } = run("verify.mjs", close); check(`one flipped bit in ${what}`, !ok && out.includes("SEAL NOT VALID") && out.split("\n").filter((l) => l.startsWith("FAIL")).map((l) => l.slice(6)).join("; ") === fails);
}

// a folder for another network's account: no EVM address, and a cbom that speaks for the seal alone
const other = join(work, "other"), solana = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:7S3P4HxJpyyigGzodYwHtCxZyUQe9JiBMHyRWXArAaKv";
mkdirSync(other); writeFileSync(join(other, "ledger.csv"), "a,b\n1,2\n");
check("says which keys it signs with, before anything is sealed", run("seal.mjs", "--ready", "--keys", keys).out.trim() === seal.signatures[0].publicKeySha256);
check("seals any network's account", run("seal.mjs", other, "--account", solana, "--from", "2026-12-01T00:00:00Z", "--to", "2027-01-01T00:00:00Z", "--keys", keys).ok && run("verify.mjs", other).ok);
const its = JSON.parse(readFileSync(join(other, "seal.json"), "utf8"));
check("and claims nothing for that network's own cryptography", its.account === solana && !JSON.stringify(its.cbom).includes("Zama"));
check("refuses an account that is not one line", !run("seal.mjs", other, "--account", "a\nb", "--from", "x", "--to", "y", "--keys", keys).ok);

check("refuses a file whose name could be read as another line of the fingerprint", (() => {
  const odd = join(work, "odd"); mkdirSync(odd); writeFileSync(join(odd, "ledger.csv\n0  0  x"), "a");
  return /one line of text/.test(run("seal.mjs", odd, "--account", solana, "--from", "a", "--to", "b", "--keys", keys).out);
})());
// stopped between a key and its public half: the other follows from it, and it is the same signer as before
const before = run("seal.mjs", "--ready", "--keys", keys).out;
for (const half of ["slh-dsa-sha2-128s.pub.der", "ed25519.pub.der"]) rmSync(join(keys, half));
check("a key whose public half was never written is still that key", run("seal.mjs", "--ready", "--keys", keys).out === before && run("seal.mjs", other, "--account", solana, "--from", "a", "--to", "b", "--keys", keys).ok && run("verify.mjs", other).ok);
check("and is readable by no one else", ["slh-dsa-sha2-128s.key.pem", "ed25519.key.pem"].every((f) => (statSync(join(keys, f)).mode & 0o077) === 0));
check("nothing is left in the temporary folder", !readdirSync(tmpdir()).some((f) => /^(seal|verify)-/.test(f) && statSync(join(tmpdir(), f)).mtimeMs >= began));

// six at the same moment, with a keys folder that is new to all of them: one key is made, all are told of that one, and it signs
const race = join(work, "race"), six = await Promise.all(Array.from({ length: 6 }, () => new Promise((done) => execFile(process.execPath, [join(here, "seal.mjs"), "--ready", "--keys", race], (e, out) => done(e ? `failed: ${e.message}` : out.trim())))));
check("six that begin with one new keys folder at once have one key between them", new Set(six).size === 1 && /^[0-9a-f]{64}$/.test(six[0]) && readdirSync(race).length === 4 && run("seal.mjs", other, "--account", solana, "--from", "a", "--to", "b", "--keys", race).ok && run("verify.mjs", other).ok);
for (const f of readdirSync(race)) if ((statSync(join(race, f)).mode & 0o077) !== 0) check(`${f} is its owner's alone`, false);

/** The same beside others: each a process of its own, and this one free to answer them. */
const ran = (args, env = {}) => new Promise((done) => execFile(process.execPath, args, { env: { ...process.env, ...env } }, (e, out, err) => done({ ok: !e, code: e ? e.code : 0, out: out + err })));

// ---- what is signed, and what goes on chain, to the letter ----
const period = { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }, hash = (c) => c.repeat(64);
check("what both signatures cover", statement({ account: "a:b:c", period, fingerprint: hash("1"), pqKeyHash: hash("2"), edKeyHash: hash("3") }).toString() ===
  `cbooks-seal/1\naccount: a:b:c\nperiod: 2026-12-01T00:00:00Z to 2027-01-01T00:00:00Z\nfingerprint: ${hash("1")}\nslh-dsa key: ${hash("2")}\ned25519 key: ${hash("3")}\n`);
check("what goes on chain", anchorText({ account: "a:b:c", period, fingerprint: hash("1"), pqKeyHash: "0123456789abcdef".repeat(4) }) === `cbooks:v1:a:b:c:2026-12-01..2027-01-01:${hash("1")}:0123456789abcdef`);
const listed = join(work, "listed"); mkdirSync(join(listed, "a folder"), { recursive: true });
for (const [name, text] of [["b.csv", "12"], ["a.csv", "1"], ["seal.json", "{}"], ["seal.txt", "x"]]) writeFileSync(join(listed, name), text);
check("every file by its name, its size and its hash, but the seal and what is no file", JSON.stringify(manifest(listed)) === JSON.stringify([{ name: "a.csv", bytes: 1, sha256: sha256("1") }, { name: "b.csv", bytes: 2, sha256: sha256("12") }]));
check("and the fingerprint is of those lines", fingerprintOf(manifest(listed)) === sha256(`${sha256("1")}  1  a.csv\n${sha256("12")}  2  b.csv\n`));

/** A step of a disk made to do something else for as long as `f` runs. */
const instead = (steps, f) => { const was = Object.fromEntries(Object.keys(steps).map((k) => [k, fs[k]])); Object.assign(fs, steps); syncBuiltinESMExports(); try { return f(); } finally { Object.assign(fs, was); syncBuiltinESMExports(); } };
check("   in the order of their names, whatever order a disk gives them in", instead({ readdirSync: () => ["b.csv", "a.csv"] }, () => manifest(listed)).map((f) => f.name).join() === "a.csv,b.csv");

// ---- a key is put in its place whole, and once ----
const fails = (code) => () => { throw Object.assign(new Error("as a disk fails"), { code }); };
const put = (steps = {}, before, text = "new") => { const dir = mkdtempSync(join(work, "once-")), path = join(dir, "key"); if (before) writeFileSync(path, before); let said = "done"; try { instead(steps, () => once(path, (part) => writeFileSync(part, text))); } catch (e) { said = e.code ?? e.message; } return [said, readdirSync(dir).join(), readdirSync(dir).includes("key") ? readFileSync(path, "utf8") : "", readdirSync(dir).includes("key") ? statSync(path).mode & 0o077 : 0].join("|"); };
check("a key is made where there is none, for its owner alone", put() === "done|key|new|0"); check("   and stays where there is one", put({}, "old").startsWith("done|key|old|"));
check("   also where another puts one there at that very moment", (() => { const dir = mkdtempSync(join(work, "once-")), path = join(dir, "key"); once(path, (part) => { writeFileSync(part, "mine"); writeFileSync(path, "theirs"); }); return readdirSync(dir).join() === "key" && readFileSync(path, "utf8") === "theirs"; })());
for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]) check(`   on a disk that knows no second name for a file (${code}) too`, put({ linkSync: fails(code) }) === "done|key|new|0");
for (const code of ["EIO", "EACCES"]) check(`any other failure is one, and leaves nothing (${code})`, put({ linkSync: fails(code) }) === `${code}|||0`);
check("it is its owner's alone before there is anything in it, and after whatever made it", (() => {
  const dir = mkdtempSync(join(work, "once-")), path = join(dir, "key"); let first;
  once(path, (part) => { first = [statSync(part).size, statSync(part).mode & 0o777].join(); writeFileSync(`${part}.new`, "new", { mode: 0o644 }); fs.renameSync(`${part}.new`, part); });
  return first === `0,${0o600}` && (statSync(path).mode & 0o777) === 0o600 && readFileSync(path, "utf8") === "new";
})());
for (const [what, gone] of [["   as does one while it is made", false], ["   also where what was begun is gone by then", true]]) check(what, (() => { const dir = mkdtempSync(join(work, "once-")); try { once(join(dir, "key"), (part) => { if (gone) fs.renameSync(part, join(work, "gone")); throw new Error("no"); }); return false; } catch (e) { return e.message === "no" && !readdirSync(dir).length; } })());

// ---- which OpenSSL will do ----
const says = (version) => { const f = join(work, `openssl-${version.replace(/\W/g, "-")}`); writeFileSync(f, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 }); return f; };
const asks = (openssl) => ran(["--input-type=module", "-e", `import { requireSlhDsa } from ${JSON.stringify(new URL("./lib.mjs", import.meta.url).href)}; console.log("will do: " + requireSlhDsa());`], { OPENSSL: openssl });
await Promise.all([...["OpenSSL 3.5.0 8 Apr 2025", "OpenSSL 3.12.1", "OpenSSL 4.0.0"].map(async (v) => check(`${v} will do`, (await asks(says(v))).out.trim() === `will do: ${v}`)),
  ...["OpenSSL 3.4.9", "OpenSSL 2.9.0", "OpenSSL 1.1.1w", "LibreSSL 3.9.2"].map(async (v) => { const r = await asks(says(v)); check(`${v} will not, and it is said`, !r.ok && r.out.includes(`${v} cannot do SLH-DSA: set OPENSSL to OpenSSL 3.5 or later`)); }),
  (async () => { const r = await asks(join(work, "nowhere")); check("nor will none", !r.ok && r.out.includes(`no OpenSSL at "${join(work, "nowhere")}": set OPENSSL to OpenSSL 3.5 or later`)); })()]);

// ---- how it is called, and what is made of a folder that was changed: four at a time ----
{
  const several = async (list, f) => { const left = [...list]; await Promise.all(Array.from({ length: 4 }, async () => { for (let x; (x = left.shift()); ) await f(...x); })); };
  const tool = join(here, "seal.mjs"), look = join(here, "verify.mjs"), over = ["--from", period.from, "--to", period.to], signer = run("seal.mjs", "--ready", "--keys", keys).out.trim(), home = join(work, "home"); mkdirSync(home);
  const made = (name) => { const d = join(work, `called-${name}`); mkdirSync(d); writeFileSync(join(d, "ledger.csv"), "a,b\n1,2\n"); return d; }, its = (d) => JSON.parse(readFileSync(join(d, "seal.json"), "utf8")), has = (d) => readdirSync(d).includes("seal.json");
  const bent = join(work, "openssl-bent"); writeFileSync(bent, `#!/bin/sh\n"${process.env.OPENSSL ?? "openssl"}" "$@" || exit 1\ncase " $* " in *" -sign "*) for last; do :; done; head -c 7856 /dev/zero > "$last";; esac\n`, { mode: 0o755 });
  const one = made("one"), will = (what, name, args, good, env) => [what, async () => { const d = name === "one" ? one : made(name), r = await ran([tool, d, ...args, ...over], env); return r.ok && good(its(d), r.out, d); }];
  await several([
    will("an address is written as its network writes it", "one", ["--account", account.toLowerCase(), "--keys", keys], (s, out) => s.account === account && s.signatures[0].signedWith === execFileSync(process.env.OPENSSL ?? "openssl", ["version"]).toString().trim() && s.period.from === period.from && s.period.to === period.to && s.anchor === null && !JSON.stringify(s.cbom).includes("Zama") && s.signatures.map((x) => `${x.alg}, ${x.standard}`).join("; ") === "SLH-DSA-SHA2-128s, FIPS 205; Ed25519, RFC 8032" && s.signatures[0].publicKeySha256 === signer
      && s.howToCheckByHand.length === 3 && / pkeyutl -verify -pubin -keyform DER -inkey pub\.der -in statement -rawin -sigfile slh\.sig$/.test(s.howToCheckByHand[1]) && !s.howToCheckByHand[1].includes("/") && out === `sealed 1 file, fingerprint ${s.fingerprint}\nSLH-DSA signature 7856 bytes, Ed25519 64 bytes; key ${signer.slice(0, 16)}…\n`),
    ["two files are two", async () => { const d = made("several"); writeFileSync(join(d, "more.csv"), "x"); return /^sealed 2 files, fingerprint /.test((await ran([tool, d, "--account", solana, "--keys", keys, ...over])).out); }], will("what is nearly an address is taken as it is", "nearly", ["--account", `${account.toLowerCase()}0`, "--keys", keys], (s) => s.account === `${account.toLowerCase()}0`), will("a view of two assets names both", "two", ["--account", "eip155:1/erc7984:0xC1 eip155:1/erc7984:0xC2", "--keys", keys], (s) => s.account === "eip155:1/erc7984:0xC1 eip155:1/erc7984:0xC2"),
    will("books from Zama say what protects their amounts", "zama", ["--account", account, "--keys", keys, "--rail", "zama"], (s) => JSON.stringify(s.cbom).includes("Zama TFHE") && s.cbom.length === 8), will("keys that are not named are kept by the account, at home", "home", ["--account", account], (s) => { const at = join(home, ".cbooks", "seal", account.toLowerCase()); return readdirSync(at).length === 4 && !(statSync(at).mode & 0o077) && s.signatures[0].publicKeySha256 !== signer; }, { HOME: home }),
    ["which key it is, whatever comes first", async () => (await ran([tool, "--keys", keys, "--ready"])).out.trim() === signer],
    ...[["no account", over], ["an account of two lines", ["--account", "a\nb", ...over]], ["one that ends in a space", ["--account", "a ", ...over]], ["one with two spaces in it", ["--account", "a  b", ...over]], ["one in another alphabet", ["--account", "é", ...over]]].map(([what, args]) => [`${what} is refused`, async () => { const d = made(what.replace(/\W/g, "-")), r = await ran([tool, d, "--keys", keys, ...args]); return !r.ok && r.out.includes("Error: --account is required: an account, on one line") && !has(d); }]),
    ...[["no end", ["--from", period.from]], ["no beginning", ["--to", period.to]]].map(([what, args]) => [`${what} is refused`, async () => { const d = made(what.replace(/\W/g, "-")), r = await ran([tool, d, "--account", solana, "--keys", keys, ...args]); return !r.ok && r.out.includes("Error: --from and --to are required (ISO times)") && !has(d); }]),
    ["nothing is ready without keys", async () => { const r = await ran([tool, "--ready"]); return !r.ok && r.out.includes("Error: --ready needs --keys"); }], ["no other network's protection is claimed", async () => { const d = made("rail"), r = await ran([tool, d, "--account", solana, "--keys", keys, "--rail", "canton", ...over]); return !r.ok && r.out.includes("Error: no cbom is written for the rail canton") && !has(d); }],
    ...[["nor made", [tool, "--ready", "--keys", join(work, "no-keys")]], ["nor looked at", [look, close]]].map(([what, args]) => [`nothing is sealed ${what} with an OpenSSL that cannot`, async () => { const r = await ran(args, { OPENSSL: says("OpenSSL 3.4.9") }); return !r.ok && r.out.includes("Error: OpenSSL 3.4.9 cannot do SLH-DSA") && !readdirSync(work).includes("no-keys"); }]),
    ["nor is one with a key whose public half is another's", async () => { const d = made("halves"), mixed = join(work, "mixed"), other = join(work, "other-keys"); cpSync(keys, mixed, { recursive: true }); await ran([tool, "--ready", "--keys", other]); cpSync(join(other, "ed25519.pub.der"), join(mixed, "ed25519.pub.der")); const r = await ran([tool, d, "--account", solana, "--keys", mixed, ...over]); return !r.ok && r.out.includes("Error: Ed25519 self-check failed") && !has(d); }],
    ["a signature that OpenSSL made wrong is never written down", async () => { const d = made("bent"), r = await ran([tool, d, "--account", solana, "--keys", keys, ...over], { OPENSSL: bent }); return !r.ok && r.out.includes("Error: noble does not accept OpenSSL's SLH-DSA signature") && !has(d); }],
  ], async (what, f) => check(what, await f()));
  // a copy of the sealed folder with one thing in it changed, and exactly what fails
  const otherwise = async (change) => { const d = mkdtempSync(join(work, "otherwise-")); cpSync(one, d, { recursive: true }); change(d, (f) => { const s = its(d); f(s); writeFileSync(join(d, "seal.json"), JSON.stringify(s)); }); const r = await ran([look, d]); return [["holds", "does not"][r.code] ?? `ended with ${r.code}`, ...r.out.split("\n").filter((l) => l.startsWith("FAIL")).map((l) => l.slice(6).replace(/[0-9a-f]{16}…/, "…"))].join("; "); };
  const signed = "signed statement rebuilt from the files; SLH-DSA-SHA2-128s signature, noble (JS); SLH-DSA-SHA2-128s signature, OpenSSL (C); Ed25519 signature", zeros = "0".repeat(64);
  await several([
    ["a folder that was not changed holds", () => {}, "holds"], ["a file more is found", (d) => writeFileSync(join(d, "more.csv"), "x"), `does not; file more.csv  (not in the seal (added after sealing)); fingerprint of the 2 files on disk  (…); ${signed}`], ["one less", (d) => fs.renameSync(join(d, "ledger.csv"), join(work, "taken.csv")), `does not; file ledger.csv  (MISSING (in the seal, not on disk)); fingerprint of the 0 files on disk  (…); ${signed}`],
    ["one that changed", (d) => writeFileSync(join(d, "ledger.csv"), "a,b\n1,3\n"), `does not; file ledger.csv  (CHANGED since sealing); fingerprint of the 1 file on disk  (…); ${signed}`], ["one under another name", (d) => fs.renameSync(join(d, "ledger.csv"), join(d, "other.csv")), `does not; file other.csv  (not in the seal (added after sealing)); file ledger.csv  (MISSING (in the seal, not on disk)); fingerprint of the 1 file on disk  (…); ${signed}`],
    ["a seal of another form", (d, edit) => edit((s) => { s.format = "cbooks-seal/2"; }), "does not; format  (cbooks-seal/2)"], ["one that says another period", (d, edit) => edit((s) => { s.period.to = "2027-02-01T00:00:00Z"; }), `does not; ${signed}`], ["one that says another account", (d, edit) => edit((s) => { s.account = solana; }), `does not; ${signed}`], ["one whose words are others", (d, edit) => edit((s) => { s.statement += "x"; }), "does not; signed statement rebuilt from the files"],
    ["one that names another key, of the first", (d, edit) => edit((s) => { s.signatures[0].publicKeySha256 = zeros; }), "does not; key fingerprints match the keys in the seal"], ["   or of the second", (d, edit) => edit((s) => { s.signatures[1].publicKeySha256 = zeros; }), "does not; key fingerprints match the keys in the seal"],
  ], async (what, change, want) => { const got = await otherwise(change); check(what, got === want); if (got !== want) console.log(`      it was: ${got}`); });
}

// ---- on chain ----
{
  // a chain of one block: it takes the transaction it is given, and gives it back as it was, or, asked at another path, as it was not
  const phrase = "test test test test test test test test test test test junk", from = ethers.HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/1").address, hex = (n) => `0x${n.toString(16)}`, zero = `0x${hash("0")}`, after = Date.parse("2027-01-01T00:00:00Z") / 1000;
  let sent;
  const block = (time) => ({ number: "0x64", hash: `0x${hash("b")}`, parentHash: zero, timestamp: hex(time), nonce: "0x0000000000000000", difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", miner: from, extraData: "0x", transactions: [] });
  const given = (over = {}) => ({ hash: sent.hash, type: "0x0", blockHash: `0x${hash("b")}`, blockNumber: "0x64", transactionIndex: "0x0", from: sent.from, to: sent.to, nonce: "0x0", gas: hex(sent.gasLimit), gasPrice: "0x1", value: "0x0", input: sent.data, chainId: hex(sent.chainId), v: hex(sent.signature.networkV ?? sent.signature.v), r: sent.signature.r, s: sent.signature.s, ...over });
  const answer = (lie, method, params) => ({
    eth_chainId: () => hex(lie === "/another-chain" ? 1 : 11155111), eth_blockNumber: () => "0x64", eth_gasPrice: () => "0x1", eth_estimateGas: () => "0xc350", eth_getTransactionCount: () => "0x0",
    eth_getBlockByNumber: () => block(lie === "/before" ? after - 1 : after),
    eth_sendRawTransaction: () => { sent = ethers.Transaction.from(params[0]); return sent.hash; },
    eth_getTransactionReceipt: () => ({ transactionHash: sent.hash, transactionIndex: "0x0", blockHash: `0x${hash("b")}`, blockNumber: "0x64", from: sent.from, to: sent.to, contractAddress: null, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", logs: [], logsBloom: `0x${"0".repeat(512)}`, status: "0x1", type: "0x0" }),
    eth_getTransactionByHash: () => (lie === "/not-there" ? null : given(lie === "/another-sender" ? { from: ethers.getAddress(`0x${"ab".repeat(20)}`) } : lie === "/another-text" ? { input: ethers.hexlify(ethers.toUtf8Bytes("cbooks:v1:something else")) } : lie === "/not-yet" ? { blockNumber: null, blockHash: null } : {})),
  })[method]?.();
  const server = createServer((q, r) => { let t = ""; q.on("data", (d) => { t += d; }).on("end", () => { const asked = JSON.parse(t), one = ({ id, method, params }) => { const result = answer(q.url, method, params); return { jsonrpc: "2.0", id, ...(result === undefined ? { error: { code: -32601, message: `no ${method} here` } } : { result }) }; }; r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(asked) ? asked.map(one) : one(asked))); }); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const rpc = `http://127.0.0.1:${server.address().port}`, words = join(work, "words"), anchored = join(work, "anchored"), seal = join(here, "seal.mjs"), verify = join(here, "verify.mjs"), env = { ANCHOR_MNEMONIC_FILE: words, ANCHOR_INDEX: "1", ANCHOR_RPC_URL: "" }, over = (dir, account = from) => [seal, dir, "--account", account, "--from", period.from, "--to", period.to, "--keys", keys, "--anchor"];
  writeFileSync(words, `${phrase}\n`); mkdirSync(anchored); writeFileSync(join(anchored, "ledger.csv"), "a,b\n1,2\n");
  const made = await ran([...over(anchored), "--rpc", rpc], env), its = made.ok ? JSON.parse(readFileSync(join(anchored, "seal.json"), "utf8")) : {}, text = made.ok && anchorText({ account: from, period, fingerprint: its.fingerprint, pqKeyHash: its.signatures[0].publicKeySha256 });
  check("a seal's fingerprint goes on chain, from the account to itself, with nothing in it but that", made.ok && sent.from === from && sent.to === from && sent.value === 0n && ethers.toUtf8String(sent.data) === text && sent.chainId === 11155111n);
  if (!made.ok) console.log(made.out.slice(0, 800));
  check("   which the seal then names", JSON.stringify(its.anchor) === JSON.stringify({ chain: "sepolia", chainId: 11155111, tx: sent?.hash, block: 100, blockTime: "2027-01-01T00:00:00.000Z", from, data: text }) && made.out.includes(`anchored on chain 11155111: tx ${sent?.hash}, block 100 (2027-01-01T00:00:00.000Z)`));
  const looked = async (what, path, want) => { const r = await ran([verify, anchored, ...(path === undefined ? [] : ["--rpc", `${rpc}${path}`])], { ANCHOR_RPC_URL: "" }), bad = r.out.split("\n").filter((l) => l.startsWith("FAIL")).map((l) => l.slice(6)); check(what, want.test(bad.join("; ")) && r.ok === !bad.length && r.out.includes(bad.length ? "SEAL NOT VALID" : "SEAL VALID")); return r.out; };
  const [found, unasked] = await Promise.all([looked("it is found there", "", /^$/), looked("without an endpoint it is not looked for, and that is said", undefined, /^$/), looked("another chain's is none", "/another-chain", /^anchor endpoint is on the anchor's chain {2}\(chain 1\)$/), looked("nor one that is not there", "/not-there", /^anchor transaction exists on chain {2}\(0x[0-9a-f]{10}…\)$/), looked("nor one that is in no block yet", "/not-yet", /^anchor transaction exists on chain/),
    looked("nor another's", "/another-sender", /^anchor sent from the account {2}\(0x[0-9a-fA-F]{40}\)$/), looked("nor one that says something else", "/another-text", /^anchor carries this fingerprint and key$/), looked("nor one from before the period ended", "/before", /^anchor block is after the period ended {2}\(block 100, 2026-12-31T23:59:59\.000Z\)$/)]);
  check("   and what it shows is said", found.includes("these files existed, exactly as they are, no later than 2027-01-01T00:00:00.000Z") && unasked.includes("----  anchor not checked (no --rpc / ANCHOR_RPC_URL)"));
  const [nowhere, another] = await Promise.all([ran(over(anchored), env), ran([...over(anchored, ethers.getAddress(`0x${"ab".repeat(20)}`)), "--rpc", rpc], env)]);
  check("nothing goes on chain without an endpoint, or with a key that is not the account's", !nowhere.ok && nowhere.out.includes("--anchor needs --rpc URL or ANCHOR_RPC_URL") && !another.ok && /the anchoring key is 0x[0-9a-fA-F]{40}, not the account 0x/.test(another.out));
  // the same, told by the environment: the first account of the words, and where the chain is
  const told = join(work, "told"), first = ethers.HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").address; mkdirSync(told); writeFileSync(join(told, "ledger.csv"), "x"); const here_ = { ANCHOR_MNEMONIC_FILE: words, ANCHOR_RPC_URL: rpc };
  check("where the chain is can be told by the environment, and the account is the first of its words where none is named", (await ran(over(told, first), here_)).ok && sent.from === first && /PASS {2}anchor transaction exists on chain/.test((await ran([verify, told], here_)).out));
  check("a seal that is on no chain says so", (await ran([verify, other], here_)).out.includes("----  no on-chain anchor in this seal"));
  server.close(); server.closeAllConnections();
}

check("the two SLH-DSA implementations agree (crosscheck)", run("crosscheck.mjs").ok);
console.log(results.every(Boolean) ? "\nALL PASS" : "\nFAILED");
process.exitCode = results.every(Boolean) ? 0 : 1;
