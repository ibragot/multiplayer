import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import { boardCommand } from "./board-command.js";

/** What an AI can do on the team board while it works. Every answer is text for the AI to read. */
export interface BoardActions {
  read(): string;
  /** Who does what, to answer questions about the team. */
  team(): string;
  post(text: string): Promise<string>;
  take(targets: string[]): Promise<string>;
  release(targets: string[]): Promise<string>;
  assign(teammate: string, task: string): Promise<string>;
  complete(task: string): Promise<string>;
  goal(goal: string): Promise<string>;
  /** Who has which lane. */
  lanes(): string;
  lane(teammate: string, name: string, folders: string[]): Promise<string>;
  endLane(shipped: string): Promise<string>;
  handBack(task: string, reason: string): Promise<string>;
}

export interface Board {
  /** What the AI types to use it. */
  command: string;
  close(): Promise<void>;
}

const MAX_POST_BYTES = 64 * 1024;

export const boardDir = (dataDir: string | null | undefined): string | undefined => (dataDir ? path.join(dataDir, "board") : undefined);

const inShell = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_POST_BYTES) throw new Error("That's too long for the board. Keep it to a few lines.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Gives the AI on this computer a command of its own for the team board. The command only reaches
 * this process, and can do nothing but what `actions` offers: the project's keys stay out of it.
 */
export async function openBoard(dir: string, id: string, folder: string, actions: BoardActions): Promise<Board> {
  const key = crypto.randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${key}`);
  const server = http.createServer((req, res) => {
    const answer = (status: number, text: string) => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(text);
    };
    const given = Buffer.from(req.headers.authorization ?? "");
    if (req.method !== "POST" || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      req.resume();
      return answer(403, "Not allowed.");
    }
    void (async () => {
      const { action, text = "", targets = [] } = JSON.parse(await readBody(req)) as { action: string; text?: string; targets?: string[] };
      if (action === "read") return actions.read();
      if (action === "team") return actions.team();
      if (action === "post") return actions.post(String(text));
      if (action === "take") return actions.take(targets.map(String));
      if (action === "release") return actions.release(targets.map(String));
      if (action === "assign") return actions.assign(String(targets[0] ?? ""), String(text));
      if (action === "complete") return actions.complete(String(text));
      if (action === "goal") return actions.goal(String(text));
      if (action === "lanes") return actions.lanes();
      if (action === "lane") return actions.lane(String(targets[0] ?? ""), String(text), targets.slice(1).map(String));
      if (action === "lane-done") return actions.endLane(String(text));
      if (action === "hand-back") return actions.handBack(String(targets[0] ?? ""), String(text));
      throw new Error(`There is no "${action}".`);
    })().then(
      (text) => answer(200, text),
      (err: unknown) => answer(400, err instanceof Error ? err.message : String(err))
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();

  const { port } = server.address() as AddressInfo;
  const windows = process.platform === "win32";
  const file = path.join(dir, windows ? `${id}.cjs` : id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A shell script up to the first line's end and JavaScript after it, so it runs with this very Node.
  const start = windows ? "" : `#!/bin/sh\n":" //; exec ${inShell(process.execPath)} "$0" "$@"\n`;
  fs.writeFileSync(file, `${start}${boardCommand.toString()}\nvoid boardCommand(${port}, "${key}");\n`, { mode: 0o700 });
  fs.chmodSync(file, 0o700); // an older file keeps its mode otherwise
  // For the tools of T3 Code's other chats, which find it by the folder they work in.
  const about = path.join(dir, `${id}.json`);
  fs.writeFileSync(about, JSON.stringify({ folder, port, key }), { mode: 0o600 });

  return {
    // Means the same in PowerShell, cmd and the bash some AIs use on Windows.
    command: windows ? `node "${file.replaceAll("\\", "/")}"` : inShell(file),
    async close() {
      for (const written of [file, about]) {
        try {
          // Another window may have taken over with a key of its own.
          if (fs.readFileSync(written, "utf8").includes(key)) fs.rmSync(written);
        } catch {
          // gone already
        }
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
