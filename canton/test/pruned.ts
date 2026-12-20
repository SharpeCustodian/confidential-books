/* A participant that has pruned its past (spec/adapter.md, `covered`): the read begins at the first transaction it still
   shows, opens with the balance held there, and says that the beginning is missing. Canton prunes through an admin service
   this test does not speak, so a pass-through in front of the sandbox answers the one question that tells a reader of it
   (the latest pruned offset: the company's funding) and hands on every other as it is. After test/conformance.ts, within
   the tokens' 240 seconds:
     OUT=<scratch dir> npx tsx test/pruned.ts */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../src/ledger.js";
import { readCanton, uncaip } from "../src/read.js";

const OUT = process.env.OUT!, all = JSON.parse(readFileSync(join(OUT, "conformance-case.json"), "utf8")), month = all.cases[0].request, behind = month.endpoints[0];
const ledger = new Ledger(behind, readFileSync(month.material, "utf8").trim()), end = Number((await ledger.get("/v2/state/ledger-end")).offset);
const { movements } = await readCanton({ grant: "g", ledger, party: uncaip(month.grant.account.split(":")[2]), network: month.grant.account.split(":").slice(0, 2).join(":"), fromOffset: 0, toOffset: end }), funding = movements[0];

const proxy = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    if (req.url === "/v2/state/latest-pruned-offsets") return void res.end(JSON.stringify({ participantPrunedUpToInclusive: Number(funding.block), allDivulgedContractsPrunedUpToInclusive: 0 }));
    const r = await fetch(behind + req.url, { method: req.method, headers: { authorization: req.headers.authorization ?? "", "content-type": req.headers["content-type"] ?? "application/json" }, body: body || undefined });
    res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text());
});
await new Promise<void>(up => proxy.listen(0, "127.0.0.1", up));
const at = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, file = join(OUT, "pruned-case.json");
writeFileSync(file, JSON.stringify({ ...all, cases: [
    { name: "a participant that pruned the funding: what came after, from the balance held there, and the late start said", request: { ...month, endpoints: [at] },
      expect: { movements: [["paid", "-250.0000000000"], ["received", "50.0000000000"], ["received", "40.0000000000"], ["received", "60.0000000000"], ["received", "5.0000000000"], ["paid", "-5.0000000000"]], closing: "900.0000000000", problems: 1 } },
    ...all.cases.slice(1)] }, null, 2));
const code = await new Promise<number | null>(done => spawn("npx", ["--no-install", "tsx", "../core/cbooks.ts", "conform", file, "--out", join(OUT, "pruned")], { stdio: "inherit" }).on("close", done));
process.exit(code ?? 1);
