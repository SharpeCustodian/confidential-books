/* The specification against itself and against the adapters: every worked example follows its schema, and every
   adapter's manifest states each method exactly as grant.md's table does (family, scope, revocation), so the documents
   and the code cannot drift apart.  npx tsx test/spec.test.ts */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { LIBRARY, findAdapters, prepare, valid } from "../door.js";

let pass = 0, fail = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); ok ? pass++ : fail++; };

for (const f of readdirSync(join(LIBRARY, "spec/examples")).filter(f => f.endsWith(".json"))) {
    const doc = JSON.parse(readFileSync(join(LIBRARY, "spec/examples", f), "utf8"));
    const kind = ({ "read-grant/0": "grant", "movement/2": "movement", "read-view/0": undefined } as Record<string, string | undefined>)[doc.version];
    if (!kind) { check(false, `${f}: no schema for ${doc.version}`); continue; }
    try { valid(kind as "grant", doc, f); check(true, `example ${f} follows ${doc.version}`); } catch (e) { check(false, (e as Error).message); continue; }
    if (kind !== "grant") continue;
    // and a grant is one the front door takes, with material made up here in place of the example's
    const material = Buffer.from("made up"), grant = { ...doc, ...(doc.material ? { material: { ...doc.material, fingerprint: `sha256:${createHash("sha256").update(material).digest("hex")}` } } : {}) };
    const adapters = findAdapters([LIBRARY]), needs = Object.entries(adapters.find(a => doc.method in a.manifest.methods)?.manifest.settings ?? {}).filter(([, x]) => x.required).map(([name]) => [name, "1"]);
    try { prepare({ action: "read", grant, material: doc.material ? material : null, endpoints: ["https://one.example"], settings: Object.fromEntries(needs), now: new Date("2027-01-01T00:00:00Z") }, adapters); check(true, `example ${f} is a grant the front door takes`); } catch (e) { check(false, `${f}: ${(e as Error).message}`); }
}

// grant.md's methods table: | `method` | family | scope | revocable | past | material | network |
const table = new Map<string, { family: string; scope: string; revocable: string }>();
for (const line of readFileSync(join(LIBRARY, "spec/grant.md"), "utf8").split("\n")) {
    const m = /^\| `([a-z0-9-]+)` \| (\w+) \| (\w+) \| (\w+) \|/.exec(line);
    if (m) table.set(m[1], { family: m[2], scope: m[3], revocable: m[4] });
}
check(table.size >= 22, `grant.md lists ${table.size} methods`);
const plugged = new Set<string>();
for (const { manifest: a } of findAdapters([LIBRARY])) {
    for (const [method, x] of Object.entries(a.methods)) {
        plugged.add(method);
        const row = table.get(method);
        check(!!row && row.family === (x.family ?? a.family) && row.scope === x.scope && row.revocable === x.revocable,
            `${a.name}: ${method} is ${x.family ?? a.family}, ${x.scope}, ${x.revocable}${row ? ` (grant.md: ${row.family}, ${row.scope}, ${row.revocable})` : " (not in grant.md)"}`);
    }
}
// every adapter's program is there and tracked: an ignore rule once kept one out of a commit
const list = (() => { try { return execFileSync("git", ["ls-files"], { cwd: LIBRARY, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n"); } catch { return undefined; } })(), tracked = { has: (path: string) => !list || list.includes(path) };
if (!list) console.log("SKIPPED  that every program is in the repository: this copy is not one");
for (const { dir, manifest: a } of findAdapters([LIBRARY])) {
    // a script is tracked itself; a built program (Rust) says how it is built, and its sources are tracked
    const script = a.run.find(x => /\.(ts|mjs|js)$/.test(x));
    const path = script ? relative(LIBRARY, join(dir, script)) : "";
    const runnable = script ? existsSync(join(dir, script)) && tracked.has(path) : !!a.requires?.build;
    const sources = ["src", "books/src"].filter(f => existsSync(join(dir, f))).flatMap(f =>
        readdirSync(join(dir, f), { recursive: true }).map(String).filter(x => /\.(ts|mjs|js|rs)$/.test(x)).map(x => relative(LIBRARY, join(dir, f, x))));
    const untracked = sources.filter(f => !tracked.has(f));
    check(runnable && tracked.has(relative(LIBRARY, join(dir, "adapter.json"))) && sources.length > 0 && !untracked.length,
        `${a.name}: ${script ? `its program ${path}` : "its build"}, its manifest and every source file exist and are tracked by git${untracked.length ? ` (untracked: ${untracked.join(", ")})` : ""}`);
}
const waiting = [...table.keys()].filter(m => !plugged.has(m));
console.log(`plugged in: ${plugged.size} of ${table.size} methods${waiting.length ? `; not yet: ${waiting.join(", ")}` : ""}`);
if (process.env.ALL_PLUGGED) check(waiting.length === 0, "every method in grant.md has an adapter");
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
