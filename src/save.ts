import crypto from "node:crypto";
import fs from "node:fs";

/** Windows refuses while a virus scanner or backup has the old file open, which passes in no time. */
function replaceFile(from: string, to: string): void {
  for (let tries = 0; ; tries++) {
    try {
      return fs.renameSync(from, to);
    } catch (err) {
      if (process.platform !== "win32" || tries >= 20 || !/^(?:EPERM|EACCES|EBUSY)$/.test((err as NodeJS.ErrnoException).code ?? "")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** Writes a file only this account can read. Stopped halfway, the old one is still there. */
export function saveFile(file: string, text: string): void {
  const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    replaceFile(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
