/* What lets someone check a read without its key: that a point handed over is made with the account's own key (core/same-key.ts), and what
   a proof of encrypted amounts may say (core/erc7984.ts). Whatever is changed in one, it must show nothing. And how encrypted amounts are
   opened, and which balances a read of them needs. The readers' own cases do the same on real curves and real servers' signatures.
     npx tsx test/proofs.test.ts */
import { AdapterError } from "../adapter.js";
import { Opened, proven, readConfidential, readEnds, shownBy, type Service } from "../erc7984.js";
import { topicOf } from "../evm.js";
import { show, shown, written, type Group, type SameKey } from "../same-key.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got, (_, v) => (typeof v === "bigint" ? String(v) : v))?.slice(0, 700)}`}`); ok ? pass++ : fail++; };
const says = async (run: () => unknown) => { try { await run(); return "taken"; } catch (e) { return `${e instanceof AdapterError ? e.code : "a crash"}: ${(e as Error).message}`; } };

// ---- the same key ---------------------------------------------------------------------------------------------------------------------------------
{
    // numbers under addition, as many as BN254 has points: anyone can divide here, so it hides nothing, and every rule of a group holds
    const Q = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n, mod = (x: bigint) => ((x % Q) + Q) % Q, beside = (p: bigint) => mod(p * 7n + 3n);
    const group = (name: string): Group<bigint> => ({ name, order: Q, times: (p, k) => mod(p * k), plus: (a, b) => mod(a + b), xy: p => [p, beside(p)], at: (x, y) => { if (x >= Q || y !== beside(x)) throw new Error("no such point"); return x; } });
    const g = group("toy"), A = 5n, k = 123456789012345678901234567890n, X = g.times(A, k), B = 987654321n, s = show(g, k, A, B), of = (x: Partial<Record<keyof SameKey, unknown>>) => shown(g, { ...s, ...x } as SameKey, A, B, X), hex = (n: bigint) => n.toString(16).padStart(64, "0");
    check("the point made with the account's key is shown to be", shown(g, s, A, B, X) === g.times(B, k) && s.point === written(g, g.times(B, k)), s);
    check("   each time in other words", show(g, k, A, B).e !== s.e && show(g, k, A, B).z !== s.z);
    for (let i = 1n; i <= 20n; i++) { const key = mod(k * i * i + i), at = g.times(7n, i); if (shown(g, show(g, key, A, at), A, at, g.times(A, key)) !== g.times(at, key)) check(`   with key ${i}`, false); }
    check("with another's key it is not", shown(g, show(g, k + 1n, A, B), A, B, X) === null && shown(g, s, A, B, g.times(A, k + 1n)) === null);
    check("nor for another payment, nor from another beginning", shown(g, s, A, B + 1n, X) === null && shown(g, s, A + 1n, B, X) === null);
    check("nor does what is shown on one curve say anything on another", shown(group("another"), s, A, B, X) === null);
    check("another point in its place shows nothing", of({ point: written(g, g.times(B, k + 1n)) }) === null && of({ point: written(g, 0n) }) === null);
    for (const part of ["e", "z"] as const) {
        const n = BigInt(`0x${s[part]}`);
        check(`   nor with ${part} changed, by however little`, of({ [part]: hex(mod(n + 1n)) }) === null && of({ [part]: hex(0n) }) === null);
        check(`   nor written as a larger number that comes to the same`, of({ [part]: hex(n + Q) }) === null, hex(n + Q));
        for (const [what, odd] of [["missing", undefined], ["a number", 5], ["in capitals", "AB".repeat(32)], ["short", hex(n).slice(1)], ["long", hex(n) + "0"], ["no number", "zz".repeat(32)], ["empty", ""]] as [string, unknown][]) if (of({ [part]: odd }) !== null) check(`   nor with ${part} ${what}`, false);
    }
    for (const [what, odd] of [["missing", undefined], ["cut short", s.point.slice(0, 127)], ["with more behind it", s.point + "00"], ["not on the curve", s.point.slice(0, 64) + hex(1n)], ["in capitals", s.point.toUpperCase()]] as [string, unknown][]) check(`   nor with a point ${what}`, of({ point: odd }) === null);
    check("   nor nothing at all", shown(g, null as never, A, B, X) === null && shown(g, {} as never, A, B, X) === null);
}

// ---- what a proof of encrypted amounts says ---------------------------------------------------------------------------------------------------------
{
    const chain = { getBlockNumber: async () => 100 } as never, by = (proof: unknown, last = 50) => shownBy(proof as never, chain, last), good = { block: "60", values: { "0xAB": 1, "0xcd": 2 } };
    const r = await by(good); check("a proof names the block it was made at, and its values by their handle, however that is written", r.block === 60 && r.values.get("0xab") === 1 && r.values.get("0xcd") === 2 && r.values.size === 2, [...r.values]);
    for (const block of ["50", "100"]) check(`   one made at block ${block}, for books to 50 of a chain at 100`, (await by({ ...good, block })).block === Number(block));
    for (const block of ["49", "101"]) check(`   not at block ${block}`, /^material-refused: the proof is not one: it says it was made at block \d+, and the books it is of end at 50$/.test(await says(() => by({ ...good, block }))), await says(() => by({ ...good, block })));
    for (const [what, proof] of [["no block", { values: {} }], ["a block that is a number", { ...good, block: 60 }], ["a block with a sign", { ...good, block: "-60" }], ["a block of too many digits", { ...good, block: "1".repeat(16) }], ["a block with a letter", { ...good, block: "6e1" }], ["no values", { block: "60" }], ["null for its values", { block: "60", values: null }], ["a word for its values", { block: "60", values: "x" }]] as [string, unknown][])
        check(`   one with ${what} is none`, await says(() => by(proof)) === "material-refused: the proof is not one: it names no block, or no values", await says(() => by(proof)));

    const service = proven(new Map([["0xab", 7n]]), (_, v) => { if (v === 8n) throw new Error("its signatures are not the network's"); return v; });
    check("it opens what it holds, by whichever letters the handle is written", (await service.open(["0xAB"]))[0] === 7n);
    const failed = await service.open(["0xef"]).catch((e: Error) => e.message); check("   and says nothing of anything else, which is a refusal and not a failure", failed === "it says nothing of this amount" && service.refuses.test(failed) && service.refuses.test("its signatures are not the network's") && service.refuses.test("what it says of it is no value") && !service.refuses.test("timed out"), failed);
}

// ---- opening ----------------------------------------------------------------------------------------------------------------------------------------------
{
    /** A service that opens `most` at once, as `open` says of each: a value, or why not. */
    const service = (most: number, one: (h: string, nth: number) => bigint | string) => { const asked: string[][] = [], times = new Map<string, number>(); let now = 0, peak = 0;
        return { asked, peak: () => peak, service: { name: "The service", most, refuses: /not allowed/, open: async (hs: string[]) => { asked.push(hs); peak = Math.max(peak, ++now); await new Promise(r => setImmediate(r)); now--; return hs.map(h => { const n = (times.get(h) ?? 0) + 1; times.set(h, n); const v = one(h, n); if (typeof v === "string") throw new Error(v); return v; }); } } as Service }; };
    const clock = globalThis.setTimeout, waited: number[] = []; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void, ms = 0) => { waited.push(ms); return clock(f, 0); };
    const down = service(10, h => (h === "0x1" ? 1n : "it broke")), d = new Opened(down.service); await d.all(["0x1", "0x2"]); (globalThis as { setTimeout: unknown }).setTimeout = clock;
    check("one that fails is asked alone, and again after a second and a half and after three", d.value("0x1") === 1n && d.value("0x2") === null && waited.filter(w => w).join() === "1500,3000" && down.asked.filter(a => a.join() === "0x2").length === 3, [waited, down.asked]);
    check("   and why it did not open is said; of one that was never asked for, that", d.why("0x2") === "The service did not open it: it broke" && d.why("0x9") === "The service did not open it: it was never asked for" && !d.refused("0x2") && !d.refused("0x9"), [d.why("0x2"), d.why("0x9")]);
    const many = service(10, h => (h === "0x0" ? "not allowed" : BigInt(h))), m = new Opened(many.service, [0, 0]); await m.all(Array.from({ length: 10 }, (_, i) => `0x${i}`)); check("   four at once, and one that may not be opened only once", many.peak() === 4 && m.refused("0x0") && many.asked.filter(a => a.join() === "0x0").length === 1 && m.value("0x9") === 9n, [many.peak(), many.asked]);
    const opens = async (most: number, one: (h: string) => bigint | string) => { const s = service(most, one), o = new Opened(s.service, [0, 0]), got = await says(() => o.all(["0x1", "0x2", "0x3", "0x4"])); return [got, s.asked.flat().includes("0x3") ? "went on" : "stopped"].join(" / "); };
    check("where nothing opens because it is down, the rest is not asked for", await opens(2, () => "it broke") === "endpoint-failed: The service opened none of the amounts: it broke / stopped", await opens(2, () => "it broke"));
    check("   where one of them is down and the other is not allowed, too", await opens(2, h => (h === "0x1" ? "not allowed" : "it broke")) === "endpoint-failed: The service opened none of the amounts: it broke / stopped", await opens(2, h => (h === "0x1" ? "not allowed" : "it broke")));
    check("where nothing may be opened, all of it is asked for, and it is said of the first", await opens(2, h => `not allowed ${h}`) === "access-refused: The service opens nothing of this account's for this reader: not allowed 0x1 / went on", await opens(2, h => `not allowed ${h}`));
    check("where some did open the rest is asked for, whatever happens to them", await opens(1, h => (h === "0x1" ? 1n : "it broke")) === "taken / went on" && await opens(2, h => (h === "0x4" ? 1n : "not allowed")) === "taken / went on");
    const short = new Opened({ name: "The service", most: 10, refuses: /not allowed/, open: async hs => (hs.length > 1 ? [5n] : [BigInt(hs[0])]) }, [0, 0]); await short.all(["0x7", "0x8"]);
    check("an answer of fewer values than were asked for is none: each is asked for alone", short.value("0x7") === 7n && short.value("0x8") === 8n, [short.value("0x7"), short.value("0x8")]);
    check("a proof is looked through a hundred at a time", proven(new Map(), () => 0n).most === 100);
}

// ---- a whole read ------------------------------------------------------------------------------------------------------------------------------------------
{
    const ME = "0x" + "a1".repeat(20), YOU = "0x" + "b2".repeat(20), log = (block: number, from: string, to: string, handle: string) => ({ address: "0xt", blockNumber: block, transactionHash: `0x${block}`, index: 0, topics: ["0x", topicOf(from), topicOf(to), handle], data: "0x" });
    // 100 before block 10; 30 come in at 12 and 5 go out at 15; every balance has a value of its own
    const holds = (n: number) => (n < 12 ? 100n : n < 15 ? 130n : 125n), asked: number[] = [], handles = new Map<string, bigint>([["0xin", 30n], ["0xout", 5n]]);
    const read = (open: (h: string, v: bigint) => bigint, logs = [log(12, YOU, ME, "0xin"), log(15, ME, YOU, "0xout")]) => { asked.length = 0; return readConfidential({ endpoints: [{ host: "a.example", accountLogs: async () => logs, timeOf: async (n: number) => `2026-12-01T00:00:${n}Z` }, { host: "b.example", held: async (_: unknown, _t: string, _f: string, _a: unknown, n: number) => { asked.push(n); handles.set(`0xb${n}`, holds(n)); return `0xb${n}`; } }] as never,
        service: { name: "The service", most: 100, refuses: /not allowed/, open: async hs => hs.map(h => open(h, handles.get(h)!)) }, abi: {} as never, address: a => a.toLowerCase(), network: "eip155:1", asset: "eip155:1/erc7984:0xt", grant: "g", rail: "r", token: "0xt", account: ME.toUpperCase().replace("0X", "0x"), decimals: 1, first: 10, last: 20, names: { mint: "public to private", burn: "private to public" }, how: "by the test" }); };
    const r = await read((_, v) => v), told = r.movements.map(m => [m.movement, m.amount, m.balance_after, m.party, m.block, m.checks].join(" "));
    check("a read of encrypted amounts: what came and went, what was left after each, and from whom", told.join("|") === `received 3.0 13.0 ${YOU} 12 two reads agree|paid -0.5 12.5 ${YOU} 15 two reads agree`, told);
    check("   with the balance before the first block and at the last, and those two as they are written on the chain", JSON.stringify(r.balances.map(b => [b.opening, b.closing].map(Number))) === "[[10,12.5]]" && r.opening === 100n && r.closing === 125n && r.ends.join() === "0xb9,0xb20" && r.refusal === null && !r.notes.length, [r.balances, r.ends, r.notes]);
    check("   and asks for the balance at both ends and on both sides of every movement, each once", [...asked].sort((a, b) => a - b).join() === "9,10,11,12,14,15,20", asked);
    const odd = await read((h, v) => { if (h === "0xb20") throw new Error("not allowed"); return v; }); check("an end that does not open is said, with which it was; no balance is stated", odd.notes.some(n => n.startsWith("no balance is stated for eip155:1/erc7984:0xt: the closing one could not be read. The service did not open it: ")) && !odd.balances.length && odd.closing === null && odd.opening === 100n && odd.refusal === "The service did not open it: not allowed", [odd.notes, odd.refusal]);
    const begun = await read((h, v) => { if (h === "0xb9" || h === "0xb10") throw new Error(`not allowed: ${h}`); return v; }); check("   and the beginning with the beginning's reason", begun.notes.some(n => n.startsWith("no balance is stated for eip155:1/erc7984:0xt: the opening one could not be read. The service did not open it: not allowed: 0xb9")) && begun.opening === null && begun.closing === 125n, begun.notes);
    const known = await read((h, v) => { if (h === "0xb9") throw new Error("not allowed"); return v; }); check("   but where the first block's balance opens, that less what moved in it is what was held before", known.opening === 100n && known.balances.length === 1 && !known.notes.length, [known.opening, known.notes]);
}

// ---- the balances alone -------------------------------------------------------------------------------------------------------------------------------
{
    const held: Record<number, string> = { 9: "0x0a", 20: "0x0b" }, asked: [string, unknown[], number, string][] = [], b = { held: async (_: unknown, token: string, fn: string, args: unknown[], block: number) => { asked.push([token, args, block, fn]); return held[block] ?? "0xelsewhere"; } };
    const ends = (open: Service["open"]) => readEnds({ endpoints: [null, b] as never, service: { name: "The service", most: 10, refuses: /not allowed/, open } as Service, abi: {} as never, address: a => a.toLowerCase(), network: "eip155:1", asset: "eip155:1/erc7984:0xt", token: "0xT", account: "0xA1", decimals: 2, first: 10, last: 20 });
    const value: Record<string, bigint> = { "0x0a": 1234n, "0x0b": 5n }, both = await ends(async hs => hs.map(h => value[h]));
    check("what was held before the first block and at the last, in the token's own units", JSON.stringify(both) === JSON.stringify({ line: { account: "eip155:1:0xa1", asset: "eip155:1/erc7984:0xt", opening: "12.34", closing: "0.05" }, notes: [] }), both);
    check("   of that account, at those two blocks", JSON.stringify(asked.map(a => a[2]).sort()) === "[20,9]" && asked.every(a => a[0] === "0xT" && JSON.stringify(a[1]) === '["0xa1"]' && a[3] === "confidentialBalanceOf"), asked);
    const one = await ends(async hs => { if (hs.includes("0x0b")) throw new Error("not allowed"); return hs.map(h => value[h]); });
    check("one that does not open is left out, and said", one.line.opening === "12.34" && !("closing" in one.line) && one.notes.length === 1 && one.notes[0].startsWith("the closing balance: The service did not open it: ") && one.notes[0].includes("not allowed"), one);
    const none = await ends(async () => { throw new Error("not allowed"); });
    check("   and so are both", !("opening" in none.line) && !("closing" in none.line) && none.notes.length === 2, none);
    const off = await says(() => readEnds({ endpoints: [null, b] as never, service: { name: "The service", most: 10, refuses: /not allowed/, open: async () => { throw new Error("it broke"); } }, abi: {} as never, address: a => a, network: "eip155:1", asset: "x", token: "0xT", account: "0xA1", decimals: 2, first: 10, last: 20 }));
    check("but a service that is down fails the read", off === "endpoint-failed: The service opened none of the amounts: it broke", off);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
