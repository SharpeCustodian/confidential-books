/* A period in two halves. Every good read among a reader's cases is made again up to some moment and from that moment on, as a month is
   read while payments go on after it: the halves must come to the whole, payment for payment, what was held at the end of the one be what
   was held at the beginning of the other, and neither say that something is wrong where the whole did not. The moments are those of its
   own payments, and one after the last of them.
       npx tsx test/halves.ts <conformance-case.json> [--case <words of its name>] [--cuts 4] [--adapters <folder>] */
import { readFileSync } from "node:fs";
import { LIBRARY, endpointsNow, findAdapters, prepare, review, run, type Review } from "../door.js";
import type { ReadRequest } from "../adapter.js";
import { keyOf, type Grant, type Movement } from "../spec.js";

const args = process.argv.slice(2), flag = (n: string) => { const i = args.indexOf(n); return i < 0 ? undefined : args[i + 1]; };
const file = JSON.parse(readFileSync(args[0], "utf8")) as { adapter: string; cases: { name: string; request: ReadRequest & { grant: Grant; references?: string[] }; expect: { error?: string; problems?: number } }[] };
const adapters = findAdapters([LIBRARY, ...(flag("--adapters") ? [flag("--adapters")!] : [])]).filter(a => a.manifest.name === file.adapter), CUTS = Number(flag("--cuts") ?? 4);
if (!adapters.length) throw new Error(`no adapter ${file.adapter}`);
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"), real = (r: Review) => r.movements.filter(m => m.movement !== "opening");
const said = (m: Movement) => JSON.stringify([m.time_utc, m.transaction, m.movement, m.amount, m.party, m.account, m.asset, m.reference ?? ""]);

async function read(q: (typeof file)["cases"][number]["request"], from: string, until: string): Promise<Review> {
    const { adapter, request } = prepare({ action: "read", grant: q.grant, material: q.material ?? null, period: { from, until }, endpoints: endpointsNow(q.endpoints, "a case")!, settings: q.settings, state: q.state, references: q.references }, adapters);
    return review(await run(adapter, request, { timeoutMs: 20 * 60_000 }), request, adapter);
}
let failed = 0, cut = 0;
for (const { name, request: q } of file.cases.filter(c => !c.expect.error && !c.expect.problems && (c.request.action ?? "read") === "read" && c.name.includes(flag("--case") ?? ""))) {
    const { from, until } = q.period, whole = await read(q, from, until), times = [...new Set(real(whole).map(m => Date.parse(m.time_utc)))].sort((a, b) => a - b);
    if (!times.length) continue;
    const after = times.at(-1)! + 1000, inner = times.slice(1), some = inner.length <= CUTS - 1 ? inner : Array.from({ length: CUTS - 1 }, (_, i) => inner[Math.round(i * (inner.length - 1) / (CUTS - 2))]);
    for (const t of [...new Set([...some, ...(after < Math.min(Date.parse(until), Date.now()) ? [after] : [])])]) {
        const at = iso(t), wrong: string[] = []; cut++;
        try {
            const a = await read(q, from, at), b = await read(q, at, until), both = [...real(a), ...real(b)].map(said), all = real(whole).map(said);
            for (const x of all.filter(x => !both.includes(x))) wrong.push(`not in either half: ${x}`);
            for (const x of both.filter(x => !all.includes(x))) wrong.push(`only in a half: ${x}`);
            if (!wrong.length && both.join() !== all.join()) wrong.push("another order, or one of them twice");
            const held = (r: Review) => new Map(r.balances.map(x => [keyOf(x), x])), [A, B] = [held(a), held(b)];
            for (const w of whole.balances) {
                const x = A.get(keyOf(w)), y = B.get(keyOf(w)), zero = (v: string) => /^0(\.0+)?$/.test(v), 
                    // no balance is owed where the network made no block in the half (a local one makes none while nothing is sent), nor, in a read of a
                    // whole token, of an account that did not move in it: such a read lists those that did
                    none = (r: Review) => r.covered.first === undefined || (!q.grant.account && !real(r).some(m => keyOf(m) === keyOf(w)));
                if (!x && !zero(w.opening) && !none(a)) wrong.push(`the first half states no balance of ${w.account}`);
                if (!y && !none(b)) wrong.push(`the second half states no balance of ${w.account}`);
                if (x && x.opening !== w.opening) wrong.push(`the first half begins with ${x.opening}, the whole with ${w.opening}`);
                if (x && y && x.closing !== y.opening) wrong.push(`the first half ends with ${x.closing}, and the second begins with ${y.opening}`);
                if (y && y.closing !== w.closing) wrong.push(`the second half ends with ${y.closing}, the whole with ${w.closing}`);
            }
            for (const [half, r] of [["first", a], ["second", b]] as const) for (const p of r.problems) wrong.push(`the ${half} half: ${p}`);
        } catch (e) { wrong.push((e as Error).message); }
        if (wrong.length) { failed++; console.log(`FAIL  ${name}, cut at ${at}: ${wrong.slice(0, 4).join("; ")}${wrong.length > 4 ? `; and ${wrong.length - 4} more` : ""}`); }
    }
    console.log(`      ${name}: ${real(whole).length} movements, cut at ${cut} moments so far`);
}
console.log(failed ? `${failed} of ${cut} cuts FAILED` : `${cut} cuts: the halves are the whole`); process.exit(failed ? 1 : 0);
