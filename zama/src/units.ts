/** Amounts are integers in the token's smallest unit. The books print them as decimal strings and never use floats. */
export const DECIMALS = 6;

/** 1234560000n -> "1234.560000" (six decimals by default, as USDC and the confidential stablecoins use). */
export function units(x: bigint, decimals = DECIMALS): string {
  const d = BigInt(decimals);
  const sign = x < 0n ? "-" : "";
  const a = x < 0n ? -x : x;
  if (decimals === 0) return `${sign}${a}`;
  return `${sign}${a / 10n ** d}.${(a % 10n ** d).toString().padStart(decimals, "0")}`;
}

/** "1234.56" -> 1234560000n. Digits past the token's decimals are an error, never rounded away. */
export function amount(s: string, decimals = DECIMALS): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) throw new Error(`not an amount: ${s}`);
  const frac = m[3] ?? "";
  if (frac.length > decimals) throw new Error(`${s} has more than ${decimals} decimals`);
  const v = BigInt(m[2]) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  return m[1] ? -v : v;
}

/** A UTC time as the books write it: 2027-01-05T18:00:00Z. */
export const iso = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 19) + "Z";

/** A CSV field, quoted when it holds a comma, a quote or a line break. */
export function csv(v: unknown): string {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
