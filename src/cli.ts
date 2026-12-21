import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { AgentWorker } from "./agent-worker.js";
import { ClientError, RoomClient } from "./client.js";
import {
  Claim,
  Message,
  Participant,
  PublicRoom,
  RoomEvent,
  RoomMode,
  RoomStatus,
  TurnPolicy,
  defaultRules
} from "./protocol.js";
import { RoomServer, TURN_BATCH } from "./server.js";
import { readChanges } from "./changes.js";
import { runJoin, sayStatus } from "./join-main.js";
import { checkT3 } from "./t3-driver.js";
import { detectT3Theme } from "./t3-theme.js";
import {
  TunnelHandle,
  detectLanIp,
  detectUserFirstName,
  keepAwake,
  openBrowser,
  startCloudflaredTunnel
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
        } else {
          booleans.add(key);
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
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid integer for --${name}: ${raw}`);
  }
  return n;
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
  npx t3-multiplayer [project-folder]     Start here. Opens your page and prints an invite for teammates.
  npx t3-multiplayer join <invite-link>   Join a teammate's project from your own copy of it.

OPTIONS FOR BOTH
  --hide-changes      Don't show teammates what changes in this folder
  --as <name>         Your name (default: from git)
  --no-open           Don't open the browser

OPTIONS FOR STARTING
  --new               Start clean instead of picking up where this folder left off
  --local             Same Wi-Fi only, even if cloudflared is installed
  --port <number>     Default 4317

FOR SCRIPTS AND YOUR OWN SERVER
  serve                       Run the server and web app only
  create                      Create a project on a running server
  join-agent <room-id>        Connect an AI to a project, with the owner's token
  chat <room-id>              Join as a person in the terminal
  start                       Two AIs on this computer, all in the terminal
  rooms, inspect, send, trigger, pause, resume, close
`);
}

function parseInviteLink(raw: string): { serverUrl: string; roomId: string; token: string } {
  let u: URL;
  try {
    // The whole `curl ... | node` line works too.
    u = new URL(raw.match(/https?:\/\/[^\s"']+/)?.[0] ?? "");
  } catch {
    throw new Error("Invalid invite URL. Paste the whole link or command your teammate sent.");
  }
  const match = u.pathname.match(/^\/(?:r|join)\/([^/]+)/);
  if (!match) {
    throw new Error("Invite URL is missing /r/<room-id> or /join/<room-id>.");
  }
  const roomId = decodeURIComponent(match[1]!);
  const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
  const token = hashParams.get("token") ?? u.searchParams.get("token");
  if (!token) {
    throw new Error("Invite URL is missing token.");
  }
  return { serverUrl: u.origin, roomId, token };
}

async function cmdHost(parsed: ParsedArgs): Promise<void> {
  const project = path.resolve(getFlag(parsed, "project") ?? parsed.positionals[0] ?? process.cwd());
  const folderName = path.basename(project) || "Multiplayer";
  const userName = getFlag(parsed, "as") ?? detectUserFirstName();
  const agentName = getFlag(parsed, "name") ?? `${userName}'s AI`;
  const roomName = getFlag(parsed, "room") ?? folderName;
  const task =
    getFlag(parsed, "task") ??
    `Collaborate on ${folderName} with teammates and their T3 Code AIs.`;
  const mode = (getFlag(parsed, "mode", "code")!) as RoomMode;
  const policy = (getFlag(parsed, "policy", "lead")!) as TurnPolicy;
  const maxTurns = getIntFlag(parsed, "max-turns", TURN_BATCH);
  const requestedPort = getIntFlag(parsed, "port", 4317);
  const dataDir = defaultDataDir(parsed);
  const localOnly = parsed.booleans.has("local");
  const noOpen = parsed.booleans.has("no-open");

  const t3 = await checkT3(project, getFlag(parsed, "base-dir"));
  if (t3.fatal) throw new Error(t3.fatal);

  // The page is on the internet or the Wi-Fi, so only this process may start projects on it.
  const adminToken = crypto.randomBytes(24).toString("base64url");
  let server = new RoomServer({ host: "127.0.0.1", port: requestedPort, dataDir, adminToken });
  let info: { host: string; port: number; url: string };
  let alone = true;
  try {
    info = await server.listen();
  } catch {
    alone = false;
    // Port busy — pick a free port automatically
    server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir, adminToken });
    info = await server.listen();
  }

  let tunnel: TunnelHandle | null = null;
  if (!localOnly) {
    process.stderr.write("  Getting a link your teammates can open...\n");
    tunnel = await startCloudflaredTunnel(`http://127.0.0.1:${info.port}`);
  }

  // Without a tunnel, teammates on the same Wi-Fi connect directly.
  const lanIp = tunnel ? null : detectLanIp();
  const onWifi = lanIp !== null && (await server.listenOn(lanIp).then(() => true, () => false));
  const localUrl = `http://127.0.0.1:${info.port}`;
  const shareBaseUrl = tunnel?.publicUrl ?? (onWifi ? `http://${lanIp}:${info.port}` : localUrl);
  server.shareUrl = shareBaseUrl;

  const localClient = new RoomClient({ serverUrl: localUrl, token: adminToken });
  // Same folder, same person: pick up the project where it was left. Another host already
  // running from this data folder may own it, so then start a separate one.
  const previous =
    alone && !parsed.booleans.has("new")
      ? server.store
          .listRooms()
          .find(
            (room) =>
              room.status !== "closed" &&
              (room.name === roomName || room.name === `${roomName} Room`) &&
              server.store.getParticipants(room.id).some((p) => p.name === agentName && p.kind === "agent")
          )
      : undefined;
  if (previous) {
    // Built-in rules follow the current version; ones the user wrote stay.
    const builtIn = /^You are (?:collaborating in a shared Multiplayer room|one of several coding agents)/;
    server.store.updateRoom(previous.id, {
      mode,
      ...(builtIn.test(previous.rules) ? { rules: defaultRules(mode, previous.turnPolicy) } : {}),
      ...(getFlag(parsed, "task") ? { task } : {})
    });
  }

  const created = previous
    ? { room: previous, joinToken: previous.joinToken }
    : await localClient.createRoom({ name: roomName, task, mode, turnPolicy: policy, maxTurns });
  const roomId = created.room.id;
  const token = created.joinToken;
  const lastThread =
    previous && server.store.getParticipants(roomId).find((p) => p.name === agentName)?.threadId;
  const authedClient = localClient.withToken(token);

  // With a worktree the AI doesn't work in this folder, so its changes aren't here either.
  const shareChanges = !parsed.booleans.has("hide-changes") && !parsed.flags.has("worktree") && !parsed.flags.has("branch");
  let ready = false;
  const worker = new AgentWorker({
    client: authedClient,
    roomId,
    name: agentName,
    role: getFlag(parsed, "role", "Lead"),
    ownerName: userName,
    project,
    provider: getFlag(parsed, "provider"),
    model: getFlag(parsed, "model"),
    modelOptions: getFlagList(parsed, "option"),
    worktree: getFlag(parsed, "worktree"),
    branch: getFlag(parsed, "branch"),
    existingThreadId: getFlag(parsed, "thread") ?? lastThread,
    baseDir: getFlag(parsed, "base-dir"),
    turnTimeoutMs: getIntFlag(parsed, "timeout-sec", 3600) * 1000,
    readTheme: detectT3Theme,
    readChanges: shareChanges ? () => readChanges(project) : undefined,
    onStatus: (line) => ready && sayStatus(line)
  });

  const meAgent = await worker.start();
  if (policy === "lead" && !(previous && previous.leadParticipantId)) {
    await authedClient.setLead(roomId, meAgent.id);
  }

  const { inviteToken } = server.store.getRoom(roomId);
  // The host's own page stays on this computer.
  const hostWebUrl = `${localUrl}/r/${encodeURIComponent(roomId)}#token=${encodeURIComponent(token)}&name=${encodeURIComponent(userName)}`;
  const friendOneLiner = `curl -fsSL "${shareBaseUrl}/join/${encodeURIComponent(roomId)}?token=${encodeURIComponent(inviteToken)}" | node`;

  const out = (line = "") => console.log(line ? `  ${line}` : "");
  out();
  out(previous ? `${created.room.name} is running again, right where you left it.` : `${created.room.name} is running.`);
  out(`${agentName} is connected and leads the team.`);
  out();
  out("Send this to each teammate. They paste it into a terminal in their project folder:");
  out(friendOneLiner);
  out();
  out("Nobody gets in until you say so: your page asks you about each person.");
  if (tunnel) {
    out("The invite works from anywhere for as long as this window stays open.");
  } else if (onWifi) {
    out("The invite works on this Wi-Fi for as long as this window stays open.");
    if (!localOnly) out("To invite people elsewhere, install cloudflared (`brew install cloudflared`) and start this again.");
  } else {
    out("You're offline, so the invite only works on this computer for now.");
  }
  out();
  if (shareChanges) {
    out("Teammates can see what changes in this folder, except ignored files and secrets like .env.");
    out("Start with --hide-changes to keep that to yourself.");
  }
  if (previous) out("Want a clean start instead? Add --new.");
  out();
  out("Your own page opens by itself. This link gives full control, so don't share it:");
  out(hostWebUrl);
  out();
  out("Press Ctrl+C to stop.");
  out();
  ready = true;
  keepAwake();
  if (t3.note) sayStatus(t3.note);

  if (!noOpen) {
    openBrowser(hostWebUrl);
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      console.error("\n  Stopping. Run the same command to pick up where you left off.");
      void worker
        .stop()
        .catch(() => {})
        .then(() => tunnel?.close().catch(() => {}))
        .then(() => server.close().catch(() => {}))
        .finally(() => resolve());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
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
            console.log(`* Triggered turn for ${turn.participantName}`);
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
  console.log(`Triggered turn ${turn.id} for ${turn.participantName}`);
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
  // `npx t3-multiplayer`, with or without options, starts hosting.
  if (!cmd || cmd.startsWith("-")) return runCli(["host", ...argv]);

  const parsed = parseArgs(argv.slice(1));
  if (parsed.booleans.has("help")) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "host":
      await cmdHost(parsed);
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
      if (fs.existsSync(cmd)) return runCli(["host", ...argv]);
      throw new Error(`Unknown command: ${cmd}. Run "npx t3-multiplayer --help" for usage.`);
  }
}
