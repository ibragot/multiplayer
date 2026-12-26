import {
  AccessInfo,
  ChatTab,
  ChatTabMessage,
  Claim,
  CreateClaimRequest,
  CreateRoomRequest,
  CreateRoomResponse,
  CreateTabRequest,
  CreateTaskRequest,
  HeartbeatRequest,
  JoinRoomRequest,
  JoinRoomResponse,
  EventsResponse,
  Message,
  Participant,
  PostMessageRequest,
  PostTabMessageRequest,
  PublicRoom,
  RoomEvent,
  RoomSnapshot,
  TabTurnAssignment,
  TaskItem,
  TriggerTurnRequest,
  TurnAssignment,
  UpdateParticipantRequest,
  PutChangesRequest,
  UpdateRoomRequest,
  UpdateTabRequest,
  UpdateTaskRequest,
  GiveLaneRequest,
  Standing
} from "./protocol.js";

export class ClientError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "ClientError";
    this.statusCode = statusCode;
  }
}

/** Longer than any answer takes. Without it, a request on a connection that went quiet would wait for minutes. */
const REQUEST_TIMEOUT_MS = 90_000;

export const NOT_REACHABLE = "The project isn't reachable. Is your teammate still running it?";
const NOT_THROUGH = "Something on this network is in the way. If the Wi-Fi has a sign-in page, open it in your browser first.";

export interface RoomClientOptions {
  serverUrl: string;
  token?: string;
}

export interface EventSubscription {
  ready: Promise<void>;
  close(): void;
}

export interface SubscribeOptions {
  /** Counts as online for as long as this keeps listening. */
  participantId?: string;
  /** Replay everything after this event first (see `JoinRoomResponse.lastEventId`). */
  lastEventId?: string;
  reconnect?: boolean;
  onOpen?: () => void;
  /** Too much was missed to replay it: fetch a fresh snapshot. */
  onReset?: () => void | Promise<void>;
  onError?: (err: Error) => void;
}

/**
 * Tries until it gets through, or until the project itself says no. What it sends must be fine to
 * arrive twice, because an answer can get lost as well.
 */
export async function getThrough<T>(
  send: () => Promise<T>,
  { forMs, stopped, onRetry }: { forMs: number; stopped?: () => boolean; onRetry?: (err: unknown) => void }
): Promise<T> {
  const giveUpAt = Date.now() + forMs;
  for (let waitMs = 500; ; waitMs = Math.min(waitMs * 2, 5000)) {
    try {
      return await send();
    } catch (err) {
      const refused = err instanceof ClientError && err.statusCode < 500;
      if (refused || stopped?.() || Date.now() + waitMs > giveUpAt) throw err;
      onRetry?.(err);
    }
    await new Promise((r) => setTimeout(r, waitMs));
    if (stopped?.()) throw new Error("stopped before it got through");
  }
}

export class RoomClient {
  readonly serverUrl: string;
  private token?: string;
  /** How far this computer's clock is ahead of the host's. */
  private skewMs = 0;

  constructor(options: RoomClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/+$/, "");
    this.token = options.token;
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  withToken(token: string): RoomClient {
    return new RoomClient({ serverUrl: this.serverUrl, token });
  }

  /** What time it is for the host, whose clock is on everything in the project. */
  now(): number {
    return Date.now() - this.skewMs;
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
    const res = await fetch(`${this.serverUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // A page from something in between: Cloudflare without a tunnel, a Wi-Fi's sign-in page, a school's filter.
        // The project itself said nothing, so whatever the status, it's worth another try.
        throw new ClientError(502, res.ok ? NOT_THROUGH : NOT_REACHABLE);
      }
    }

    if (!res.ok) {
      const errMsg =
        typeof parsed === "object" && parsed !== null && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `HTTP ${res.status}`;
      throw new ClientError(res.status, errMsg);
    }

    return parsed as T;
  }

  async health(): Promise<{ status: string; version: string; uptimeSeconds: number; roomCount: number }> {
    return this.request("GET", "/health");
  }

  async createRoom(input: CreateRoomRequest): Promise<CreateRoomResponse> {
    return this.request("POST", "/rooms", input);
  }

  async listRooms(): Promise<Array<PublicRoom & { participantCount: number }>> {
    const res = await this.request<{ rooms: Array<PublicRoom & { participantCount: number }> }>(
      "GET",
      "/rooms"
    );
    return res.rooms;
  }

  async getSnapshot(roomId: string, opts?: { afterSeq?: number; limit?: number }): Promise<RoomSnapshot> {
    const params = new URLSearchParams();
    if (opts?.afterSeq !== undefined) params.set("after", String(opts.afterSeq));
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return this.request("GET", `/rooms/${encodeURIComponent(roomId)}${qs ? `?${qs}` : ""}`);
  }

  /** What this client's key can do. */
  async getAccess(roomId: string): Promise<AccessInfo> {
    return this.request("GET", `/rooms/${encodeURIComponent(roomId)}/access`);
  }

  /** Ask to be let in. The key works once the owner agrees. */
  async requestAccess(roomId: string, name: string, onceId?: string): Promise<{ key: string; name: string }> {
    return this.request("POST", `/rooms/${encodeURIComponent(roomId)}/access`, { name, onceId });
  }

  /** Has the server show that it knows a key, so the key itself only goes where it came from. */
  async proveKey(roomId: string, who: string, nonce: string): Promise<string> {
    return (await this.request<{ proof: string }>("POST", `/rooms/${encodeURIComponent(roomId)}/access/proof`, { who, nonce })).proof;
  }

  async answerRequest(roomId: string, requestId: string, allow: boolean): Promise<void> {
    await this.request("POST", `/rooms/${encodeURIComponent(roomId)}/access/${encodeURIComponent(requestId)}`, { allow });
  }

  async removeMember(roomId: string, memberId: string): Promise<AccessInfo> {
    return this.request("DELETE", `/rooms/${encodeURIComponent(roomId)}/access/${encodeURIComponent(memberId)}`);
  }

  /** Gives up this person's own key. Their AI, its lane and its unfinished tasks go with it. */
  async leaveTeam(roomId: string, signal?: AbortSignal): Promise<void> {
    await this.request("DELETE", `/rooms/${encodeURIComponent(roomId)}/access/me`, undefined, signal);
  }

  /** Replaces the invite and watch links. */
  async resetLinks(roomId: string): Promise<AccessInfo> {
    return this.request("DELETE", `/rooms/${encodeURIComponent(roomId)}/access/links`);
  }

  async updateRoom(roomId: string, patch: UpdateRoomRequest): Promise<PublicRoom> {
    const res = await this.request<{ room: PublicRoom }>(
      "PATCH",
      `/rooms/${encodeURIComponent(roomId)}`,
      patch
    );
    return res.room;
  }

  async joinRoom(roomId: string, input: JoinRoomRequest): Promise<JoinRoomResponse> {
    return this.request("POST", `/rooms/${encodeURIComponent(roomId)}/join`, input);
  }

  async leaveRoom(roomId: string, participantId: string): Promise<Participant> {
    const res = await this.request<{ participant: Participant }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/leave`,
      { participantId }
    );
    return res.participant;
  }

  async heartbeat(roomId: string, input: HeartbeatRequest): Promise<Participant> {
    const res = await this.request<{ participant: Participant }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/heartbeat`,
      input
    );
    return res.participant;
  }

  async getMessages(roomId: string, opts?: { afterSeq?: number; limit?: number }): Promise<Message[]> {
    const params = new URLSearchParams();
    if (opts?.afterSeq !== undefined) params.set("after", String(opts.afterSeq));
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    const res = await this.request<{ messages: Message[] }>(
      "GET",
      `/rooms/${encodeURIComponent(roomId)}/messages${qs ? `?${qs}` : ""}`
    );
    return res.messages;
  }

  async postMessage(
    roomId: string,
    input: PostMessageRequest
  ): Promise<{ message: Message; assignedTurns: TurnAssignment[] }> {
    return this.request("POST", `/rooms/${encodeURIComponent(roomId)}/messages`, input);
  }

  async passTurn(
    roomId: string,
    participantId: string,
    seq?: number,
    reason?: string
  ): Promise<{ nextTurn: TurnAssignment | null }> {
    return this.request("POST", `/rooms/${encodeURIComponent(roomId)}/pass`, {
      participantId,
      seq,
      reason
    });
  }

  /** Null when the AI is someone else's: then its owner is asked first. */
  async triggerTurn(roomId: string, input: TriggerTurnRequest = {}): Promise<TurnAssignment | null> {
    const res = await this.request<{ turn: TurnAssignment | null }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/trigger`,
      input
    );
    return res.turn;
  }

  async createClaim(roomId: string, input: CreateClaimRequest): Promise<Claim> {
    const res = await this.request<{ claim: Claim }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/claims`,
      input
    );
    return res.claim;
  }

  async releaseClaim(roomId: string, claimIdOrTarget: string, participantId?: string): Promise<Claim> {
    const qs = participantId ? `?participantId=${encodeURIComponent(participantId)}` : "";
    const res = await this.request<{ claim: Claim }>(
      "DELETE",
      `/rooms/${encodeURIComponent(roomId)}/claims/${encodeURIComponent(claimIdOrTarget)}${qs}`
    );
    return res.claim;
  }

  async createTask(roomId: string, input: CreateTaskRequest): Promise<TaskItem> {
    const res = await this.request<{ task: TaskItem }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/tasks`,
      input
    );
    return res.task;
  }

  async updateTask(roomId: string, taskIdOrTitle: string, patch: UpdateTaskRequest): Promise<TaskItem> {
    const res = await this.request<{ task: TaskItem }>(
      "PATCH",
      `/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskIdOrTitle)}`,
      patch
    );
    return res.task;
  }

  async setLead(roomId: string, leadParticipantId: string | null): Promise<PublicRoom> {
    return this.updateRoom(roomId, { leadParticipantId });
  }

  async updateParticipant(
    roomId: string,
    participantId: string,
    patch: UpdateParticipantRequest
  ): Promise<Participant> {
    const res = await this.request<{ participant: Participant }>(
      "PATCH",
      `/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(participantId)}`,
      patch
    );
    return res.participant;
  }

  /** Whether your AI may do what someone else wants from it. */
  async answerAsk(roomId: string, agentId: string, askId: string, agree: boolean, standing?: Standing): Promise<void> {
    await this.request("POST", `/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(agentId)}/asks/${encodeURIComponent(askId)}`, { agree, standing });
  }

  /** Gives an AI a lane. `asked` says whether its owner still has to say yes. */
  async giveLane(roomId: string, input: GiveLaneRequest): Promise<{ agent: Participant; asked: boolean }> {
    return this.request("POST", `/rooms/${encodeURIComponent(roomId)}/lanes`, input);
  }

  /** Ends a lane, or leading without being asked. */
  async endLane(roomId: string, agentId: string, by: string, { what = "lane", shipped = "" }: { what?: "lane" | "lead"; shipped?: string } = {}): Promise<Participant> {
    const { agent } = await this.request<{ agent: Participant }>("DELETE", `/rooms/${encodeURIComponent(roomId)}/lanes/${encodeURIComponent(agentId)}?${new URLSearchParams({ by, what, shipped })}`);
    return agent;
  }

  async createTab(roomId: string, input: CreateTabRequest): Promise<ChatTab> {
    const res = await this.request<{ tab: ChatTab }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/tabs`,
      input
    );
    return res.tab;
  }

  async updateTab(roomId: string, tabId: string, patch: UpdateTabRequest): Promise<void> {
    await this.request("PATCH", `/rooms/${encodeURIComponent(roomId)}/tabs/${encodeURIComponent(tabId)}`, patch);
  }

  /** Share what changed in an AI's project folder. */
  async putChanges(roomId: string, participantId: string, body: PutChangesRequest): Promise<void> {
    await this.request("PUT", `/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(participantId)}/changes`, body);
  }

  async deleteTab(roomId: string, tabId: string): Promise<ChatTab> {
    const res = await this.request<{ tab: ChatTab }>(
      "DELETE",
      `/rooms/${encodeURIComponent(roomId)}/tabs/${encodeURIComponent(tabId)}`
    );
    return res.tab;
  }

  async postTabMessage(
    roomId: string,
    tabId: string,
    input: PostTabMessageRequest
  ): Promise<{ message: ChatTabMessage; tabTurn: TabTurnAssignment | null }> {
    return this.request(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/tabs/${encodeURIComponent(tabId)}/messages`,
      input
    );
  }

  /** Listens for what happens in the project, one long request after another. */
  subscribe(
    roomId: string,
    onEvent: (event: RoomEvent) => void,
    opts: SubscribeOptions = {}
  ): EventSubscription {
    const abort = new AbortController();
    let after = opts.lastEventId;
    let backoffMs = 500;
    let connected = false;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Whoever cares awaits it; otherwise onError is enough.
    ready.catch(() => {});

    const opened = () => {
      backoffMs = 500;
      if (connected) return;
      connected = true;
      resolveReady();
      opts.onOpen?.();
    };

    const run = async () => {
      while (!abort.signal.aborted) {
        const query = new URLSearchParams();
        if (opts.participantId) query.set("participant", opts.participantId);
        if (after) query.set("after", after);
        // A first quick answer shows that we're through; from then on the server holds on for news.
        if (!connected) query.set("wait", "0");
        try {
          const news = await this.request<EventsResponse>(
            "GET",
            `/rooms/${encodeURIComponent(roomId)}/events?${query}`,
            undefined,
            AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)])
          );
          if (abort.signal.aborted) return;
          opened();
          after = news.lastEventId;
          this.skewMs = Date.now() - Date.parse(news.now) || 0;
          if (news.reset) await opts.onReset?.();
          for (const event of news.events) onEvent(event);
          continue;
        } catch (err) {
          if (abort.signal.aborted) return;
          const error = err instanceof Error ? err : new Error(String(err));
          connected = false;
          opts.onError?.(error);
          const refused = error instanceof ClientError && [401, 403, 404].includes(error.statusCode);
          if (refused || opts.reconnect === false) return rejectReady(error);
        }
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 5000);
      }
    };
    void run();

    return {
      ready,
      close() {
        abort.abort();
        resolveReady();
      }
    };
  }
}
