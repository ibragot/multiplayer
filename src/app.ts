import crypto from "node:crypto";
import fs from "node:fs";
import http, { IncomingHttpHeaders } from "node:http";
import os from "node:os";
import path from "node:path";
import { AgentWorker, AgentWorkerOptions, OwnerConsent } from "./agent-worker.js";
import { boardDir } from "./board.js";
import { changesIn } from "./changes.js";
import { ClientError, RoomClient } from "./client.js";
import { connectToTeam, forgetKey } from "./join-main.js";
import { LocalProject, NoCopyError, ProjectError, addToT3, copyOf, createProject, expandHome, isFolder, listFolders, listProjects, projectAt, projectFolder, repositoryOf, t3Home } from "./projects.js";
import { decodeInvite, encodeInvite, looksLikeCode } from "./invite-code.js";
import { RoomMode, Standing, TurnPolicy, defaultRules } from "./protocol.js";
import { RoomServer, SERVER_VERSION, TURN_BATCH } from "./server.js";
import { saveFile } from "./save.js";
import { StoreError } from "./store.js";
import { checkT3, t3Problem } from "./t3-driver.js";
import { T3Page } from "./t3-page.js";
import { detectT3Theme } from "./t3-theme.js";
import { hasTeamTools, refreshTeamTools, setTeamTools } from "./t3-tools.js";
import { Tunnel, detectLanIp, detectUserFirstName, startTunnel } from "./tunnel.js";

/** How projects and AIs are started. Everything has a default. */
export interface AppOptions
  extends Pick<
    AgentWorkerOptions,
    "role" | "provider" | "model" | "modelOptions" | "worktree" | "branch" | "existingThreadId" | "baseDir" | "turnTimeoutMs"
  > {
  port?: number;
  dataDir?: string | null;
  /** AIs only read posts that name them, and the rest along with their next turn. */
  onlyTagged?: boolean;
  /** Never make a link that works outside this Wi-Fi. */
  localOnly?: boolean;
  /** Gets the address that works from anywhere. */
  startTunnel?: (localUrl: string) => Tunnel | null;
  userName?: string;
  agentName?: string;
  roomName?: string;
  task?: string;
  mode?: RoomMode;
  policy?: TurnPolicy;
  maxTurns?: number;
  hideChanges?: boolean;
  /** Show the simple page of its own instead of T3 Code's with the team next to it. */
  plain?: boolean;
  onStatus?: (line: string) => void;
}

/** A project this computer's AI is working in. */
export interface OpenProject {
  /** Its folder for your own projects, its id for a teammate's. */
  key: string;
  title: string;
  folder: string;
  roomId: string;
  /** This person's own key to it. */
  token: string;
  userName: string;
  /** The teammate's computer it's on, if it isn't your own. */
  serverUrl?: string;
  /** Whether it was picked up where it was left. */
  resumed: boolean;
  worker: AgentWorker;
  /** What this person did in a teammate's project. */
  consent?: OwnerConsent;
}

/** A teammate's project this computer joined before. */
interface Team {
  roomId: string;
  serverUrl: string;
  token: string;
  folder: string;
  title: string;
}

/** What the app remembers between runs, next to the projects themselves. */
interface Memory {
  /** Opens this person's page. The same every time, so a tab left open works again after a restart. */
  key: string;
  userName?: string;
  /** When each project was last opened, by key. */
  opened: Record<string, string>;
  teams: Team[];
  /** Own projects that are shared, by the id of their room. Only these and `teams` are ever connected by themselves. */
  shared: string[];
  /** Some of those links were for the same Wi-Fi. */
  wifi?: boolean;
  /** They don't want the team's tools in their other T3 Code chats. */
  noTools?: boolean;
  /** The lanes they agreed to in teammates' projects, so a host can't make one up. */
  lanes: Record<string, Standing>;
}

export type Reach = "anywhere" | "wifi" | "here";

export interface Invite {
  /** Empty while there is no link yet. */
  url: string;
  /** The same as one word to send to someone. */
  code: string;
  reach: Reach | null;
  /** A link that works from anywhere is on its way. */
  soon?: boolean;
  /** cloudflared is installed, but didn't get one. */
  failed?: boolean;
  /** Where teammates get the code. Missing if the project isn't on GitHub or a place like it. */
  repository?: string;
}

/** How long to wait between tries for a new link after the last one stopped working. */
const NEW_LINK_RETRY_MS = 30_000;
/** After this long, clicking Invite again asks Cloudflare again. */
const TUNNEL_RETRY_MS = 15_000;
/** How long the way in from outside stays open after the last project ended, so teammates' computers get to hear it. */
const CLOSE_AFTER_MS = 15_000;
/** How long leaving waits for the host. Their computer may be off, and then it goes on without. */
const GOODBYE_MS = 5000;
/** Between tries to get back to a teammate's project whose host isn't there. */
const RETURN_RETRY_MS = [15_000, 30_000, 60_000, 120_000, 300_000];

/**
 * `copying`: let in, and getting the project. `copy`: let in, but the project couldn't be had, so they
 * have to say which folder it is.
 */
type JoinState = { state: "waiting" | "copying" | "copy" | "failed"; error?: string } | { state: "done"; project: OpenedInfo };

/** What the page needs to show a project. */
type OpenedInfo = Pick<OpenProject, "key" | "roomId" | "token" | "userName">;

/** Accepts a code or a link, or a whole message or command with one in it. */
export function parseInviteLink(raw: string): { serverUrl: string; roomId: string; token: string } {
  const code = decodeInvite(raw);
  if (code) return code;
  if (looksLikeCode(raw)) throw new ProjectError("Part of this code is missing. Copy it again, all of it.");
  let link: URL;
  try {
    link = new URL(raw.match(/https?:\/\/[^\s"'<>]+/)?.[0] ?? "");
  } catch {
    throw new ProjectError("That doesn't look like an invite. Paste the code your teammate sent.");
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
  private readonly memory: Memory;
  private readonly key: string;
  private readonly open: OpenProject[] = [];
  private readonly opening = new Map<string, Promise<OpenProject>>();
  private tunnel: (Tunnel & { url?: string; failedAt?: number }) | null = null;
  private wifi: Promise<Reach> | null = null;
  /** Someone was invited, so the project may be reached from outside. */
  private shared = false;
  private joining: (JoinState & { abort: AbortController }) | null = null;
  /** Someone else is using the same saved projects, so leave those alone. */
  private readonly alone: boolean;
  private page: T3Page | null = null;
  /** Teams this person left while the app was still connecting to them. */
  private readonly left = new Set<string>();

  private constructor(server: RoomServer, key: string, alone: boolean, private readonly options: AppOptions) {
    this.server = server;
    this.key = key;
    this.alone = alone;
    this.memory = readMemory(options.dataDir);
    // From the start, or a teammate who asks in the first seconds would hear that it's over.
    this.shared = alone && this.sharedRooms().length > 0;
    server.closed = () => !this.shared;
    server.app = (method, route, input, headers) => this.handle(method, route, input, headers);
    server.onOwnAction = (roomId, method, route, body) => this.open.find((p) => p.roomId === roomId)?.consent?.saw(method, route, body);
    server.elsewhere = (roomId) => this.open.find((p) => p.roomId === roomId)?.serverUrl;
  }

  static async start(options: AppOptions = {}): Promise<MultiplayerApp> {
    const port = options.port ?? 4317;
    // The page may be reachable from outside, so only this process may start projects on it.
    const dataDir = options.dataDir ?? null;
    const adminToken = readMemory(dataDir).key;
    const reading = options.onlyTagged ? { readEveryMs: 0 } : {};
    let app = new MultiplayerApp(new RoomServer({ port, dataDir, adminToken, ...reading }), adminToken, true, options);
    try {
      app.url = (await app.server.listen()).url;
    } catch {
      const alone = !(await isMultiplayer(port));
      app = new MultiplayerApp(new RoomServer({ port: 0, dataDir, adminToken, ...reading }), adminToken, alone, options);
      app.url = (await app.server.listen()).url;
    }
    const { webDir } = app.server;
    if (!options.plain && webDir) {
      const panelOrigin = app.url;
      app.page = await T3Page.start({ port: port && port + 1, panelOrigin, webDir, baseDir: options.baseDir }).catch(() => null);
      app.server.panelOn = app.page?.url;
    }
    if (dataDir) {
      try {
        refreshTeamTools(boardDir(dataDir)!, options.baseDir);
      } catch {
        // It's only for the next version of them.
      }
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      app.remember((m) => (m.key = adminToken));
      app.tidyUp();
      fs.writeFileSync(runningFile(dataDir), JSON.stringify({ url: app.url, key: adminToken, version: SERVER_VERSION }), { mode: 0o600 });
    }
    return app;
  }

  get userName(): string {
    return (this.detected ??= this.options.userName ?? this.memory.userName ?? detectUserFirstName());
  }
  private detected?: string;
  private closed = false;

  private remember(change: (memory: Memory) => void): void {
    change(this.memory);
    const { dataDir } = this.options;
    if (!dataDir || !this.alone) return;
    try {
      saveFile(memoryFile(dataDir), JSON.stringify(this.memory, null, 2));
    } catch (err) {
      this.say(`Couldn't save your list of projects: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The link to the app itself. */
  startUrl(hints: { here?: string; invite?: string } = {}): string {
    return startUrl(this.url, this.key, hints);
  }

  /** The own projects that are shared right now. */
  private sharedRooms() {
    const { shared } = this.memory;
    return this.server.store.listRooms().filter((room) => shared.includes(room.id) && room.status !== "closed" && Boolean(room.folder));
  }

  /** Whether a project is shared or a teammate's. Multiplayer only shows up in T3 Code for those. */
  private isTeam(key: string): boolean {
    return this.memory.teams.some((t) => t.roomId === key) || this.sharedRooms().some((room) => room.folder === key);
  }

  /** Connects this person's AI to their teams again after a restart. Without a team, nothing starts. */
  resume(): void {
    if (!this.alone) return;
    const rooms = this.sharedRooms();
    if (rooms.length > 0) this.shareAgain();
    for (const { folder, name } of rooms) {
      if (isFolder(folder!)) void this.openProject(folder!).catch((err: unknown) => this.say(`${name} couldn't be opened: ${reasonOf(err)}`));
    }
    for (const { roomId } of this.memory.teams) void this.returnTo(roomId);
  }

  /** Back to a teammate's project. Their computer may be off, so this keeps looking, less and less often. */
  private async returnTo(roomId: string, tries = 0): Promise<void> {
    const team = () => this.memory.teams.find((t) => t.roomId === roomId);
    if (this.closed || !team() || !isFolder(team()!.folder)) return;
    try {
      await this.openAny(roomId, {});
    } catch (err) {
      const now = team();
      if (this.closed || !now || (await this.checkOver(roomId))) return;
      if (tries === 0) this.say(`${now.title} isn't reachable. Still trying. (${reasonOf(err)})`);
      setTimeout(() => void this.returnTo(roomId, tries + 1), RETURN_RETRY_MS[Math.min(tries, RETURN_RETRY_MS.length - 1)]).unref();
    }
  }

  /**
   * Whether a teammate's project is over for this person: the host ended it or took them off the team.
   * If so it's forgotten here too. A host that can't be reached may be back, so that isn't it.
   */
  private async checkOver(key: string): Promise<boolean> {
    const team = this.memory.teams.find((t) => t.roomId === key);
    if (!team) return !this.isTeam(key);
    try {
      const client = new RoomClient({ serverUrl: team.serverUrl, token: team.token });
      if ((await client.getAccess(key)).role === "member") return false;
    } catch (err) {
      if (!(err instanceof ClientError && [401, 403, 404].includes(err.statusCode))) return false;
    }
    await this.over(key);
    return true;
  }

  private async over(roomId: string): Promise<void> {
    const title = this.memory.teams.find((t) => t.roomId === roomId)?.title;
    if (title) this.say(`${title} is over. Your code and your chats are as you left them.`);
    const project = this.forget(roomId);
    await project?.worker.quit().catch(() => {});
  }

  /** Nothing on this computer leads to the project any more. Folders, branches and chats are none of its business. */
  private forget(roomId: string): OpenProject | undefined {
    const project = this.drop(roomId);
    this.left.add(roomId);
    this.remember((m) => {
      m.teams = m.teams.filter((t) => t.roomId !== roomId);
      m.shared = m.shared.filter((id) => id !== roomId);
      delete m.lanes[roomId];
    });
    forgetKey(roomId);
    this.tidyUp();
    return project;
  }

  /** Without a team left, T3 Code goes back to how it was, and nobody outside gets in. */
  private tidyUp(): void {
    if (!this.alone) return;
    const { dataDir, baseDir } = this.options;
    if (this.sharedRooms().length === 0) {
      this.shared = false;
      if (this.memory.wifi) this.remember((m) => delete m.wifi);
      if (this.tunnel || this.wifi) setTimeout(() => void this.closeUp(), CLOSE_AFTER_MS).unref();
      if (this.memory.teams.length === 0 && dataDir) {
        try {
          if (hasTeamTools(baseDir)) setTeamTools(false, boardDir(dataDir)!, baseDir);
        } catch (err) {
          this.say(`Couldn't take the team's tools out of T3 Code's settings: ${reasonOf(err)}`);
        }
      }
    }
  }

  private async closeUp(): Promise<void> {
    if (this.shared || this.closed) return; // shared again meanwhile
    const { tunnel } = this;
    this.tunnel = this.wifi = null;
    this.lostLink = false;
    this.server.shareUrl = undefined;
    await Promise.all([tunnel?.close().catch(() => {}), this.server.stopListeningOutside()]);
  }

  /**
   * Leaves a teammate's project, or ends an own one for everyone. It always works on this computer.
   * `reached` says whether the host heard it, who otherwise still has this person on the team.
   */
  private async leaveTeam(key: string): Promise<{ reached: boolean }> {
    const team = this.memory.teams.find((t) => t.roomId === key);
    if (!team) {
      const room = this.sharedRooms().find((r) => r.folder === key || r.id === key);
      if (room) {
        this.server.endProject(room.id, this.userName);
        this.say(`${room.name} has ended for everyone.`);
        await this.forget(room.id)?.worker.quit().catch(() => {});
      }
      return { reached: true };
    }
    const project = this.forget(key);
    const goodbye = new RoomClient({ serverUrl: team.serverUrl, token: team.token }).leaveTeam(key, AbortSignal.timeout(GOODBYE_MS)).then(
      () => true,
      // Someone who isn't on the team any more has nothing left to tell.
      (err: unknown) => err instanceof ClientError && [401, 404].includes(err.statusCode)
    );
    const [reached] = await Promise.all([goodbye, project?.worker.quit().catch(() => {})]);
    this.say(`You left ${team.title}.${reached ? "" : " The host couldn't be reached, so they still see you on the team."}`);
    return { reached };
  }

  /**
   * Gets a link that works from anywhere, which can take Cloudflare minutes. The server answers nobody who
   * comes in that way while nothing is shared.
   */
  prepareInvites(): void {
    if (this.options.localOnly || this.closed) return;
    const { tunnel } = this;
    if (tunnel && !(tunnel.failedAt && Date.now() - tunnel.failedAt > TUNNEL_RETRY_MS)) return;
    const started: MultiplayerApp["tunnel"] = (this.options.startTunnel ?? startTunnel)(this.url);
    this.tunnel = started;
    void started?.ready.then((url) => {
      if (url) started.url = url;
      else started.failedAt = Date.now();
      this.openUp();
      if (url) void started.gone?.then(() => this.replaceTunnel(started));
      else if (this.lostLink) setTimeout(() => this.prepareInvites(), NEW_LINK_RETRY_MS).unref();
    });
  }

  /** The link that worked is dead, so get another one before someone is sent it. */
  private replaceTunnel(old: MultiplayerApp["tunnel"]): void {
    if (this.closed || this.tunnel !== old) return;
    this.tunnel = null;
    if (this.server.shareUrl === old!.url) this.server.shareUrl = undefined;
    if (this.shared) {
      this.lostLink = true;
      this.say("Cloudflare closed the link for your teammates. Getting a new one…");
    }
    this.prepareInvites();
  }
  private lostLink = false;

  /** Once someone is invited, teammates get the best address there is. */
  private openUp(): void {
    const { tunnel } = this;
    if (this.shared && tunnel?.url) {
      this.server.shareUrl = tunnel.url;
      if (this.lostLink) {
        this.lostLink = false;
        this.say("There's a new link. Click Invite and send it to your teammates, so they can get back in.");
        for (const roomId of this.memory.shared) this.server.tellNewLink(roomId);
      }
    } else if (this.shared && (!tunnel || tunnel.failedAt)) void this.shareOnWifi();
  }

  private shareOnWifi(): Promise<Reach> {
    return (this.wifi ??= (async () => {
      const lanIp = detectLanIp();
      const onWifi = lanIp !== null && (await this.server.listenOn(lanIp).then(() => true, () => false));
      this.server.shareUrl ??= onWifi ? this.url.replace("127.0.0.1", lanIp) : this.url;
      return onWifi ? "wifi" : "here";
    })());
  }

  /** Teammates find their way back by themselves to a project they were invited to before. */
  private shareAgain(): void {
    this.shared = true;
    this.prepareInvites();
    this.openUp();
    if (this.memory.wifi) void this.shareOnWifi();
  }

  /**
   * The link to send to teammates. The project can't be reached from outside before someone asks for it.
   * While the one that works from anywhere isn't there yet, `wifi` gets one for the same Wi-Fi.
   */
  async invite(roomId: string, wifi = false): Promise<Invite> {
    const { inviteToken, folder } = this.server.store.getRoom(roomId);
    if (!this.memory.shared.includes(roomId)) this.remember((m) => m.shared.push(roomId));
    this.shared = true;
    if (wifi && !this.memory.wifi) this.remember((m) => (m.wifi = true));
    this.prepareInvites();
    const { tunnel } = this;
    const soon = Boolean(tunnel && !tunnel.url && !tunnel.failedAt);
    let reach: Reach | null = "anywhere";
    if (tunnel?.url) this.server.shareUrl = tunnel.url;
    else reach = !soon || wifi || this.wifi ? await this.shareOnWifi() : null;
    const url = reach ? `${this.server.shareUrl}/r/${encodeURIComponent(roomId)}#${new URLSearchParams({ token: inviteToken })}` : "";
    const repository = folder ? await repositoryOf(folder) : undefined;
    return { url, repository, code: url ? encodeInvite(parseInviteLink(url)) : "", reach, ...(soon ? { soon } : {}), ...(tunnel?.failedAt ? { failed: true } : {}) };
  }

  /** Opens a folder as a project of your own, where it was left if it was open before. */
  async openProject(folder: string, input: { title?: string; userName?: string; fresh?: boolean } = {}): Promise<OpenProject> {
    const project = realFolder(folder);
    const already = this.open.find((p) => p.key === project);
    if (already && !input.fresh) return already;
    if (input.fresh) await this.startClean(project);
    return this.once(project, () => this.host(project, input));
  }

  /** What was going on in a folder ends, for its teammates too. It stays on disk, but the folder no longer leads to it. */
  private async startClean(project: string): Promise<void> {
    const open = this.open.find((p) => p.key === project);
    if (this.sharedRooms().some((room) => room.folder === project)) await this.leaveTeam(project);
    else if (open) await this.disconnect(open);
    for (const old of this.server.store.listRooms()) if (old.folder === project) this.server.store.setFolder(old.id, "");
  }

  /** Shares a project: only from here on is this person's AI connected, and only from here on is there anything to see. */
  async shareProject(folder: string, title?: string): Promise<OpenProject> {
    const project = await this.openProject(folder, { title });
    this.left.delete(project.roomId);
    this.remember((m) => m.shared.includes(project.roomId) || m.shared.push(project.roomId));
    this.shareAgain();
    return project;
  }

  /** Two pages can ask for the same project at the same moment. Its AI connects only once. */
  private once(key: string, start: () => Promise<OpenProject>): Promise<OpenProject> {
    let opening = this.opening.get(key);
    if (!opening) {
      opening = start().finally(() => this.opening.delete(key));
      this.opening.set(key, opening);
    }
    return opening;
  }

  private async host(project: string, input: { title?: string; userName?: string; fresh?: boolean }): Promise<OpenProject> {
    const { options, server } = this;
    const { fatal, note } = await checkT3(project, options.baseDir);
    if (fatal) throw new ProjectError(fatal);

    const userName = input.userName || this.userName;
    const known = async () => (await listProjects(options.baseDir)).find((p) => realPath(p.path) === project)?.title;
    const roomName = options.roomName ?? (input.title || (await known()) || path.basename(project) || "Multiplayer");
    const mode = options.mode ?? "code";
    const room = this.alone && !input.fresh ? this.savedRoom(project, roomName) : undefined;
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

    const mine = ownAgents(server, roomId);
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
      readChanges: this.sharesChanges ? changesIn(project) : undefined,
      boardDir: boardDir(options.dataDir),
      onStatus: (line) => ready && this.say(line)
    });
    const agent = await worker.start();
    if (server.store.getRoom(roomId).turnPolicy === "lead" && !lead) await client.setLead(roomId, agent.id);
    ready = true;

    const { name: title } = server.store.getRoom(roomId);
    const opened: OpenProject = { key: project, title, folder: project, roomId, token, userName, resumed: room !== undefined, worker };
    this.open.unshift(opened);
    this.say(`${title} is open${opened.resumed ? ", right where you left it" : ""}. ${agentName} is connected.`);
    if (note) this.say(note);
    if (this.memory.shared.includes(roomId)) this.shareAgain();
    return opened;
  }

  /** The room a folder was open in before. Ones from before folders were remembered go by their name. */
  private savedRoom(project: string, title: string) {
    const { store } = this.server;
    const base = path.basename(project);
    const rooms = store.listRooms().filter((room) => room.status !== "closed");
    return (
      rooms.find((room) => room.folder === project) ??
      rooms.find((room) => room.folder === undefined && [title, base, `${base} Room`].includes(room.name) && ownAgents(this.server, room.id).length > 0)
    );
  }

  /** With a worktree the AI doesn't work in the folder, so its changes aren't there either. */
  get sharesChanges(): boolean {
    return !this.options.hideChanges && !this.options.worktree && !this.options.branch;
  }

  /**
   * Connects this person's AI to a teammate's project. Waits until the host says yes. Without a folder
   * they get a copy of the project by themselves, and `onCopying` hears when that starts.
   */
  async joinTeam(invite: string, folder: string, userName?: string, signal?: AbortSignal, onCopying?: () => void): Promise<OpenProject> {
    const link = parseInviteLink(invite);
    let project = folder ? realFolder(folder) : "";
    const already = this.open.find((p) => p.roomId === link.roomId);
    if (already && (!already.serverUrl || already.serverUrl === link.serverUrl)) return already;
    // Someone else's link with the id of a project here would get what this page says about that project.
    if (link.serverUrl === this.url || link.serverUrl === this.server.shareUrl || this.server.store.listRooms().some((r) => r.id === link.roomId)) {
      throw new ProjectError("This is an invite to your own project. Send it to a teammate, or open the project from your list.");
    }
    // The host started again on another address.
    if (already) await this.disconnect(already);
    const known = this.memory.teams.some((t) => t.roomId === link.roomId);
    this.left.delete(link.roomId);

    const consent = new OwnerConsent(this.memory.lanes[link.roomId], (standing) =>
      this.remember((m) => {
        if (standing.lane || standing.leads) m.lanes[link.roomId] = standing;
        else delete m.lanes[link.roomId];
      })
    );
    const joined = await connectToTeam(
      { ...this.options, ...link, consent, boardDir: boardDir(this.options.dataDir), name: this.options.agentName, project, userName: userName || this.userName },
      {
        signal,
        onWaiting: (name) => this.say(`Asked the host to let you in as ${name}.`),
        onStatus: (line) => this.say(line),
        ...(project ? {} : {
          getCopy: async (repository) => {
            if (!repository) throw new NoCopyError("Your teammate's project isn't on GitHub. Ask them to put it there and try again, or pick your own copy of it.");
            onCopying?.();
            this.say(`Getting ${repository}…`);
            const own = new Set(this.open.filter((p) => !p.serverUrl).map((p) => p.folder));
            const copy = await copyOf(repository, this.options.baseDir, (at) => own.has(realPath(at)));
            return (project = realFolder(copy.path));
          }
        }),
        onGone: () => void this.over(link.roomId)
      }
    );
    const { roomName: title, token, worker } = joined;
    if (this.left.has(link.roomId)) {
      // They left while this was still connecting, which it only did because they were on the team before.
      await worker.quit().catch(() => {});
      throw new ProjectError(known ? `You left ${title}.` : `${title} ended.`);
    }
    const opened: OpenProject = { ...link, key: link.roomId, title, folder: project, token, userName: joined.userName, resumed: false, worker, consent };
    this.open.unshift(opened);
    this.remember((m) => {
      m.teams = [{ ...link, token, folder: project, title }, ...m.teams.filter((t) => t.roomId !== link.roomId)].slice(0, 30);
    });
    this.say(`${joined.agentName} joined ${title}.`);
    if (joined.note) this.say(joined.note);
    return opened;
  }

  /** For a moment, to connect again some other way. */
  private async disconnect(project: OpenProject): Promise<void> {
    this.drop(project.roomId);
    await project.worker.stop().catch(() => {});
  }

  private drop(roomId: string): OpenProject | undefined {
    const at = this.open.findIndex((p) => p.roomId === roomId);
    return at >= 0 ? this.open.splice(at, 1)[0] : undefined;
  }

  private say(line: string): void {
    this.options.onStatus?.(line);
  }

  /** What the page asks for. The server has checked that it's really that page. */
  private async handle(method: string, route: string, input: Record<string, unknown>, headers: IncomingHttpHeaders): Promise<unknown> {
    switch (`${method} ${route}`) {
      case "GET ":
        return this.overview(text(input.here));
      case "GET t3":
        return this.pageLink(headers);
      case "GET at": {
        const folder = await projectFolder({ thread: text(input.thread), project: text(input.project) }, this.options.baseDir);
        const teams = this.teams().length > 0;
        if (!folder) return { teams };
        // T3 Code keeps chats without a project in a folder of its own.
        if (realPath(folder) === realPath(path.join(t3Home(this.options.baseDir), "scratch"))) return { teams, noProject: true };
        const key = this.usedLast(realPath(folder));
        const title = (await listProjects(this.options.baseDir)).find((p) => p.path === folder)?.title;
        return { key, title: title || path.basename(folder), own: path.isAbsolute(key), team: this.isTeam(key), teams };
      }
      case "GET tools":
        return { on: hasTeamTools(this.options.baseDir), asked: this.memory.noTools === true, possible: Boolean(this.options.dataDir) };
      case "POST tools": {
        const on = input.on === true;
        const dir = boardDir(this.options.dataDir);
        if (!dir) throw new ProjectError("This needs a place to save things, and this copy of Multiplayer has none.");
        if (on || hasTeamTools(this.options.baseDir)) setTeamTools(on, dir, this.options.baseDir);
        this.remember((m) => (m.noTools = on ? undefined : true));
        return { on, asked: !on, possible: true };
      }
      case "GET projects":
        return { projects: await this.projects() };
      case "GET folders": {
        const listing = listFolders(text(input.path));
        return { ...listing, where: tilde(listing.path) };
      }
      case "POST new":
        return createProject(text(input.name), this.options.baseDir);
      case "POST open":
        return this.show(await this.openAny(text(input.key), { title: text(input.title), fresh: input.fresh === true }));
      case "POST share":
        return this.show(await this.shareProject(text(input.key), text(input.title)));
      case "GET teams":
        return { teams: this.teams() };
      case "POST folder":
        await this.openFolder(text(input.key), input.fresh === true);
        return {};
      case "POST invite":
        return this.invite(text(input.roomId), input.wifi === true);
      case "POST name": {
        const userName = text(input.userName).slice(0, 40);
        if (!userName) throw new ProjectError("Your teammates need a name to call you.");
        this.detected = userName;
        this.remember((m) => (m.userName = userName));
        return { userName };
      }
      case "POST join":
        return this.startJoining(text(input.invite), text(input.path));
      case "GET join":
        return this.joinState();
      case "DELETE join":
        this.joining?.abort.abort();
        this.joining = null;
        return {};
      case "POST leave":
        return this.leaveTeam(text(input.key));
      case "POST over":
        return { over: await this.checkOver(text(input.key)) };
      default:
        throw new StoreError(404, "Route not found.");
    }
  }

  /** This person's teams, the one they were in last first. */
  private teams(): Array<{ key: string; title: string; own: boolean }> {
    const { teams, opened } = this.memory;
    return [...this.sharedRooms().map((room) => ({ key: room.folder!, title: room.name, own: true })), ...teams.map((t) => ({ key: t.roomId, title: t.title, own: false }))].sort((a, b) =>
      (opened[b.key] ?? "").localeCompare(opened[a.key] ?? "")
    );
  }

  /** Where to find T3 Code's page with the team in it, or why it has to be the simple one. */
  private async pageLink(headers: IncomingHttpHeaders): Promise<unknown> {
    if (!this.page) return { problem: "" };
    const link = await this.page.link(headers);
    const problem = "closed" in link ? await t3Problem() : null;
    return problem ? { problem } : link;
  }

  /** Opens one of the projects in the list, whoever's computer it's on. */
  private async openAny(key: string, input: { title?: string; fresh?: boolean }): Promise<OpenProject> {
    const open = this.open.find((p) => p.key === key);
    if (open && !input.fresh) return open;
    const team = this.memory.teams.find((t) => t.roomId === key);
    if (!team) return this.openProject(key, input);
    const link = `${team.serverUrl}/r/${encodeURIComponent(team.roomId)}#${new URLSearchParams({ token: team.token })}`;
    // Being let in was settled before, so this doesn't wait for anyone.
    return this.once(key, () => this.joinTeam(link, team.folder));
  }

  /** For a folder named in the terminal. T3 Code gets to know it if it doesn't yet, and nothing starts. The simple page goes straight in. */
  async openFolder(folder: string, fresh = false): Promise<void> {
    if (!this.page) return void this.show(await this.openProject(folder, { fresh }));
    const project = realFolder(folder);
    if (fresh) await this.startClean(project);
    const { baseDir } = this.options;
    if (!(await listProjects(baseDir)).some((p) => realPath(p.path) === project)) await addToT3(path.basename(project), project, baseDir);
  }

  private show({ key, roomId, token, userName }: OpenProject): OpenedInfo {
    this.remember((m) => (m.opened[key] = new Date().toISOString()));
    return { key, roomId, token, userName };
  }

  /** Everything the sidebar lists: what was opened here first, then the rest in T3 Code's order. */
  private async projects(): Promise<unknown[]> {
    const { opened, teams } = this.memory;
    const known = await listProjects(this.options.baseDir);
    const own = new Map<string, LocalProject>(known.map((p) => [realPath(p.path), p]));
    for (const p of this.open) if (!p.serverUrl && !own.has(p.key)) own.set(p.key, { title: p.title, path: p.folder });
    // Folders chosen here that T3 Code doesn't know yet.
    for (const key of Object.keys(opened)) {
      if (path.isAbsolute(key) && !own.has(key) && isFolder(key)) own.set(key, { title: path.basename(key), path: key });
    }
    // A copy of a teammate's project is only a second entry for the same thing, unless it's also used by itself.
    for (const { folder } of teams) if (!opened[folder]) own.delete(folder);
    const rows = [
      ...teams.map((t) => ({ key: t.roomId, title: t.title, folder: t.folder, team: true, roomId: t.roomId as string | undefined })),
      ...[...own].map(([key, p]) => {
        const room = this.savedRoom(key, p.title);
        return { key, title: room?.name ?? p.title, folder: p.path, team: false, roomId: room?.id };
      })
    ];
    return rows
      .map((row, at) => ({ row, at, used: opened[row.key] ?? "" }))
      .sort((a, b) => b.used.localeCompare(a.used) || a.at - b.at)
      .map(({ row: { folder, ...row } }) => {
        const open = this.open.find((p) => p.key === row.key);
        if (!open) return { ...row, where: tilde(folder) };
        const working = !open.serverUrl && ownAgents(this.server, open.roomId).some((p) => p.status === "thinking");
        return {
          ...row,
          roomId: open.roomId,
          where: tilde(folder),
          status: working ? "thinking" : "online",
          requests: open.serverUrl ? 0 : this.server.store.getRequests(open.roomId).length
        };
      });
  }

  private async overview(here: string): Promise<unknown> {
    const [problem, projects, known] = await Promise.all([t3Problem(), this.projects(), listProjects(this.options.baseDir)]);
    const current = here ? projectAt(here, known) : undefined;
    return { userName: this.userName, theme: detectT3Theme(), problem, projects, here: current && this.usedLast(realPath(current.path)) };
  }

  /** A folder can be shared and be the copy for a teammate's project too. Whichever was open last is meant. */
  private usedLast(folder: string): string {
    const { opened, teams } = this.memory;
    const joined = teams.filter((t) => t.folder === folder).map((t) => t.roomId);
    const keys = joined.length > 0 && !this.isTeam(folder) ? joined : [...joined, folder];
    return keys.reduce((a, b) => ((opened[b] ?? "") > (opened[a] ?? "") ? b : a));
  }

  private startJoining(invite: string, folder: string): JoinState {
    const { roomId } = parseInviteLink(invite);
    // A new link to a team this person was on already.
    folder ||= this.memory.teams.find((t) => t.roomId === roomId && isFolder(t.folder))?.folder ?? "";
    this.joining?.abort.abort();
    const abort = new AbortController();
    const joining: JoinState & { abort: AbortController } = { state: "waiting", abort };
    this.joining = joining;
    this.joinTeam(invite, folder, undefined, abort.signal, () => (joining.state = "copying")).then(
      (project) => Object.assign(joining, { state: "done", project: this.show(project) }),
      (err: unknown) => Object.assign(joining, { state: err instanceof NoCopyError ? "copy" : "failed", error: err instanceof Error ? err.message : String(err) })
    );
    return this.joinState();
  }

  private joinState(): JoinState {
    if (!this.joining) return { state: "failed", error: "Multiplayer was restarted. Try again." };
    const { abort: _abort, ...state } = this.joining;
    return state;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.joining?.abort.abort();
    await Promise.all(this.open.splice(0).map((p) => p.worker.stop().catch(() => {})));
    await this.tunnel?.close().catch(() => {});
    await this.page?.close().catch(() => {});
    await this.server.close().catch(() => {});
    const { dataDir } = this.options;
    if (dataDir && readRunning(dataDir)?.key === this.key) fs.rmSync(runningFile(dataDir), { force: true });
  }
}

/** The AIs of the project's host. */
function ownAgents(server: RoomServer, roomId: string) {
  return server.store.getParticipants(roomId).filter((p) => p.kind === "agent" && !p.memberId);
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function realPath(folder: string): string {
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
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

const memoryFile = (dataDir: string) => path.join(dataDir, "app.json");

function readMemory(dataDir?: string | null): Memory {
  const empty: Memory = { key: crypto.randomBytes(24).toString("base64url"), opened: {}, teams: [], shared: [], lanes: {} };
  if (!dataDir) return empty;
  try {
    const saved = JSON.parse(fs.readFileSync(memoryFile(dataDir), "utf8")) as Partial<Memory>;
    const list = <T>(value: T[] | undefined, ok: (item: T) => boolean) => (Array.isArray(value) ? value.filter(ok) : []);
    return {
      key: typeof saved.key === "string" && saved.key.length >= 16 ? saved.key : empty.key,
      userName: text(saved.userName) || undefined,
      opened: saved.opened && typeof saved.opened === "object" && !Array.isArray(saved.opened) ? saved.opened : {},
      teams: list(saved.teams, (t) => [t?.roomId, t?.serverUrl, t?.token, t?.folder, t?.title].every((v) => typeof v === "string")),
      shared: list(saved.shared, (id) => typeof id === "string"),
      lanes: saved.lanes && typeof saved.lanes === "object" && !Array.isArray(saved.lanes) ? saved.lanes : {},
      wifi: saved.wifi === true || undefined,
      noTools: saved.noTools === true || undefined
    };
  } catch {
    return empty;
  }
}

/* ---------- One app per computer ---------- */

const runningFile = (dataDir: string) => path.join(dataDir, "running.json");

function readRunning(dataDir: string): { url: string; key: string; version?: string } | null {
  try {
    const saved = JSON.parse(fs.readFileSync(runningFile(dataDir), "utf8")) as { url: string; key: string; version?: string };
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
  open(folder: string, input?: { fresh?: boolean }): Promise<void>;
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
    const answer = (await res.json()) as { error?: string };
    if (!res.ok) throw new Error(answer.error);
    return answer;
  };
  try {
    await call("GET", "join");
  } catch {
    return null;
  }
  if (saved.version !== SERVER_VERSION) {
    throw new Error("Another version of Multiplayer is still running in a different terminal window. Press Ctrl+C there, then try again.");
  }
  return {
    startUrl: (hints = {}) => startUrl(saved.url, saved.key, hints),
    open: async (folder, input = {}) => void (await call("POST", "folder", { key: folder, ...input }))
  };
}
