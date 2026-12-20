/* What a holder's folder says, and what is made of one that was changed: its keys, its log, who may see what, and what is refused before
   anything is read. Nothing is sealed or read here, so it is quick; holder.test.ts makes the views.
     npx tsx test/log.test.ts */
import { createHash } from "node:crypto";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAdapters } from "../door.js";
import { Holder, endedBecause, fileKeys, keysInside, newKeys, notInLog, readLog, type Access } from "../holder.js";
import type { Grant } from "../spec.js";
import type { View } from "../view.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)?.slice(0, 900)}`}`); ok ? pass++ : fail++; };
const says = async (run: () => unknown) => { try { await run(); return "taken"; } catch (e) { return (e as Error).message; } };
const is = async (what: string, run: () => unknown, want: string | RegExp) => { const got = await says(run); check(what, typeof want === "string" ? got === want : want.test(got), got); };
const tmp = mkdtempSync(join(tmpdir(), "cbooks-log-")), sha = (t: string | Buffer) => `sha256:${createHash("sha256").update(t).digest("hex")}`; let n = 0; const folder = () => { const d = join(tmp, String(n++)); mkdirSync(d); return d; };

// ---- the keys -------------------------------------------------------------------------------------------------------------------------------
{
    const dir = join(tmp, "new", "keys"), keys = newKeys(dir), file = join(dir, "holder.key"), made = readFileSync(file, "utf8");
    check("a new key is 32 bytes in hex, in a folder that is its owner's alone", /^[0-9a-f]{64}\n$/.test(made) && !(statSync(file).mode & 0o077) && !(statSync(dir).mode & 0o077) && keys.signing === join(dir, "sign"));
    newKeys(dir); check("   and is never replaced", readFileSync(file, "utf8") === made);
    const sealed = keys.seal("mine", "the text, été"); check("what is sealed opens under its own label, and is another each time", keys.open("mine", sealed) === "the text, été" && keys.seal("mine", "the text, été") !== sealed && !sealed.includes("text"));
    const shut = "what is sealed here does not open with these keys: they are another holder's, or it was changed", at = (i: number) => { const b = Buffer.from(sealed.slice(2), "base64"); b[i] ^= 1; return `1.${b.toString("base64")}`; };
    await is("   under no other", () => keys.open("another's", sealed), shut); await is("   with no other keys", () => newKeys(join(tmp, "new", "others")).open("mine", sealed), shut);
    for (const [what, i] of [["its beginning", 0], ["its seal", 12], ["its text", 28]] as const) await is(`   nor once ${what} was changed`, () => keys.open("mine", at(i)), shut);
    // sealed by an earlier version: a holder's folder outlives the program that made it
    const old = folder(); writeFileSync(join(old, "holder.key"), "11".repeat(32)); check("what was sealed before still opens", fileKeys(old).open("a label", "1.Q0xSyOcMCadfSJnBHdMhKOiD/SlpLV/l9ob8HtuuDTCw2butsVmADf18jA==") === "kept since 2026");
    const bad = folder(), key = join(bad, "holder.key"); for (const [what, text] of [["nothing", ""], ["too little", "a".repeat(63)], ["too much", "a".repeat(65)], ["capitals", "A".repeat(64)], ["no hex", "g".repeat(64)]] as const) { writeFileSync(key, text); await is(`a key of ${what} is none`, () => fileKeys(bad).seal("x", "y"), `${key} is not 32 bytes in hex`); }
    await is("and where there is none nothing opens", () => fileKeys(join(tmp, "nowhere")).open("x", sealed), `no holder.key in ${join(tmp, "nowhere")}: without it nothing held here opens`);
    const H = folder(), beside = `${H}-keys`; mkdirSync(join(H, "in")); mkdirSync(beside); check("keys in the holder's folder are found out, and those beside it are not", keysInside(H, H) && keysInside(H, join(H, "in")) && keysInside(H, join(H, "not", "yet")) && keysInside(H, join(H, "..keys")) && !keysInside(H, beside) && !keysInside(join(H, "in"), H), [keysInside(H, H), keysInside(H, beside)]);
}

// ---- the log --------------------------------------------------------------------------------------------------------------------------------
const A = "eip155:31337:0x00000000000000000000000000000000000000a1", B = A.replace("a1", "b2"), C = "eip155:31337/erc7984:0x00000000000000000000000000000000000000c1", D = C.replace("c1", "d1"), AT = "2027-01-01T00:00:00Z", ME = "urn:uuid:00000000-0000-4000-8000-000000000001", id = (k: number) => `urn:uuid:00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const key = join(tmp, "reader.key"); writeFileSync(key, "5e".repeat(32));
const grant = (name: string, over: object = {}) => ({ version: "read-grant/0", id: `urn:uuid:${name}`, family: "decrypt", method: "fake-key", account: A, assets: [C, D], material: { kind: "test key", fingerprint: sha(readFileSync(key)), held_by: "the test" }, from: "2026-01-01T00:00:00Z", revocable: "network", issued_by: A, issued_at: "2026-01-01T00:00:00Z", ...over }) as Grant;
const access = (k: number, over: object = {}) => ({ version: "read-access/0", id: id(k), grant: "urn:uuid:own", to: "Ann", account: A, assets: [C], from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z", expires: "2027-06-30T00:00:00Z", given_at: AT, ...over }) as Access;
const HEAD = { version: "access-log/0", holder: ME, name: "Acme", signer: sha("a key"), at: AT };
/** A holder's folder whose log says this, each line after the one before. */
const logged = (entries: object[], head: object = HEAD) => { const lines = [JSON.stringify(head)]; for (const [i, e] of entries.entries()) lines.push(JSON.stringify({ n: i + 1, at: AT, ...e, before: sha(lines.at(-1)!) })); const d = folder(); writeFileSync(join(d, "log.jsonl"), lines.join("\n") + "\n"); return { dir: d, file: join(d, "log.jsonl"), lines }; };
const held = (name: string, over: object = {}) => ({ did: "held", grant: grant(name, over), endpoints: ["node.example"] }), given = (k: number, over: object = {}) => ({ did: "given", access: access(k, over) }), THREE = [held("own"), given(11), { did: "viewed", access: id(11), view: id(21), from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z", account: A, assets: [C], movements: 2, ledger: sha("x") }];
{
    const { dir, file, lines } = logged(THREE), r = readLog(dir), size = Buffer.byteLength(lines.join("\n")) + 1;
    check("a log is read whole, to its last line", JSON.stringify(r) === JSON.stringify({ head: HEAD, entries: lines.slice(1).map(l => JSON.parse(l)), last: sha(lines[3]), end: size, cut: 0 }), r);
    appendFileSync(file, '{"n":4,"at":"20'); const cut = readLog(dir); check("   a line that was never finished did not happen", cut.entries.length === 3 && cut.end === size && cut.cut === 15, [cut.end, cut.cut]);
    const of = (text: string) => { const d = folder(); writeFileSync(join(d, "log.jsonl"), text); return () => readLog(d); }, broken = (k: number) => `the log is broken at entry ${k}: it does not follow the one before it, so something was changed or taken out`;
    await is("an empty one is none", of(""), "the log is broken at line 1: it is not JSON"); await is("   nor one that begins with something else", of("x\n"), "the log is broken at line 1: it is not JSON"); await is("   or as another kind of file", of(`${JSON.stringify({ ...HEAD, version: "something/0" })}\n`), "the log does not begin as one");
    for (const k of [1, 3]) await is(`a line that is no JSON is named: entry ${k}`, of([...lines.slice(0, k), "{", ...lines.slice(k + 1)].join("\n") + "\n"), `the log is broken at line ${k + 1}: it is not JSON`);
    await is("one taken out is missed where it was", of([lines[0], lines[1], lines[3]].join("\n") + "\n"), broken(2)); await is("   and two that changed places", of([lines[0], lines[2], lines[1], lines[3]].join("\n") + "\n"), broken(1));
    await is("one that was changed is found by the next", of([lines[0], lines[1].replace("node.example", "node.another"), ...lines.slice(2)].join("\n") + "\n"), broken(2)); await is("   as is its first line", of([lines[0].replace("Acme", "Acne"), ...lines.slice(1)].join("\n") + "\n"), broken(1));
    await is("   and one with another number", of([...lines.slice(0, 3), lines[3].replace('"n":3', '"n":4')].join("\n") + "\n"), broken(3));

    const view = (over: object = {}, log: object = {}) => ({ id: id(21), log: { holder: ME, entry: 3, sha256: sha(lines[3]), ...log }, ...over }) as View, not = "entry 3 is not the one the view was made with", whole = logged(THREE).dir;
    check("the log holds a view that is in it", notInLog(whole, view()) === "", notInLog(whole, view()));
    for (const [what, v, why] of [["one that names no log", view({ log: undefined }), "the view names no log"], ["one of another holder's", view({}, { holder: id(9) }), "the view is another holder's"], ["one from after its end", view({}, { entry: 4 }), "the log ends before entry 4, which the view says is its own"], ["one of another name", view({ id: id(22) }), not], ["one made with another entry", view({}, { sha256: sha(lines[2]) }), not], ["one that names an entry of another kind", view({}, { entry: 2, sha256: sha(lines[2]) }), "entry 2 is not the one the view was made with"]] as const) check(`   and not ${what}`, notInLog(whole, v) === why, notInLog(whole, v));
}

// ---- who may see what ----------------------------------------------------------------------------------------------------------------------
{
    const gone = "2027-01-05T00:00:00Z", { dir } = logged([held("own"), held("other"), given(11), given(12), given(13, { grant: "urn:uuid:other" }), THREE[2], THREE[2], { did: "withdrawn", access: id(12), why: "over", at: "2027-01-04T00:00:00Z" }, { did: "refused", access: id(11), why: "x" }, { did: "dropped", grant: "urn:uuid:own", at: gone }]), { grants, given: all } = Holder.open(dir).standing(), g = (k: number) => all.get(id(k))!;
    check("what is held, and from when, and what was dropped", grants.get("urn:uuid:own")!.dropped === gone && grants.get("urn:uuid:own")!.since === AT && !grants.get("urn:uuid:other")!.dropped && grants.get("urn:uuid:other")!.endpoints.join() === "node.example" && grants.size === 2);
    check("who saw how much, and why an access has ended", g(11).views === 2 && g(13).views === 0 && g(11).ended === `its grant was dropped on ${gone}` && g(12).ended === "it was withdrawn on 2027-01-04T00:00:00Z (over)" && g(13).ended === undefined, [g(11), g(12), g(13)]);
    check("   which it does on its own day, and not a moment before", endedBecause(g(13), new Date("2027-06-30T00:00:00Z")) === "it ended on 2027-06-30T00:00:00Z" && endedBecause(g(13), new Date("2027-06-29T23:59:59.999Z")) === undefined && endedBecause(g(12), new Date(0)) === g(12).ended);
    check("held again, it is held from then, and gives back nothing", (() => { const { grants, given: theirs } = Holder.open(logged([held("own"), given(11), { did: "dropped", grant: "urn:uuid:own" }, { ...held("own"), at: gone }]).dir).standing(); return grants.get("urn:uuid:own")!.since === gone && !grants.get("urn:uuid:own")!.dropped && /dropped/.test(theirs.get(id(11))!.ended!); })());
}

// ---- where a holder is begun -----------------------------------------------------------------------------------------------------------------
{
    // what is asked of its folder comes first, then its name, and only then its keys: one with a bad name shows that its folder would do
    const keys = fileKeys(join(tmp, "none")), begun = (dir: string, name = "") => Holder.create(dir, name, keys), named = "a holder has a name of one line", of = (...files: string[]) => { const d = folder(); for (const f of files) writeFileSync(join(d, f), ""); return d; };
    for (const [what, files] of [["something in it", ["x"]], ["something beside what a beginning left", ["sealed", "log.jsonl.1a2b3c4d.part", "x"]], ["a holder in it", ["log.jsonl", "sealed"]]] as [string, string[]][]) { const d = of(...files); await is(`none is begun in a folder with ${what}`, () => begun(d, "Acme"), `${d} is not empty`); }
    for (const [what, d] of [["that is not there yet", join(tmp, "not", "yet")], ["with nothing in it", of()], ["with what a beginning left that was stopped", of("sealed", "log.jsonl.1a2b3c4d.part")]] as const) await is(`   one ${what} will do`, () => begun(d), named);
    for (const [what, name] of [["of two lines", "a\nb"], ["with a bell in it", "a\u0007"], ["too long for a line", "a".repeat(201)]] as const) await is(`a name ${what} is none`, () => begun(of(), name), named);
}

// ---- what is given, ended, and held --------------------------------------------------------------------------------------------------------
const NOW = new Date("2027-02-01T00:00:00Z"), open = (entries: object[]) => Holder.open(logged(entries).dir, { now: () => NOW }), last = (h: Holder) => { const { n, at, before, ...e } = h.entries().at(-1)!; return e as Record<string, any>; };
{
    const h = open([held("own"), held("ends", { until: "2026-12-31T12:00:00Z" }), held("gone"), { did: "dropped", grant: "urn:uuid:gone" }, held("all", { method: "fake-auditor", revocable: "forward", account: undefined, assets: [C] })]), till = { to: "Ann", expires: "2027-06-30T00:00:00Z" }, give = (o: object) => h.give({ grant: "urn:uuid:own", ...till, ...o });
    const a = await give({}); check("an access shows what its grant reads, where nothing narrower is said", JSON.stringify({ ...a, id: 0 }) === JSON.stringify({ version: "read-access/0", id: 0, grant: "urn:uuid:own", to: "Ann", account: A, assets: [C, D], from: "2026-01-01T00:00:00Z", expires: till.expires, given_at: "2027-02-01T00:00:00Z" }) && JSON.stringify(last(h)) === JSON.stringify({ did: "given", access: a }), a);
    const b = await give({ from: "2026-12-01T00:00:00.4Z", until: "2026-12-31T23:59:59.6Z", assets: [D], account: A }); check("   to the second, and never more than was said", b.from === "2026-12-01T00:00:01Z" && b.until === "2026-12-31T23:59:59Z" && b.assets!.join() === D, b);
    check("   to the grant's own end, where it has one", (await h.give({ grant: "urn:uuid:ends", ...till })).until === "2026-12-31T12:00:00Z"); check("   of one account, where the grant reads every one", (await h.give({ grant: "urn:uuid:all", ...till, account: B })).account === B);
    const before = h.entries().length;
    for (const [what, o, why] of [["of a grant there is not", { grant: "urn:uuid:none" }, "no grant urn:uuid:none here"], ["of one that was dropped", { grant: "urn:uuid:gone" }, `the grant urn:uuid:gone was dropped on ${AT}`], ["from before its grant", { from: "2025-12-31T00:00:00Z" }, /^an access is never wider than its grant: it begins on /], ["beyond its end", { grant: "urn:uuid:ends", until: "2027-01-01T00:00:00Z" }, /^an access is never wider than its grant: it ends on /], ["of another asset", { assets: ["eip155:31337/erc7984:0x00000000000000000000000000000000000000e1"] }, /^an access is never wider than its grant: /], ["of another account", { account: B }, `the grant reads ${A} only`],
        ["of no time at all", { from: "2026-12-01T00:00:00Z", until: "2026-12-01T00:00:00Z" }, "nothing lies between 2026-12-01T00:00:00Z and 2026-12-01T00:00:00Z"], ["that so much is held of two assets", { shows: { at_least: "5" } }, "that at least so much is held is said of one account in one asset: name them"], ["   or of every account", { grant: "urn:uuid:all", shows: { never_below: "5" } }, "that at least so much is held is said of one account in one asset: name them"], ["that ends as it begins", { expires: "2027-02-01T00:00:00Z" }, "it would have ended already, on 2027-02-01T00:00:00Z"]] as [string, object, string | RegExp][]) await is(what.startsWith("   ") ? what : `none is given ${what}`, () => give(o), why);
    check("   and nothing of it is in the log", h.entries().length === before); check("so much held, of one account in one asset, can be shown", JSON.stringify((await give({ assets: [C], shows: { at_least: "5" } })).shows) === '{"at_least":"5"}' && (await give({ shows: "totals" })).shows === "totals");

    // a disk that takes ten bytes at a time, and what is done with the log's file while it does
    const { writeSync, fsyncSync, closeSync } = fs, steps: string[] = [], opened = () => (existsSync("/dev/fd") ? readdirSync("/dev/fd").length : 0), were = opened();
    Object.assign(fs, { writeSync: (fd: number, b: Buffer, at: number, n: number, to: number) => { if (steps.at(-1) !== "written") steps.push("written"); return writeSync(fd, b, at, Math.min(n, 10), to); }, fsyncSync: (fd: number) => { steps.push("on the disk"); fsyncSync(fd); }, closeSync: (fd: number) => { steps.push("closed"); closeSync(fd); } }); syncBuiltinESMExports();
    const slowly = await h.give({ grant: "urn:uuid:own", ...till, to: "Cat" }).finally(() => { Object.assign(fs, { writeSync, fsyncSync, closeSync }); syncBuiltinESMExports(); });
    check("a line of the log is whole, and on the disk, before anyone is told of it", JSON.stringify(last(h)) === JSON.stringify({ did: "given", access: slowly }) && steps.slice(-3).join() === "written,on the disk,closed" && opened() === were, [steps, were, opened()]);
    await h.withdraw(a.id, "over"); check("one is withdrawn, and the reason kept", JSON.stringify(last(h)) === JSON.stringify({ did: "withdrawn", access: a.id, why: "over" })); await h.withdraw(b.id); check("   or none, where none was said", JSON.stringify(last(h)) === JSON.stringify({ did: "withdrawn", access: b.id }));
    await is("   once", () => h.withdraw(a.id), `the access ${a.id} is over already: it was withdrawn on 2027-02-01T00:00:00Z (over)`); await is("   and only where there is one", () => h.withdraw(id(99)), `no access ${id(99)} here`);
}
{
    const adapters = findAdapters([new URL(".", import.meta.url).pathname]), keys = newKeys(join(tmp, "holds")), { dir, file } = logged([]), h = Holder.open(dir, { now: () => NOW }), source = { material: key, endpoints: ["https://user:pass@node.example/v2/KEY", "http://127.0.0.1:1"], settings: { mode: "good" } }, box = (g: string) => join(dir, "sealed", `${createHash("sha256").update(g).digest("hex").slice(0, 40)}.box`);
    mkdirSync(join(dir, "sealed")); appendFileSync(file, `{"n":1,"at":"never finished, and longer than what comes after it${".".repeat(5000)}`); await h.hold(grant("own"), source, keys, adapters);
    check("a grant is held with where it is read from, and no more of it than its name", JSON.stringify(last(h)) === JSON.stringify({ did: "held", grant: grant("own"), endpoints: ["node.example", "127.0.0.1:1"] }) && !readFileSync(file, "utf8").includes("KEY"), last(h));
    check("   over what was never finished", readLog(dir).cut === 0 && readLog(dir).entries.length === 1 && !readFileSync(file, "utf8").includes("never finished")); const sealed = readFileSync(box("urn:uuid:own"), "utf8");
    check("   what opens it is sealed, for this holder and this grant alone", !(statSync(box("urn:uuid:own")).mode & 0o077) && keys.open(`${ME} urn:uuid:own`, sealed.trim()) === JSON.stringify({ material: readFileSync(key).toString("base64"), endpoints: source.endpoints, settings: source.settings }) && await says(() => keys.open(`${ME} urn:uuid:other`, sealed.trim())) !== "taken");
    await is("   once", () => h.hold(grant("own"), source, keys, adapters), "the grant urn:uuid:own is held already"); await is("   and with somewhere to read it from", () => h.hold(grant("two"), { ...source, endpoints: [] }, keys, adapters), "a grant is held with the endpoints it is read from"); await is("   which is checked as a read is", () => h.hold(grant("two", { method: "none-such" }), source, keys, adapters), /^no adapter reads the method none-such$/);
    await is("   by a reader that reads", () => h.hold(grant("two"), source, keys, adapters.map(a => ({ ...a, manifest: { ...a.manifest, actions: ["check"] as never } }))), "the fake adapter does not answer read");
    const { id: seen } = await h.give({ grant: "urn:uuid:own", to: "Ann", expires: "2027-06-30T00:00:00Z", assets: [C], from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" }), view = (o: object = {}, out = join(tmp, "out")) => h.view({ access: seen, ...o }, keys, adapters, out), full = folder(); writeFileSync(join(full, "x"), "");
    await is("a view is refused where there is no such access", () => view({ access: id(99) }), `no access ${id(99)} here`); await is("   where its folder has something in it", () => view({}, full), `${full} is not empty`); check("      which are not its reader's to be told of, nor the log's", last(h).did === "given" && readdirSync(full).join() === "x");
    for (const [what, o, why] of [["that begins earlier", { from: "2026-11-30T23:59:59Z" }, "this access does not show that: it begins on 2026-12-01T00:00:00Z"], ["that ends later", { until: "2027-01-01T00:00:01Z" }, "this access does not show that: it ends on 2027-01-01T00:00:00Z"], ["of another account", { account: B }, /^this access does not show that: .*a1 only/], ["of another asset", { assets: [D] }, /^this access does not show that: .*only, not .*d1/], ["of no time at all", { from: "2026-12-05T00:00:00Z", until: "2026-12-05T00:00:00Z" }, "nothing lies between 2026-12-05T00:00:00Z and 2026-12-05T00:00:00Z"]] as [string, object, string | RegExp][]) { await is(`   ${what}`, () => view(o), why); const e = last(h); check("      and the log says so", e.did === "refused" && e.access === seen && e.why.startsWith("access-refused: ") && !existsSync(join(tmp, "out")), e); }
    const { id: later } = await h.give({ grant: "urn:uuid:own", to: "Ann", expires: "2027-06-30T00:00:00Z", from: "2027-03-01T00:00:00Z", until: "2027-04-01T00:00:00Z" }); await is("where no end is asked for it is now, and not one that is still to come", () => view({ access: later }), "nothing lies between 2027-03-01T00:00:00Z and 2027-02-01T00:00:00Z");
    // what a view that was killed left beside its place has payments in it: the next one takes it away, where whoever made it is gone
    const place = folder(), target = join(place, "out"), left = (name: string) => { mkdirSync(join(place, name)); writeFileSync(join(place, name, "ledger.csv"), "x"); }, EARLY = { from: "2026-11-30T23:59:59Z" };
    for (const name of ["out.part-999998-1a2b3c4d", `out.part-${process.pid}-1a2b3c4d`, `out.part-${process.ppid}-1a2b3c4d`, "another.part-999998-1a2b3c4d", "999998-out"]) left(name); await is("what a killed view left is taken away by the next", () => view(EARLY, target), /^this access does not show that/);
    check("   and nothing that someone living is at, or that is another's", readdirSync(place).sort().join() === ["999998-out", "another.part-999998-1a2b3c4d", `out.part-${process.ppid}-1a2b3c4d`].sort().join(), readdirSync(place)); await is("   and where there is no such folder there is nothing to take away", () => view(EARLY, join(place, "not", "yet")), /^this access does not show that/);
    await is("and nothing is shown with keys that did not begin this holder", () => view(), /^(these are not the keys this holder signs with|the seal: .*)$/);
    await h.drop("urn:uuid:own", "done"); check("dropped, what opened it is gone, and the reason kept", !existsSync(box("urn:uuid:own")) && JSON.stringify(last(h)) === JSON.stringify({ did: "dropped", grant: "urn:uuid:own", why: "done" }));
    { const bare = open([held("own")]); await bare.drop("urn:uuid:own"); check("   also where what opened it was taken away by hand", last(bare).did === "dropped"); }
    await is("   once", () => h.drop("urn:uuid:own"), "the grant urn:uuid:own was dropped on 2027-02-01T00:00:00Z"); await is("   and only where there is one", () => h.drop("urn:uuid:none"), "no grant urn:uuid:none here"); await is("   and what was given of it shows nothing", () => view(), "this access shows nothing: its grant was dropped on 2027-02-01T00:00:00Z");
    await h.hold(grant("own"), { ...source, settings: undefined, material: key }, keys, adapters).catch(() => {}); await h.hold(grant("own"), source, keys, adapters).catch(() => {}); check("held again it is held", !h.standing().grants.get("urn:uuid:own")!.dropped && existsSync(box("urn:uuid:own")));
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
