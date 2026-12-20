/* A source's public history, kept from nothing through the front door as `cbooks follow` keeps it, for the readers' own
   tests: what was kept is counted against what the network itself says (the caller's count, made without the reader), and
   a second time it adds what is new and no more. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { findAdapters, sync, type Source } from "../door.js";

/** `count` gives how many events or calls the network holds for the source, up to a position. */
export async function followed(source: Source, state: string, count: (through: number) => Promise<number>): Promise<void> {
    const adapters = findAdapters([fileURLToPath(new URL("../..", import.meta.url))]), name = source.asset ?? `${source.method} on ${source.network}`;
    const first = await sync(source, state, adapters), there = await count(Number(first.through));
    assert.ok(there > 0, `${name}: the network holds nothing to keep, so this proves nothing`);
    assert.equal(first.added, there, `${name}: kept ${first.added}, and the network holds ${there} to block ${first.through}`);
    const again = await sync(source, state, adapters);
    assert.equal(again.added, await count(Number(again.through)) - there, `${name}: kept again, it added ${again.added}`);
    console.log(`PASS  its public history, kept from nothing: all ${there} of the network's own count, and nothing twice`);
}
