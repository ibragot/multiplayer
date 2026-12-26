import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AccessRequest,
  ActivityUpdate,
  AgentActivity,
  ChangesSummary,
  ChatTab,
  ChatTabMessage,
  Claim,
  CreateClaimRequest,
  CreateRoomRequest,
  CreateTabRequest,
  CreateTaskRequest,
  JoinRoomRequest,
  Lane,
  Member,
  Message,
  MessageKind,
  MessageMetadata,
  ModelChoice,
  OwnerAsk,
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
  UpdateTabRequest,
  UpdateTaskRequest,
  defaultRules,
  parseMentions,
  sameArea,
  sameOwner,
  stripJoinToken,
  cleanLine,
  headline
} from "./protocol.js";
import { saveFile } from "./save.js";

/** Owners read all of what they agree to, so it's long enough for real messages and says when there is more. */
const clipText = (text: string) => (text.length > 4000 ? `${text.slice(0, 4000)}… (cut off, the rest is on Live chat)` : text);

interface StoredMember extends Member {
  keyHash: string;
}

interface PendingRequest extends AccessRequest {
  keyHash: string;
  declined?: boolean;
  /** People who stop waiting drop off the list. */
  seenAt: number;
}

/** What a token is good for. */
export type Access =
  | { role: "owner" }
  | { role: "member"; member: Member }
  | { role: "pending" | "declined"; request: AccessRequest }
  | { role: "invited" }
  | { role: "watcher" };

interface PersistedRoomState {
  room: Room;
  members: StoredMember[];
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
  requests: PendingRequest[];
}

const MAX_REQUESTS = 20;
const REQUEST_TTL_MS = 60_000;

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

const MAX_STEPS = 12;
const MAX_STEP_LENGTH = 400;

/** Folds a progress update from an AI into what the room already knows about it. */
function mergeActivity(holder: { activity?: AgentActivity }, update: ActivityUpdate = {}): void {
  const current = holder.activity ?? { startedAt: nowIso(), steps: [] };
  holder.activity = current;
  if (update.needsInput !== undefined) current.needsInput = Boolean(update.needsInput) || undefined;

  const text = typeof update.text === "string" ? update.text.trim().slice(0, MAX_STEP_LENGTH) : "";
  const last = current.steps[current.steps.length - 1];
  if (!text || text === last) return;
  // A note that is still being written grows from one update to the next.
  if (last && text.startsWith(last)) current.steps[current.steps.length - 1] = text;
  else current.steps = [...current.steps, text].slice(-MAX_STEPS);
}

const threadLink = (url: unknown): string | undefined =>
  typeof url === "string" && /^https:\/\//.test(url) ? url.slice(0, 500) : undefined;

/** Model names end up as command line arguments on someone's machine. */
function sanitizeModel(input: unknown): ModelChoice | undefined {
  const { provider, model } = (input ?? {}) as Record<string, unknown>;
  const ok = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][\w.:/@[\]-]{0,99}$/i.test(v);
  return ok(provider) && ok(model) ? { provider, model } : undefined;
}

function sanitizeChanges(input: ChangesSummary | null): ChangesSummary | undefined {
  if (!input || !Array.isArray(input.files)) return undefined;
  const count = (n: unknown) => Math.max(0, Math.trunc(Number(n)) || 0);
  return {
    branch: input.branch ? String(input.branch).slice(0, 200) : undefined,
    base: input.base ? String(input.base).slice(0, 200) : undefined,
    files: input.files
      .filter((f) => typeof f?.path === "string")
      .slice(0, 300)
      .map((f) => ({
        path: f.path.slice(0, 500),
        added: count(f.added),
        removed: count(f.removed),
        isNew: f.isNew ? true : undefined
      }))
  };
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

export const hashKey = (key: string): string => crypto.createHash("sha256").update(key).digest("base64url");
export const keyProof = (keyHash: string, text: string): string => crypto.createHmac("sha256", keyHash).update(text).digest("base64url");

function sameText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const text = (value: unknown) => (typeof value === "string" && value.trim().slice(0, 200)) || undefined;

function sanitizeRoomId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleaned || cleaned.length > 64) {
    throw new StoreError(400, "Invalid room id: use 1-64 alphanumeric, '-' or '_' characters.");
  }
  return cleaned;
}

/** A computer that loses power can leave a file empty or cut off, so there is a recent copy. */
const BACKUP_EVERY_MS = 60_000;
/** AIs report what they're doing all the time. Only when they were last here is worth saving, and not every time. */
const SAVE_PRESENCE_EVERY_MS = 60_000;

/** What is worth saving at once out of what an update can change. The rest is gone after a restart anyway. */
const lastingPart = ({ status: _status, activity: _activity, lastSeenAt: _lastSeenAt, changes: _changes, asks: _asks, ...rest }: Participant) => JSON.stringify(rest);
const lastingPartOfTab = ({ activity: _activity, messages: _messages, ...rest }: ChatTab) => JSON.stringify(rest);

function readState(file: string): PersistedRoomState | null {
  for (const from of [file, `${file}.bak`]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(from, "utf8")) as PersistedRoomState;
      if (parsed?.room?.id) return parsed;
    } catch {
      // the copy, or nothing at all
    }
  }
  return null;
}

/** Every message that is still whole. One that was cut off is dropped, and the next starts on a line of its own. */
function readMessages(file: string): Message[] {
  if (!fs.existsSync(file)) return [];
  const saved = fs.readFileSync(file, "utf8");
  if (saved && !saved.endsWith("\n")) fs.appendFileSync(file, "\n");
  return saved.split("\n").flatMap((line) => {
    try {
      const message = JSON.parse(line) as Message;
      return Number.isSafeInteger(message?.seq) && typeof message.text === "string" ? [message] : [];
    } catch {
      return [];
    }
  });
}

export class RoomStore {
  private readonly dataDir: string | null;
  private readonly rooms = new Map<string, InMemoryRoomRecord>();
  private readonly savedAt = new Map<string, number>();
  private readonly backedUp = new Map<string, number>();
  /** Set while nothing can be saved, such as on a full disk. */
  private failing = false;

  constructor(dataDir: string | null = null) {
    this.dataDir = dataDir ? path.resolve(dataDir) : null;
    if (this.dataDir) {
      // Chats and keys are in here, so other accounts on this computer stay out.
      try {
        fs.mkdirSync(path.join(this.dataDir, "rooms"), { recursive: true, mode: 0o700 });
        fs.chmodSync(this.dataDir, 0o700);
        fs.accessSync(path.join(this.dataDir, "rooms"), fs.constants.W_OK);
      } catch (err) {
        throw new Error(`Multiplayer can't save anything in ${this.dataDir} (${(err as NodeJS.ErrnoException).code}). Make sure that folder belongs to you, or choose another one with --data-dir.`);
      }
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

      try {
        const parsed = readState(stateFile);
        if (!parsed) continue;
        const messages = readMessages(path.join(roomsRoot, entry.name, "messages.jsonl"));
        const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq), 0);
        this.rooms.set(parsed.room.id, {
          room: {
            ...parsed.room,
            leadParticipantId: parsed.room.leadParticipantId ?? null,
            inviteToken: parsed.room.inviteToken ?? generateToken(),
            watchToken: parsed.room.watchToken ?? generateToken()
          },
          members: parsed.members ?? [],
          requests: [],
          // Nobody is connected yet right after a restart; they come back online as they reconnect.
          participants: (parsed.participants ?? []).map((p) => ({
            ...p,
            status: "offline" as const,
            activity: undefined,
            chattingSince: undefined
          })),
          claims: parsed.claims ?? [],
          tasks: parsed.tasks ?? [],
          tabs: (parsed.tabs ?? []).map((t) => ({ ...t, activity: undefined })),
          artifactSummary: parsed.artifactSummary ?? "",
          activeTurn: null,
          messages,
          nextSeq: maxSeq + 1
        });
      } catch {
        // Ignore corrupt directory entries so one bad folder doesn't block boot
      }
    }
  }

  private persistPresence(record: InMemoryRoomRecord): void {
    if (Date.now() - (this.savedAt.get(record.room.id) ?? 0) >= SAVE_PRESENCE_EVERY_MS) this.persistState(record);
  }

  private persistState(record: InMemoryRoomRecord): void {
    if (!this.dataDir) return;
    const { id } = record.room;
    this.savedAt.set(id, Date.now());
    const target = path.join(this.roomDir(id), "room.json");
    const payload: PersistedRoomState = {
      room: record.room,
      members: record.members,
      participants: record.participants,
      claims: record.claims,
      tasks: record.tasks,
      tabs: record.tabs,
      artifactSummary: record.artifactSummary,
      activeTurn: record.activeTurn
    };
    this.trySaving(() => {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const text = JSON.stringify(payload);
      saveFile(target, text);
      if (Date.now() - (this.backedUp.get(id) ?? 0) < BACKUP_EVERY_MS) return;
      this.backedUp.set(id, Date.now());
      saveFile(`${target}.bak`, text);
    });
  }

  /** The team can go on working without a disk. Whatever is saved next has everything again. */
  private trySaving(save: () => void): void {
    try {
      save();
      if (this.failing) console.error("  Saving works again.");
      this.failing = false;
    } catch (err) {
      if (!this.failing) console.error(`  Couldn't save the project (${err instanceof Error ? err.message : String(err)}). Is the disk full? Keep this window open: it goes on without saving.`);
      this.failing = true;
    }
  }

  private appendMessageToDisk(roomId: string, message: Message): void {
    if (!this.dataDir) return;
    const dir = this.roomDir(roomId);
    this.trySaving(() => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(dir, "messages.jsonl"), `${JSON.stringify(message)}\n`, { encoding: "utf8", mode: 0o600 });
    });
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
      inviteToken: generateToken(),
      watchToken: generateToken(),
      createdAt: now,
      updatedAt: now
    };

    const record: InMemoryRoomRecord = {
      room,
      members: [],
      requests: [],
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

  has(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  getRoom(roomId: string): Room {
    return this.requireRecord(roomId).room;
  }

  listRooms(): Room[] {
    return [...this.rooms.values()]
      .map((r) => r.room)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Works out who a token belongs to, or null if it opens nothing. */
  resolveAccess(roomId: string, token: string | undefined): Access | null {
    const { room, members, requests } = this.requireRecord(roomId);
    if (!token) return null;
    if (sameText(room.joinToken, token)) return { role: "owner" };
    if (sameText(room.inviteToken, token)) return { role: "invited" };
    if (sameText(room.watchToken, token)) return { role: "watcher" };
    const hash = hashKey(token);
    const member = members.find((m) => sameText(m.keyHash, hash));
    if (member) return { role: "member", member: { id: member.id, name: member.name } };
    const request = requests.find((r) => sameText(r.keyHash, hash));
    if (!request) return null;
    request.seenAt = Date.now();
    const { id, name, requestedAt } = request;
    return { role: request.declined ? "declined" : "pending", request: { id, name, requestedAt } };
  }

  /** Someone with the invite asks to be let in. The key starts working once the owner agrees. */
  requestAccess(roomId: string, rawName: unknown): { key: string; request: AccessRequest } {
    const record = this.requireRecord(roomId);
    const name = typeof rawName === "string" ? cleanLine(rawName).slice(0, 40).trim() : "";
    if (!name) throw new StoreError(400, "Say who you are, so the host knows who to let in.");
    this.dropStaleRequests(roomId);
    if (record.requests.filter((r) => !r.declined).length >= MAX_REQUESTS) {
      throw new StoreError(429, "Too many people are waiting to be let in. Try again in a minute.");
    }
    const key = generateToken();
    const request = { id: generateId("mb", 5), name, requestedAt: nowIso() };
    record.requests.push({ ...request, keyHash: hashKey(key), seenAt: Date.now() });
    return { key, request };
  }

  /** Only whoever let this person in can answer this. The key itself isn't in it. */
  proveKey(roomId: string, who: string, text: string): string | null {
    const member = this.requireRecord(roomId).members.find((m) => sameText(hashKey(m.keyHash), who));
    return member ? keyProof(member.keyHash, text) : null;
  }

  dropStaleRequests(roomId: string): boolean {
    const record = this.requireRecord(roomId);
    const before = record.requests.length;
    record.requests = record.requests.filter((r) => Date.now() - r.seenAt < REQUEST_TTL_MS);
    return record.requests.length !== before;
  }

  getRequests(roomId: string): AccessRequest[] {
    return this.requireRecord(roomId)
      .requests.filter((r) => !r.declined)
      .map(({ id, name, requestedAt }) => ({ id, name, requestedAt }));
  }

  getMembers(roomId: string): Member[] {
    return this.requireRecord(roomId).members.map(({ id, name }) => ({ id, name }));
  }

  answerRequest(roomId: string, requestId: string, allow: boolean): Member | null {
    const record = this.requireRecord(roomId);
    const request = record.requests.find((r) => r.id === requestId && !r.declined);
    if (!request) throw new StoreError(404, "They stopped waiting. They can ask again.");
    if (!allow) {
      request.declined = true;
      return null;
    }
    record.requests = record.requests.filter((r) => r !== request);
    const member = { id: request.id, name: this.freeName(record, request.name), keyHash: request.keyHash };
    record.members.push(member);
    this.persistState(record);
    return { id: member.id, name: member.name };
  }

  /** Two people called Sam become "Sam" and "Sam 2". */
  private freeName(record: InMemoryRoomRecord, name: string): string {
    const taken = new Set(
      [...record.members.map((m) => m.name), ...record.participants.flatMap((p) => [p.name, p.ownerName ?? ""])].map((n) =>
        n.toLowerCase()
      )
    );
    let free = name;
    for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name} ${n}`;
    return free;
  }

  /** Takes away someone's key and everything they had open. Finished work stays on record. */
  removeMember(roomId: string, memberId: string): { member: Member; participants: Participant[]; tasks: TaskItem[] } {
    const record = this.requireRecord(roomId);
    const member = record.members.find((m) => m.id === memberId);
    if (!member) throw new StoreError(404, "That person isn't part of the project any more.");
    record.members = record.members.filter((m) => m !== member);
    const participants = record.participants.filter((p) => p.memberId === memberId);
    const gone = new Set(participants.map((p) => p.id));
    record.participants = record.participants.filter((p) => !gone.has(p.id));
    record.claims = record.claims.filter((c) => !gone.has(c.ownerId));
    record.tabs = record.tabs.filter((t) => !gone.has(t.ownerId));
    const tasks = record.tasks.filter((t) => t.status !== "done" && gone.has(t.assigneeId ?? ""));
    for (const task of tasks) Object.assign(task, { status: "todo", assigneeId: undefined, assigneeName: undefined });
    if (gone.has(record.room.leadParticipantId ?? "")) record.room.leadParticipantId = null;
    if (gone.has(record.activeTurn?.participantId ?? "")) record.activeTurn = null;
    record.room.updatedAt = nowIso();
    this.persistState(record);
    return { member: { id: member.id, name: member.name }, participants, tasks };
  }

  /** Links sent out so far stop working. People who are already in stay in. */
  resetLinks(roomId: string): Room {
    const record = this.requireRecord(roomId);
    record.room.inviteToken = generateToken();
    record.room.watchToken = generateToken();
    record.requests = [];
    this.persistState(record);
    return record.room;
  }

  /** Over for everyone. What was written stays on the host's disk, but no key or link opens it any more. */
  closeRoom(roomId: string): void {
    const record = this.requireRecord(roomId);
    record.members = [];
    record.claims = [];
    record.activeTurn = null;
    Object.assign(record.room, { status: "closed", folder: "", leadParticipantId: null, updatedAt: nowIso() });
    for (const p of record.participants) Object.assign(p, { status: "offline", lane: undefined, leads: undefined, asks: undefined });
    this.resetLinks(roomId);
  }

  setFolder(roomId: string, folder: string): void {
    const record = this.requireRecord(roomId);
    record.room.folder = folder;
    this.persistState(record);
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
      room.rules = patch.rules.trim() || defaultRules(patch.mode ?? room.mode, room.turnPolicy);
    }
    if (patch.mode !== undefined) {
      if (patch.mode !== "plan" && patch.mode !== "code") {
        throw new StoreError(400, `Invalid mode: ${String(patch.mode)}`);
      }
      // Built-in rules say whether files may be edited, so they follow the mode. Custom rules stay.
      if (patch.rules === undefined && room.rules === defaultRules(room.mode, room.turnPolicy)) {
        room.rules = defaultRules(patch.mode, room.turnPolicy);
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

  /** Everyone can only be themselves: `member` ties what joins to their key, and nobody's is the host's. */
  joinParticipant(
    roomId: string,
    input: JoinRoomRequest,
    member?: Member
  ): { participant: Participant; rejoined: boolean } {
    const record = this.requireRecord(roomId);
    if (record.room.status === "closed") {
      throw new StoreError(409, "Cannot join a closed room.");
    }

    const name = (member && input.kind === "human" ? member.name : (input.name ?? "")).trim().slice(0, 80);
    if (!name) {
      throw new StoreError(400, "Participant name is required.");
    }
    const ownerName = member && input.kind === "agent" ? member.name : input.ownerName?.trim();
    if (input.kind !== "agent" && input.kind !== "human") {
      throw new StoreError(400, `Invalid participant kind: ${String(input.kind)}`);
    }

    const now = nowIso();
    const existingById = input.participantId
      ? record.participants.find((p) => p.id === input.participantId && p.memberId === member?.id)
      : undefined;

    // Coming back under someone else's name would make two of them.
    if (existingById && record.participants.some((p) => p !== existingById && p.name.toLowerCase() === name.toLowerCase())) {
      throw new StoreError(409, `Someone else here is called ${name}.`);
    }

    const existing =
      existingById ?? record.participants.find((p) => p.name.toLowerCase() === name.toLowerCase());
    // The same person in a second browser is still the same person.
    const samePerson = existing?.kind === "human" && input.kind === "human" && existing.memberId === member?.id;
    if (existing && !existingById && !samePerson) {
      // What its owner agreed to and its chats belong to that person, also while they're away.
      if (existing.memberId !== member?.id) throw new StoreError(409, `Someone else here is called ${name}.`);
      if (existing.status !== "offline") throw new StoreError(409, `Participant name already active in room: ${name}`);
    }

    if (existing) {
      Object.assign(existing, {
        name,
        kind: input.kind,
        memberId: member?.id,
        role: input.role ?? existing.role,
        ownerName: ownerName ?? existing.ownerName,
        t3Theme: sanitizeT3Theme(input.t3Theme) ?? existing.t3Theme,
        machine: input.machine ?? existing.machine,
        provider: input.provider ?? existing.provider,
        model: text(input.model) ?? existing.model,
        threadId: input.threadId ?? existing.threadId,
        worktree: input.worktree ?? existing.worktree,
        branch: input.branch ?? existing.branch,
        status: "online",
        activity: undefined,
        lastSeenAt: now
      });
      record.room.updatedAt = now;
      this.persistState(record);
      return { participant: existing, rejoined: true };
    }

    const participant: Participant = {
      id: generateId("pt", 5),
      roomId,
      name,
      kind: input.kind,
      role: input.role?.trim() || undefined,
      ownerName: ownerName || undefined,
      memberId: member?.id,
      t3Theme: sanitizeT3Theme(input.t3Theme),
      machine: input.machine?.trim() || "unknown",
      provider: input.provider?.trim() || undefined,
      model: text(input.model),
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
    if (patch.status !== undefined && !["online", "thinking", "done", "offline"].includes(patch.status)) {
      throw new StoreError(400, `Invalid status: ${patch.status}`);
    }
    const before = lastingPart(participant);
    // Someone may check in once more before they hear that it's over.
    if (patch.status !== undefined && record.room.status === "closed") patch = { ...patch, status: "offline" };
    if (patch.status !== undefined) {
      if (patch.status !== "thinking") {
        participant.activity = undefined;
      } else if (participant.status !== "thinking") {
        participant.activity = undefined;
        mergeActivity(participant);
      }
      participant.status = patch.status;
    }
    if (patch.activity && participant.status === "thinking") {
      mergeActivity(participant, patch.activity);
    }
    participant.threadUrl = threadLink(patch.threadUrl) ?? participant.threadUrl;
    const using = sanitizeModel(patch);
    if (using) Object.assign(participant, using);
    if (Array.isArray(patch.models)) {
      participant.models = patch.models.map(sanitizeModel).filter((m) => m !== undefined).slice(0, 12);
    }
    if (patch.threadId !== undefined) {
      if (patch.threadId !== participant.threadId && patch.threadUrl === undefined) participant.threadUrl = undefined;
      participant.threadId = patch.threadId;
    }
    if (patch.role !== undefined) {
      participant.role = patch.role.trim() || undefined;
    }
    if (patch.ownerName !== undefined) {
      participant.ownerName = patch.ownerName.trim() || undefined;
    }
    if (patch.t3Theme !== undefined) {
      participant.t3Theme = sanitizeT3Theme(patch.t3Theme) ?? participant.t3Theme;
    }
    participant.lastSeenAt = nowIso();
    record.room.updatedAt = participant.lastSeenAt;
    if (lastingPart(participant) === before) this.persistPresence(record);
    else this.persistState(record);
    return participant;
  }

  /** Puts something to an AI's owner. Returns the AI if that is new. */
  addAsk(roomId: string, agentId: string, ask: Omit<OwnerAsk, "id" | "createdAt">): Participant | null {
    const record = this.requireRecord(roomId);
    const agent = record.participants.find((p) => p.id === agentId);
    if (!agent) throw new StoreError(404, `Participant not found: ${agentId}`);
    const text = clipText(ask.text.trim());
    const asks = agent.asks ?? [];
    // News adds up to one question; anything else is asked once.
    const addsUp = ask.kind === "news" || ask.kind === "lead";
    const same = asks.find((a) => a.kind === ask.kind && (addsUp || (a.text === text && a.taskId === ask.taskId && (a.taskId || a.from === ask.from))));
    if (same && (!addsUp || same.text.includes(text))) return null;
    const next: OwnerAsk = {
      ...ask,
      id: generateId("ask", 5),
      text: same ? clipText(`${same.text} ${text}`) : text,
      from: same && !same.from.split(", ").includes(ask.from) ? `${same.from}, ${ask.from}` : ask.from,
      createdAt: nowIso()
    };
    // There is one lane to say yes or no to: the latest.
    const kept = [...asks.filter((a) => a !== same && !(ask.kind === "lane" && a.kind === "lane")), next];
    // A yes to these settles the rest, so they come first. Only old messages are ever dropped, never a task.
    const first = (a: OwnerAsk) => Number(a.kind === "lane" || a.kind === "lead");
    kept.sort((a, b) => first(b) - first(a));
    while (kept.length > 30) {
      const at = kept.findIndex((a) => a.kind === "message");
      if (at < 0) break;
      kept.splice(at, 1);
    }
    agent.asks = kept;
    this.persistState(record);
    return agent;
  }

  /** Takes back what an AI's owner was asked. Returns the AIs it changed. */
  dropAsks(roomId: string, which: (ask: OwnerAsk, agent: Participant) => boolean): Participant[] {
    const record = this.requireRecord(roomId);
    const changed = record.participants.filter((p) => p.asks?.some((a) => which(a, p)));
    for (const agent of changed) {
      const left = agent.asks!.filter((a) => !which(a, agent));
      agent.asks = left.length > 0 ? left : undefined;
    }
    if (changed.length > 0) this.persistState(record);
    return changed;
  }

  /** The AI whose lane these places are in, other than this one's. */
  laneOf(roomId: string, folders: string[], exceptId?: string): { agent: Participant; folder: string } | undefined {
    for (const agent of this.requireRecord(roomId).participants) {
      if (agent.id === exceptId) continue;
      const folder = agent.lane?.folders.find((theirs) => folders.some((f) => sameArea(theirs, f)));
      if (folder !== undefined) return { agent, folder };
    }
    return undefined;
  }

  /** What an AI's owner agreed to for good. Fields that aren't named stay as they are. */
  setStanding(roomId: string, agentId: string, patch: { lane?: Lane | null; leads?: boolean; asksEachTime?: boolean }): Participant {
    const record = this.requireRecord(roomId);
    const agent = record.participants.find((p) => p.id === agentId && p.kind === "agent");
    if (!agent) throw new StoreError(404, "That AI isn't part of the project any more.");
    if (patch.lane) {
      const taken = this.laneOf(roomId, patch.lane.folders, agentId);
      if (taken) throw new StoreError(409, `"${taken.folder}" is in ${taken.agent.name}'s lane (${taken.agent.lane!.name}).`);
    }
    if (patch.lane !== undefined) agent.lane = patch.lane ?? undefined;
    if (patch.leads !== undefined) agent.leads = patch.leads || undefined;
    if (patch.asksEachTime !== undefined) agent.asksEachTime = patch.asksEachTime || undefined;
    record.room.updatedAt = nowIso();
    this.persistState(record);
    return agent;
  }

  setChanges(roomId: string, participantId: string, changes: ChangesSummary | null): Participant {
    const record = this.requireRecord(roomId);
    const participant = record.participants.find((p) => p.id === participantId);
    if (!participant) throw new StoreError(404, `Participant not found: ${participantId}`);
    participant.changes = sanitizeChanges(changes);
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
    participant.activity = undefined;
    participant.chattingSince = undefined;
    for (const tab of record.tabs) {
      if (tab.agentId === participantId) tab.activity = undefined;
    }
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
    const text = (input.text ?? "").trim();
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
    const { messages } = this.requireRecord(roomId);
    const { afterSeq = 0, limit = 0 } = opts ?? {};
    // They are in order, so only what is asked for is copied.
    const from = afterSeq > 0 ? messages.findLastIndex((m) => m.seq <= afterSeq) + 1 : 0;
    return messages.slice(limit > 0 ? Math.max(from, messages.length - limit) : from);
  }

  addClaim(roomId: string, input: CreateClaimRequest): Claim {
    const record = this.requireRecord(roomId);
    const owner = record.participants.find((p) => p.id === input.participantId);
    if (!owner) {
      throw new StoreError(404, `Participant not found: ${input.participantId}`);
    }
    const target = (input.target ?? "").trim();
    if (!target) {
      throw new StoreError(400, "Claim target is required.");
    }
    const mine = record.claims.find((c) => c.ownerId === owner.id && c.target.toLowerCase() === target.toLowerCase());
    if (mine) return mine;
    // A lane is its AI's for as long as it has it, also while it's away.
    const lane = this.laneOf(roomId, [target], owner.id);
    if (lane) throw new StoreError(409, `"${target}" is in ${lane.agent.name}'s lane (${lane.agent.lane!.name}).`);
    // Someone who left can't be asked, so what they had is free again.
    const isAway = (id: string) => (record.participants.find((p) => p.id === id)?.status ?? "offline") === "offline";
    record.claims = record.claims.filter((c) => c.ownerId === owner.id || !sameArea(c.target, target) || !isAway(c.ownerId));
    const conflict = record.claims.find((c) => c.ownerId !== owner.id && sameArea(c.target, target));
    if (conflict) {
      const place = conflict.target === target ? "" : ` ("${conflict.target}")`;
      throw new StoreError(409, `"${target}" is already taken by ${conflict.ownerName}${place}.`);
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
    const title = (input.title ?? "").trim();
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

    // Leads often repeat an assignment they already made; keep one copy.
    const repeat = record.tasks.find(
      (t) =>
        t.status !== "done" && t.title.toLowerCase() === title.toLowerCase() && t.assigneeId === assignee?.id
    );
    if (repeat) return repeat;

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

  /** AIs often name a task by its title only, or by part of it. One that's still open is meant first. */
  findTask(roomId: string, taskIdOrTitle: string): TaskItem {
    const { tasks } = this.requireRecord(roomId);
    const key = taskIdOrTitle.trim().toLowerCase();
    const task =
      tasks.find((t) => t.id === taskIdOrTitle) ??
      [...tasks]
        .sort((a, b) => Number(a.status === "done") - Number(b.status === "done"))
        .map((t) => ({ t, title: t.title.toLowerCase() }))
        .flatMap(({ t, title }) => [
          ...(title === key ? [{ t, rank: 0 }] : []),
          ...(headline(t.title).toLowerCase() === key ? [{ t, rank: 1 }] : []),
          ...(key.length > 2 && title.includes(key) ? [{ t, rank: 2 }] : [])
        ])
        .sort((a, b) => a.rank - b.rank)[0]?.t;

    if (!task) throw new StoreError(404, `Task not found: ${taskIdOrTitle}`);
    return task;
  }

  updateTask(roomId: string, taskIdOrTitle: string, patch: UpdateTaskRequest): TaskItem {
    const record = this.requireRecord(roomId);
    const task = this.findTask(roomId, taskIdOrTitle);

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

  deleteTask(roomId: string, taskId: string): TaskItem {
    const record = this.requireRecord(roomId);
    const idx = record.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) throw new StoreError(404, `Task not found: ${taskId}`);
    const [removed] = record.tasks.splice(idx, 1);
    record.room.updatedAt = nowIso();
    this.persistState(record);
    return removed!;
  }

  /** Tasks this AI still has to do, in the order they were given. */
  openTasksFor(roomId: string, agent: Participant): TaskItem[] {
    const name = agent.name.toLowerCase();
    return this.requireRecord(roomId).tasks.filter(
      (t) => t.status !== "done" && (t.assigneeId === agent.id || t.assigneeName?.toLowerCase() === name)
    );
  }

  getTab(roomId: string, tabId: string): ChatTab {
    const record = this.requireRecord(roomId);
    const tab = record.tabs.find((t) => t.id === tabId);
    if (!tab) throw new StoreError(404, `Tab not found: ${tabId}`);
    return tab;
  }

  /** The AIs on this person's own computer. */
  ownAgents(roomId: string, person: Participant): Participant[] {
    return this.requireRecord(roomId).participants.filter((p) => p.kind === "agent" && sameOwner(person, p));
  }

  /** Whose chat this is and who answers it: the only people who may read it. `undefined` is the owner. */
  tabAudience(roomId: string, tab: ChatTab): Array<string | undefined> {
    const { participants } = this.requireRecord(roomId);
    return [tab.ownerId, tab.agentId]
      .map((id) => participants.find((p) => p.id === id))
      .filter((p) => p !== undefined)
      .map((p) => p.memberId);
  }

  /** Notes that an AI is answering in some chat, without saying which. Returns the AI if that changed. */
  syncChatting(roomId: string, agentId: string | undefined): Participant | null {
    const record = this.requireRecord(roomId);
    const agent = record.participants.find((p) => p.id === agentId);
    if (!agent) return null;
    const [since] = record.tabs.flatMap((t) => (t.agentId === agentId && t.activity ? [t.activity.startedAt] : [])).sort();
    if (agent.chattingSince === since) return null;
    agent.chattingSince = since;
    return agent;
  }

  createTab(roomId: string, input: CreateTabRequest): ChatTab {
    const record = this.requireRecord(roomId);
    const owner = record.participants.find((p) => p.id === input.ownerId);
    if (!owner) {
      throw new StoreError(404, `Owner participant not found: ${input.ownerId}`);
    }

    const own = this.ownAgents(roomId, owner);
    const agent = own.find((p) => p.id === input.agentId) ?? own.find((p) => p.status !== "offline") ?? own[0];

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
      // Like T3 Code, a new chat starts with the model used last.
      model: record.tabs.findLast((t) => t.ownerId === owner.id && t.agentId === agent?.id && t.model)?.model,
      messages: [],
      createdAt: now,
      updatedAt: now
    };

    record.tabs.push(tab);
    record.room.updatedAt = now;
    this.persistState(record);
    return tab;
  }

  updateTab(roomId: string, tabId: string, patch: UpdateTabRequest): ChatTab {
    const tab = this.getTab(roomId, tabId);
    const before = lastingPartOfTab(tab);
    if (patch.title !== undefined) {
      const title = patch.title.trim().slice(0, 120);
      if (!title) throw new StoreError(400, "A chat needs a name.");
      tab.title = title;
    }
    if (patch.model !== undefined) {
      const model = sanitizeModel(patch.model);
      if (!model) throw new StoreError(400, "That is not a valid model.");
      tab.model = model;
    }
    if (patch.threadId !== undefined) tab.threadId = patch.threadId;
    tab.threadUrl = threadLink(patch.threadUrl) ?? tab.threadUrl;
    if (patch.activity) mergeActivity(tab, patch.activity);
    if (lastingPartOfTab(tab) !== before) this.persistState(this.requireRecord(roomId));
    return tab;
  }

  /** Another AI answers this chat from now on. Its thread lives on another machine, so it starts afresh. */
  rebindTab(roomId: string, tabId: string, agent: Participant): ChatTab {
    const tab = this.getTab(roomId, tabId);
    Object.assign(tab, {
      agentId: agent.id,
      agentName: agent.name,
      threadId: undefined,
      threadUrl: undefined,
      model: undefined,
      activity: undefined
    });
    this.persistState(this.requireRecord(roomId));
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
    const text = (input.text ?? "").trim();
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
    if (input.senderKind === "agent") tab.activity = undefined;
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
