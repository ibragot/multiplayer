import fs from "node:fs";
import path from "node:path";
import { spawnT3 } from "./command.js";
import { t3Home } from "./projects.js";

const PAIRING_TIMEOUT_MS = 20_000;

/** T3 Code's own server on this computer. Never anything that isn't on this computer. */
export function t3Server(baseDir?: string): { host: string; port: number } | null {
  try {
    const { port, host } = JSON.parse(fs.readFileSync(path.join(t3Home(baseDir), "userdata", "server-runtime.json"), "utf8")) as { port: unknown; host: unknown };
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return null;
    return { host: host === "::1" || host === "::" ? "::1" : "127.0.0.1", port: port as number };
  } catch {
    return null;
  }
}

/** Asks T3 Code for a one-time code for this browser, the same way `t3 auth pairing create` does for a phone. */
export function createPairing(baseDir?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const args = ["auth", "pairing", "create", ...(baseDir ? ["--base-dir", baseDir] : []), "--label", "Multiplayer", "--ttl", "5m", "--json"];
    const child = spawnT3(process.env.T3_BIN || "t3", args, { stdio: ["ignore", "pipe", "ignore"], timeout: PAIRING_TIMEOUT_MS });
    let out = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.on("error", () => resolve(null));
    child.on("close", () => {
      try {
        const { credential } = JSON.parse(out.slice(out.indexOf("{"))) as { credential?: unknown };
        resolve(typeof credential === "string" && credential ? credential : null);
      } catch {
        resolve(null);
      }
    });
  });
}
