export type RoomMode = "plan" | "code";
export type TurnPolicy = "mention-or-broadcast" | "round-robin" | "free";
export type RoomStatus = "open" | "paused" | "closed";
export type ParticipantKind = "agent" | "human";
export type ParticipantStatus = "online" | "thinking" | "done" | "offline";
export type MessageKind = "chat" | "system" | "consensus";

export interface Room {
  id: string;
  name: string;
  task: string;
  rules: string;
  mode: RoomMode;
  turnPolicy: TurnPolicy;
  maxTurns: number;
  turnCount: number;
  status: RoomStatus;
  joinToken: string;
  createdAt: string;
  updatedAt: string;
}

export type PublicRoom = Omit<Room, "joinToken">;

export interface Participant {
  id: string;
  roomId: string;
  name: string;
  kind: ParticipantKind;
  role?: string;
  machine: string;
  provider?: string;
  model?: string;
  threadId?: string;
  worktree?: string;
  branch?: string;
  status: ParticipantStatus;
  joinedAt: string;
  lastSeenAt: string;
}

export interface MessageMetadata {
  done?: boolean;
  threadId?: string;
  latencyMs?: number;
  claims?: string[];
  releases?: string[];
}

export interface Message {
  seq: number;
  id: string;
  roomId: string;
  senderId: string;
  senderName: string;
  senderKind: ParticipantKind | "system";
  senderMachine?: string;
  kind: MessageKind;
  text: string;
  mentions: string[];
  metadata?: MessageMetadata;
  createdAt: string;
}

export interface Claim {
  id: string;
  roomId: string;
  target: string;
  ownerId: string;
  ownerName: string;
  note?: string;
  createdAt: string;
}

export interface TurnAssignment {
  id: string;
  roomId: string;
  participantId: string;
  participantName: string;
  triggeredBySeq: number;
  reason: string;
  assignedAt: string;
}

export interface RoomSnapshot {
  room: PublicRoom;
  participants: Participant[];
  claims: Claim[];
  messages: Message[];
  activeTurn: TurnAssignment | null;
}

export type RoomEventType =
  | "room.updated"
  | "participant.joined"
  | "participant.updated"
  | "participant.left"
  | "message.created"
  | "claim.created"
  | "claim.released"
  | "turn.assigned";

export interface RoomEvent<T = unknown> {
  id: string;
  type: RoomEventType;
  roomId: string;
  timestamp: string;
  data: T;
}

export interface CreateRoomRequest {
  id?: string;
  name?: string;
  task: string;
  rules?: string;
  mode?: RoomMode;
  turnPolicy?: TurnPolicy;
  maxTurns?: number;
}

export interface CreateRoomResponse {
  room: PublicRoom;
  joinToken: string;
}

export interface UpdateRoomRequest {
  name?: string;
  task?: string;
  rules?: string;
  mode?: RoomMode;
  turnPolicy?: TurnPolicy;
  maxTurns?: number;
  status?: RoomStatus;
}

export interface JoinRoomRequest {
  participantId?: string;
  name: string;
  kind: ParticipantKind;
  role?: string;
  machine?: string;
  provider?: string;
  model?: string;
  threadId?: string;
  worktree?: string;
  branch?: string;
}

export interface JoinRoomResponse {
  participant: Participant;
  snapshot: RoomSnapshot;
}

export interface HeartbeatRequest {
  participantId: string;
  status?: ParticipantStatus;
  threadId?: string;
}

export interface PostMessageRequest {
  senderId: string;
  text: string;
  kind?: MessageKind;
  done?: boolean;
  threadId?: string;
  latencyMs?: number;
}

export interface CreateClaimRequest {
  participantId: string;
  target: string;
  note?: string;
}

export interface TriggerTurnRequest {
  participantId?: string;
  participantName?: string;
  reason?: string;
}

export interface AgentDirectives {
  pass: boolean;
  done: boolean;
  claims: string[];
  releases: string[];
  cleanText: string;
}

export function stripJoinToken(room: Room): PublicRoom {
  const { joinToken: _ignored, ...pub } = room;
  return pub;
}

export function defaultRules(mode: RoomMode): string {
  if (mode === "code") {
    return [
      "You are collaborating in a shared Multiplayer room with other coding agents and possibly humans.",
      "Keep replies concise (under 150 words) and concrete.",
      "Before editing a file or area, claim it on its own line with `[CLAIM: path/or/task]` so teammates avoid conflicts; release it when finished with `[RELEASE: path/or/task]`.",
      "You can direct a message to someone specific with `@Name`.",
      "If you have nothing new to add, reply with only `[PASS]`.",
      "When your part is complete and you agree the team goal is satisfied, include `[DONE]` at the end of your reply."
    ].join(" ");
  }

  return [
    "You are collaborating in a shared Multiplayer room with other coding agents and possibly humans.",
    "Keep replies concise (under 140 words).",
    "Do not edit any files; only discuss, design, and plan.",
    "You can direct a message to someone specific with `@Name`.",
    "If you have nothing new to add, reply with only `[PASS]`.",
    "When you agree on a complete plan and no further questions remain, include `[DONE]` at the end of your reply."
  ].join(" ");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Resolves @mentions in text against known room participants.
 * Supports both simple handles (`@Codex`) and multi-word names (`@Agent A`, `@"Agent A"`).
 */
export function parseMentions(text: string, participants: Participant[]): string[] {
  const matched = new Set<string>();
  // Sort longest name first so "@Agent A" matches before "@Agent".
  const sorted = [...participants].sort((a, b) => b.name.length - a.name.length);

  for (const p of sorted) {
    const escaped = escapeRegExp(p.name);
    const pattern = new RegExp(
      `(?:^|[\\s(\\[{"'])@(?:["']${escaped}["']|${escaped})(?=$|[\\s.,:;!?\\)\\]}"'])`,
      "i"
    );
    if (pattern.test(text)) {
      matched.add(p.name);
    }
  }

  // Also capture slug-style @mentions (e.g., @agent-a -> Agent A)
  const slugRe = /(?:^|[\s(\[{"'])@([a-zA-Z0-9._-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = slugRe.exec(text)) !== null) {
    const raw = m[1];
    if (!raw) continue;
    const normalized = raw.toLowerCase().replace(/[-_]+/g, " ");
    const hit = participants.find(
      (p) =>
        p.name.toLowerCase() === raw.toLowerCase() ||
        p.name.toLowerCase() === normalized ||
        p.name.toLowerCase().replace(/\s+/g, "-") === raw.toLowerCase()
    );
    if (hit) {
      matched.add(hit.name);
    }
  }

  return [...matched];
}

/**
 * Extracts protocol control tags from an agent reply:
 * - [PASS]
 * - [DONE]
 * - [CLAIM: <target>]
 * - [RELEASE: <target>]
 */
export function parseAgentDirectives(rawText: string): AgentDirectives {
  const claims: string[] = [];
  const releases: string[] = [];
  let done = false;

  let text = rawText.trim();

  if (/^\[PASS\]$/i.test(text)) {
    return { pass: true, done: false, claims: [], releases: [], cleanText: "" };
  }

  text = text.replace(/\[CLAIM:\s*([^\]]+)\]/gi, (_full, target: string) => {
    const trimmed = target.trim();
    if (trimmed) claims.push(trimmed);
    return "";
  });

  text = text.replace(/\[RELEASE:\s*([^\]]+)\]/gi, (_full, target: string) => {
    const trimmed = target.trim();
    if (trimmed) releases.push(trimmed);
    return "";
  });

  if (/\[DONE\]/i.test(text)) {
    done = true;
    text = text.replace(/\[DONE\]/gi, "");
  }

  // Collapse excessive blank lines left by stripped directive tags
  const cleanText = text.replace(/\n{3,}/g, "\n\n").trim();

  return {
    pass: false,
    done,
    claims,
    releases,
    cleanText
  };
}
