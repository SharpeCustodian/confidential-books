/* The reader against the stub world (test/world.ts), for what the devnet month cannot make happen: one transfer that pays several,
   or pays privately and in public at once; a payment whose fee another paid; a transaction Solana gives no time for; money inside a
   Custom Ring; a deposit with several entries; SOL, with the tree's fee and a new nullifier account's rent beside it. Each is a
   finding of the audit's second review (.review/audit/peer-findings-rings.md), and fails on the reader as it was reviewed.
       npx tsx test/offline.ts          (ADAPTER=<a copy of this folder> to run it on another reader) */
import { World, b58, party, read } from "./world.js";
const unbase58 = (x: string) => { const B = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; let n = 0n; for (const c of x) n = n * 58n + BigInt(B.indexOf(c)); const o: number[] = []; while (n > 0n) { o.unshift(Number(n % 256n)); n /= 256n; } for (const c of x) { if (c !== "1") break; o.unshift(0); } return Uint8Array.from(o); };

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
{   // R-1: public SOL the account itself sent in the same transaction as a private payment is not paid out of the private balance
    const w = await new World().ready(), A = party("A"), B = party("B"), X = party("X");
    w.deposit(A, 7_000_000_000n, { signers: [A.address], change: { [A.address]: -7_000_000_000, pool: 7_000_000_000 } });
    await w.transfer(A, [[B, 1_000_000_000n]], { signers: [A.address], change: { [A.address]: -300_005_000, tree: 5000, [X.address]: 300_000_000 }, transfers: [[A.address, "tree", 5000], [A.address, X.address, 300_000_000]] });
    const a = (await read(w, A)).answer;
    check("R-1: the account's own public payment beside a private one is not booked from the private balance", same(books(a), [["public to private", "", SOL(7e9)], ["paid", B.address, SOL(-1e9)]]) && a.balances?.[0]?.closing === SOL(6e9) && !(a.problems ?? []).length,
        () => [books(a), a.balances, a.problems, a.error]);
}
{   // R-2, R-3: the registry's history, served as the SDK lays a record out, with the transactions that changed it
    const { ShieldedAddress } = await import("../node_modules/@heliuslabs/spr/dist/keypair/shielded.js");
    const { internalUserRecordPda } = await import("../node_modules/@heliuslabs/spr/dist/wallet/registry.js");
    const REGISTRY = "regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ";
    const scene = async (how: "stranger" | "back" | "back-unseen") => {
        const w = await new World().ready(), A = party("A"), D = party("D"), NEW = party("new");
        const a = A.kp.shieldedAddress(), newKey = NEW.kp.shieldedAddress().viewingPublicKey as { toBytes(): Uint8Array }, ownKey = a.viewingPublicKey as unknown as { toBytes(): Uint8Array };
        const rotated = ShieldedAddress.fromPublicKeys(a.signingPublicKey as never, a.nullifierPublicKey as never, newKey as never);
        const pda = await internalUserRecordPda(A.address as never) as unknown as { address: string; bump: number }, record = String(pda.address), bump = Number(pda.bump);
        await w.transfer(D, [[A, 1_000_000_000n]], { signers: [D.address] }, { holds: 9_000_000_000n });
        const strangerAt = w.now + 20;
        await w.transfer(D, [[A, 2_000_000_000n]], { signers: [D.address] }, { holds: 9_000_000_000n });
        const updateAt = w.now + 30;
        await w.transfer(D, [[{ ...A, shielded: rotated } as never, 50_000_000_000n]], { signers: [D.address] }, { holds: 90_000_000_000n });
        const backAt = w.now + 30;
        await w.transfer(D, [[A, 4_000_000_000n]], { signers: [D.address] }, { holds: 9_000_000_000n });
        const body = (view: Uint8Array) => Buffer.concat([Buffer.from([1]), Buffer.from(unbase58(A.address)), Buffer.from([bump]), Buffer.from(a.nullifierPublicKey as never), Buffer.from(view), Buffer.from([1])]);
        const account = (view: Uint8Array) => ({ context: { slot: 1 }, value: { lamports: 1586880, data: [body(view).toString("base64"), "base64"], owner: REGISTRY, executable: false, rentEpoch: 0, space: body(view).length } });
        const tx = (programId: string, data: Uint8Array, err: unknown = null) => ({ slot: 5, blockTime: null, meta: { err, fee: 5000, preBalances: [], postBalances: [], innerInstructions: [] },
            transaction: { message: { accountKeys: [], instructions: [{ programId, accounts: [record], data: b58(data) }] } } });
        const key = (k: { toBytes(): Uint8Array }) => Buffer.concat([Buffer.from([7]), Buffer.from(k.toBytes())]);
        const lie = (m: string, x: unknown, p: unknown[]) => {
            if (m === "getAccountInfo" && p[0] === record) return account((how === "stranger" ? newKey : ownKey).toBytes());
            if (m === "getSignaturesForAddress") return [
                ...(how === "back" ? [{ signature: "BACK", err: null, blockTime: backAt }] : []),
                { signature: "UPDATE", err: null, blockTime: updateAt },
                ...(how === "stranger" ? [{ signature: "STRANGER", err: null, blockTime: strangerAt }, { signature: "FAILED", err: { InstructionError: [0, "Custom"] }, blockTime: strangerAt - 5 }] : [])];
            if (m === "getTransaction" && p[0] === "UPDATE") return tx(REGISTRY, key(newKey));
            if (m === "getTransaction" && p[0] === "BACK") return tx(REGISTRY, key(ownKey));
            if (m === "getTransaction" && p[0] === "STRANGER") return tx("Stranger1111111111111111111111111111111111", crypto.getRandomValues(new Uint8Array(40)));
            if (m === "getTransaction" && p[0] === "FAILED") return tx(REGISTRY, crypto.getRandomValues(new Uint8Array(40)), { InstructionError: [0, "Custom"] });
            return x;
        };
        return { answer: (await read(w, A, { lie: lie as never })).answer, D, updateAt };
    };
    let r = await scene("stranger");
    check("R-2: a stranger's transaction naming the record, and a failed one, do not move where the read stops", same(books(r.answer), [["received", r.D.address, SOL(1e9)], ["received", r.D.address, SOL(2e9)]])
        && r.answer.covered?.until === new Date(r.updateAt * 1000).toISOString().slice(0, 19) + "Z", () => [books(r.answer), r.answer.covered, r.answer.problems, r.answer.error]);
    r = await scene("back");
    check("R-3: a key replaced and put back: what was paid to the other key in between is named as not read", (r.answer.problems ?? []).some((p: string) => /registry held another viewing key/.test(p))
        && same(books(r.answer), [["received", r.D.address, SOL(1e9)], ["received", r.D.address, SOL(2e9)], ["received", r.D.address, SOL(4e9)]]), () => [books(r.answer), r.answer.problems, r.answer.error]);
    r = await scene("back-unseen");
    check("R-3: the seed's key there again, and the change back not found: said, not taken as never replaced", (r.answer.problems ?? []).some((p: string) => /another viewing key|not known/.test(p)), () => [books(r.answer), r.answer.problems, r.answer.error]);
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
