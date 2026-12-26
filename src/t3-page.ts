import fs from "node:fs";
import http, { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import net, { AddressInfo } from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";
import { spawnT3 } from "./command.js";
import { t3Home } from "./projects.js";
import { readT3Look } from "./t3-theme.js";

export interface T3PageOptions {
  /** The port to use if it's free. T3 Code keeps its page's settings per address, so it should stay the same. */
  port?: number;
  /** Where the team panel comes from. */
  panelOrigin: string;
  webDir: string;
  baseDir?: string;
}

/** Whatever starts with this is ours, the rest is T3 Code's. */
const OURS = "/__multiplayer/";
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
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

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** It loads itself again by script: "refresh" does nothing at an address with something behind a #. */
const waitingPage = (panel: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><noscript><meta http-equiv="refresh" content="3"></noscript><script>setTimeout(() => location.reload(), 3000)</script><title>Multiplayer</title>
<style>:root{color-scheme:light dark}body{margin:0;height:100vh;display:grid;place-content:center;text-align:center;font:15px/1.5 system-ui,sans-serif}h1{font-size:20px;margin:0 0 6px}p{margin:0;opacity:.7}a{color:inherit}</style></head>
<body><main><h1>Open T3 Code</h1><p>This page goes on by itself once it's running.</p><p style="margin-top:14px"><a href="${escapeHtml(panel)}/?plain">Go on without it</a></p></main></body></html>`;

/**
 * T3 Code's own page with the team next to it. Everything in the middle comes from the T3 Code on
 * this computer, unchanged, so it has all of its features and follows its updates. This only passes
 * it on under an address of its own, and adds one script that puts the team panel beside it.
 *
 * T3 Code's page can run commands, so this only answers this computer, keeps every protection T3 Code
 * has, and leaves signing in to T3 Code. What teammates write stays in the panel, which is another
 * origin and can't reach into the page.
 */
export class T3Page {
  url = "";
  private readonly server = http.createServer((req, res) => this.handle(req, res));
  private readonly sockets = new Set<Duplex>();

  private constructor(private readonly options: T3PageOptions) {
    this.server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(req, socket, head));
  }

  static async start(options: T3PageOptions): Promise<T3Page> {
    const page = new T3Page(options);
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        page.server.once("error", reject);
        page.server.listen(port, "127.0.0.1", () => {
          page.server.off("error", reject);
          resolve();
        });
      });
    await listen(options.port ?? 0).catch(() => listen(0));
    page.url = `http://127.0.0.1:${(page.server.address() as AddressInfo).port}`;
    return page;
  }

  /** The address to open, or why there is none. `closed` means T3 Code isn't running. Signs the browser in through T3 Code itself if it isn't yet. */
  async link(headers: IncomingHttpHeaders): Promise<{ url: string; closed?: true } | { problem: string }> {
    const t3 = t3Server(this.options.baseDir);
    const session = t3 && (await this.ask(t3, headers.cookie));
    if (!session) return { url: `${this.url}/`, closed: true }; // it says to open T3 Code, and goes on by itself
    if (session.authenticated === true) return { url: `${this.url}/` };
    const credential = await createPairing(this.options.baseDir);
    return credential ? { url: `${this.url}/pair#${new URLSearchParams({ token: credential })}` } : { problem: "This version of T3 Code didn't let Multiplayer in." };
  }

  private ask(t3: { host: string; port: number }, cookie?: string): Promise<{ authenticated?: unknown } | null> {
    return new Promise((resolve) => {
      const req = http.get({ ...t3, path: "/api/auth/session", headers: cookie ? { cookie } : {}, timeout: 5000 }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          try {
            const session = JSON.parse(body) as { authenticated?: unknown };
            resolve(session && typeof session === "object" && "authenticated" in session ? session : null);
          } catch {
            resolve(null);
          }
        });
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
    });
  }

  /** Other websites can point a name of their own at this computer, and tunnels can lead here. Neither gets anything. */
  private isOwn(req: IncomingMessage): boolean {
    const own = [this.url.slice("http://".length), this.url.replace("http://127.0.0.1", "localhost")];
    return own.includes(req.headers.host ?? "") && req.headers["x-forwarded-for"] === undefined && req.headers["cf-connecting-ip"] === undefined;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (!this.isOwn(req)) {
      res.writeHead(404).end();
      return;
    }
    if (req.url?.startsWith(OURS)) return this.ours(req, res);

    const wantsPage = req.method === "GET" && (req.headers.accept ?? "").includes("text/html");
    const unreachable = () => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
      res.end(wantsPage ? waitingPage(this.options.panelOrigin) : "");
    };
    const t3 = t3Server(this.options.baseDir);
    if (!t3) return unreachable();

    const headers = { ...req.headers };
    if (wantsPage) for (const name of ["accept-encoding", "if-none-match", "if-modified-since"]) delete headers[name];
    const up = http.request({ ...t3, method: req.method, path: req.url, headers }, (answer) => {
      const status = answer.statusCode ?? 502;
      if (!wantsPage || !/^text\/html\b/i.test(answer.headers["content-type"] ?? "") || answer.headers["content-encoding"]) {
        res.writeHead(status, answer.headers);
        answer.pipe(res);
        answer.on("error", () => res.destroy());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      answer.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_PAGE_BYTES) answer.destroy();
        else chunks.push(chunk);
      });
      answer.on("error", () => res.destroy());
      answer.on("close", () => size > MAX_PAGE_BYTES && res.destroy());
      answer.on("end", () => {
        const page = Buffer.from(addPanel(Buffer.concat(chunks).toString("utf8")));
        const { etag: _etag, "last-modified": _modified, "transfer-encoding": _encoding, ...kept } = answer.headers;
        res.writeHead(status, { ...kept, "content-length": page.length, "cache-control": "no-store" });
        res.end(page);
      });
    });
    up.on("error", unreachable);
    res.on("close", () => up.destroy());
    req.pipe(up);
  }

  /** T3 Code's page talks to it over a WebSocket. It goes through as it is, with the page's own address, which T3 Code checks. */
  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    const t3 = this.isOwn(req) ? t3Server(this.options.baseDir) : null;
    if (!t3) return void socket.destroy();
    const up = net.connect(t3.port, t3.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      up.write(head);
      up.pipe(socket).pipe(up);
    });
    up.setNoDelay(true);
    (socket as net.Socket).setNoDelay?.(true);
    this.sockets.add(socket);
    up.on("error", () => socket.destroy());
    up.on("close", () => socket.destroy());
    socket.on("close", () => {
      this.sockets.delete(socket);
      up.destroy();
    });
  }

  private ours(req: IncomingMessage, res: ServerResponse): void {
    const name = req.url!.slice(OURS.length).replace(/\?.*$/, "");
    const type = { "frame.js": "application/javascript; charset=utf-8", "frame.css": "text/css; charset=utf-8", "icon.svg": "image/svg+xml" }[name];
    // It says how this person set up their T3 Code, so pages of other sites can't include it.
    const site = req.headers["sec-fetch-site"];
    if (!type || (site !== undefined && site !== "same-origin")) {
      res.writeHead(404).end();
      return;
    }
    let body = fs.readFileSync(path.join(this.options.webDir, name), "utf8");
    if (name === "frame.js") {
      const config = { panel: this.options.panelOrigin, look: site === "same-origin" ? readT3Look(this.options.baseDir) : {} };
      body = body.replace("__CONFIG__", () => JSON.stringify(config).replace(/[\u2028\u2029]/g, ""));
    }
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
    res.end(body);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** The script comes first, so the page starts in the right colours and never without its panel. */
export function addPanel(html: string): string {
  const tags = `<link rel="stylesheet" href="${OURS}frame.css"><script src="${OURS}frame.js"></script>`;
  return /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, (head) => head + tags) : html;
}

/** Asks T3 Code for a one-time code for this browser, the same way `t3 auth pairing create` does for a phone. */
function createPairing(baseDir?: string): Promise<string | null> {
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
