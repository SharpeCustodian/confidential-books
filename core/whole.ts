/* A file that is there whole or not at all, whatever stops the program while it writes: it is written beside its place, and put there in
   one step. Node built-ins only. */
import { closeSync, fsyncSync, linkSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

/** Write `path` whole, in place of what is there. */
export function putWhole(path: string, data: string | Uint8Array, mode = 0o666): void {
    const part = aside(path, data, mode);
    try { renameSync(part, path); } catch (e) { unlinkSync(part); throw e; }
}
/** Write it only where there is none: false where there is one already, which stays as it is. A key is never replaced. */
export function putOnce(path: string, data: string | Uint8Array, mode = 0o666): boolean {
    const part = aside(path, data, mode), once = (put: () => void) => { try { put(); return true; } catch (e) { if ((e as { code?: string }).code === "EEXIST") return false; throw e; } };
    try { return once(() => linkSync(part, path)); }
    // a disk that knows no second name for a file (some that are shared, or carried about): once still, though not whole
    catch (e) { if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes((e as { code?: string }).code ?? "")) throw e; return once(() => writeFileSync(path, data, { mode, flag: "wx" })); }
    finally { unlinkSync(part); }
}
/** Written, and on the disk, under a name of its own; nothing of it where that fails. */
function aside(path: string, data: string | Uint8Array, mode: number): string {
    const part = `${path}.${randomUUID().slice(0, 8)}.part`, fd = openSync(part, "wx", mode);
    try { try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); } } catch (e) { unlinkSync(part); throw e; }
    return part;
}

/** What went wrong with a file or a folder, for whoever named it; nothing where it was something else. `named`: what was asked for, where
    the error does not say. */
export function aboutAFile(e: unknown, named?: string): string | undefined {
    const { code, path, dest, message } = e as { code?: string; path?: string; dest?: string; message?: string }, says: Record<string, string> = { ENOENT: "is not there", ENOTDIR: "is a file, or inside one, and not a folder", EEXIST: "is there already, and is not a folder", EISDIR: "is a folder, and not a file",
        EACCES: "may not be read or written by you", EPERM: "may not be changed by you", ENOSPC: "does not fit: the disk is full", EROFS: "is on a disk that cannot be written to", ENAMETOOLONG: "is too long a name", ENOTEMPTY: "is not empty", EMFILE: "could not be opened: too many files are open" };
    return code && says[code] ? `${dest ?? path ?? named ?? /'([^']*)'$/.exec(message ?? "")?.[1] ?? "a file"} ${says[code]}` : undefined;
}
