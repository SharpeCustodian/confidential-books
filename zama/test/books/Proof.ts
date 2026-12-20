/* What Zama's servers signed, checked by someone without a key: two real amounts of a Sepolia account, and everything that could
 * be tried to have them read as something else. And amounts shown out of servers' answers, where some of those are false.
 *
 *   npx hardhat test test/books/Proof.ts
 */
import { expect } from "chai";
import { SigningKey, computeAddress, hexlify, randomBytes } from "ethers";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, digestOf, messageOf, numbersOf, pointOf, show, through, written, type Asked, type Curve, type Four, type Servers, type ShownAmount } from "../../src/kms";
import { answerOf, oneTimeKeys } from "../../src/mock";

const REAL = JSON.parse(readFileSync(join(__dirname, "sepolia-amounts.json"), "utf8")) as { servers: Servers; user: string; public_key: string; amounts: { handle: string; amount: string; shown: ShownAmount }[] };

describe("Amounts shown by what Zama's servers signed", function () {
  const [one, two] = REAL.amounts;
  const asked = (handle: string): Asked => ({ user: REAL.user, publicKey: REAL.public_key, handle });
  const copy = (): ShownAmount => structuredClone(one.shown);
  const flip = (hex: string, at: number) => hex.slice(0, at) + (hex[at] === "0" ? "1" : "0") + hex.slice(at + 1);
  const fails = (what: string, shown: unknown, says = /^(what it says|its signatures)/, a = asked(one.handle), s = REAL.servers) =>
    expect(() => check(shown as ShownAmount, a, s), what).to.throw(says);

  it("a real amount is the one that was paid", () => {
    for (const x of REAL.amounts) expect(String(check(x.shown, asked(x.handle), REAL.servers))).to.equal(x.amount);
  });

  it("nothing can be changed in what is shown", () => {
    for (let at = 2; at < one.shown.curve.length; at += 61) fails(`digit ${at} of the curve`, { ...copy(), curve: flip(one.shown.curve, at) });
    for (const server of Object.keys(one.shown.signatures)) fails(`server ${server}'s signature`, { ...copy(), signatures: { ...one.shown.signatures, [server]: flip(one.shown.signatures[server], 40) } });
    fails("the other amount's curve", { ...copy(), curve: two.shown.curve });
    fails("the other amount, whole", two.shown);
    fails("one signature short", { ...copy(), signatures: Object.fromEntries(Object.entries(one.shown.signatures).slice(1)) });
    const [first, second] = Object.keys(one.shown.signatures);
    fails("one server's signature given as two servers'", { ...copy(), signatures: { ...one.shown.signatures, [second]: one.shown.signatures[first] } });
  });

  it("it is of this request, and of these servers", () => {
    fails("another asker", one.shown, undefined, { ...asked(one.handle), user: "0x" + "11".repeat(20) });
    fails("another one-time key", one.shown, undefined, { ...asked(one.handle), publicKey: flip(REAL.public_key, 900) });
    fails("servers in another order", one.shown, undefined, undefined, { ...REAL.servers, signers: [...REAL.servers.signers].reverse() });
    fails("another network's servers", one.shown, undefined, undefined, { ...REAL.servers, domain: { ...REAL.servers.domain, chainId: 1 } });
  });

  it("what is not an amount shown is said to be none", () => {
    for (const x of [null, undefined, 5, "", [], {}, { curve: "0x" }, { curve: one.shown.curve }, { curve: one.shown.curve.slice(0, -2), signatures: one.shown.signatures }, { curve: one.shown.curve + "00", signatures: one.shown.signatures },
      { ...copy(), signatures: [] }, { ...copy(), signatures: { 1: 7, 2: null, 3: {} } }, { curve: one.shown.curve.toUpperCase(), signatures: one.shown.signatures }]) fails(JSON.stringify(x)?.slice(0, 60) ?? "nothing", x);
  });

  describe("out of thirteen servers' answers", () => {
    const keys = Array.from({ length: 13 }, () => new SigningKey(randomBytes(32))), all = keys.map((_, i) => i + 1);
    const servers: Servers = { signers: keys.map((k) => computeAddress(k)), domain: REAL.servers.domain };
    const { publicKey, privateKey } = oneTimeKeys(), a: Asked = { user: REAL.user, publicKey, handle: one.handle };
    const any = (): Four => [0, 1, 2, 3].map(() => [0, 1, 2, 3].map(() => BigInt(hexlify(randomBytes(16)))) as unknown as Four[number]);
    const curveOf = (amount: bigint): Curve => [numbersOf(amount), any(), any(), any(), any()];
    const truth = curveOf(1_234_560000n), lie = curveOf(9_999_000000n);
    const from = (curve: Curve, who: number[]) => who.map((n) => answerOf(n, keys[n - 1], pointOf(curve, n), a, servers));
    const shown = (answers: ReturnType<typeof from>) => { const x = show(answers, privateKey, a, servers); return x && check(x, a, servers); };

    it("the amount, where all agree, and where nine do", () => {
      expect(shown(from(truth, all))).to.equal(1_234_560000n);
      expect(shown(from(truth, all.slice(4)))).to.equal(1_234_560000n);
      expect(shown(from(truth, all.slice(5)))).to.equal(null);
    });

    it("the amount still, where four of them lie, whichever and together", () => {
      for (const liars of [[1, 2, 3, 4], [10, 11, 12, 13], [3, 6, 9, 12], [5, 9]]) expect(shown(all.flatMap((n) => from(liars.includes(n) ? lie : truth, [n]))), String(liars)).to.equal(1_234_560000n);
      expect(shown([...from(lie, [1, 2, 3, 4, 5]), ...from(truth, all.slice(5))]), "five, and only eight true").to.equal(null);
    });

    it("answers that are damaged, not signed by who they say, or given twice count for nothing", () => {
      const good = from(truth, all.slice(0, 8)), stranger = answerOf(9, new SigningKey(randomBytes(32)), pointOf(truth, 9), a, servers);
      expect(shown([...good, stranger])).to.equal(null);
      expect(shown([...good, good[0], good[1]])).to.equal(null);
      expect(shown([...good, { payload: "", signature: "" }, { payload: good[0].payload.slice(0, 900), signature: "" }])).to.equal(null);
      expect(shown([...good, stranger, ...from(truth, [10])])).to.equal(1_234_560000n);
    });

    it("four servers in league with the account cannot have another amount believed", () => {
      // the best they can do: a curve of the amount they want that meets the true one at four honest servers' places
      const honest = [1, 2, 3, 4], league = [10, 11, 12, 13], forged = through([{ server: 0, piece: numbersOf(9_999_000000n) }, ...honest.map((server) => ({ server, piece: pointOf(truth, server) }))]);
      const x = { curve: "0x" + Buffer.concat(forged.map(written)).toString("hex") };
      for (const n of honest) expect(written(pointOf(forged, n)).equals(written(pointOf(truth, n)))).to.equal(true);
      const signed = [...honest, ...league].map((n) => [n, signatureOf(n, pointOf(forged, n))]);
      fails("eight of the nine it takes", { ...x, signatures: Object.fromEntries(signed) }, /: 8 of the 9 it takes/, a, servers);
      // with a fifth it would be: that is the line Zama's own network stands on
      expect(check({ ...x, signatures: Object.fromEntries([...signed, [9, signatureOf(9, pointOf(forged, 9))]]) }, a, servers)).to.equal(9_999_000000n);
    });
    const signatureOf = (n: number, piece: Four) => keys[n - 1].sign(digestOf(messageOf(piece, a, servers), a)).serialized;
  });
});
