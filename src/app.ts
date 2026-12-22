import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgentWorker, AgentWorkerOptions } from "./agent-worker.js";
import { readChanges } from "./changes.js";
import { RoomClient } from "./client.js";
import { connectToTeam } from "./join-main.js";
import { LocalProject, ProjectError, createProject, expandHome, isFolder, listFolders, listProjects, projectAt } from "./projects.js";
import { RoomMode, TurnPolicy, defaultRules } from "./protocol.js";
import { RoomServer, TURN_BATCH } from "./server.js";
import { StoreError } from "./store.js";
import { checkT3, t3Problem } from "./t3-driver.js";
import { detectT3Theme } from "./t3-theme.js";
import { TunnelHandle, detectLanIp, detectUserFirstName, startCloudflaredTunnel } from "./tunnel.js";

/** How projects and AIs are started. Everything has a default. */
export interface AppOptions
  extends Pick<
    AgentWorkerOptions,
    "role" | "provider" | "model" | "modelOptions" | "worktree" | "branch" | "existingThreadId" | "baseDir" | "turnTimeoutMs"
  > {
  port?: number;
  dataDir?: string | null;
  /** Never make a link that works outside this Wi-Fi. */
  localOnly?: boolean;
  userName?: string;
  agentName?: string;
  roomName?: string;
  task?: string;
  mode?: RoomMode;
  policy?: TurnPolicy;
  maxTurns?: number;
  hideChanges?: boolean;
  onStatus?: (line: string) => void;
}

/** A project this computer's AI is working in. */
export interface OpenProject {
  title: string;
  folder: string;
  roomId: string;
  /** This person's own page. */
  url: string;
  /** What to send to teammates, if this is the project's host. */
  invite?: string;
  /** Whether it was picked up where it was left. */
  resumed: boolean;
  worker: AgentWorker;
}

type JoinState = { state: "waiting" | "failed"; error?: string } | { state: "done"; url: string };

/** Accepts a link, or a whole message or command with one in it. */
export function parseInviteLink(raw: string): { serverUrl: string; roomId: string; token: string } {
  let link: URL;
  try {
    link = new URL(raw.match(/https?:\/\/[^\s"'<>]+/)?.[0] ?? "");
  } catch {
    throw new ProjectError("That doesn't look like an invite. Paste the whole link your teammate sent.");
  }
  const roomId = link.pathname.match(/^\/(?:r|join)\/([^/]+)/)?.[1];
  const token = new URLSearchParams(link.hash.slice(1)).get("token") ?? link.searchParams.get("token");
  if (!roomId || !token) throw new ProjectError("This invite is incomplete. Paste the whole link your teammate sent.");
  return { serverUrl: link.origin, roomId: decodeURIComponent(roomId), token };
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * What `npx t3-multiplayer` runs: the server for this person's projects, the page to choose one
 * on, and the connection between their T3 Code and each project they open.
 */
export class MultiplayerApp {
  readonly server: RoomServer;
  url = "";
  readonly userName: string;
  private readonly key: string;
  private readonly open: OpenProject[] = [];
  private readonly opening = new Map<string, Promise<OpenProject>>();
  private tunnel: TunnelHandle | null = null;
  private sharing: Promise<"anywhere" | "wifi" | "here"> | null = null;
  private joining: (JoinState & { abort: AbortController }) | null = null;
  /** Someone else is using the same saved projects, so leave those alone. */
  private readonly alone: boolean;

  private constructor(server: RoomServer, key: string, alone: boolean, private readonly options: AppOptions) {
    this.server = server;
    this.key = key;
    this.alone = alone;
    this.userName = options.userName ?? detectUserFirstName();
    server.app = (method, route, input) => this.handle(method, route, input);
  }

  static async start(options: AppOptions = {}): Promise<MultiplayerApp> {
    const port = options.port ?? 4317;
    // The page may be reachable from outside, so only this process may start projects on it.
    const adminToken = crypto.randomBytes(24).toString("base64url");
    const dataDir = options.dataDir ?? null;
    let app = new MultiplayerApp(new RoomServer({ port, dataDir, adminToken }), adminToken, true, options);
    try {
      app.url = (await app.server.listen()).url;
    } catch {
      const alone = !(await isMultiplayer(port));
      app = new MultiplayerApp(new RoomServer({ port: 0, dataDir, adminToken }), adminToken, alone, options);
      app.url = (await app.server.listen()).url;
    }
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(runningFile(dataDir), JSON.stringify({ url: app.url, key: adminToken }), { mode: 0o600 });
    }
    return app;
  }

  /** The page to choose a project on. */
  startUrl(hints: { here?: string; invite?: string } = {}): string {
    return startUrl(this.url, this.key, hints);
  }

  /** Makes the server reachable for teammates: from anywhere if possible, else on this Wi-Fi. */
  share(): Promise<"anywhere" | "wifi" | "here"> {
    return (this.sharing ??= (async () => {
      if (!this.options.localOnly) this.tunnel = await startCloudflaredTunnel(this.url);
      if (this.tunnel) {
        this.server.shareUrl = this.tunnel.publicUrl;
        return "anywhere";
      }
      const lanIp = detectLanIp();
      const onWifi = lanIp !== null && (await this.server.listenOn(lanIp).then(() => true, () => false));
      this.server.shareUrl = onWifi ? this.url.replace("127.0.0.1", lanIp) : this.url;
      return onWifi ? "wifi" : "here";
    })());
  }

  /** Opens a folder as a project of your own, where it was left if it was open before. */
  async openProject(folder: string, input: { title?: string; userName?: string; fresh?: boolean } = {}): Promise<OpenProject> {
    const project = realFolder(folder);
    const already = this.open.find((p) => p.invite && p.folder === project);
    if (already) return already;
    let opening = this.opening.get(project);
    if (!opening) {
      opening = this.host(project, input).finally(() => this.opening.delete(project));
      this.opening.set(project, opening);
    }
    return opening;
  }

  private async host(project: string, input: { title?: string; userName?: string; fresh?: boolean }): Promise<OpenProject> {
    const { options, server } = this;
    const { fatal, note } = await checkT3(project, options.baseDir);
    if (fatal) throw new ProjectError(fatal);
    await this.share();

    const userName = input.userName || this.userName;
    const roomName = options.roomName ?? (input.title || path.basename(project) || "Multiplayer");
    const mode = options.mode ?? "code";
    const names = [roomName, path.basename(project), `${path.basename(project)} Room`];
    const rooms = this.alone && !input.fresh ? server.store.listRooms().filter((room) => room.status !== "closed") : [];
    // Projects from before folders were remembered go by their name.
    const room = rooms.find((r) => r.folder === project) ?? rooms.find((r) => !r.folder && names.includes(r.name) && hasOwnAgent(server, r.id));
    if (room) {
      // Built-in rules follow the current version; ones the user wrote stay.
      const builtIn = /^You are (?:collaborating in a shared Multiplayer room|one of several coding agents)/;
      server.store.updateRoom(room.id, {
        mode,
        ...(builtIn.test(room.rules) ? { rules: defaultRules(mode, room.turnPolicy) } : {}),
        ...(options.task ? { task: options.task } : {})
      });
    }
    const { id: roomId, joinToken: token } =
      room ??
      server.store.createRoom({
        name: roomName,
        task: options.task ?? `Collaborate on ${roomName} with teammates and their T3 Code AIs.`,
        mode,
        turnPolicy: options.policy ?? "lead",
        maxTurns: options.maxTurns ?? TURN_BATCH
      });
    server.store.setFolder(roomId, project);

    const mine = server.store.getParticipants(roomId).filter((p) => p.kind === "agent" && !p.memberId);
    const lead = server.store.getRoom(roomId).leadParticipantId;
    const before = mine.find((p) => p.name === (options.agentName ?? `${userName}'s AI`)) ?? mine.find((p) => p.id === lead) ?? mine[0];
    const agentName = options.agentName ?? before?.name ?? `${userName}'s AI`;

    const client = new RoomClient({ serverUrl: this.url, token });
    let ready = false;
    const worker = new AgentWorker({
      ...options,
      client,
      roomId,
      name: agentName,
      role: options.role ?? "Lead",
      ownerName: userName,
      project,
      existingThreadId: options.existingThreadId ?? before?.threadId,
      readTheme: detectT3Theme,
      readChanges: this.sharesChanges ? () => readChanges(project) : undefined,
      onStatus: (line) => ready && this.say(line)
    });
    const agent = await worker.start();
    if (server.store.getRoom(roomId).turnPolicy === "lead" && !lead) await client.setLead(roomId, agent.id);
    ready = true;

    const { name: title, inviteToken } = server.store.getRoom(roomId);
    const at = `/r/${encodeURIComponent(roomId)}`;
    const opened: OpenProject = {
      title,
      folder: project,
      roomId,
      url: `${this.url}${at}#${new URLSearchParams({ token, name: userName })}`,
      invite: `${server.shareUrl}${at}#${new URLSearchParams({ token: inviteToken })}`,
      resumed: room !== undefined,
      worker
    };
    this.open.unshift(opened);
    this.say(`${title} is open${opened.resumed ? ", right where you left it" : ""}. ${agentName} is connected.`);
    this.say(`Invite teammates with this link: ${opened.invite}`);
    if (note) this.say(note);
    return opened;
  }

  /** With a worktree the AI doesn't work in the folder, so its changes aren't there either. */
  get sharesChanges(): boolean {
    return !this.options.hideChanges && !this.options.worktree && !this.options.branch;
  }

  /** Connects the AI in this folder to a teammate's project. Waits until the host says yes. */
  async joinTeam(invite: string, folder: string, userName?: string, signal?: AbortSignal): Promise<OpenProject> {
    const link = parseInviteLink(invite);
    const project = realFolder(folder);
    const already = this.open.find((p) => p.roomId === link.roomId);
    if (already) return already;
    if (link.serverUrl === this.url || link.serverUrl === this.server.shareUrl) {
      throw new ProjectError("This is an invite to your own project. Send it to a teammate, or open the project from your list.");
    }

    const joined = await connectToTeam(
      { ...this.options, ...link, name: this.options.agentName, project, userName: userName || this.userName },
      {
        signal,
        onWaiting: (name) => this.say(`Asked the host to let you in as ${name}.`),
        onStatus: (line) => this.say(line),
        onGone: () => {
          this.drop(link.roomId);
          this.say(`${joined?.roomName ?? "The project"} is no longer available.`);
        }
      }
    );
    const home = new URLSearchParams({ home: this.url });
    const opened: OpenProject = {
      title: joined.roomName,
      folder: project,
      roomId: link.roomId,
      url: `${joined.url}&${home}`,
      resumed: false,
      worker: joined.worker
    };
    this.open.unshift(opened);
    this.say(`${joined.agentName} joined ${joined.roomName}.`);
    if (joined.note) this.say(joined.note);
    return opened;
  }

  private drop(roomId: string): void {
    const at = this.open.findIndex((p) => p.roomId === roomId);
    if (at >= 0) this.open.splice(at, 1);
  }

  private say(line: string): void {
    this.options.onStatus?.(line);
  }

  /** What the start page asks for. The server has checked that it's really that page. */
  private async handle(method: string, route: string, input: Record<string, unknown>): Promise<unknown> {
    const userName = text(input.userName).slice(0, 40);
    switch (`${method} ${route}`) {
      case "GET ":
        return this.overview(text(input.here));
      case "GET folders": {
        const listing = listFolders(text(input.path));
        return { ...listing, where: tilde(listing.path) };
      }
      case "POST new":
        return createProject(text(input.name), this.options.baseDir);
      case "POST open": {
        const { url } = await this.openProject(text(input.path), { title: text(input.title), userName, fresh: input.fresh === true });
        return { url };
      }
      case "POST join":
        return this.startJoining(text(input.invite), text(input.path), userName);
      case "GET join":
        return this.joinState();
      case "DELETE join":
        this.joining?.abort.abort();
        this.joining = null;
        return {};
      default:
        throw new StoreError(404, "Route not found.");
    }
  }

  private async overview(here: string): Promise<unknown> {
    const [problem, known] = await Promise.all([t3Problem(), listProjects(this.options.baseDir)]);
    const current = here ? projectAt(here, known) : undefined;
    const all = new Map<string, LocalProject>();
    const rest = this.open.map((p) => known.find((k) => k.path === p.folder) ?? { title: p.title, path: p.folder });
    for (const project of [...(current ? [current] : []), ...rest, ...known]) {
      if (!all.has(project.path)) all.set(project.path, project);
    }
    return {
      userName: this.userName,
      theme: detectT3Theme(),
      problem,
      projects: [...all.values()].map((project) => {
        const open = this.open.find((p) => p.folder === project.path);
        return {
          ...project,
          where: tilde(project.path),
          here: project === current,
          ...(open ? { url: open.url, team: open.invite ? undefined : open.title } : {})
        };
      })
    };
  }

  private startJoining(invite: string, folder: string, userName: string): JoinState {
    parseInviteLink(invite);
    this.joining?.abort.abort();
    const abort = new AbortController();
    const joining: JoinState & { abort: AbortController } = { state: "waiting", abort };
    this.joining = joining;
    this.joinTeam(invite, folder, userName, abort.signal).then(
      ({ url }) => Object.assign(joining, { state: "done", url }),
      (err: unknown) => Object.assign(joining, { state: "failed", error: err instanceof Error ? err.message : String(err) })
    );
    return this.joinState();
  }

  private joinState(): JoinState {
    if (!this.joining) return { state: "failed", error: "Multiplayer was restarted. Try again." };
    const { abort: _abort, ...state } = this.joining;
    return state;
  }

  async close(): Promise<void> {
    this.joining?.abort.abort();
    await Promise.all(this.open.splice(0).map((p) => p.worker.stop().catch(() => {})));
    await this.tunnel?.close().catch(() => {});
    await this.server.close().catch(() => {});
    const { dataDir } = this.options;
    if (dataDir && readRunning(dataDir)?.key === this.key) fs.rmSync(runningFile(dataDir), { force: true });
  }
}

function hasOwnAgent(server: RoomServer, roomId: string): boolean {
  return server.store.getParticipants(roomId).some((p) => p.kind === "agent" && !p.memberId);
}

function realFolder(folder: string): string {
  if (!folder) throw new ProjectError("Choose a project first.");
  const full = expandHome(folder);
  if (!isFolder(full)) throw new ProjectError(`There's no folder at ${tilde(full)}.`);
  return fs.realpathSync(full);
}

function tilde(folder: string): string {
  const home = os.homedir();
  return folder === home || folder.startsWith(home + path.sep) ? `~${folder.slice(home.length)}` : folder;
}

function startUrl(url: string, key: string, hints: { here?: string; invite?: string }): string {
  const hash = new URLSearchParams({ app: key });
  if (hints.here) hash.set("here", hints.here);
  if (hints.invite) hash.set("invite", hints.invite);
  return `${url}/#${hash}`;
}

/* ---------- One app per computer ---------- */

const runningFile = (dataDir: string) => path.join(dataDir, "running.json");

function readRunning(dataDir: string): { url: string; key: string } | null {
  try {
    const saved = JSON.parse(fs.readFileSync(runningFile(dataDir), "utf8")) as { url: string; key: string };
    return /^http:\/\/127\.0\.0\.1:\d+$/.test(saved.url) && saved.key ? saved : null;
  } catch {
    return null;
  }
}

/** Whether the port is taken by Multiplayer itself, such as `serve`. */
function isMultiplayer(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 1500 }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve(body.includes('"roomCount"')));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

export interface RunningApp {
  startUrl(hints?: { here?: string; invite?: string }): string;
  open(folder: string, input?: { title?: string; userName?: string; fresh?: boolean }): Promise<string>;
}

/** The app already running from this data folder in another terminal window. */
export async function findRunningApp(dataDir: string | null): Promise<RunningApp | null> {
  const saved = dataDir ? readRunning(dataDir) : null;
  if (!saved) return null;
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${saved.url}/app/${route}`, {
      method,
      headers: { Authorization: `Bearer ${saved.key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : { signal: AbortSignal.timeout(2000) })
    });
    const answer = (await res.json()) as { error?: string; url?: string };
    if (!res.ok) throw new Error(answer.error);
    return answer;
  };
  try {
    await call("GET", "join");
  } catch {
    return null;
  }
  return {
    startUrl: (hints = {}) => startUrl(saved.url, saved.key, hints),
    open: async (folder, input = {}) => (await call("POST", "open", { path: folder, ...input })).url!
  };
}
