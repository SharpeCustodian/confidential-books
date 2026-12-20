/* The front door's own test: the fake adapter (test/fake) answers well and badly, and the door must accept, report or
   refuse each answer exactly as spec/adapter.md says. Run through the real command, as users and hosts run it.
     npx tsx test/door.test.ts */
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { findAdapters, prepare, review, run } from "../door.js";
import { follow } from "../follow.js";

const CORE = new URL("..", import.meta.url).pathname, HERE = new URL(".", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "cbooks-door-"));
const key = join(tmp, "reader.key"), other = join(tmp, "other.key");
writeFileSync(key, "0x" + "5e".repeat(32) + "\n");
writeFileSync(other, "0x" + "7a".repeat(32) + "\n");
const fp = (f: string) => "sha256:" + createHash("sha256").update(readFileSync(f)).digest("hex");
const ACCOUNT = "eip155:31337:0x00000000000000000000000000000000000000a1";
const grant = (over: Record<string, unknown> = {}) => {
    const g = { version: "read-grant/0", id: "urn:uuid:test-door", family: "decrypt", method: "fake-key", account: ACCOUNT,
        material: { kind: "test key", fingerprint: fp(key), held_by: "the test" }, from: "2026-01-01T00:00:00Z", revocable: "network",
        issued_by: ACCOUNT, issued_at: "2026-01-01T00:00:00Z", ...over };
    const file = join(tmp, `grant-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(g));
    return file;
};

let pass = 0, fail = 0;
const part = new AsyncLocalStorage<number>(), FAIL = () => `FAIL  ${part.getStore() === undefined ? "" : `(part ${part.getStore()}) `}`;
async function cbooks(...args: string[]) {
    const found = ["books", "statement", "invoices", "verify"].includes(args[0]) ? [] : ["--adapters", HERE];        // these run no adapter
    const child = spawn(process.execPath, ["--import", "tsx", "cbooks.ts", ...args, ...found], { cwd: CORE, stdio: ["ignore", "pipe", "pipe"] }), said = { stdout: "", stderr: "" };
    for (const s of ["stdout", "stderr"] as const) child[s].setEncoding("utf8").on("data", d => { said[s] += d; });
    return { code: await new Promise<number | null>(done => child.on("close", done)), out: said.stdout + said.stderr };
}
function check(what: string, ok: boolean, detail = "") { console.log(`${ok ? "PASS  " : FAIL()}${what}${ok || !detail ? "" : `: ${detail}`}`); ok ? pass++ : fail++; }
async function expect(what: string, args: string[], code: number, says?: RegExp) {
    const r = await cbooks(...args);
    const ok = r.code === code && (!says || says.test(r.out));
    console.log(`${ok ? "PASS  " : FAIL()}${what}${ok ? "" : `: exit ${r.code} (expected ${code})\n${r.out.split("\n").slice(-6).join("\n")}`}`);
    ok ? pass++ : fail++;
    return r;
}
/** The parts of this test, which share nothing and run several at once: AT_ONCE, or half the computer's cores. FIRST (numbers, by commas)
    says which go first, and what fails says its part: that is for test/mutate.ts. */
const parts: (() => unknown)[] = [], together = (run: () => unknown) => { parts.push(run); };
async function all() {
    const first = (process.env.FIRST ?? "").split(",").filter(Boolean).map(Number), waiting = [...new Set([...first, ...parts.keys()])];
    await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || Math.max(2, availableParallelism() >> 1) }, async () => { for (let n; (n = waiting.shift()) !== undefined; ) {
        await part.run(n, async () => { try { await parts[n!](); } catch (e) { check("a part that did not finish", false, String((e as Error).stack)); } });
    } }));
}
const read = (mode: string, extra: string[] = [], g = grant()) => {
    const out = join(tmp, `out-${mode}-${Math.random().toString(36).slice(2)}`);
    return { out, args: ["read", "--grant", g, "--material", key, "--month", "2026-11", "--endpoint", "http://127.0.0.1:1", "--set", `mode=${mode}`, "--out", out, ...extra] };
};

// answers the door accepts
together(async () => {
    const { out, args } = read("good");
    await expect("a good answer is read and confirmed", args, 0, /2 movements read by fake/);
    const paid = read("fees", ["--fees"]); await expect("the network fees, where they are asked for", paid.args, 0, /1 network fee: listed in fees\.csv, and in no books/);
    check("   are written beside the books", readFileSync(join(paid.out, "fees.csv"), "utf8").split("\n")[1]?.endsWith(",eip155:31337/slip44:60,0.000021") === true && !existsSync(join(out, "fees.csv")));
    const spans = await Promise.all(["2026-02", "2026-12"].map(async month => { const r = read("good"); r.args[r.args.indexOf("--month") + 1] = month; await cbooks(...r.args); const { from, until } = JSON.parse(readFileSync(join(r.out, "read.json"), "utf8")).period; return `${from} ${until}`; }));
    check("   and a month is from its first second to the next one's", spans.join() === "2026-02-01T00:00:00Z 2026-03-01T00:00:00Z,2026-12-01T00:00:00Z 2027-01-01T00:00:00Z", spans.join());
    const receipt = existsSync(join(out, "read.json")) ? JSON.parse(readFileSync(join(out, "read.json"), "utf8")) : { files: {} };
    const hashes = Object.entries(receipt.files as Record<string, string>).every(([f, h]) => h === "sha256:" + createHash("sha256").update(readFileSync(join(out, f))).digest("hex"));
    const ok = receipt.movements === 2 && receipt.problems.length === 0 && hashes && existsSync(join(out, "ledger.csv")) && receipt.endpoints[0] === "127.0.0.1:1";
    check("the receipt counts the movements, hashes every file, names the endpoint's host only", ok);
});
together(async () => {
    // the books are made of what the read wrote, and of nothing else
    const { out, args } = read("good"), made = (n: string) => ["books", "--read", out, "--out", join(tmp, `made-${n}`)], file = join(out, "movements.json");
    await cbooks(...args);
    await expect("books are made of a read", made("1"), 0, /2 movements: ledger\.csv, journal\.csv/);
    check("   and neither is for other users of the machine to open", [out, join(tmp, "made-1")].every(d => (statSync(d).mode & 0o077) === 0));
    writeFileSync(file, readFileSync(file, "utf8").replaceAll("100.000000", "900.000000"));
    await expect("   and not of one changed since", made("2"), 1, /movements\.json is not the file the read wrote/);
    await cbooks(...args);
    check("a read into the same folder again makes it whole", (await cbooks(...made("4"))).code === 0);
    rmSync(join(out, "read.json"));
    await expect("a read that did not finish has no receipt, and makes no books", made("5"), 1, /there is no read\.json.*was not finished/);
    await expect("a month the grant covers only in part is not taken for the whole", read("good", [], grant({ from: "2026-11-20T00:00:00Z" })).args, 2, /PROBLEM: the grant begins at 2026-11-20T00:00:00Z: nothing from before it was read, though 2026-11-01T00:00:00/);
    const lost = read("unread-between");
    await cbooks(...lost.args);
    await expect("a payment whose amount could not be read is named", ["books", "--read", lost.out, "--unconfirmed", "--out", join(tmp, "made-6")], 2, /PROBLEM: WITHOUT AN AMOUNT in the journal, as it could not be read: paid at/);
    check("   and the journal says so itself, with no amount in its two lines", (readFileSync(join(tmp, "made-6/journal.csv"), "utf8").match(/AMOUNT NOT READ: Payment to Bob,[^,]+,,,/g) ?? []).length === 2, readFileSync(join(tmp, "made-6/journal.csv"), "utf8"));
    const early = read("not-final");
    await cbooks(...early.args);
    await expect("books of payments the network could still undo are made, and said to rest on nothing yet", ["books", "--read", early.out, "--out", join(tmp, "made-7")], 2, /PROBLEM: the read: 1 of its movements was in blocks the network could still undo/);
});
together(() => expect("a library printing to standard output does not break the answer", read("noise").args, 0));
together(() => expect("one read, with its reason, is accepted", read("one-read").args, 0));

// from a read to an accounting system
together(async () => {
    const { out, args } = read("good"), to = `${out}-books`, plan = join(tmp, "plan.txt"), books = (...more: string[]) => ["books", "--read", out, "--out", to, ...more];
    await expect("a read to make books of", args, 0);
    await expect("books: the ledger and the journal; statements where a currency is given", books("--currency", "USD"), 0, /2 movements: ledger\.csv, journal\.csv, statement\.camt053\.xml, statement\.ofx/);
    writeFileSync(plan, "receive Bob 100\npay Bob 31\n");
    await expect("books: what does not match the plan is a problem", books("--plan", plan), 2, /PROBLEM: NOT IN PLAN: .*pay Bob 30\.000000[\s\S]*PROBLEM: IN PLAN, NOT DONE: pay Bob 31/);
    await expect("books: rounding without a statement to round is refused", books("--round", "2"), 1, /give --currency/);
    const bad = read("disagree");
    await expect("a read whose two reads disagree", bad.args, 2);
    await expect("books: it is not booked as if they agreed", ["books", "--read", bad.out, "--out", `${bad.out}-books`], 1, /NOT MADE: 1 of 2 movements is not confirmed/);
    check("and a refusal leaves no files", !existsSync(`${bad.out}-books`));
});

// answers the door reports as problems (exit 2: read, not confirmed)
together(() => expect("reads that disagree are reported", read("disagree").args, 2, /PROBLEM: .*TWO READS DISAGREE/));
together(() => expect("books that do not tie out are reported", read("no-tie").args, 2, /PROBLEM: COULD NOT CONFIRM: .*closing balance 71/));
together(() => expect("a past period covered short is reported", read("short").args, 2, /PROBLEM: the read covered until/));
together(async () => {
    const from = new Date(Date.now() - 86_400_000).toISOString(), until = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const r = read("short");
    const args = r.args.filter((a, i, all) => a !== "--month" && all[i - 1] !== "--month").concat(["--from", from, "--until", until]);
    await expect("a period still running is noted, not a problem", args, 0, /note: covered until .*the period has not ended/);
});

together(async () => {
    // a stop with a reason is a problem, however recent; readable text in material is no secret, its key is
    const from = new Date(Date.now() - 86_400_000).toISOString(), until = new Date(Date.now() + 86_400_000).toISOString();
    const r = read("stopped");
    await expect("a read stopped short, with its reason, is a problem even a moment ago",
        r.args.filter((a, i, all) => a !== "--month" && all[i - 1] !== "--month").concat(["--from", from, "--until", until]), 2, /PROBLEM: the read stopped at .*access to the account ended/);
    const permit = join(tmp, "permit.json");
    writeFileSync(permit, JSON.stringify({ name: "the reader's own permit", sealingKey: "0x" + "9c".repeat(32) }));
    const g = grant({ material: { kind: "permit", fingerprint: fp(permit), held_by: "the test" } });
    const named = read("says-name", [], g), leaked = read("leak", [], g);
    await expect("a permit's readable name in the log is not a leak", named.args.map(a => (a === key ? permit : a)), 0);
    await expect("the permit's key in the log is a leak", leaked.args.map(a => (a === key ? permit : a)), 1, /contract-broken.*material/);
});

// answers the door refuses (exit 1: the answer cannot be trusted)
together(() => expect("ONE READ ONLY without a reason breaks the contract", read("bare-one-read").args, 1, /contract-broken/));
together(() => expect("checks that do not match the reads break the contract", read("wrong-checks").args, 1, /contract-broken.*two reads agree \(one source\)/));
together(() => expect("a movement outside the period breaks the contract", read("outside-period").args, 1, /contract-broken.*outside the period/));
together(() => expect("a movement under another grant breaks the contract", read("wrong-grant").args, 1, /contract-broken.*urn:uuid:another/));
together(() => expect("a movement on another account breaks the contract", read("other-account").args, 1, /contract-broken.*outside the grant's account/));
together(() => expect("an amount that is not a decimal breaks the contract", read("not-a-movement").args, 1, /contract-broken/));
together(() => expect("material written to the log breaks the contract", read("leak").args, 1, /contract-broken.*material/));
together(() => expect("an adapter that answers nothing breaks the contract", read("silent").args, 1, /contract-broken.*no result/));
together(() => expect("an adapter's own refusal is passed on with its code", read("refuse").args, 1, /NOT READ \(material-refused\): this key does not open/));
for (const mode of ["too-long", "endless"]) together(async () => { const { args, out } = read(mode); await expect(`an answer longer than can be held says so, and what to do (${mode})`, args, 1, /NOT READ \((period-unavailable|internal)\).*about half a million\): take a shorter period/); check("   and leaves no books", !existsSync(out)); });
together(() => expect("an adapter's crash is an internal failure", read("crash").args, 1, /NOT READ \(internal\)/));

together(() => expect("a movement beyond what the read says it covers breaks the contract", read("beyond").args, 1, /contract-broken.*and the read says it covers/));
together(() => expect("a movement at the very second a period ends is the next one's", read("at-the-end").args, 1, /contract-broken.*outside the period read/));
together(() => expect("a read that began late is a problem", read("late").args, 2, /PROBLEM: the read began at 2026-11-01T12:00:00Z, after the period's start/));
together(() => expect("what an adapter itself found wrong is a problem of the read", read("its-problem").args, 2, /PROBLEM: one account could not be read/));
together(() => expect("a payment in a block the network can still undo is told of, and is no problem", read("not-final").args, 0, /note: 1 of the movements is from after .*can still undo/));
together(() => expect("an amount that could not be read is one problem, and the balance stated after it is believed", read("unread-between").args, 2, /^(?![\s\S]*COULD NOT CONFIRM)(?![\s\S]*contract-broken)[\s\S]*PROBLEM: .*COULD NOT READ: it does not open/));
together(() => expect("so is a movement whose reads disagree, and the balance stated after it", read("disagrees").args, 2, /^(?![\s\S]*COULD NOT CONFIRM)(?![\s\S]*contract-broken)[\s\S]*PROBLEM: .*TWO READS DISAGREE/));
together(() => expect("two reads that are both of a total are no read of the amount, and say so", read("only-totals").args, 0, /2 movements read/));
together(() => expect("what is in no balance is listed, and added to none", read("not-seen").args, 2, /^(?![\s\S]*COULD NOT CONFIRM)(?![\s\S]*contract-broken)[\s\S]*PROBLEM: .*NOT SEEN IN THE BALANCE/));
together(() => expect("   and the sum goes on from there", read("unread-wrong").args, 2, /COULD NOT CONFIRM: .*opening .* plus the movements is 170\.000000, the closing balance 171\.000000/));
together(() => expect("a balance after a movement that the movements do not make breaks the contract", read("wrong-running").args, 1, /contract-broken.*75\.000000; the movements make it 70\.000000/));
together(() => expect("movements out of order break the contract", read("out-of-order").args, 1, /contract-broken.*before the movement listed ahead/));
together(() => expect("a balance of another account breaks the contract", read("balance-elsewhere").args, 1, /contract-broken.*a balance is on .*outside the grant's account/));
together(() => expect("two balances for one account and asset break the contract", read("two-balances").args, 1, /contract-broken.*two balances/));
together(async () => {
    const decimal = join(tmp, "decimal.key"), bytes = join(tmp, "bytes.key");
    writeFileSync(decimal, "4" + "0123456789".repeat(7) + "\n");
    writeFileSync(bytes, JSON.stringify({ seed: Array.from({ length: 32 }, (_, i) => i * 7 % 256) }, null, 1));
    const under = (file: string, mode: string) => read(mode, [], grant({ material: { kind: "test key", fingerprint: fp(file), held_by: "the test" } })).args.map(a => (a === key ? file : a));
    await expect("a decimal key in the log is a leak", under(decimal, "leak"), 1, /contract-broken.*material/);
    await expect("a decimal key in the log as hex is a leak", under(decimal, "leak-hex"), 1, /contract-broken.*material/);
    await expect("a key written as a list of bytes is a leak", under(bytes, "leak"), 1, /contract-broken.*material/);
});
together(async () => {
    const url = "http://127.0.0.1:1/v2/abcdefghijklmnop0123456789", r = await expect("a failed endpoint's code is passed on", read("says-endpoint").args.map(a => (a === "http://127.0.0.1:1" ? url : a)), 1, /endpoint-failed/);
    check("the key in an endpoint's address is in neither the log nor the answer", !r.out.includes("abcdefghijklmnop") && /NOT READ .*http:\/\/127\.0\.0\.1:1\b/.test(r.out), r.out);
    const at = async (mode: string, url: string) => (await cbooks(...read(mode).args.map(a => (a === "http://127.0.0.1:1" ? url : a)))).out, raw = await at("raw-endpoint", url), short = await at("library-words", "http://user:shortkey@127.0.0.1:1/v2/abc?k=tiny");
    check("   nor where an adapter has no such care itself", !raw.includes("abcdefghijklmnop") && /request failed: http:\/\/127\.0\.0\.1:1\n[\s\S]*NOT READ .*http:\/\/127\.0\.0\.1:1(\(key\))?\n/.test(raw) && !(await at("raw-endpoint", "http://127.0.0.1:1/v2/tiny")).includes("tiny"), raw);
    check("   nor, however short, in words a library chose", /NOT READ \(internal\).*could not connect to http:\/\/127\.0\.0\.1:1/.test(short) && !/shortkey|abc|tiny/.test(short.slice(short.indexOf("NOT READ"))), short);
});
together(() => expect("a read that does not answer in time is ended, and says so", read("slow", ["--timeout", "0.05"]).args, 1, /internal.*did not answer within 0\.05 minutes/));
together(async () => {
    const { out, args } = read("good"), second = read("no-balance").args;
    await expect("a read with balances writes them", args, 0);
    await expect("a read into the same folder without balances", second.map((a, i) => (second[i - 1] === "--out" ? out : a)), 0);
    const ok = !existsSync(join(out, "balances.json"));
    check("leaves no balances of the earlier read behind", ok);
});

// requests the door refuses before running anything
together(() => expect("a mistyped option is refused, not ignored", read("good", ["--mnth", "2026-10"]).args, 1, /Unknown option '--mnth'/));
together(() => expect("an option the command does not use is refused", read("good", ["--plan", "plan.txt"]).args, 1, /read takes no --plan/));
together(() => expect("a month and a time together are refused", read("good", ["--from", "2026-11-03"]).args, 1, /not both/));
together(() => expect("a timeout that is no number is refused", read("good", ["--timeout", "soon"]).args, 1, /number of minutes, not soon/));
together(async () => {
    const broken = join(tmp, "broken.json");
    writeFileSync(broken, "{bad");
    await expect("a grant file that is not JSON is named", read("good", [], broken).args, 1, /broken\.json: .*JSON/);
    const untied = { method: "fake-untied-key", revocable: "none" };
    await expect("a key nothing ties to the account needs the account's statement", read("good", [], grant(untied)).args, 1, /request-invalid.*signed statement/);
    await expect("with a statement it is read (its adapter checks who signed)", read("good", [], grant({ ...untied, statement: "0x" + "ab".repeat(65) })).args, 0);
    await expect("a statement where none is needed is refused", read("good", [], grant({ statement: "0x" + "ab".repeat(65) })).args, 1, /needs no statement/);
    await expect("a grant id that could forge a line of the statement is refused", read("good", [], grant({ id: "a\nAccount: b" })).args, 1, /does not follow.*\/id/);
    await expect("statement: prints what the account signs", ["statement", "--grant", grant(untied)], 0, /^I allow my account to be read[\s\S]*\nMethod: fake-untied-key\nAssets: every asset the method reads\nKey: sha256:[0-9a-f]{64}\nFrom: 2026-01-01T00:00:00Z\nUntil: no end\n/);
});
together(async () => {
    const r = read("good");
    await expect("material that is not the grant's is refused", r.args.map(a => (a === key ? other : a)), 1, /material-refused.*fingerprint/);
});
together(() => expect("a period outside the grant is refused", read("good", ["--month", "2025-06"]).args, 1, /period-unavailable/));
together(() => expect("a grant that misstates revocation is refused", read("good", [], grant({ revocable: "none" })).args, 1, /request-invalid.*revocable/));
together(() => expect("a setting the adapter does not have is refused", read("good", ["--set", "colour=blue"]).args, 1, /request-invalid.*no setting "colour"/));
together(() => expect("a method no adapter reads is refused", read("good", [], grant({ method: "nobody-reads-this" })).args, 1, /method-unsupported/));
together(() => expect("nor is one named like a word of the language's own", read("good", [], grant({ method: "constructor" })).args, 1, /method-unsupported/));
together(() => expect("nor such a setting", read("good", ["--set", "constructor=1"]).args, 1, /no setting "constructor"/));
together(() => expect("an endpoint's address with a stray % is read as it stands", read("good").args.map(a => (a === "http://127.0.0.1:1" ? "http://127.0.0.1:1/%zz/v2" : a)), 0));
together(() => expect("a network the adapter does not read is refused", read("good", [], grant({ account: "eip155:1:0x00000000000000000000000000000000000000a1" })).args, 1, /method-unsupported.*eip155:1/));
together(() => expect("an asset-wide method needs the assets named", read("good", [], grant({ method: "fake-auditor", revocable: "forward" })).args, 1, /must name the assets/));
together(() => expect("a grant that is not read-grant/0 is refused", read("good", [], grant({ version: "read-grant/9" })).args, 1, /request-invalid.*does not follow/));

// being paid for something in particular
together(async () => {
    const dir = join(tmp, "requests"), at = ["--material", key, "--endpoint", "http://127.0.0.1:1", "--set", "mode=invoices"], A = "eip155:31337/erc7984:0x00000000000000000000000000000000000000c1";
    const own = ["request", "--grant", grant({ assets: [A] }), ...at, "--out", dir];
    await expect("a request: where to pay, in words for the payer", [...own, "--invoice", "INV-1", "--amount", "40", "--to", "Customer Ltd", "--due", "2026-03-31", "--name", "Acme"], 0, /Invoice INV-1 from Acme, to Customer Ltd[\s\S]*Please pay exactly 40 by 2026-03-31[\s\S]*This address is for this invoice alone/);
    await expect("a number is used once", [...own, "--invoice", "INV-1", "--amount", "41"], 1, /there is a request INV-1 already/);
    const race = await Promise.all(Array.from({ length: 5 }, (_, i) => cbooks(...own, "--invoice", "R-1", "--amount", String(10 + i)))), amount = JSON.parse(readFileSync(join(dir, "R-1.json"), "utf8")).amount;
    check("   whoever asks at the same moment: one of five is made, and its words are its own", race.filter(r => r.code === 0).length === 1 && race.filter(r => /there is a request R-1 already/.test(r.out)).length === 4 && readFileSync(join(dir, "R-1.txt"), "utf8").includes(`pay exactly ${amount}`), race.map(r => `${r.code} ${r.out.slice(-120)}`).join(" | "));
    rmSync(join(dir, "R-1.json")); rmSync(join(dir, "R-1.txt"));
    await expect("a second one", [...own, "--invoice", "INV-2", "--amount", "90"], 0, /INV-2/);
    check("each has an address of its own", JSON.parse(readFileSync(join(dir, "INV-1.json"), "utf8")).to !== JSON.parse(readFileSync(join(dir, "INV-2.json"), "utf8")).to);
    await expect("an asset the grant does not name is not asked for", [...own, "--invoice", "X", "--amount", "1", "--asset", A.replace("c1", "c2")], 1, /is not one of the grant's assets/);
    await expect("nor an invoice with a number no note could carry", [...own, "--invoice", "two words", "--amount", "1"], 1, /does not follow the specification/);
    await expect("an adapter that shows the key when asked how to be paid is refused", ["request", "--grant", grant({ assets: [A] }), "--material", key, "--endpoint", "http://127.0.0.1:1", "--set", "mode=leak", "--invoice", "L", "--amount", "1", "--out", join(tmp, "none")], 1, /wrote some of the material/);
    await expect("where the network has nothing to know a payment by, the account and the exact amount", ["request", "--grant", grant({ method: "fake-untied-key", revocable: "none", statement: "0x" + "ab".repeat(65), assets: [A] }), ...at, "--invoice", "N-1", "--amount", "5", "--out", join(tmp, "nothing")], 0, /Pay to: {3}0x0+a1[\s\S]*please pay the exact amount, in one payment/);
    const sent = join(tmp, "signed"), bare = await cbooks("request", "--grant", grant({ assets: [A] }), ...at, "--out", sent, "--keys", join(tmp, "invoice-keys"), "--invoice", "S-1", "--amount", "5", "--name", "Acme"), signer = /sha256:\w{64}/.exec(bare.out)![0], file = join(sent, "S-1.json");
    check("a signed one says whose key it is to its owner, and not in what is sent", bare.code === 0 && !readFileSync(join(sent, "S-1.txt"), "utf8").includes(signer));
    await expect("the payer, with the key they were given: where to pay", ["verify", "--request", file, "--signer", signer], 0, /PASS {2}it was signed by the one you name[\s\S]*Invoice S-1 from Acme[\s\S]*Pay to:/);
    await expect("without it: whose it is has to be asked first, and nothing says where to pay", ["verify", "--request", file], 2, /ask whoever it is from/);
    check("   nor does it", !(await cbooks("verify", "--request", file)).out.includes("Pay to:"));
    writeFileSync(join(tmp, "changed.json"), readFileSync(file, "utf8").replace(/"to": "[^"]+"/, '"to": "0x00000000000000000000000000000000000000ee"'));
    await expect("with another address put in it", ["verify", "--request", join(tmp, "changed.json"), "--signer", signer], 1, /FAIL {2}it is signed, and nothing in it has changed since[\s\S]*DO NOT PAY IT/);
    await expect("the keys do not go where the requests are sent from", ["request", "--grant", grant({ assets: [A] }), ...at, "--out", sent, "--keys", join(sent, "keys"), "--invoice", "S-2", "--amount", "5"], 1, /keep the keys outside/);
    const read = (month: string, ...more: string[]) => expect(`${month} read${more.length ? ", told of the invoices" : ""}`, ["read", "--grant", grant({ assets: [A] }), ...at, "--month", month, ...more, "--out", join(tmp, `inv-${month}`)], 0, /movements read/);
    await read("2026-01", "--requests", dir); await read("2026-02", "--requests", dir);
    const standing = (await cbooks("invoices", "--read", join(tmp, "inv-2026-01"), "--read", join(tmp, "inv-2026-02"), "--read", join(tmp, "inv-2026-02"), "--requests", dir, "--out", join(tmp, "standing"))).out;
    // two months, an equal payment in each, on a network that shows no transaction
    for (const month of ["2026-01", "2026-02"]) {
        const d = join(tmp, `inv-${month}-hidden`), from = join(tmp, `inv-${month}`), list = JSON.parse(readFileSync(join(from, "movements.json"), "utf8")).slice(1, 2).map((m: object) => ({ ...m, transaction: "", reference: "INV-2", via: undefined })), body = JSON.stringify(list), receipt = JSON.parse(readFileSync(join(from, "read.json"), "utf8"));
        mkdirSync(d); writeFileSync(join(d, "movements.json"), body); writeFileSync(join(d, "read.json"), JSON.stringify({ ...receipt, files: { ...receipt.files, "movements.json": "sha256:" + createHash("sha256").update(body).digest("hex"), "balances.json": undefined } }));
    }
    const twice = ["--read", join(tmp, "inv-2026-01-hidden"), "--read", join(tmp, "inv-2026-02-hidden")], hidden = (await cbooks("invoices", ...twice, ...twice, "--requests", dir, "--out", join(tmp, "standing-hidden"))).out;
    check("two equal payments are two, though the network shows no transaction of either", /INV-2 {2}PART PAID {2}80\.000000 of 90/.test(hidden));
    // one payment, read in a block the network then undid, and again where it came to rest
    const moved = ["2026-01", "2026-02"].flatMap((month, i) => {
        const d = join(tmp, `inv-${month}-moved`), from = join(tmp, "inv-2026-01-hidden"), body = JSON.stringify(JSON.parse(readFileSync(join(from, "movements.json"), "utf8")).map((m: { block: string; time_utc: string }) => ({ ...m, transaction: "0xone", block: String(Number(m.block) + i), time_utc: m.time_utc.replace(/\d\dZ$/, `${10 + i}Z`) }))), receipt = JSON.parse(readFileSync(join(from, "read.json"), "utf8"));
        mkdirSync(d); writeFileSync(join(d, "movements.json"), body); writeFileSync(join(d, "read.json"), JSON.stringify({ ...receipt, files: { ...receipt.files, "movements.json": "sha256:" + createHash("sha256").update(body).digest("hex"), "balances.json": undefined } }));
        return ["--read", d];
    });
    const once = (await cbooks("invoices", ...moved, "--requests", dir, "--out", join(tmp, "standing-moved"))).out;
    check("a payment read in two blocks is one payment", /INV-2 {2}PART PAID {2}40\.000000 of 90/.test(once), once);
    writeFileSync(join(tmp, "inv-2026-02-hidden/movements.json"), "[]");
    await expect("invoices are not settled by a read changed since", ["invoices", ...twice, "--requests", dir, "--out", join(tmp, "standing-changed")], 1, /movements\.json is not the file the read wrote/);
    check("how each stands, over two months, one of them given twice", /INV-1 {2}OVERPAID {2}80.000000 of 40, Customer Ltd/.test(standing) && /INV-2 {2}PART PAID {2}80.000000 of 90/.test(standing) && /known by its own address/.test(standing));
    await expect("in the books of a month, by the invoice's number", ["books", "--read", join(tmp, "inv-2026-01"), "--requests", dir, "--out", join(tmp, "inv-books")], 2, /PROBLEM: NO INVOICE for the payment of 100.000000/);
    check("   in its journal, from the customer it was sent to, and its ledger", /Payment from Customer Ltd, invoice INV-1/.test(readFileSync(join(tmp, "inv-books/journal.csv"), "utf8")) && /,INV-1\n/.test(readFileSync(join(tmp, "inv-books/ledger.csv"), "utf8")));
});

// a month still running
together(async () => {
    const day = new Date().toISOString().slice(0, 10), { adapter, request } = prepare({ action: "read", grant: JSON.parse(readFileSync(grant(), "utf8")), material: key, endpoints: ["http://127.0.0.1:1"], settings: { mode: "ten-minutes-ago" },
        period: { from: new Date(Date.parse(day) - 5 * 86_400_000).toISOString(), until: new Date(Date.parse(day) + 5 * 86_400_000).toISOString() } }, findAdapters([HERE]));
    const ran = await run(adapter, request), short = review(ran, request, adapter), long = review({ ...ran, began: ran.began - 600_000 }, request, adapter);
    check("a read that stops ten minutes before the present is short of it, and says so", short.problems.some(p => /short of the period's end/.test(p)));
    check("one that began ten minutes ago and reached the present of then is not", long.problems.length === 0 && long.notes.some(n => /the period has not ended/.test(n)));
});

// following the networks
together(async () => {
    const at = { method: "fake-auditor", network: "eip155:31337", endpoints: ["http://127.0.0.1:1/v2/abcdefghijklmnop0123456789"] };
    const sources = (...list: object[]) => { const f = join(tmp, `follow-${Math.random().toString(36).slice(2)}.json`); writeFileSync(f, JSON.stringify({ version: "follow/0", sources: list })); return f; };
    const state = (name: string) => join(tmp, `state-${name}`), standing = (name: string) => JSON.parse(readFileSync(join(state(name), "follow-status.json"), "utf8")).sources;
    await expect("follow: a source brought up to date, once", ["follow", "--sources", sources({ ...at, settings: { mode: "good" } }), "--state", state("once"), "--once"], 0, /fake-auditor on eip155:31337: 1 added, kept to block 101/);
    const s = standing("once")[0], beside = join(state("once"), "follow-status.json.part"); writeFileSync(beside, "another follower's, half written");
    await expect("two that follow into one folder do not write each other's file", ["follow", "--sources", sources({ ...at, settings: { mode: "good" } }), "--state", state("once"), "--once"], 0);
    check("   and leave none of their own behind", readFileSync(beside, "utf8") === "another follower's, half written" && readdirSync(state("once")).filter(f => f.endsWith(".part")).length === 1, readdirSync(state("once")).join());
    check("its standing: how far, how far behind, and its endpoint by host only", s.through === "101" && s.behind >= 5 && s.behind < 60 && s.endpoints[0] === "127.0.0.1:1" && !JSON.stringify(s).includes("abcdefghijklmnop"));
    await expect("one that fails is named, and holds up no other", ["follow", "--sources", sources({ ...at, settings: { mode: "fails-twice" } }, { ...at, method: "nobody-reads-this" }), "--state", state("fails"), "--once"], 1, /endpoint-failed: no answer[\s\S]*method-unsupported|method-unsupported[\s\S]*endpoint-failed: no answer/);
    check("with since when, how often and why, how far it got, and no key", standing("fails").every((x: { failed: { times: number; why: string } }) => x.failed.times === 1 && x.failed.why.length > 10) && standing("fails")[0].failed.said.startsWith("reading from") && !JSON.stringify(standing("fails")).includes("abcdefghijklmnop"));
    await expect("a source whose adapter keeps nothing for it is refused", ["follow", "--sources", sources({ ...at, network: "eip155:1", settings: { mode: "good" } }), "--state", state("net"), "--once"], 1, /does not read eip155:1/);
    await expect("a list of sources that is not one is refused", ["follow", "--sources", sources({ method: "fake-auditor" }), "--state", state("bad"), "--once"], 1, /does not follow the specification/);

    const stuck = await follow([{ ...at, settings: { mode: "hangs" } }], findAdapters([HERE]), { state: state("hangs"), everyMs: 1000, once: true, quietMs: 5000 });
    check(`a reader that goes quiet is ended, and that is its failure (${stuck[0].failed?.why})`, /has said nothing for/.test(stuck[0].failed?.why ?? ""));

    // left running: it goes again by itself, outlives two failures, and stops when told to
    const child = spawn(process.execPath, ["--import", "tsx", "cbooks.ts", "follow", "--sources", sources({ ...at, settings: { mode: "fails-twice" } }), "--state", state("runs"), "--every", "1", "--adapters", HERE], { cwd: CORE });
    let said = ""; child.stdout.on("data", b => { said += b; });
    const ended = new Promise<number | null>(done => child.on("close", done)), past = Date.now() + 60_000;
    while (!/kept to block 104/.test(said) && Date.now() < past) await new Promise(r => setTimeout(r, 100));
    child.kill("SIGTERM");
    check("left running, it goes again by itself, outlives two failures and says so, and stops when told to",
        /answering again after 2 failures[\s\S]*kept to block 103[\s\S]*kept to block 104/.test(said) && (await ended) === 0 && standing("runs")[0].failed === undefined);
});

// check
together(() => expect("check: a live grant", ["check", "--grant", grant(), "--material", key, "--endpoint", "http://x", "--set", "mode=good"], 0, /^live/m));
together(() => expect("check: a removed grant", ["check", "--grant", grant(), "--material", key, "--endpoint", "http://x", "--set", "mode=revoked"], 2, /NOT LIVE/));

// the shared test
together(async () => {
    const req = (mode: string, material = key, g: Record<string, unknown> = {}) => ({ version: "read-request/0", action: "read",
        grant: JSON.parse(readFileSync(grant(g), "utf8")), material, period: { from: "2026-11-01T00:00:00Z", until: "2026-12-01T00:00:00Z" },
        endpoints: ["http://127.0.0.1:1"], settings: { mode } });
    const cases = (list: object[]) => { const f = join(tmp, `case-${Math.random().toString(36).slice(2)}.json`); writeFileSync(f, JSON.stringify({ version: "conformance-case/0", adapter: "fake", cases: list })); return f; };
    const full = cases([
        { name: "the month", request: req("good"), expect: { movements: [["received", "100.000000"], ["paid", "-30.000000"]], closing: "70.000000" } },
        { name: "another key", request: req("good", other), expect: { error: "material-refused" } },
        { name: "access removed", request: req("revoked-read"), expect: { error: "access-refused" } },
    ]);
    await expect("conform: an adapter with every required case passes", ["conform", full], 0, /3 of 3 cases passed/);
    const live = (mode: string, live: boolean) => cases([{ name: "is it live", request: { ...req(mode), action: "check" }, expect: { live } }]);
    await expect("conform: a check is compared with what it should say", ["conform", live("revoked", true)], 1, /FAIL  is it live: live false, expected true/);
    await expect("conform: and passes when it says so", ["conform", live("revoked", false)], 1, /PASS  is it live/);
    const thin = cases([{ name: "the month", request: req("good"), expect: { movements: [["received", "100.000000"], ["paid", "-30.000000"]] } }]);
    await expect("conform: required cases missing fail the test", ["conform", thin], 1, /missing case: fake-key: a read with material.*\n.*missing case: fake-key: a read after access was removed/);
    const proven = (mode: string) => cases([{ name: "the month", request: req(mode), expect: { movements: [["received", "100.000000"], ["paid", "-30.000000"]] } }]);
    await expect("conform: a proof is read again with no key, and then changed", ["conform", full], 0, /read again by its proof, with no key: the same; and \d changes? to the proof/);
    await expect("conform: one that is believed rather than checked is caught", ["conform", proven("soft-proof")], 1, /FAIL {2}the month: its proof changed at amounts\.\d reads other books/);
    await expect("conform: so is an adapter that says it proves, and does not", ["conform", proven("no-proof")], 1, /FAIL {2}the month: it made no proof/);
    const wrong = cases([{ name: "the month", request: req("good"), expect: { movements: [["received", "100.000000"]] } }]);
    await expect("conform: a wrong expectation fails", ["conform", wrong], 1, /FAIL  the month: movements/);
});

await all();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
