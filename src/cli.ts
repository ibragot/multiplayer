import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { AgentWorker } from "./agent-worker.js";
import { MultiplayerApp, findRunningApp, parseInviteLink } from "./app.js";
import { RoomClient } from "./client.js";
import {
  Claim,
  Message,
  Participant,
  PublicRoom,
  RoomEvent,
  RoomMode,
  RoomStatus,
  TurnPolicy
} from "./protocol.js";
import { looksLikeCode } from "./invite-code.js";
import { RoomServer, SERVER_VERSION, TURN_BATCH } from "./server.js";
import { runJoin, sayStatus } from "./join-main.js";
import { listProjects, projectAt } from "./projects.js";
import { detectT3Theme } from "./t3-theme.js";
import {
  keepAwake,
  openBrowser
} from "./tunnel.js";

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  "host",
  "port",
  "data-dir",
  "admin-token",
  "server",
  "token",
  "id",
  "name",
  "task",
  "rules",
  "mode",
  "policy",
  "max-turns",
  "project",
  "role",
  "machine",
  "provider",
  "model",
  "option",
  "worktree",
  "branch",
  "thread",
  "base-dir",
  "timeout-sec",
  "agent",
  "as",
  "reason",
  "lead",
  "room"
]);

const SWITCHES = new Set(["help", "hide-changes", "interactive", "json", "local", "new", "no-open", "only-tagged", "open-after", "plain", "trigger"]);

const unknownOption = (name: string) => new Error(`There's no option called --${name}. Run "npx t3-multiplayer --help" to see them all.`);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (!VALUE_FLAGS.has(key)) throw unknownOption(key);
        const list = flags.get(key) ?? [];
        list.push(val);
        flags.set(key, list);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (next === undefined) {
            throw new Error(`Missing value for --${key}`);
          }
          i++;
          const list = flags.get(key) ?? [];
          list.push(next);
          flags.set(key, list);
        } else if (SWITCHES.has(key)) {
          booleans.add(key);
        } else {
          throw unknownOption(key);
        }
      }
    } else if (arg === "-h") {
      booleans.add("help");
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags, booleans };
}

function getFlag(parsed: ParsedArgs, name: string, fallback?: string): string | undefined {
  const vals = parsed.flags.get(name);
  if (vals && vals.length > 0) return vals[vals.length - 1];
  return fallback;
}

function getFlagList(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function getIntFlag(parsed: ParsedArgs, name: string, fallback: number): number {
  const raw = getFlag(parsed, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--${name} needs a number, not "${raw}".`);
  }
  return n;
}

function getPort(parsed: ParsedArgs): number {
  const port = getIntFlag(parsed, "port", 4317);
  if (port > 65_535) throw new Error(`--port needs a number up to 65535, not ${port}.`);
  return port;
}

function defaultServerUrl(parsed: ParsedArgs): string {
  return getFlag(parsed, "server") ?? process.env.MULTIPLAYER_SERVER ?? "http://127.0.0.1:4317";
}

function defaultDataDir(parsed: ParsedArgs): string | null {
  const raw = getFlag(parsed, "data-dir") ?? process.env.MULTIPLAYER_DATA_DIR;
  if (raw === "memory" || raw === "none") return null;
  if (raw) return raw;
  return path.join(os.homedir(), ".multiplayer", "data");
}

function requireToken(parsed: ParsedArgs): string {
  const token = getFlag(parsed, "token") ?? process.env.MULTIPLAYER_TOKEN;
  if (!token) {
    throw new Error("Room join token required. Pass --token <token> or set MULTIPLAYER_TOKEN.");
  }
  return token;
}

interface AgentSpec {
  name: string;
  role?: string;
  provider?: string;
  model?: string;
  options: string[];
  worktree?: string;
  branch?: string;
  thread?: string;
  project?: string;
}

/**
 * Parses `--agent "Name:role=Architect:provider=codex:model=gpt-5:worktree=main:branch=feat/a"`
 */
export function parseAgentSpec(raw: string): AgentSpec {
  const parts = raw.split(":").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Empty --agent specification.");
  }
  const spec: AgentSpec = {
    name: parts[0]!,
    options: []
  };

  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      throw new Error(`Invalid --agent attribute "${part}". Expected key=value.`);
    }
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    switch (key) {
      case "role":
        spec.role = value;
        break;
      case "provider":
        spec.provider = value;
        break;
      case "model":
        spec.model = value;
        break;
      case "option":
        spec.options.push(value);
        break;
      case "worktree":
        spec.worktree = value;
        break;
      case "branch":
        spec.branch = value;
        break;
      case "thread":
        spec.thread = value;
        break;
      case "project":
        spec.project = value;
        break;
      default:
        throw new Error(`Unknown --agent attribute "${key}".`);
    }
  }
  return spec;
}

function formatMessageLine(msg: Message): string {
  const loc = msg.senderMachine ? ` @ ${msg.senderMachine}` : "";
  const doneBadge = msg.metadata?.done ? " [DONE]" : "";
  const latency =
    msg.metadata?.latencyMs !== undefined
      ? ` (${(msg.metadata.latencyMs / 1000).toFixed(1)}s)`
      : "";
  return `\n[#${msg.seq} ${msg.senderName}${loc}${doneBadge}${latency}]\n${msg.text}`;
}

function printHelp(): void {
  console.log(`Multiplayer: work on one project with your teammates and everyone's T3 Code AI.
An unofficial companion for T3 Code.

USAGE
  npx t3-multiplayer                    Opens the app on your latest project. Switch or join a team there.
  npx t3-multiplayer <code>             The same, with a teammate's code already filled in
  npx t3-multiplayer <project-folder>   Goes straight into that project

OPTIONS
  --hide-changes      Don't show teammates what changes in your project folder
  --as <name>         Your name (default: from git)
  --new               Start projects clean instead of picking up where they were left
  --only-tagged       Your team's AIs only read posts that name them (uses less of everyone's AI plan)
  --max-turns <n>     Pause a new project after this many AI turns (default 60, 0 for never)
  --local             Same Wi-Fi only, even if cloudflared is installed
  --plain             A simple page of its own instead of T3 Code's page with your team in it
  --no-open           Don't open the browser
  --port <number>     Default 4317

FOR SCRIPTS AND YOUR OWN SERVER
  join <invite-link>          Join from the terminal, with the project in this folder
  serve                       Run the server and web app only
  create                      Create a project on a running server
  join-agent <room-id>        Connect an AI to a project, with the owner's token
  chat <room-id>              Join as a person in the terminal
  start                       Two AIs on this computer, all in the terminal
  rooms, inspect, send, trigger, pause, resume, close
`);
}

/** Opens the app in the latest project, or in the given folder. */
/** A team depends on this window, so one surprise doesn't end it for everybody. */
function keepGoing(): void {
  const said = new Set<string>();
  const carryOn = (err: unknown) => {
    const why = err instanceof Error ? err.message : String(err);
    if (said.has(why)) return;
    said.add(why);
    console.error(`  Something went wrong, but Multiplayer goes on: ${why}`);
  };
  process.on("uncaughtException", carryOn);
  process.on("unhandledRejection", carryOn);
}

async function cmdApp(parsed: ParsedArgs, invite?: string): Promise<void> {
  const folder = getFlag(parsed, "project") ?? parsed.positionals[0];
  const dataDir = defaultDataDir(parsed);
  const fresh = parsed.booleans.has("new");
  const show = (url: string) => {
    if (!parsed.booleans.has("no-open")) openBrowser(url);
  };
  const out = (line = "") => console.log(line ? `  ${line}` : "");
  if (invite) parseInviteLink(invite); // complain here rather than on the page
  const here = projectAt(process.cwd(), await listProjects(getFlag(parsed, "base-dir")));
  const hints = { here: here?.path, invite };

  const running = await findRunningApp(dataDir);
  if (running) {
    if (folder) await running.open(path.resolve(folder), { fresh });
    const url = running.startUrl(folder ? { here: path.resolve(folder) } : hints);
    out();
    out("Multiplayer is already running in another terminal window. Opening it.");
    out(url);
    out();
    show(url);
    return;
  }

  const app = await MultiplayerApp.start({
    port: getPort(parsed),
    dataDir,
    localOnly: parsed.booleans.has("local"),
    onlyTagged: parsed.booleans.has("only-tagged"),
    hideChanges: parsed.booleans.has("hide-changes"),
    plain: parsed.booleans.has("plain"),
    userName: getFlag(parsed, "as"),
    agentName: getFlag(parsed, "name"),
    roomName: getFlag(parsed, "room"),
    task: getFlag(parsed, "task"),
    mode: getFlag(parsed, "mode") as RoomMode | undefined,
    policy: getFlag(parsed, "policy") as TurnPolicy | undefined,
    maxTurns: parsed.flags.has("max-turns") ? getIntFlag(parsed, "max-turns", TURN_BATCH) : undefined,
    role: getFlag(parsed, "role"),
    provider: getFlag(parsed, "provider"),
    model: getFlag(parsed, "model"),
    modelOptions: getFlagList(parsed, "option"),
    worktree: getFlag(parsed, "worktree"),
    branch: getFlag(parsed, "branch"),
    existingThreadId: getFlag(parsed, "thread"),
    baseDir: getFlag(parsed, "base-dir"),
    turnTimeoutMs: getIntFlag(parsed, "timeout-sec", 3600) * 1000,
    onStatus: sayStatus
  });
  const stopped = new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) process.exit(1); // asked twice, so don't wait for anything
      stopping = true;
      console.error("\n  Stopping. Run npx t3-multiplayer to pick up where you left off.");
      void app.close().finally(resolve);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    process.on("SIGHUP", stop); // the window was closed
  });

  try {
    if (!invite) app.prepareInvites();
    if (folder) await app.openFolder(folder, fresh);
    const url = app.startUrl(folder ? { here: path.resolve(folder) } : hints);
    out();
    out("Multiplayer is open in your browser. If not, open this link. It's only for you:");
    out(url);
    out();
    out("Leave this window open while you work. Press Ctrl+C to stop.");
    out();
    keepAwake();
    keepGoing();
    show(url);
  } catch (err) {
    await app.close();
    throw err;
  }
  await stopped;
  process.exit(0);
}

async function cmdJoinOneStep(parsed: ParsedArgs): Promise<void> {
  const invite = parsed.positionals[0];
  if (!invite) {
    throw new Error("Usage: npx t3-multiplayer join <invite-url> [--project .] [--name \"My AI\"]");
  }
  const { serverUrl, roomId, token } = parseInviteLink(invite);
  await runJoin({
    serverUrl,
    roomId,
    token,
    project: getFlag(parsed, "project"),
    userName: getFlag(parsed, "as"),
    name: getFlag(parsed, "name"),
    role: getFlag(parsed, "role"),
    provider: getFlag(parsed, "provider"),
    model: getFlag(parsed, "model"),
    modelOptions: getFlagList(parsed, "option"),
    worktree: getFlag(parsed, "worktree"),
    branch: getFlag(parsed, "branch"),
    existingThreadId: getFlag(parsed, "thread"),
    baseDir: getFlag(parsed, "base-dir"),
    turnTimeoutMs: getIntFlag(parsed, "timeout-sec", 3600) * 1000,
    noOpen: parsed.booleans.has("no-open"),
    hideChanges: parsed.booleans.has("hide-changes")
  });
}

async function cmdServe(parsed: ParsedArgs): Promise<void> {
  const host = getFlag(parsed, "host", "127.0.0.1")!;
  const port = getIntFlag(parsed, "port", 4317);
  const dataDir = defaultDataDir(parsed);
  const adminToken = getFlag(parsed, "admin-token") ?? process.env.MULTIPLAYER_ADMIN_TOKEN;

  const server = new RoomServer({ host, port, dataDir, adminToken });
  const info = await server.listen();

  console.log(`Multiplayer server listening on http://${info.host}:${info.port}`);
  console.log(`Web App UI:   ${info.url}`);
  console.log(`Health check: ${info.url}/health`);
  console.log(`Persistence:  ${dataDir ?? "in-memory only"}`);
  if (adminToken) {
    console.log("Admin auth:   enabled (MULTIPLAYER_ADMIN_TOKEN / --admin-token)");
  }
  console.log("Press Ctrl+C to stop.");

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      console.log("\nShutting down server...");
      void server.close().finally(() => resolve());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function cmdCreate(parsed: ParsedArgs): Promise<void> {
  const serverUrl = defaultServerUrl(parsed);
  const adminToken = getFlag(parsed, "admin-token") ?? process.env.MULTIPLAYER_ADMIN_TOKEN;
  const task = getFlag(parsed, "task") ?? parsed.positionals.join(" ").trim();
  if (!task) {
    throw new Error("Room task is required. Pass --task \"...\"");
  }

  const client = new RoomClient({ serverUrl, token: adminToken });
  const res = await client.createRoom({
    id: getFlag(parsed, "id"),
    name: getFlag(parsed, "name"),
    task,
    rules: getFlag(parsed, "rules"),
    mode: getFlag(parsed, "mode") as RoomMode | undefined,
    turnPolicy: getFlag(parsed, "policy") as TurnPolicy | undefined,
    maxTurns: parsed.flags.has("max-turns") ? getIntFlag(parsed, "max-turns", 20) : undefined
  });

  if (parsed.booleans.has("json")) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(`Created room: ${res.room.name} (${res.room.id})`);
  console.log(`Mode:         ${res.room.mode} | Policy: ${res.room.turnPolicy} | Max turns: ${res.room.maxTurns}`);
  console.log(`Join token:   ${res.joinToken}`);
  console.log(`Web App URL:  ${serverUrl}/r/${res.room.id}#token=${res.joinToken}`);
  console.log("");
  console.log("Join an agent from this or another machine:");
  console.log(
    `  npx t3-multiplayer join-agent ${res.room.id} --server ${serverUrl} --token ${res.joinToken} --name "Agent A" --project .`
  );
  console.log("");
  console.log("Join as a human in terminal chat:");
  console.log(
    `  npx t3-multiplayer chat ${res.room.id} --server ${serverUrl} --token ${res.joinToken} --name "${os.userInfo().username}"`
  );
}

async function cmdJoinAgent(parsed: ParsedArgs): Promise<void> {
  const roomId = parsed.positionals[0];
  if (!roomId) {
    throw new Error("Usage: npx t3-multiplayer join-agent <room-id> --token <token> --name <agent-name> [--project .]");
  }

  const serverUrl = defaultServerUrl(parsed);
  const token = requireToken(parsed);
  const name = getFlag(parsed, "name");
  if (!name) {
    throw new Error("Agent name is required (--name).");
  }

  const client = new RoomClient({ serverUrl, token });
  const worker = new AgentWorker({
    client,
    roomId,
    name,
    project: getFlag(parsed, "project", ".")!,
    role: getFlag(parsed, "role"),
    machine: getFlag(parsed, "machine", os.hostname()),
    provider: getFlag(parsed, "provider"),
    model: getFlag(parsed, "model"),
    modelOptions: getFlagList(parsed, "option"),
    worktree: getFlag(parsed, "worktree"),
    branch: getFlag(parsed, "branch"),
    existingThreadId: getFlag(parsed, "thread"),
    baseDir: getFlag(parsed, "base-dir"),
    turnTimeoutMs: getIntFlag(parsed, "timeout-sec", 3600) * 1000,
    readTheme: detectT3Theme,
    onLog: (line) => console.error(line)
  });

  // Also print live room messages to stdout
  const sub = client.subscribe(roomId, (ev) => {
    if (ev.type === "message.created") {
      console.log(formatMessageLine(ev.data as Message));
    }
  });
  await sub.ready;

  await worker.start();

  if (parsed.booleans.has("trigger")) {
    await client.triggerTurn(roomId, { participantName: name, reason: "joined with --trigger" });
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      console.error(`\n[${name}] leaving room...`);
      sub.close();
      void worker.stop().finally(() => resolve());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function cmdChat(parsed: ParsedArgs): Promise<void> {
  const roomId = parsed.positionals[0];
  if (!roomId) {
    throw new Error("Usage: npx t3-multiplayer chat <room-id> --token <token> [--name <your-name>]");
  }

  const serverUrl = defaultServerUrl(parsed);
  const token = requireToken(parsed);
  const name = getFlag(parsed, "name", os.userInfo().username || "Human")!;
  const machine = getFlag(parsed, "machine", os.hostname())!;

  const client = new RoomClient({ serverUrl, token });
  const joined = await client.joinRoom(roomId, {
    name,
    kind: "human",
    machine
  });

  const me = joined.participant;
  let snapshot = joined.snapshot;
  const participants = new Map<string, Participant>(
    snapshot.participants.map((p) => [p.id, p])
  );
  const claims = new Map<string, Claim>(snapshot.claims.map((c) => [c.id, c]));

  console.log(`=== Joined "${snapshot.room.name}" (${roomId}) as ${me.name} ===`);
  console.log(`Task: ${snapshot.room.task}`);
  console.log(`Status: ${snapshot.room.status} | Mode: ${snapshot.room.mode} | Policy: ${snapshot.room.turnPolicy}`);
  console.log(`Type a message and press Enter. Type /help for room commands.`);

  for (const m of snapshot.messages) {
    console.log(formatMessageLine(m));
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `\n${me.name}> `
  });

  const printAsync = (text: string) => {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    console.log(text);
    rl.prompt(true);
  };

  const sub = client.subscribe(roomId, (ev: RoomEvent) => {
    switch (ev.type) {
      case "message.created": {
        const msg = ev.data as Message;
        if (msg.senderId !== me.id) {
          printAsync(formatMessageLine(msg));
        }
        break;
      }
      case "participant.joined": {
        const p = ev.data as Participant;
        participants.set(p.id, p);
        if (p.id !== me.id) {
          printAsync(`* ${p.name} (${p.kind} @ ${p.machine}) joined.`);
        }
        break;
      }
      case "participant.updated": {
        const p = ev.data as Participant;
        participants.set(p.id, p);
        break;
      }
      case "participant.left": {
        const p = ev.data as Participant;
        participants.set(p.id, p);
        if (p.id !== me.id) {
          printAsync(`* ${p.name} left.`);
        }
        break;
      }
      case "claim.created": {
        const c = ev.data as Claim;
        claims.set(c.id, c);
        printAsync(`* Claimed: ${c.target} by ${c.ownerName}`);
        break;
      }
      case "claim.released": {
        const c = ev.data as Claim;
        claims.delete(c.id);
        printAsync(`* Released: ${c.target} (${c.ownerName})`);
        break;
      }
      case "room.updated": {
        const r = ev.data as PublicRoom;
        snapshot = { ...snapshot, room: r };
        printAsync(`* Room updated: status=${r.status}, turns=${r.turnCount}/${r.maxTurns}`);
        break;
      }
    }
  }, { participantId: me.id });
  await sub.ready;

  rl.prompt();

  await new Promise<void>((resolve) => {
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      sub.close();
      rl.close();
      void client.leaveRoom(roomId, me.id).catch(() => {}).finally(() => resolve());
    };

    rl.on("line", (rawLine) => {
      const line = rawLine.trim();
      if (!line) {
        rl.prompt();
        return;
      }

      void (async () => {
        try {
          if (line === "/quit" || line === "/exit") {
            finish();
            return;
          }
          if (line === "/help") {
            console.log(
              "Commands: /who, /claims, /trigger [agent], /pause, /resume, /close, /max-turns <n>, /quit"
            );
          } else if (line === "/who") {
            for (const p of participants.values()) {
              const thread = p.threadId ? ` thread=${p.threadId}` : "";
              const role = p.role ? ` role=${p.role}` : "";
              console.log(`- ${p.name} (${p.kind} @ ${p.machine}) [${p.status}]${role}${thread}`);
            }
          } else if (line === "/claims") {
            if (claims.size === 0) {
              console.log("No active claims.");
            } else {
              for (const c of claims.values()) {
                console.log(`- ${c.target} -> ${c.ownerName}`);
              }
            }
          } else if (line === "/pause") {
            await client.updateRoom(roomId, { status: "paused" });
          } else if (line === "/resume") {
            await client.updateRoom(roomId, { status: "open" });
          } else if (line === "/close") {
            await client.updateRoom(roomId, { status: "closed" });
          } else if (line.startsWith("/max-turns ")) {
            const n = Number.parseInt(line.slice("/max-turns ".length).trim(), 10);
            if (!Number.isFinite(n) || n < 0) {
              console.log("Usage: /max-turns <non-negative integer>");
            } else {
              await client.updateRoom(roomId, { maxTurns: n });
            }
          } else if (line === "/trigger" || line.startsWith("/trigger ")) {
            const target = line.slice("/trigger".length).trim() || undefined;
            const turn = await client.triggerTurn(roomId, {
              participantName: target,
              reason: `triggered by ${me.name}`
            });
            console.log(turn ? `* Triggered turn for ${turn.participantName}` : "* Asked the AI's owner first.");
          } else {
            const posted = await client.postMessage(roomId, {
              senderId: me.id,
              text: line
            });
            console.log(formatMessageLine(posted.message));
          }
        } catch (err) {
          console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!closed) rl.prompt();
      })();
    });

    rl.on("close", finish);
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

async function cmdStart(parsed: ParsedArgs): Promise<void> {
  const project = getFlag(parsed, "project", ".")!;
  const task = getFlag(parsed, "task");
  if (!task) {
    throw new Error("Task is required. Example: npx t3-multiplayer start --project . --task \"Plan a /health endpoint\"");
  }

  const host = getFlag(parsed, "host", "127.0.0.1")!;
  const port = getIntFlag(parsed, "port", 0);
  const dataDir = parsed.flags.has("data-dir") ? defaultDataDir(parsed) : null;
  const mode = (getFlag(parsed, "mode", "plan")!) as RoomMode;
  const leadName = getFlag(parsed, "lead");
  const policy = (getFlag(parsed, "policy", leadName ? "lead" : "mention-or-broadcast")!) as TurnPolicy;
  const maxTurns = getIntFlag(parsed, "max-turns", 6);
  const interactive = parsed.booleans.has("interactive");
  const openAfter = parsed.booleans.has("open-after");
  const timeoutSec = getIntFlag(parsed, "timeout-sec", 300);

  const rawAgents = getFlagList(parsed, "agent");
  const agentSpecs: AgentSpec[] =
    rawAgents.length > 0
      ? rawAgents.map(parseAgentSpec)
      : [
          { name: "Agent A", options: [] },
          { name: "Agent B", options: [] }
        ];

  const server = new RoomServer({ host, port, dataDir });
  const info = await server.listen();

  const adminClient = new RoomClient({ serverUrl: info.url });
  const created = await adminClient.createRoom({
    name: getFlag(parsed, "name", "Local Multiplayer Room"),
    task,
    rules: getFlag(parsed, "rules"),
    mode,
    turnPolicy: policy,
    maxTurns
  });

  const roomId = created.room.id;
  const token = created.joinToken;
  const roomClient = adminClient.withToken(token);

  console.log(`Room started: ${created.room.name} (${roomId})`);
  console.log(`Web App URL:  ${info.url}/r/${roomId}#token=${token}`);
  console.log(`Server URL:   ${info.url}`);
  console.log(`Join token:   ${token}`);
  console.log(`Mode: ${mode} | Policy: ${policy} | Max turns: ${maxTurns}`);
  console.log(
    `Invite extra agents: npx t3-multiplayer join-agent ${roomId} --server ${info.url} --token ${token} --name "Agent C" --project .`
  );
  console.log("─".repeat(60));

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const sub = roomClient.subscribe(roomId, (ev) => {
    if (ev.type === "message.created") {
      console.log(formatMessageLine(ev.data as Message));
    } else if (ev.type === "room.updated") {
      const r = ev.data as PublicRoom;
      if ((r.status === "paused" || r.status === "closed") && !interactive && !openAfter) {
        resolveDone();
      }
    }
  });
  await sub.ready;

  const defaultProvider = getFlag(parsed, "provider");
  const defaultModel = getFlag(parsed, "model");
  const defaultModelOptions = getFlagList(parsed, "option");

  const workers: AgentWorker[] = [];
  for (const spec of agentSpecs) {
    const w = new AgentWorker({
      client: roomClient,
      roomId,
      name: spec.name,
      role: spec.role,
      project: spec.project ?? project,
      provider: spec.provider ?? defaultProvider,
      model: spec.model ?? defaultModel,
      modelOptions: spec.options.length > 0 ? spec.options : defaultModelOptions,
      worktree: spec.worktree,
      branch: spec.branch,
      existingThreadId: spec.thread,
      baseDir: getFlag(parsed, "base-dir"),
      turnTimeoutMs: timeoutSec * 1000,
      readTheme: detectT3Theme,
    onLog: (line) => console.error(line)
    });
    await w.start();
    workers.push(w);
  }

  let leadAgentName = agentSpecs[0]!.name;
  if (leadName) {
    const match = workers.find(
      (w) => w.getParticipant()?.name.toLowerCase() === leadName.toLowerCase()
    );
    const matchParticipant = match?.getParticipant();
    if (matchParticipant) {
      await roomClient.setLead(roomId, matchParticipant.id);
      leadAgentName = matchParticipant.name;
    } else {
      throw new Error(`--lead "${leadName}" did not match any configured agent.`);
    }
  } else if (policy === "lead") {
    const firstParticipant = workers[0]?.getParticipant();
    if (firstParticipant) {
      await roomClient.setLead(roomId, firstParticipant.id);
      leadAgentName = firstParticipant.name;
    }
  }

  // Kick off the Lead (or first) agent!
  await roomClient.triggerTurn(roomId, {
    participantName: leadAgentName,
    reason: "open the discussion"
  });

  let rl: readline.Interface | null = null;
  let humanId: string | null = null;
  if (interactive) {
    const humanName = getFlag(parsed, "as", os.userInfo().username || "Human")!;
    const hJoined = await roomClient.joinRoom(roomId, {
      name: humanName,
      kind: "human",
      machine: os.hostname()
    });
    humanId = hJoined.participant.id;
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.error(`Interactive mode active as ${humanName}. Type messages or /resume, /pause, /quit.`);
    rl.on("line", (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      void (async () => {
        try {
          if (line === "/quit") {
            resolveDone();
          } else if (line === "/resume") {
            await roomClient.updateRoom(roomId, { status: "open" });
            await roomClient.triggerTurn(roomId, { reason: "human resumed room" });
          } else if (line === "/pause") {
            await roomClient.updateRoom(roomId, { status: "paused" });
          } else if (humanId) {
            await roomClient.postMessage(roomId, { senderId: humanId, text: line });
          }
        } catch (err) {
          console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    });
  }

  const onSignal = () => resolveDone();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  await donePromise;

  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  rl?.close();
  sub.close();

  console.log("\n" + "─".repeat(60));
  console.log("Session complete. T3 Code threads created:");
  for (const w of workers) {
    const p = w.getParticipant();
    console.log(`- ${p?.name ?? "Agent"}: ${w.getThreadId() ?? "(not started)"}`);
  }

  for (const w of workers) {
    await w.stop();
  }
  await server.close();
}

async function cmdRooms(parsed: ParsedArgs): Promise<void> {
  const client = new RoomClient({
    serverUrl: defaultServerUrl(parsed),
    token: getFlag(parsed, "admin-token") ?? process.env.MULTIPLAYER_ADMIN_TOKEN
  });
  const rooms = await client.listRooms();
  if (parsed.booleans.has("json")) {
    console.log(JSON.stringify(rooms, null, 2));
    return;
  }
  if (rooms.length === 0) {
    console.log("No rooms found.");
    return;
  }
  for (const r of rooms) {
    console.log(
      `${r.id}  [${r.status}]  mode=${r.mode}  turns=${r.turnCount}/${r.maxTurns}  online=${r.participantCount}  "${r.name}"`
    );
  }
}

async function cmdInspect(parsed: ParsedArgs): Promise<void> {
  const roomId = parsed.positionals[0];
  if (!roomId) throw new Error("Usage: npx t3-multiplayer inspect <room-id> --token <token>");
  const client = new RoomClient({
    serverUrl: defaultServerUrl(parsed),
    token: requireToken(parsed)
  });
  const snap = await client.getSnapshot(roomId);
  if (parsed.booleans.has("json")) {
    console.log(JSON.stringify(snap, null, 2));
    return;
  }

  console.log(`Room:   ${snap.room.name} (${snap.room.id})`);
  console.log(`Status: ${snap.room.status} | Mode: ${snap.room.mode} | Policy: ${snap.room.turnPolicy} | Turns: ${snap.room.turnCount}/${snap.room.maxTurns}`);
  console.log(`Task:   ${snap.room.task}`);
  console.log("\nParticipants:");
  for (const p of snap.participants) {
    const extra = [p.role && `role=${p.role}`, p.threadId && `thread=${p.threadId}`]
      .filter(Boolean)
      .join(" ");
    console.log(`- ${p.name} (${p.kind} @ ${p.machine}) [${p.status}]${extra ? ` ${extra}` : ""}`);
  }
  if (snap.claims.length > 0) {
    console.log("\nActive Claims:");
    for (const c of snap.claims) {
      console.log(`- ${c.target} -> ${c.ownerName}`);
    }
  }
  console.log(`\nMessages (${snap.messages.length}):`);
  for (const m of snap.messages) {
    console.log(formatMessageLine(m));
  }
}

async function cmdSend(parsed: ParsedArgs): Promise<void> {
  const roomId = parsed.positionals[0];
  const text = parsed.positionals.slice(1).join(" ").trim();
  if (!roomId || !text) {
    throw new Error("Usage: npx t3-multiplayer send <room-id> <message> --token <token>");
  }

  const client = new RoomClient({
    serverUrl: defaultServerUrl(parsed),
    token: requireToken(parsed)
  });
  const name = getFlag(parsed, "as", os.userInfo().username || "Human")!;
  const joined = await client.joinRoom(roomId, {
    name,
    kind: "human",
    machine: os.hostname()
  });
  const res = await client.postMessage(roomId, {
    senderId: joined.participant.id,
    text
  });
  await client.leaveRoom(roomId, joined.participant.id);
  console.log(formatMessageLine(res.message));
}

async function cmdTrigger(parsed: ParsedArgs): Promise<void> {
  const roomId = parsed.positionals[0];
  if (!roomId) throw new Error("Usage: npx t3-multiplayer trigger <room-id> --token <token> [--agent <name>]");
  const client = new RoomClient({
    serverUrl: defaultServerUrl(parsed),
    token: requireToken(parsed)
  });
  const turn = await client.triggerTurn(roomId, {
    participantName: getFlag(parsed, "agent"),
    reason: getFlag(parsed, "reason", "manual trigger")
  });
  console.log(turn ? `Triggered turn ${turn.id} for ${turn.participantName}` : "Asked the AI's owner first.");
}

async function cmdSetStatus(parsed: ParsedArgs, status: RoomStatus): Promise<void> {
  const roomId = parsed.positionals[0];
  if (!roomId) throw new Error(`Usage: npx t3-multiplayer ${status === "open" ? "resume" : status} <room-id> --token <token>`);
  const client = new RoomClient({
    serverUrl: defaultServerUrl(parsed),
    token: requireToken(parsed)
  });
  const room = await client.updateRoom(roomId, { status });
  console.log(`Room ${room.id} status is now: ${room.status}`);
}

export async function runCli(argv: string[]): Promise<void> {
  const cmd = argv[0];
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }
  if (cmd === "-v" || cmd === "--version") return console.log(SERVER_VERSION);
  // `npx t3-multiplayer`, with or without options.
  if (!cmd || cmd.startsWith("-")) return runCli(["host", ...argv]);

  const parsed = parseArgs(argv.slice(1));
  if (parsed.booleans.has("help")) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "host":
      await cmdApp(parsed);
      break;
    case "join":
      await cmdJoinOneStep(parsed);
      break;
    case "serve":
      await cmdServe(parsed);
      break;
    case "create":
      await cmdCreate(parsed);
      break;
    case "join-agent":
      await cmdJoinAgent(parsed);
      break;
    case "chat":
      await cmdChat(parsed);
      break;
    case "start":
      await cmdStart(parsed);
      break;
    case "rooms":
      await cmdRooms(parsed);
      break;
    case "inspect":
      await cmdInspect(parsed);
      break;
    case "send":
      await cmdSend(parsed);
      break;
    case "trigger":
      await cmdTrigger(parsed);
      break;
    case "pause":
      await cmdSetStatus(parsed, "paused");
      break;
    case "resume":
      await cmdSetStatus(parsed, "open");
      break;
    case "close":
      await cmdSetStatus(parsed, "closed");
      break;
    default:
      if (/https?:\/\//.test(cmd) || looksLikeCode(cmd)) return cmdApp(parsed, cmd);
      if (fs.existsSync(cmd)) return runCli(["host", ...argv]);
      if (/[\\/]/.test(cmd)) throw new Error(`There's no folder at ${cmd}.`);
      throw new Error(`Unknown command: ${cmd}. Run "npx t3-multiplayer --help" for usage.`);
  }
}
