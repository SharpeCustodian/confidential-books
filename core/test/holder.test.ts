/* The holder and its views (spec/access.md, spec/view.md), with the fake reader and the real seal: who may see what, that they
   see that and no more, that it ends, that all of it is in the log, and that nothing secret leaves the holder's keys.
     OPENSSL=<3.5 or later> npx tsx test/holder.test.ts        (after npm ci in ../seal) */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { differences, findAdapters } from "../door.js";
import { Holder, endedBecause, fileKeys, newKeys, notInLog, readLog } from "../holder.js";
import { signRequest } from "../requests.js";
import { ledgerCsv, type Grant, type Movement } from "../spec.js";
import { lowest } from "../summary.js";
import { checkAgainst, checkView, seal } from "../view.js";

const CORE = new URL("..", import.meta.url).pathname, HERE = new URL(".", import.meta.url).pathname, adapters = findAdapters([HERE]);
const tmp = mkdtempSync(join(tmpdir(), "cbooks-holder-"));
process.env.TMPDIR = join(tmp, "tmp"); mkdirSync(process.env.TMPDIR);       // so that what is left behind there can be seen
let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got?: unknown) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 900)}`}`); ok ? pass++ : fail++; };
const refused = async (what: string, run: () => Promise<unknown> | unknown, says: RegExp) => { let e: Error | undefined; try { await run(); } catch (x) { e = x as Error; } check(what, !!e && says.test(e.message), e?.message ?? "it was done"); };
const files = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).map(f => join(dir, f)).filter(f => statSync(f).isFile());

const net = "eip155:31337", A = `${net}:0x00000000000000000000000000000000000000a1`, B = `${net}:0x00000000000000000000000000000000000000b2`;
const C = `${net}/erc7984:0x00000000000000000000000000000000000000c1`, D = `${net}/erc7984:0x00000000000000000000000000000000000000d1`;
const SECRET = "5e".repeat(32), KEYED = "http://127.0.0.1:1/v2/endpoint-key-0123456789abcdef", key = join(tmp, "reader.key");
writeFileSync(key, `0x${SECRET}\n`);
const fingerprint = "sha256:" + createHash("sha256").update(readFileSync(key)).digest("hex");
const grant = (id: string, over: Partial<Grant> = {}): Grant => ({ version: "read-grant/0", id: `urn:uuid:${id}`, family: "decrypt", method: "fake-key", account: A, assets: [C, D], material: { kind: "test key", fingerprint, held_by: "the test" },
    from: "2026-01-01T00:00:00Z", revocable: "network", issued_by: A, issued_at: "2026-01-01T00:00:00Z", ...over });
const source = (mode = "ledger") => ({ material: key, endpoints: [KEYED], settings: { mode } });

let clock = new Date("2027-02-01T00:00:00Z"); const now = () => clock;
const keys = newKeys(join(tmp, "keys")), dir = join(tmp, "holder"), holder = await Holder.create(dir, "Acme Pty Ltd", keys, { now });
const out = (name: string) => join(tmp, "views", name), read = (f: string) => readFileSync(f, "utf8"), json = (f: string) => JSON.parse(read(f));
const view = (access: string, name: string, over = {}, o = {}) => holder.view({ access, ...over }, keys, adapters, out(name), o);
const december = { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" };

// ---- holding ----
await holder.hold(grant("own"), source(), keys, adapters);
await holder.hold(grant("token", { method: "fake-auditor", account: undefined, revocable: "forward" }), source(), keys, adapters);
await holder.hold(grant("signed", { method: "fake-untied-key", revocable: "none", statement: "0x" + "ab".repeat(65) }), source(), keys, adapters);
check("what opens a grant is kept encrypted: neither the key nor the endpoint's is anywhere in the folder", !files(dir).some(f => { const t = read(f); return t.includes(SECRET) || t.includes("endpoint-key") || t.includes(Buffer.from(read(key)).toString("base64").slice(0, 30)); }), files(dir));
check("and for this user's eyes only", files(dir).every(f => (statSync(f).mode & 0o077) === 0) && (statSync(dir).mode & 0o077) === 0 && (statSync(join(tmp, "keys/holder.key")).mode & 0o077) === 0);
await refused("a grant is held once", () => holder.hold(grant("own"), source(), keys, adapters), /is held already/);
await refused("a key that is not the grant's is not held", () => holder.hold(grant("wrong", { material: { kind: "k", fingerprint: "sha256:" + "0".repeat(64), held_by: "x" } }), source(), keys, adapters), /its SHA-256 differs/);

// ---- giving ----
const auditor = await holder.give({ grant: "urn:uuid:own", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", assets: [C], ...december });
for (const [what, over, says] of <[string, Partial<Parameters<Holder["give"]>[0]>, RegExp][]>[
    ["another account than the grant's", { account: B }, /reads .*a1 only/], ["an asset the grant does not read", { assets: [C, C.replace("c1", "ee")] }, /only, not .*ee/],
    ["a time before the grant's", { from: "2025-12-31T23:59:59Z" }, /begins on 2026-01-01/], ["an end that is past", { expires: "2027-01-31T00:00:00Z" }, /would have ended already/],
    ["a period that is none", { from: "2026-12-02T00:00:00Z", until: "2026-12-02T00:00:00Z" }, /nothing lies between/], ["a grant that is not held", { grant: "urn:uuid:none" }, /no grant/],
    ["a name of two lines", { to: "Auditor\nLLP" }, /does not follow the specification/],
]) await refused(`no access to ${what}`, () => holder.give({ grant: "urn:uuid:own", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", ...over }), says);

// ---- a view ----
const made = await view(auditor.id, "december"), V = out("december"), rows = json(join(V, "movements.json"));
check("the view holds the month in the asset allowed, and nothing of the other", made.movements === 2 && rows.every((m: { asset: string }) => m.asset === C) && !files(V).some(f => read(f).includes("0000d1")), rows);
check("only that was read: the grant was narrowed before the reader saw it", made.notes.join() === `read ${A} in ${C}`, made.notes);
check("it says for whom, by whom, what, and where it is in the log", made.view.for === "Auditor LLP" && made.view.holder === "Acme Pty Ltd" && made.view.from === december.from && made.view.until === december.until && made.view.log!.entry === holder.entries().length && !notInLog(dir, made.view), made.view);
check("no key is in it, nor left in the temporary folder", !files(V).some(f => read(f).includes(SECRET) || read(f).includes("endpoint-key")) && !files(process.env.TMPDIR).some(f => read(f).includes(SECRET)), files(process.env.TMPDIR));
const good = await checkView(V, holder.head.signer);
check("whoever receives it finds it whole, and the holder's", good.checks.every(c => c.ok) && good.checks.length === 7 && good.problems.length === 0, good.checks);
await Promise.all([["another account's", B, december.from, december.until], ["another beginning's", A, "2026-11-30T00:00:00Z", december.until], ["another end's", A, december.from, "2027-01-02T00:00:00Z"]].map(async ([what, account, from, until], i) => {
    const f = join(tmp, `sealed-${i}`); cpSync(V, f, { recursive: true }); rmSync(join(f, "seal.json")); await seal([f, "--account", account, "--from", from, "--to", until, "--keys", keys.signing]); const { checks } = await checkView(f, holder.head.signer);
    check(`a sound seal of the holder's own, and ${what}, is not this view's`, checks.filter(c => !c.ok).map(c => `${c.what}: ${c.why}`).join() === `the seal is this view's: it is over ${account}, ${from} to ${until}`, checks.filter(c => !c.ok));
}));
await refused("a seal that cannot be made says why, in its own words", () => seal([V, "--account", A]), /^the seal: --from and --to are required \(ISO times\)$/);
const week = await view(auditor.id, "week", { from: "2026-12-10T00:00:00Z", until: "2026-12-17T00:00:00Z" });
check("part of what they may see can be asked for", week.view.from === "2026-12-10T00:00:00Z" && (await checkView(out("week"))).checks.every(c => c.ok));

const one = await holder.give({ grant: "urn:uuid:token", to: "Tax office", expires: "2027-06-30T00:00:00Z", account: B, ...december });
const bs = await view(one.id, "one-account");
check("one account of a token's: that account only, in each of its assets", bs.movements === 4 && json(join(out("one-account"), "movements.json")).every((m: { account: string }) => m.account === B) && !read(join(out("one-account"), "movements.json")).includes("00a1"));
const all = await holder.give({ grant: "urn:uuid:token", to: "The issuer", expires: "2027-06-30T00:00:00Z", ...december });
check("or every account, where that is what was given", (await view(all.id, "every-account")).movements === 8 && (await checkView(out("every-account"))).checks.every(c => c.ok));

const signed = await holder.give({ grant: "urn:uuid:signed", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", assets: [D], ...december }), cut = await view(signed.id, "signed");
check("a grant its account signed is read as signed, and cut after: only the asset allowed", cut.movements === 2 && json(join(out("signed"), "movements.json")).every((m: { asset: string }) => m.asset === D) && json(join(out("signed"), "balances.json")).length === 1 && !files(out("signed")).some(f => read(f).includes("0000c1")), cut);
check("and the notes, which name the rest, are held back and said to be", /^2 of the read's notes are held back/.test(cut.notes.join()), cut.notes);

const unsigned = await holder.give({ grant: "urn:uuid:signed", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", ...december }), uncut = await view(unsigned.id, "signed-whole");
check("   with no proof: one of the whole read would show more than the view; one of all that was read has it", !cut.proven && !existsSync(join(out("signed"), "proof.json")) && uncut.movements === 4 && uncut.proven, [cut.proven, uncut.proven, uncut.movements]);
await holder.hold(grant("signed-wide", { method: "fake-untied-key", revocable: "none", statement: "0x" + "ab".repeat(65), assets: undefined }), source(), keys, adapters); const named = await holder.give({ grant: "urn:uuid:signed-wide", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", assets: [C], ...december }), narrow = await view(named.id, "signed-wide");
check("   one that names no asset is wider than any view of one", narrow.movements === 2 && !narrow.proven && /held back/.test(narrow.notes.join()), [narrow.movements, narrow.proven, narrow.notes]);
await holder.hold(grant("open", { method: "fake-open", family: "public", revocable: "none", material: undefined }), { ...source(), material: null }, keys, adapters); const anyone = await holder.give({ grant: "urn:uuid:open", to: "Anyone", expires: "2027-06-30T00:00:00Z", assets: [C], ...december });
check("a grant with nothing to open is held and shown as any other", (await view(anyone.id, "open")).movements === 2 && (await checkView(out("open"), holder.head.signer)).checks.every(c => c.ok));
await holder.hold(grant("troubled"), source("disagree"), keys, adapters);
const bad = await holder.give({ grant: "urn:uuid:troubled", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", assets: [C], ...december }), shown = await view(bad.id, "troubled");
check("a read with problems is shown with them, not kept quiet", shown.problems.some(p => /TWO READS DISAGREE/.test(p)) && (await checkView(out("troubled"))).problems.some(p => /TWO READS DISAGREE/.test(p)), shown.problems);

// ---- what is refused, and that it is written down ----
const last = () => { const e = holder.entries().at(-1)!; return e.did === "refused" ? e.why : `(${e.did})`; };
for (const [what, over, says] of [["an earlier time", { from: "2026-11-30T00:00:00Z" }, /begins on 2026-12-01/], ["a later one", { until: "2027-01-02T00:00:00Z" }, /ends on 2027-01-01/], ["another asset", { assets: [D] }, /only, not .*d1/], ["another account", { account: B }, /only, not .*b2/]] as const) {
    await refused(`asked for ${what} than was given: refused, not cut down`, () => view(auditor.id, "wider", over), says);
    check("   and in the log, with no folder made", says.test(last()) && !existsSync(out("wider")), last());
}
await refused("a folder with something in it is not written over", () => view(auditor.id, "december"), /is not empty/);
await holder.hold(grant("revoked"), source("revoked-read"), keys, adapters);
const gone = await holder.give({ grant: "urn:uuid:revoked", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z" });
await refused("a grant its owner removed on the network shows nothing to anyone", () => view(gone.id, "gone"), /no longer names this reader/);
check("   and the log says it was the network", /^access-refused: the ledger no longer names this reader/.test(last()), last());

// ---- it ends ----
const slow = await holder.give({ grant: "urn:uuid:own", to: "Too late", expires: "2027-06-30T00:00:00Z", ...december });
const reading = view(slow.id, "during").then(() => "it was made", e => (e as Error).message);
await holder.withdraw(slow.id, "engagement over");                    // it was found good as it was asked for, and the read has begun
check("withdrawn while the view was being read: not handed over", /this access shows nothing: it was withdrawn on 2027-02-01T00:00:00Z \(engagement over\)/.test(await reading) && !existsSync(out("during")), await reading);
const halves = () => readdirSync(join(tmp, "views")).filter(f => f.includes(".part-")); check("   and nothing of it stays beside its place", !halves().length, halves());
await refused("withdrawn: nothing more", () => view(slow.id, "after"), /was withdrawn/);
await holder.hold(grant("noisy"), source("noise"), keys, adapters); const noisy = await holder.give({ grant: "urn:uuid:noisy", to: "Auditor LLP", expires: "2027-06-30T00:00:00Z", assets: [C], ...december }), busy = out("busy"); for (const d of [out("empty-already"), busy]) mkdirSync(d);
check("a folder that is there and empty will do", (await view(noisy.id, "empty-already")).movements === 2 && readdirSync(out("empty-already")).includes("seal.json"));
await refused("what someone puts there while it is read stops it", () => view(noisy.id, "busy", {}, { said: () => writeFileSync(join(busy, "mine.txt"), "mine") }), /ENOTEMPTY/); check("   and is not touched", readdirSync(busy).join() === "mine.txt" && !halves().length, [readdirSync(busy), halves()]);
await refused("and withdrawn once", () => holder.withdraw(slow.id), /is over already/);
clock = new Date("2027-06-30T00:00:00Z");
await refused("on the day it ends, it has ended", () => view(auditor.id, "late"), /it ended on 2027-06-30/);
clock = new Date("2027-06-29T23:59:59Z");
check("and not a second before", (await view(auditor.id, "just-in-time")).movements === 2);
clock = new Date("2027-02-01T00:00:00Z");
const boxes = () => readdirSync(join(dir, "sealed")).length, had = boxes();
await holder.drop("urn:uuid:token", "the token is no longer ours");
check("a grant dropped: what opened it is deleted, and every access under it is over", boxes() === had - 1 && [one, all].every(a => /its grant was dropped/.test(endedBecause(holder.standing().given.get(a.id)!, clock) ?? "")));
await refused("   with nothing to give from it", () => holder.give({ grant: "urn:uuid:token", to: "x", expires: "2027-06-30T00:00:00Z" }), /was dropped on/);
await holder.hold(grant("token", { method: "fake-auditor", account: undefined, revocable: "forward" }), source(), keys, adapters);
await refused("held again later, it gives back no access that ended", () => view(one.id, "revived"), /its grant was dropped/);

// ---- keys ----
await refused("another holder's keys open nothing", () => holder.view({ access: auditor.id }, newKeys(join(tmp, "other-keys")), adapters, out("other")), /^these are not the keys this holder signs with$/); check("   which the log says as it was", last() === "these are not the keys this holder signs with", last());
const swapped = join(tmp, "swapped"); cpSync(dir, swapped, { recursive: true });
const [x, y] = ["own", "signed"].map(g => join(swapped, "sealed", `${createHash("sha256").update(`urn:uuid:${g}`).digest("hex").slice(0, 40)}.box`)), was = read(x); writeFileSync(x, read(y)); writeFileSync(y, was);
const opened = await Promise.all([auditor, signed, bad].map(a => Holder.open(swapped, { now }).view({ access: a.id }, keys, adapters, out(`swapped-${a.id.slice(-6)}`)).then(() => "", e => (e as Error).message)));
check("what is sealed for one grant does not open as another's", /does not open with these keys/.test(opened[0]) && /does not open with these keys/.test(opened[1]) && opened[2] === "", opened);
const emptied = join(tmp, "emptied"); cpSync(dir, emptied, { recursive: true }); rmSync(join(emptied, "sealed"), { recursive: true });
await refused("where what opens a grant is gone, that is said", () => Holder.open(emptied, { now }).view({ access: auditor.id }, keys, adapters, out("emptied")), /^what opens the grant urn:uuid:own is not here$/);
await refused("without its keys, a holder's folder opens nothing", () => holder.view({ access: auditor.id }, fileKeys(join(tmp, "nowhere")), adapters, out("keyless")), /no holder.key|not the keys/);

// ---- a view that was changed ----
const changed = async (what: string, change: (d: string) => void, says: RegExp, signer?: string) => { const d = join(tmp, "changed", String(pass)); cpSync(V, d, { recursive: true }); change(d); const r = await checkView(d, signer); check(what, r.checks.some(c => !c.ok && says.test(`${c.what}: ${c.why}`)), r.checks); return d; };
await changed("a cent changed in the ledger is caught", d => writeFileSync(join(d, "ledger.csv"), read(join(d, "ledger.csv")).replace("100.000000", "100.010000")), /ledger\.csv.*CHANGED/);
await changed("a file added is caught", d => writeFileSync(join(d, "extra.txt"), "x"), /added after sealing/);
await changed("and a folder, which a seal does not cover", d => { mkdirSync(join(d, "more")); writeFileSync(join(d, "more/ledger.csv"), "x"); }, /more: not part of a view/);
await changed("a file taken out is caught", d => spawnSync("rm", [join(d, "balances.json")]), /MISSING/);
const resealed = async (change: (d: string) => void, from = V) => { const d = join(tmp, "changed", `re-${pass}`); cpSync(from, d, { recursive: true }); change(d); spawnSync("rm", [join(d, "seal.json")]); const v = json(join(d, "view.json")); await seal([d, "--account", v.account, "--from", v.from, "--to", v.until, "--keys", join(tmp, "forger")]); return d; };
const forged = await resealed(d => { for (const f of ["ledger.csv", "movements.json"]) writeFileSync(join(d, f), read(join(d, f)).replaceAll("-30.000000", "-31.000000")); });
check("a ledger changed and sealed again with another key does not add up", (await checkView(forged)).checks.some(c => !c.ok), (await checkView(forged)).checks);
const careful = await resealed(d => writeFileSync(join(d, "view.json"), read(join(d, "view.json")).replace("Auditor LLP", "Someone else")));
check("one sealed again with nothing else amiss is caught by the holder's own key", (await checkView(careful)).checks.every(c => c.ok) && (await checkView(careful, holder.head.signer)).checks.some(c => !c.ok && /sealed by the holder/.test(c.what)));
const wide = await resealed(d => { const v = json(join(d, "view.json")); writeFileSync(join(d, "view.json"), JSON.stringify({ ...v, until: "2026-12-03T00:00:00Z" })); });
check("a view that holds more than it says is caught", (await checkView(wide)).checks.some(c => !c.ok && /outside the period|receipt is of/.test(c.why ?? "")), (await checkView(wide)).checks);
const quiet = await resealed(d => {
    const list = (json(join(d, "movements.json")) as Movement[]).map((m, i) => i ? m : { ...m, checks: "COULD NOT CONFIRM: a balance that does not tie out" }), receipt = json(join(d, "read.json"));
    writeFileSync(join(d, "movements.json"), JSON.stringify(list, null, 2) + "\n"); writeFileSync(join(d, "ledger.csv"), ledgerCsv(list));
    for (const f of ["movements.json", "ledger.csv"]) receipt.files[f] = "sha256:" + createHash("sha256").update(readFileSync(join(d, f))).digest("hex");
    writeFileSync(join(d, "read.json"), JSON.stringify(receipt, null, 2) + "\n");
});
check("a problem left out of its receipt is caught", (await checkView(quiet)).checks.some(c => !c.ok && /a problem its receipt does not name: .*does not tie out/.test(c.why ?? "")), (await checkView(quiet)).checks);

// ---- against the network, by whoever receives it ----
const NET = ["https://checker.example"], against = async (d: string, mode = "ledger") => { const r = await checkAgainst(d, json(join(d, "view.json")), NET, adapters, { settings: { mode } }); return { ...r, bad: r.checks.filter(c => !c.ok).map(c => `${c.what}: ${c.why}`).join("; ") }; };
const open0 = await against(V);
check("a view carries its proof, and whoever receives it can check it against the network with no key", existsSync(join(V, "proof.json")) && !open0.notes.some(n => /states no balance/.test(n)) && !open0.bad && open0.checks.length === 3 && !open0.problems.length && !read(join(V, "proof.json")).includes(read(key).trim()), open0);
for (const [mode, says] of [["hides-one", /missing from the view: the network has a movement the books do not show: paid -30\.000000/], ["another-amount", /show paid -31\.000000.*on the network it is -30\.000000/], ["invents-one", /in 0x02, and the network has no such movement/], ["another-balance", /balances are the network's: .*from 5\.000000 to 75\.000000, and on the network it went from 0 to 70/],
    ["another-party", /has it otherwise: Bob/], ["opens-less", /^$/]] as [string, RegExp][]) {
    await holder.hold(grant(`lie-${mode}`, { assets: [C] }), source(mode), keys, adapters);
    const a = await holder.give({ grant: `urn:uuid:lie-${mode}`, to: "Auditor LLP", from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z", expires: "2027-06-30T00:00:00Z" }), d = out(`lie-${mode}`);
    const m = await holder.view({ access: a.id }, keys, adapters, d), r = await against(d, mode);
    const whole = (await checkView(d, holder.head.signer)).checks.every(c => c.ok) && m.proven;
    if (mode === "opens-less") check("what a proof does not show is said to be unproven, and not to be wrong", whole && !r.bad && /the proof does not open it: the proof says nothing of it.*the proof shows no balance/.test(r.unproven.join("; ")), r);
    else check(`a holder who lies (${mode}) is caught by the network, though the view is whole`, whole && says.test(r.bad) && !r.unproven.length, r);
}
check("a hidden one whose amount nothing opens is named, and not called nothing", /do not show: received \(an amount not opened\) at /.test(differences({ movements: [], balances: [] }, { movements: [{ ...(json(join(V, "movements.json"))[0] as Movement), amount: "0", reads: [], checks: "COULD NOT READ: x" }], balances: [] }).hidden.join()));
const shut = (m: Movement): Movement => ({ ...m, amount: "0", reads: [], checks: "COULD NOT READ: x" }), first = json(join(V, "movements.json"))[0] as Movement, apart = (shown: Movement) => differences({ movements: [shown], balances: [] }, { movements: [shut(first)], balances: [] });
check("of a payment whose amount nothing opens, the rest is still held to the network", apart(first).unproven.length === 1 && !apart(first).wrong.length && /otherwise: Bob/.test(apart({ ...first, party: "Carol" }).wrong.join()) && apart({ ...first, party: "Carol" }).unproven.length === 1);
const m0 = json(join(V, "movements.json"))[0] as Movement, bal = (opening: string) => ({ movements: [], balances: [{ account: m0.account, asset: m0.asset, opening, closing: "5" }] }), begins = (amount: string) => ({ movements: [{ ...m0, movement: "opening" as const, amount, checks: "opening balance", reads: [] }], balances: [] });
check("an opening balance in the books is held to the proven one, and is unproven where none is", !differences(begins("5"), bal("5.00")).balances.length && /begin with 6 .*it was 5/.test(differences(begins("6"), bal("5")).balances.join()) && differences(begins("6"), { movements: [], balances: [] }).unproven.length === 1);
const bare = await holder.view({ access: auditor.id }, keys, adapters, out("bare"), { prove: false });
check("what the reader is told comes from the checker: a file that says where to look is no proof", /does not follow the specification/.test(await (async () => { const d = join(tmp, "told"); cpSync(V, d, { recursive: true }); writeFileSync(join(d, "proof.json"), JSON.stringify({ ...json(join(d, "proof.json")), settings: { mode: "ledger" } })); return against(d).then(() => "", e => (e as Error).message); })()));
check("one made without a proof has none, and says so when it is asked for", !bare.proven && !existsSync(join(out("bare"), "proof.json")) && /carries no proof/.test(await against(out("bare")).then(() => "", e => (e as Error).message)));
await changed("a proof changed in the view is caught as any file is", d => writeFileSync(join(d, "proof.json"), read(join(d, "proof.json")).replace('"of": 2', '"of": 3')), /proof\.json.*CHANGED/);

// ---- less than every movement (spec/summary.md) ----
{
    const less = (shows: Parameters<Holder["give"]>[0]["shows"], over = {}) => holder.give({ grant: "urn:uuid:own", to: "The bank", expires: "2027-06-30T00:00:00Z", assets: [C], ...december, shows, ...over });
    const sorted = (x: unknown): unknown => Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : x;
    const lines = (d: string) => json(join(d, "summary.json")).lines, verdict = async (d: string) => (await checkView(d)).checks.filter(c => !c.ok).map(c => c.why).join("; ");
    const shown: Record<string, string> = {};
    for (const [kind, shows, want] of [["totals", "totals", [{ account: A, asset: C, opening: "0", closing: "70.000000", totals: [{ movement: "paid", count: 1, amount: "-30.000000" }, { movement: "received", count: 1, amount: "100.000000" }] }]],
        ["balances", "balances", [{ account: A, asset: C, opening: "0", closing: "70.000000" }]], ["at least", { at_least: "50" }, [{ account: A, asset: C, at_least: "50" }]], ["never below", { never_below: "0" }, [{ account: A, asset: C, never_below: "0" }]]] as const) {
        const d = shown[kind] = out(`less-${kind.replace(" ", "-")}`), m = await view((await less(shows)).id, d.split("/").at(-1)!), all = files(d).map(read).join("");
        check(`a view of ${kind}: those, and no movement anywhere in it`, JSON.stringify(sorted(lines(d))) === JSON.stringify(sorted(want)) && readdirSync(d).sort().join() === "proof.json,seal.json,summary.json,view.json" && !all.includes("time_utc") && !all.includes('"Bob"') && !!m.lines, lines(d));
        check("   whole, and proven to whoever receives it, by a proof of that and no more", await verdict(d) === "" && m.proven && (await against(d)).bad === "" && !(await against(d)).unproven.length && json(join(d, "proof.json")).proof.less === JSON.stringify(shows), await against(d));
    }
    check("a view of at least so much says neither what was held nor what moved", !files(shown["at least"]).some(f => /70\.0|100\.0|30\.0/.test(read(f))));
    await refused("more than was held is not shown, and the refusal does not say how much was", async () => view((await less({ at_least: "70.000001" })).id, "too-much"), /held less than 70\.000001$/);
    await refused("nor is what was held at the end shown as held all along, where it was not", async () => view((await less({ never_below: "70" })).id, "not-always"), /at some moment in it the account held less than 70$/);
    const walk = (opening: string, ...amounts: string[]) => ({ movements: amounts.map(amount => ({ movement: "paid", amount }) as Movement), balances: [{ account: A, asset: C, opening, closing: "0" }] });
    check("the least ever held is found at the start, in the middle and at the end", lowest(walk("5.00", "1", "2")) === "5.00" && lowest(walk("9", "-8.5", "20", "-3")) === "0.5" && lowest(walk("9", "3", "-11.25")) === "0.75" && lowest(walk("4")) === "4");
    await refused("it is said of one asset", () => less({ at_least: "5" }, { assets: [C, D] }), /one account in one asset/);
    await refused("and is an amount", () => less({ at_least: "-5" }), /does not follow the specification/);
    const trouble = await holder.give({ grant: "urn:uuid:troubled", to: "The bank", expires: "2027-06-30T00:00:00Z", assets: [C], ...december, shows: "totals" });
    await refused("a read with a problem in it has no summary: it would not say so", () => view(trouble.id, "troubled-totals"), /has problems in it/);
    // beside the network: a proof laid into a view of every account, and a view that states no balance
    const laid = join(tmp, "edited", "laid"), silent = join(tmp, "edited", "silent"); cpSync(out("every-account"), laid, { recursive: true }); cpSync(join(V, "proof.json"), join(laid, "proof.json")); cpSync(V, silent, { recursive: true, filter: f => !f.endsWith("balances.json") });
    await refused("a proof is of one account, and shows nothing of every account", () => checkAgainst(laid, json(join(laid, "view.json")), ["http://127.0.0.1:1"], adapters, { settings: { mode: "ledger" } }), /^a proof is of one account, and this view is of every account on its assets$/);
    const unsaid = await checkAgainst(silent, json(join(silent, "view.json")), ["http://127.0.0.1:1"], adapters, { settings: { mode: "ledger" } });
    check("a view that states no balance is told of the one its proof shows", unsaid.notes[0] === "the view states no balance, though the proof shows one" && unsaid.checks.length === 2 && unsaid.checks.every(c => c.ok), unsaid);
    // what is in a view is looked at whatever its seal says of it: each thing that can be another's, by itself
    const edited = async (from: string, name: string, change: (x: any) => unknown, i: number) => { const d = join(tmp, "edited", String(i)), f = join(d, name); cpSync(from, d, { recursive: true }); if (name.endsWith(".json")) { const x = json(f); change(x); writeFileSync(f, JSON.stringify(x)); } else writeFileSync(f, String(change(read(f)))); return (await checkView(d)).checks.at(-1)!; };
    await Promise.all((<[string, string, string, (x: any) => unknown, RegExp][]>[
        ["a summary of another read", shown.totals, "summary.json", x => { x.grant = "urn:uuid:another"; }, /^it is of a read with urn:uuid:another$/], ["one that shows something else", shown.totals, "summary.json", x => { x.shows = "balances"; }, /^it shows .+, and the view says .+$/],
        ["one that begins before the view", shown.totals, "summary.json", x => { x.covered.from = "2026-11-30T23:59:59Z"; }, /^it covers 2026-11-30T23:59:59Z to /], ["one that ends after it", shown.totals, "summary.json", x => { x.covered.until = "2027-01-01T00:00:01Z"; }, /^it covers .* to 2027-01-01T00:00:01Z$/],
        ["a movement of another read", V, "movements.json", x => { x[1].grant = "urn:uuid:another"; }, /^movement 2 .* was read with the grant urn:uuid:another, not the view's$/], ["balances that the movements do not make", V, "balances.json", x => { x[0].closing = "71.000000"; }, /^a problem its receipt does not name: COULD NOT CONFIRM: /], ["a movement that is none", V, "movements.json", x => { x[1].amount = "1e3"; }, /^movement 2 does not follow the specification: /], ["a receipt of another read", V, "read.json", x => { x.grant = "urn:uuid:another"; }, /^its receipt is of a read with urn:uuid:another$/],
        ["one of another beginning", V, "read.json", x => { x.period.from = "2026-12-01T00:00:01Z"; }, /^its receipt is of 2026-12-01T00:00:01Z to /], ["one of another end", V, "read.json", x => { x.period.until = "2026-12-31T23:59:59Z"; }, /^its receipt is of .* to 2026-12-31T23:59:59Z$/],
        ["one that names another file", V, "read.json", x => { x.files["balances.json"] = `sha256:${"0".repeat(64)}`; }, /^balances\.json is not the one its receipt names$/], ["a ledger that says something else", V, "ledger.csv", x => x.replace("Bob", "Rob"), /^ledger\.csv is not the movements in movements\.json$/],
    ]).map(async ([what, from, name, change, says], i) => { const last = await edited(from, name, change, i); check(`${what} is not this view's`, !last.ok && says.test(last.why ?? ""), last); }));
    // whoever seals it again can write what they like: what does not add up is caught by itself, the rest by the network
    for (const [what, kind, change, alone, network] of <[string, string, (s: any) => void, RegExp, RegExp][]>[
        ["a total that is not one", "totals", s => { s.lines[0].totals[1].amount = "90.000000"; }, /its totals make 60\.000000, and it says 70/, /./], ["totals and balance changed together", "totals", s => { s.lines[0].totals[1].amount = "130.000000"; s.lines[0].closing = "100.000000"; }, /^$/, /held at the end 100\.000000, and on the network it is 70/],
        ["a payment too few", "totals", s => { s.lines[0].totals[1].count = 2; }, /^$/, /counts 2 "received".*has 1/], ["another balance", "balances", s => { s.lines[0].closing = "71.000000"; }, /^$/, /71\.000000, and on the network it is 70/],
        ["more than it was given to say", "at least", s => { s.lines[0].at_least = "60"; }, /says at least 60, and the view 50/, /./], ["another asset", "balances", s => { s.lines[0].asset = D; }, /outside the scope/, /./], ["a movement in it", "balances", s => { s.lines[0].totals = []; }, /is not of balances/, /./]]) {
        const d = await resealed(d => { const s = json(join(d, "summary.json")); change(s); writeFileSync(join(d, "summary.json"), JSON.stringify(s)); }, shown[kind]), found = await verdict(d);
        check(`changed and sealed again: ${what}`, alone.test(found) && (found !== "" || network.test((await against(d)).bad)), found || await against(d));
    }
    // a reader that proves the balances and not the totals: the difference is proven, and each total is the holder's word
    const partly = adapters.map(a => ({ ...a, manifest: { ...a.manifest, methods: { ...a.manifest.methods, "fake-key": { ...a.manifest.methods["fake-key"], proves: ["movements" as const, "balances" as const] } } } }));
    const half = out("half"); await holder.view({ access: (await less("totals")).id }, keys, partly, half);
    const { bad, unproven } = await against(half);
    check("totals that cannot be proven come with proven balances, and are said to be unproven", json(join(half, "proof.json")).shows === "balances" && await verdict(half) === "" && bad === "" && unproven.length === 1 && /what moved/.test(unproven[0]), { bad, unproven });
    const passed = await resealed(d => cpSync(join(shown.balances, "proof.json"), join(d, "proof.json")), shown["at least"]);
    check("a proof of something else than the view shows is none of it", /it is of balances, and the view shows at least/.test(await verdict(passed)), await verdict(passed));
    const raised = await resealed(d => { for (const f of ["summary.json", "view.json", "proof.json"]) writeFileSync(join(d, f), read(join(d, f)).replaceAll('"at_least": "50"', '"at_least": "60"')); }, shown["at least"]);
    check("at least 60, with the proof of at least 50: whole, and not proven", await verdict(raised) === "" && (await against(raised)).unproven.length === 1, await against(raised));
}

// ---- the log ----
const log = join(dir, "log.jsonl"), whole = read(log), copy = (text: string) => { const d = mkdtempSync(join(tmp, "log-")); writeFileSync(join(d, "log.jsonl"), text); return d; }, lines = whole.split("\n");
await refused("an entry changed breaks the log there", () => readLog(copy(whole.replace("Tax office", "Tax Office"))), /broken at entry \d+/);
await refused("one taken out breaks it too", () => readLog(copy(lines.filter((_, i) => i !== 5).join("\n"))), /broken at entry 5/);
check("the log cut short before a view no longer holds that view, which says so", /the log ends before entry/.test(notInLog(copy(lines.slice(0, made.view.log!.entry).join("\n") + "\n"), made.view)));
appendFileSync(log, '{"n":999,"did":"given","acc');
const before = holder.entries().length; await holder.withdraw(bad.id);
check("a line never finished is dropped, and the log goes on from the last whole one", holder.entries().length === before + 1 && holder.entries().at(-1)!.did === "withdrawn" && !read(log).includes('"n":999'), holder.entries().at(-1));
check("no amount, and no movement, is in the log", !/100\.0|"amount"/.test(read(log)));
await Promise.all(Array.from({ length: 25 }, (_, i) => holder.give({ grant: "urn:uuid:own", to: `Reader ${i}`, expires: "2027-06-30T00:00:00Z" })));
check("twenty-five given at once: each written, in one unbroken chain", holder.entries().filter(e => e.did === "given" && e.access.to.startsWith("Reader ")).length === 25);

// ---- the command ----
const cli = (...args: string[]) => { const r = spawnSync(process.execPath, ["--import", "tsx", "cbooks.ts", ...args], { cwd: CORE, encoding: "utf8" }); return { code: r.status, out: r.stdout + r.stderr }; };
const H = join(tmp, "cli"), K = join(tmp, "cli-keys"), g = join(tmp, "g.json"); writeFileSync(g, JSON.stringify(grant("cli")));
const says = (what: string, args: string[], code: number, re: RegExp) => { const r = cli(...args); check(what, r.code === code && re.test(r.out), r); return r.out; };
const base = ["hold", "--holder", H, "--grant", g, "--material", key, "--endpoint", KEYED, "--set", "mode=ledger", "--adapters", HERE];
says("the keys may not be kept in the holder's folder", [...base, "--keys", join(H, "keys"), "--name", "Acme"], 1, /keep the keys outside/);
const sealer = /sealed with the key (sha256:[0-9a-f]{64})/.exec(says("a holder begun, with its first grant", [...base, "--keys", K, "--name", "Acme"], 0, /Acme holds urn:uuid:cli[\s\S]*sealed with the key sha256:/))![1];
const given = says("access given", ["give", "--holder", H, "--grant", "cli", "--to", "Auditor LLP", "--month", "2026-12", "--asset", C, "--expires", "2099-01-01"], 0, /Auditor LLP may see .*until 2099-01-01T00:00:00Z/), id = /urn:uuid:([0-9a-f-]+)/.exec(given)![1];
says("a view made, by the beginning of the access's id", ["view", "--holder", H, "--keys", K, "--access", id.slice(0, 8), "--out", out("cli"), "--adapters", HERE], 0, /2 movements for Auditor LLP.*entry 3 of the log/);
says("whoever receives it checks it against the network, with an endpoint of their own and no key", ["verify", "--view", out("cli"), "--signer", sealer, "--endpoint", "https://checker.example", "--set", "mode=ledger", "--adapters", HERE], 0, /PASS {2}every movement shown is on the network as it is shown \(it has 2\)[\s\S]*it is what the network says/);
says("   and is told that they can, where they give none", ["verify", "--view", out("cli"), "--signer", sealer], 0, /It is whole, and what it says it is\.[\s\S]*it carries a proof, and takes an --endpoint/);
says("   but not that all is well, while no one has said whose seal it is", ["verify", "--view", out("cli")], 2, /NOT YET CHECKED: whose seal this is[\s\S]*\nIt is whole\. /);
says("one not all proven says so", ["verify", "--view", out("lie-opens-less"), "--endpoint", "https://checker.example", "--set", "mode=opens-less", "--adapters", HERE], 2, /NOT PROVEN: the books show paid[\s\S]*but not all of it is proven/);
says("one whose holder lied is not to be relied on", ["verify", "--view", out("lie-hides-one"), "--endpoint", "https://checker.example", "--set", "mode=hides-one", "--adapters", HERE], 1, /FAIL {2}no movement on the network is missing[\s\S]*DO NOT RELY ON IT/);
const invoice = { version: "payment-request/0", id: "A", account: "x", asset: "y", amount: "1", to: "z", carry: { in: "nothing" }, issued_at: "" } as const;
check("an invoice is signed with the same holder's key as a view's second signature", signRequest(invoice, join(K, "sign")).signer === `sha256:${json(join(out("cli"), "seal.json")).signatures[1].publicKeySha256}`);
const signer = /sha256:[0-9a-f]{64}/.exec(cli("access", "--holder", H).out)![0];
says("who may see what", ["access", "--holder", H], 0, /Auditor LLP: .*until 2099-01-01T00:00:00Z; 1 view\n/);
says("verified by whoever receives it", ["verify", "--view", out("cli"), "--signer", signer], 0, /a view for Auditor LLP, by Acme[\s\S]*It is whole/);
says("access withdrawn", ["withdraw", "--holder", H, "--access", id, "--why", "done"], 0, /sees nothing more. 1 view already given cannot be taken back/);
says("and refused from then on", ["view", "--holder", H, "--keys", K, "--access", id, "--out", out("cli-2"), "--adapters", HERE], 1, /NOT READ \(access-refused\).*was withdrawn/);
says("the log, read back, holds the view", ["log", "--holder", H, "--view", out("cli")], 0, /1  .*held urn:uuid:cli[\s\S]*REFUSED Auditor LLP[\s\S]*5 entries of Acme[\s\S]*it holds the view/);
// less than every movement, from giving it to checking it
const bank = /urn:uuid:([0-9a-f-]+)/.exec(says("access to at least so much, and no more", ["give", "--holder", H, "--grant", "cli", "--to", "The bank", "--month", "2026-12", "--asset", C, "--at-least", "50", "--expires", "2099-01-01"], 0, /The bank may see only that at least 50 is held in /))![1];
says("its view says that, and what was held it does not", ["view", "--holder", H, "--keys", K, "--access", bank, "--out", out("cli-bank"), "--adapters", HERE], 0, /^The bank is shown only that at least 50 is held in (?![\s\S]*70\.0)[\s\S]*at least 50 of .* was held at \S+Z: at that moment, and nothing is said of any other\nit carries a proof/);
says("whoever receives it checks that against the network", ["verify", "--view", out("cli-bank"), "--signer", sealer, "--endpoint", "https://checker.example", "--set", "mode=ledger", "--adapters", HERE], 0, /it says: at least 50 [\s\S]*PASS {2}the network's own balance is at least that[\s\S]*it is what the network says/);
const tax = /urn:uuid:([0-9a-f-]+)/.exec(says("access to totals", ["give", "--holder", H, "--grant", "cli", "--to", "The tax office", "--month", "2026-12", "--asset", C, "--shows", "totals", "--expires", "2099-01-01"], 0, /The tax office may see only the totals of /))![1];
says("its view, in words", ["view", "--holder", H, "--keys", K, "--access", tax, "--out", out("cli-tax"), "--adapters", HERE], 0, /-30\.000000 paid, in 1\n +100\.000000 received, in 1\n +70\.000000 held at \S+Z/);
says("both are in the log, without what was in them", ["log", "--holder", H, "--view", out("cli-tax")], 0, /made The bank the view .*: a summary(?![\s\S]*70\.0)[\s\S]*it holds the view/);
says("only one of the two ways is given at once", ["give", "--holder", H, "--grant", "cli", "--to", "x", "--shows", "totals", "--at-least", "5", "--expires", "2099-01-01"], 1, /one of --shows, --at-least and --never-below/);
says("and only what there is", ["give", "--holder", H, "--grant", "cli", "--to", "x", "--shows", "everything", "--expires", "2099-01-01"], 1, /takes totals or balances, not everything/);
const slowly = join(tmp, "slow.json"); writeFileSync(slowly, JSON.stringify(grant("slowly")));
cli("hold", "--holder", H, "--keys", K, "--grant", slowly, "--material", key, "--endpoint", KEYED, "--set", "mode=slow", "--adapters", HERE);
const waiting = /urn:uuid:([0-9a-f-]+)/.exec(cli("give", "--holder", H, "--grant", "slowly", "--to", "Auditor LLP", "--expires", "2099-01-01").out)![1], pipes = () => readdirSync(process.env.TMPDIR!).filter(f => f.startsWith("cbooks-"));
const inFiles = () => files(process.env.TMPDIR!).filter(f => statSync(f).isFile() && read(f).includes(SECRET));
for (const signal of ["SIGINT", "SIGKILL"] as const) {
    const d = out(`stopped-${signal}`), had = pipes().length, stopped = spawn(process.execPath, [join(CORE, "node_modules/tsx/dist/cli.mjs"), "cbooks.ts", "view", "--holder", H, "--keys", K, "--access", waiting, "--out", d, "--adapters", HERE], { cwd: CORE, stdio: "ignore", detached: true });
    for (const past = Date.now() + 20_000; pipes().length === had && Date.now() < past;) await new Promise(r => setTimeout(r, 50));
    const there = pipes().length - had, written = inFiles(); process.kill(signal === "SIGINT" ? stopped.pid! : -stopped.pid!, signal); const code = await new Promise(done => stopped.on("close", done));
    check(`ended by ${signal} while it reads: what opens the grant was never in a file, and no view is made`, there === 1 && !written.length && !inFiles().length && !existsSync(d)
        && (signal === "SIGKILL" || (code === 1 && pipes().length === had && /it was stopped before the view was made/.test(cli("log", "--holder", H).out))), { there, written, code, left: inFiles() });
}
const sofar = readLog(H).entries.length;
const racing = await Promise.all(Array.from({ length: 4 }, (_, i) => new Promise<number | null>(done => spawn(process.execPath, ["--import", "tsx", "cbooks.ts", "give", "--holder", H, "--grant", "cli", "--to", `P${i}`, "--expires", "2099-01-01"], { cwd: CORE, stdio: "ignore" }).on("close", done))));
check("four processes giving at once keep one log", racing.every(c => c === 0) && readLog(H).entries.length === sofar + 4, racing);

// ---- copies, and files an earlier version made (test/before) ---------------------------------------------------------------------------------
{
    const h = join(tmp, "copied/holder"), k = join(tmp, "copied/keys"), old = join(tmp, "older"), id = (out: string) => /urn:uuid:[0-9a-f-]{36}/.exec(out)![0];
    const g = join(tmp, "copied.json"); writeFileSync(g, JSON.stringify(grant("copied"))); cli("hold", "--holder", h, "--keys", k, "--name", "Acme", "--grant", g, "--material", key, "--endpoint", KEYED, "--set", "mode=ledger", "--adapters", HERE);
    const giveAs = (dir: string) => cli("give", "--holder", dir, "--grant", "urn:uuid:copied", "--to", "Auditor", "--expires", "2099-01-01", "--month", "2026-12"), one = id(giveAs(h).out); cpSync(h, old, { recursive: true });
    const see = (dir: string, keys: string, access: string, name: string) => cli("view", "--holder", dir, "--keys", keys, "--access", access, "--adapters", HERE, "--out", join(tmp, "copied", name));
    cli("withdraw", "--holder", h, "--access", one); const two = id(giveAs(h).out), made = see(h, k, two, "since");
    cpSync(h, join(tmp, "moved/holder"), { recursive: true }); cpSync(k, join(tmp, "moved/keys"), { recursive: true });
    check("a copy of both, in another place, is the holder", made.code === 0 && see(join(tmp, "moved/holder"), join(tmp, "moved/keys"), two, "moved").code === 0 && /was withdrawn/.test(see(join(tmp, "moved/holder"), join(tmp, "moved/keys"), one, "ended").out));
    check("an older copy of it does not hold a view handed out since, and says so", /the log ends before entry/.test(cli("log", "--holder", old, "--view", join(tmp, "copied/since")).out), cli("log", "--holder", old, "--view", join(tmp, "copied/since")).out);
    check("   and shows again what was withdrawn since, until it is withdrawn again (spec/access.md)", see(old, k, one, "again").code === 0 && cli("withdraw", "--holder", old, "--access", one).code === 0 && see(old, k, one, "no more").code === 1);
    newKeys(join(tmp, "copied/others")); const without = see(h, join(tmp, "copied/others"), two, "without");
    check("without its keys nothing it holds opens", without.code === 1 && /not the keys this holder signs with/.test(without.out), without.out);
    appendFileSync(join(old, "log.jsonl"), '{"n":99,"at":"2026'); check("a line of the log cut off in the copy did not happen", cli("log", "--holder", old).code === 0);
    const before = join(HERE, "before"), books = cli("books", "--read", join(before, "read"), "--currency", "USD", "--out", join(tmp, "before-books")), seen = cli("verify", "--view", join(before, "view")), log = cli("log", "--holder", join(before, "holder")), asked = cli("verify", "--request", join(before, "request.json"));
    check("what an earlier version made is still read: its books, its view, its log, its invoice", books.code === 0 && seen.code === 2 && !/FAIL/.test(seen.out) && log.code === 0 && asked.code === 2 && !/FAIL/.test(asked.out), [books, seen, log, asked].map(r => `${r.code} ${r.out.slice(-160)}`));
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
