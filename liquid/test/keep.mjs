// A keeping go-between for the two Esplora servers of the cases, for the halves test, which asks more than Blockstream allows an hour:
// node test/keep.mjs <a folder to keep answers in>; then give the cases http://127.0.0.1:8841/liquidtestnet/api and :8842 as endpoints.
// 8841 -> blockstream.info, 8842 -> liquid.network. Each GET is asked of its server
// once (spaced, and again after a 429 with a growing wait) and its answer kept on disk by path; every later ask is given the kept
// answer. Anything else is passed through unkept. Counts what reached each server.
import http from "node:http"; import { createHash } from "node:crypto"; import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
const DIR = process.argv[2] ?? new URL("./cache/", import.meta.url).pathname; mkdirSync(DIR, { recursive: true });
const SIDES = { 8841: { up: "https://blockstream.info", gap: 1500 }, 8842: { up: "https://liquid.network", gap: 400 } };
const last = {}, asked = {};
for (const [port, side] of Object.entries(SIDES)) {
    let queue = Promise.resolve();
    http.createServer(async (req, res) => {
        const file = `${DIR}${port}-${createHash("sha256").update(`${req.method} ${req.url}`).digest("hex").slice(0, 32)}.json`;
        if (req.method === "GET" && existsSync(file)) { const k = JSON.parse(readFileSync(file, "utf8")); res.writeHead(k.status, { "content-type": k.type }); return res.end(Buffer.from(k.body, "base64")); }
        let body = []; for await (const c of req) body.push(c);
        const answer = await (queue = queue.then(async () => {
            for (let tries = 0; ; tries++) {
                const wait = Math.max(0, (last[port] ?? 0) + side.gap - Date.now()); if (wait) await new Promise(r => setTimeout(r, wait)); last[port] = Date.now();
                asked[port] = (asked[port] ?? 0) + 1;
                try {
                    const r = await fetch(side.up + req.url, { method: req.method, body: req.method === "GET" ? undefined : Buffer.concat(body), headers: { "content-type": req.headers["content-type"] ?? "text/plain" } });
                    const buf = Buffer.from(await r.arrayBuffer());
                    if ((r.status === 429 || r.status >= 500) && tries < 10) { await new Promise(r => setTimeout(r, 20_000 * (tries + 1))); continue; }
                    return { status: r.status, type: r.headers.get("content-type") ?? "text/plain", body: buf.toString("base64") };
                } catch (e) { if (tries < 10) { await new Promise(r => setTimeout(r, 5_000 * (tries + 1))); continue; } return { status: 502, type: "text/plain", body: Buffer.from(String(e)).toString("base64") }; }
            }
        })).catch(e => ({ status: 502, type: "text/plain", body: Buffer.from(String(e)).toString("base64") }));
        if (req.method === "GET" && (answer.status === 200 || answer.status === 404)) writeFileSync(file, JSON.stringify(answer));
        res.writeHead(answer.status, { "content-type": answer.type }); res.end(Buffer.from(answer.body, "base64"));
    }).listen(Number(port), "127.0.0.1");
}
setInterval(() => console.log(new Date().toISOString(), "asked of the servers:", JSON.stringify(asked)), 60_000);
console.log("keeping on 8841 (blockstream.info) and 8842 (liquid.network)");
