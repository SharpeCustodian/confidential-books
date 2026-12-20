/* Called as a library, not through the front door: it asks for a depositor's whole history in one question, which needs an endpoint that
 * answers one (public ones refuse).
 *
 * THE BOOKS OF ONE CONFIDENTIAL-VAULT DEPOSITOR (Zama's vault stack: cUSDC, confidential vault shares, a deposit
 * batcher and a withdrawal batcher, over a public ERC-4626 vault).
 *
 * What is private: every amount the depositor put in, took out, or holds (cUSDC and share balances, each deposit).
 * What is public: who joined which batch, each batch's TOTAL and exchange rate, and the vault's share price.
 * The books need both: the depositor's own amounts (decrypted with their key) times the public price.
 *
 * Accounting: cUSDC at face (1 USDC = 1 USD, stated, not priced); the vault position at FAIR VALUE (shares x the
 * vault's own convertToAssets), marked before every movement and at period end, so every cent of change is booked
 * as yield at the moment it happened. Deposits waiting in a batch are carried at cost until the batch executes.
 *
 * Checks (all must pass or the close lists a problem):
 *   1. two reads of every token movement: the event's own amount vs the step in the encrypted balance;
 *   2. every share claim = the depositor's net deposit in that batch x the batch's PUBLIC exchange rate (rounded down);
 *   3. closing balances rebuilt from the movements = the balances decrypted at the close block (cUSDC, shares, each
 *      batch still holding the depositor's money);
 *   4. the trial balance nets to zero;
 *   5. income two ways: the sum of the yield entries = closing value - opening value - money moved in from outside;
 *   6. daily marks: the shares decrypted at each day's end = the shares the ledger says were held.
 */
import { Contract, ZeroAddress, ZeroHash, type Provider } from "ethers";
import { BATCHER_ABI, ERC4626_ABI, WRAPPER_ABI } from "./abi";
import type { Decrypt } from "./decrypt";
import { iso, units } from "./units";
import { checkReads, csvCell, type Grant, type Movement, type Read } from "../../core/spec";


/** The five contracts of one confidential vault: cUSDC, the confidential shares, the public vault, and its deposit and
 *  withdrawal batchers. Contracts with at least the ABIs in ./abi (vaultStack builds them from addresses). */
export type Stack = { cUsdc: any; cShares: any; vault: any; dep: any; red: any };
export type StackAddresses = { cUsdc: string; cShares: string; vault: string; dep: string; red: string };
export function vaultStack(a: StackAddresses, provider: Provider): Stack {
  return {
    cUsdc: new Contract(a.cUsdc, WRAPPER_ABI, provider), cShares: new Contract(a.cShares, WRAPPER_ABI, provider),
    vault: new Contract(a.vault, ERC4626_ABI, provider), dep: new Contract(a.dep, BATCHER_ABI, provider), red: new Contract(a.red, BATCHER_ABI, provider),
  };
}

const ZERO = ZeroAddress;
const ZH = ZeroHash;
const STATE = ["Pending", "Dispatched", "Finalized", "Canceled"];

type Line = { n: number; time: string; tx: string; account: string; dr: bigint; cr: bigint; memo: string };
type Move = { block: number; idx: number; tx: string; time: string; kind: string; batch?: number; amount: bigint; note: string; token?: string; group?: string };

export type VaultBooksOptions = {
  /** Reads the chain: state at past blocks needs an archive node. */
  provider: Provider;
  /** Address (lower case) -> name. */
  names?: Map<string, string>;
  /** First block of the depositor's history, where its batch joins are looked for (0 by default). */
  historyFrom?: number;
  /** Seconds between marks (a day by default). */
  markEvery?: number;
  /** The grant this read runs under (spec/grant.md), recorded on every movement. */
  grant?: Grant;
};
/** Close the period [start, end) (UNIX seconds) for depositor `me`. Returns the close's files and every check. */
export async function vaultBooks(st: Stack, me: string, decrypt: Decrypt, start: number, end: number, opts: VaultBooksOptions) {
  const names = opts.names ?? new Map<string, string>();
  const H = opts.historyFrom ?? 0;
  const STEP = opts.markEvery ?? 86400;
  const P = opts.provider;
  const A = {
    cUsdc: (await st.cUsdc.getAddress()).toLowerCase(),
    cShares: (await st.cShares.getAddress()).toLowerCase(),
    vault: (await st.vault.getAddress()).toLowerCase(),
    dep: (await st.dep.getAddress()).toLowerCase(),
    red: (await st.red.getAddress()).toLowerCase(),
  };
  const meL = me.toLowerCase();
  const who = (a: string) => names.get(a.toLowerCase()) ?? a.slice(0, 10);
  const problems: string[] = [];
  const need = async (h: string, c: string, what: string) => {
    if (h === ZH) return 0n;
    const v = await decrypt(h, c);
    if (v === null) problems.push(`COULD NOT decrypt ${what}`);
    return v ?? 0n;
  };

  // --- blocks for the period (last block before start = opening; last block before end = closing)
  const tsOf = new Map<number, number>();
  const ts = async (b: number) => {
    if (!tsOf.has(b)) tsOf.set(b, Number((await P.getBlock(b))!.timestamp));
    return tsOf.get(b)!;
  };
  const latest = await P.getBlockNumber();
  const blockBefore = async (t: number) => {
    let lo = 0, hi = latest;
    if ((await ts(hi)) < t) return hi;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((await ts(mid)) < t) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  const openB = await blockBefore(start), closeB = await blockBefore(end);

  const shareRate: bigint = await st.cShares.rate();
  const usdcRate: bigint = await st.cUsdc.rate();
  if (usdcRate !== 1n) problems.push(`cUSDC rate is ${usdcRate}, these books assume 1`);
  const rateDec = 10n ** BigInt(await st.dep.exchangeRateDecimals());
  const fv = async (shares: bigint, b: number): Promise<bigint> => (shares === 0n ? 0n : await st.vault.convertToAssets(shares * shareRate, { blockTag: b }));

  // --- the depositor's state at a block, read only from the chain + their key
  const balance = async (tok: any, addr: string, b: number, what: string) => need(await tok.confidentialBalanceOf(me, { blockTag: b }), addr, what);
  const batches = async (bat: any, addr: string, b: number) => {
    const out: { id: number; state: string; deposit: bigint; rate: bigint }[] = [];
    const k = bat === st.dep ? "dep" : "red";
    const ids = [...new Set(joinedAll[k].filter((e: any) => e.blockNumber <= b).map((e: any) => Number(e.args[0])))].sort((x, y) => x - y);
    for (const id of ids) {
      const h = await bat.deposits(id, me, { blockTag: b });
      if (h === ZH) continue;
      const d = await need(h, addr, `deposit in batch ${id}`);
      if (d === 0n) continue;
      out.push({ id, state: STATE[Number(await bat.batchState(id, { blockTag: b }))], deposit: d, rate: await bat.exchangeRate(id, { blockTag: b }) });
    }
    return out;
  };
  // carrying value of a batch holding the depositor's money
  const depCarry = async (x: { state: string; deposit: bigint; rate: bigint }, b: number) =>
    x.state === "Finalized" ? fv((x.deposit * x.rate) / rateDec, b) : x.deposit; // owed shares at FV, else cost
  const redCarry = async (x: { state: string; deposit: bigint; rate: bigint }, b: number) =>
    x.state === "Finalized" ? (x.deposit * x.rate) / rateDec : fv(x.deposit, b); // owed cUSDC fixed, else shares at FV
  const stateAt = async (b: number) => {
    const cash = await balance(st.cUsdc, A.cUsdc, b, `cUSDC balance at block ${b}`);
    const shares = await balance(st.cShares, A.cShares, b, `share balance at block ${b}`);
    const dep = await batches(st.dep, A.dep, b);
    const red = await batches(st.red, A.red, b);
    const pos = await fv(shares, b);
    let depV = 0n, redV = 0n;
    for (const x of dep) depV += await depCarry(x, b);
    for (const x of red) redV += await redCarry(x, b);
    return { b, cash, shares, dep, red, pos, depV, redV, total: cash + pos + depV + redV };
  };

  // --- movements in the period: token transfers touching the depositor, labelled by the batcher events beside them
  const range = [openB + 1, closeB] as const;
  const xfers: any[] = [];
  for (const [tok, sym, addr] of [[st.cUsdc, "cUSDC", A.cUsdc], [st.cShares, "shares", A.cShares]] as const) {
    const evs = [...(await tok.queryFilter(tok.filters.ConfidentialTransfer(me, null), ...range)), ...(await tok.queryFilter(tok.filters.ConfidentialTransfer(null, me), ...range))];
    for (const e of evs) xfers.push({ e, sym, addr, tok });
  }
  const batchEv = async (bat: any, name: string, from: number, to: number) => (await bat.queryFilter(bat.filters[name](null, me), from, to)) as any[];
  const joinedAll = { dep: await batchEv(st.dep, "Joined", H, closeB), red: await batchEv(st.red, "Joined", H, closeB) };
  const quitAll = { dep: await batchEv(st.dep, "Quit", H, closeB), red: await batchEv(st.red, "Quit", H, closeB) };
  const batchOfTx = new Map<string, number>();
  for (const k of ["dep", "red"] as const) {
    for (const e of [...joinedAll[k], ...quitAll[k], ...(await batchEv(k === "dep" ? st.dep : st.red, "Claimed", H, closeB))]) batchOfTx.set(`${k}:${e.transactionHash}`, Number(e.args[0]));
  }

  // Two reads per transaction and token: sum of the event amounts vs the balance step.
  const byTx = new Map<string, any[]>();
  for (const x of xfers) {
    const k = `${x.e.transactionHash}:${x.sym}`;
    byTx.set(k, [...(byTx.get(k) ?? []), x]);
  }
  const moves: Move[] = [];
  const groupReads = new Map<string, { net: bigint; step: bigint; after: bigint; n: number }>();
  for (const [k, group] of byTx) {
    const { e: e0, tok, addr, sym } = group[0];
    let net = 0n;
    for (const { e } of group) {
      const [from, to, handle] = e.args as [string, string, string];
      const out = from.toLowerCase() === meL;
      const a = await need(handle, addr, `${sym} transfer in ${e.transactionHash.slice(0, 10)}`);
      net += out ? -a : a;
      if (a === 0n) continue; // e.g. the zero refund inside every successful join
      const cp = (out ? to : from).toLowerCase();
      const bat = cp === A.dep ? "dep" : cp === A.red ? "red" : "";
      const batch = bat ? batchOfTx.get(`${bat}:${e.transactionHash}`) : undefined;
      let kind: string;
      if (cp === ZERO.toLowerCase()) kind = out ? "unshield" : "shield";
      else if (bat === "dep") kind = sym === "cUSDC" ? (out ? "deposit-join" : "deposit-quit") : "deposit-claim";
      else if (bat === "red") kind = sym === "shares" ? (out ? "withdraw-join" : "withdraw-quit") : "withdraw-claim";
      else kind = out ? `${sym}-out` : `${sym}-in`;
      moves.push({ block: e.blockNumber, idx: e.index, tx: e.transactionHash, time: iso(await ts(e.blockNumber)), kind, batch, amount: a, note: bat ? `batch ${batch}` : who(cp), token: addr, group: k });
    }
    const before = await balance(tok, addr, e0.blockNumber - 1, `${sym} balance before ${e0.transactionHash.slice(0, 10)}`);
    const after = await balance(tok, addr, e0.blockNumber, `${sym} balance after ${e0.transactionHash.slice(0, 10)}`);
    groupReads.set(k, { net, step: after - before, after, n: group.length });
    if (after - before !== net) problems.push(`TWO READS DISAGREE ${k.slice(0, 10)} ${sym}: events ${units(net)} vs balance step ${units(after - before)}`);
  }
  // The moment each of the depositor's batches executed (its public rate set): marked separately so the rate's
  // rounding is booked as rounding, not as yield.
  for (const k of ["dep", "red"] as const) {
    const bat = k === "dep" ? st.dep : st.red;
    const mine = new Set(joinedAll[k].map((e) => Number(e.args[0])));
    for (const e of (await bat.queryFilter(bat.filters.BatchFinalized(), ...range)) as any[]) {
      const id = Number(e.args[0]);
      if (!mine.has(id)) continue;
      moves.push({ block: e.blockNumber, idx: e.index, tx: e.transactionHash, time: iso(await ts(e.blockNumber)), kind: k === "dep" ? "deposit-settle" : "withdraw-settle", batch: id, amount: e.args[1], note: "batch executed at its public rate" });
    }
  }
  moves.sort((a, b) => a.block - b.block || a.idx - b.idx);

  // Check 2: each share claim against the public batch rate.
  const netDeposit = async (k: "dep" | "red", id: number) => {
    let s = 0n;
    for (const e of joinedAll[k].filter((e) => Number(e.args[0]) === id)) s += await need(e.args[2], k === "dep" ? A.dep : A.red, `join batch ${id}`);
    for (const e of quitAll[k].filter((e) => Number(e.args[0]) === id)) s -= await need(e.args[2], k === "dep" ? A.cUsdc : A.cShares, `quit batch ${id}`);
    return s;
  };
  const rateChecks: string[] = [];
  for (const m of moves.filter((m) => m.kind === "deposit-claim" || m.kind === "withdraw-claim")) {
    const k = m.kind === "deposit-claim" ? "dep" : "red";
    const bat = k === "dep" ? st.dep : st.red;
    const r: bigint = await bat.exchangeRate(m.batch!);
    const d = await netDeposit(k, m.batch!);
    const expect = (d * r) / rateDec;
    const ok = expect === m.amount;
    rateChecks.push(`${k === "dep" ? "deposit" : "withdrawal"} batch ${m.batch}: my net ${units(d)} x public rate ${units(r)} = ${units(expect)}; received ${units(m.amount)} ${ok ? "AGREE" : "DISAGREE"}`);
    if (!ok) problems.push(`RATE CHECK batch ${m.batch} (${k}): expected ${units(expect)} received ${units(m.amount)}`);
  }

  // --- the ledger
  const open = await stateAt(openB);
  const lines: Line[] = [];
  let n = 0;
  const post = (time: string, tx: string, memo: string, legs: [string, bigint][]) => {
    n++;
    for (const [account, v] of legs) if (v !== 0n) lines.push({ n, time, tx, account, dr: v > 0n ? v : 0n, cr: v < 0n ? -v : 0n, memo });
  };
  const ACC = { cash: "cUSDC wallet", pos: "Vault position (fair value)", depT: "Vault deposits in transit", redT: "Vault withdrawals in transit", inc: "Vault yield income", rnd: "Batch rate rounding", clear: "Own USDC wallet (clearing)", eq: "Opening balances" };
  const openT = iso(await ts(openB));
  post(openT, "-", "opening balances (decrypted at the opening block)", [[ACC.cash, open.cash], [ACC.pos, open.pos], [ACC.depT, open.depV], [ACC.redT, open.redV], [ACC.eq, -open.total]]);

  // ledger state, carried
  let shares = open.shares;
  let carryPos = open.pos;
  const depB = new Map(open.dep.map((x) => [x.id, { deposit: x.deposit, carry: 0n }]));
  for (const x of open.dep) depB.get(x.id)!.carry = await depCarry(x, openB);
  const redB = new Map(open.red.map((x) => [x.id, { deposit: x.deposit, carry: 0n }]));
  for (const x of open.red) redB.get(x.id)!.carry = await redCarry(x, openB);
  let yieldSum = 0n, rounding = 0n, external = 0n;

  const mark = async (b: number, time: string, tx: string) => {
    const legs: [string, bigint][] = [];
    const newPos = await fv(shares, b);
    if (newPos !== carryPos) { legs.push([ACC.pos, newPos - carryPos]); carryPos = newPos; }
    for (const [id, x] of depB) {
      const nv = await depCarry({ state: STATE[Number(await st.dep.batchState(id, { blockTag: b }))], deposit: x.deposit, rate: await st.dep.exchangeRate(id, { blockTag: b }) }, b);
      if (nv !== x.carry) { legs.push([ACC.depT, nv - x.carry]); x.carry = nv; }
    }
    for (const [id, x] of redB) {
      const nv = await redCarry({ state: STATE[Number(await st.red.batchState(id, { blockTag: b }))], deposit: x.deposit, rate: await st.red.exchangeRate(id, { blockTag: b }) }, b);
      if (nv !== x.carry) { legs.push([ACC.redT, nv - x.carry]); x.carry = nv; }
    }
    const y = legs.reduce((s, [, v]) => s + v, 0n);
    if (y !== 0n) { legs.push([ACC.inc, -y]); yieldSum += y; post(time, tx, "fair value change since the last mark (yield)", legs); }
  };

  for (const m of moves) {
    await mark(m.block - 1, m.time, m.tx);
    const bt = (k: "dep" | "red") => (k === "dep" ? depB : redB);
    const take = (k: "dep" | "red", id: number) => {
      const x = bt(k).get(id) ?? { deposit: 0n, carry: 0n };
      bt(k).set(id, x);
      return x;
    };
    switch (m.kind) {
      case "deposit-settle":
      case "withdraw-settle": {
        const k = m.kind === "deposit-settle" ? "dep" : "red";
        const x = bt(k).get(m.batch!);
        if (!x) break; // the depositor quit this batch before it executed
        const bat = k === "dep" ? st.dep : st.red;
        const fin = { state: "Finalized", deposit: x.deposit, rate: await bat.exchangeRate(m.batch!, { blockTag: m.block }) };
        const nv = k === "dep" ? await depCarry(fin, m.block) : await redCarry(fin, m.block);
        const diff = nv - x.carry;
        if (diff !== 0n) { post(m.time, m.tx, `${k === "dep" ? "deposit" : "withdrawal"} batch ${m.batch} executed at rate ${units(m.amount)}: rounding vs carrying value`, [[k === "dep" ? ACC.depT : ACC.redT, diff], [ACC.rnd, -diff]]); rounding += diff; }
        x.carry = nv;
        break;
      }
      case "shield": post(m.time, m.tx, "shield: own USDC -> cUSDC", [[ACC.cash, m.amount], [ACC.clear, -m.amount]]); external += m.amount; break;
      case "unshield": post(m.time, m.tx, "unshield: cUSDC -> own USDC", [[ACC.clear, m.amount], [ACC.cash, -m.amount]]); external -= m.amount; break;
      case "deposit-join": { const x = take("dep", m.batch!); x.deposit += m.amount; x.carry += m.amount; post(m.time, m.tx, `join deposit batch ${m.batch}`, [[ACC.depT, m.amount], [ACC.cash, -m.amount]]); break; }
      case "deposit-quit": { const x = take("dep", m.batch!); x.deposit -= m.amount; x.carry -= m.amount; post(m.time, m.tx, `quit deposit batch ${m.batch} (refund)`, [[ACC.cash, m.amount], [ACC.depT, -m.amount]]); if (x.deposit === 0n) depB.delete(m.batch!); break; }
      case "deposit-claim": {
        const x = take("dep", m.batch!);
        shares += m.amount;
        const v = await fv(m.amount, m.block);
        carryPos += v;
        const diff = v - x.carry;
        post(m.time, m.tx, `claim ${units(m.amount)} shares from deposit batch ${m.batch}`, [[ACC.pos, v], [ACC.depT, -x.carry], [ACC.inc, -diff]]);
        yieldSum += diff;
        depB.delete(m.batch!);
        break;
      }
      case "withdraw-join": {
        const x = take("red", m.batch!);
        const v = await fv(m.amount, m.block - 1);
        shares -= m.amount; carryPos -= v; x.deposit += m.amount; x.carry += v;
        post(m.time, m.tx, `request withdrawal of ${units(m.amount)} shares, batch ${m.batch}`, [[ACC.redT, v], [ACC.pos, -v]]);
        break;
      }
      case "withdraw-quit": {
        const x = take("red", m.batch!);
        if (x.deposit === 0n) problems.push(`CANCELLED a withdrawal of batch ${m.batch} that was never seen to be asked for: its value is not known`);
        const v = x.deposit === 0n ? 0n : (x.carry * m.amount) / x.deposit;
        shares += m.amount; carryPos += v; x.deposit -= m.amount; x.carry -= v;
        post(m.time, m.tx, `cancel withdrawal, batch ${m.batch}`, [[ACC.pos, v], [ACC.redT, -v]]);
        if (x.deposit === 0n) redB.delete(m.batch!);
        break;
      }
      case "withdraw-claim": {
        const x = take("red", m.batch!);
        const diff = m.amount - x.carry;
        post(m.time, m.tx, `withdrawal paid from batch ${m.batch}`, [[ACC.cash, m.amount], [ACC.redT, -x.carry], [ACC.inc, -diff]]);
        yieldSum += diff;
        redB.delete(m.batch!);
        break;
      }
      default: {
        const out = m.kind.endsWith("-out");
        const acc = m.kind.startsWith("cUSDC") ? ACC.cash : ACC.pos;
        if (acc === ACC.pos) { const v = await fv(m.amount, m.block); shares += out ? -m.amount : m.amount; carryPos += out ? -v : v; post(m.time, m.tx, `shares ${out ? "to" : "from"} ${m.note}`, [[acc, out ? -v : v], [`Counterparty ${m.note}`, out ? v : -v]]); external += out ? -v : v; }
        else { post(m.time, m.tx, `cUSDC ${out ? "to" : "from"} ${m.note}`, [[acc, out ? -m.amount : m.amount], [`Counterparty ${m.note}`, out ? m.amount : -m.amount]]); external += out ? -m.amount : m.amount; }
      }
    }
  }
  const closeT = iso(await ts(closeB));
  await mark(closeB, closeT, "-");

  // --- checks against the decrypted close
  const close = await stateAt(closeB);
  const bal = (acc: string) => lines.filter((l) => l.account === acc).reduce((s, l) => s + l.dr - l.cr, 0n);
  const tie: [string, bigint, bigint][] = [
    ["cUSDC wallet", bal(ACC.cash), close.cash],
    ["shares held (units)", shares, close.shares],
    ["vault position (USD)", bal(ACC.pos), close.pos],
    ["deposits in transit", bal(ACC.depT), close.depV],
    ["withdrawals in transit", bal(ACC.redT), close.redV],
  ];
  for (const [what, ledger, chain] of tie) if (ledger !== chain) problems.push(`CLOSE DOES NOT TIE: ${what} ledger ${units(ledger)} vs decrypted ${units(chain)}`);
  const tb = lines.reduce((s, l) => s + l.dr - l.cr, 0n);
  if (tb !== 0n) problems.push(`TRIAL BALANCE off by ${units(tb)}`);
  const income2 = close.total - open.total - external;
  if (income2 !== yieldSum + rounding) problems.push(`INCOME TWO WAYS DISAGREE: entries ${units(yieldSum + rounding)} vs (close - open - external) ${units(income2)}`);

  // --- daily marks (decrypted shares at each day's end vs the ledger's)
  const daily: string[] = ["at,block,shares_decrypted,shares_ledger,price_per_share_usd,position_usd,cusdc_usd,in_transit_usd,total_usd"];
  const ledgerSharesAt = (b: number) => open.shares + moves.filter((m) => m.block <= b).reduce((s, m) => s + (m.kind === "deposit-claim" || m.kind === "withdraw-quit" || m.kind === "shares-in" ? m.amount : m.kind === "withdraw-join" || m.kind === "shares-out" ? -m.amount : 0n), 0n);
  for (let t = start + STEP; t <= end; t += STEP) {
    const b = await blockBefore(t);
    const s = await stateAt(b);
    const ls = ledgerSharesAt(b);
    if (ls !== s.shares) problems.push(`MARK ${iso(t - 1)}: decrypted shares ${units(s.shares)} vs ledger ${units(ls)}`);
    const price = await st.vault.convertToAssets(10n ** 6n * shareRate, { blockTag: b });
    daily.push([STEP >= 86400 ? iso(t - 1).slice(0, 10) : iso(t - 1), b, units(s.shares), units(ls), units(price), units(s.pos), units(s.cash), units(s.depV + s.redV), units(s.total)].join(","));
  }

  // --- what anyone can see (no key): the depositor's batch activity, each batch's total and rate
  const pub: string[] = ["time,tx,action,batch,depositor_amount,batch_total_public,batch_rate_public,depositors_in_batch"];
  for (const k of ["dep", "red"] as const) {
    const bat = k === "dep" ? st.dep : st.red;
    const from = k === "dep" ? st.cUsdc : st.cShares;
    const evs = [...(await bat.queryFilter(bat.filters.Joined(null, me), ...range)), ...(await bat.queryFilter(bat.filters.Quit(null, me), ...range)), ...(await bat.queryFilter(bat.filters.Claimed(null, me), ...range))].sort((a: any, b: any) => a.blockNumber - b.blockNumber);
    for (const e of evs as any[]) {
      const id = Number(e.args[0]);
      // as the public saw it at the close, not today
      const req = await bat.unwrapRequestId(id, { blockTag: closeB });
      const fin = req === ZH ? [] : await from.queryFilter(from.filters.UnwrapFinalized(null, req), Math.max(0, H - 600), closeB);
      const total = fin.length ? units((fin[0] as any).args[3]) : "not executed by the close";
      const r: bigint = await bat.exchangeRate(id, { blockTag: closeB });
      const who_ = new Set(((await bat.queryFilter(bat.filters.Joined(id, null), Math.max(0, H - 600), closeB)) as any[]).map((j) => j.args[1]));
      pub.push([e.blockNumber, iso(await ts(e.blockNumber)), e.transactionHash, `${k === "dep" ? "deposit" : "withdrawal"} ${e.fragment.name}`, id, "encrypted", total, r ? units(r) : "-", who_.size].join(","));
    }
  }

  const pubSorted = [pub[0], ...pub.slice(1).sort((a, b) => Number(a.split(",")[0]) - Number(b.split(",")[0])).map((l) => l.split(",").slice(1).join(","))];
  // --- the close's files (seal them with ../seal: cbooks-seal/1)
  const files: Record<string, string> = {
    "movements.csv": ["time,tx,kind,batch,amount,counterparty"].concat(moves.map((m) => [m.time, m.tx, m.kind, m.batch ?? "", units(m.amount), m.note].map((v) => csvCell(String(v))).join(","))).join("\n") + "\n",
    "journal.csv": ["entry,time,tx,account,debit,credit,memo"].concat(lines.map((l) => [l.n, l.time, l.tx, l.account, units(l.dr), units(l.cr), l.memo].map((v) => csvCell(String(v))).join(","))).join("\n") + "\n",
    "daily-marks.csv": daily.join("\n") + "\n",
    "public-view.csv": pubSorted.join("\n") + "\n",
  };
  const t = (x: bigint) => units(x).padStart(16);
  const close_md = [
    `# Confidential vault books: ${who(me)}, ${iso(start).slice(0, 10)} to ${iso(end - 1).slice(0, 10)}`,
    ``,
    `Opening block ${openB} (${openT}), closing block ${closeB} (${closeT}). Amounts in USD; cUSDC at face.`,
    ``,
    "```",
    `                          opening          closing`,
    `cUSDC wallet          ${t(open.cash)} ${t(close.cash)}`,
    `vault shares (units)  ${t(open.shares)} ${t(close.shares)}`,
    `vault position        ${t(open.pos)} ${t(close.pos)}`,
    `deposits in transit   ${t(open.depV)} ${t(close.depV)}`,
    `withdrawals in transit${t(open.redV)} ${t(close.redV)}`,
    `total                 ${t(open.total)} ${t(close.total)}`,
    ``,
    `money in from outside (shield - unshield + transfers): ${units(external)}`,
    `yield income for the period:                           ${units(yieldSum)}`,
    `rounding in batch rates (a cost):                      ${units(rounding)}`,
    `net income:                                            ${units(yieldSum + rounding)}`,
    "```",
    ``,
    `Still in a batch at the close: ${[...close.dep.map((x) => `deposit batch ${x.id} (${x.state}) ${units(x.deposit)} cUSDC`), ...close.red.map((x) => `withdrawal batch ${x.id} (${x.state}) ${units(x.deposit)} shares`)].join("; ") || "nothing"}.`,
    ``,
    `## Checks`,
    ...tie.map(([w, l, c]) => `- ${w}: ledger ${units(l)}, decrypted ${units(c)}: ${l === c ? "TIES" : "DOES NOT TIE"}`),
    `- trial balance: ${units(tb)}`,
    `- income two ways: entries ${units(yieldSum + rounding)}, close - open - outside money ${units(income2)}: ${income2 === yieldSum + rounding ? "AGREE" : "DISAGREE"}`,
    ...rateChecks.map((r) => `- ${r}`),
    `- every movement read twice (event amount vs balance step) and ${problems.some((p) => p.startsWith("TWO READS")) ? "NOT all agree" : "all agree"}`,
    `- ${STEP >= 86400 ? "daily" : "hourly"} marks: shares decrypted at each mark = ledger shares: ${problems.some((p) => p.startsWith("MARK")) ? "NO" : "yes, every mark"}`,
    ``,
    `## Problems`,
    problems.length ? problems.map((p) => `- ${p}`).join("\n") : "None.",
    ``,
  ].join("\n");
  files["close.md"] = close_md;
  // an amount that did not decrypt was carried as nothing: a journal made of that would be wrong, whatever the close says beside it
  if (problems.some((p) => p.startsWith("COULD NOT decrypt"))) delete files["journal.csv"];

  // the token movements in the shared record (spec/movement.md): each with its decrypted amount, and the balance step of
  // its transaction (equal to the movement when it is the transaction's only one in that token, else to their sum)
  const chainId = Number((await P.getNetwork()).chainId), network = `eip155:${chainId}`;
  const KIND: Record<string, Movement["movement"]> = { shield: "public to private", unshield: "private to public", "deposit-join": "to own account", "deposit-quit": "from own account",
    "deposit-claim": "from own account", "withdraw-join": "to own account", "withdraw-quit": "from own account", "withdraw-claim": "from own account" };
  const OUT = new Set(["unshield", "deposit-join", "withdraw-join"]);
  const movements: Movement[] = moves.filter((m) => m.token && !m.kind.endsWith("-settle")).map((m) => {
    const out = OUT.has(m.kind) || m.kind.endsWith("-out");
    const signed = out ? -m.amount : m.amount;
    const g = groupReads.get(m.group!)!;
    const reads: Read[] = [{ what: "transfer amount", how: "the event's encrypted amount, decrypted", amount: units(signed), source: "rpc" },
      { what: g.n === 1 ? "balance step" : `balance step (the transaction's ${g.n} moves together; equal to their sum: ${g.step === g.net})`, how: `the encrypted balance across block ${m.block}, decrypted`,
        amount: units(g.n === 1 ? g.step : g.step === g.net ? signed : g.step), source: "rpc" }];
    return { version: "movement/2", network, rail: "zama-vault", family: "decrypt", account: `${network}:${me}`, asset: `${network}/erc7984:${m.token}`, time_utc: m.time,
      block: String(m.block), transaction: m.tx, movement: KIND[m.kind] ?? (m.kind.endsWith("-out") ? "paid" : "received"), visibility: "private", party: m.note,
      amount: units(signed), balance_after: units(g.after), matched: m.batch === undefined ? "-" : `batch ${m.batch}`, grant: opts.grant?.id ?? "-", reads, checks: checkReads(reads) } as Movement;
  });
  files["movements.json"] = JSON.stringify(movements, null, 2) + "\n";
  return { files, problems, open, close, yieldSum, rounding, external, moves, lines, rateChecks, movements };
}
