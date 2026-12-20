/* LESS THAN EVERY MOVEMENT (spec/summary.md): what a period came to, or what was held, for whoever has no business seeing each
   payment. Made by a holder out of a read without a problem in it; and, where the network allows, checked against the network by
   whoever receives it (spec/proof.md). */
import { called, floorOf, kindOf, type Line, type Shows, type Total } from "./adapter.js";
import { DoorError, type Review } from "./door.js";
import { decimal, grouped, isProblem, keyOf, rawUnits, scaled } from "./spec.js";

/** summary.json, in a view that shows no more than this. */
export interface Summary { version: "read-summary/0"; grant: string; shows: Shows; adapter: { name: string; release: string }; covered: { from: string; until: string }; endpoints: string[]; read_at: string; lines: Line[] }

const no = (why: string) => new DoorError("request-invalid", why);
const same = (a: string, b: string) => rawUnits(a, 38) === rawUnits(b, 38);

/** What a read comes to. A summary has no room for what was wrong with it, so a read with a problem has none. */
export function summaryOf(r: Pick<Review, "movements" | "balances" | "problems">, shows: Shows): Line[] {
    if (r.problems.length || r.movements.some(m => isProblem(m.checks))) throw no("the read it would be made of has problems in it, which a summary could not say: look at the read itself first (cbooks read)");
    const movements = r.movements.filter(m => m.movement !== "opening"), kind = kindOf(shows);
    const floor = floorOf(shows), held = new Map(r.balances.map(b => [keyOf(b), b]));
    if (floor !== undefined) {
        if (r.balances.length !== 1) throw no("that at least so much was held is said of one account in one asset, whose balance the network gives");
        const [{ account, asset, closing }] = r.balances, held = kind === "at_least" ? closing : lowest(r);
        if (rawUnits(held, 38) < rawUnits(floor, 38)) throw no(`${kind === "at_least" ? "at the end of it" : "at some moment in it"} the account held less than ${floor}`);
        return [{ account, asset, [kind]: floor }];
    }
    if (kind === "balances") {
        const without = movements.find(m => !held.has(keyOf(m)));
        if (without || !r.balances.length) throw no(`the network gives no balance${without ? ` of ${without.account} in ${without.asset}` : ""}, and a summary of balances has nothing else`);
        return r.balances.map(b => ({ ...b }));
    }
    const moved = grouped(movements, keyOf), lines = [...grouped([...r.balances, ...movements], keyOf).values()].map(([x]): Line => ({ account: x.account, asset: x.asset }));
    for (const l of lines) {
        const own = moved.get(keyOf(l)) ?? [], b = held.get(keyOf(l)), { scale, of: raw } = scaled(own.map(m => m.amount));
        if (b) Object.assign(l, { opening: b.opening, closing: b.closing });
        l.totals = [...new Set(own.map(m => m.movement))].sort().map(movement => {
            const these = own.filter(m => m.movement === movement);
            return { movement, count: these.length, amount: decimal(these.reduce((sum, m) => sum + raw(m.amount), 0n), scale) };
        });
    }
    if (!lines.length) throw no("nothing was held and nothing moved: there is nothing to sum up");
    return lines;
}

/** The least that was held at any moment of a read of one account in one asset: before its first movement, or after any of them. */
export function lowest(r: Pick<Review, "movements" | "balances">): string {
    const [{ opening }] = r.balances, amounts = r.movements.filter(m => m.movement !== "opening").map(m => m.amount), { scale, of: raw } = scaled([opening, ...amounts]);
    let held = raw(opening), least = held;
    for (const a of amounts) { held += raw(a); if (held < least) least = held; }
    return decimal(least, scale);
}

/** What is wrong with a summary in itself; nothing where it is sound. `outside` says what of a line is outside the view's scope. */
export function unsound(lines: Line[], shows: Shows, outside: (x: { account: string; asset: string }) => string): string {
    const kind = kindOf(shows), has = { totals: ["totals"], balances: ["opening", "closing"], at_least: ["at_least"], never_below: ["never_below"] }[kind as Exclude<typeof kind, "movements">], seen = new Set<string>();
    for (const l of lines) {
        const where = `${l.account} in ${l.asset}`;
        if (outside(l)) return `a line is ${outside(l)}`;
        if (seen.has(keyOf(l))) return `two lines are of ${where}`;
        seen.add(keyOf(l));
        if (has.some(k => !(k in l)) || Object.keys(l).some(k => !["account", "asset", ...has, ...(kind === "totals" ? ["opening", "closing"] : [])].includes(k))) return `the line of ${where} is not of ${called(shows)}`;
        const floor = floorOf(shows), said = l.at_least ?? l.never_below;
        if (floor !== undefined && !same(said!, floor)) return `it says ${called(shows)} ${said}, and the view ${floor}`;
        if (l.totals?.some(t => t.amount === undefined)) return `a total of ${where} has no amount`;
        if (l.totals && l.opening !== undefined && l.closing !== undefined) {
            const { scale, of: raw } = scaled([l.opening, l.closing, ...l.totals.map(t => t.amount!)]), made = l.totals.reduce((sum, t) => sum + raw(t.amount!), raw(l.opening));
            if (made !== raw(l.closing)) return `${where}: ${l.opening} and its totals make ${decimal(made, scale)}, and it says ${l.closing} was held at the end`;
        }
    }
    return "";
}

/** How a summary differs from the same read again by its proof: what is wrong, and what the proof does not show either way. */
export function against(shown: Line[], found: Line[]): { wrong: string[]; unproven: string[] } {
    const wrong: string[] = [], unproven: string[] = [];
    const set = (what: string, said: string | undefined, is: string | undefined) => {
        if (said === undefined) return;
        if (is === undefined) unproven.push(`${what}: ${said}`);
        else if (!same(said, is)) wrong.push(`it says ${what} ${said}, and on the network it is ${is}`);
    };
    const there = new Map(found.map(l => [keyOf(l), l])), here = new Set(shown.map(keyOf));
    for (const l of shown) {
        const x = there.get(keyOf(l)), where = `of ${l.asset} on ${l.account}`;
        set(`${where}, held at the beginning`, l.opening, x?.opening);
        set(`${where}, held at the end`, l.closing, x?.closing);
        set(`${where}, held at the end at least`, l.at_least, x?.at_least);
        set(`${where}, never held below`, l.never_below, x?.never_below);
        if (!l.totals) continue;
        if (!x?.totals) { unproven.push(`what moved ${where}`); continue; }
        for (const t of new Set([...l.totals, ...x.totals].map(t => t.movement))) {
            const [a, b] = [l.totals, x.totals].map(all => all.find(y => y.movement === t)) as (Total | undefined)[], count = (y?: Total) => y?.count ?? 0;
            if (count(a) !== count(b)) wrong.push(`it counts ${count(a)} "${t}" ${where}, and the network has ${count(b)}`);
            else set(`${where}, ${t}`, a!.amount, b!.amount);
        }
    }
    for (const x of found) if (!here.has(keyOf(x)) && (x.totals?.length || [x.opening, x.closing].some(b => b && rawUnits(b, 38) !== 0n))) wrong.push(`the network has ${x.asset} on ${x.account}, which it does not show`);
    return { wrong, unproven };
}

/** A line as it would be said. */
export function inWords(l: Line, c: { from: string; until: string }): string[] {
    const unit = `of ${l.asset}`;
    if (l.at_least) return [`at least ${l.at_least} ${unit} was held at ${c.until}: at that moment, and nothing is said of any other`];
    if (l.never_below) return [`never less than ${l.never_below} ${unit} was held, at any moment from ${c.from} to ${c.until}`];
    return [...(l.opening !== undefined ? [`${l.opening} ${unit} held at ${c.from}`] : []), ...(l.totals ?? []).map(t => `${t.amount} ${t.movement}, in ${t.count}`), ...(l.closing !== undefined ? [`${l.closing} held at ${c.until}`] : [])];
}
