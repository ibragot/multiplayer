import crypto from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccessInfo,
  CreateClaimRequest,
  CreateRoomRequest,
  CreateTabRequest,
  CreateTaskRequest,
  HeartbeatRequest,
  JoinRoomRequest,
  Message,
  MessageMetadata,
  ChatTab,
  Participant,
  PutChangesRequest,
  PostMessageRequest,
  PostTabMessageRequest,
  Room,
  RoomEvent,
  RoomEventType,
  RoomSnapshot,
  TabTurnAssignment,
  TaskItem,
  TriggerTurnRequest,
  TurnAssignment,
  UpdateParticipantRequest,
  UpdateRoomRequest,
  UpdateTabRequest,
  UpdateTaskRequest,
  hasGoal,
  stripJoinToken
} from "./protocol.js";
import { renderJoinScript } from "./join-script.js";
import { Access, RoomStore, StoreError } from "./store.js";

export interface RoomServerOptions {
  host?: string;
  port?: number;
  dataDir?: string | null;
  webDir?: string | null;
  /** When set, only this token can create or list projects. */
  adminToken?: string;
  /** How long to hold a request for news before answering that there is none. */
  pollHoldMs?: number;
  /** How long someone may be disconnected before they count as gone. */
  presenceGraceMs?: number;
  /** How long to wait for more reports before handing the lead its turn. */
  reportWindowMs?: number;
}

/** Answers what the owner's own page asks of this computer. `path` is what comes after `/app/`. */
export type AppHandler = (method: string, path: string, input: Record<string, unknown>) => Promise<unknown>;

/** Whose events these are, by member id; `undefined` is the owner. Without an audience everyone gets them. */
type Audience = Array<string | undefined>;

/** Someone waiting to hear what happens next. */
interface Listener {
  access: Access;
  participantId?: string;
  answer(): void;
}

interface RoomRuntime {
  eventSeq: number;
  eventLog: Array<{ numericId: number; event: RoomEvent; audience?: Audience }>;
  /** Events up to here are no longer in the log. */
  forgotten: number;
  listeners: Set<Listener>;
  pendingTurnQueue: Array<{ participantId: string; reason: string; triggeredBySeq: number }>;
  passedOnSeq: Map<number, Set<string>>;
  lastAgentSpeakerId: string | null;
  /** Lead mode runs AIs side by side: how many turns each one still has to answer. */
  busy: Map<string, number>;
  reportTimer: NodeJS.Timeout | null;
  answering: NodeJS.Timeout | null;
  goneTimers: Map<string, NodeJS.Timeout>;
  /** What each AI changed, per file. Only kept while the server runs. */
  patches: Map<string, Record<string, string>>;
}

/** Turns the AIs may take before pausing so a person can check in. */
export const TURN_BATCH = 60;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_EVENT_LOG = 500;
export const SERVER_VERSION = "0.2.0"; // same as package.json

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function resolveDefaultWebDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../web"), // dist/src/server.js -> <repo>/web
    path.resolve(here, "../web"),    // src/server.ts -> <repo>/web
    path.resolve(process.cwd(), "web")
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const PAGE_POLICY = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'", // avatar hues and theme previews
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

/** Pages of other sites can't frame, read or sniff anything here. */
function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", PAGE_POLICY);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

/* ---------- Who may see and do what ---------- */

const scopeOf = (access: Access): string | undefined => (access.role === "member" ? access.member.id : undefined);

/** People who only watch learn who does what, not which machines, files or threads are involved. */
function watchedParticipant(p: Participant): Participant {
  const { id, roomId, name, kind, role, ownerName, model, activity, chattingSince, status, joinedAt, lastSeenAt } = p;
  return { id, roomId, name, kind, role, ownerName, model, activity, chattingSince, status, joinedAt, lastSeenAt, machine: "" };
}

function watchedMessage({ senderMachine: _machine, metadata, ...message }: Message): Message {
  return { ...message, metadata: metadata && { ...metadata, threadId: undefined } };
}

function eventFor(access: Access, event: RoomEvent, audience?: Audience): RoomEvent | null {
  if (audience) {
    const isTeam = access.role === "owner" || access.role === "member";
    return isTeam && audience.includes(scopeOf(access)) ? event : null;
  }
  if (access.role !== "watcher") return event;
  if (event.type === "turn.assigned") return null;
  if (event.type === "message.created") return { ...event, data: watchedMessage(event.data as Message) };
  if (/^participant\.(?:joined|updated|left)$/.test(event.type)) {
    return { ...event, data: watchedParticipant(event.data as Participant) };
  }
  return event;
}

function ownerOnly(access: Access): void {
  if (access.role !== "owner") throw new StoreError(403, "Only the host can do that.");
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  // Web pages elsewhere can post forms and text here, but not JSON.
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "application/json")) {
    throw new StoreError(415, "Send JSON.");
  }
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new StoreError(413, "Request body exceeds 1 MiB limit.");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {} as T;
  }
  try {
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object") throw new Error("not an object");
    return body as T;
  } catch {
    throw new StoreError(400, "Invalid JSON request body.");
  }
}

function isLoopback(address: string | undefined): boolean {
  return address === "::1" || /^(?:::ffff:)?127\./.test(address ?? "");
}

/** A page on this computer, rather than one that came in through the Wi-Fi or a tunnel. */
function isOwnPage(req: IncomingMessage, url: URL): boolean {
  const local = ["127.0.0.1", "localhost"].includes(url.hostname) && isLoopback(req.socket.remoteAddress);
  return local && req.headers["x-forwarded-for"] === undefined && req.headers["cf-connecting-ip"] === undefined;
}

function extractToken(req: IncomingMessage, url: URL): string | undefined {
  const auth = req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const queryToken = url.searchParams.get("token");
  if (queryToken) return queryToken.trim();
  return undefined;
}

export class RoomServer {
  readonly store: RoomStore;
  /** The address teammates use, when it isn't the one the owner's page is on. */
  shareUrl?: string;
  /** Set when this server is part of the app on someone's computer, rather than running by itself. */
  app?: AppHandler;
  /** Where a project on a teammate's computer is, so its owner here can use it from their own page. */
  elsewhere?: (roomId: string) => string | undefined;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly webDir: string | null;
  private readonly adminToken?: string;
  private readonly pollHoldMs: number;
  private readonly presenceGraceMs?: number;
  private readonly reportWindowMs: number;
  private readonly startedAt = Date.now();
  private readonly runtimes = new Map<string, RoomRuntime>();
  private server: http.Server | null = null;
  private readonly extraServers: http.Server[] = [];
  private requestsTimer: NodeJS.Timeout | null = null;

  constructor(options: RoomServerOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 4317;
    this.webDir = options.webDir === undefined ? resolveDefaultWebDir() : options.webDir;
    this.adminToken = options.adminToken;
    // Proxies such as Cloudflare give up on a request after 100 seconds.
    this.pollHoldMs = options.pollHoldMs ?? 25_000;
    this.presenceGraceMs = options.presenceGraceMs;
    this.reportWindowMs = options.reportWindowMs ?? 1_500;
    this.store = new RoomStore(options.dataDir ?? null);
  }

  private serveStaticFile(res: ServerResponse, filePath: string): boolean {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.length,
      "Cache-Control": "no-cache"
    });
    res.end(data);
    return true;
  }

  private resolveLeadAgent(room: Room, participants: Participant[]): Participant | undefined {
    if (room.leadParticipantId) {
      const explicit = participants.find(
        (p) =>
          p.id === room.leadParticipantId &&
          p.kind === "agent" &&
          p.status !== "offline"
      );
      if (explicit) return explicit;
    }
    return participants.find((p) => p.kind === "agent" && p.status !== "offline");
  }

  private getRuntime(roomId: string): RoomRuntime {
    let rt = this.runtimes.get(roomId);
    if (!rt) {
      const now = Date.now();
      rt = {
        // Counting on from the clock keeps ids growing across restarts, so clients that
        // reconnect to a restarted server still get everything since.
        eventSeq: now,
        eventLog: [],
        forgotten: now,
        listeners: new Set(),
        pendingTurnQueue: [],
        passedOnSeq: new Map(),
        lastAgentSpeakerId: null,
        busy: new Map(),
        reportTimer: null,
        answering: null,
        goneTimers: new Map(),
        patches: new Map()
      };
      this.runtimes.set(roomId, rt);
    }
    return rt;
  }

  private isAdmin(token: string | undefined): boolean {
    if (!this.adminToken) return false;
    if (!token) return false;
    return timingSafeMatch(this.adminToken, token);
  }

  private requireAdminIfConfigured(req: IncomingMessage, url: URL): void {
    if (!this.adminToken) return;
    const token = extractToken(req, url);
    if (!this.isAdmin(token)) {
      throw new StoreError(401, "Valid admin token required.");
    }
  }

  private resolveAccess(roomId: string, req: IncomingMessage, url: URL): Access {
    const token = extractToken(req, url);
    const access = this.isAdmin(token) ? ({ role: "owner" } as const) : this.store.resolveAccess(roomId, token);
    if (!access) throw new StoreError(401, "This link doesn't work any more.");
    return access;
  }

  /** Members speak and act for themselves and their own AI only. */
  private mustOwn(roomId: string, access: Access, participantId: string | undefined): void {
    if (access.role === "owner") return;
    const participant = this.store.getParticipant(roomId, participantId ?? "");
    if (access.role !== "member" || participant?.memberId !== access.member.id) {
      throw new StoreError(403, "You can only do that for yourself or your own AI.");
    }
  }

  private accessInfo(roomId: string, access: Access): AccessInfo {
    const room = this.store.getRoom(roomId);
    const info: AccessInfo = { role: access.role, roomName: room.name };
    if (access.role === "member") info.name = access.member.name;
    if (access.role === "pending" || access.role === "declined") info.name = access.request.name;
    if (access.role === "owner" || access.role === "member") {
      info.inviteToken = room.inviteToken;
      info.shareUrl = this.shareUrl;
    }
    if (access.role === "owner") {
      info.watchToken = room.watchToken;
      info.requests = this.store.getRequests(roomId);
      info.members = this.store.getMembers(roomId);
    }
    return info;
  }

  private emitAccess(roomId: string): void {
    this.emit(roomId, "access.updated", this.accessInfo(roomId, { role: "owner" }), [undefined]);
  }

  /** Chats go to the person having them and the AI answering, nobody else. */
  private snapshotFor(roomId: string, access: Access, opts?: { afterSeq?: number; limit?: number }): RoomSnapshot {
    const snapshot = this.store.getSnapshot(roomId, opts);
    const scope = scopeOf(access);
    if (access.role !== "watcher") {
      return { ...snapshot, tabs: snapshot.tabs.filter((t) => this.store.tabAudience(roomId, t).includes(scope)) };
    }
    return {
      ...snapshot,
      participants: snapshot.participants.map(watchedParticipant),
      messages: snapshot.messages.map(watchedMessage),
      tabs: [],
      activeTurn: null
    };
  }

  /** Ends the live streams of people who no longer have access. */
  private disconnect(roomId: string, whom: (access: Access) => boolean): void {
    // Their next request is refused.
    for (const listener of [...this.getRuntime(roomId).listeners]) if (whom(listener.access)) listener.answer();
  }

  private removeMember(roomId: string, memberId: string): void {
    for (const p of this.store.getParticipants(roomId)) {
      if (p.memberId === memberId && p.status !== "offline") this.removeParticipant(roomId, p.id);
    }
    const { member, participants, tasks } = this.store.removeMember(roomId, memberId);
    this.disconnect(roomId, (access) => scopeOf(access) === memberId);
    for (const p of participants) {
      this.getRuntime(roomId).patches.delete(p.id);
      this.emit(roomId, "participant.removed", { participantId: p.id });
    }
    for (const task of tasks) this.emit(roomId, "task.updated", task);
    this.emit(roomId, "room.updated", stripJoinToken(this.store.getRoom(roomId)));
    this.emitArtifact(roomId);
    this.emitAccess(roomId);
    this.postSystemMessage(roomId, `${member.name} was removed from the project.`, "system", { aside: true });
  }

  private emit<T>(roomId: string, type: RoomEventType, data: T, audience?: Audience): RoomEvent<T> {
    const rt = this.getRuntime(roomId);
    const numericId = ++rt.eventSeq;
    const event: RoomEvent<T> = {
      id: String(numericId),
      type,
      roomId,
      timestamp: nowIso(),
      data
    };

    rt.eventLog.push({ numericId, event, audience });
    if (rt.eventLog.length > MAX_EVENT_LOG) {
      rt.forgotten = rt.eventLog.shift()!.numericId;
    }

    // One thing often leads to another, so give the rest a moment to go out together.
    if (rt.listeners.size > 0 && !rt.answering) {
      rt.answering = setTimeout(() => {
        rt.answering = null;
        for (const listener of [...rt.listeners]) {
          if (rt.eventLog.some((e) => e.numericId >= numericId && eventFor(listener.access, e.event, e.audience))) listener.answer();
        }
      }, 10);
    }

    return event;
  }

  private emitArtifact(roomId: string): void {
    try {
      this.emit(roomId, "artifact.updated", this.store.buildArtifact(roomId));
    } catch {
      // ignore if room removed
    }
  }

  private postSystemMessage(
    roomId: string,
    text: string,
    kind: "system" | "consensus" = "system",
    metadata?: MessageMetadata
  ): Message {
    const msg = this.store.appendMessage(roomId, {
      senderId: "system",
      senderName: "System",
      senderKind: "system",
      kind,
      text,
      metadata
    });
    this.emit(roomId, "message.created", msg);
    return msg;
  }

  private assignTurn(
    roomId: string,
    participant: Participant,
    triggeredBySeq: number,
    reason: string,
    persistAsActive = true
  ): TurnAssignment {
    const turn: TurnAssignment = {
      id: `trn_${crypto.randomBytes(5).toString("hex")}`,
      roomId,
      participantId: participant.id,
      participantName: participant.name,
      triggeredBySeq,
      reason,
      assignedAt: nowIso()
    };
    if (persistAsActive) {
      this.store.setActiveTurn(roomId, turn);
    }
    this.emit(roomId, "turn.assigned", turn);
    return turn;
  }

  private pauseRoom(roomId: string, why: string, kind: "system" | "consensus" = "system"): void {
    this.clearTurns(roomId);
    const updated = this.store.updateRoom(roomId, { status: "paused" });
    this.emit(roomId, "room.updated", stripJoinToken(updated));
    this.postSystemMessage(roomId, why, kind);
  }

  /** Un-pause, with room for another batch of turns if the last one ran out. */
  private openRoom(roomId: string): void {
    const room = this.store.getRoom(roomId);
    if (room.status === "closed") throw new StoreError(409, "This project is closed.");
    const spent = room.maxTurns > 0 && room.turnCount >= room.maxTurns;
    if (room.status === "open" && !spent) return;
    const updated = this.store.updateRoom(roomId, {
      status: "open",
      ...(spent ? { maxTurns: room.turnCount + TURN_BATCH } : {})
    });
    this.emit(roomId, "room.updated", stripJoinToken(updated));
  }

  private clearTurns(roomId: string): void {
    const rt = this.getRuntime(roomId);
    rt.pendingTurnQueue = [];
    rt.busy.clear();
    if (rt.reportTimer) clearTimeout(rt.reportTimer);
    rt.reportTimer = null;
  }

  /** The agent answered (or gave up on) one of its turns. */
  private settleTurn(roomId: string, participantId: string): void {
    const { busy } = this.getRuntime(roomId);
    const left = (busy.get(participantId) ?? 0) - 1;
    if (left > 0) busy.set(participantId, left);
    else busy.delete(participantId);
  }

  private wake(roomId: string, agent: Participant): void {
    if (agent.status !== "done") return;
    this.emit(roomId, "participant.updated", this.store.updateParticipant(roomId, agent.id, { status: "online" }));
  }

  /**
   * Lead mode: give an AI a turn without waiting for the others. One turn may wait
   * behind the running one; since an AI reads everything new when its turn starts,
   * more than that would only repeat work.
   */
  private assignParallel(
    roomId: string,
    agent: Participant,
    seq: number,
    reason: string
  ): TurnAssignment[] {
    const { busy } = this.getRuntime(roomId);
    const queued = busy.get(agent.id) ?? 0;
    if (queued >= 2) return [];
    busy.set(agent.id, queued + 1);
    this.wake(roomId, agent);
    return [this.assignTurn(roomId, agent, seq, reason, false)];
  }

  private startTasks(roomId: string, agent: Participant, ids?: string[]): TaskItem[] {
    const tasks = this.store
      .openTasksFor(roomId, agent)
      .filter((t) => (ids ? ids.includes(t.id) : t.status === "todo"));
    for (const task of tasks) {
      if (task.status === "in_progress") continue;
      this.emit(roomId, "task.updated", this.store.updateTask(roomId, task.id, { status: "in_progress" }));
    }
    if (tasks.length > 0) this.emitArtifact(roomId);
    return tasks;
  }

  /** Hands the lead a turn once reports stop coming in, so three AIs finishing together cost one turn. */
  private reportToLead(roomId: string, seq: number, reason: string): TurnAssignment[] {
    const rt = this.getRuntime(roomId);
    if (rt.reportTimer) clearTimeout(rt.reportTimer);
    rt.reportTimer = null;

    const deliver = (): TurnAssignment[] => {
      const room = this.store.getRoom(roomId);
      const participants = this.store.getParticipants(roomId);
      const lead = this.resolveLeadAgent(room, participants);
      if (!lead || room.status !== "open") return [];
      const working = participants.filter((p) => p.id !== lead.id && rt.busy.has(p.id)).map((p) => p.name);
      const rest = working.length > 0 ? `; still working: ${working.join(", ")}` : "; nobody else is working";
      return this.assignParallel(roomId, lead, seq, `${reason}${rest}`);
    };

    if (rt.busy.size === 0) return deliver();
    rt.reportTimer = setTimeout(() => {
      rt.reportTimer = null;
      deliver();
    }, this.reportWindowMs);
    rt.reportTimer.unref();
    return [];
  }

  private emitTab(roomId: string, tab: ChatTab): void {
    const { messages: _sentOnTheirOwn, ...rest } = tab;
    this.emit(roomId, "tab.updated", rest, this.store.tabAudience(roomId, tab));
    this.syncChatting(roomId, tab.agentId);
  }

  /** The rest of the team only sees that an AI is busy in a chat. */
  private syncChatting(roomId: string, agentId: string | undefined): void {
    const agent = this.store.syncChatting(roomId, agentId);
    if (agent) this.emit(roomId, "participant.updated", agent);
  }

  /** Someone's AI joined a project that is already going: have the lead find it something to do. */
  private welcome(roomId: string, agent: Participant): void {
    const room = this.store.getRoom(roomId);
    if (agent.kind !== "agent" || room.turnPolicy !== "lead" || room.status !== "open" || !hasGoal(room.task)) return;
    if (this.store.getMessages(roomId, { limit: 1 }).length === 0) return;
    const lead = this.resolveLeadAgent(room, this.store.getParticipants(roomId));
    if (!lead || lead.id === agent.id) return;
    this.reportToLead(
      roomId,
      0,
      `${agent.name} just joined and has nothing to do. If there is work it can take over, hand it over with \`[ASSIGN: @${agent.name} | task]\``
    );
  }

  private scheduleLeadTurns(
    roomId: string,
    room: Room,
    message: Message,
    sender: Participant | undefined
  ): TurnAssignment[] {
    const rt = this.getRuntime(roomId);
    const participants = this.store.getParticipants(roomId);
    const lead = this.resolveLeadAgent(room, participants);
    const mentioned = participants.filter(
      (p) =>
        p.kind === "agent" &&
        p.status !== "offline" &&
        p.id !== sender?.id &&
        message.mentions.some((name) => name.toLowerCase() === p.name.toLowerCase())
    );
    const assign = (agent: Participant, reason: string) =>
      this.assignParallel(roomId, agent, message.seq, reason);

    // A person spoke: whoever they named answers, otherwise the lead.
    if (sender?.kind !== "agent") {
      if (mentioned.length > 0) {
        return mentioned.flatMap((agent) => assign(agent, `mentioned by ${message.senderName}`));
      }
      return lead ? assign(lead, `${message.senderName} wrote to the team`) : [];
    }

    if (lead && sender.id === lead.id) {
      if (sender.status === "done") {
        if (rt.busy.size === 0) {
          this.pauseRoom(roomId, `${lead.name} says the goal is reached.`, "consensus");
        } else {
          // Others are still working, so it isn't over yet. The lead hears from them first.
          this.wake(roomId, sender);
        }
        return [];
      }

      const turns: TurnAssignment[] = [];
      const waiting: Participant[] = [];
      // The lead can hand itself work too.
      const ownTasks = this.store.openTasksFor(roomId, lead).some((t) => t.status === "todo");
      for (const agent of ownTasks ? [...mentioned, lead] : mentioned) {
        if (agent.autoAcceptLead === false) {
          if (this.store.openTasksFor(roomId, agent).some((t) => t.status === "todo")) waiting.push(agent);
          continue;
        }
        this.startTasks(roomId, agent);
        turns.push(
          ...assign(agent, agent.id === lead.id ? "work on the tasks you gave yourself" : `${lead.name} wrote to you`)
        );
      }
      for (const agent of waiting) {
        this.postSystemMessage(
          roomId,
          `${agent.name} is waiting for ${agent.ownerName || "its owner"} to approve its new tasks.`,
          "system",
          { participantId: agent.id }
        );
      }
      if (turns.length > 0 || waiting.length > 0 || rt.busy.size > 0) return turns;

      // Nobody was addressed: a person decides what's next. Without people in the room, keep going.
      if (participants.some((p) => p.kind === "human")) return [];
      const next = this.pickNextAgentInOrder(participants, lead.id, new Set([lead.id]));
      return next ? assign(next, `follow-up after ${lead.name}`) : [];
    }

    // A teammate spoke: pass it to the AI it named, or report back to the lead.
    const teammates = mentioned.filter((p) => p.id !== lead?.id);
    if (teammates.length > 0) {
      return teammates.flatMap((agent) => assign(agent, `mentioned by ${sender.name}`));
    }
    return this.reportToLead(roomId, message.seq, `${sender.name} reported back`);
  }

  private pickNextAgentInOrder(
    participants: Participant[],
    afterParticipantId: string | null,
    excludeIds: Set<string>
  ): Participant | undefined {
    const agents = participants.filter((p) => p.kind === "agent");
    if (agents.length === 0) return undefined;

    const startIdx = afterParticipantId
      ? agents.findIndex((a) => a.id === afterParticipantId)
      : -1;

    for (let offset = 1; offset <= agents.length; offset++) {
      const candidate = agents[(startIdx + offset) % agents.length]!;
      if (
        candidate.status !== "offline" &&
        candidate.status !== "done" &&
        !excludeIds.has(candidate.id)
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  private scheduleNextTurn(
    roomId: string,
    triggerMessage: Message,
    sender: Participant | undefined
  ): TurnAssignment[] {
    const room = this.store.getRoom(roomId);
    if (room.status !== "open") return [];

    const rt = this.getRuntime(roomId);
    const participants = this.store.getParticipants(roomId);

    // Clear active turn held by the sender who just responded
    const currentActive = this.store.getActiveTurn(roomId);
    if (currentActive && sender && currentActive.participantId === sender.id) {
      this.store.setActiveTurn(roomId, null);
    }

    if (sender?.kind === "agent") {
      rt.lastAgentSpeakerId = sender.id;
    }

    // Check maxTurns cap
    if (room.maxTurns > 0 && room.turnCount >= room.maxTurns) {
      this.pauseRoom(roomId, `The AIs took ${room.turnCount} turns, so they paused for you to check in.`);
      return [];
    }

    if (room.turnPolicy === "lead") {
      return this.scheduleLeadTurns(roomId, room, triggerMessage, sender);
    }

    // Check if all online agents are done
    const onlineAgents = participants.filter(
      (p) => p.kind === "agent" && p.status !== "offline"
    );
    if (
      onlineAgents.length > 0 &&
      sender?.kind === "agent" &&
      onlineAgents.every((a) => a.status === "done")
    ) {
      this.pauseRoom(roomId, "All AIs agree the goal is reached.", "consensus");
      return [];
    }

    // 1. Explicit @mentions take precedence in mention-or-broadcast and free modes
    if (room.turnPolicy !== "round-robin" && triggerMessage.mentions.length > 0) {
      const mentionedAgents = triggerMessage.mentions
        .map((name) =>
          participants.find(
            (p) =>
              p.kind === "agent" &&
              p.status !== "offline" &&
              p.id !== sender?.id &&
              p.name.toLowerCase() === name.toLowerCase()
          )
        )
        .filter((p): p is Participant => Boolean(p));

      if (mentionedAgents.length > 0) {
        // Wake up any mentioned agent that had previously marked itself done
        for (const agent of mentionedAgents) {
          if (agent.status === "done") {
            const woke = this.store.updateParticipant(roomId, agent.id, { status: "online" });
            this.emit(roomId, "participant.updated", woke);
          }
        }

        if (room.turnPolicy === "free") {
          return mentionedAgents.map((agent) =>
            this.assignTurn(roomId, agent, triggerMessage.seq, `mentioned by ${triggerMessage.senderName}`, false)
          );
        }

        const [first, ...rest] = mentionedAgents;
        for (const extra of rest) {
          rt.pendingTurnQueue.push({
            participantId: extra.id,
            reason: `mentioned by ${triggerMessage.senderName}`,
            triggeredBySeq: triggerMessage.seq
          });
        }
        return [
          this.assignTurn(
            roomId,
            first!,
            triggerMessage.seq,
            `mentioned by ${triggerMessage.senderName}`
          )
        ];
      }
    }

    // 2. Drain pending multi-mention queue before resuming normal rotation
    while (rt.pendingTurnQueue.length > 0) {
      const next = rt.pendingTurnQueue.shift()!;
      const candidate = this.store.getParticipant(roomId, next.participantId);
      if (candidate && candidate.kind === "agent" && candidate.status !== "offline") {
        return [this.assignTurn(roomId, candidate, next.triggeredBySeq, next.reason)];
      }
    }

    // 3. Free mode: notify every online non-done agent other than sender
    if (room.turnPolicy === "free") {
      const targets = participants.filter(
        (p) =>
          p.kind === "agent" &&
          p.status !== "offline" &&
          p.status !== "done" &&
          p.id !== sender?.id
      );
      return targets.map((agent) =>
        this.assignTurn(roomId, agent, triggerMessage.seq, `message from ${triggerMessage.senderName}`, false)
      );
    }

    // 4. Round-robin / mention-or-broadcast default rotation
    const exclude = new Set<string>();
    if (sender?.kind === "agent") {
      exclude.add(sender.id);
    }
    const passed = rt.passedOnSeq.get(triggerMessage.seq);
    if (passed) {
      for (const id of passed) exclude.add(id);
    }

    const anchorId = sender?.kind === "agent" ? sender.id : rt.lastAgentSpeakerId;
    const nextAgent = this.pickNextAgentInOrder(participants, anchorId, exclude);
    if (!nextAgent) {
      return [];
    }

    return [
      this.assignTurn(
        roomId,
        nextAgent,
        triggerMessage.seq,
        `next turn after ${triggerMessage.senderName}`
      )
    ];
  }

  private handlePass(
    roomId: string,
    participantId: string,
    seq?: number,
    reason?: string
  ): TurnAssignment | null {
    const room = this.store.getRoom(roomId);
    const participant = this.store.getParticipant(roomId, participantId);
    if (!participant) {
      throw new StoreError(404, `Participant not found: ${participantId}`);
    }

    const rt = this.getRuntime(roomId);
    const active = this.store.getActiveTurn(roomId);
    const targetSeq = seq ?? active?.triggeredBySeq ?? 0;

    if (active && active.participantId === participantId) {
      this.store.setActiveTurn(roomId, null);
    }

    if (reason && reason.startsWith("error:")) {
      this.postSystemMessage(roomId, `${participant.name} hit a problem: ${reason.slice(6).trim()}`, "system", {
        error: true,
        participantId
      });
    }

    if (room.status !== "open") return null;

    if (room.turnPolicy === "lead") {
      this.settleTurn(roomId, participantId);
      const lead = this.resolveLeadAgent(room, this.store.getParticipants(roomId));
      // After an error a person should look first; retrying on its own could loop.
      if (reason?.startsWith("error:") || !lead || lead.id === participantId || rt.busy.size > 0) return null;
      return this.reportToLead(roomId, targetSeq, `${participant.name} had nothing to add`)[0] ?? null;
    }

    let passSet = rt.passedOnSeq.get(targetSeq);
    if (!passSet) {
      passSet = new Set();
      rt.passedOnSeq.set(targetSeq, passSet);
      // Keep memory bounded
      if (rt.passedOnSeq.size > 50) {
        const oldestKey = rt.passedOnSeq.keys().next().value;
        if (oldestKey !== undefined) rt.passedOnSeq.delete(oldestKey);
      }
    }
    passSet.add(participantId);

    // Also exclude whoever authored targetSeq
    const messages = this.store.getMessages(roomId);
    const triggerMsg = messages.find((m) => m.seq === targetSeq);
    const exclude = new Set<string>(passSet);
    if (triggerMsg && triggerMsg.senderKind === "agent") {
      exclude.add(triggerMsg.senderId);
    }

    const nextAgent = this.pickNextAgentInOrder(
      this.store.getParticipants(roomId),
      participantId,
      exclude
    );
    if (!nextAgent) {
      this.pauseRoom(roomId, "None of the AIs had anything to add, so they paused.");
      return null;
    }

    return this.assignTurn(
      roomId,
      nextAgent,
      targetSeq,
      `${participant.name} passed`
    );
  }

  private handleTrigger(roomId: string, body: TriggerTurnRequest, access: Access): TurnAssignment {
    const who = this.store.getParticipant(roomId, body.requestedById ?? "")?.name ?? "A teammate";
    // Someone pressed a button that means "go", so a pause no longer applies.
    const agentsOnline = this.store
      .getParticipants(roomId)
      .some((p) => p.kind === "agent" && p.status !== "offline");
    const wasPaused = this.store.getRoom(roomId).status === "paused";
    if ((body.resume || body.taskIds) && agentsOnline) this.openRoom(roomId);
    const room = this.store.getRoom(roomId);
    if (room.status !== "open") {
      throw new StoreError(409, `Room is ${room.status}; open it before triggering a turn.`);
    }

    const participants = this.store.getParticipants(roomId);
    let target: Participant | undefined;

    if (body.participantId) {
      target = participants.find(
        (p) => p.id === body.participantId && p.kind === "agent" && p.status !== "offline"
      );
    } else if (body.participantName) {
      target = participants.find(
        (p) =>
          p.kind === "agent" &&
          p.status !== "offline" &&
          p.name.toLowerCase() === body.participantName!.trim().toLowerCase()
      );
    } else if (room.turnPolicy === "lead") {
      target = this.resolveLeadAgent(room, participants);
    } else {
      const rt = this.getRuntime(roomId);
      target = this.pickNextAgentInOrder(participants, rt.lastAgentSpeakerId, new Set());
    }

    if (!target) {
      throw new StoreError(409, "No AI is connected right now.");
    }
    if (body.taskIds && target.autoAcceptLead === false && target.memberId !== scopeOf(access)) {
      throw new StoreError(403, `${target.ownerName || "Its owner"} decides when ${target.name} starts a task.`);
    }
    this.wake(roomId, target);

    let reason = body.reason?.trim() || "manual trigger";
    if (body.taskIds) {
      const tasks = this.startTasks(roomId, target, body.taskIds);
      if (tasks.length === 0) throw new StoreError(404, "Those tasks are already done or belong to someone else.");
      const titles = tasks.map((t) => t.title).join("; ");
      this.postSystemMessage(roomId, `${who} started ${target.name} on: ${titles}`);
      reason = `${who} asked you to work on this now: ${titles}. Do the work, then report back with \`[COMPLETE: task title]\` for each one you finish`;
    } else if (body.resume) {
      if (wasPaused) this.postSystemMessage(roomId, `${who} resumed the AIs.`);
      reason = body.reason?.trim() || `${who} resumed the team. Check what is left and keep it moving`;
    }

    const messages = this.store.getMessages(roomId);
    const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : 0;
    if (room.turnPolicy === "lead") {
      const [turn] = this.assignParallel(roomId, target, lastSeq, reason);
      if (!turn) throw new StoreError(409, `${target.name} is already busy. It will get to this next.`);
      return turn;
    }
    return this.assignTurn(roomId, target, lastSeq, reason);
  }

  /** Someone left or lost their connection. */
  private removeParticipant(roomId: string, participantId: string): Participant {
    const rt = this.getRuntime(roomId);
    const active = this.store.getActiveTurn(roomId);
    const participant = this.store.leaveParticipant(roomId, participantId);
    this.emit(roomId, "participant.left", participant);
    for (const tab of this.store.getSnapshot(roomId, { limit: 1 }).tabs) {
      if (tab.agentId === participantId) this.emitTab(roomId, tab);
    }
    this.emitArtifact(roomId);

    // Don't let the room stall on an answer that isn't coming
    const room = this.store.getRoom(roomId);
    const wasBusy = rt.busy.delete(participantId);
    if (room.status !== "open") return participant;
    if (active?.participantId === participantId) {
      const next = this.pickNextAgentInOrder(
        this.store.getParticipants(roomId),
        participant.id,
        new Set([participant.id])
      );
      if (next) this.assignTurn(roomId, next, active.triggeredBySeq, `${participant.name} left`);
    } else if (wasBusy && participant.id !== room.leadParticipantId) {
      this.reportToLead(roomId, 0, `${participant.name} disconnected before finishing`);
    }
    return participant;
  }

  /** Whoever is listening is here. */
  private trackPresence(roomId: string, participantId: string): void {
    const rt = this.getRuntime(roomId);
    clearTimeout(rt.goneTimers.get(participantId));
    rt.goneTimers.delete(participantId);
    if (this.store.getParticipant(roomId, participantId)?.status === "offline") {
      this.emit(
        roomId,
        "participant.updated",
        this.store.updateParticipant(roomId, participantId, { status: "online" })
      );
      this.emitArtifact(roomId);
    }
  }

  private trackAbsence(roomId: string, participantId: string): void {
    const rt = this.getRuntime(roomId);
    const connected = () => [...rt.listeners].some((c) => c.participantId === participantId);
    if (!this.server || connected()) return;
    const kind = this.store.getParticipant(roomId, participantId)?.kind;
    // A reload takes a moment; an AI on hotel Wi-Fi may need a little longer.
    const grace = this.presenceGraceMs ?? (kind === "agent" ? 30_000 : 6_000);
    clearTimeout(rt.goneTimers.get(participantId));
    const timer = setTimeout(() => {
      rt.goneTimers.delete(participantId);
      const current = this.store.getParticipant(roomId, participantId);
      if (current && current.status !== "offline" && !connected()) this.removeParticipant(roomId, participantId);
    }, grace);
    timer.unref();
    rt.goneTimers.set(participantId, timer);
  }

  /**
   * GET /rooms/:id/events?after=<id> answers with everything since `after`, and if there is
   * nothing yet, waits for it unless `wait=0`. Plain requests like this get through every proxy; Cloudflare's
   * quick tunnels, for one, hold back event streams.
   */
  private handleEvents(roomId: string, req: IncomingMessage, res: ServerResponse, url: URL): void {
    const access = this.resolveAccess(roomId, req, url);
    if (!["owner", "member", "watcher"].includes(access.role)) throw new StoreError(403, "The host hasn't let you in yet.");
    const participantId = url.searchParams.get("participant") ?? undefined;
    if (participantId) this.mustOwn(roomId, access, participantId);

    const rt = this.getRuntime(roomId);
    const after = Number.parseInt(url.searchParams.get("after") ?? "", 10);
    // Too far behind to catch up event by event, or from before the server restarted.
    const reset = Number.isFinite(after) && (after < rt.forgotten || after > rt.eventSeq);
    const news = () =>
      rt.eventLog.flatMap((e) => (e.numericId > after ? (eventFor(access, e.event, e.audience) ?? []) : []));

    const listener: Listener = {
      access,
      participantId: participantId && this.store.getParticipant(roomId, participantId) ? participantId : undefined,
      answer: () => {
        if (!rt.listeners.delete(listener)) return;
        clearTimeout(timer);
        sendJson(res, 200, { events: news(), lastEventId: String(rt.eventSeq), now: nowIso(), ...(reset ? { reset } : {}) });
      }
    };
    const timer = setTimeout(listener.answer, this.pollHoldMs);
    timer.unref();
    rt.listeners.add(listener);
    if (listener.participantId) this.trackPresence(roomId, listener.participantId);
    res.on("close", () => {
      clearTimeout(timer);
      rt.listeners.delete(listener);
      // Between two requests nobody is listening for a moment, which the grace period covers.
      if (listener.participantId) this.trackAbsence(roomId, listener.participantId);
    });
    const now = url.searchParams.get("wait") === "0" || !Number.isFinite(after) || reset || news().length > 0;
    if (now) listener.answer();
  }

  /** It can open folders on this computer, so only a page on this computer gets an answer, and only with the key. */
  private async handleApp(method: string, path: string, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.app || !isOwnPage(req, url)) throw new StoreError(404, "Route not found.");
    if (!this.isAdmin(extractToken(req, url))) throw new StoreError(401, "Valid admin token required.");
    const input =
      method === "POST" ? await readJsonBody<Record<string, unknown>>(req) : Object.fromEntries(url.searchParams);
    try {
      sendJson(res, 200, (await this.app(method, path, input)) ?? {});
    } catch (err) {
      throw err instanceof StoreError ? err : new StoreError(400, err instanceof Error ? err.message : String(err));
    }
  }

  /** Passes a request on to the computer the project is on. */
  private async forward(base: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const body = req.method === "GET" ? undefined : JSON.stringify(await readJsonBody<unknown>(req));
    const headers: Record<string, string> = body === undefined ? {} : { "Content-Type": "application/json" };
    if (req.headers.authorization) headers.Authorization = req.headers.authorization;
    try {
      const answer = await fetch(base + req.url, { method: req.method, headers, body, signal: gone.signal, redirect: "error" });
      // Not the project but something in between, such as a tunnel whose other end is closed.
      if (!/json/.test(answer.headers.get("content-type") ?? "")) throw new Error("not from the project");
      sendJson(res, answer.status, await answer.json());
    } catch {
      if (!gone.signal.aborted) throw new StoreError(502, "Can't reach your teammate's computer. Is the project still running there?");
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setSecurityHeaders(res);
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    // Self-contained zero-install teammate join script: GET /join/:roomId?token=...
    const joinMatch = pathname.match(/^\/join\/([^/]+)$/);
    if (method === "GET" && joinMatch) {
      const roomId = decodeURIComponent(joinMatch[1]!);
      if (!["owner", "member", "invited"].includes(this.resolveAccess(roomId, req, url).role)) {
        throw new StoreError(403, "This link is only for watching. Ask the host for an invite.");
      }
      const token = extractToken(req, url)!;
      const forwardedProto = req.headers["x-forwarded-proto"];
      const proto = Array.isArray(forwardedProto)
        ? forwardedProto[0]
        : forwardedProto?.split(",")[0]?.trim() || "http";
      const forwardedHost = req.headers["x-forwarded-host"];
      const hostHeader = Array.isArray(forwardedHost)
        ? forwardedHost[0]
        : forwardedHost?.split(",")[0]?.trim() || req.headers.host || `127.0.0.1:${this.requestedPort}`;
      const serverUrl = `${proto}://${hostHeader}`;

      const script = renderJoinScript({
        serverUrl,
        roomId,
        token,
        name: url.searchParams.get("name") ?? undefined,
        role: url.searchParams.get("role") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        branch: url.searchParams.get("branch") ?? undefined,
        worktree: url.searchParams.get("worktree") ?? undefined,
        provider: url.searchParams.get("provider") ?? undefined,
        model: url.searchParams.get("model") ?? undefined,
        noOpen: url.searchParams.get("noOpen") === "1"
      });

      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Length": Buffer.byteLength(script),
        "Cache-Control": "no-store"
      });
      res.end(script);
      return;
    }

    // Companion Web App static routes (public HTML/CSS/JS; room API calls still require join token)
    if (method === "GET" && this.webDir) {
      if (pathname === "/" || pathname === "/r" || pathname.startsWith("/r/")) {
        if (this.serveStaticFile(res, path.join(this.webDir, "index.html"))) {
          return;
        }
      }
      if (pathname.startsWith("/ui/")) {
        const rel = pathname.slice(4);
        const resolved = path.resolve(this.webDir, rel);
        if (resolved.startsWith(`${this.webDir}${path.sep}`) && this.serveStaticFile(res, resolved)) {
          return;
        }
      }
      if (pathname === "/manifest.json") {
        if (this.serveStaticFile(res, path.join(this.webDir, "manifest.json"))) {
          return;
        }
      }
    }

    // Health endpoint (always public)
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        version: SERVER_VERSION,
        uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
        roomCount: this.store.listRooms().length,
        /** Whether anyone who opens the page may start a project here. */
        open: !this.adminToken
      });
      return;
    }

    if (pathname === "/app" || pathname.startsWith("/app/")) {
      await this.handleApp(method, pathname.slice("/app/".length), req, res, url);
      return;
    }

    // Create room
    if (method === "POST" && pathname === "/rooms") {
      this.requireAdminIfConfigured(req, url);
      const body = await readJsonBody<CreateRoomRequest>(req);
      const room = this.store.createRoom(body);
      sendJson(res, 201, {
        room: stripJoinToken(room),
        joinToken: room.joinToken
      });
      return;
    }

    // List rooms
    if (method === "GET" && pathname === "/rooms") {
      this.requireAdminIfConfigured(req, url);
      const rooms = this.store.listRooms().map((room) => ({
        ...stripJoinToken(room),
        participantCount: this.store
          .getParticipants(room.id)
          .filter((p) => p.status !== "offline").length
      }));
      sendJson(res, 200, { rooms });
      return;
    }

    // Match /rooms/:roomId[/subroute[/subId[/subAction]]]
    const match = pathname.match(/^\/rooms\/([^/]+)(?:\/([^/]+)(?:\/([^/]+)(?:\/(.+))?)?)?$/);
    if (!match) {
      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
      return;
    }

    const roomId = decodeURIComponent(match[1]!);
    const sub = match[2] ? decodeURIComponent(match[2]) : undefined;
    const subId = match[3] ? decodeURIComponent(match[3]) : undefined;
    const subAction = match[4] ? decodeURIComponent(match[4]) : undefined;

    const base = this.elsewhere?.(roomId);
    if (base && isOwnPage(req, url)) return this.forward(base, req, res);

    if (method === "GET" && sub === "events" && !subId) {
      this.handleEvents(roomId, req, res, url);
      return;
    }

    const access = this.resolveAccess(roomId, req, url);

    if (sub === "access") {
      // GET /rooms/:id/access -> what this key can do
      if (method === "GET" && !subId) {
        sendJson(res, 200, this.accessInfo(roomId, access));
        return;
      }
      // POST /rooms/:id/access -> ask to be let in
      if (method === "POST" && !subId) {
        if (access.role !== "invited") throw new StoreError(409, "You already asked, or you're already in.");
        const { key, request } = this.store.requestAccess(roomId, (await readJsonBody<{ name?: string }>(req)).name);
        this.emitAccess(roomId);
        sendJson(res, 201, { key, name: request.name });
        return;
      }
      ownerOnly(access);
      // POST /rooms/:id/access/:id { allow } -> let someone in, or don't
      if (method === "POST" && subId) {
        const member = this.store.answerRequest(roomId, subId, (await readJsonBody<{ allow?: boolean }>(req)).allow === true);
        this.emitAccess(roomId);
        sendJson(res, 200, { member });
        return;
      }
      // DELETE /rooms/:id/access/links -> make the links sent out so far useless
      if (method === "DELETE" && subId === "links") {
        this.store.resetLinks(roomId);
        this.disconnect(roomId, (a) => a.role === "watcher");
        this.emitAccess(roomId);
        sendJson(res, 200, this.accessInfo(roomId, access));
        return;
      }
      // DELETE /rooms/:id/access/:id -> remove someone
      if (method === "DELETE" && subId) {
        this.removeMember(roomId, subId);
        sendJson(res, 200, this.accessInfo(roomId, access));
        return;
      }
    }

    const watching = access.role === "watcher" && method === "GET" && !sub;
    if (access.role !== "owner" && access.role !== "member" && !watching) {
      throw new StoreError(403, access.role === "watcher" ? "This link is only for watching." : "The host hasn't let you in yet.");
    }

    // GET /rooms/:id -> snapshot
    if (method === "GET" && !sub) {
      const afterParam = url.searchParams.get("after");
      const limitParam = url.searchParams.get("limit");
      const afterSeq = afterParam ? Number.parseInt(afterParam, 10) : undefined;
      const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;
      const snapshot = this.snapshotFor(roomId, access, {
        afterSeq: Number.isFinite(afterSeq) ? afterSeq : undefined,
        limit: Number.isFinite(limit) ? limit : undefined
      });
      sendJson(res, 200, snapshot);
      return;
    }

    // PATCH /rooms/:id -> update room settings / status / lead
    if (method === "PATCH" && !sub) {
      const prevLeadId = this.store.getRoom(roomId).leadParticipantId;
      const body = await readJsonBody<UpdateRoomRequest>(req);
      const shared = Object.keys(body).every((k) => ["name", "task", "status"].includes(k)) && body.status !== "closed";
      if (!shared) ownerOnly(access);
      const goalBefore = this.store.getRoom(roomId).task;
      if (body.status === "open") this.openRoom(roomId);
      const updated = this.store.updateRoom(roomId, body);
      if (updated.task !== goalBefore) this.postSystemMessage(roomId, `Goal: ${updated.task}`);
      if (body.status && body.status !== "open") this.clearTurns(roomId);
      const pub = stripJoinToken(updated);
      this.emit(roomId, "room.updated", pub);
      if (body.leadParticipantId !== undefined && updated.leadParticipantId !== prevLeadId) {
        if (updated.leadParticipantId) {
          const lead = this.store.getParticipant(roomId, updated.leadParticipantId);
          // Naming the first lead is setup, not news.
          if (lead && prevLeadId) {
            this.postSystemMessage(roomId, `${lead.name} is now the lead.`);
          }
        } else {
          this.postSystemMessage(roomId, "There is no fixed lead now.");
        }
      }
      this.emitArtifact(roomId);
      sendJson(res, 200, { room: pub });
      return;
    }

    // POST /rooms/:id/join
    if (method === "POST" && sub === "join" && !subId) {
      const body = await readJsonBody<JoinRoomRequest>(req);
      const { participant, rejoined } = this.store.joinParticipant(
        roomId,
        body,
        access.role === "member" ? access.member : undefined
      );
      this.emit(roomId, rejoined ? "participant.updated" : "participant.joined", participant);
      this.emitArtifact(roomId);
      const snapshot = this.snapshotFor(roomId, access);
      const lastEventId = String(this.getRuntime(roomId).eventSeq);
      if (!rejoined) this.welcome(roomId, participant);
      sendJson(res, 200, { participant, snapshot, lastEventId });
      return;
    }

    // PATCH /rooms/:id/participants/:pid
    if (method === "PATCH" && sub === "participants" && subId && !subAction) {
      this.mustOwn(roomId, access, subId);
      const body = await readJsonBody<UpdateParticipantRequest>(req);
      if (access.role === "member") delete body.ownerName;
      const participant = this.store.updateParticipant(roomId, subId, body);
      this.emit(roomId, "participant.updated", participant);
      this.emitArtifact(roomId);
      sendJson(res, 200, { participant });
      return;
    }

    // What an AI changed in its project folder, as counts for everyone and diffs on request
    if (sub === "participants" && subId && subAction === "changes") {
      const { patches } = this.getRuntime(roomId);
      if (method === "GET") {
        const participant = this.store.getParticipant(roomId, subId);
        sendJson(res, 200, { changes: participant?.changes ?? null, patches: patches.get(subId) ?? {} });
        return;
      }
      if (method === "PUT") {
        this.mustOwn(roomId, access, subId);
        const body = await readJsonBody<PutChangesRequest>(req);
        const participant = this.store.setChanges(roomId, subId, body.changes);
        patches.set(subId, body.patches ?? {});
        this.emit(roomId, "participant.updated", participant);
        sendJson(res, 200, { participant });
        return;
      }
    }

    // POST /rooms/:id/leave
    if (method === "POST" && sub === "leave" && !subId) {
      const body = await readJsonBody<{ participantId: string }>(req);
      if (!body.participantId) {
        throw new StoreError(400, "participantId is required.");
      }
      this.mustOwn(roomId, access, body.participantId);
      const participant = this.removeParticipant(roomId, body.participantId);
      sendJson(res, 200, { participant });
      return;
    }

    // POST /rooms/:id/heartbeat
    if (method === "POST" && sub === "heartbeat" && !subId) {
      const body = await readJsonBody<HeartbeatRequest>(req);
      if (!body.participantId) {
        throw new StoreError(400, "participantId is required.");
      }
      this.mustOwn(roomId, access, body.participantId);
      const participant = this.store.updateParticipant(roomId, body.participantId, {
        status: body.status,
        threadId: body.threadId,
        threadUrl: body.threadUrl,
        activity: body.activity
      });
      this.emit(roomId, "participant.updated", participant);
      sendJson(res, 200, { participant });
      return;
    }

    // GET /rooms/:id/messages
    if (method === "GET" && sub === "messages" && !subId) {
      const afterParam = url.searchParams.get("after");
      const limitParam = url.searchParams.get("limit");
      const afterSeq = afterParam ? Number.parseInt(afterParam, 10) : undefined;
      const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;
      const messages = this.store.getMessages(roomId, {
        afterSeq: Number.isFinite(afterSeq) ? afterSeq : undefined,
        limit: Number.isFinite(limit) ? limit : undefined
      });
      sendJson(res, 200, { messages });
      return;
    }

    // POST /rooms/:id/messages
    if (method === "POST" && sub === "messages" && !subId) {
      const room = this.store.getRoom(roomId);
      if (room.status === "closed") {
        throw new StoreError(409, "Room is closed.");
      }
      const body = await readJsonBody<PostMessageRequest>(req);
      if (!body.senderId) {
        throw new StoreError(400, "senderId is required.");
      }
      const sender = this.store.getParticipant(roomId, body.senderId);
      if (!sender) {
        throw new StoreError(404, `Participant not found in room: ${body.senderId}`);
      }
      this.mustOwn(roomId, access, sender.id);

      if (body.outOfTurn) {
        // Said from a private chat; its team work goes on.
      } else if (body.threadId || body.done !== undefined) {
        const updatedSender = this.store.updateParticipant(roomId, sender.id, {
          threadId: body.threadId,
          status: body.done ? "done" : "online"
        });
        this.emit(roomId, "participant.updated", updatedSender);
      } else if (sender.status === "thinking") {
        const updatedSender = this.store.updateParticipant(roomId, sender.id, {
          status: "online"
        });
        this.emit(roomId, "participant.updated", updatedSender);
      }

      const message = this.store.appendMessage(roomId, {
        senderId: sender.id,
        senderName: sender.name,
        senderKind: sender.kind,
        senderMachine: sender.machine,
        kind: access.role === "owner" ? (body.kind ?? "chat") : "chat",
        text: body.text,
        metadata: {
          done: body.done || undefined,
          threadId: body.threadId ?? sender.threadId,
          latencyMs: body.latencyMs
        },
        incrementTurnCount: sender.kind === "agent"
      });

      this.emit(roomId, "message.created", message);
      if (sender.kind === "agent" && !body.outOfTurn) this.settleTurn(roomId, sender.id);
      const turns = this.scheduleNextTurn(roomId, message, sender);
      sendJson(res, 201, { message, assignedTurns: turns });
      return;
    }

    // POST /rooms/:id/pass
    if (method === "POST" && sub === "pass" && !subId) {
      const body = await readJsonBody<{ participantId: string; seq?: number; reason?: string }>(req);
      if (!body.participantId) {
        throw new StoreError(400, "participantId is required.");
      }
      this.mustOwn(roomId, access, body.participantId);
      const sender = this.store.getParticipant(roomId, body.participantId);
      if (sender && sender.status === "thinking") {
        const updated = this.store.updateParticipant(roomId, sender.id, { status: "online" });
        this.emit(roomId, "participant.updated", updated);
      }
      const nextTurn = this.handlePass(roomId, body.participantId, body.seq, body.reason);
      sendJson(res, 200, { nextTurn });
      return;
    }

    // POST /rooms/:id/trigger
    if (method === "POST" && sub === "trigger" && !subId) {
      const body = await readJsonBody<TriggerTurnRequest>(req);
      if (body.requestedById) this.mustOwn(roomId, access, body.requestedById);
      const turn = this.handleTrigger(roomId, body, access);
      sendJson(res, 200, { turn });
      return;
    }

    // POST /rooms/:id/claims
    if (method === "POST" && sub === "claims" && !subId) {
      const body = await readJsonBody<CreateClaimRequest>(req);
      this.mustOwn(roomId, access, body.participantId);
      const claim = this.store.addClaim(roomId, body);
      this.emit(roomId, "claim.created", claim);
      sendJson(res, 201, { claim });
      return;
    }

    // DELETE /rooms/:id/claims/:claimIdOrTarget
    if (method === "DELETE" && sub === "claims" && subId) {
      const participantId = url.searchParams.get("participantId") ?? undefined;
      this.mustOwn(roomId, access, participantId);
      const released = this.store.releaseClaim(roomId, subId, participantId);
      this.emit(roomId, "claim.released", released);
      sendJson(res, 200, { claim: released });
      return;
    }

    // POST /rooms/:id/tasks
    if (method === "POST" && sub === "tasks" && !subId) {
      const body = await readJsonBody<CreateTaskRequest>(req);
      this.mustOwn(roomId, access, body.assignedById);
      const task = this.store.addTask(roomId, body);
      this.emit(roomId, "task.created", task);
      this.emitArtifact(roomId);
      sendJson(res, 201, { task });
      return;
    }

    // PATCH /rooms/:id/tasks/:taskIdOrTitle
    if (method === "PATCH" && sub === "tasks" && subId && !subAction) {
      const body = await readJsonBody<UpdateTaskRequest>(req);
      const task = this.store.updateTask(roomId, subId, body);
      this.emit(roomId, "task.updated", task);
      this.emitArtifact(roomId);
      sendJson(res, 200, { task });
      return;
    }

    // DELETE /rooms/:id/tasks/:taskId
    if (method === "DELETE" && sub === "tasks" && subId && !subAction) {
      const task = this.store.deleteTask(roomId, subId);
      this.emit(roomId, "task.deleted", { taskId: task.id });
      this.emitArtifact(roomId);
      sendJson(res, 200, { task });
      return;
    }

    // POST /rooms/:id/tabs -> create a personal chat tab
    if (method === "POST" && sub === "tabs" && !subId) {
      const body = await readJsonBody<CreateTabRequest>(req);
      this.mustOwn(roomId, access, body.ownerId);
      const tab = this.store.createTab(roomId, body);
      this.emit(roomId, "tab.created", tab, this.store.tabAudience(roomId, tab));
      sendJson(res, 201, { tab });
      return;
    }

    // PATCH /rooms/:id/tabs/:tabId
    if (method === "PATCH" && sub === "tabs" && subId && !subAction) {
      const { ownerId, agentId } = this.store.getTab(roomId, subId);
      const own = this.store.getParticipant(roomId, ownerId)?.memberId === scopeOf(access);
      this.mustOwn(roomId, access, own ? ownerId : agentId);
      const tab = this.store.updateTab(roomId, subId, await readJsonBody<UpdateTabRequest>(req));
      this.emitTab(roomId, tab);
      sendJson(res, 200, { tab });
      return;
    }

    // DELETE /rooms/:id/tabs/:tabId
    if (method === "DELETE" && sub === "tabs" && subId && !subAction) {
      this.mustOwn(roomId, access, this.store.getTab(roomId, subId).ownerId);
      const removed = this.store.deleteTab(roomId, subId);
      this.emit(roomId, "tab.deleted", { tabId: removed.id }, this.store.tabAudience(roomId, removed));
      this.syncChatting(roomId, removed.agentId);
      sendJson(res, 200, { tab: removed });
      return;
    }

    // POST /rooms/:id/tabs/:tabId/messages -> post message in a personal chat tab
    if (method === "POST" && sub === "tabs" && subId && subAction === "messages") {
      const body = await readJsonBody<PostTabMessageRequest>(req);
      if (!body.senderId) {
        throw new StoreError(400, "senderId is required.");
      }
      const sender = this.store.getParticipant(roomId, body.senderId);
      if (!sender) {
        throw new StoreError(404, `Participant not found: ${body.senderId}`);
      }
      const tab = this.store.getTab(roomId, subId);
      this.mustOwn(roomId, access, sender.id);
      if (access.role === "member" && sender.id !== tab.ownerId && sender.id !== tab.agentId) {
        throw new StoreError(403, "That chat belongs to someone else.");
      }

      const message = this.store.appendTabMessage(roomId, subId, {
        senderId: sender.id,
        senderName: sender.name,
        senderKind: sender.kind,
        text: body.text,
        metadata: {
          threadId: body.threadId,
          latencyMs: body.latencyMs,
          error: body.error || undefined
        }
      });
      this.emit(roomId, "tab.message", { tabId: subId, message }, this.store.tabAudience(roomId, tab));
      if (sender.kind === "agent") this.emitTab(roomId, tab);

      let tabTurn: TabTurnAssignment | null = null;
      if (sender.kind === "human") {
        const participants = this.store.getParticipants(roomId);
        const own = this.store.ownAgents(roomId, sender);
        // Your chats run on your own computer, so nobody else's AI takes them over while yours is away.
        const chosen =
          own.find((p) => p.status !== "offline") ??
          own[0] ??
          participants.find((p) => p.id === tab.agentId && p.kind === "agent" && p.status !== "offline") ??
          this.resolveLeadAgent(this.store.getRoom(roomId), participants);
        const targetAgent = chosen?.status === "offline" ? undefined : chosen;

        if (targetAgent) {
          if (targetAgent.id !== tab.agentId) {
            // The new AI hasn't seen this chat, so it gets all of it.
            const moved = this.store.rebindTab(roomId, subId, targetAgent);
            this.emit(roomId, "tab.created", moved, this.store.tabAudience(roomId, moved));
          }
          tabTurn = {
            id: `ttrn_${crypto.randomBytes(5).toString("hex")}`,
            roomId,
            tabId: subId,
            participantId: targetAgent.id,
            participantName: targetAgent.name,
            promptMessageId: message.id,
            senderName: sender.name,
            text: message.text,
            assignedAt: nowIso()
          };
          this.emit(roomId, "tab.turn.assigned", tabTurn, [targetAgent.memberId]);
        }
      }

      sendJson(res, 201, { message, tabTurn });
      return;
    }

    sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return { host: this.host, port: addr.port, url: `http://${this.host}:${addr.port}` };
    }

    const server = this.createHttpServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.server = server;

    this.requestsTimer = setInterval(() => {
      for (const roomId of this.runtimes.keys()) if (this.store.dropStaleRequests(roomId)) this.emitAccess(roomId);
    }, 10_000);
    this.requestsTimer.unref();

    const addr = server.address() as AddressInfo;
    const displayHost = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return {
      host: this.host,
      port: addr.port,
      url: `http://${displayHost}:${addr.port}`
    };
  }

  /** Also answer on another address of this computer, such as the one on the Wi-Fi. */
  async listenOn(host: string): Promise<void> {
    const { port } = this.server!.address() as AddressInfo;
    const extra = this.createHttpServer();
    await new Promise<void>((resolve, reject) => {
      extra.once("error", reject);
      extra.listen(port, host, () => {
        extra.off("error", reject);
        resolve();
      });
    });
    this.extraServers.push(extra);
  }

  private createHttpServer(): http.Server {
    return http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err: unknown) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (err instanceof StoreError) {
          sendJson(res, err.statusCode, { error: err.message });
        } else {
          const message = err instanceof Error ? err.message : "Internal server error";
          sendJson(res, 500, { error: message });
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.requestsTimer) {
      clearInterval(this.requestsTimer);
      this.requestsTimer = null;
    }

    for (const rt of this.runtimes.values()) {
      rt.listeners.clear();
      if (rt.answering) clearTimeout(rt.answering);
      if (rt.reportTimer) clearTimeout(rt.reportTimer);
      for (const timer of rt.goneTimers.values()) clearTimeout(timer);
    }

    const open = [...this.extraServers.splice(0), ...(this.server ? [this.server] : [])];
    this.server = null;
    for (const srv of open) {
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
        srv.closeAllConnections();
      });
    }
  }
}
