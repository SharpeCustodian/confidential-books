// For core/test/crash.test.ts: the process dies at its DIES_AT-th change to the disk, half-way through where that is a write, as it would
// if the machine lost its power or someone killed it (no `finally` runs). Only the program DIES_IN names is counted. Without DIES_AT it
// lives, and says how many changes it made.
const fs = require("node:fs"), { syncBuiltinESMExports } = require("node:module");
if ((process.argv[1] ?? "").endsWith(process.env.DIES_IN ?? "\0")) {
    const at = Number(process.env.DIES_AT ?? 0), { writeSync, openSync, closeSync, appendFileSync } = fs;
    let n = 0;
    const die = () => { process.kill(process.pid, "SIGKILL"); for (;;); };
    const real = { ...fs };
    fs.writeFileSync = (file, data, o) => {
        if (++n !== at) return real.writeFileSync(file, data, o);
        const all = Buffer.from(data), fd = typeof file === "number" ? file : openSync(file, o?.flag ?? "w", o?.mode);
        writeSync(fd, all, 0, all.length >> 1); closeSync(fd); die();
    };
    fs.writeSync = (fd, data, from = 0, length = data.length - from, position) => { if (++n !== at) return writeSync(fd, data, from, length, position); writeSync(fd, data, from, length >> 1, position); die(); };
    for (const f of ["renameSync", "rmSync", "mkdirSync", "mkdtempSync", "ftruncateSync", "linkSync", "unlinkSync", "chmodSync", "utimesSync"]) fs[f] = (...a) => { const r = real[f](...a); if (++n === at) die(); return r; };
    syncBuiltinESMExports();
    if (!at) process.on("exit", () => { if (process.env.DIES_COUNT) appendFileSync(process.env.DIES_COUNT, `${n}\n`); });
}
