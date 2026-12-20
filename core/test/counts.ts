/* One of several processes that add to the same number under the same lock (shared.test.ts): any two that hold it at once lose some.
     npx tsx test/counts.ts <folder> <times> */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { whileHeld } from "../lock.js";

const [dir, times] = process.argv.slice(2), file = join(dir, "number");
for (let i = 0; i < Number(times); i++) await whileHeld(join(dir, "lock"), () => writeFileSync(file, String(Number(readFileSync(file, "utf8")) + 1)));
