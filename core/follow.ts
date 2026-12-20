/* Following the networks: a list of sources whose public history reads must replay (spec/history.md), each brought up to its
   network's present again and again, so that a read finds its history already there. It holds no grant and no key: what it
   keeps is what anyone can fetch, and the same for every account.

   Each source goes its own way: one that fails is tried again later, after a longer wait each time it got no further, and
   holds up no other. How each stands is written to follow-status.json in the state folder, whole each time, for whatever watches it. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DoorError, host, sync, type Installed, type Source } from "./door.js";
import { putWhole } from "./whole.js";

/** How a source stands. `behind` is how many seconds before the check the last kept block was made; `doing` and `said` are the
    last line its reader logged, at work and before it failed. */
export interface Standing { method: string; network: string; asset?: string; endpoints: string[]; source?: string; through?: string; time?: string; behind?: number;
    checked?: string; doing?: string; failed?: { since: string; times: number; why: string; said?: string } }

/** A reader that logs nothing for `quietMs` (a quarter of an hour) is ended, and tried again. */
export interface FollowOptions { state: string; everyMs: number; once?: boolean; quietMs?: number; signal?: AbortSignal; say?: (line: string) => void }
const LONGEST_WAIT = 600_000;

/** Follow every source until stopped, or, with `once`, bring each up to date and return. Returns how each stands. */
export async function follow(sources: Source[], adapters: Installed[], o: FollowOptions): Promise<Standing[]> {
    mkdirSync(o.state, { recursive: true });
    const file = join(o.state, "follow-status.json"), say = o.say ?? (() => {}), now = () => new Date().toISOString();
    // endpoints by their hosts only: an address may carry a key
    const standings: Standing[] = sources.map(({ method, network, asset, endpoints }) => ({ method, network, ...(asset ? { asset } : {}), endpoints: endpoints.map(host) }));
    const save = () => putWhole(file, JSON.stringify({ version: "follow-status/0", written: now(), sources: standings }, null, 2) + "\n");
    const rest = (ms: number) => new Promise<void>(done => { const t = setTimeout(end, ms); function end() { clearTimeout(t); o.signal?.removeEventListener("abort", end); done(); } o.signal?.addEventListener("abort", end); });
    save();
    await Promise.all(sources.map(async (source, i) => {
        const s = standings[i], name = source.asset ?? `${source.method} on ${source.network}`;
        let stuck = 0, earlier: string | undefined;                     // the line its reader logged before the last one
        const said = (lines: string) => { for (const line of lines.trim().split("\n")) if (line !== s.doing) { earlier = s.doing; s.doing = line; } save(); };
        while (!o.signal?.aborted) {
            let wait = o.everyMs;
            try {
                const kept = await sync(source, o.state, adapters, { signal: o.signal, quietMs: o.quietMs ?? 900_000, said });
                Object.assign(s, { source: kept.source, through: kept.through, time: kept.time, checked: now(), behind: Math.max(0, Math.round((Date.now() - Date.parse(kept.time)) / 1000)) });
                if (s.failed) say(`${name}: answering again after ${s.failed.times} failures`);
                delete s.failed; delete s.doing;
                stuck = 0;
                if (kept.added || o.once) say(`${name}: ${kept.added} added, kept to block ${kept.through} (${kept.time})`);
            } catch (e) {
                if (o.signal?.aborted) break;
                const why = e instanceof DoorError ? `${e.code}: ${e.message}` : String((e as Error).message), before = s.failed;
                const reached = s.doing && why.endsWith(s.doing) ? earlier : s.doing;       // a reader's last line is the failure itself
                stuck = reached && reached !== before?.said ? 0 : stuck + 1;
                s.failed = { since: before?.since ?? now(), times: (before?.times ?? 0) + 1, why, ...(reached ? { said: reached } : {}) };
                delete s.doing;
                say(`${name}: ${why}`);
                wait = Math.min(LONGEST_WAIT, o.everyMs * 2 ** Math.min(stuck, 10));
            }
            save();
            if (o.once || o.signal?.aborted) return;
            await rest(wait);
        }
    }));
    return standings;
}
