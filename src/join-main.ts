import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentWorker, AgentWorkerOptions } from "./agent-worker.js";
import { readChanges } from "./changes.js";
import { ClientError, RoomClient } from "./client.js";
import { checkT3 } from "./t3-driver.js";
import { detectT3Theme } from "./t3-theme.js";
import { detectUserFirstName, keepAwake, openBrowser } from "./tunnel.js";

export interface JoinScriptConfig {
  serverUrl: string;
  roomId: string;
  token: string;
  name?: string;
  role?: string;
  project?: string;
  branch?: string;
  worktree?: string;
  provider?: string;
  model?: string;
  noOpen?: boolean;
}

export type JoinOptions = JoinScriptConfig & {
  userName?: string;
  /** Don't show teammates what changed in this folder. */
  hideChanges?: boolean;
} & Pick<AgentWorkerOptions, "modelOptions" | "existingThreadId" | "baseDir" | "turnTimeoutMs">;

/** One line of progress for the terminal window that keeps the AI connected. */
export function sayStatus(line: string): void {
  const clock = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  console.log(`  ${clock}  ${line}`);
}

const KEYS_FILE = () => process.env.MULTIPLAYER_KEYS_FILE || path.join(os.homedir(), ".multiplayer", "keys.json");

function savedKeys(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(KEYS_FILE(), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

/** Remembered on this computer, so the host only has to let you in once. */
function saveKey(roomId: string, key: string): void {
  try {
    const file = KEYS_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...savedKeys(), [roomId]: key }, null, 2), { mode: 0o600 });
  } catch {
    // They'd have to ask again next time.
  }
}

/** Turns an invite into a key of your own, which takes a click from the host the first time. */
export async function getIn(client: RoomClient, roomId: string, userName: string, pollMs = 1500): Promise<{ client: RoomClient; key?: string; name: string }> {
  const { role, name } = await client.getAccess(roomId);
  if (role === "watcher") throw new Error("this link is only for watching. Ask your teammate for the invite.");
  if (role !== "invited") return { client, name: name ?? userName };

  const saved = savedKeys()[roomId];
  if (saved) {
    const mine = client.withToken(saved);
    const access = await mine.getAccess(roomId).catch(() => null);
    if (access?.role === "member") return { client: mine, key: saved, name: access.name ?? userName };
  }

  let { key } = await client.requestAccess(roomId, userName);
  console.log(`\n  Asked the host to let you in as ${userName}. Waiting…`);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const mine = client.withToken(key);
    let access;
    try {
      access = await mine.getAccess(roomId);
    } catch (err) {
      if (!(err instanceof ClientError)) continue; // the connection dropped; the host may be back in a moment
      // The host restarted meanwhile, which forgets who was waiting.
      if (err.statusCode === 401) ({ key } = await client.requestAccess(roomId, userName));
      continue;
    }
    if (access.role === "declined") throw new Error("the host didn't let you in.");
    if (access.role !== "member") continue;
    saveKey(roomId, key);
    return { client: mine, key, name: access.name ?? userName };
  }
}

function whyNot(err: unknown): string {
  const why = err instanceof Error ? err.message : String(err);
  if (/already active/i.test(why)) return "your AI is already connected from another window.";
  if (err instanceof ClientError && (err.statusCode === 401 || err.statusCode === 404)) {
    return "this invite no longer works. Ask your teammate for a new one.";
  }
  return /fetch failed/i.test(why) ? "the project isn't reachable. Is your teammate still running it?" : why;
}

/** Connects the local T3 Code to a project and stays until the owner quits. */
export async function runJoin(options: JoinOptions): Promise<void> {
  const env = process.env;
  const serverUrl = options.serverUrl.replace(/\/+$/, "");
  const project = path.resolve(env.MULTIPLAYER_PROJECT || options.project || process.cwd());
  const branch = env.MULTIPLAYER_BRANCH || options.branch;
  const worktree = env.MULTIPLAYER_WORKTREE || options.worktree || (branch ? "main" : undefined);
  const shareChanges = !options.hideChanges && env.MULTIPLAYER_HIDE_CHANGES !== "1" && !worktree;

  const { fatal, note } = await checkT3(project, options.baseDir);
  if (fatal) throw new Error(fatal);

  const invited = new RoomClient({ serverUrl, token: options.token });
  const { client, key, name: userName } = await getIn(invited, options.roomId, options.userName ?? detectUserFirstName()).catch(
    (err: unknown) => {
      throw new Error(`Couldn't join: ${whyNot(err)}`);
    }
  );
  const token = key ?? options.token;
  const name = env.MULTIPLAYER_NAME || options.name || `${userName}'s AI`;

  let quit!: (code: number) => void;
  const done = new Promise<number>((resolve) => (quit = resolve));
  const worker = new AgentWorker({
    ...options,
    client,
    name,
    role: env.MULTIPLAYER_ROLE || options.role,
    ownerName: userName,
    project,
    branch,
    worktree,
    provider: env.MULTIPLAYER_PROVIDER || options.provider,
    model: env.MULTIPLAYER_MODEL || options.model,
    readTheme: detectT3Theme,
    readChanges: shareChanges ? () => readChanges(project) : undefined,
    onStatus: sayStatus,
    onGone: () => {
      console.error("  This project is no longer available. Ask your teammate for a new invite.");
      quit(1);
    }
  });

  try {
    await worker.start();
  } catch (err) {
    throw new Error(`Couldn't join: ${whyNot(err)}`);
  }

  process.once("SIGINT", () => quit(0));
  process.once("SIGTERM", () => quit(0));

  const hash = new URLSearchParams({ token, name: userName });
  const webUrl = `${serverUrl}/r/${encodeURIComponent(options.roomId)}#${hash}`;
  console.log(`
  ${name} is connected. Leave this window open while you work.
  Your teammates can give it tasks. To OK each one first, turn off "Auto-run lead's tasks" on your page.
  ${shareChanges ? "They can see what changes in this folder. Ignored files and secrets like .env stay private.\n  " : ""}Press Ctrl+C to disconnect.

  Your page (this link is only for you): ${webUrl}
`);
  keepAwake();
  if (note) sayStatus(note);
  if (!options.noOpen && env.MULTIPLAYER_NO_OPEN !== "1") openBrowser(webUrl);

  const code = await done;
  await worker.stop();
  process.exit(code);
}
