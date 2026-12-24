import { execFileSync, spawn } from "node:child_process";
import https from "node:https";
import os from "node:os";

export interface Tunnel {
  /** Its address, once that can be opened. Null if there won't be one. */
  ready: Promise<string | null>;
  /** Resolves when an address that worked has stopped working for good. */
  gone?: Promise<void>;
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
 * Whether an address of cloudflared can be opened yet. It asks Cloudflare itself rather than looking the
 * address up: whoever does that too early is told it doesn't exist, and their computer or router
 * remembers that for minutes. Its servers don't all hear of a new address at once, so it asks a few.
 */
export async function isTunnelOpen(host: string): Promise<boolean> {
  return (await Promise.all(Array.from({ length: 4 }, () => answersFor(host)))).every(Boolean);
}

/** Null if Cloudflare can't be asked, such as while this computer is offline. */
function answersFor(host: string, edge = "trycloudflare.com"): Promise<boolean | null> {
  return new Promise((resolve) => {
    const req = https.get({ host: edge, servername: host, path: "/health", headers: { host }, agent: false, timeout: 4000 }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 500); // 530 until it exists
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

/** How often in a row an address has to work before anyone gets it. */
const STEADY = 5;
/** And how often in a row Cloudflare has to say it's gone before there is a new one, which nobody has yet. */
const GONE = 5;

/**
 * Asks cloudflared for an address that works from anywhere. It is named within seconds, but Cloudflare
 * can take many minutes before it works everywhere, so `ready` waits until it has worked a few times in
 * a row. Null if cloudflared isn't installed.
 */
export function startTunnel(localUrl: string, options: {
  isOpen?: (host: string) => Promise<boolean>;
  /** Null if nobody can tell. */
  stillOpen?: (host: string) => Promise<boolean | null>;
  nameTimeoutMs?: number;
  pollMs?: number;
  checkMs?: number;
} = {}): Tunnel | null {
  const { isOpen = isTunnelOpen, stillOpen = answersFor, nameTimeoutMs = 30_000, pollMs = 1000, checkMs = 30_000 } = options;
  if (!isCommandAvailable("cloudflared")) return null;
  const child = spawn("cloudflared", ["tunnel", "--url", localUrl, "--no-autoupdate"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  // The address must not outlive this program, however it stops.
  const endToo = () => void child.kill("SIGKILL");
  process.once("exit", endToo);
  let ended = false;
  const end = new Promise<void>((resolve) => {
    const done = () => {
      ended = true;
      process.off("exit", endToo);
      resolve();
    };
    child.once("error", done);
    child.once("close", done);
  });

  const named = new Promise<string | null>((resolve) => {
    let said = "";
    const onData = (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-4000);
      // Its own address for asking for one turns up in error messages.
      const url = said.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i)?.[0];
      if (url) resolve(url);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    void end.then(() => resolve(null));
    setTimeout(() => resolve(null), nameTimeoutMs).unref();
  });

  const close = async () => {
    if (ended) return;
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 1500);
    await end;
    clearTimeout(force);
  };

  const ready = named.then(async (url) => {
    let inARow = 0;
    while (url && !ended) {
      inARow = (await isOpen(new URL(url).hostname)) ? inARow + 1 : 0;
      if (inARow >= STEADY) return ended ? null : url;
      await Promise.race([end, new Promise((r) => setTimeout(r, pollMs))]);
    }
    await close();
    return null;
  });

  // cloudflared can stop, or go on running with an address Cloudflare forgot while the computer slept.
  const gone = ready.then(async (url) => {
    let failed = 0;
    while (url && !ended && failed < GONE) {
      let timer!: NodeJS.Timeout;
      await Promise.race([end, new Promise((r) => (timer = setTimeout(r, checkMs)).unref())]);
      clearTimeout(timer);
      if (ended) break;
      const open = await stillOpen(new URL(url).hostname);
      failed = open === false ? failed + 1 : open ? 0 : failed;
    }
    await close();
  });

  return { ready, gone, close };
}
