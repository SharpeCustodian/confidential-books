/* A file that is there whole or not at all (core/whole.ts), also where the disk is full, will not have it, or knows no second name for a
   file. What is left where the program is killed in the middle is in crash.test.ts.
     npx tsx test/whole.test.ts */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aboutAFile, putOnce, putWhole } from "../whole.js";

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)}`}`); ok ? pass++ : fail++; };
const says = (run: () => unknown) => { try { return run(); } catch (e) { return `${(e as { code?: string }).code}`; } };
/** A folder of its own, with one step of writing made to fail as a disk does, and what is in it afterwards. */
const within = (run: (path: string) => unknown, fails: { [step: string]: unknown } = {}, before?: string) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "cbooks-whole-")), path = join(dir, "key"), steps = fs as unknown as Record<string, unknown>, real = Object.fromEntries(Object.keys(fails).map(step => [step, steps[step]])); if (before !== undefined) fs.writeFileSync(path, before);
    for (const [step, code] of Object.entries(fails)) steps[step] = () => { throw Object.assign(new Error("as a disk fails"), code === undefined ? {} : { code }); }; syncBuiltinESMExports();
    const said = says(() => run(path)); Object.assign(steps, real); syncBuiltinESMExports();
    return { said, left: fs.readdirSync(dir).join(), text: says(() => fs.readFileSync(path, "utf8")), mode: says(() => fs.statSync(path).mode & 0o777) };
};
const same = (what: string, got: unknown, want: unknown) => check(what, JSON.stringify(got) === JSON.stringify(want), got), all = 0o666 & ~process.umask();

same("a file is put in place, whoever may read it as ever", within(p => putWhole(p, "new")), { said: undefined, left: "key", text: "new", mode: all });
same("   in place of what was there, and for its owner alone where that is asked", within(p => putWhole(p, "new", 0o600), {}, "old"), { said: undefined, left: "key", text: "new", mode: 0o600 });
same("one that is put once is put", within(p => putOnce(p, "new")), { said: true, left: "key", text: "new", mode: all });
same("   for its owner alone where that is asked", within(p => putOnce(p, "new", 0o600)).mode, 0o600);
same("   and never in place of another", within(p => putOnce(p, "new"), {}, "old"), { said: false, left: "key", text: "old", mode: all });
for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"]) {
    same(`on a disk that knows no second name for a file (${code}), it is put all the same`, within(p => putOnce(p, "new", 0o600), { linkSync: code }), { said: true, left: "key", text: "new", mode: 0o600 });
    same("   and never in place of another", within(p => putOnce(p, "new"), { linkSync: code }, "old"), { said: false, left: "key", text: "old", mode: all });
}
for (const code of ["EIO", "EACCES", undefined]) same(`any other failure is one, and not a file that is there already (${code})`, within(p => putOnce(p, "new"), { linkSync: code }), { said: String(code), left: "", text: "ENOENT", mode: "ENOENT" });
for (const [what, put] of [["put", putWhole], ["put once", putOnce]] as const) same(`where the disk is full nothing of it stays, and what was there does: ${what}`, within(p => put(p, "new"), { fsyncSync: "ENOSPC" }, "old"), { said: "ENOSPC", left: "key", text: "old", mode: all });
same("   nor where it cannot be put in its place", within(p => putWhole(p, "new"), { renameSync: "EISDIR" }, "old"), { said: "EISDIR", left: "key", text: "old", mode: all });

if (fs.existsSync("/dev/fd")) { const open = () => fs.readdirSync("/dev/fd").length, before = open(); for (let i = 0; i < 20; i++) { within(p => putWhole(p, "new")); within(p => putOnce(p, "new"), { fsyncSync: "ENOSPC" }); } check("no file stays open behind it", open() === before, [before, open()]); }
const error = (code: string | undefined, over = {}) => Object.assign(new Error("as the system says it, open '/a/b'"), { code }, over);
same("what went wrong with a file is said in words, of the one it was put to, the one it was read from, or the one that was asked for", [aboutAFile(error("EEXIST", { path: "/x", dest: "/y" })), aboutAFile(error("ENOENT", { path: "/x" }), "/z"), aboutAFile(error("EISDIR"), "/z"), aboutAFile(error("EACCES")), aboutAFile(Object.assign(new Error("read"), { code: "ENOSPC" }))],
    ["/y is there already, and is not a folder", "/x is not there", "/z is a folder, and not a file", "/a/b may not be read or written by you", "a file does not fit: the disk is full"]);
same("   and of anything else nothing", [aboutAFile(error(undefined)), aboutAFile(error("ECONNREFUSED")), aboutAFile(new Error("ENOENT"))], [undefined, undefined, undefined]);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
