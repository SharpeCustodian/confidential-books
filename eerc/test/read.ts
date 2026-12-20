/* Reading an owner's movements (src/read.ts) from a contract made up here, whose answers are known: several movements in one block, and a
   balance whose two ciphertexts do not hold the same.   npx tsx test/read.ts */
import { ZeroHash, toBeHex } from "ethers";
import { Evm } from "../../core/endpoint.js";
import { ONE_AND_TOTAL } from "../../core/spec.js";
import { EERC, readOwner, tellsFrom, type Opens, type Token } from "../src/read.js";

let pass = 0, fail = 0;
const is = (what: string, got: unknown, want: unknown) => { const ok = JSON.stringify(got) === JSON.stringify(want); console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${JSON.stringify(got)}, where ${JSON.stringify(want)} was due`}`); ok ? pass++ : fail++; };

const TOKEN = "0x" + "c1".repeat(20), ME = "0x" + "a1".repeat(20), hex = (n: number) => `0x${n.toString(16)}`;
const token: Token = { address: TOKEN, network: "eip155:1", asset: `eip155:1/eerc:${TOKEN}`, decimals: 2, registrar: TOKEN, tokenId: 0n, only: true };
// 600 and 400 come in at block 11, 100 leaves at block 12: what each amount is, the contract says in public
const at: [number, string, bigint][] = [[11, "Deposit", 60000n], [11, "Deposit", 40000n], [12, "Withdraw", 10000n]], zeros = Array(7).fill(0n);
const logs = at.map(([block, name, amount], i) => ({ address: TOKEN, blockNumber: hex(block), logIndex: hex(i), transactionHash: toBeHex(i + 1, 32), ...EERC.encodeEventLog(name, name === "Deposit" ? [ME, amount, 0n, 0n] : [ME, amount, 0n, zeros, ME]) }));
const stored = EERC.encodeFunctionResult("balanceOfStandalone", [[[0n, 1n], [0n, 1n]], 0n, [], zeros, 0n]), node = new Evm("https://one.example", async (method, params) =>
    method === "eth_getLogs" ? logs.filter(l => Number(l.blockNumber) >= Number((params[0] as { fromBlock: string }).fromBlock) && Number(l.blockNumber) <= Number((params[0] as { toBlock: string }).toBlock))
        : method === "eth_getBlockByNumber" ? { number: params[0], hash: ZeroHash, timestamp: hex(1_796_083_200 + Number(params[0])) } : stored);
/** The balances, as the key opens them: in all, and where the ElGamal ciphertext does not hold it (`not`). */
const opens = (held: Record<number, bigint>, not: number[] = []): Opens => ({ product: () => [0n, 1n], why: "does not open", held: block => ({ total: held[Math.max(...Object.keys(held).map(Number).filter(b => b <= block))], pcts: true, elgamal: !not.includes(block) }) });
const read = async (o: Opens) => { const r = await readOwner({ endpoints: [node, node], token, owner: ME, opens: o, first: 10, last: 20, grant: "g" }); return [String(r.opening), String(r.closing), r.held, ...r.movements.map(m => `${m.movement} ${m.amount} [${m.balance_after}] ${m.checks}`)]; };
const sound = { 9: 0n, 11: 100000n, 12: 90000n }, DOES_NOT = "COULD NOT CONFIRM: the balance's ElGamal ciphertext does not hold the balance its PCTs give";

is("two in one block, confirmed together, and one alone", await read(opens(sound)), ["0", "90000", true, `public to private 600.00 [600.00] ${ONE_AND_TOTAL}`, `public to private 400.00 [1000.00] ${ONE_AND_TOTAL}`, "private to public -100.00 [900.00] two reads agree (one source)"]);
is("where the balance after them is held in one ciphertext and not in the other, neither of the two is confirmed, nor the one after", await read(opens(sound, [11])), ["0", "90000", true, `public to private 600.00 [600.00] ${DOES_NOT}`, `public to private 400.00 [1000.00] ${DOES_NOT}`, `private to public -100.00 [900.00] ${DOES_NOT}`]);
is("   and at an end of the period, the balance there", [(await read(opens(sound, [20])))[2], (await read(opens(sound, [9])))[2]], [false, false]);
is("where the balance moved by something else", (await read(opens({ ...sound, 11: 100001n, 12: 90001n }))).slice(3), ["600.00 [600.00]", "400.00 [1000.00]"].map(x => `public to private ${x} COULD NOT CONFIRM: the balance moved 1000.01 across block 11; the block's movements add up to 1000.00`).concat("private to public -100.00 [900.00] two reads agree (one source)"));

const row = (time: number, read = false) => ({ time, m: read ? ({} as never) : null });
is("an auditor's books begin after what it could not read, in the very second it was named too", [tellsFrom([], 100, 150), tellsFrom([row(120), row(130, true)], 100, 150), tellsFrom([row(150)], 100, 150), tellsFrom([row(151)], 100, 150), tellsFrom([row(90)], 100, 150)], [100, 121, 151, 100, 100]);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
