/* A note made on chain (src/notes.ts): made here for a key with Hinkal's own cryptography, as an outside action or a deposit
   without a proof makes one, then opened with that key, and by no other. And a small pool of them (src/read.ts), read whole,
   with an event missing, and with a spend no event tells of. No network, and no money.
     npx tsx test/notes.ts */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { ethers } from "ethers";
import { Evm } from "../../core/endpoint.js";
import { topicOf } from "../../core/evm.js";
import { keysFrom, madeOnChain, openNote } from "../src/notes.js";
import { poolOf, readHinkal } from "../src/read.js";

const req = createRequire(import.meta.url), { UserKeys } = req(path.join(path.dirname(req.resolve("@hinkal/common/providers/prepareEthersHinkal")), "..", "common", "src/data-structures/crypto-keys/keys.cjs"));
const key = () => ethers.toBeHex(BigInt(ethers.hexlify(ethers.randomBytes(30)))), [mine, theirs] = [key(), key()], [me, them] = [await keysFrom(mine), await keysFrom(theirs)];
const TOKEN = "0x3600000000000000000000000000000000000000", SHAPE = ["tuple(uint256, address, tuple(uint256, uint256, uint256, uint256, uint256), uint256)", "bytes"];
// the spending key is the owner's own business: any point stands for it here
const SPENDING: [bigint, bigint] = UserKeys.getH0FromRandomization(7n);
const made = (amount: bigint, of: string, h0?: [bigint, bigint]) => {
    const pair = UserKeys.getRandomizedStealthPair(UserKeys.findCorrectRandomization(BigInt(ethers.hexlify(ethers.randomBytes(30))), of), of) as { H0: [bigint, bigint]; H1: [bigint, bigint] };
    const H0 = h0 ?? pair.H0, H1 = h0 ? UserKeys.getH1FromH0(h0, of) : pair.H1, stealth = BigInt(UserKeys.getStealthAddress(H0, of, SPENDING));
    const encryptedOutput = ethers.AbiCoder.defaultAbiCoder().encode(SHAPE, [[amount, TOKEN, [...H0, ...H1, stealth], 1_797_000_000n], "0x"]);
    return { encryptedOutput, index: -5n, commitment: BigInt(madeOnChain(encryptedOutput, of).note.getCommitment()) };
};
const note = made(1_250_000n, mine), opened = openNote(note, me);
assert.ok(opened && opened.amount === 1_250_000n && opened.token === TOKEN && opened.nullifier > 0n, "the account's note opens with its key, and says what it holds");
assert.equal(openNote(note, them), null, "and with no other");
assert.equal(openNote({ ...note, commitment: note.commitment + 1n }, me), null, "one that is not the commitment the pool recorded is not taken");
assert.equal(openNote(made(0n, mine), me), null, "one that holds nothing is none");
assert.equal(openNote(made(5n, mine, [0n, 1n]), me), null, "a pair that answers to every key is no one's");
assert.equal(openNote({ ...note, encryptedOutput: "0x1234" }, me), null, "nor is one that cannot be read");
assert.notEqual(openNote(made(1_250_000n, mine), me)!.nullifier, opened!.nullifier, "two notes of one amount are told apart");

// a pool: Alice deposits 5, someone else's note, an outside action leaves her 2, and she withdraws 2 of the 5
const CHAIN = 5042002, POOL = poolOf(CHAIN), ALICE = "0x00000000000000000000000000000000000000A1", FIRST = 1n << 199n, hex = (n: number) => `0x${n.toString(16)}`, tx = (n: number) => ethers.toBeHex(n, 32);
const EV = new ethers.Interface(["event NewCommitment(uint256 commitment, int256 index, bytes encryptedOutput)", "event Nullified(uint256 nullifier)", "event BlockedUtxosCreated()", "event Transfer(address indexed from, address indexed to, uint256 amount)",
    "function m_index() view returns (uint256)", "function nullifiers(uint256) view returns (bool)", "function decimals() view returns (uint8)"]);
type Raw = { address: string; blockNumber: string; logIndex: string; transactionHash: string; topics: string[]; data: string };
let logIndex = 0;
const log = (block: number, address: string, name: string, args: unknown[], of = block): Raw => ({ address, blockNumber: hex(block), logIndex: hex(logIndex++), transactionHash: tx(of), ...EV.encodeEventLog(name, args) });
const [five, others, two, three, one] = [made(5_000_000n, mine), made(9_000_000n, theirs), made(2_000_000n, mine), made(3_000_000n, mine), made(1_000_000n, mine)], announced = (block: number, n: typeof note, i: bigint, of = block) => log(block, POOL, "NewCommitment", [n.commitment, -(FIRST + i), n.encryptedOutput], of);
const LOGS = [log(10, TOKEN, "Transfer", [ALICE, POOL, 5_000_000n]), announced(10, five, 0n), announced(20, others, 1n), announced(30, two, 2n), log(30, POOL, "BlockedUtxosCreated", []),
    log(40, POOL, "Nullified", [openNote(five, me)!.nullifier]), announced(40, three, 3n), log(40, TOKEN, "Transfer", [POOL, ALICE, 2_000_000n]),
    // two transactions of one block: she takes the 3 out, and after that is paid 1
    log(50, POOL, "Nullified", [openNote(three, me)!.nullifier], 51), log(50, TOKEN, "Transfer", [POOL, ALICE, 3_000_000n], 51), announced(50, one, 4n, 52)];
assert.equal(LOGS[0].topics[1], topicOf(ALICE));
interface Told { without?: number; spent?: (block: string) => boolean; silent?: boolean }
const read = ({ without, spent = () => false, silent }: Told = {}) => {
    const logs = LOGS.filter((_, i) => i !== without), used = new Set([openNote(five, me)!.nullifier, openNote(three, me)!.nullifier]), node = (host: string) => new Evm(`https://${host}`, async (method, params) => {
        const [p, at] = params as [never, string], call = p as { to: string; data: string };
        if (method === "eth_blockNumber") return hex(100);
        if (method === "eth_getCode") return Number(at) >= 5 ? "0x60" : "0x";
        if (method === "eth_getBlockByNumber") return { number: p, hash: tx(Number(p)), timestamp: hex(1_797_000_000 + Number(p)) };
        if (method === "eth_getLogs") { const f = p as { address: string; fromBlock: string; toBlock: string }; return logs.filter(l => l.address === f.address && Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock)); }
        if (method === "eth_getTransactionReceipt") return { from: ethers.ZeroAddress, to: POOL, logs: LOGS.filter(l => l.transactionHash === p), gasUsed: "0x1", effectiveGasPrice: "0x1" };
        const c = EV.parseTransaction(call)!;
        return c.name === "m_index" ? (silent ? "0x" : EV.encodeFunctionResult(c.name, [FIRST + 5n])) : EV.encodeFunctionResult(c.name, [c.name === "decimals" ? 6 : used.has(c.args[0]) || spent(at)]);
    });
    return readHinkal({ grant: "urn:uuid:test", endpoints: [node("one.example"), node("two.example")], chainId: CHAIN, account: ALICE, asset: "a", token: TOKEN, nullifyingKey: mine });
};
const books = await read();
assert.deepEqual(books.movements.map(m => [m.movement, m.party, m.amount, m.balance_after, m.checks]), [["public to private", "", "5.000000", "5.000000", "two reads agree"], ["received", "hidden", "2.000000", "7.000000", "one read, and the total agrees"], ["private to public", "", "-2.000000", "5.000000", "two reads agree"],
    ["private to public", "", "-3.000000", "2.000000", "two reads agree"], ["received", "hidden", "1.000000", "3.000000", "one read, and the total agrees"]], "every movement, each with two reads");
assert.match(books.notes.join(), /^2\.000000 of what the account holds now is in notes Hinkal made blocked/, "and what Hinkal's own app would not count");
for (const [i, what] of [[1, "the pool's first note"], [2, "another's"], [6, "its last"]] as const) await assert.rejects(read({ without: i }), /not all of Hinkal's pool was read.*: 4 notes, and its contract has made 5$/, `a history without ${what} is refused`);
await assert.rejects(read({ without: 5 }), /its contract says that a note of the account's was spent, and no event here does/, "and one without a spend, though only a withdrawal hangs on it");
assert.equal((await read({ spent: at => at === "latest" })).movements.length, 5, "a note spent since the read began is no hole in it");
await assert.rejects(read({ silent: true }), /did not answer m_index/, "a pool that does not say how many notes it has made is not taken as whole");
console.log("15 passed: notes made on chain, and a pool of them");
process.exit(0);
