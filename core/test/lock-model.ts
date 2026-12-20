/* The lock (core/lock.ts), every way it can go: each thing a process does to the disk is one step, and every order of the steps of several
   processes is tried, each trying again as they do, with any of them killed at any step. Two that hold the lock at the same moment would be
   two that write one file.
       npx tsx test/lock-model.ts [processes 3] [killed at most 2] [times each tries 2]
   The lock before this one failed it: judged dead, it was removed by its path, where by then another's could be, in 34 steps that no test
   would ever have met.
   What is modelled: a lock and a claim are there with their name in them or not at all (a link); a name is used once; a process that lives is
   not taken for dead (the quarter of an hour of the real one, after which it is, is longer than any of this takes). */

interface Name { by: number; n: number }                                        // by: -1 is a process that was dead before any of this
type Pc = "take" | "look" | "claim" | "lookClaim" | "act" | "drop" | "clean" | "hold" | "own" | "free" | "done";
interface P { pc: Pc; tries: number; asks: number; dead: boolean; used: number; name?: Name; chain: Name[]; at: number }
/** `claims`: who claims to take away the lock, or the claim, of that name. */
interface State { path?: Name; claims: Record<string, Name>; killed: number; ps: P[] }

const N = Number(process.argv[2] ?? 3), KILLS = Number(process.argv[3] ?? 2), ASKS = Number(process.argv[4] ?? 2), id = (n?: Name) => n ? `${n.by}.${n.n}` : "-";
const dead = (s: State, n: Name) => n.by === -1 || s.ps[n.by].dead;
/** A state whatever its processes and names are called: renamed in the order they come. */
function key(s: State): string {
    const shape = (p: P, i: number) => [p.pc, p.tries, p.asks, p.dead ? "x" : "", p.at, p.chain.length, s.path?.by === i ? "P" : "", Object.values(s.claims).filter(c => c.by === i).length, p.name && id(p.name) === id(s.path) ? "m" : ""].join("");
    const order = s.ps.map((p, i) => ({ i, k: shape(p, i) })).sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0)).map(x => x.i), names = new Map<string, number>(), call = (n?: Name | string) => { if (!n) return "-"; const k = typeof n === "string" ? n : id(n); if (!names.has(k)) names.set(k, names.size); return names.get(k); }, who = (n: Name) => n.by === -1 ? "o" : order.indexOf(n.by);
    const ps = order.map(i => { const p = s.ps[i]; return `${shape(p, i)}:${call(p.name)}:${p.chain.map(c => `${call(c)}/${who(c)}`).join("+")}`; });
    return `${s.path ? `${call(s.path)}/${who(s.path)}` : "."}|${ps.join(",")}|${Object.entries(s.claims).map(([of, c]) => `${call(of)}<${call(c)}/${who(c)}`).sort().join(",")}|${s.killed}`;
}
/** Everything process `i` can do next: each a state. */
function steps(s: State, i: number): State[] {
    const p = s.ps[i]; if (p.dead || (p.pc === "done" && p.asks === 0)) return [];
    const to = (pc: Pc, over: Partial<P> = {}, files: Partial<State> = {}): State => ({ ...s, ...files, ps: s.ps.map((q, k) => (k === i ? { ...q, pc, ...over } : q)) });
    const retry = (files: Partial<State> = {}) => to(p.tries === 0 ? "take" : "done", { tries: p.tries + 1, chain: [], at: 0 }, files), mine = (): Name => ({ by: i, n: p.used }), without = (n: Name) => { const c = { ...s.claims }; delete c[id(n)]; return c; };
    const next = (): State[] => { switch (p.pc) {
        // a link: there with its name, or there was one already
        case "take": return [s.path ? to("look") : to("hold", { name: mine(), used: p.used + 1 }, { path: mine() })];
        case "look": return [!s.path ? retry() : dead(s, s.path) ? to("claim", { chain: [s.path] }) : to("done")];
        // whoever claims the dead one of that name; where the one that claimed it is dead too, whoever claims that claim, and so on
        case "claim": { const of = p.chain.at(-1)!; return [s.claims[id(of)] ? to("lookClaim") : to("act", { used: p.used + 1 }, { claims: { ...s.claims, [id(of)]: mine() } })]; }
        case "lookClaim": { const c = s.claims[id(p.chain.at(-1)!)]; return [!c ? retry() : dead(s, c) ? to("claim", { chain: [...p.chain, c] }) : to("done")]; }
        case "act": return [id(s.path) === id(p.chain[0]) ? to("drop") : to("clean")];
        case "drop": return [to("clean", {}, { path: undefined })];
        case "clean": return [p.at < p.chain.length - 1 ? to("clean", { at: p.at + 1 }, { claims: without(p.chain[p.at]) }) : retry({ claims: without(p.chain[p.at]) })];
        case "hold": return [to("own")];
        case "own": return [id(s.path) === id(p.name) ? to("free") : to("done")];
        case "free": return [to("done", {}, { path: undefined })];
        case "done": return [to("take", { tries: 0, asks: p.asks - 1, name: undefined, chain: [], at: 0 })]; } };
    return [...next(), ...(s.killed < KILLS ? [{ ...s, killed: s.killed + 1, ps: s.ps.map((q, k) => (k === i ? { ...q, dead: true } : q)) }] : [])];
}
/** Whether someone who comes when all is over gets it, trying as long as whileHeld does. */
function open(s: State): boolean {
    let t: State = { ...s, killed: KILLS, ps: [...s.ps, { pc: "take", tries: 0, asks: 9, dead: false, used: 0, chain: [], at: 0 }] };
    for (let n = 0; n < 200; n++) { if (t.ps[N].pc === "hold") return true; const [u] = steps(t, N); if (!u) return false; t = u; }
    return false;
}
const holds = (p: P) => !p.dead && (p.pc === "hold" || p.pc === "own" || p.pc === "free");

let bad = 0;
for (const [what, path] of [["no lock to begin with", undefined], ["a dead one there", { by: -1, n: 0 }]] as [string, Name | undefined][]) {
    const begin: State = { path, claims: {}, killed: 0, ps: Array.from({ length: N }, () => ({ pc: "take", tries: 0, asks: ASKS - 1, dead: false, used: 0, chain: [], at: 0 })) }, seen = new Map<string, string>([[key(begin), ""]]);
    let front = [begin], found: State | undefined, shut = 0, over = 0; const from = new Map<State, { s: State; by: number }>();
    while (front.length && !found) { const then: State[] = []; for (const s of front) { if (s.ps.every(p => p.dead || (p.pc === "done" && p.asks === 0))) { over++; if (!open(s)) shut++; } for (let i = 0; i < N && !found; i++) for (const t of steps(s, i)) {
        const k = key(t); if (seen.has(k)) continue;
        seen.set(k, ""); if (N <= 3) from.set(t, { s, by: i }); then.push(t);
        if (t.ps.filter(holds).length > 1) { found = t; break; }
    } } front = then; }
    if (found) { bad++; const way: string[] = []; for (let s: State | undefined = found; s; ) { const f = from.get(s); if (f) way.unshift(`${"ABCDEF"[f.by]} ${s.ps[f.by].dead ? "is killed" : `-> ${s.ps[f.by].pc}`}`); s = f?.s; } console.log(`FAIL  ${what}: two hold it at once, after ${way.length} steps: ${way.join(", ")}`); }
    else console.log(`PASS  ${what}: ${N} processes, at most ${KILLS} killed, each trying ${ASKS} times, ${seen.size.toLocaleString("en")} states: never two that hold it${shut ? "" : `, and whoever comes after gets it, in each of the ${over.toLocaleString("en")} ways it can end`}`);
    if (shut) { bad++; console.log(`FAIL  ${what}: in ${shut} of ${over} ways it can end, no one gets it again`); }
}
process.exit(bad ? 1 : 0);
