/* One process writes a file at a time, named in a file beside it. Every order in which several can take it, with any of them killed at any
   step, is tried in test/lock-model.ts: never two at once, and never shut for good. core/rust does the same. Node built-ins only. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { putOnce } from "./whole.js";

/** The locks this process holds, each with the name it put in it: its own id, and a word that is used once. */
const mine = new Map<string, string>();

/** Take the lock at `path`; null where another holds it, or is just then taking away one that no longer counts. */
export function take(path: string): string | null {
    const name = `${process.pid} ${randomUUID()}`;
    for (let tries = 0; tries < 2; tries++) {
        if (!existsSync(path) && putOnce(path, name)) { mine.set(path, name); return path; }
        const holder = named(path);
        if (holder !== undefined && (!dead(path, holder) || !cleared(path, holder, name))) return null;
    }
    return null;
}
export function letGo(path: string): void { if (still(path)) drop(path); mine.delete(path); }
/** Whether it is still this process's: one that slept for longer than a lock counts may wake to find it another's. */
export const still = (path: string): boolean => mine.has(path) && named(path) === mine.get(path);
process.on("exit", () => [...mine.keys()].forEach(letGo));

/** Take a dead lock away; false where someone living is at it. Whoever does has first claimed that very lock, by the name in it, which can
    be done once: judged dead, and then removed by its place alone, it could be another's by that time. Where whoever claimed it has died as
    well, it is their claim that is claimed, and so on. */
function cleared(path: string, holder: string, name: string): boolean {
    const claims: string[] = [];
    for (let of: string | undefined = holder; ; ) {
        const claim = `${path}.${createHash("sha256").update(of).digest("hex").slice(0, 16)}.over`;
        claims.push(claim);
        if (putOnce(claim, name)) break;
        of = named(claim);
        if (of === undefined) return true;                                // done since, by whoever was at it: look again
        if (!dead(claim, of)) return false;
    }
    if (named(path) === holder) drop(path);
    claims.forEach(drop);
    return true;
}
const named = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
const drop = (path: string): void => { try { unlinkSync(path); } catch { /* gone already */ } };
/** Whether a lock no longer counts: its process is gone, or it has not been touched for a quarter of an hour (in a container a process id
    soon means another process). One with no name in it is from where a file cannot be put in place whole, by someone about to write it. */
function dead(path: string, name: string): boolean {
    let age: number; try { age = Date.now() - statSync(path).mtimeMs; } catch { return false; }
    return name === "" ? age >= 10_000 : age >= 900_000 || !alive(Number(name.split(" ")[0]), mine.get(path) === name);
}

/** Run something while holding the lock at `path`, waiting for whoever has it. */
export async function whileHeld<T>(path: string, f: () => T, seconds = 20): Promise<T> {
    for (const past = Date.now() + seconds * 1000; !take(path); await new Promise(r => setTimeout(r, 20)))
        if (Date.now() > past) throw new Error(`another process has held ${path} for ${seconds} seconds`);
    try { return f(); } finally { letGo(path); }
}

/** Whether a process is there. This one's own id, on a lock it does not hold, was an earlier process's. */
export function alive(pid: number, ours: boolean): boolean {
    if (!pid || (pid === process.pid && !ours)) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}
