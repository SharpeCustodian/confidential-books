/* A VIEW (spec/view.md): what someone the holder gave access to receives. A folder with the movements in scope, their
   balances, the receipt of the read they came from, what the view is and for whom, and a seal over all of it. Made by the
   holder (core/holder.ts); checked here by whoever receives it, who needs nothing of the holder's. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { add, called, kindOf, type Proof, type Shows } from "./adapter.js";
import { DoorError, LIBRARY, checkBooks, confirm, confirmLess, differences, host, parsed, valid, type Installed, type Review, type RunOptions } from "./door.js";
import { ledgerCsv, sameId, type Movement } from "./spec.js";
import { against, unsound, type Summary } from "./summary.js";
import { aboutAFile } from "./whole.js";

/** Whose movements, in what, and when: `from` included, `until` excluded. No account, or no assets: all that the grant reads. */
export interface Scope { account?: string; assets?: string[]; from: string; until: string }
export interface View extends Scope { version: "read-view/0"; id: string; grant: string; access?: string; shows?: Shows; for: string; holder: string; issued_at: string; reissue_until?: string;
    log?: { holder: string; entry: number; sha256: string } }

/** What of `x` is outside a scope, in words; nothing where it is inside. */
export const outsideOf = (s: Pick<Scope, "account" | "assets">) => (x: { account: string; asset: string }): string =>
    s.account && !sameId(x.account, s.account) ? `on ${x.account}, outside the scope's account` : s.assets && !s.assets.some(a => sameId(a, x.asset)) ? `in ${x.asset}, outside the scope's assets` : "";

/** What a read gave, cut to a scope. Notes name whatever the read went through, so where the read was wider than the scope they
    are held back, and that is said. */
export function cutTo(r: Review, s: Scope, wider: boolean): Review {
    const inside = (x: { account: string; asset: string }) => !outsideOf(s)(x);
    const movements = r.movements.filter(inside), balances = r.balances.filter(inside);
    const span = { from: Date.parse(s.from), until: Date.parse(s.until), outside: outsideOf(s) };
    const of = (problems: string[]) => { const own = checkBooks(movements, balances, span), all = new Set(checkBooks(r.movements, r.balances, { ...span, outside: () => "" })); return [...own, ...problems.filter(p => !all.has(p))]; };
    if (!wider) return { ...r, movements, balances, problems: of(r.problems) };
    return { movements, balances, covered: r.covered, problems: of(r.problems),
        notes: r.notes.length ? [`${r.notes.length} of the read's notes ${r.notes.length === 1 ? "is" : "are"} held back: the read was wider than this view, and ${r.notes.length === 1 ? "it" : "they"} may name what is outside it`] : [] };
}

/** The seal over a folder (seal/): it has its own packages, and OpenSSL makes one of its two signatures. */
export const seal = (args: string[]): Promise<string> => script("seal.mjs", args);
const script = (name: string, args: string[]): Promise<string> => new Promise((done, fail) =>
    execFile(process.execPath, [join(LIBRARY, "seal", name), ...args], { encoding: "utf8" }, (e, out, err) => e ? fail(new DoorError("internal", `the seal: ${out.match(/^FAIL.*$/gm)?.map(l => l.replace(/^FAIL\s+/, "")).join("; ") ?? /Error: (.*)/.exec(err)?.[1] ?? e.message}`)) : done(out)));
/** What a seal says it is over, for a view: the account, or the assets where the view is of all their accounts. */
export const sealedFor = (s: Pick<Scope, "account" | "assets">): string => s.account ?? s.assets!.join(" ");

const FILES = ["view.json", "proof.json", "seal.json"], BOOKS = ["ledger.csv", "movements.json", "balances.json", "read.json"], LESS = ["summary.json"];
/** proof.json: what lets whoever receives a view read the same from the network, without a key (spec/proof.md). */
export interface ProofFile { version: "read-proof/0"; method: string; shows: "movements" | Shows; proof: Proof }
export interface Checked { what: string; ok: boolean; why?: string }
/** Check a view with nothing but the view: the seal, that the files are the ones sealed, that what is in them is within what the
    view says it is, and that the books are sound in themselves. Anyone can seal a folder with a key of their own: `signer` is the
    holder's, as the holder gave it; the one that sealed the view is returned. */
export async function checkView(dir: string, signer?: string): Promise<{ view?: View; signer?: string; checks: Checked[]; problems: string[] }> {
    const checks: Checked[] = [], problems: string[] = [];
    const check = (what: string, f: () => string | void) => { let why: string | void; try { why = f(); } catch (e) { why = aboutAFile(e) ?? (e as Error).message; } checks.push({ what, ok: !why, ...(why ? { why } : {}) }); return !why; };
    const text = (f: string) => readFileSync(join(dir, f), "utf8"), json = (f: string) => parsed(readFileSync(join(dir, f)), f);
    let view: View | undefined;
    if (!check("it says what it is, for whom and by whom", () => { view = valid<View>("view", json("view.json"), "view.json"); })) return { checks, problems };
    const v = view!;
    const verified = await script("verify.mjs", [dir]).then(() => "", e => (e as Error).message);
    check("the seal is sound: these are the files the holder made, unchanged", () => verified);
    check("nothing else is in the folder", () => { const strays = readdirSync(dir).filter(f => ![...FILES, ...(v.shows ? LESS : BOOKS)].includes(f)); return strays.length ? `${strays.join(", ")}: not part of a view` : ""; });
    let sealer: string | undefined;
    check(signer ? "it was sealed by the holder named" : "its seal says which key made it", () => { sealer = `sha256:${json("seal.json").signatures[0].publicKeySha256}`; return signer && sealer !== signer ? `it was sealed with ${sealer}` : ""; });
    if (existsSync(join(dir, "proof.json"))) check("its proof is one, and of what the view shows", () => {
        const { shows } = valid<ProofFile>("proof", json("proof.json"), "proof.json"), want = v.shows ?? "movements";
        return JSON.stringify(shows) === JSON.stringify(want) || (want === "totals" && shows === "balances") ? "" : `it is of ${called(shows)}, and the view shows ${called(want)}`;
    });
    check("the seal is this view's", () => { const s = json("seal.json"); return s.account === sealedFor(v) && s.period.from === v.from && s.period.to === v.until ? "" : `it is over ${s.account}, ${s.period.from} to ${s.period.to}`; });
    if (v.shows) check("what it sums up is what the view says it shows, and adds up", () => {
        const s = valid<Summary>("summary", json("summary.json"), "summary.json");
        if (s.grant !== v.grant) return `it is of a read with ${s.grant}`;
        if (JSON.stringify(s.shows) !== JSON.stringify(v.shows)) return `it shows ${called(s.shows)}, and the view says ${called(v.shows!)}`;
        if (Date.parse(s.covered.from) < Date.parse(v.from) || Date.parse(s.covered.until) > Date.parse(v.until)) return `it covers ${s.covered.from} to ${s.covered.until}`;
        return unsound(s.lines, s.shows, outsideOf(v));
    });
    else check("every movement and balance is within what the view says it shows, in order, and as its reads say", () => {
        const movements = json("movements.json") as Movement[], receipt = valid<{ grant: string; period: { from: string; until: string }; problems: string[]; files: Record<string, string> }>("receipt", json("read.json"), "read.json");
        movements.forEach((m, i) => valid("movement", m, `movement ${i + 1}`));
        const found = checkBooks(movements, existsSync(join(dir, "balances.json")) ? json("balances.json") : [], { from: Date.parse(v.from), until: Date.parse(v.until), outside: outsideOf(v),
            wrong: m => m.grant !== v.grant ? `was read with the grant ${m.grant}, not the view's` : "" });
        if (receipt.grant !== v.grant) return `its receipt is of a read with ${receipt.grant}`;
        if (receipt.period.from !== v.from || receipt.period.until !== v.until) return `its receipt is of ${receipt.period.from} to ${receipt.period.until}`;
        const named = new Set(receipt.problems), hidden = found.find(p => !named.has(p));
        if (hidden) return `a problem its receipt does not name: ${hidden}`;
        if (ledgerCsv(movements) !== text("ledger.csv")) return "ledger.csv is not the movements in movements.json";
        for (const [f, sha] of Object.entries(receipt.files)) if (`sha256:${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}` !== sha) return `${f} is not the one its receipt names`;
        add(problems, receipt.problems);
    });
    return { view: v, signer: sealer, checks, problems };
}

/** Check a view against the network itself (spec/proof.md): the same period read again from the checker's own endpoints, with the
    view's proof where the holder had a key, and set beside what the view shows. What the reader needs to be told (`settings`), the
    checker tells it: a file from the holder must not say where to look. Says nothing of who holds the account. */
export async function checkAgainst(dir: string, v: View, endpoints: string[], adapters: Installed[], o: RunOptions & { state?: string; settings?: Record<string, unknown> } = {}): Promise<{ checks: Checked[]; unproven: string[]; problems: string[]; notes: string[] }> {
    const json = (f: string) => parsed(readFileSync(join(dir, f)), f);
    if (!existsSync(join(dir, "proof.json"))) throw new DoorError("request-invalid", "this view carries no proof, so only someone with read access can set it beside the network");
    if (!v.account) throw new DoorError("request-invalid", "a proof is of one account, and this view is of every account on its assets");
    const { method, shows, proof } = valid<ProofFile>("proof", json("proof.json"), "proof.json"), ask = { method, settings: o.settings, proof, grant: v.grant, account: v.account, assets: v.assets, period: { from: v.from, until: v.until }, endpoints, state: o.state };
    const check = (what: string, all: string[]): Checked => ({ what, ok: !all.length, ...(all.length ? { why: all.join("; ") } : {}) }), again = `read again from ${endpoints.map(host).join(" and ")}`;
    if (shows !== "movements") {
        const found = await confirmLess({ ...ask, shows }, adapters, o), d = against((json("summary.json") as Summary).lines, found.lines);
        const what = { totals: "every total and balance is the network's", balances: "the balances are the network's", at_least: "the network's own balance is at least that", never_below: "the network's own balance was never below that" };
        return { unproven: d.unproven, problems: [], notes: [...found.notes, again], checks: [check(what[kindOf(shows) as keyof typeof what], d.wrong)] };
    }
    const shown = { movements: json("movements.json") as Movement[], balances: existsSync(join(dir, "balances.json")) ? json("balances.json") as Review["balances"] : [] };
    const found = await confirm(ask, adapters, o);
    const d = differences(shown, found), unread = found.movements.filter(m => m.checks.startsWith("COULD NOT READ")), count = found.movements.filter(m => m.movement !== "opening").length;
    // what the proof does not open is said of the movement above, or the view itself says it could not read it
    const bare = !shown.balances.length && found.balances.length ? ["the view states no balance, though the proof shows one"] : [];
    return { unproven: d.unproven, problems: found.problems.filter(p => !unread.some(m => p.includes(m.checks))), notes: [...bare, ...found.notes, again], checks: [
        check(`every movement shown is on the network as it is shown (it has ${count})`, d.wrong), check("no movement on the network is missing from the view", d.hidden),
        ...(shown.balances.length ? [check("the balances are the network's", d.balances)] : [])] };
}
