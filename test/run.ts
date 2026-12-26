import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs every test in a home folder of its own. Opening a project can change T3 Code's settings and
 * saves things in the home folder, and the ones of whoever runs the tests are none of their business.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "mp-test-home-"));
const files = fs.readdirSync(here).filter((file) => file.endsWith(".test.js"));
const { status } = spawnSync(process.execPath, ["--test", ...files.map((file) => path.join(here, file))], {
  stdio: "inherit",
  env: { ...process.env, HOME: home, USERPROFILE: home, T3CODE_HOME: path.join(home, ".t3") }
});
fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
process.exitCode = status ?? 1;
