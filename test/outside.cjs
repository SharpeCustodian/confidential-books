/* The readers ask the endpoints they are given, and nobody else (README, Keys and privacy). The shared test loads this into
   every process it starts (NODE_OPTIONS), where it writes down each host that is connected to, or looked up, and is neither
   this machine nor one of $ALLOWED: a dependency that asks its maker's server for something is caught here, whether or not it
   gets an answer. A socket is the lowest thing all of Node's clients share; what is not Node (Aleo's and Solana's readers) is our
   own code, and asks through one function. */
const { appendFileSync } = require("node:fs"), dns = require("node:dns"), { Socket } = require("node:net");
const allowed = (process.env.ALLOWED ?? "").split(",").filter(Boolean), seen = new Set(), who = process.argv[1] ?? process.argv0;
const here = h => /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\..*|0\.0\.0\.0|::)$/.test(h) || /\.localhost$/.test(h);
const looked = new Set();                                                // addresses an allowed name stands for
const saw = h => { if (!h || here(h) || allowed.includes(h) || looked.has(h) || seen.has(h)) return; seen.add(h); appendFileSync(process.env.OUTSIDE, `${h}  ${who}\n`); };
const { lookup } = dns, { connect } = Socket.prototype;
dns.lookup = function (host, ...rest) {
    saw(host);
    const back = rest.pop();
    return lookup.call(this, host, ...rest, (err, address, ...more) => { for (const a of [address].flat()) if (a) looked.add(a.address ?? a); back(err, address, ...more); });
};
Socket.prototype.connect = function (...a) {
    const o = Array.isArray(a[0]) ? a[0][0] : a[0];                       // net.connect hands its arguments on as a list
    if (o && typeof o === "object" ? !o.path : typeof o === "number") saw(typeof o === "object" ? o.host : typeof a[1] === "string" ? a[1] : undefined);
    return connect.apply(this, a);
};
