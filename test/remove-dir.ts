import fs from "node:fs";

/** Windows keeps a folder until the last process that worked in it has ended, so this gives them a moment. */
export async function removeDir(dir: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      if (process.platform !== "win32" || tries >= 100) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
