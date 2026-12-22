import { ChildProcess, execFileSync, spawn } from "node:child_process";
import dns from "node:dns";
import os from "node:os";

export interface TunnelHandle {
  publicUrl: string;
  provider: "cloudflared";
  close(): Promise<void>;
}

/** The address teammates on the same Wi-Fi can reach, rather than one of a virtual machine or VPN. */
export function detectLanIp(ifaces = os.networkInterfaces()): string | null {
  const rank = (name: string) =>
    /^(?:en0|eth0|wlan0|wlp\w+|wi-?fi|wlan)$/i.test(name) ? 0 : /^(?:enp\w+|ethernet)$/i.test(name) ? 1 : /virtual|vethernet|vmware|vbox|wsl|docker|^(?:br-|bridge|utun|tun|tap|veth)/i.test(name) ? 3 : 2;
  const found = Object.entries(ifaces).flatMap(([name, list]) =>
    (list ?? [])
      .filter((addr) => addr.family === "IPv4" && !addr.internal && !addr.address.startsWith("169.254."))
      .map((addr) => ({ address: addr.address, rank: rank(name) }))
  );
  return found.sort((a, b) => a.rank - b.rank)[0]?.address ?? null;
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
      // `start` would take the & in a link for the end of a command.
      spawn("rundll32", ["url.dll,FileProtocolHandler", url], { stdio: "ignore", detached: true }).unref();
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

/**
 * cloudflared names its address a few seconds before that exists. Whoever opens it too early is told
 * there's no such address, and their computer or router remembers that for minutes. So this asks the
 * name servers in charge of it, which nobody else's lookups go through, and gives up quietly.
 */
export async function addressExists(host: string, timeoutMs = 40_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
  try {
    const names = await resolver.resolveNs(host.split(".").slice(-2).join("."));
    resolver.setServers((await Promise.all(names.slice(0, 2).map((n) => resolver.resolve4(n)))).flat());
  } catch {
    return false; // this network only lets its own name servers be asked
  }
  let failures = 0;
  while (Date.now() < end && failures < 3) {
    try {
      if ((await resolver.resolve4(host)).length > 0) return true;
    } catch (err) {
      if (!["ENOTFOUND", "ENODATA"].includes((err as NodeJS.ErrnoException).code ?? "")) failures++;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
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
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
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
        const tunnel: TunnelHandle = { publicUrl: match[0], provider: "cloudflared", close: cleanup };
        void addressExists(new URL(match[0]).hostname).then(async (exists) => {
          if (!exists) await new Promise((r) => setTimeout(r, 5000)); // couldn't tell, but it usually exists by then
          resolve(tunnel);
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
