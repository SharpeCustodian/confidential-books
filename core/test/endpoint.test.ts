/* What an EVM reader asks of its endpoints (core/endpoint.ts, core/evm.ts), each by itself: whether they serve the grant's chain, what is sent
   with a question and what is not, what a missing answer is, where a contract began, and which blocks a period is of on a node that keeps no
   old ones. What they do when they are busy, or lie, is in shared.test.ts.
     npx tsx test/endpoint.test.ts */
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { AdapterError, type ReadRequest } from "../adapter.js";
import { Evm, endpoints } from "../endpoint.js";
import { blocksFor, checkStatement, earliestBlock, endOf, isRangeRefusal, logsIn, statedRange, type BlockSource } from "../evm.js";
import { statementText, type Grant } from "../spec.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got, (_, v) => (typeof v === "bigint" ? String(v) : v))?.slice(0, 700)}`}`); ok ? pass++ : fail++; };
const says = async (run: () => unknown) => { try { await run(); return "taken"; } catch (e) { return `${e instanceof AdapterError ? e.code : "a crash"}: ${(e as Error).message}`; } };
const is = async (what: string, run: () => unknown, want: string | RegExp) => { const got = await says(run); check(what, typeof want === "string" ? got === want : want.test(got), got); };

// ---- over the wire -------------------------------------------------------------------------------------------------------------------------------------
type Asked = { url: string; headers: IncomingHttpHeaders; body: { id: number; jsonrpc: string; method: string; params: unknown[] } };
const serve = async (chain: string, answer: (asked: Asked) => { status?: number; text: string } = () => ({ text: "" })) => {
    const asked: Asked[] = [], server = createServer((q, r) => { let t = ""; q.on("data", d => { t += d; }).on("end", () => { const a = { url: q.url!, headers: q.headers, body: JSON.parse(t) }; asked.push(a); const x = a.body.method === "eth_chainId" ? { text: JSON.stringify({ result: chain }) } : answer(a); r.writeHead(x.status ?? 200, { "content-type": "application/json" }).end(x.text); }); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); server.unref(); const at = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { asked, at, url: `http://${at}/v2/KEY` };
};
const number = (n: string) => () => ({ text: JSON.stringify({ result: n }) }), one = await serve("0x1", number("0x64")), two = await serve("0x1", number("0x64")), behind = await serve("0x1", a => ({ text: JSON.stringify({ result: a.body.method === "eth_getBalance" ? "0x9" : "0x64" }) })), base = await serve("0x2105", number("0x64"));
await is("an endpoint of another chain is refused, by name and by what it serves", () => endpoints({ endpoints: [base.url] }, 1), `method-unsupported: ${base.at} serves eip155:8453, the grant is on eip155:1`);
await is("   as the second of two it is too", () => endpoints({ endpoints: [one.url, base.url] }, 1), `method-unsupported: ${base.at} serves eip155:8453, the grant is on eip155:1`);
const [a, b] = await endpoints({ endpoints: [one.url, two.url] }, 1), [c, d] = await endpoints({ endpoints: [one.url] }, 1), [e, f] = await endpoints({ endpoints: [one.url, one.url] }, 1);
check("two are the one that is read from and the second source, and one is both", a.host === one.at && b.host === two.at && c === d && c.host === one.at && e.host === one.at && f.host === one.at);
const before = [one.asked.length, two.asked.length]; await a.getBlockNumber(); await b.getBlockNumber();
check("of two each is asked what the other is", one.asked.length - before[0] === 2 && two.asked.length - before[1] === 2, [one.asked.length, two.asked.length, before]);
const alone = one.asked.length; await c.getBlockNumber(); await e.getBlockNumber(); check("one that is given twice is asked once", one.asked.length - alone === 2, one.asked.length - alone);
const pair = await endpoints({ endpoints: [two.url, behind.url] }, 1); // asked for seven seconds, as one can be a moment behind: the rest goes on beside it
const differ = Promise.all(pair.map(x => says(() => x.getBalance("0xa1", 5))));

const keyed = await serve("0x1", number("0x5")), [k] = await endpoints({ endpoints: [`http://us%40er:p%3Ass@${keyed.at}/rpc?key=K`] }, 1); await k.getBlockNumber(); const sent = keyed.asked.at(-1)!;
check("a name and password in the address are sent as the header they stand for, and nowhere else", sent.headers.authorization === `Basic ${Buffer.from("us@er:p:ss").toString("base64")}` && sent.url === "/rpc?key=K" && !JSON.stringify(sent.body).includes("ss"), [sent.headers, sent.url]);
const [nameless] = await endpoints({ endpoints: [`http://only@${keyed.at}/`] }, 1); check("   a name alone is too", nameless.host === keyed.at && keyed.asked.at(-1)!.headers.authorization === `Basic ${Buffer.from("only:").toString("base64")}`, keyed.asked.at(-1)!.headers);
check("   and without them there is none", !("authorization" in one.asked[0].headers) && one.asked[0].headers["content-type"] === "application/json");
check("a question is one of JSON-RPC's", sent.body.jsonrpc === "2.0" && sent.body.method === "eth_blockNumber" && JSON.stringify(sent.body.params) === "[]" && "id" in sent.body, sent.body);
const tell = async (text: string, status?: number) => { const s = await serve("0x1", () => ({ text, status })), [evm] = await endpoints({ endpoints: [s.url] }, 1), got = await says(() => evm.getBlockNumber()); return got.replaceAll(s.at, "node"); };
check("an error is told in the endpoint's words, with what it says besides", /^endpoint-failed: node .*no such thing.*more of it/.test(await tell(JSON.stringify({ error: { code: -5, message: "no such thing", data: "more of it" } }))), await tell(JSON.stringify({ error: { code: -5, message: "no such thing", data: "more of it" } })));
check("   by its number, where it has no words", /error -5/.test(await tell(JSON.stringify({ error: { code: -5 } }))), await tell(JSON.stringify({ error: { code: -5 } })));
check("   what it says besides is cut short, and left out where it is no text", !(await tell(JSON.stringify({ error: { message: "no", data: "y".repeat(300) } }))).includes("y".repeat(201)) && !(await tell(JSON.stringify({ error: { message: "no", data: { a: "zzz" } } }))).includes("zzz"));
check("a page of its own is told by its status, and cut short", /status 403: <html>/.test(await tell("<html>" + "x".repeat(500), 403)) && !(await tell("<html>" + "x".repeat(500), 403)).includes("x".repeat(121)), await tell("<html>" + "x".repeat(500), 403));
check("   a failure is one by its status too, whatever it says, and its status is told with its words", /^endpoint-failed: node .*status 400/.test(await tell(JSON.stringify({ result: "0x5" }), 400)) && /odd; status 400$/.test(await tell(JSON.stringify({ error: { message: "odd" } }), 400)) && !/status/.test(await tell(JSON.stringify({ error: { message: "odd" } }))), [await tell(JSON.stringify({ result: "0x5" }), 400), await tell(JSON.stringify({ error: { message: "odd" } }), 400), await tell(JSON.stringify({ error: { message: "odd" } }))]);
check("an answer with nothing in it is none", /neither a result nor an error/.test(await tell("{}")) && /^endpoint-failed/.test(await tell("")), [await tell("{}"), await tell("")]);

{ const both = await differ; check("where two differ there is no answer, whichever of them is asked", both.length === 2 && both.every(x => /^endpoint-failed: .* do not give the same answer to eth_getBalance/.test(x)), both); }

/** From here on waits are noted, and take no time: nothing more goes over the wire. */
const waited: number[] = [], clock = globalThis.setTimeout; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void, ms = 0) => { waited.push(ms); return clock(f, 0); };

// ---- what is asked, and what is missing ----------------------------------------------------------------------------------------------------------------
type Says = Record<string, (...params: any[]) => unknown>;
const node = (answers: Says, caller?: string) => { const asked: [string, unknown[]][] = []; return Object.assign(new Evm("https://node.example/KEY", async (method, params) => { asked.push([method, params]); const v = (answers[method] ?? (() => { throw new Error("method not found"); }))(...params); if (v instanceof Error) throw v; return v; }, caller), { asked }); };
const rich = node({ eth_getBalance: () => "0x2386f26fc10000" }); check("what an address holds of the network's coin, at a block", await rich.getBalance("0xa1", 16) === 10n ** 16n && JSON.stringify(rich.asked) === '[["eth_getBalance",["0xa1","0x10"]]]', rich.asked);
check("   before the first block nothing, and no one is asked; at the first it is asked", JSON.stringify([String(await rich.getBalance("0xa1", -1)), rich.asked.length, await rich.getBalance("0xa1", 0) > 0n, rich.asked.length]) === '["0",1,true,2]');
const named = node({ eth_call: () => "0x" }, "0xme"), plain = node({ eth_call: () => "0x" }); await named.call({ to: "0xt", data: "0x01" }, 5); await plain.call({ to: "0xt", data: "0x01" });
check("a question to a contract names who asks, where that matters, and the block", JSON.stringify(named.asked[0][1]) === '[{"to":"0xt","data":"0x01","from":"0xme"},"0x5"]' && JSON.stringify(plain.asked[0][1]) === '[{"to":"0xt","data":"0x01"},"latest"]', [named.asked, plain.asked]);
const tx = node({ eth_getTransactionByHash: (h: string) => (h === "0x1" ? { hash: h, to: "0xt", input: "0xda7a" } : null), eth_getTransactionReceipt: () => null });
check("a transaction, as it was sent", JSON.stringify(await tx.transaction("0x1")) === '{"to":"0xt","data":"0xda7a"}'); await is("   one the endpoint does not have fails the read", () => tx.transaction("0x2"), "endpoint-failed: node.example has no transaction 0x2"); await is("   and so does its receipt", () => tx.receipt("0x2"), "endpoint-failed: node.example has no receipt for 0x2");
const times = node({ eth_getBlockByNumber: (n: string) => (n === "0x9" ? null : { number: n, hash: "0xh", timestamp: "0x64" }) }); check("a block's time is asked once", await times.timeOf(5) === "1970-01-01T00:01:40Z" && await times.timeOf(5) === "1970-01-01T00:01:40Z" && times.asked.length === 1 && times.asked[0][1][1] === false, times.asked);
await is("   one it does not have is named", () => times.timeOf(9), "endpoint-failed: node.example does not have block 9");
const logs = node({ eth_getLogs: () => [] }); await logs.getLogs({ address: "0xt", fromBlock: 1, toBlock: 2 }); await logs.getLogs({ address: "0xt", fromBlock: 1, toBlock: 2, topics: ["0xee"] });
check("logs are asked for by topic only where one is given", JSON.stringify(logs.asked.map(x => x[1][0])) === '[{"address":"0xt","fromBlock":"0x1","toBlock":"0x2"},{"address":"0xt","fromBlock":"0x1","toBlock":"0x2","topics":["0xee"]}]', logs.asked);
const log = (block: number, index: number) => ({ address: "0xee", blockNumber: `0x${block.toString(16)}`, logIndex: `0x${index.toString(16)}`, transactionHash: "0xaa", topics: [], data: "0x" }), mixed = node({ eth_getLogs: () => [log(2, 9), log(1, 4), log(2, 3), log(1, 1), log(3, 0)] });
check("   and come in the order they happened, whatever order they are given in, to both ends", (await mixed.getLogs({ address: "0xee", fromBlock: 1, toBlock: 3 })).map(l => `${l.blockNumber}.${l.index}`).join() === "1.1,1.4,2.3,2.9,3.0");

const abi = { encodeFunctionData: (fn: string) => `0x${fn}`, decodeFunctionResult: (_: string, data: string) => JSON.parse(Buffer.from(data.slice(2), "hex").toString(), (_, v) => (typeof v === "string" ? BigInt(v) : v)) as unknown[] }, coded = (v: unknown) => "0x" + Buffer.from(JSON.stringify(v)).toString("hex");
const contract = node({ eth_call: (c: { data: string }) => coded(c.data === "0x01" ? ["5"] : ["5", "6"]), eth_getCode: () => "0x60" });
check("a contract's one value is that value, and several are all of them", await contract.ask(abi, "0xt", "01") === 5n && JSON.stringify(await contract.ask(abi, "0xt", "02"), (_, v) => String(v) === "5,6" ? "both" : v) === '"both"');
check("   before the first block it held nothing, and no one is asked; at the first it is", [await contract.held(abi, "0xt", "01", [], -1, 0n), contract.asked.length, await contract.held(abi, "0xt", "01", [], 0, 0n), contract.asked.length].join() === "0,2,5,3");

{
    const kept = { encodeFunctionData: () => "0x", decodeFunctionResult: () => [{ get amount() { throw new Error("hex data is too short"); } }] }, x = await says(() => contract.ask(kept, "0xt", "f")); check("   a value that does not decode is found where it is read", x === "endpoint-failed: node.example gave an answer to f that does not decode: hex data is too short", x);
    const bare = { address: "0xee", blockNumber: "0x1", logIndex: "0x0", transactionHash: "0xaa", data: "0x" }; await is("a log that names no topics is none", () => node({ eth_getLogs: () => [bare] }).getLogs({ address: "0xee", fromBlock: 1, toBlock: 1 }), /the endpoint gave a log that is none$/);
    await is("what is no number is named, also where it is nothing", () => node({ eth_getLogs: () => [{ ...bare, topics: [], blockNumber: undefined }] }).getLogs({ address: "0xee", fromBlock: 1, toBlock: 1 }), /the endpoint gave nothing where a number belongs$/);
    await is("   once, and not as a failure to answer", () => node({ eth_blockNumber: () => "zz" }).getBlockNumber(), 'endpoint-failed: the endpoint gave "zz" where a number belongs');
    await is("a contract's refusal is told in its own words", () => node({ eth_call: () => new Error("execution reverted: no") }).call({ to: "0xt", data: "0x" }), "a crash: execution reverted: no");
    const old = new Error("missing trie node"), gone = (what: string) => `period-unavailable: node.example does not give ${what} (it is not an archive node, or asks for a plan that is one): read with one that does`;
    for (const [what, ask, want] of [["a balance", e => e.getBalance("0xa1", 5), "the state at block 5"], ["logs", e => e.getLogs({ address: "0xee", fromBlock: 1, toBlock: 1 }), "logs that old"], ["a block", e => e.getBlock(5), "anything that old"]] as [string, (e: Evm) => Promise<unknown>, string][]) await is(`what is too old for it is said: ${what}`, () => ask(node({ eth_getBalance: () => old, eth_getLogs: () => old, eth_getBlockByNumber: () => old })), gone(want));
}

// ---- two endpoints ------------------------------------------------------------------------------------------------------------------------------------------
{
    const both = (x: Says, y: Says) => { const of = (name: string, answers: Says) => { const asked: string[] = []; return Object.assign(new Evm(`https://${name}.example`, async (method, params) => { asked.push(method); const v = answers[method](...params); if (v instanceof Error) throw v; return v; }), { asked }); }, p = of("one", x), q = of("two", y); p.confirmedBy(q); return [p, q] as const; };
    const apart = "one of them is wrong or behind, and nothing says which. Read again, or with another", balance = (v: string) => ({ eth_getBalance: () => v });
    const [p, q] = both(balance("0x1"), balance("0x2")); waited.length = 0; await is("two that differ are asked four times, seven seconds long, and then there is no answer", () => p.getBalance("0xa1", 5), `endpoint-failed: one.example and two.example do not give the same answer to eth_getBalance: ${apart}`);
    check("   each of them, with a second between, two and four", waited.join() === "1000,2000,4000,0" && p.asked.length === 4 && q.asked.length === 4, [waited, p.asked.length, q.asked.length]);
    let n = 0; check("   one that was a moment behind is not held to it", await both(balance("0x2"), { eth_getBalance: () => (++n < 3 ? "0x1" : "0x2") })[0].getBalance("0xa1", 5) === 2n && n === 3, n);
    await is("   logs are named by their blocks", () => both({ eth_getLogs: () => [] }, { eth_getLogs: () => [log(16, 1)] })[0].getLogs({ address: "0xee", fromBlock: 10, toBlock: 20 }), `endpoint-failed: one.example and two.example do not give the same answer to eth_getLogs (blocks 10 to 20): ${apart}`);
    await is("what both contracts refuse is refused, in the first one's words", () => both({ eth_call: () => new Error("execution reverted: one") }, { eth_call: () => new Error("execution reverted: two") })[0].call({ to: "0xt", data: "0x" }), "a crash: execution reverted: one");
    const heads = (x: number, y: number) => both({ eth_blockNumber: () => `0x${x.toString(16)}` }, { eth_blockNumber: () => `0x${y.toString(16)}` })[0].getBlockNumber(); check("the latest block is the one that both have", await heads(7, 12) === 7 && await heads(12, 7) === 7 && await heads(7, 7) === 7);
    const block = (k: number, more = {}) => ({ number: `0x${k.toString(16)}`, hash: "0xAB", timestamp: "0x5", ...more }), finals = async (x: number, y: number) => (await both({ eth_getBlockByNumber: () => block(x) }, { eth_getBlockByNumber: () => block(y) })[0].getBlock("finalized"))!.number; check("   and the last final one too", Number(await finals(7, 12)) === 7 && Number(await finals(12, 7)) === 7);
    check("what each words or adds in its own way is no difference: of a block", (await both({ eth_getBlockByNumber: () => block(5, { size: "0x1" }) }, { eth_getBlockByNumber: () => block(5, { hash: "0xab" }) })[0].getBlock(5))!.hash === "0xAB");
    const sent = { hash: "0x1", from: "0xa1", to: "0xee", input: "0x01" }; check("   of a transaction", (await both({ eth_getTransactionByHash: () => ({ ...sent, yParity: "0x0" }) }, { eth_getTransactionByHash: () => ({ ...sent, to: "0xEE" }) })[0].transaction("0x1")).data === "0x01");
    const paid = { status: "0x1", from: "0xa1", to: "0xee", gasUsed: "0x10", logs: [log(1, 2), log(1, 1)] }; check("   of a receipt, and the order of its logs", (await both({ eth_getTransactionReceipt: () => ({ ...paid, type: "0x2" }) }, { eth_getTransactionReceipt: () => ({ ...paid, logs: [log(1, 1), log(1, 2)] }) })[0].receipt("0x1")).logs.length === 2);
    check("   a receipt that names no price cost nothing", (await both({ eth_getTransactionReceipt: () => paid }, { eth_getTransactionReceipt: () => paid })[0].receipt("0x1")).fee === 0n);
    /** A block that only the one named has, where the first knows the chain to `x` and the second to `y`. */
    const only = async (who: 0 | 1, k: number, x = 5000, y = 5000) => { const has = (i: number, h: number): Says => ({ eth_blockNumber: () => `0x${h.toString(16)}`, eth_getBlockByNumber: () => (i === who ? block(k) : null) }), [first] = both(has(0, x), has(1, y)); await first.getBlockNumber(); return says(() => first.getBlock(k)); };
    const lacks = (who: string, k: number) => `period-unavailable: ${who}.example does not have block ${k}: read with one that keeps every block`, moment = `endpoint-failed: one.example and two.example do not give the same answer to eth_getBlockByNumber: ${apart}`;
    check("a block long past that one of them does not have, it does not keep", await only(0, 3999) === lacks("two", 3999) && await only(1, 3999) === lacks("one", 3999) && await only(0, 3999, 5000, 90_000) === lacks("two", 3999), [await only(0, 3999), await only(1, 3999)]);
    check("   one of the last thousand it can still be given", await only(0, 4000) === moment && await only(1, 4000) === moment && await only(0, 4000, 90_000, 5000) === moment, [await only(0, 4000), await only(0, 4000, 90_000, 5000)]);
    const [u, v] = both({ eth_blockNumber: () => "0x1388", eth_getBlockByNumber: () => block(9) }, { eth_blockNumber: () => "0x1388", eth_getBlockByNumber: () => block(9, { hash: "0xcd" }) }); await u.getBlockNumber(); await is("   and one that both have, and differ on, is not missing", () => v.getBlock(9), moment.replace("one.example and two.example", "two.example and one.example"));
}

// ---- how often it is asked -----------------------------------------------------------------------------------------------------------------------------------
{
    const real = Date.now, fast = globalThis.setTimeout;
    /** What an endpoint is asked and when, in milliseconds, on a clock that moves only when everyone waits. `plan` says of each question how long it takes, and how it ends. */
    const asked = async (plan: (nth: number) => [ms: number, fails?: Error], run: (ask: (what: string) => Promise<unknown>, later: (ms: number) => Promise<void>) => Promise<unknown>) => {
        let now = 1e12, over = false, nth = 0; const start = now, due: { at: number; go: () => void }[] = [], seen: string[] = [], later = (ms: number) => new Promise<void>(r => { due.push({ at: now + ms, go: r }); });
        Date.now = () => now; (globalThis as { setTimeout: unknown }).setTimeout = (f: () => void, ms = 0) => { due.push({ at: now + ms, go: f }); };
        const evm = new Evm("https://paced.example", async method => { const [ms, fails] = plan(++nth); seen.push(`${method}@${now - start}`); if (ms) await later(ms); if (fails) throw fails; return "0x1"; });
        const ended = run(what => evm.send(what, []), later).finally(() => { over = true; });
        try { while (!over) { await new Promise(r => setImmediate(r)); if (over || !due.length) continue; const at = Math.min(...due.map(d => d.at)), i = due.findIndex(d => d.at === at); now = Math.max(now, at); due.splice(i, 1)[0].go(); } } finally { Date.now = real; globalThis.setTimeout = fast; }
        await ended; return seen.join(" ");
    };
    const busy = (after?: string) => Object.assign(new Error("429 Too Many Requests"), { retryAfter: after }), on = (...nth: number[]) => (n: number): [number, Error?] => [0, nth.includes(n) ? busy() : undefined], times = (k: number) => async (ask: (what: string) => Promise<unknown>) => { for (let i = 0; i < k; i++) await ask("q"); };
    const steady = await asked(on(), times(3)); check("one that answers is asked as fast as it does", steady === "q@0 q@0 q@0", steady);
    const other = await asked(n => [0, n === 1 ? new Error("method not found") : undefined], async ask => { await ask("q").catch(() => {}); await times(3)(ask); }); check("   also after a failure that has nothing to do with how often", other === "q@0 q@0 q@0 q@0", other);
    const once = await asked(on(2), times(5)); check("one that refuses is asked again a second later, and from then on four times a second", once === "q@0 q@0 q@1000 q@1250 q@1500 q@1750", once);
    const gaps = async (k: number) => { const refused = Array.from({ length: k }, (_, i) => 3 * i + 1), seen = (await asked(on(...refused), times(2 * k))).split(" ").map(x => Number(x.slice(2))); return Array.from({ length: k }, (_, i) => seen[3 * i + 2] - seen[3 * i + 1]); };
    const slower = await gaps(9); check("   each time it begins to refuse again half as often, then a quarter less, down to once in two seconds", slower.join() === "250,500,1000,1250,1562.5,1953.125,2000,2000,2000", slower);
    const long = await asked(on(1, 2, 3), times(3)); check("   refusing the same question again is no new beginning", long === "q@0 q@1000 q@3000 q@7000 q@7250 q@7500", long);
    const late = await asked(n => (n === 1 ? [500] : n === 2 || n === 3 ? [100, busy()] : [0]), async ask => { await Promise.all([ask("slow"), ask("q")]); await ask("q"); await ask("q"); }); check("   nor is what was asked before it refused, and answered after, a sign that it is over", late === "slow@0 q@0 q@1100 q@3200 q@3450 q@3700", late);
    const same = await asked(n => (n === 1 ? [500] : n === 2 || n === 3 ? [0, busy()] : [0]), async ask => { await Promise.all([ask("slow"), ask("q")]); await ask("q"); await ask("q"); }); check("   nor at the same moment", same === "slow@0 q@0 q@1000 q@3000 q@3250 q@3500", same);
    for (const [after, wait] of [["30", 30_000], ["600", 60_000], ["soon", 0]] as const) { const all = await asked(n => [0, n === 1 ? busy(after) : undefined], async (ask, later) => { const x = ask("q"); await later(10); await Promise.all([x, ask("another")]); }); check(`   told to stay away for "${after}", it is left alone by every question for ${wait / 1000} s`, all === (wait ? `q@0 another@${wait} q@${wait + 250}` : "q@0 another@10 q@1000"), all); }
}

// ---- where a contract began ------------------------------------------------------------------------------------------------------------------------------
const began = (at: number, keeps = 0, oldest = 0) => node({ eth_getCode: (_: string, n: string) => (Number(n) < keeps ? new Error("missing trie node") : Number(n) >= at ? "0x60" : "0x"), eth_getBlockByNumber: (n: string) => (Number(n) < oldest ? new Error("no such block here") : { number: n, hash: "0xh", timestamp: "0x1" }) });
for (const at of [0, 1, 2, 500, 999, 1000]) check(`a contract made in block ${at} is found there`, await began(at).deployedAt("0xc", 1000) === at, await began(at).deployedAt("0xc", 1000));
const newest = began(0); check("   with no question of a block before the first", await newest.deployedAt("0xc", 0) === 0 && !newest.asked.some(x => String(x[1][1]).includes("-")), newest.asked);
check("   in few questions", (x => x.asked.length)(await (async () => { const x = began(500); await x.deployedAt("0xc", 1000); return x; })()) <= 12);
await is("   and one that is not there is refused", () => began(2000).deployedAt("0xc", 1000), "request-invalid: there is no contract at 0xc (node.example)");
check("where the old state is gone and every block is kept, its history is read from the first", await began(5, 900).deployedAt("0xc", 1000) === 0);
await is("   where the blocks are gone too, it is refused, and told what would do", () => began(5, 900, 800).deployedAt("0xc", 1000), "period-unavailable: node.example keeps no blocks before 800, nor the state to tell when 0xc was deployed: read its history with an archive endpoint");
await is("   and an endpoint that fails is not one that keeps no state", () => { const x = node({ eth_getCode: (_: string, n: string) => (Number(n) === 1000 ? "0x60" : new Error("internal error")) }); return x.deployedAt("0xc", 1000); }, /^endpoint-failed: .*internal error/);

// ---- how much is asked for at once -----------------------------------------------------------------------------------------------------------------------------
/** The sizes that are asked for, one after another, of an endpoint that takes as many blocks at `at` as `takes` says: "62x16" is sixteen of 62. */
const sizes = async (to: number, span: number | undefined, takes: (at: number) => number, refusal: (most: number) => string = () => "query returned too many results") => {
    const runs: [number, number][] = [], got: number[] = []; await logsIn(async (from, end) => { const n = end - from + 1, last = runs.at(-1); if (last?.[0] === n) last[1]++; else runs.push([n, 1]); if (n > takes(from)) throw new Error(refusal(takes(from))); got.push(from, end); return []; }, 0, to, span);
    const whole = got[0] === 0 && got.at(-1) === to && got.every((x, i) => i % 2 === 0 || i === got.length - 1 || got[i + 1] === x + 1); return `${runs.map(([n, k]) => (k > 1 ? `${n}x${k}` : n)).join(" ")}${whole ? "" : " WITH A GAP"}`;
};
for (const [what, got, want] of [
    ["too many at once: half, and after sixteen good ones twice that again; where that was too soon, after twice as many", await sizes(62 * 112 - 1, 1000, () => 100), "1000 500 250 125 62x16 124 62x32 124 62x64"],
    ["once it goes it goes on growing, up to what was asked first and no further", await sizes(62 * 16 * 31 + 2000 - 1, 1000, at => (at === 0 ? 100 : 5000)), "1000 500 250 125 62x16 124x16 248x16 496x16 992x16 1000x2"],
    ["a crowded stretch that comes later is no sign that it was too soon", await sizes(8 * 16 + 16 * 2 + 8 * 34 - 1, 16, at => (at === 0 || (at >= 160 && at < 168) ? 8 : 16)), "16 8x16 16x3 8x16 16x9"],
    ["where it says how many it takes that is what is asked, and no more is tried", await sizes(99, undefined, () => 10, most => `block range is limited to ${most} blocks`), "100 10x10"],
    ["one block is asked for before it is given up", await sizes(3, undefined, () => 1), "4 2 1x4"],
] as const) check(what, got === want, got);
check("the number it says is of blocks, less than was asked, and no small one", statedRange(new Error("range limited to 10 blocks"), 11) === 10 && statedRange(new Error("range limited to 10 blocks"), 10) === undefined && statedRange(new Error("range limited to 9 blocks"), 100) === undefined && statedRange(new Error("range of 1,000 blocks, or 2k with a plan"), 5000) === 1000);
const from_ = (message: string, cause?: string) => new AdapterError("endpoint-failed", message, ...(cause ? [{ cause: new Error(cause) }] as never[] : []) as never[]);
check("what an endpoint is called is no part of what it said", !isRangeRefusal(from_("range-limit.example: method not found", "method not found")) && isRangeRefusal(from_("node.example: block range too large", "block range too large")) && isRangeRefusal(from_("block range too large")), [isRangeRefusal(from_("range-limit.example: method not found", "method not found")), isRangeRefusal(from_("block range too large"))]);

// ---- which blocks a period is of ---------------------------------------------------------------------------------------------------------------------------
const START = Date.parse("2026-12-01T00:00:00Z") / 1000, at = (s: number) => new Date((START + s) * 1000).toISOString().replace(".000Z", "Z");
/** A block every ten seconds, of which those before `oldest` are gone, and the latest is final but for the last twenty. */
const every10 = (latest: number, oldest = 0, over: (n: number | "finalized") => unknown = () => undefined): BlockSource => ({ getBlockNumber: async () => latest, getBlock: async (n: number | "finalized") => { const o = over(n); if (o instanceof Error) throw o; if (o !== undefined) return o as never; const k = n === "finalized" ? latest - 20 : n; return k < oldest || k > latest ? null : { number: k, hash: `0x${k}`, timestamp: BigInt(START + k * 10) } as never; } }) as BlockSource;
const span = (from: number, until: number, chain: BlockSource) => blocksFor({ period: { from: at(from), until: at(until) } } as ReadRequest, chain);
waited.length = 0; const whole = await span(100, 200, every10(1000)); check("a period's blocks are those made in it, and all of them final say nothing of it", whole.first === 10 && whole.last === 19 && JSON.stringify(whole.covered) === JSON.stringify({ from: at(100), until: at(200), first: "10", last: "19" }), whole);
check("   nothing is waited for, where nothing is missing", !waited.some(w => w >= 1000), waited);
const single = await span(9990, 10005, every10(1000)); check("   one of a single block is asked the same", single.first === 999 && single.last === 1000 && (await span(10000, 10005, every10(1000))).covered.final === at(9800), single);
const first = await span(-500, 200, every10(1000)); check("   one from before there was a network is covered whole, where every block is kept", first.covered.from === at(-500) && first.first === 0 && (await span(-500, 200, every10(1000, 1))).covered.from === at(10), first);
const fresh = await span(9000, 20000, every10(1000)); check("one that reaches the newest says up to where they are final", fresh.last === 1000 && fresh.covered.final === at(9800), fresh);
const none = await span(20000, 30000, every10(1000)); check("   and one that is still to come holds no block, and says nothing", none.first > none.last && !("final" in none.covered), none);
for (const oldest of [1, 2, 37, 999, 1000]) check(`the earliest block that is kept is found: ${oldest}`, await earliestBlock(every10(1000, oldest), 1000) === oldest, await earliestBlock(every10(1000, oldest), 1000));
check("   the first, where every one is", await earliestBlock(every10(1000), 1000) === 0);
await is("   and where none is, the endpoint is no use", () => earliestBlock(every10(1000, 5000), 1000), "endpoint-failed: the endpoint answers for no block, not even its latest");
let tries = 0; check("   one that fails once is asked again before it counts as gone", await earliestBlock(every10(1000, 0, n => (n === 0 && tries++ === 0 ? new Error("odd") : undefined)), 1000) === 0 && tries === 2, tries);
let gone = 0; await earliestBlock(every10(1000, 0, n => { if (n === 0) { gone++; return new Error("odd"); } return undefined; }), 1000); check("   and no more often than that", gone === 2, gone);
const late = await span(100, 9000, every10(1000, 500)); check("a period from before that is covered from that block on, and says so", late.first === 500 && late.covered.from === at(5000), late);
const after = await span(6000, 9000, every10(1000, 500)); check("   one from after it is covered whole", after.covered.from === at(6000) && after.first === 600, after);
let asks = 0; waited.length = 0; const lagging = await span(9000, 20000, every10(1000, 0, n => (n === 1000 && ++asks <= 3 ? null : undefined)));
check("a node a moment behind the one that named its latest block is asked again, after one second, two and four", lagging.last === 1000 && asks === 4 && waited.filter(w => w).join() === "1000,2000,4000", [asks, waited]);
await is("   for that long, and no longer", () => span(9000, 20000, every10(1000, 0, n => (n === 1000 ? null : undefined))), /^endpoint-failed: the endpoint has no block 1000/);
const gap = every10(1000, 0, n => (typeof n === "number" && n > 3 && n < 997 ? null : undefined)); waited.length = 0; await is("a block that is missing in the middle is refused, and not passed over", () => span(100, 9000, gap), /^endpoint-failed: the endpoint has no block \d+, though it has those on both sides of it$/); check("   at once", !waited.some(w => w >= 1000), waited);
const clockOf = (own: number, next: number) => ({ timeOf: async (n: number) => at(n === 7 ? own : n === 8 ? next : 9999) }); check("a read that ends at a block covers to the next one's time; or to the second after, where the two share one", await endOf(clockOf(70, 80), 7) === at(80) && await endOf(clockOf(70, 70), 7) === at(71));

// ---- a contract wallet's word --------------------------------------------------------------------------------------------------------------------------------
const g = { version: "read-grant/0", id: "urn:uuid:1", family: "view", method: "m", account: "eip155:1:0x00000000000000000000000000000000000000a1", from: at(0), revocable: "none", issued_by: "x", issued_at: at(0) } as Grant;
for (const [bytes, padded] of [[65, 96], [64, 64], [1, 32]]) {
    const signature = "0x" + "ab".repeat(bytes), calls: { to: string; data: string }[] = [], word = (n: number) => n.toString(16).padStart(64, "0"), hash = "cd".repeat(32); let of = "";
    await checkStatement({ ...g, statement: signature }, { verifyMessage: () => { throw new Error("no such signature"); }, hashMessage: t => { of = t; return `0x${hash}`; }, call: async c => { calls.push(c); return "0x1626ba7e" + "0".repeat(56); } });
    check(`a contract wallet is asked whether it signed: ${bytes} bytes, as a contract reads them`, calls.length === 1 && calls[0].to === "0x00000000000000000000000000000000000000a1" && of === statementText(g) && calls[0].data === `0x1626ba7e${hash}${word(64)}${word(bytes)}${"ab".repeat(bytes)}${"00".repeat(padded - bytes)}`, calls);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
