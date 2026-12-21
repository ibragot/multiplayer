import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ChatTab,
  ChatTabMessage,
  Claim,
  CreateClaimRequest,
  CreateRoomRequest,
  CreateTabRequest,
  CreateTaskRequest,
  JoinRoomRequest,
  Message,
  MessageKind,
  MessageMetadata,
  Participant,
  ParticipantKind,
  ParticipantStatus,
  ResponsibilityArtifact,
  ResponsibilityEntry,
  Room,
  RoomMode,
  RoomSnapshot,
  T3ThemeInfo,
  T3ThemeSlot,
  TaskItem,
  TaskStatus,
  TurnAssignment,
  TurnPolicy,
  UpdateParticipantRequest,
  UpdateRoomRequest,
  UpdateTaskRequest,
  defaultRules,
  parseMentions,
  stripJoinToken
} from "./protocol.js";

interface PersistedRoomState {
  room: Room;
  participants: Participant[];
  claims: Claim[];
  tasks: TaskItem[];
  tabs: ChatTab[];
  artifactSummary?: string;
  activeTurn: TurnAssignment | null;
}

interface InMemoryRoomRecord extends PersistedRoomState {
  messages: Message[];
  nextSeq: number;
}

const THEME_COLOR = /^(?:#[0-9a-f]{3,8}|(?:oklch|oklab|lch|lab|rgba?|hsla?)\([\d\s.,%/a-z-]{1,60}\))$/i;

/** Themes arrive from teammates' machines and end up in CSS, so keep only plain colour values. */
export function sanitizeT3Theme(input: unknown): T3ThemeInfo | undefined {
  if (!input || typeof input !== "object") return undefined;
  const raw = input as Record<string, unknown>;

  const slot = (value: unknown): T3ThemeSlot | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const s = value as Record<string, unknown>;
    if (typeof s.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(s.id)) return undefined;
    if (s.appearance !== "light" && s.appearance !== "dark") return undefined;
    const out: T3ThemeSlot = { id: s.id, appearance: s.appearance };
    if (typeof s.label === "string" && s.label.trim()) out.label = s.label.trim().slice(0, 48);
    if (s.colors && typeof s.colors === "object") {
      out.colors = Object.fromEntries(
        Object.entries(s.colors)
          .filter(
            ([role, color]) =>
              /^[a-zA-Z]{2,40}$/.test(role) && typeof color === "string" && THEME_COLOR.test(color)
          )
          .slice(0, 80)
      );
    }
    return out;
  };

  const light = slot(raw.light);
  const dark = slot(raw.dark);
  if (!light || !dark) return undefined;
  if (raw.mode !== "light" && raw.mode !== "dark" && raw.mode !== "system") return undefined;
  return { mode: raw.mode, light, dark };
}

export class StoreError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "StoreError";
    this.statusCode = statusCode;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function generateId(prefix: string, bytes = 6): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`;
}

function generateToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

function sanitizeRoomId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleaned || cleaned.length > 64) {
    throw new StoreError(400, "Invalid room id: use 1-64 alphanumeric, '-' or '_' characters.");
  }
  return cleaned;
}

export class RoomStore {
  private readonly dataDir: string | null;
  private readonly rooms = new Map<string, InMemoryRoomRecord>();

  constructor(dataDir: string | null = null) {
    this.dataDir = dataDir ? path.resolve(dataDir) : null;
    if (this.dataDir) {
      fs.mkdirSync(path.join(this.dataDir, "rooms"), { recursive: true });
      this.loadFromDisk();
    }
  }

  private roomDir(roomId: string): string {
    if (!this.dataDir) {
      throw new Error("roomDir called on in-memory store");
    }
    return path.join(this.dataDir, "rooms", roomId);
  }

  private loadFromDisk(): void {
    if (!this.dataDir) return;
    const roomsRoot = path.join(this.dataDir, "rooms");
    if (!fs.existsSync(roomsRoot)) return;

    for (const entry of fs.readdirSync(roomsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const stateFile = path.join(roomsRoot, entry.name, "room.json");
      if (!fs.existsSync(stateFile)) continue;

      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PersistedRoomState;
        const msgFile = path.join(roomsRoot, entry.name, "messages.jsonl");
        const messages: Message[] = [];
        if (fs.existsSync(msgFile)) {
          const lines = fs.readFileSync(msgFile, "utf8").split("\n").filter(Boolean);
          for (const line of lines) {
            messages.push(JSON.parse(line) as Message);
          }
        }
        const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq), 0);
        this.rooms.set(parsed.room.id, {
          room: {
            ...parsed.room,
            leadParticipantId: parsed.room.leadParticipantId ?? null
          },
          participants: parsed.participants ?? [],
          claims: parsed.claims ?? [],
          tasks: parsed.tasks ?? [],
          tabs: parsed.tabs ?? [],
          artifactSummary: parsed.artifactSummary ?? "",
          activeTurn: parsed.activeTurn ?? null,
          messages,
          nextSeq: maxSeq + 1
        });
      } catch {
        // Ignore corrupt directory entries so one bad folder doesn't block boot
      }
    }
  }

  private persistState(record: InMemoryRoomRecord): void {
    if (!this.dataDir) return;
    const dir = this.roomDir(record.room.id);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "room.json");
    const tmp = `${target}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const payload: PersistedRoomState = {
      room: record.room,
      participants: record.participants,
      claims: record.claims,
      tasks: record.tasks,
      tabs: record.tabs,
      artifactSummary: record.artifactSummary,
      activeTurn: record.activeTurn
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmp, target);
  }

  private appendMessageToDisk(roomId: string, message: Message): void {
    if (!this.dataDir) return;
    const dir = this.roomDir(roomId);
    fs.mkdirSync(dir, { recursive: true });
    const msgFile = path.join(dir, "messages.jsonl");
    fs.appendFileSync(msgFile, `${JSON.stringify(message)}\n`, "utf8");
  }

  private requireRecord(roomId: string): InMemoryRoomRecord {
    const rec = this.rooms.get(roomId);
    if (!rec) {
      throw new StoreError(404, `Room not found: ${roomId}`);
    }
    return rec;
  }

  createRoom(input: CreateRoomRequest): Room {
    const task = (input.task ?? "").trim();
    if (!task) {
      throw new StoreError(400, "Room task is required.");
    }

    const id = input.id ? sanitizeRoomId(input.id) : generateId("rm", 5);
    if (this.rooms.has(id)) {
      throw new StoreError(409, `Room already exists: ${id}`);
    }

    const mode: RoomMode = input.mode ?? "plan";
    if (mode !== "plan" && mode !== "code") {
      throw new StoreError(400, `Invalid mode: ${String(mode)}`);
    }

    const turnPolicy: TurnPolicy = input.turnPolicy ?? "mention-or-broadcast";
    if (
      turnPolicy !== "mention-or-broadcast" &&
      turnPolicy !== "round-robin" &&
      turnPolicy !== "free" &&
      turnPolicy !== "lead"
    ) {
      throw new StoreError(400, `Invalid turnPolicy: ${String(turnPolicy)}`);
    }

    const maxTurns = input.maxTurns ?? 20;
    if (!Number.isInteger(maxTurns) || maxTurns < 0) {
      throw new StoreError(400, "maxTurns must be a non-negative integer (0 = unlimited).");
    }

    const now = nowIso();
    const room: Room = {
      id,
      name: (input.name ?? "").trim() || `Room ${id}`,
      task,
      rules: (input.rules ?? "").trim() || defaultRules(mode, turnPolicy),
      mode,
      turnPolicy,
      leadParticipantId: input.leadParticipantId ?? null,
      maxTurns,
      turnCount: 0,
      status: "open",
      joinToken: generateToken(),
      createdAt: now,
      updatedAt: now
    };

    const record: InMemoryRoomRecord = {
      room,
      participants: [],
      claims: [],
      tasks: [],
      tabs: [],
      artifactSummary: "",
      activeTurn: null,
      messages: [],
      nextSeq: 1
    };

    this.rooms.set(id, record);
    this.persistState(record);
    return room;
  }

  getRoom(roomId: string): Room {
    return this.requireRecord(roomId).room;
  }

  listRooms(): Room[] {
    return [...this.rooms.values()]
      .map((r) => r.room)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  verifyRoomToken(roomId: string, token: string | undefined): boolean {
    const room = this.requireRecord(roomId).room;
    if (!token) return false;
    const expected = Buffer.from(room.joinToken, "utf8");
    const provided = Buffer.from(token, "utf8");
    if (expected.length !== provided.length) return false;
    return crypto.timingSafeEqual(expected, provided);
  }

  updateRoom(roomId: string, patch: UpdateRoomRequest): Room {
    const record = this.requireRecord(roomId);
    const room = record.room;

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new StoreError(400, "Room name cannot be empty.");
      room.name = trimmed;
    }
    if (patch.task !== undefined) {
      const trimmed = patch.task.trim();
      if (!trimmed) throw new StoreError(400, "Room task cannot be empty.");
      room.task = trimmed;
    }
    if (patch.rules !== undefined) {
      room.rules = patch.rules.trim() || defaultRules(patch.mode ?? room.mode);
    }
    if (patch.mode !== undefined) {
      if (patch.mode !== "plan" && patch.mode !== "code") {
        throw new StoreError(400, `Invalid mode: ${String(patch.mode)}`);
      }
      room.mode = patch.mode;
    }
    if (patch.turnPolicy !== undefined) {
      if (
        patch.turnPolicy !== "mention-or-broadcast" &&
        patch.turnPolicy !== "round-robin" &&
        patch.turnPolicy !== "free" &&
        patch.turnPolicy !== "lead"
      ) {
        throw new StoreError(400, `Invalid turnPolicy: ${String(patch.turnPolicy)}`);
      }
      room.turnPolicy = patch.turnPolicy;
    }
    if (patch.leadParticipantId !== undefined) {
      if (patch.leadParticipantId === null || patch.leadParticipantId === "") {
        room.leadParticipantId = null;
      } else {
        const target = record.participants.find((p) => p.id === patch.leadParticipantId);
        if (!target) {
          throw new StoreError(404, `Lead participant not found: ${patch.leadParticipantId}`);
        }
        if (target.kind !== "agent") {
          throw new StoreError(400, "Lead participant must be an AI agent.");
        }
        room.leadParticipantId = target.id;
      }
    }
    if (patch.maxTurns !== undefined) {
      if (!Number.isInteger(patch.maxTurns) || patch.maxTurns < 0) {
        throw new StoreError(400, "maxTurns must be a non-negative integer.");
      }
      room.maxTurns = patch.maxTurns;
    }
    if (patch.status !== undefined) {
      if (patch.status !== "open" && patch.status !== "paused" && patch.status !== "closed") {
        throw new StoreError(400, `Invalid status: ${String(patch.status)}`);
      }
      room.status = patch.status;
      if (patch.status !== "open") {
        record.activeTurn = null;
      } else {
        // When reopening a paused room, allow previously 'done' agents to participate again
        for (const p of record.participants) {
          if (p.kind === "agent" && p.status === "done") {
            p.status = "online";
          }
        }
      }
    }

    room.updatedAt = nowIso();
    this.persistState(record);
    return room;
  }

  getParticipants(roomId: string): Participant[] {
    return [...this.requireRecord(roomId).participants];
  }

  getParticipant(roomId: string, participantId: string): Participant | undefined {
    return this.requireRecord(roomId).participants.find((p) => p.id === participantId);
  }

  joinParticipant(roomId: string, input: JoinRoomRequest): { participant: Participant; rejoined: boolean } {
    const record = this.requireRecord(roomId);
    if (record.room.status === "closed") {
      throw new StoreError(409, "Cannot join a closed room.");
    }

    const name = (input.name ?? "").trim();
    if (!name) {
      throw new StoreError(400, "Participant name is required.");
    }
    if (input.kind !== "agent" && input.kind !== "human") {
      throw new StoreError(400, `Invalid participant kind: ${String(input.kind)}`);
    }

    const now = nowIso();
    const existingById = input.participantId
      ? record.participants.find((p) => p.id === input.participantId)
      : undefined;

    if (existingById) {
      existingById.name = name;
      existingById.role = input.role ?? existingById.role;
      existingById.ownerName = input.ownerName ?? existingById.ownerName;
      if (input.autoAcceptLead !== undefined) {
        existingById.autoAcceptLead = input.autoAcceptLead;
      }
      existingById.t3Theme = sanitizeT3Theme(input.t3Theme) ?? existingById.t3Theme;
      existingById.machine = input.machine ?? existingById.machine;
      existingById.provider = input.provider ?? existingById.provider;
      existingById.model = input.model ?? existingById.model;
      existingById.threadId = input.threadId ?? existingById.threadId;
      existingById.worktree = input.worktree ?? existingById.worktree;
      existingById.branch = input.branch ?? existingById.branch;
      existingById.status = "online";
      existingById.lastSeenAt = now;
      record.room.updatedAt = now;
      this.persistState(record);
      return { participant: existingById, rejoined: true };
    }

    const existingByName = record.participants.find(
      (p) => p.name.toLowerCase() === name.toLowerCase()
    );
    if (existingByName) {
      if (existingByName.status === "offline") {
        // Reclaim offline participant identity
        existingByName.kind = input.kind;
        existingByName.role = input.role ?? existingByName.role;
        existingByName.ownerName = input.ownerName ?? existingByName.ownerName;
        if (input.autoAcceptLead !== undefined) {
          existingByName.autoAcceptLead = input.autoAcceptLead;
        }
        existingByName.t3Theme = sanitizeT3Theme(input.t3Theme) ?? existingByName.t3Theme;
        existingByName.machine = input.machine ?? existingByName.machine;
        existingByName.provider = input.provider ?? existingByName.provider;
        existingByName.model = input.model ?? existingByName.model;
        existingByName.threadId = input.threadId ?? existingByName.threadId;
        existingByName.worktree = input.worktree ?? existingByName.worktree;
        existingByName.branch = input.branch ?? existingByName.branch;
        existingByName.status = "online";
        existingByName.lastSeenAt = now;
        record.room.updatedAt = now;
        this.persistState(record);
        return { participant: existingByName, rejoined: true };
      }
      throw new StoreError(409, `Participant name already active in room: ${name}`);
    }

    const participant: Participant = {
      id: generateId("pt", 5),
      roomId,
      name,
      kind: input.kind,
      role: input.role?.trim() || undefined,
      ownerName: input.ownerName?.trim() || undefined,
      autoAcceptLead: input.kind === "agent" ? (input.autoAcceptLead ?? true) : undefined,
      t3Theme: sanitizeT3Theme(input.t3Theme),
      machine: input.machine?.trim() || "unknown",
      provider: input.provider?.trim() || undefined,
      model: input.model?.trim() || undefined,
      threadId: input.threadId?.trim() || undefined,
      worktree: input.worktree?.trim() || undefined,
      branch: input.branch?.trim() || undefined,
      status: "online",
      joinedAt: now,
      lastSeenAt: now
    };

    record.participants.push(participant);
    record.room.updatedAt = now;
    this.persistState(record);
    return { participant, rejoined: false };
  }

  updateParticipant(
    roomId: string,
    participantId: string,
    patch: UpdateParticipantRequest
  ): Participant {
    const record = this.requireRecord(roomId);
    const participant = record.participants.find((p) => p.id === participantId);
    if (!participant) {
      throw new StoreError(404, `Participant not found: ${participantId}`);
    }
    if (patch.status !== undefined) {
      participant.status = patch.status;
    }
    if (patch.threadId !== undefined) {
      participant.threadId = patch.threadId;
    }
    if (patch.role !== undefined) {
      participant.role = patch.role.trim() || undefined;
    }
    if (patch.ownerName !== undefined) {
      participant.ownerName = patch.ownerName.trim() || undefined;
    }
    if (patch.autoAcceptLead !== undefined) {
      participant.autoAcceptLead = patch.autoAcceptLead;
    }
    if (patch.t3Theme !== undefined) {
      participant.t3Theme = sanitizeT3Theme(patch.t3Theme) ?? participant.t3Theme;
    }
    participant.lastSeenAt = nowIso();
    record.room.updatedAt = participant.lastSeenAt;
    this.persistState(record);
    return participant;
  }

  leaveParticipant(roomId: string, participantId: string): Participant {
    const record = this.requireRecord(roomId);
    const participant = record.participants.find((p) => p.id === participantId);
    if (!participant) {
      throw new StoreError(404, `Participant not found: ${participantId}`);
    }
    participant.status = "offline";
    participant.lastSeenAt = nowIso();
    if (record.activeTurn?.participantId === participantId) {
      record.activeTurn = null;
    }
    record.room.updatedAt = participant.lastSeenAt;
    this.persistState(record);
    return participant;
  }

  appendMessage(
    roomId: string,
    input: {
      senderId: string;
      senderName: string;
      senderKind: ParticipantKind | "system";
      senderMachine?: string;
      kind?: MessageKind;
      text: string;
      metadata?: MessageMetadata;
      incrementTurnCount?: boolean;
    }
  ): Message {
    const record = this.requireRecord(roomId);
    const text = input.text.trim();
    if (!text) {
      throw new StoreError(400, "Message text cannot be empty.");
    }

    const now = nowIso();
    const mentions = parseMentions(text, record.participants);
    const message: Message = {
      seq: record.nextSeq++,
      id: generateId("msg", 6),
      roomId,
      senderId: input.senderId,
      senderName: input.senderName,
      senderKind: input.senderKind,
      senderMachine: input.senderMachine,
      kind: input.kind ?? "chat",
      text,
      mentions,
      metadata: input.metadata,
      createdAt: now
    };

    record.messages.push(message);
    if (input.incrementTurnCount) {
      record.room.turnCount += 1;
    }
    record.room.updatedAt = now;
    this.appendMessageToDisk(roomId, message);
    this.persistState(record);
    return message;
  }

  getMessages(roomId: string, opts?: { afterSeq?: number; limit?: number }): Message[] {
    const record = this.requireRecord(roomId);
    const afterSeq = opts?.afterSeq ?? 0;
    let filtered = afterSeq > 0 ? record.messages.filter((m) => m.seq > afterSeq) : [...record.messages];
    if (opts?.limit !== undefined && opts.limit > 0 && filtered.length > opts.limit) {
      filtered = filtered.slice(filtered.length - opts.limit);
    }
    return filtered;
  }

  addClaim(roomId: string, input: CreateClaimRequest): Claim {
    const record = this.requireRecord(roomId);
    const owner = record.participants.find((p) => p.id === input.participantId);
    if (!owner) {
      throw new StoreError(404, `Participant not found: ${input.participantId}`);
    }
    const target = input.target.trim();
    if (!target) {
      throw new StoreError(400, "Claim target is required.");
    }
    const normalized = target.toLowerCase();
    const conflict = record.claims.find((c) => c.target.toLowerCase() === normalized);
    if (conflict) {
      if (conflict.ownerId === owner.id) {
        return conflict;
      }
      throw new StoreError(
        409,
        `Target "${target}" is already claimed by ${conflict.ownerName}.`
      );
    }

    const claim: Claim = {
      id: generateId("clm", 5),
      roomId,
      target,
      ownerId: owner.id,
      ownerName: owner.name,
      note: input.note?.trim() || undefined,
      createdAt: nowIso()
    };
    record.claims.push(claim);
    record.room.updatedAt = claim.createdAt;
    this.persistState(record);
    return claim;
  }

  releaseClaim(roomId: string, claimIdOrTarget: string, participantId?: string): Claim {
    const record = this.requireRecord(roomId);
    const key = claimIdOrTarget.trim().toLowerCase();
    const idx = record.claims.findIndex(
      (c) => c.id === claimIdOrTarget || c.target.toLowerCase() === key
    );
    if (idx === -1) {
      throw new StoreError(404, `Claim not found: ${claimIdOrTarget}`);
    }
    const claim = record.claims[idx]!;
    if (participantId && claim.ownerId !== participantId) {
      throw new StoreError(403, `Claim "${claim.target}" is owned by ${claim.ownerName}.`);
    }
    record.claims.splice(idx, 1);
    record.room.updatedAt = nowIso();
    this.persistState(record);
    return claim;
  }

  addTask(roomId: string, input: CreateTaskRequest): TaskItem {
    const record = this.requireRecord(roomId);
    const assigner = record.participants.find((p) => p.id === input.assignedById);
    if (!assigner) {
      throw new StoreError(404, `Participant not found: ${input.assignedById}`);
    }
    const title = input.title.trim();
    if (!title) {
      throw new StoreError(400, "Task title is required.");
    }

    let assignee: Participant | undefined;
    if (input.assigneeId) {
      assignee = record.participants.find((p) => p.id === input.assigneeId);
    } else if (input.assigneeName) {
      const needle = input.assigneeName.trim().toLowerCase();
      assignee = record.participants.find(
        (p) =>
          p.name.toLowerCase() === needle ||
          p.name.toLowerCase().replace(/\s+/g, "-") === needle
      );
    }

    const now = nowIso();
    const task: TaskItem = {
      id: generateId("tsk", 5),
      roomId,
      title,
      assigneeId: assignee?.id,
      assigneeName: (assignee?.name ?? input.assigneeName?.trim()) || undefined,
      assignedById: assigner.id,
      assignedByName: assigner.name,
      status: "todo",
      createdAt: now,
      updatedAt: now
    };

    record.tasks.push(task);
    record.room.updatedAt = now;
    this.persistState(record);
    return task;
  }

  updateTask(roomId: string, taskIdOrTitle: string, patch: UpdateTaskRequest): TaskItem {
    const record = this.requireRecord(roomId);
    const key = taskIdOrTitle.trim().toLowerCase();
    const task =
      record.tasks.find((t) => t.id === taskIdOrTitle) ??
      record.tasks.find((t) => t.title.toLowerCase() === key) ??
      record.tasks.find((t) => t.title.toLowerCase().includes(key));

    if (!task) {
      throw new StoreError(404, `Task not found: ${taskIdOrTitle}`);
    }

    if (patch.status !== undefined) {
      const valid: TaskStatus[] = ["todo", "in_progress", "done"];
      if (!valid.includes(patch.status)) {
        throw new StoreError(400, `Invalid task status: ${String(patch.status)}`);
      }
      task.status = patch.status;
    }
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (!trimmed) throw new StoreError(400, "Task title cannot be empty.");
      task.title = trimmed;
    }
    if (patch.assigneeId !== undefined) {
      if (patch.assigneeId === null || patch.assigneeId === "") {
        task.assigneeId = undefined;
        task.assigneeName = undefined;
      } else {
        const p = record.participants.find((x) => x.id === patch.assigneeId);
        if (!p) throw new StoreError(404, `Assignee not found: ${patch.assigneeId}`);
        task.assigneeId = p.id;
        task.assigneeName = p.name;
      }
    } else if (patch.assigneeName !== undefined) {
      if (patch.assigneeName === null || patch.assigneeName === "") {
        task.assigneeId = undefined;
        task.assigneeName = undefined;
      } else {
        const needle = patch.assigneeName.trim().toLowerCase();
        const p = record.participants.find((x) => x.name.toLowerCase() === needle);
        task.assigneeId = p?.id;
        task.assigneeName = p?.name ?? patch.assigneeName.trim();
      }
    }

    task.updatedAt = nowIso();
    record.room.updatedAt = task.updatedAt;
    this.persistState(record);
    return task;
  }

  getTab(roomId: string, tabId: string): ChatTab {
    const record = this.requireRecord(roomId);
    const tab = record.tabs.find((t) => t.id === tabId);
    if (!tab) throw new StoreError(404, `Tab not found: ${tabId}`);
    return tab;
  }

  createTab(roomId: string, input: CreateTabRequest): ChatTab {
    const record = this.requireRecord(roomId);
    const owner = record.participants.find((p) => p.id === input.ownerId);
    if (!owner) {
      throw new StoreError(404, `Owner participant not found: ${input.ownerId}`);
    }

    let agent: Participant | undefined;
    if (input.agentId) {
      agent = record.participants.find((p) => p.id === input.agentId && p.kind === "agent");
    }
    if (!agent) {
      // Auto-match an agent belonging to this human (ownerName match or "<Name>'s AI" match)
      const ownerLower = owner.name.toLowerCase();
      agent =
        record.participants.find(
          (p) =>
            p.kind === "agent" &&
            p.status !== "offline" &&
            (p.ownerName?.toLowerCase() === ownerLower ||
              p.name.toLowerCase().startsWith(`${ownerLower}'s`) ||
              p.name.toLowerCase().startsWith(`${ownerLower} `))
        ) ??
        record.participants.find((p) => p.kind === "agent" && p.status !== "offline");
    }

    const now = nowIso();
    const existingCount = record.tabs.filter((t) => t.ownerId === owner.id).length;
    const title = (input.title ?? "").trim() || (existingCount === 0 ? "My AI" : `Chat ${existingCount + 1}`);

    const tab: ChatTab = {
      id: generateId("tab", 5),
      roomId,
      title,
      ownerId: owner.id,
      ownerName: owner.name,
      agentId: agent?.id,
      agentName: agent?.name,
      messages: [],
      createdAt: now,
      updatedAt: now
    };

    record.tabs.push(tab);
    record.room.updatedAt = now;
    this.persistState(record);
    return tab;
  }

  deleteTab(roomId: string, tabId: string): ChatTab {
    const record = this.requireRecord(roomId);
    const idx = record.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) throw new StoreError(404, `Tab not found: ${tabId}`);
    const [removed] = record.tabs.splice(idx, 1);
    record.room.updatedAt = nowIso();
    this.persistState(record);
    return removed!;
  }

  appendTabMessage(
    roomId: string,
    tabId: string,
    input: {
      senderId: string;
      senderName: string;
      senderKind: ParticipantKind | "system";
      text: string;
      metadata?: MessageMetadata;
    }
  ): ChatTabMessage {
    const record = this.requireRecord(roomId);
    const tab = record.tabs.find((t) => t.id === tabId);
    if (!tab) throw new StoreError(404, `Tab not found: ${tabId}`);
    const text = input.text.trim();
    if (!text) throw new StoreError(400, "Message text cannot be empty.");

    const now = nowIso();
    const msg: ChatTabMessage = {
      id: generateId("tmsg", 6),
      tabId,
      senderId: input.senderId,
      senderName: input.senderName,
      senderKind: input.senderKind,
      text,
      metadata: input.metadata,
      createdAt: now
    };
    tab.messages.push(msg);
    tab.updatedAt = now;
    record.room.updatedAt = now;
    this.persistState(record);
    return msg;
  }

  buildArtifact(roomId: string): ResponsibilityArtifact {
    const record = this.requireRecord(roomId);
    const room = record.room;
    const agents = record.participants.filter((p) => p.kind === "agent");
    const effectiveLeadId =
      room.leadParticipantId ??
      agents.find((a) => a.status !== "offline")?.id ??
      agents[0]?.id ??
      null;

    const entriesMap = new Map<string, ResponsibilityEntry>();

    // Seed an entry for each agent (grouped by ownerName or agent name)
    for (const agent of agents) {
      const personName =
        agent.ownerName ||
        agent.name.replace(/'s\s+AI$/i, "").trim() ||
        agent.name;
      const key = agent.id;
      entriesMap.set(key, {
        personName,
        agentId: agent.id,
        agentName: agent.name,
        role: agent.role,
        isLead: agent.id === effectiveLeadId,
        status: agent.status,
        items: []
      });
    }

    // Attach tasks to matching entries (or create an entry for named assignees)
    for (const t of record.tasks) {
      let targetEntry: ResponsibilityEntry | undefined;
      if (t.assigneeId && entriesMap.has(t.assigneeId)) {
        targetEntry = entriesMap.get(t.assigneeId);
      } else if (t.assigneeName) {
        const needle = t.assigneeName.toLowerCase();
        targetEntry = [...entriesMap.values()].find(
          (e) =>
            e.agentName?.toLowerCase() === needle ||
            e.personName.toLowerCase() === needle
        );
      }

      if (!targetEntry) {
        const fallbackKey = `assignee:${(t.assigneeName || "Unassigned").toLowerCase()}`;
        targetEntry = entriesMap.get(fallbackKey);
        if (!targetEntry) {
          targetEntry = {
            personName: t.assigneeName || "Unassigned",
            isLead: false,
            status: "online",
            items: []
          };
          entriesMap.set(fallbackKey, targetEntry);
        }
      }

      targetEntry.items.push({
        id: t.id,
        title: t.title,
        status: t.status,
        assignedByName: t.assignedByName
      });
    }

    const entries = [...entriesMap.values()].sort((a, b) => {
      if (a.isLead !== b.isLead) return a.isLead ? -1 : 1;
      return a.personName.localeCompare(b.personName);
    });

    return {
      title: "Team Responsibilities",
      projectGoal: room.task,
      summary: record.artifactSummary ?? "",
      entries,
      updatedAt: room.updatedAt
    };
  }

  getActiveTurn(roomId: string): TurnAssignment | null {
    return this.requireRecord(roomId).activeTurn;
  }

  setActiveTurn(roomId: string, turn: TurnAssignment | null): void {
    const record = this.requireRecord(roomId);
    record.activeTurn = turn;
    record.room.updatedAt = nowIso();
    this.persistState(record);
  }

  getSnapshot(roomId: string, opts?: { afterSeq?: number; limit?: number }): RoomSnapshot {
    const record = this.requireRecord(roomId);
    return {
      room: stripJoinToken(record.room),
      participants: [...record.participants],
      claims: [...record.claims],
      tasks: [...record.tasks],
      tabs: [...record.tabs],
      artifact: this.buildArtifact(roomId),
      messages: this.getMessages(roomId, opts),
      activeTurn: record.activeTurn
    };
  }
}
