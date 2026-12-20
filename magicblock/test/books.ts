/* The books from a watch, with no network: made-up inputs for every way a step can pair (test values, not a run), and
   a saved run's watch.json replayed (the shape the first devnet run kept):  tsx test/books.ts [runs/<run>/watch.json] */
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { books, type Watched } from "../src/read.js";
import type { Grant } from "../../core/spec.js";

let pass = 0, fail = 0;
const check = (ok: boolean, what: string, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${detail}`}`); ok ? pass++ : fail++; };
const grant = { id: "urn:uuid:test-magicblock" } as Grant, M = 1_000_000n, t = (s: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, s)).toISOString();
const own = "Own1111111111111111111111111111111111111111", W: Watched = {
    grant, network: "solana:test", mint: new PublicKey("EHhiamUZt5gcKVbUXzand6vqQGmS7KhQFqL7WvN62ZjS"), decimals: 6, owner: new PublicKey("EU8b8KvxyDTYnkWKB3yCTChFrFRm68pqXp3oG1Z27JNg"),
    from: { slot: 100 },
    steps: [
        { slot: 110, time: t(5), before: 1000n * M, after: 980n * M },   // to an outsider: nothing else to read
        { slot: 120, time: t(10), before: 980n * M, after: 930n * M },   // to the company's other account, which named the reader
        { slot: 130, time: t(20), before: 930n * M, after: 900n * M },   // out to Solana: the transfer to MagicBlock and the vault
        { slot: 140, time: t(40), before: 900n * M, after: 1000n * M },  // in from Solana: the vault only
        { slot: 150, time: t(50), before: 1000n * M, after: 993n * M },  // two moves inside one poll: matches nothing single
    ],
    seen: [
        { signature: "own-pay", slot: 118, time: t(9), amount: -50n * M, otherAccount: "Ata2", otherOwner: own },
        { signature: "to-magicblock", slot: 129, time: t(19), amount: -30n * M, otherAccount: "Shuttle" },
        { signature: "after-the-watch", slot: 200, time: t(90), amount: -1n * M, otherAccount: "Ata2", otherOwner: own },
    ],
    vault: [
        { signature: "sol-out", slot: 9001, time: t(21), privateSide: -30n * M },
        { signature: "sol-in", slot: 9002, time: t(41), privateSide: 100n * M },
    ],
    names: { [own]: "treasury" },
};
const r = books(W), m = r, by = (tx: string) => r.find(x => x.transaction === tx);
check(!r.some(x => x.movement === "opening"), "no opening record: the read's balances carry the opening");
check(m[0].movement === "paid" && m[0].checks.startsWith("ONE READ ONLY: the private network shows the reader only the balance step") && m[0].party === "hidden",
    "a step nothing else confirms: one read, its reason, the counterparty hidden", JSON.stringify(m[0]));
check(m[1].party === "treasury" && m[1].checks === "two reads agree (one source)", "a transfer the reader sees in full: two reads, both from the private network", JSON.stringify(m[1]));
check(m[2].movement === "private to public" && m[2].reads.length === 3 && m[2].checks === "two reads agree", "out to Solana: step, transfer and vault; two sources", JSON.stringify(m[2]));
check(m[3].movement === "public to private" && m[3].checks === "two reads agree", "in from Solana: step and vault", JSON.stringify(m[3]));
check(m[4].checks.startsWith("ONE READ ONLY: ") && m[4].amount === "-7.000000", "a merged step is booked as one read, never split by guess", JSON.stringify(m[4]));
check(by("after-the-watch")?.checks.startsWith("NOT SEEN") === true, "a transfer no step accounts for is named, not dropped");
const steps = m.filter(x => x.balance_after !== "-").reduce((a, x) => a + BigInt(Math.round(Number(x.amount) * 1e6)), 0n);
check(1000n * M + steps === 993n * M, "opening + steps = the last balance");

const file = process.argv[2];
if (file) {
    const j = JSON.parse(readFileSync(file, "utf8")), big = (x: string) => BigInt(x);
    const rows = books({ grant, network: j.network, mint: new PublicKey(j.mint), decimals: j.decimals, owner: new PublicKey(j.owner), names: j.names,
        from: { slot: j.opening.slot }, steps: j.steps.map((s: any) => ({ ...s, before: big(s.before), after: big(s.after) })),
        seen: j.seen.map((s: any) => ({ ...s, amount: big(s.amount) })), vault: j.vault.map((v: any) => ({ ...v, privateSide: big(v.privateSide) })) });
    for (const x of rows) console.log(`  ${x.movement.padEnd(18)} ${x.amount.padStart(12)} ${x.balance_after.padStart(12)}  ${x.checks}`);
    check(!rows.some(x => x.checks.startsWith("NOT SEEN") || x.checks.startsWith("TWO READS DISAGREE")), `the saved run ${file} rebuilds with every read accounted for`);
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
