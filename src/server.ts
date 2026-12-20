import crypto from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateClaimRequest,
  CreateRoomRequest,
  CreateTabRequest,
  CreateTaskRequest,
  HeartbeatRequest,
  JoinRoomRequest,
  Message,
  Participant,
  PostMessageRequest,
  PostTabMessageRequest,
  Room,
  RoomEvent,
  RoomEventType,
  TabTurnAssignment,
  TriggerTurnRequest,
  TurnAssignment,
  UpdateParticipantRequest,
  UpdateRoomRequest,
  UpdateTaskRequest,
  stripJoinToken
} from "./protocol.js";
import { renderJoinScript } from "./join-script.js";
import { RoomStore, StoreError } from "./store.js";

export interface RoomServerOptions {
  host?: string;
  port?: number;
  dataDir?: string | null;
  webDir?: string | null;
  adminToken?: string;
  keepaliveMs?: number;
}

interface SseClient {
  id: string;
  res: ServerResponse;
}

interface RoomRuntime {
  eventSeq: number;
  eventLog: Array<{ numericId: number; event: RoomEvent }>;
  sseClients: Set<SseClient>;
  pendingTurnQueue: Array<{ participantId: string; reason: string; triggeredBySeq: number }>;
  passedOnSeq: Map<number, Set<string>>;
  lastAgentSpeakerId: string | null;
}

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_EVENT_LOG = 500;
const SERVER_VERSION = "0.2.0";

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

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Last-Event-ID");
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setCorsHeaders(res);
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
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
    return JSON.parse(raw) as T;
  } catch {
    throw new StoreError(400, "Invalid JSON request body.");
  }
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
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly webDir: string | null;
  private readonly adminToken?: string;
  private readonly keepaliveMs: number;
  private readonly startedAt = Date.now();
  private readonly runtimes = new Map<string, RoomRuntime>();
  private server: http.Server | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;

  constructor(options: RoomServerOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 4317;
    this.webDir = options.webDir === undefined ? resolveDefaultWebDir() : options.webDir;
    this.adminToken = options.adminToken;
    this.keepaliveMs = options.keepaliveMs ?? 15_000;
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
      rt = {
        eventSeq: 0,
        eventLog: [],
        sseClients: new Set(),
        pendingTurnQueue: [],
        passedOnSeq: new Map(),
        lastAgentSpeakerId: null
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

  private requireRoomAuth(roomId: string, req: IncomingMessage, url: URL): void {
    const token = extractToken(req, url);
    if (this.isAdmin(token)) return;
    if (!this.store.verifyRoomToken(roomId, token)) {
      throw new StoreError(401, "Invalid or missing room join token.");
    }
  }

  private emit<T>(roomId: string, type: RoomEventType, data: T): RoomEvent<T> {
    const rt = this.getRuntime(roomId);
    const numericId = ++rt.eventSeq;
    const event: RoomEvent<T> = {
      id: String(numericId),
      type,
      roomId,
      timestamp: nowIso(),
      data
    };

    rt.eventLog.push({ numericId, event });
    if (rt.eventLog.length > MAX_EVENT_LOG) {
      rt.eventLog.shift();
    }

    const frame = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of [...rt.sseClients]) {
      try {
        client.res.write(frame);
      } catch {
        rt.sseClients.delete(client);
      }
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
    kind: "system" | "consensus" = "system"
  ): Message {
    const msg = this.store.appendMessage(roomId, {
      senderId: "system",
      senderName: "System",
      senderKind: "system",
      kind,
      text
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
      const updated = this.store.updateRoom(roomId, { status: "paused" });
      this.emit(roomId, "room.updated", stripJoinToken(updated));
      this.postSystemMessage(
        roomId,
        `Max turns reached (${room.maxTurns}). Room paused—resume or raise maxTurns to continue.`
      );
      rt.pendingTurnQueue = [];
      return [];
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
      const updated = this.store.updateRoom(roomId, { status: "paused" });
      this.emit(roomId, "room.updated", stripJoinToken(updated));
      this.postSystemMessage(
        roomId,
        `Consensus reached: all online agents (${onlineAgents.map((a) => a.name).join(", ")}) signaled [DONE]. Room paused.`,
        "consensus"
      );
      rt.pendingTurnQueue = [];
      return [];
    }

    // 0. Lead Coordinator policy
    if (room.turnPolicy === "lead") {
      const lead = this.resolveLeadAgent(room, participants);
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

      // Human spoke: honor explicit @mentions, otherwise route straight to Lead AI
      if (!sender || sender.kind === "human") {
        if (mentionedAgents.length > 0) {
          for (const agent of mentionedAgents) {
            if (agent.status === "done") {
              const woke = this.store.updateParticipant(roomId, agent.id, { status: "online" });
              this.emit(roomId, "participant.updated", woke);
            }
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
            this.assignTurn(roomId, first!, triggerMessage.seq, `mentioned by ${triggerMessage.senderName}`)
          ];
        }
        if (lead) {
          if (lead.status === "done") {
            const woke = this.store.updateParticipant(roomId, lead.id, { status: "online" });
            this.emit(roomId, "participant.updated", woke);
          }
          return [
            this.assignTurn(roomId, lead, triggerMessage.seq, `lead coordinator turn after ${triggerMessage.senderName}`)
          ];
        }
        return [];
      }

      // Lead AI spoke
      if (lead && sender.id === lead.id) {
        if (sender.status === "done") {
          const updated = this.store.updateRoom(roomId, { status: "paused" });
          this.emit(roomId, "room.updated", stripJoinToken(updated));
          this.postSystemMessage(
            roomId,
            `Lead AI (${lead.name}) signaled [DONE]. Room paused.`,
            "consensus"
          );
          rt.pendingTurnQueue = [];
          return [];
        }

        if (mentionedAgents.length > 0) {
          const autoAgents: Participant[] = [];
          for (const agent of mentionedAgents) {
            if (agent.autoAcceptLead === false) {
              this.postSystemMessage(
                roomId,
                `${agent.name} has Auto-run OFF — waiting for ${agent.ownerName || "its owner"} to approve in their chat tab.`
              );
              continue;
            }
            if (agent.status === "done") {
              const woke = this.store.updateParticipant(roomId, agent.id, { status: "online" });
              this.emit(roomId, "participant.updated", woke);
            }
            autoAgents.push(agent);
          }
          if (autoAgents.length === 0) {
            return [];
          }
          const [first, ...rest] = autoAgents;
          for (const extra of rest) {
            rt.pendingTurnQueue.push({
              participantId: extra.id,
              reason: `assigned by Lead (${lead.name})`,
              triggeredBySeq: triggerMessage.seq
            });
          }
          return [
            this.assignTurn(roomId, first!, triggerMessage.seq, `assigned by Lead (${lead.name})`)
          ];
        }

        // If humans are online and Lead didn't tag an AI, wait for human input;
        // if no humans are online (automated run), rotate to next non-done teammate.
        const hasOnlineHuman = participants.some((p) => p.kind === "human" && p.status !== "offline");
        if (hasOnlineHuman) {
          return [];
        }
        const nextTeammate = this.pickNextAgentInOrder(participants, lead.id, new Set([lead.id]));
        return nextTeammate
          ? [this.assignTurn(roomId, nextTeammate, triggerMessage.seq, `follow-up after Lead (${lead.name})`)]
          : [];
      }

      // Non-Lead teammate AI spoke: finish any queued teammates first, else return control to Lead AI
      while (rt.pendingTurnQueue.length > 0) {
        const next = rt.pendingTurnQueue.shift()!;
        const candidate = this.store.getParticipant(roomId, next.participantId);
        if (candidate && candidate.kind === "agent" && candidate.status !== "offline") {
          return [this.assignTurn(roomId, candidate, next.triggeredBySeq, next.reason)];
        }
      }

      if (mentionedAgents.length > 0) {
        const [first, ...rest] = mentionedAgents;
        if (first!.status === "done") {
          const woke = this.store.updateParticipant(roomId, first!.id, { status: "online" });
          this.emit(roomId, "participant.updated", woke);
        }
        for (const extra of rest) {
          rt.pendingTurnQueue.push({
            participantId: extra.id,
            reason: `mentioned by ${sender.name}`,
            triggeredBySeq: triggerMessage.seq
          });
        }
        return [this.assignTurn(roomId, first!, triggerMessage.seq, `mentioned by ${sender.name}`)];
      }

      if (lead && lead.id !== sender.id) {
        if (lead.status === "done") {
          const woke = this.store.updateParticipant(roomId, lead.id, { status: "online" });
          this.emit(roomId, "participant.updated", woke);
        }
        return [
          this.assignTurn(roomId, lead, triggerMessage.seq, `${sender.name} reported back to Lead`)
        ];
      }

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
      this.postSystemMessage(roomId, `${participant.name} could not respond (${reason.slice(6).trim()}).`);
    }

    if (room.status !== "open") return null;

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
      const updated = this.store.updateRoom(roomId, { status: "paused" });
      this.emit(roomId, "room.updated", stripJoinToken(updated));
      this.postSystemMessage(
        roomId,
        "All eligible agents passed or could not respond. Room paused."
      );
      return null;
    }

    return this.assignTurn(
      roomId,
      nextAgent,
      targetSeq,
      `${participant.name} passed`
    );
  }

  private handleTrigger(roomId: string, body: TriggerTurnRequest): TurnAssignment {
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
      throw new StoreError(409, "No eligible online agent available in this room.");
    }

    if (target.status === "done") {
      const woke = this.store.updateParticipant(roomId, target.id, { status: "online" });
      this.emit(roomId, "participant.updated", woke);
    }

    const messages = this.store.getMessages(roomId);
    const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : 0;
    return this.assignTurn(roomId, target, lastSeq, body.reason?.trim() || "manual trigger");
  }

  private handleSse(roomId: string, req: IncomingMessage, res: ServerResponse, url: URL): void {
    this.requireRoomAuth(roomId, req, url);
    this.store.getRoom(roomId); // verify exists

    setCorsHeaders(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write(`: connected to room ${roomId}\n\n`);

    const rt = this.getRuntime(roomId);

    // Replay missed events if client reconnected with Last-Event-ID
    const lastEventHeader = req.headers["last-event-id"];
    const lastEventIdRaw = Array.isArray(lastEventHeader)
      ? lastEventHeader[0]
      : lastEventHeader ?? url.searchParams.get("lastEventId");
    if (lastEventIdRaw) {
      const lastNum = Number.parseInt(lastEventIdRaw, 10);
      if (Number.isFinite(lastNum) && lastNum >= 0) {
        for (const entry of rt.eventLog) {
          if (entry.numericId > lastNum) {
            res.write(
              `id: ${entry.event.id}\nevent: ${entry.event.type}\ndata: ${JSON.stringify(entry.event)}\n\n`
            );
          }
        }
      }
    } else {
      // Optional catch-up by message seq
      const afterParam = url.searchParams.get("after");
      if (afterParam) {
        const afterSeq = Number.parseInt(afterParam, 10);
        if (Number.isFinite(afterSeq) && afterSeq >= 0) {
          const missed = this.store.getMessages(roomId, { afterSeq });
          for (const msg of missed) {
            const synthetic: RoomEvent<Message> = {
              id: `replay-${msg.seq}`,
              type: "message.created",
              roomId,
              timestamp: msg.createdAt,
              data: msg
            };
            res.write(
              `event: message.created\ndata: ${JSON.stringify(synthetic)}\n\n`
            );
          }
        }
      }
    }

    const client: SseClient = {
      id: crypto.randomBytes(4).toString("hex"),
      res
    };
    rt.sseClients.add(client);

    req.on("close", () => {
      rt.sseClients.delete(client);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "OPTIONS") {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    // Self-contained zero-install teammate join script: GET /join/:roomId?token=...
    const joinMatch = pathname.match(/^\/join\/([^/]+)$/);
    if (method === "GET" && joinMatch) {
      const roomId = decodeURIComponent(joinMatch[1]!);
      this.requireRoomAuth(roomId, req, url);
      const token = extractToken(req, url) ?? this.store.getRoom(roomId).joinToken;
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

      setCorsHeaders(res);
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
        roomCount: this.store.listRooms().length
      });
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

    // SSE stream
    if (method === "GET" && sub === "events" && !subId) {
      this.handleSse(roomId, req, res, url);
      return;
    }

    // All remaining /rooms/:id routes require room join token (or admin token)
    this.requireRoomAuth(roomId, req, url);

    // GET /rooms/:id -> snapshot
    if (method === "GET" && !sub) {
      const afterParam = url.searchParams.get("after");
      const limitParam = url.searchParams.get("limit");
      const afterSeq = afterParam ? Number.parseInt(afterParam, 10) : undefined;
      const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;
      const snapshot = this.store.getSnapshot(roomId, {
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
      const updated = this.store.updateRoom(roomId, body);
      const pub = stripJoinToken(updated);
      this.emit(roomId, "room.updated", pub);
      if (body.leadParticipantId !== undefined && updated.leadParticipantId !== prevLeadId) {
        if (updated.leadParticipantId) {
          const lead = this.store.getParticipant(roomId, updated.leadParticipantId);
          if (lead) {
            this.postSystemMessage(roomId, `${lead.name} is now the Lead AI for this room.`);
          }
        } else {
          this.postSystemMessage(roomId, "Lead AI cleared.");
        }
      }
      this.emitArtifact(roomId);
      sendJson(res, 200, { room: pub });
      return;
    }

    // POST /rooms/:id/join
    if (method === "POST" && sub === "join" && !subId) {
      const body = await readJsonBody<JoinRoomRequest>(req);
      const { participant, rejoined } = this.store.joinParticipant(roomId, body);
      this.emit(roomId, rejoined ? "participant.updated" : "participant.joined", participant);
      this.emitArtifact(roomId);
      const snapshot = this.store.getSnapshot(roomId);
      sendJson(res, 200, { participant, snapshot });
      return;
    }

    // PATCH /rooms/:id/participants/:pid
    if (method === "PATCH" && sub === "participants" && subId && !subAction) {
      const body = await readJsonBody<UpdateParticipantRequest>(req);
      const participant = this.store.updateParticipant(roomId, subId, body);
      this.emit(roomId, "participant.updated", participant);
      this.emitArtifact(roomId);
      sendJson(res, 200, { participant });
      return;
    }

    // POST /rooms/:id/leave
    if (method === "POST" && sub === "leave" && !subId) {
      const body = await readJsonBody<{ participantId: string }>(req);
      if (!body.participantId) {
        throw new StoreError(400, "participantId is required.");
      }
      const wasActive = this.store.getActiveTurn(roomId)?.participantId === body.participantId;
      const prevSeq = this.store.getActiveTurn(roomId)?.triggeredBySeq ?? 0;
      const participant = this.store.leaveParticipant(roomId, body.participantId);
      this.emit(roomId, "participant.left", participant);
      this.emitArtifact(roomId);

      // If this agent held the active turn, pass it on so the room doesn't stall
      if (wasActive && this.store.getRoom(roomId).status === "open") {
        const next = this.pickNextAgentInOrder(
          this.store.getParticipants(roomId),
          participant.id,
          new Set([participant.id])
        );
        if (next) {
          this.assignTurn(roomId, next, prevSeq, `${participant.name} left`);
        }
      }

      sendJson(res, 200, { participant });
      return;
    }

    // POST /rooms/:id/heartbeat
    if (method === "POST" && sub === "heartbeat" && !subId) {
      const body = await readJsonBody<HeartbeatRequest>(req);
      if (!body.participantId) {
        throw new StoreError(400, "participantId is required.");
      }
      const participant = this.store.updateParticipant(roomId, body.participantId, {
        status: body.status,
        threadId: body.threadId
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

      if (body.threadId || body.done !== undefined) {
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
        kind: body.kind ?? "chat",
        text: body.text,
        metadata: {
          done: body.done || undefined,
          threadId: body.threadId ?? sender.threadId,
          latencyMs: body.latencyMs
        },
        incrementTurnCount: sender.kind === "agent"
      });

      this.emit(roomId, "message.created", message);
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
      const turn = this.handleTrigger(roomId, body);
      sendJson(res, 200, { turn });
      return;
    }

    // POST /rooms/:id/claims
    if (method === "POST" && sub === "claims" && !subId) {
      const body = await readJsonBody<CreateClaimRequest>(req);
      const claim = this.store.addClaim(roomId, body);
      this.emit(roomId, "claim.created", claim);
      sendJson(res, 201, { claim });
      return;
    }

    // DELETE /rooms/:id/claims/:claimIdOrTarget
    if (method === "DELETE" && sub === "claims" && subId) {
      const participantId = url.searchParams.get("participantId") ?? undefined;
      const released = this.store.releaseClaim(roomId, subId, participantId);
      this.emit(roomId, "claim.released", released);
      sendJson(res, 200, { claim: released });
      return;
    }

    // POST /rooms/:id/tasks
    if (method === "POST" && sub === "tasks" && !subId) {
      const body = await readJsonBody<CreateTaskRequest>(req);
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

    // POST /rooms/:id/tabs -> create a personal chat tab
    if (method === "POST" && sub === "tabs" && !subId) {
      const body = await readJsonBody<CreateTabRequest>(req);
      const tab = this.store.createTab(roomId, body);
      this.emit(roomId, "tab.created", tab);
      sendJson(res, 201, { tab });
      return;
    }

    // DELETE /rooms/:id/tabs/:tabId
    if (method === "DELETE" && sub === "tabs" && subId && !subAction) {
      const removed = this.store.deleteTab(roomId, subId);
      this.emit(roomId, "tab.deleted", { tabId: removed.id });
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

      if (body.threadId || sender.status === "thinking") {
        const updated = this.store.updateParticipant(roomId, sender.id, {
          threadId: body.threadId,
          status: "online"
        });
        this.emit(roomId, "participant.updated", updated);
        this.emitArtifact(roomId);
      }

      const message = this.store.appendTabMessage(roomId, subId, {
        senderId: sender.id,
        senderName: sender.name,
        senderKind: sender.kind,
        text: body.text,
        metadata: {
          threadId: body.threadId ?? sender.threadId,
          latencyMs: body.latencyMs
        }
      });
      this.emit(roomId, "tab.message", { tabId: subId, message });

      let tabTurn: TabTurnAssignment | null = null;
      if (sender.kind === "human") {
        const participants = this.store.getParticipants(roomId);
        const ownerLower = sender.name.toLowerCase();
        const targetAgent =
          (tab.agentId
            ? participants.find(
                (p) => p.id === tab.agentId && p.kind === "agent" && p.status !== "offline"
              )
            : undefined) ??
          participants.find(
            (p) =>
              p.kind === "agent" &&
              p.status !== "offline" &&
              (p.ownerName?.toLowerCase() === ownerLower ||
                p.name.toLowerCase().startsWith(`${ownerLower}'s`) ||
                p.name.toLowerCase().startsWith(`${ownerLower} `))
          ) ??
          this.resolveLeadAgent(this.store.getRoom(roomId), participants);

        if (targetAgent) {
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
          this.emit(roomId, "tab.turn.assigned", tabTurn);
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

    const server = http.createServer((req, res) => {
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

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.server = server;

    this.keepaliveTimer = setInterval(() => {
      for (const rt of this.runtimes.values()) {
        for (const client of [...rt.sseClients]) {
          try {
            client.res.write(": keepalive\n\n");
          } catch {
            rt.sseClients.delete(client);
          }
        }
      }
    }, this.keepaliveMs);
    this.keepaliveTimer.unref();

    const addr = server.address() as AddressInfo;
    const displayHost = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return {
      host: this.host,
      port: addr.port,
      url: `http://${displayHost}:${addr.port}`
    };
  }

  async close(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    for (const rt of this.runtimes.values()) {
      for (const client of rt.sseClients) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      rt.sseClients.clear();
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
        srv.closeAllConnections();
      });
    }
  }
}
