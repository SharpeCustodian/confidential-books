import * as fs from "fs";
import * as path from "path";

/** Write a close's files into a folder (made if missing). Returns the folder. */
export function writeFiles(dir: string, files: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
