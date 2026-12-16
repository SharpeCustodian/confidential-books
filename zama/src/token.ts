/* THE BOOKS OF ONE ACCOUNT IN AN ERC-7984 CONFIDENTIAL TOKEN.
 *
 * Every amount is read two ways, and they must agree:
 *   1. the transfer's own amount (the ConfidentialTransfer event's handle, decrypted);
 *   2. the step in the account's encrypted balance between the block before the transfer and its block.
 * Then the closing balance rebuilt from the movements must equal the balance decrypted at the close.
 *
 * ⚠️ AN ERC-7984 PAYMENT THAT CANNOT BE COVERED DOES NOT FAIL: it moves 0 and the transaction succeeds. The books read
 * the amount actually moved, so a silent bounce shows as a payment of 0 (and, with a plan, as a plan line not done).
 *
 * Optional plan: what the company meant to pay and receive ("pay alice 2500.00"). Each movement is matched to a line;
 * anything unmatched, and any line never done, is listed as a problem.
 *
 * Network fees are paid in ETH, never in the token: they are listed for the payments the account sent, unvalued. */
import { Contract, ZeroAddress, ZeroHash, formatEther, type Provider } from "ethers";
import { ERC7984_ABI } from "./abi";
import type { Decrypt } from "./decrypt";
import { amount, csv, iso, units } from "./units";

export type PlanLine = { verb: "pay" | "receive"; who: string; amount: bigint; done: boolean };
/** "pay alice 2500.00" / "receive customer 1234.56", one per line. */
export const planOf = (lines: string[], decimals = 6): PlanLine[] =>
  lines.filter((l) => l.trim() && !l.trim().startsWith("#")).map((l) => {
    const [verb, who, a] = l.trim().split(/\s+/);
    if (verb !== "pay" && verb !== "receive") throw new Error(`plan line must start with pay or receive: ${l}`);
    return { verb, who, amount: amount(a, decimals), done: false };
  });

export type Row = { block: number; time: string; tx: string; movement: "funded" | "paid" | "received"; party: string; amount: bigint; balance?: bigint; matched: string; checks: string };
export type TokenBooksOptions = {
  provider?: Provider;
  /** Address (lower case) -> name, for the party column. */
  names?: Map<string, string>;
  plan?: PlanLine[];
  fromBlock?: number;
  toBlock?: number;
  decimals?: number;
  /** The rail name in the files (FORMAT.md): "zama" by default. */
  rail?: string;
  /** The cash account's name in the journal. */
  cashAccount?: string;
};

export async function tokenBooks(tokenAddress: string, account: string, decrypt: Decrypt, o: TokenBooksOptions & { provider: Provider }) {
  const P = o.provider;
  const token = new Contract(tokenAddress, ERC7984_ABI, P);
  const d = o.decimals ?? 6;
  const u = (x: bigint) => units(x, d);
  const rail = o.rail ?? "zama";
  const plan = o.plan ?? [];
  const names = o.names ?? new Map();
  const me = account.toLowerCase();
  const who = (a: string) => names.get(a.toLowerCase()) ?? a.slice(0, 10);
  const toBlock = o.toBlock ?? (await P.getBlockNumber());
  const fromBlock = o.fromBlock ?? 0;
  const balanceAt = async (block: number) => decrypt(await token.confidentialBalanceOf(account, { blockTag: block }), tokenAddress);

  const outs = await token.queryFilter(token.filters.ConfidentialTransfer(account, null), fromBlock, toBlock);
  const ins = await token.queryFilter(token.filters.ConfidentialTransfer(null, account), fromBlock, toBlock);
  const events = [...outs, ...ins].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index) as any[];

  const rows: Row[] = [];
  const problems: string[] = [];
  const fees: { time: string; tx: string; wei: bigint }[] = [];
  const opening = fromBlock > 0 ? await balanceAt(fromBlock - 1) : 0n;
  if (opening === null) problems.push("COULD NOT decrypt the opening balance");
  let running = opening ?? 0n;
  for (const e of events) {
    const [from, to, handle] = e.args as [string, string, string];
    const out = from.toLowerCase() === me;
    const party = from === ZeroAddress ? "issuer" : who(out ? to : from);
    const read1 = handle === ZeroHash ? 0n : await decrypt(handle, tokenAddress);
    const before = await balanceAt(e.blockNumber - 1);
    const after = await balanceAt(e.blockNumber);
    const read2 = before === null || after === null ? null : out ? before - after : after - before;
    let checks: string;
    if (read1 === null && read2 === null) checks = "COULD NOT decrypt";
    else if (read1 === null || read2 === null) checks = "COULD NOT read both ways";
    else if (read1 !== read2) checks = `TWO READS DISAGREE: transfer ${u(read1)} vs balance step ${u(read2)}`;
    else checks = "two reads agree";
    const a = read1 ?? read2 ?? 0n;
    let matched = "-";
    if (from === ZeroAddress) matched = "funding";
    else if (read1 !== null && a === 0n) matched = "MOVED 0 (a payment that could not be covered)";
    else if (read1 !== null && plan.length) {
      const verb = out ? "pay" : "receive";
      const line = plan.find((p) => !p.done && p.verb === verb && p.who === party && p.amount === a);
      if (line) { line.done = true; matched = `plan: ${verb} ${party}`; }
      else matched = `NOT IN PLAN: ${verb} ${party}`;
    }
    running += out ? -a : a;
    if (/NOT IN PLAN|DISAGREE|COULD NOT|MOVED 0/.test(matched + checks)) problems.push(`${e.transactionHash.slice(0, 10)} ${party}: ${matched} ${checks}`);
    const time = iso(Number((await P.getBlock(e.blockNumber))!.timestamp));
    if (out && from !== ZeroAddress && !fees.some((f) => f.tx === e.transactionHash)) {
      const rc = await P.getTransactionReceipt(e.transactionHash);
      if (rc) fees.push({ time, tx: e.transactionHash, wei: rc.gasUsed * rc.gasPrice });
    }
    rows.push({ block: e.blockNumber, time, tx: e.transactionHash, movement: from === ZeroAddress ? "funded" : out ? "paid" : "received",
      party, amount: out ? -a : a, balance: after ?? undefined, matched, checks });
  }
  for (const p of plan.filter((p) => !p.done)) problems.push(`IN PLAN, NOT DONE: ${p.verb} ${p.who} ${u(p.amount)}`);
  const closing = await balanceAt(toBlock);
  if (closing === null || closing !== running) problems.push(`closing balance: ours ${u(running)}, chain ${closing === null ? "could not decrypt" : u(closing)}`);

  // The shared format (FORMAT.md): a ledger row per movement, a balanced journal, the fees.
  const ledger = ["rail,token,account,time_utc,block,transaction,movement,visibility,party,amount,balance_after,matched,checks",
    ...rows.map((r) => [rail, tokenAddress, account, r.time, r.block, r.tx, r.movement, "private", r.party, u(r.amount),
      r.balance === undefined ? "" : u(r.balance), r.matched, r.checks].map(csv).join(","))];
  const cash = o.cashAccount ?? "Stablecoin - Zama private";
  const journal = ["rail,date,journal,narration,account,debit,credit,party,reference"];
  let dr = 0n, cr = 0n, n = 0;
  for (const r of rows) {
    const x = r.amount < 0n ? -r.amount : r.amount;
    if (x === 0n) continue;
    const j = `${rail.toUpperCase()}-${String(++n).padStart(4, "0")}`;
    const [debit, credit, narration] = r.movement === "funded" ? [cash, "Funding clearing", "Funding received"]
      : r.movement === "paid" ? ["Contractor payments", cash, `Payment to ${r.party}`]
      : [cash, "Customer receipts", `Payment from ${r.party}`];
    const date = r.time.slice(0, 10);
    journal.push([rail, date, j, narration, debit, u(x), "", r.party, r.tx].map(csv).join(","), [rail, date, j, narration, credit, "", u(x), r.party, r.tx].map(csv).join(","));
    dr += x; cr += x;
  }
  if (dr !== cr) problems.push("journal does not balance");
  const feeFile = ["rail,time_utc,transaction,token,amount,valued", ...fees.map((f) => [rail, f.time, f.tx, "ETH", formatEther(f.wei), "no (needs an ETH price)"].map(csv).join(","))];
  const files = { "ledger.csv": ledger.join("\n") + "\n", "journal.csv": journal.join("\n") + "\n", "fees.csv": feeFile.join("\n") + "\n" };
  return { rows, problems, opening, closing, running, fees, files };
}
