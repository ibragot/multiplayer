import { ChildProcess, execFileSync, spawn } from "node:child_process";
import os from "node:os";

export interface TunnelHandle {
  publicUrl: string;
  provider: "cloudflared";
  close(): Promise<void>;
}

export function detectLanIp(): string | null {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      // Prefer primary Wi-Fi / Ethernet interfaces over virtual adapters
      if (/^(en0|eth0|wlan0)$/i.test(name)) {
        return addr.address;
      }
      candidates.push(addr.address);
    }
  }
  return candidates[0] ?? null;
}

export function detectUserFirstName(): string {
  if (process.env.MULTIPLAYER_USER?.trim()) {
    return process.env.MULTIPLAYER_USER.trim();
  }
  try {
    const gitName = execFileSync("git", ["config", "user.name"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (gitName) {
      return gitName.split(/\s+/)[0]!;
    }
  } catch {
    // ignore
  }
  try {
    const user = os.userInfo().username;
    if (user) {
      return user.charAt(0).toUpperCase() + user.slice(1);
    }
  } catch {
    // ignore
  }
  return "Host";
}

export function openBrowser(url: string): void {
  if (process.env.MULTIPLAYER_NO_OPEN === "1") return;
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {
    // best-effort only
  }
}

/** A sleeping laptop would stop its AI, and the whole project if it's the host's. Ends with this process. */
export function keepAwake(): void {
  if (process.platform !== "darwin") return;
  const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
  child.on("error", () => {}); // then it sleeps as usual
  child.unref();
}

export function isCommandAvailable(bin: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [bin], {
      stdio: "ignore"
    });
    return true;
  } catch {
    return false;
  }
}

export async function startCloudflaredTunnel(
  localUrl: string,
  timeoutMs = 15_000
): Promise<TunnelHandle | null> {
  if (!isCommandAvailable("cloudflared")) {
    return null;
  }

  return new Promise<TunnelHandle | null>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(
        "cloudflared",
        ["tunnel", "--url", localUrl, "--no-autoupdate"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    const urlRe = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

    const cleanup = async () => {
      if (child.killed || child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          r();
        }, 1500);
        child.once("close", () => {
          clearTimeout(t);
          r();
        });
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void cleanup();
      resolve(null);
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      if (settled) return;
      const text = chunk.toString("utf8");
      const match = text.match(urlRe);
      if (match) {
        settled = true;
        clearTimeout(timer);
        resolve({
          publicUrl: match[0],
          provider: "cloudflared",
          close: cleanup
        });
      }
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
  });
}
