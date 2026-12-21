/* The reader against the stub world (test/world.ts), for what the devnet month cannot make happen: one transfer that pays several,
   or pays privately and in public at once; a payment whose fee another paid; a transaction Solana gives no time for; money inside a
   Custom Ring; a deposit with several entries; SOL, with the tree's fee and a new nullifier account's rent beside it. Each is a
   finding of the audit's second review (.review/audit/peer-findings-rings.md), and fails on the reader as it was reviewed.
       npx tsx test/offline.ts          (ADAPTER=<a copy of this folder> to run it on another reader) */
import { World, party, read } from "./world.js";

let failed = 0;
const check = (name: string, ok: boolean, detail: () => unknown) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${JSON.stringify(detail())}`}`); if (!ok) failed++; };
type M = { movement: string; party: string; amount: string; checks: string; visibility: string };
const books = (a: { movements?: M[] }) => (a.movements ?? []).map(m => [m.movement, m.party, m.amount]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const SOL = (n: number) => (n / 1e9).toFixed(9);

{   // P-R1, P-R2: one transfer paying two privately; one paying privately and in public at once
    const w = await new World().ready(), A = party("A"), B = party("B"), C = party("C");
    w.deposit(A, 10_000_000_000n, { signers: [A.address], change: { [A.address]: -10_000_000_000, pool: 10_000_000_000 } });
    await w.transfer(A, [[B, 1_000_000_000n], [C, 500_000_000n]], { signers: [A.address], change: { [A.address]: -5000, tree: 5000 } });
    await w.transfer(A, [[B, 2_000_000_000n]], { signers: [A.address], change: { [A.address]: -5000, tree: 5000, pool: -250_000_000, [C.address]: 250_000_000 } }, { withdraw: [250_000_000n, C.address] });
    const a = (await read(w, A)).answer;
    check("P-R1, P-R2: a payment to each recipient, private or public, and none to the first for the sum", same(books(a), [["public to private", "", SOL(10e9)],
        ["paid", B.address, SOL(-1e9)], ["paid", C.address, SOL(-0.5e9)], ["paid", B.address, SOL(-2e9)], ["paid", C.address, SOL(-0.25e9)]]) && !(a.problems ?? []).length, () => [books(a), a.problems, a.error]);
    check("P-R1, P-R2: each of several payments confirmed by the total they come to; the public one is public", (a.movements ?? []).slice(1).every((m: M) => m.checks === "one read, and the total agrees")
        && same((a.movements ?? []).map((m: M) => m.visibility), ["public", "private", "private", "private", "public"]), () => (a.movements ?? []).map((m: M) => [m.visibility, m.checks]));
}
{   // P-R3: whoever paid the fee, the payer is the sender
    const w = await new World().ready(), A = party("A"), D = party("D"), R = party("RELAYER");
    for (const [n, signers] of [[1, [D.address]], [2, [R.address, D.address]], [3, [R.address]], [4, [A.address, D.address]], [5, [A.address]]] as const)
        await w.transfer(D, [[A, BigInt(n) * 1_000_000_000n]], { signers: [...signers] }, { holds: 9_000_000_000n });
    const a = (await read(w, A)).answer;
    check("P-R3: the sender is the payer, not who paid the fee", same((a.movements ?? []).map((m: M) => m.party), [D.address, D.address, D.address, D.address, D.address]), () => [books(a), a.error]);
}
{   // P-R4: a transaction Solana gives no time for, whose block does; and one whose block does not either
    const A = party("A"), D = party("D");
    let w = await new World().ready();
    await w.transfer(D, [[A, 1_000_000_000n]], { signers: [D.address] }, { holds: 9_000_000_000n });
    const from = new Date((w.now + 30) * 1000).toISOString().slice(0, 19) + "Z";
    await w.transfer(D, [[A, 7_000_000_000n]], { signers: [D.address], blockTime: null }, { holds: 9_000_000_000n });
    await w.transfer(D, [[A, 2_000_000_000n]], { signers: [D.address] }, { holds: 9_000_000_000n });
    let a = (await read(w, A, { from })).answer;
    check("P-R4: no time in the transaction: its block's time, and the payment in its period", same(books(a), [["received", D.address, SOL(7e9)], ["received", D.address, SOL(2e9)]]) && a.balances?.[0]?.opening === SOL(1e9), () => [books(a), a.balances, a.error]);
    w = await new World().ready();
    await w.transfer(D, [[A, 7_000_000_000n]], { signers: [D.address], blockTime: null, noBlockTime: true }, { holds: 9_000_000_000n });
    a = (await read(w, A)).answer;
    check("P-R4: no time anywhere: the read fails, and puts no payment in 1970", a.error?.code === "endpoint-failed", () => [books(a), a.balances, a.error]);
}
{   // P-R5: money a stranger deposited for the account inside a Custom Ring
    const w = await new World().ready(), A = party("A"), D = party("D");
    w.deposit(A, 5_000_000_000n, { signers: [A.address], change: { [A.address]: -5_000_000_000, pool: 5_000_000_000 } });
    w.deposit(A, 3_000_000_000n, { signers: [D.address], change: { [D.address]: -3_000_000_000, pool: 3_000_000_000 } }, { ring: "Vote111111111111111111111111111111111111111" });
    const a = (await read(w, A)).answer, problems: string[] = a.problems ?? [];
    check("P-R5: a deposit inside a Custom Ring is not booked to the Default Ring, and is named", same(books(a), [["public to private", "", SOL(5e9)]]) && problems.length === 1 && /Custom Ring/.test(problems[0]) && a.balances?.[0]?.closing === SOL(5e9), () => [books(a), problems, a.error]);
}
{   // P-R6: one deposit with several entries
    const w = await new World().ready(), A = party("A"), B = party("B"), D = party("D");
    w.depositBatch([{ to: A, amount: 1_000_000_000n }, { to: B, amount: 2_000_000_000n }], { signers: [D.address], change: { [D.address]: -3_000_000_000, pool: 3_000_000_000 } });
    w.depositBatch([{ to: A, amount: 2_000_000_000n }, { to: A, amount: 2_000_000_000n }], { signers: [A.address], change: { [A.address]: -4_000_000_000, pool: 4_000_000_000 } });
    const a = (await read(w, A)).answer;
    check("P-R6: a batch deposit: the account's part, held against what the payer paid less the entries for others", same(books(a), [["received", D.address, SOL(1e9)], ["public to private", "", SOL(4e9)]])
        && (a.movements ?? []).every((m: M) => m.checks.startsWith("two reads agree")) && !(a.problems ?? []).length, () => [(a.movements ?? []).map((m: M) => [m.movement, m.amount, m.checks]), a.problems, a.error]);
}
{   // P-R8, P-R10: SOL taken back and paid to another's public account, with the tree's fee and a nullifier account's rent beside it
    const w = await new World().ready(), A = party("A"), C = party("C");
    w.deposit(A, 10_000_000_000n, { signers: [A.address], change: { [A.address]: -10_000_000_000, pool: 10_000_000_000 } });
    await w.transfer(A, [], { signers: [A.address], change: { [A.address]: 1_000_000_000 - 5000, tree: 5000 - 357_925, nullifierPda: 357_925, pool: -1_000_000_000 },
        transfers: [["pool", A.address, 1_000_000_000], [A.address, "tree", 5000]] }, { withdraw: [1_000_000_000n, A.address] });
    await w.transfer(A, [], { signers: [A.address], change: { [A.address]: -5000, nullifierPda: 357_925, tree: 5000 - 357_925, pool: -2_000_000_000, [C.address]: 2_000_000_000 },
        transfers: [["pool", C.address, 2_000_000_000], [A.address, "tree", 5000]] }, { withdraw: [2_000_000_000n, C.address] });
    const a = (await read(w, A, { fees: true })).answer;
    check("P-R8: SOL withdrawals agree, and are paid to whom the pool paid", same(books(a), [["public to private", "", SOL(10e9)], ["private to public", "", SOL(-1e9)], ["paid", C.address, SOL(-2e9)]])
        && (a.movements ?? []).every((m: M) => m.checks.startsWith("two reads agree")), () => [(a.movements ?? []).map((m: M) => [m.movement, m.party, m.amount, m.checks]), a.error]);
    check("P-R10: the fees listed are Solana's and the tree's", same((a.fees ?? []).map((f: { amount: string }) => f.amount), [SOL(5000), SOL(10000), SOL(10000)]), () => [a.fees, a.error]);
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
