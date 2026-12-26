import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentWorker, AgentWorkerOptions } from "./agent-worker.js";
import { boardDir } from "./board.js";
import { changesIn } from "./changes.js";
import { ClientError, NOT_REACHABLE, RoomClient, getThrough } from "./client.js";
import { NoCopyError } from "./projects.js";
import { cleanLine } from "./protocol.js";
import { saveFile } from "./save.js";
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
} & Pick<AgentWorkerOptions, "modelOptions" | "existingThreadId" | "baseDir" | "turnTimeoutMs" | "boardDir" | "consent">;

/** One line of progress for the terminal window that keeps the AI connected. */
export function sayStatus(line: string): void {
  const clock = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  console.log(`  ${clock}  ${cleanLine(line)}`);
}

const KEYS_FILE = () => process.env.MULTIPLAYER_KEYS_FILE || path.join(os.homedir(), ".multiplayer", "keys.json");

interface SavedKey {
  key: string;
  /** Where it was used last. */
  from?: string;
}

function savedKeys(): Record<string, SavedKey | string> {
  try {
    return JSON.parse(fs.readFileSync(KEYS_FILE(), "utf8")) as Record<string, SavedKey | string>;
  } catch {
    return {};
  }
}

/** Remembered on this computer, so the host only has to let you in once. */
function saveKey(roomId: string, saved: SavedKey): void {
  try {
    const file = KEYS_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    saveFile(file, JSON.stringify({ ...savedKeys(), [roomId]: saved }, null, 2));
  } catch {
    // They'd have to ask again next time.
  }
}

/** After leaving, coming back takes a click from the host again. */
export function forgetKey(roomId: string): void {
  const { [roomId]: gone, ...others } = savedKeys();
  if (!gone) return;
  try {
    saveFile(KEYS_FILE(), JSON.stringify(others, null, 2));
  } catch {
    // The host took it back as well.
  }
}

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("base64url");

/**
 * A project gets a new address when its host starts again, but anyone can put its id in a link of their
 * own. So before a saved key goes to a new address, whoever is there has to show that they know it.
 */
async function isSameHost(client: RoomClient, roomId: string, key: string): Promise<boolean> {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const known = sha256(key); // what a host keeps of a key
  const expected = crypto.createHmac("sha256", known).update(`${nonce}\n${client.serverUrl}`).digest("base64url");
  return (await getThrough(() => client.proveKey(roomId, sha256(known), nonce), { forMs: 3000 }).catch(() => "")) === expected;
}

export interface WaitOptions {
  /** Called when it's up to the host, with the name they see. */
  onWaiting?: (name: string) => void;
  signal?: AbortSignal;
  pollMs?: number;
}

/** Turns an invite into a key of your own, which takes a click from the host the first time. */
export async function getIn(
  client: RoomClient,
  roomId: string,
  userName: string,
  { onWaiting, signal, pollMs = 1500 }: WaitOptions = {}
): Promise<{ client: RoomClient; key?: string; name: string; roomName: string }> {
  const { role, name, roomName } = await getThrough(() => client.getAccess(roomId), { forMs: 8000 });
  if (role === "watcher") throw new Error("this link is only for watching. Ask your teammate for the invite.");
  if (role !== "invited") return { client, name: name ?? userName, roomName };

  const found = Object.hasOwn(savedKeys(), roomId) ? savedKeys()[roomId]! : undefined;
  const saved = typeof found === "string" ? { key: found } : found;
  if (saved && (saved.from === client.serverUrl || (await isSameHost(client, roomId, saved.key)))) {
    const mine = client.withToken(saved.key);
    const access = await getThrough(() => mine.getAccess(roomId), { forMs: 8000 }).catch(() => null);
    if (access?.role === "member") {
      saveKey(roomId, { key: saved.key, from: client.serverUrl });
      return { client: mine, key: saved.key, name: access.name ?? userName, roomName };
    }
  }

  const ask = () => {
    const onceId = crypto.randomUUID();
    return getThrough(() => client.requestAccess(roomId, userName, onceId), { forMs: 15_000 });
  };
  let { key } = await ask();
  onWaiting?.(userName);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    signal?.throwIfAborted();
    const mine = client.withToken(key);
    let access;
    try {
      access = await mine.getAccess(roomId);
    } catch (err) {
      if (!(err instanceof ClientError)) continue; // the connection dropped; the host may be back in a moment
      // The host restarted meanwhile, which forgets who was waiting.
      if (err.statusCode === 401) ({ key } = await ask());
      continue;
    }
    if (access.role === "declined") throw new Error("the host didn't let you in.");
    if (access.role !== "member") continue;
    signal?.throwIfAborted();
    saveKey(roomId, { key, from: client.serverUrl });
    return { client: mine, key, name: access.name ?? userName, roomName };
  }
}

function whyNot(err: unknown): string {
  const why = err instanceof Error ? err.message : String(err);
  if (/already active/i.test(why)) return "your AI is already connected from another window.";
  if (err instanceof ClientError && (err.statusCode === 401 || err.statusCode === 404)) {
    return "this invite no longer works. Ask your teammate for a new one.";
  }
  if (/fetch failed|terminated|due to timeout/i.test(why)) return NOT_REACHABLE;
  return why;
}

export interface JoinedProject {
  worker: AgentWorker;
  /** This person's own key to the project. */
  token: string;
  userName: string;
  roomName: string;
  agentName: string;
  sharesChanges: boolean;
  /** Something to know that doesn't stop anyone. */
  note?: string;
}

/** Connects the local T3 Code to a teammate's project. */
export async function connectToTeam(
  options: JoinOptions,
  hooks: WaitOptions & {
    onGone: () => void;
    onStatus?: (line: string) => void;
    /** Once they're let in: this person's copy of the project, made from the repository the host shares it through. */
    getCopy?: (repository: string | undefined) => Promise<string>;
  }
): Promise<JoinedProject> {
  const env = process.env;
  const serverUrl = options.serverUrl.replace(/\/+$/, "");
  let project = path.resolve(options.project || process.cwd());
  const branch = env.MULTIPLAYER_BRANCH || options.branch;
  const worktree = env.MULTIPLAYER_WORKTREE || options.worktree || (branch ? "main" : undefined);
  const sharesChanges = !options.hideChanges && env.MULTIPLAYER_HIDE_CHANGES !== "1" && !worktree;

  const { fatal, note } = await checkT3(project, options.baseDir);
  if (fatal) throw new Error(fatal);

  try {
    const invited = new RoomClient({ serverUrl, token: options.token });
    const { client, key, name: userName, roomName } = await getIn(invited, options.roomId, options.userName ?? detectUserFirstName(), hooks);
    if (hooks.getCopy) {
      project = await hooks.getCopy((await getThrough(() => client.getAccess(options.roomId), { forMs: 8000 })).repository);
      hooks.signal?.throwIfAborted();
    }
    const agentName = env.MULTIPLAYER_NAME || options.name || `${userName}'s AI`;
    const worker = new AgentWorker({
      ...options,
      client,
      name: agentName,
      role: env.MULTIPLAYER_ROLE || options.role,
      ownerName: userName,
      project,
      branch,
      worktree,
      provider: env.MULTIPLAYER_PROVIDER || options.provider,
      model: env.MULTIPLAYER_MODEL || options.model,
      readTheme: detectT3Theme,
      readChanges: sharesChanges ? changesIn(project) : undefined,
      boardDir: options.boardDir ?? boardDir(path.dirname(KEYS_FILE())),
      onStatus: hooks.onStatus ?? sayStatus,
      onGone: hooks.onGone
    });
    await worker.start();
    return { worker, token: key ?? options.token, userName, roomName, agentName, sharesChanges, note };
  } catch (err) {
    if (err instanceof NoCopyError) throw err;
    const why = whyNot(err);
    throw new Error(`Couldn't join: ${why[0]!.toLowerCase()}${why.slice(1)}`);
  }
}

/** Joins from a terminal and stays until the owner quits. */
export async function runJoin(options: JoinOptions): Promise<void> {
  let quit!: (code: number) => void;
  const done = new Promise<number>((resolve) => (quit = resolve));
  const { worker, token, userName, agentName, sharesChanges, note } = await connectToTeam(
    { ...options, project: process.env.MULTIPLAYER_PROJECT || options.project },
    {
      onWaiting: (name) => console.log(`\n  Asked the host to let you in as ${name}. Waiting…`),
      onGone: () => {
        console.error("  This project is no longer available. Ask your teammate for a new invite.");
        quit(1);
      }
    }
  );
  const hash = new URLSearchParams({ token, name: userName });
  const url = `${options.serverUrl.replace(/\/+$/, "")}/r/${encodeURIComponent(options.roomId)}#${hash}`;
  process.once("SIGINT", () => quit(0));
  process.once("SIGTERM", () => quit(0));
  if (process.platform === "win32") process.once("SIGHUP", () => quit(0)); // the window was closed

  console.log(`
  ${agentName} is connected. Leave this window open while you work.
  When a teammate wants it to do something, your page asks you first.
  ${sharesChanges ? "They can see what changes in this folder. Ignored files and secrets like .env stay private.\n  " : ""}Press Ctrl+C to disconnect.

  Your page (this link is only for you): ${url}
`);
  keepAwake();
  if (note) sayStatus(note);
  if (!options.noOpen && process.env.MULTIPLAYER_NO_OPEN !== "1") openBrowser(url);

  const code = await done;
  await worker.stop();
  process.exit(code);
}
