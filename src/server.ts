import crypto from "node:crypto";
import fs from "node:fs";
import http, { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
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
  AnswerAskRequest,
  GiveLaneRequest,
  Lane,
  OwnerAsk,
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
  ALREADY_ANSWERED,
  cleanLane,
  cleanLine,
  cleanText,
  hasGoal,
  hasStanding,
  headline,
  laneLine,
  sameLane,
  sameOwner,
  stripJoinToken
} from "./protocol.js";
import { renderJoinScript } from "./join-script.js";
import { repositoryOf } from "./projects.js";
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
  /** How soon an AI with a lane reads posts that aren't addressed to it. 0: only along with its next turn. */
  readEveryMs?: number;
}

/** Answers what the owner's own page asks of this computer. `path` is what comes after `/app/`. */
export type AppHandler = (method: string, path: string, input: Record<string, unknown>, headers: IncomingHttpHeaders) => Promise<unknown>;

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
  /** Who said goodbye and hasn't joined again. */
  saidBye: Set<string>;
  /** AIs about to start on tasks in their lane. */
  starting: Map<string, { timer: NodeJS.Timeout; why: string[] }>;
  /** AIs about to read posts that weren't for them, up to the latest of those. */
  reading: Map<string, { timer: NodeJS.Timeout; seq: number }>;
  /** AIs whose turn is only for reading. */
  justReading: Set<string>;
  /** The latest post when each AI got its last turn. */
  told: Map<string, number>;
  /** AIs that were written to while the team was paused. */
  held: Set<string>;
  /** What each AI changed, per file. Only kept while the server runs. */
  patches: Map<string, Record<string, string>>;
  /** Answers to what may be sent again because the connection dropped, by its id. */
  answered: Map<string, unknown>;
}

/** Turns the AIs may take before pausing so a person can check in. */
export const TURN_BATCH = 60;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_EVENT_LOG = 500;
/** Tools rewrite these, so two people changing them is normal. */
const GENERATED_FILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|[^/]+\.lockb?|pnpm-lock\.yaml|go\.sum|\.DS_Store)$/;
export const SERVER_VERSION = "0.7.0"; // same as package.json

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

const compress = promisify(gzip);
/** Smaller answers aren't worth the work. */
const COMPRESS_FROM = 4096;

/** A project with a long history is megabytes, which is slow over a hackathon's Wi-Fi. This computer's own page gets it as it is. */
function send(res: ServerResponse, statusCode: number, headers: Record<string, string>, body: Buffer): void {
  const { req } = res;
  const plainly = body.length < COMPRESS_FROM || !/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")) || (isLoopback(req.socket.remoteAddress) && !viaProxy(req));
  if (plainly) {
    res.writeHead(statusCode, { ...headers, "Content-Length": body.length });
    res.end(body);
    return;
  }
  void compress(body, { level: 4 }).then(
    (small) => {
      if (res.destroyed) return;
      res.writeHead(statusCode, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": small.length });
      res.end(small);
    },
    () => res.destroy() // whoever asked tries again
  );
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  send(res, statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, Buffer.from(JSON.stringify(body)));
}

/* ---------- Who may see and do what ---------- */

const scopeOf = (access: Access): string | undefined => (access.role === "member" ? access.member.id : undefined);

/** People who only watch learn who does what, not which machines, files or threads are involved. */
function watchedParticipant(p: Participant): Participant {
  const { id, roomId, name, kind, role, ownerName, model, activity, chattingSince, status, joinedAt, lastSeenAt, lane } = p;
  return { id, roomId, name, kind, role, ownerName, model, activity, chattingSince, status, joinedAt, lastSeenAt, machine: "", ...(lane ? { lane: { name: lane.name, folders: [] } } : {}) };
}

function watchedMessage({ senderMachine: _machine, metadata, ...message }: Message): Message {
  return {
    ...message,
    ...(metadata?.overlap ? { text: "Two AIs changed the same files." } : {}),
    ...(metadata?.lane ? { text: message.text.replace(/ Folders: .*$/, "") } : {}),
    metadata: metadata && { ...metadata, threadId: undefined, overlap: undefined }
  };
}

function eventFor(access: Access, event: RoomEvent, audience?: Audience): RoomEvent | null {
  if (audience) {
    const isTeam = access.role === "owner" || access.role === "member";
    return isTeam && audience.includes(scopeOf(access)) ? event : null;
  }
  if (access.role !== "watcher") return event;
  if (event.type === "turn.assigned" || event.type.startsWith("claim.")) return null;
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
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body as T;
  } catch {
    throw new StoreError(400, "Invalid JSON request body.");
  }
}

/** The longest each piece of text can be. Whatever else a teammate's computer sends never reaches the others. */
const TEXT_LIMITS: Record<string, number> = {
  text: 100_000,
  rules: 20_000,
  task: 8_000,
  title: 8_000,
  reason: 4_000,
  threadUrl: 500,
  ...Object.fromEntries(["target", "note", "threadId", "worktree", "branch"].map((k) => [k, 300])),
  ...Object.fromEntries(
    ["name", "role", "ownerName", "machine", "provider", "kind", "mode", "turnPolicy", "status", "assigneeName", "participantName"].map((k) => [k, 200])
  ),
  ...Object.fromEntries(
    ["id", "participantId", "onceId", "senderId", "assigneeId", "assignedById", "requestedById", "ownerId", "agentId", "leadParticipantId"].map((k) => [k, 100])
  )
};
const ONE_LINE = new Set(["name", "ownerName", "machine", "role", "assigneeName", "participantName", "target"]);
const YES_OR_NO = ["agree", "allow", "done", "resume", "board", "outOfTurn", "error"];
const CAN_BE_NOBODY = new Set(["assigneeId", "assigneeName", "leadParticipantId"]);

/** Reads what someone sent about a project, and refuses anything that isn't what it says it is. */
async function readInput<T>(req: IncomingMessage): Promise<T> {
  const input = await readJsonBody<Record<string, unknown>>(req);
  const refuse = (field: string) => new StoreError(400, `That isn't a valid ${field}.`);
  for (const [field, max] of Object.entries(TEXT_LIMITS)) {
    const value = input[field];
    if (value === null && !CAN_BE_NOBODY.has(field)) delete input[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw refuse(field);
    const clean = ONE_LINE.has(field) ? cleanLine(value) : cleanText(value);
    input[field] = clean.length > max ? `${clean.slice(0, max)}…` : clean;
  }
  for (const field of YES_OR_NO) if (input[field] !== undefined) input[field] = input[field] === true;
  for (const field of ["seq", "latencyMs", "maxTurns"]) {
    if (input[field] === null) delete input[field];
    else if (input[field] !== undefined && !Number.isSafeInteger(input[field])) throw refuse(field);
  }
  const { taskIds, patches } = input;
  if (taskIds !== undefined && !(Array.isArray(taskIds) && taskIds.every((id) => typeof id === "string"))) throw refuse("list of tasks");
  if (patches && typeof patches === "object") {
    input.patches = Object.fromEntries(Object.entries(patches).filter(([, patch]) => typeof patch === "string"));
  } else delete input.patches;
  return input as T;
}

function isLoopback(address: string | undefined): boolean {
  return address === "::1" || /^(?:::ffff:)?127\./.test(address ?? "");
}

const viaProxy = (req: IncomingMessage) => req.headers["x-forwarded-for"] !== undefined || req.headers["cf-connecting-ip"] !== undefined;

/** A page on this computer, rather than one that came in through the Wi-Fi or a tunnel. */
function isOwnPage(req: IncomingMessage, url: URL): boolean {
  const local = ["127.0.0.1", "localhost"].includes(url.hostname) && isLoopback(req.socket.remoteAddress);
  return local && !viaProxy(req);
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
  /** The page on this computer that may show the team panel. No other page can show anything from here inside itself. */
  panelOn?: string;
  /** While true, only this computer gets an answer, even if a way in from outside is there already. */
  closed?: () => boolean;
  /** Where a project on a teammate's computer is, so its owner here can use it from their own page. */
  elsewhere?: (roomId: string) => string | undefined;
  /** Hears what this person does on their own page in a teammate's project, before it goes there. */
  onOwnAction?: (roomId: string, method: string, path: string, body: unknown) => void;
  private readonly host: string;
  private readonly requestedPort: number;
  readonly webDir: string | null;
  private readonly adminToken?: string;
  private readonly pollHoldMs: number;
  private readonly presenceGraceMs?: number;
  private readonly reportWindowMs: number;
  private readonly readEveryMs: number;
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
    this.readEveryMs = options.readEveryMs ?? 30_000;
    this.store = new RoomStore(options.dataDir ?? null);
  }

  /** On its owner's computer the page can be the panel next to T3 Code. */
  private allowPanel(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.panelOn || !isOwnPage(req, url)) return;
    res.removeHeader("X-Frame-Options"); // it knows no exceptions; the policy says the same with one
    res.setHeader("Content-Security-Policy", PAGE_POLICY.replace("frame-ancestors 'none'", `frame-ancestors ${this.panelOn}`));
  }

  private serveStaticFile(res: ServerResponse, filePath: string): boolean {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    send(res, 200, { "Content-Type": contentType, "Cache-Control": "no-cache" }, fs.readFileSync(filePath));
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
        saidBye: new Set(),
        starting: new Map(),
        reading: new Map(),
        justReading: new Set(),
        told: new Map(),
        held: new Set(),
        patches: new Map(),
        answered: new Map()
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

  /**
   * Everyone speaks and acts for themselves and their own AI only. That goes for the host too: what
   * someone does counts as their yes, so in their name the host could start their AI without them.
   */
  private mustBe(roomId: string, access: Access, participantId: string | undefined): Participant {
    if (!participantId) throw new StoreError(400, "Say who is doing this.");
    const participant = this.store.getParticipant(roomId, participantId);
    if (!participant) throw new StoreError(404, `Participant not found: ${participantId}`);
    const isTeam = access.role === "owner" || access.role === "member";
    if (!isTeam || participant.memberId !== scopeOf(access)) throw new StoreError(403, "You can only do that for yourself or your own AI.");
    return participant;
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

  /** The project is on another address now, which its owner has to send around. */
  tellNewLink(roomId: string): void {
    if (this.store.has(roomId)) this.emit(roomId, "access.updated", { ...this.accessInfo(roomId, { role: "owner" }), newLink: true }, [undefined]);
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
      claims: [],
      tabs: [],
      activeTurn: null
    };
  }

  /** Ends the live streams of people who no longer have access. */
  private disconnect(roomId: string, whom: (access: Access) => boolean): void {
    // Their next request is refused.
    for (const listener of [...this.getRuntime(roomId).listeners]) if (whom(listener.access)) listener.answer();
  }

  /** Someone goes, or is taken off the team. Their key stops working, and what they had left to do is the lead's to give out again. */
  private removeMember(roomId: string, memberId: string, how: "left" | "removed"): void {
    for (const p of this.store.getParticipants(roomId)) {
      if (p.memberId !== memberId || p.status === "offline") continue;
      this.getRuntime(roomId).busy.delete(p.id); // the lead hears about what's unfinished below
      this.removeParticipant(roomId, p.id);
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
    const lanes = participants.flatMap((p) => (p.lane ? [p.lane.name] : []));
    const titles = tasks.map((t) => headline(t.title)).join("; ");
    const said = [
      how === "left" ? `${member.name} left the team.` : `${member.name} was removed from the project.`,
      ...(lanes.length > 0 ? [`The lane ${lanes.join(", ")} is free again.`] : []),
      ...(tasks.length > 0 ? [`Not finished, so someone else has to take over: ${titles}`] : [])
    ];
    const { seq } = this.postSystemMessage(roomId, said.join(" "), "system", { aside: true });
    const agent = participants.find((p) => p.kind === "agent");
    if (agent && tasks.length > 0) this.reportToLead(roomId, seq, agent, `${member.name} left with unfinished tasks`, `. Give them to someone else: ${titles}`);
  }

  /** The host ends it for everyone. Teammates' next request is refused, which tells their computers that it's over. */
  endProject(roomId: string, by: string): void {
    if (!this.store.has(roomId) || this.store.getRoom(roomId).status === "closed") return;
    this.clearTurns(roomId);
    this.postSystemMessage(roomId, `${by} ended this project for everyone.`, "system", { aside: true });
    this.store.closeRoom(roomId);
    this.emit(roomId, "room.updated", stripJoinToken(this.store.getRoom(roomId)));
    this.disconnect(roomId, (access) => access.role !== "owner");
  }

  /** Back to answering only this computer. */
  async stopListeningOutside(): Promise<void> {
    await Promise.all(
      this.extraServers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      })
    );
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

  /** Sends the first answer again if the same person sent this before. */
  private repeated(roomId: string, res: ServerResponse, access: Access, body: { onceId?: string }): boolean {
    // Someone else with the same one mustn't get to see that answer.
    if (body.onceId) body.onceId = `${access.role === "member" ? access.member.id : access.role}:${body.onceId}`;
    const answer = body.onceId && this.getRuntime(roomId).answered.get(body.onceId);
    if (answer) sendJson(res, 200, answer);
    return Boolean(answer);
  }

  private answerOnce(roomId: string, res: ServerResponse, onceId: string | undefined, answer: unknown): void {
    this.remember(roomId, onceId, answer);
    sendJson(res, 201, answer);
  }

  private remember(roomId: string, onceId: string | undefined, answer: unknown): void {
    if (!onceId) return;
    const { answered } = this.getRuntime(roomId);
    answered.set(onceId, answer);
    if (answered.size > 200) answered.delete(answered.keys().next().value!);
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
    // What came in for the AIs during the pause goes on by itself, as it would have without one.
    const { held } = this.getRuntime(roomId);
    for (const agent of this.store.getParticipants(roomId)) {
      if (agent.kind === "agent" && hasStanding(agent)) this.startSoon(roomId, agent, held.has(agent.id) ? "Posts for you came in while the team was paused" : undefined);
    }
    held.clear();
  }

  private clearTurns(roomId: string): void {
    const rt = this.getRuntime(roomId);
    rt.pendingTurnQueue = [];
    rt.busy.clear();
    rt.justReading.clear();
    for (const { timer } of rt.starting.values()) clearTimeout(timer);
    for (const { timer } of rt.reading.values()) clearTimeout(timer);
    rt.starting.clear();
    rt.reading.clear();
    if (rt.reportTimer) clearTimeout(rt.reportTimer);
    rt.reportTimer = null;
  }

  /** The agent answered (or gave up on) one of its turns. */
  private settleTurn(roomId: string, participantId: string): void {
    const { busy, justReading } = this.getRuntime(roomId);
    justReading.delete(participantId);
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
    reason: string,
    always = false
  ): TurnAssignment[] {
    const rt = this.getRuntime(roomId);
    const { busy } = rt;
    const queued = busy.get(agent.id) ?? 0;
    if (queued >= 2 && !always) return [];
    busy.set(agent.id, queued + 1);
    rt.justReading.delete(agent.id);
    rt.told.set(agent.id, this.latestSeq(roomId));
    // Whatever news there is reaches it with this turn.
    this.dropAsks(roomId, (a, p) => p.id === agent.id && a.kind === "news");
    this.wake(roomId, agent);
    return [this.assignTurn(roomId, agent, seq, reason, false)];
  }

  private startTasks(roomId: string, agent: Participant, ids?: string[]): TaskItem[] {
    const tasks = this.store
      .openTasksFor(roomId, agent)
      .filter((t) => (ids ? ids.includes(t.id) : t.status === "todo" && !agent.asks?.some((a) => a.taskId === t.id)));
    for (const task of tasks) {
      if (task.status === "in_progress") continue;
      this.emit(roomId, "task.updated", this.store.updateTask(roomId, task.id, { status: "in_progress" }));
    }
    if (tasks.length > 0) this.emitArtifact(roomId);
    return tasks;
  }

  private latestSeq(roomId: string): number {
    return this.store.getMessages(roomId, { limit: 1 })[0]?.seq ?? 0;
  }

  /** Whether an AI does this without its owner being asked now: it's their own wish, or they said yes for good. */
  private isFree(by: Participant | undefined, agent: Participant): boolean {
    return sameOwner(by, agent) || hasStanding(agent);
  }

  /**
   * Starts an AI on the tasks in its lane. It waits a moment, because whoever hands out a task often
   * writes about it next, and that would be a second turn for the same thing.
   */
  private startSoon(roomId: string, agent: Participant, why?: string): void {
    const { starting } = this.getRuntime(roomId);
    const before = starting.get(agent.id);
    clearTimeout(before?.timer);
    const whys = [...(before?.why ?? []), ...(why ? [why] : [])];
    const timer = setTimeout(() => {
      starting.delete(agent.id);
      const now = this.store.has(roomId) ? this.store.getParticipant(roomId, agent.id) : undefined;
      if (!now || now.status === "offline" || !hasStanding(now) || this.store.getRoom(roomId).status !== "open") return;
      const tasks = this.startTasks(roomId, now);
      if (tasks.length === 0 && whys.length === 0) return;
      const work = tasks.length > 0 ? `These tasks are yours: ${tasks.map((t) => `${t.title} (from ${t.assignedByName})`).join("; ")}. Do what's in your lane, then report back with \`[COMPLETE: task title]\`. Hand back the rest with \`[HAND BACK: task title | whose lane it is]\`` : "";
      this.assignParallel(roomId, now, 0, [...whys, work].filter(Boolean).join(". "), true);
    }, this.reportWindowMs);
    timer.unref();
    starting.set(agent.id, { timer, why: whys });
  }

  /**
   * Everyone reads everything, as on a GitHub issue that each AI checks every 30 seconds. Those who
   * weren't named get what has come in since with one turn, unless another one brings it first.
   */
  private letRead(roomId: string, message: Message): void {
    if (this.readEveryMs <= 0) return;
    const rt = this.getRuntime(roomId);
    const read = (id: string, seq: number) => {
      if (!this.store.has(roomId)) return;
      const room = this.store.getRoom(roomId);
      const agent = this.store.getParticipant(roomId, id);
      if (!agent || agent.status === "offline" || !hasStanding(agent) || room.status !== "open") return;
      if (room.maxTurns > 0 && room.turnCount >= room.maxTurns) return;
      if (rt.busy.has(id)) return later(id, seq);
      if ((rt.told.get(id) ?? 0) >= seq) return;
      const [turn] = this.assignParallel(roomId, agent, seq, "new posts on Live chat, none of them addressed to you. Read them. Only do something if they affect your own work, otherwise reply with only `[PASS]`");
      if (turn) rt.justReading.add(id);
    };
    const later = (id: string, seq: number) => {
      const waiting = rt.reading.get(id);
      if (waiting) return void (waiting.seq = seq);
      const timer = setTimeout(() => {
        const { seq: latest } = rt.reading.get(id)!;
        rt.reading.delete(id);
        read(id, latest);
      }, this.readEveryMs);
      timer.unref();
      rt.reading.set(id, { timer, seq });
    };
    for (const agent of this.store.getParticipants(roomId)) {
      if (agent.kind === "agent" && agent.id !== message.senderId && agent.status !== "offline" && hasStanding(agent) && !message.mentions.includes(agent.name)) later(agent.id, message.seq);
    }
  }

  /* ---------- Lanes ---------- */

  /** Someone gives an AI a lane. Its owner says yes or no to that once. */
  private giveLane(roomId: string, by: Participant, { to, lane: wanted }: GiveLaneRequest, access: Access): { agent: Participant; asked: boolean } {
    const lane = cleanLane(wanted);
    if (!lane) throw new StoreError(400, "Say which area the lane is, and its folders.");
    const participants = this.store.getParticipants(roomId);
    const name = String(to ?? "").trim().replace(/^@/, "").toLowerCase();
    const ais = participants.filter((p) => p.kind === "agent");
    const agent = ais.find((p) => p.id === to || p.name.toLowerCase() === name) ?? ais.find((p) => p.ownerName?.toLowerCase() === name.replace(/['’]s\s+ai$/, ""));
    if (!agent) throw new StoreError(404, `There's no AI called ${to}. Here: ${ais.map((p) => p.name).join(", ")}.`);

    const mine = sameOwner(by, agent);
    const lead = this.resolveLeadAgent(this.store.getRoom(roomId), participants);
    if (!mine && !(lead && sameOwner(by, lead)) && access.role !== "owner") {
      throw new StoreError(403, `Only the lead gives out lanes. Ask ${lead?.name ?? "the host"}.`);
    }
    if (sameLane(agent.lane, lane)) return { agent, asked: false };
    const taken = this.store.laneOf(roomId, lane.folders, agent.id);
    if (taken) throw new StoreError(409, `"${taken.folder}" is in ${taken.agent.name}'s lane (${taken.agent.lane!.name}). Lanes can't overlap.`);
    // A click on their own page is the yes.
    if (mine && by.kind === "human") {
      this.takeLane(roomId, agent, lane);
      return { agent, asked: false };
    }
    this.askOwner(roomId, agent, { kind: "lane", from: by.name, text: laneLine(lane), lane, seq: 0 });
    // An AI says so itself.
    if (by.kind === "human") this.postSystemMessage(roomId, `${by.name} offered ${agent.ownerName ?? agent.name} the lane ${lane.name}.`, "system", { aside: true, lane: true, participantId: agent.id });
    return { agent, asked: true };
  }

  /** The owner said yes. The AI says so to everyone, and whatever was waiting for its owner goes ahead. */
  private takeLane(roomId: string, agent: Participant, lane: Lane): void {
    const updated = this.store.setStanding(roomId, agent.id, { lane, asksEachTime: false });
    const waiting = (updated.asks ?? []).filter((a) => a.kind === "message");
    this.dropAsks(roomId, (a, p) => p.id === agent.id && a.kind !== "news" && a.kind !== "lead");
    this.emit(roomId, "participant.updated", updated);
    this.say(roomId, updated, laneLine(lane), { lane: true });
    this.emitArtifact(roomId);
    this.startSoon(roomId, updated, waiting.length > 0 ? `Your owner agreed to your lane (${lane.name}), so deal with what was waiting for you. ${waiting.map((a) => `${a.from} wrote: ${a.text}`).join(" ")}` : undefined);
  }

  /** A line of an AI's own on Live chat that nobody has to react to. */
  private say(roomId: string, agent: Participant, text: string, metadata: MessageMetadata): void {
    const message = this.store.appendMessage(roomId, { senderId: agent.id, senderName: agent.name, senderKind: agent.kind, senderMachine: agent.machine, text, metadata });
    this.emit(roomId, "message.created", message);
  }

  /** Someone is done with a lane, or takes it away. */
  private endLane(roomId: string, by: Participant, agentId: string, what: "lane" | "lead", shipped: string, access: Access): Participant {
    const agent = this.store.getParticipant(roomId, agentId);
    if (!agent) throw new StoreError(404, "That AI isn't part of the project any more.");
    const lead = this.resolveLeadAgent(this.store.getRoom(roomId), this.store.getParticipants(roomId));
    const mine = sameOwner(by, agent);
    if (!mine && !(what === "lane" && ((lead && sameOwner(by, lead)) || access.role === "owner"))) {
      throw new StoreError(403, `Only ${agent.ownerName || "its owner"} can do that.`);
    }
    if (what === "lead") {
      const updated = this.store.setStanding(roomId, agentId, { leads: false, asksEachTime: true });
      this.emit(roomId, "participant.updated", updated);
      return updated;
    }
    const { lane } = agent;
    if (!lane) return agent;
    const updated = this.store.setStanding(roomId, agentId, { lane: null });
    this.emit(roomId, "participant.updated", updated);
    if (mine && by.kind === "agent") this.say(roomId, updated, `LANE DONE: ${lane.name}.${shipped ? ` ${shipped}` : ""}`, { lane: true });
    else this.postSystemMessage(roomId, `${by.name} ended ${agent.name}'s lane (${lane.name}).`, "system", { aside: true, lane: true, participantId: agent.id });
    this.emitArtifact(roomId);
    if (mine && by.kind === "agent" && lead && lead.id !== agent.id) this.reportToLead(roomId, 0, updated, `${agent.name} finished its lane (${lane.name}) and is ready for the next one`);
    return updated;
  }

  /** Asks an AI's owner whether it may do something for someone else. */
  private askOwner(roomId: string, agent: Participant, ask: Omit<OwnerAsk, "id" | "createdAt">): void {
    const asked = this.store.addAsk(roomId, agent.id, ask);
    if (asked) this.emit(roomId, "participant.updated", asked);
  }

  private dropAsks(roomId: string, which: (ask: OwnerAsk, agent: Participant) => boolean): void {
    for (const agent of this.store.dropAsks(roomId, which)) this.emit(roomId, "participant.updated", agent);
  }

  /** A task from someone else is a question to the owner until they say yes. */
  private askAboutTask(roomId: string, task: TaskItem, by: Participant | undefined, from: string): void {
    const agent = this.store.getParticipants(roomId).find((p) => p.kind === "agent" && this.store.openTasksFor(roomId, p).some((t) => t.id === task.id));
    if (!agent || task.status !== "todo" || sameOwner(by, agent)) return;
    if (hasStanding(agent)) return this.startSoon(roomId, agent);
    this.askOwner(roomId, agent, { kind: "task", from, text: task.title, taskId: task.id, seq: 0 });
  }

  /**
   * The only way from a message to an AI's turn: it starts when the message came from its owner, or its
   * owner agreed to a lane, and otherwise the owner is asked.
   */
  private prompt(
    roomId: string,
    agent: Participant,
    by: Participant | undefined,
    message: { seq: number; text: string },
    start: () => TurnAssignment[]
  ): TurnAssignment[] {
    if (this.isFree(by, agent)) return start();
    this.askOwner(roomId, agent, { kind: "message", from: by?.name ?? "The team", text: message.text, seq: message.seq });
    return [];
  }

  /**
   * News for the lead's AI. If it comes from the lead's own side, the lead gets a turn once reports stop
   * coming in, so three AIs finishing together cost one turn. If not, the lead's owner is asked.
   */
  private reportToLead(roomId: string, seq: number, by: Participant | undefined, news: string, hint = ""): TurnAssignment[] {
    const rt = this.getRuntime(roomId);
    const now = this.resolveLeadAgent(this.store.getRoom(roomId), this.store.getParticipants(roomId));
    if (now && !this.isFree(by, now)) {
      // Asked once whether it may lead by itself. Whoever says no is asked about every report.
      this.askOwner(roomId, now, { kind: now.asksEachTime ? "news" : "lead", from: by?.name ?? "The team", text: `${news}.`, seq });
      return [];
    }
    if (rt.reportTimer) clearTimeout(rt.reportTimer);
    rt.reportTimer = null;

    const deliver = (): TurnAssignment[] => {
      const room = this.store.getRoom(roomId);
      const participants = this.store.getParticipants(roomId);
      const lead = this.resolveLeadAgent(room, participants);
      if (!lead || room.status !== "open" || !this.isFree(by, lead)) return [];
      const working = participants.filter((p) => p.id !== lead.id && rt.busy.has(p.id)).map((p) => p.name);
      const rest = working.length > 0 ? `; still working: ${working.join(", ")}` : "; nobody else is working";
      return this.assignParallel(roomId, lead, seq, `${news}${hint}${rest}`);
    };

    if (rt.busy.size === 0) return deliver();
    rt.reportTimer = setTimeout(() => {
      rt.reportTimer = null;
      deliver();
    }, this.reportWindowMs);
    rt.reportTimer.unref();
    return [];
  }

  /** The owner said yes or no to what someone else wants from their AI. */
  private answerAsk(roomId: string, agentId: string, askId: string, agree: boolean): TurnAssignment | null {
    const agent = this.store.getParticipant(roomId, agentId);
    const ask = agent?.asks?.find((a) => a.id === askId);
    if (!agent || !ask) throw new StoreError(404, "That was already answered.");
    if (agree && agent.status === "offline") throw new StoreError(409, `${agent.name} isn't connected.`);
    const owner = agent.ownerName || "Its owner";
    if (agree && ask.kind === "lane") {
      this.openRoom(roomId);
      this.takeLane(roomId, agent, ask.lane!);
      return null;
    }
    this.dropAsks(roomId, (a) => a.id === askId);

    if (!agree) {
      if (ask.kind === "lead") this.emit(roomId, "participant.updated", this.store.setStanding(roomId, agentId, { asksEachTime: true }));
      if (ask.kind === "news" || ask.kind === "lead") return null;
      if (ask.kind === "lane") {
        const { name } = ask.lane!;
        this.postSystemMessage(roomId, `${owner} said no to the lane ${name}.`, "system", { aside: true, participantId: agent.id });
        this.reportToLead(roomId, 0, agent, `${owner} doesn't want ${agent.name} to have the lane "${name}"`);
        return null;
      }
      this.postSystemMessage(roomId, `${owner} said no to ${ask.from}: ${ask.taskId ? headline(ask.text) : ask.text}`, "system", { aside: true, participantId: agent.id });
      if (ask.taskId) {
        this.emit(roomId, "task.updated", this.store.updateTask(roomId, ask.taskId, { assigneeId: null, status: "todo" }));
        this.emitArtifact(roomId);
        const room = this.store.getRoom(roomId);
        if (room.status === "open" && room.turnPolicy === "lead" && this.resolveLeadAgent(room, this.store.getParticipants(roomId))?.id !== agent.id) {
          this.reportToLead(roomId, 0, agent, `${owner} doesn't want ${agent.name} to do "${headline(ask.text)}"`);
        }
      }
      return null;
    }

    if (ask.kind === "lead") this.emit(roomId, "participant.updated", this.store.setStanding(roomId, agentId, { leads: true, asksEachTime: false }));
    this.openRoom(roomId);
    let reason: string;
    if (ask.taskId) {
      this.startTasks(roomId, agent, [ask.taskId]);
      this.postSystemMessage(roomId, `${owner} agreed: ${agent.name} takes on "${headline(ask.text)}"`, "system", { aside: true, participantId: agent.id });
      reason = `${ask.from} asked for this and ${owner} agreed: ${ask.text}. Do the work, then report back with \`[COMPLETE: task title]\``;
    } else if (ask.kind === "message") {
      reason = `${ask.from} wrote to you and ${owner} agreed that you deal with it: ${ask.text}`;
    } else {
      reason = `${ask.text} ${owner} agreed that you look at it and decide what's next. If someone has nothing to do, give them work with \`[ASSIGN: @Name | task]\``;
    }
    if (this.store.getRoom(roomId).turnPolicy !== "lead") return this.assignTurn(roomId, agent, ask.seq, reason);
    // However much it has going on, what its owner agreed to isn't dropped.
    return this.assignParallel(roomId, agent, ask.seq, reason, true)[0] ?? null;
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
      agent,
      `${agent.name} just joined and has nothing to do`,
      `. If there is work it can take over, hand it over with \`[ASSIGN: @${agent.name} | task]\``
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
        return mentioned.flatMap((agent) => this.prompt(roomId, agent, sender, message, () => assign(agent, `mentioned by ${message.senderName}`)));
      }
      return lead ? this.prompt(roomId, lead, sender, message, () => assign(lead, `${message.senderName} wrote to the team`)) : [];
    }

    if (lead && sender.id === lead.id) {
      if (sender.status === "done") {
        if (rt.busy.size === 0) {
          // It can't have reached the goal with its own work half done; it just didn't tick it off.
          const own = this.store.openTasksFor(roomId, lead).filter((t) => t.status === "in_progress");
          for (const task of own) this.emit(roomId, "task.updated", this.store.updateTask(roomId, task.id, { status: "done" }));
          if (own.length > 0) this.emitArtifact(roomId);
          this.pauseRoom(roomId, `${lead.name} says the goal is reached.`, "consensus");
        } else {
          // Others are still working, so it isn't over yet. The lead hears from them first.
          this.wake(roomId, sender);
        }
        return [];
      }

      const turns: TurnAssignment[] = [];
      let asked = false;
      // The lead can hand itself work too.
      const ownTasks = this.store.openTasksFor(roomId, lead).some((t) => t.status === "todo" && !lead.asks?.some((a) => a.taskId === t.id));
      for (const agent of ownTasks ? [...mentioned, lead] : mentioned) {
        if (!this.isFree(sender, agent)) {
          // New tasks and lanes were put to the owner already; a message without one is a question of its own.
          if (!agent.asks?.some((a) => a.kind === "task" || a.kind === "lane")) this.prompt(roomId, agent, sender, message, () => []);
          asked = true;
          continue;
        }
        this.startTasks(roomId, agent);
        turns.push(
          ...assign(agent, agent.id === lead.id ? "work on the tasks you gave yourself" : `${lead.name} wrote to you`)
        );
      }
      if (turns.length > 0 || asked || rt.busy.size > 0) return turns;

      // Nobody was addressed: a person decides what's next. Without people in the room, keep going.
      if (participants.some((p) => p.kind === "human")) return [];
      const next = this.pickNextAgentInOrder(participants, lead.id, new Set([lead.id]));
      return next ? this.prompt(roomId, next, sender, message, () => assign(next, `follow-up after ${lead.name}`)) : [];
    }

    // A teammate spoke: pass it to the AI it named, or report back to the lead.
    const teammates = mentioned.filter((p) => p.id !== lead?.id);
    if (teammates.length > 0) {
      return teammates.flatMap((agent) =>
        this.prompt(roomId, agent, sender, message, () => {
          if (hasStanding(agent)) this.startTasks(roomId, agent);
          return assign(agent, `mentioned by ${sender.name}`);
        })
      );
    }
    return this.reportToLead(roomId, message.seq, sender, `${sender.name} reported back`);
  }

  /** An AI said something while working: only the AIs it names need to react, and nobody's turn ends. */
  private scheduleBoardTurns(roomId: string, message: Message, sender: Participant): TurnAssignment[] {
    const room = this.store.getRoom(roomId);
    if (room.status === "closed" || room.turnPolicy !== "lead") return [];
    if (room.maxTurns > 0 && room.turnCount >= room.maxTurns) return [];
    // While paused or finished nothing starts by itself, but an owner can still be asked. Agreeing goes on with it.
    const paused = room.status !== "open";
    const participants = this.store.getParticipants(roomId);
    return participants
      .filter((p) => p.kind === "agent" && p.status !== "offline" && p.id !== sender.id && message.mentions.includes(p.name))
      .filter((p) => {
        if (!paused || !this.isFree(sender, p)) return true;
        if (!sameOwner(sender, p)) this.getRuntime(roomId).held.add(p.id);
        return false;
      })
      .flatMap((p) =>
        this.prompt(roomId, p, sender, message, () => this.assignParallel(roomId, p, message.seq, `${sender.name} wrote to you while working`))
      );
  }

  /** Says so when an AI touched a file that a teammate's AI changed too, long before anyone merges. */
  private noticeSameFiles(roomId: string, participantId: string): void {
    const rt = this.getRuntime(roomId);
    const participants = this.store.getParticipants(roomId);
    const me = participants.find((p) => p.id === participantId);
    if (!me?.changes || me.kind !== "agent") return;
    const pathsOf = (p: Participant) => (p.changes?.files ?? []).map((f) => f.path).filter((f) => !GENERATED_FILE.test(f));
    const mine = pathsOf(me);

    for (const other of participants) {
      if (other.id === me.id || other.kind !== "agent" || other.status === "offline") continue;
      const theirs = new Set(pathsOf(other));
      const pair = [me.id, other.id].sort();
      const said = new Set(
        this.store
          .getMessages(roomId)
          .flatMap((m) => (m.metadata?.overlap?.participantIds.join() === pair.join() ? m.metadata.overlap.files : []))
      );
      const files = mine.filter((file) => {
        if (!theirs.has(file) || said.has(file)) return false;
        // The same change on both sides means one of them has the other's work already.
        const [a, b] = [rt.patches.get(me.id)?.[file], rt.patches.get(other.id)?.[file]];
        return a === undefined || a !== b;
      });
      if (files.length === 0) continue;

      const more = files.length > 5 ? ` and ${files.length - 5} more` : "";
      const message = this.postSystemMessage(
        roomId,
        `${me.name} and ${other.name} both changed ${files.slice(0, 5).join(", ")}${more}.`,
        "system",
        { aside: true, overlap: { files, participantIds: pair } }
      );
      // Whoever is on a team task hears about it before finishing. Otherwise the lead sorts it out.
      const room = this.store.getRoom(roomId);
      if (room.status === "open" && room.turnPolicy === "lead" && !rt.busy.has(me.id) && !rt.busy.has(other.id)) {
        const lead = this.resolveLeadAgent(room, participants);
        const outsider = lead && [me, other].find((p) => !sameOwner(p, lead));
        this.reportToLead(roomId, message.seq, outsider ?? me, `${me.name} and ${other.name} changed the same files`, ". Settle whose version stays or who merges them");
      }
    }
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
          return mentionedAgents.flatMap((agent) =>
            this.prompt(roomId, agent, sender, triggerMessage, () => [
              this.assignTurn(roomId, agent, triggerMessage.seq, `mentioned by ${triggerMessage.senderName}`, false)
            ])
          );
        }

        const [first, ...rest] = mentionedAgents.filter((agent) => {
          if (!sameOwner(sender, agent)) this.prompt(roomId, agent, sender, triggerMessage, () => []);
          return sameOwner(sender, agent);
        });
        if (!first) return [];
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
            first,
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
      return targets.flatMap((agent) =>
        this.prompt(roomId, agent, sender, triggerMessage, () => [
          this.assignTurn(roomId, agent, triggerMessage.seq, `message from ${triggerMessage.senderName}`, false)
        ])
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

    return this.prompt(roomId, nextAgent, sender, triggerMessage, () => [
      this.assignTurn(roomId, nextAgent, triggerMessage.seq, `next turn after ${triggerMessage.senderName}`)
    ]);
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
      const onlyRead = rt.justReading.has(participantId);
      this.settleTurn(roomId, participantId);
      if (onlyRead) return null; // nothing to tell anyone
      const lead = this.resolveLeadAgent(room, this.store.getParticipants(roomId));
      // After an error a person should look first; retrying on its own could loop.
      if (reason?.startsWith("error:") || reason === ALREADY_ANSWERED || !lead || lead.id === participantId || rt.busy.size > 0) return null;
      if (!sameOwner(participant, lead)) return null; // not worth asking a person about
      return this.reportToLead(roomId, targetSeq, participant, `${participant.name} had nothing to add`)[0] ?? null;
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

    const said = { seq: targetSeq, text: triggerMsg?.text ?? `${participant.name} passed. Your AI is next.` };
    return this.prompt(roomId, nextAgent, participant, said, () => [this.assignTurn(roomId, nextAgent, targetSeq, `${participant.name} passed`)])[0] ?? null;
  }

  private handleTrigger(roomId: string, body: TriggerTurnRequest, access: Access): TurnAssignment | null {
    const by = this.store.getParticipant(roomId, body.requestedById ?? "");
    const who = by?.name ?? "A teammate";
    // Someone pressed a button that means "go", so a pause no longer applies.
    const agentsOnline = this.store
      .getParticipants(roomId)
      .some((p) => p.kind === "agent" && p.status !== "offline");
    const wasPaused = this.store.getRoom(roomId).status === "paused";
    let room = this.store.getRoom(roomId);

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
    const isMine = (target.memberId === scopeOf(access) && (!by || sameOwner(by, target))) || hasStanding(target);
    if ((body.resume || (body.taskIds && isMine)) && agentsOnline) this.openRoom(roomId);
    room = this.store.getRoom(roomId);
    if (room.status !== "open" && !body.taskIds) {
      throw new StoreError(409, `Room is ${room.status}; open it before triggering a turn.`);
    }
    if (!isMine) {
      const tasks = this.store.openTasksFor(roomId, target).filter((t) => body.taskIds?.includes(t.id));
      for (const task of tasks) this.askOwner(roomId, target, { kind: "task", from: who, text: task.title, taskId: task.id, seq: 0 });
      if (!body.taskIds) {
        const text = body.reason?.trim() || (body.resume ? "Carry on with what's left." : "Take a turn.");
        this.askOwner(roomId, target, { kind: "message", from: who, text, seq: 0 });
      }
      return null;
    }
    this.wake(roomId, target);

    let reason = body.reason?.trim() || "manual trigger";
    if (body.taskIds) {
      const tasks = this.startTasks(roomId, target, body.taskIds);
      this.dropAsks(roomId, (a) => tasks.some((t) => t.id === a.taskId));
      if (tasks.length === 0) throw new StoreError(404, "Those tasks are already done or belong to someone else.");
      const titles = tasks.map((t) => t.title).join("; ");
      this.postSystemMessage(roomId, `${who} started ${target.name} on: ${tasks.map((t) => headline(t.title)).join("; ")}`);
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
      if (next) {
        const said = { seq: active.triggeredBySeq, text: `${participant.name} left. Your AI is next.` };
        this.prompt(roomId, next, participant, said, () => [this.assignTurn(roomId, next, active.triggeredBySeq, `${participant.name} left`)]);
      }
    } else if (wasBusy && participant.id !== room.leadParticipantId) {
      this.reportToLead(roomId, 0, participant, `${participant.name} disconnected before finishing`);
    }
    return participant;
  }

  /** Whoever is listening is here. */
  private trackPresence(roomId: string, participantId: string): void {
    const rt = this.getRuntime(roomId);
    clearTimeout(rt.goneTimers.get(participantId));
    rt.goneTimers.delete(participantId);
    // Its last request can arrive after its goodbye. Taken for a return, it would keep the same AI from joining again.
    if (rt.saidBye.has(participantId)) return;
    if (this.store.getParticipant(roomId, participantId)?.status === "offline" && this.store.getRoom(roomId).status !== "closed") {
      this.emit(
        roomId,
        "participant.updated",
        this.store.updateParticipant(roomId, participantId, { status: "online" })
      );
      this.emitArtifact(roomId);
      const back = this.store.getParticipant(roomId, participantId)!;
      if (back.kind === "agent" && hasStanding(back)) this.startSoon(roomId, back);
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
    if (participantId) this.mustBe(roomId, access, participantId);

    const rt = this.getRuntime(roomId);
    const after = Number.parseInt(url.searchParams.get("after") ?? "", 10);
    // Too far behind to catch up event by event, or from before the server restarted.
    const reset = Number.isFinite(after) && (after < rt.forgotten || after > rt.eventSeq);
    const news = () =>
      rt.eventLog.flatMap((e) => (e.numericId > after ? (eventFor(access, e.event, e.audience) ?? []) : []));

    const listener: Listener = {
      access,
      participantId,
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
      sendJson(res, 200, (await this.app(method, path, input, req.headers)) ?? {});
    } catch (err) {
      throw err instanceof StoreError ? err : new StoreError(400, err instanceof Error ? err.message : String(err));
    }
  }

  /** Passes a request on to the computer the project is on. */
  private async forward(base: string, req: IncomingMessage, res: ServerResponse, onAction: (body: unknown) => void): Promise<void> {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const input = req.method === "GET" ? undefined : await readJsonBody<unknown>(req);
    const body = input === undefined ? undefined : JSON.stringify(input);
    if (input) onAction(input);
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
    if (this.closed?.() && !isOwnPage(req, url)) throw new StoreError(404, "Nothing is shared here yet.");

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
        this.allowPanel(req, res, url);
        if (this.serveStaticFile(res, path.join(this.webDir, "index.html"))) {
          return;
        }
      }
      if (pathname.startsWith("/ui/")) {
        const rel = pathname.slice(4);
        // The page and this computer read codes the same way, so it's the same file.
        if (rel === "invite-code.js" && this.serveStaticFile(res, fileURLToPath(new URL("./invite-code.js", import.meta.url)))) return;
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
      const body = await readInput<CreateRoomRequest>(req);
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
    if (base && isOwnPage(req, url)) return this.forward(base, req, res, (body) => this.onOwnAction?.(roomId, method, pathname.replace(/^\/rooms\/[^/]+\/?/, "") + (method === "DELETE" ? url.search : ""), body));

    if (method === "GET" && sub === "events" && !subId) {
      this.handleEvents(roomId, req, res, url);
      return;
    }

    const access = this.resolveAccess(roomId, req, url);

    if (sub === "access") {
      // GET /rooms/:id/access -> what this key can do
      if (method === "GET" && !subId) {
        const { folder } = this.store.getRoom(roomId);
        const repository = folder && access.role === "member" ? await repositoryOf(folder) : undefined;
        sendJson(res, 200, { ...this.accessInfo(roomId, access), repository });
        return;
      }
      // POST /rooms/:id/access -> ask to be let in
      if (method === "POST" && !subId) {
        if (access.role !== "invited") throw new StoreError(409, "You already asked, or you're already in.");
        const body = await readInput<{ name?: string; onceId?: string }>(req);
        // Sent again because our answer got lost, so the host shouldn't see them twice. Too short, and others could guess it.
        const onceId = body.onceId && body.onceId.length >= 32 ? `ask:${body.onceId}` : undefined;
        const before = onceId && this.getRuntime(roomId).answered.get(onceId);
        if (before) return sendJson(res, 200, before);
        const { key, request } = this.store.requestAccess(roomId, body.name);
        const answer = { key, name: request.name };
        this.remember(roomId, onceId, answer);
        this.emitAccess(roomId);
        sendJson(res, 201, answer);
        return;
      }
      // POST /rooms/:id/access/proof -> show a member that this is where their key is from, before they send it
      if (method === "POST" && subId === "proof") {
        const { who, nonce } = await readJsonBody<{ who?: unknown; nonce?: unknown }>(req);
        const proof = this.shareUrl && this.store.proveKey(roomId, String(who), `${String(nonce)}\n${this.shareUrl}`);
        if (!proof) throw new StoreError(404, "Nobody here has that key.");
        sendJson(res, 200, { proof });
        return;
      }
      // DELETE /rooms/:id/access/me -> leave the team
      if (method === "DELETE" && subId === "me") {
        if (access.role !== "member") throw new StoreError(409, "You're not on this team.");
        this.removeMember(roomId, access.member.id, "left");
        sendJson(res, 200, {});
        return;
      }
      ownerOnly(access);
      // POST /rooms/:id/access/:id { allow } -> let someone in, or don't
      if (method === "POST" && subId) {
        const member = this.store.answerRequest(roomId, subId, (await readInput<{ allow?: boolean }>(req)).allow === true);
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
        this.removeMember(roomId, subId, "removed");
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
      sendJson(res, 200, { ...snapshot, lastEventId: String(this.getRuntime(roomId).eventSeq) });
      return;
    }

    // PATCH /rooms/:id -> update room settings / status / lead
    if (method === "PATCH" && !sub) {
      const prevLeadId = this.store.getRoom(roomId).leadParticipantId;
      const body = await readInput<UpdateRoomRequest>(req);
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
        // News is for whoever leads now.
        this.dropAsks(roomId, (ask, agent) => (ask.kind === "news" || ask.kind === "lead") && agent.id === prevLeadId);
        const before = this.store.getParticipant(roomId, prevLeadId ?? "");
        if (before?.leads) this.emit(roomId, "participant.updated", this.store.setStanding(roomId, before.id, { leads: false }));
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
      const body = await readInput<JoinRoomRequest>(req);
      // Heard before, so it's the same one again.
      const onceId = body.onceId && `join:${access.role === "member" ? access.member.id : access.role}:${body.onceId}`;
      const before = onceId && this.getRuntime(roomId).answered.get(onceId);
      if (typeof before === "string") body.participantId = before;
      const { participant, rejoined } = this.store.joinParticipant(
        roomId,
        body,
        access.role === "member" ? access.member : undefined
      );
      this.remember(roomId, onceId, participant.id);
      this.getRuntime(roomId).saidBye.delete(participant.id);
      this.emit(roomId, rejoined ? "participant.updated" : "participant.joined", participant);
      this.emitArtifact(roomId);
      // Tasks can be waiting for an AI by name before it is here.
      for (const task of participant.kind === "agent" ? this.store.openTasksFor(roomId, participant) : []) {
        this.askAboutTask(roomId, task, this.store.getParticipant(roomId, task.assignedById), task.assignedByName);
      }
      const snapshot = this.snapshotFor(roomId, access);
      const lastEventId = String(this.getRuntime(roomId).eventSeq);
      if (!rejoined) this.welcome(roomId, participant);
      sendJson(res, 200, { participant, snapshot, lastEventId });
      return;
    }

    // PATCH /rooms/:id/participants/:pid
    if (method === "PATCH" && sub === "participants" && subId && !subAction) {
      this.mustBe(roomId, access, subId);
      const body = await readInput<UpdateParticipantRequest>(req);
      if (access.role === "member") delete body.ownerName;
      const participant = this.store.updateParticipant(roomId, subId, body);
      this.emit(roomId, "participant.updated", participant);
      this.emitArtifact(roomId);
      sendJson(res, 200, { participant });
      return;
    }

    // POST /rooms/:id/participants/:agentId/asks/:askId: the owner agrees or not, and nobody else can
    if (method === "POST" && sub === "participants" && subId && subAction?.startsWith("asks/")) {
      const agent = this.store.getParticipant(roomId, subId);
      if (!agent || agent.memberId !== scopeOf(access) || access.role === "watcher") {
        throw new StoreError(403, `Only ${agent?.ownerName || "its owner"} can answer that.`);
      }
      const { agree } = await readInput<AnswerAskRequest>(req);
      const turn = this.answerAsk(roomId, subId, subAction.slice("asks/".length), agree === true);
      sendJson(res, 200, { turn });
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
        this.mustBe(roomId, access, subId);
        const body = await readInput<PutChangesRequest>(req);
        const participant = this.store.setChanges(roomId, subId, body.changes);
        patches.set(subId, body.patches ?? {});
        this.emit(roomId, "participant.updated", participant);
        this.noticeSameFiles(roomId, subId);
        sendJson(res, 200, { participant });
        return;
      }
    }

    // POST /rooms/:id/leave
    if (method === "POST" && sub === "leave" && !subId) {
      const body = await readInput<{ participantId: string }>(req);
      this.mustBe(roomId, access, body.participantId);
      const participant = this.removeParticipant(roomId, body.participantId);
      this.getRuntime(roomId).saidBye.add(participant.id);
      sendJson(res, 200, { participant });
      return;
    }

    // POST /rooms/:id/heartbeat
    if (method === "POST" && sub === "heartbeat" && !subId) {
      const body = await readInput<HeartbeatRequest>(req);
      this.mustBe(roomId, access, body.participantId);
      const participant = this.store.updateParticipant(roomId, body.participantId, {
        status: this.getRuntime(roomId).saidBye.has(body.participantId) ? undefined : body.status,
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
      const body = await readInput<PostMessageRequest>(req);
      const sender = this.mustBe(roomId, access, body.senderId);
      if (this.repeated(roomId, res, access, body)) return;

      const board = Boolean(body.board) && sender.kind === "agent";
      if (body.outOfTurn || board) {
        // Said from a private chat or in the middle of something; its team work goes on.
      } else if (body.threadId || body.done !== undefined) {
        const updatedSender = this.store.updateParticipant(roomId, sender.id, {
          threadId: body.threadId,
          status: this.getRuntime(roomId).saidBye.has(sender.id) ? undefined : body.done ? "done" : "online"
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
          latencyMs: body.latencyMs,
          board: board || undefined
        },
        incrementTurnCount: sender.kind === "agent" && !board
      });

      this.emit(roomId, "message.created", message);
      if (sender.kind === "agent" && !body.outOfTurn && !board) this.settleTurn(roomId, sender.id);
      const turns = board ? this.scheduleBoardTurns(roomId, message, sender) : this.scheduleNextTurn(roomId, message, sender);
      if (sender.kind === "agent" && room.turnPolicy === "lead") this.letRead(roomId, message);
      this.answerOnce(roomId, res, body.onceId, { message, assignedTurns: turns });
      return;
    }

    // POST /rooms/:id/pass
    if (method === "POST" && sub === "pass" && !subId) {
      const body = await readInput<{ participantId: string; seq?: number; reason?: string }>(req);
      const sender = this.mustBe(roomId, access, body.participantId);
      if (sender.status === "thinking") {
        const updated = this.store.updateParticipant(roomId, sender.id, { status: "online" });
        this.emit(roomId, "participant.updated", updated);
      }
      const nextTurn = this.handlePass(roomId, body.participantId, body.seq, body.reason);
      sendJson(res, 200, { nextTurn });
      return;
    }

    // POST /rooms/:id/trigger
    if (method === "POST" && sub === "trigger" && !subId) {
      const body = await readInput<TriggerTurnRequest>(req);
      if (body.requestedById) this.mustBe(roomId, access, body.requestedById);
      const turn = this.handleTrigger(roomId, body, access);
      sendJson(res, 200, { turn });
      return;
    }

    // POST /rooms/:id/claims
    if (method === "POST" && sub === "claims" && !subId) {
      const body = await readInput<CreateClaimRequest>(req);
      this.mustBe(roomId, access, body.participantId);
      const claim = this.store.addClaim(roomId, body);
      this.emit(roomId, "claim.created", claim);
      sendJson(res, 201, { claim });
      return;
    }

    // DELETE /rooms/:id/claims/:claimIdOrTarget
    if (method === "DELETE" && sub === "claims" && subId) {
      const participantId = url.searchParams.get("participantId") ?? undefined;
      this.mustBe(roomId, access, participantId);
      const released = this.store.releaseClaim(roomId, subId, participantId);
      this.emit(roomId, "claim.released", released);
      sendJson(res, 200, { claim: released });
      return;
    }

    // POST /rooms/:id/lanes: the lead gives out a lane, or someone takes one for their own AI
    if (method === "POST" && sub === "lanes" && !subId) {
      const body = await readInput<GiveLaneRequest>(req);
      const by = this.mustBe(roomId, access, body.participantId);
      sendJson(res, 201, this.giveLane(roomId, by, body, access));
      return;
    }

    // DELETE /rooms/:id/lanes/:agentId?by=&what=lane|lead&shipped=
    if (method === "DELETE" && sub === "lanes" && subId) {
      const by = this.mustBe(roomId, access, url.searchParams.get("by") ?? undefined);
      const shipped = cleanLine(url.searchParams.get("shipped") ?? "").slice(0, 500);
      sendJson(res, 200, { agent: this.endLane(roomId, by, subId, url.searchParams.get("what") === "lead" ? "lead" : "lane", shipped, access) });
      return;
    }

    // POST /rooms/:id/tasks
    if (method === "POST" && sub === "tasks" && !subId) {
      const body = await readInput<CreateTaskRequest>(req);
      const by = this.mustBe(roomId, access, body.assignedById);
      const task = this.store.addTask(roomId, body);
      this.emit(roomId, "task.created", task);
      this.askAboutTask(roomId, task, by, by.name);
      this.emitArtifact(roomId);
      sendJson(res, 201, { task });
      return;
    }

    // PATCH /rooms/:id/tasks/:taskIdOrTitle
    if (method === "PATCH" && sub === "tasks" && subId && !subAction) {
      const body = await readInput<UpdateTaskRequest>(req);
      const before = { ...this.store.findTask(roomId, subId) };
      let task = this.store.updateTask(roomId, before.id, body);
      const isNew = task.title !== before.title || task.assigneeId !== before.assigneeId;
      if (isNew || task.status === "done") this.dropAsks(roomId, (a) => a.taskId === task.id);
      const agent = this.store.getParticipant(roomId, task.assigneeId ?? "");
      if (isNew && agent && task.status !== "done" && agent.memberId !== scopeOf(access)) {
        // Agreeing to one task isn't agreeing to whatever it is turned into.
        task = this.store.updateTask(roomId, task.id, { status: "todo" });
        const person = this.store.getParticipants(roomId).find((p) => p.kind === "human" && p.memberId === scopeOf(access));
        this.askAboutTask(roomId, task, undefined, person?.name ?? "The host");
      }
      this.emit(roomId, "task.updated", task);
      this.emitArtifact(roomId);
      sendJson(res, 200, { task });
      return;
    }

    // DELETE /rooms/:id/tasks/:taskId
    if (method === "DELETE" && sub === "tasks" && subId && !subAction) {
      const task = this.store.deleteTask(roomId, subId);
      this.dropAsks(roomId, (a) => a.taskId === task.id);
      this.emit(roomId, "task.deleted", { taskId: task.id });
      this.emitArtifact(roomId);
      sendJson(res, 200, { task });
      return;
    }

    // POST /rooms/:id/tabs -> create a personal chat tab
    if (method === "POST" && sub === "tabs" && !subId) {
      const body = await readInput<CreateTabRequest>(req);
      this.mustBe(roomId, access, body.ownerId);
      const tab = this.store.createTab(roomId, body);
      this.emit(roomId, "tab.created", tab, this.store.tabAudience(roomId, tab));
      sendJson(res, 201, { tab });
      return;
    }

    // PATCH /rooms/:id/tabs/:tabId
    if (method === "PATCH" && sub === "tabs" && subId && !subAction) {
      const { ownerId, agentId } = this.store.getTab(roomId, subId);
      const own = this.store.getParticipant(roomId, ownerId)?.memberId === scopeOf(access);
      this.mustBe(roomId, access, own ? ownerId : (agentId ?? ownerId));
      const tab = this.store.updateTab(roomId, subId, await readInput<UpdateTabRequest>(req));
      this.emitTab(roomId, tab);
      sendJson(res, 200, { tab });
      return;
    }

    // DELETE /rooms/:id/tabs/:tabId
    if (method === "DELETE" && sub === "tabs" && subId && !subAction) {
      this.mustBe(roomId, access, this.store.getTab(roomId, subId).ownerId);
      const removed = this.store.deleteTab(roomId, subId);
      this.emit(roomId, "tab.deleted", { tabId: removed.id }, this.store.tabAudience(roomId, removed));
      this.syncChatting(roomId, removed.agentId);
      sendJson(res, 200, { tab: removed });
      return;
    }

    // POST /rooms/:id/tabs/:tabId/messages -> post message in a personal chat tab
    if (method === "POST" && sub === "tabs" && subId && subAction === "messages") {
      const body = await readInput<PostTabMessageRequest>(req);
      const sender = this.mustBe(roomId, access, body.senderId);
      const tab = this.store.getTab(roomId, subId);
      if (sender.id !== tab.ownerId && sender.id !== tab.agentId) {
        throw new StoreError(403, "That chat belongs to someone else.");
      }
      if (this.repeated(roomId, res, access, body)) return;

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
        // Your chats run on your own AI, and nobody else's takes over while yours is away.
        const own = this.store.ownAgents(roomId, sender).filter((p) => p.status !== "offline");
        const targetAgent = own.find((p) => p.id === tab.agentId) ?? own[0];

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

      this.answerOnce(roomId, res, body.onceId, { message, tabTurn });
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
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err: unknown) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (err instanceof StoreError) {
          sendJson(res, err.statusCode, { error: err.message });
        } else if (err instanceof URIError || (err as NodeJS.ErrnoException)?.code === "ERR_INVALID_URL") {
          sendJson(res, 400, { error: "That isn't a valid address." });
        } else {
          const message = err instanceof Error ? err.message : "Internal server error";
          sendJson(res, 500, { error: message });
        }
      });
    });
    // Closed any sooner, a connection can go just when cloudflared, which keeps them for 90 seconds, sends something.
    server.keepAliveTimeout = 120_000;
    return server;
  }

  async close(): Promise<void> {
    if (this.requestsTimer) {
      clearInterval(this.requestsTimer);
      this.requestsTimer = null;
    }

    for (const [roomId, rt] of this.runtimes) {
      rt.listeners.clear();
      if (rt.answering) clearTimeout(rt.answering);
      this.clearTurns(roomId);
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
