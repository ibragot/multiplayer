import {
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
  UpdateRoomRequest,
  UpdateTaskRequest
} from "./protocol.js";

export class ClientError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "ClientError";
    this.statusCode = statusCode;
  }
}

export interface RoomClientOptions {
  serverUrl: string;
  token?: string;
}

export interface EventSubscription {
  ready: Promise<void>;
  close(): void;
}

export interface SubscribeOptions {
  afterSeq?: number;
  reconnect?: boolean;
  onError?: (err: Error) => void;
}

export class RoomClient {
  readonly serverUrl: string;
  private token?: string;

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

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      ...extra
    };
    if (this.token) {
      h["Authorization"] = `Bearer ${this.token}`;
    }
    return h;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers = this.headers(body !== undefined ? { "Content-Type": "application/json" } : {});
    const res = await fetch(`${this.serverUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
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

  async triggerTurn(roomId: string, input: TriggerTurnRequest = {}): Promise<TurnAssignment> {
    const res = await this.request<{ turn: TurnAssignment }>(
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

  async createTab(roomId: string, input: CreateTabRequest): Promise<ChatTab> {
    const res = await this.request<{ tab: ChatTab }>(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/tabs`,
      input
    );
    return res.tab;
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

  subscribe(
    roomId: string,
    onEvent: (event: RoomEvent) => void,
    opts: SubscribeOptions = {}
  ): EventSubscription {
    let closed = false;
    let currentAbort: AbortController | null = null;
    let lastEventId: string | undefined = undefined;
    let backoffMs = 500;
    const reconnect = opts.reconnect ?? true;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let readySettled = false;

    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const settleReady = (err?: Error) => {
      if (readySettled) return;
      readySettled = true;
      if (err) rejectReady(err);
      else resolveReady();
    };

    const run = async () => {
      while (!closed) {
        const abort = new AbortController();
        currentAbort = abort;

        try {
          const params = new URLSearchParams();
          if (!lastEventId && opts.afterSeq !== undefined) {
            params.set("after", String(opts.afterSeq));
          }
          const qs = params.toString();
          const url = `${this.serverUrl}/rooms/${encodeURIComponent(roomId)}/events${qs ? `?${qs}` : ""}`;
          const headers = this.headers({
            Accept: "text/event-stream",
            ...(lastEventId ? { "Last-Event-ID": lastEventId } : {})
          });

          const res = await fetch(url, {
            method: "GET",
            headers,
            signal: abort.signal
          });

          if (!res.ok || !res.body) {
            const errText = await res.text().catch(() => "");
            const err = new ClientError(res.status, errText || `SSE HTTP ${res.status}`);
            // Auth / NotFound errors should not retry forever
            if (res.status === 401 || res.status === 403 || res.status === 404) {
              settleReady(err);
              opts.onError?.(err);
              return;
            }
            throw err;
          }

          backoffMs = 500;
          settleReady();

          const reader = res.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let buffer = "";

          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            // Normalize CRLF -> LF for clean frame splitting
            buffer = buffer.replace(/\r\n/g, "\n");
            let boundary: number;
            while ((boundary = buffer.indexOf("\n\n")) !== -1) {
              const rawFrame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              this.processSseFrame(rawFrame, (ev) => {
                if (ev.id && !ev.id.startsWith("replay-")) {
                  lastEventId = ev.id;
                }
                onEvent(ev);
              });
            }
          }
        } catch (err) {
          if (closed) return;
          const error = err instanceof Error ? err : new Error(String(err));
          if (!reconnect) {
            settleReady(error);
            opts.onError?.(error);
            return;
          }
          opts.onError?.(error);
        }

        if (closed || !reconnect) return;
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 5000);
      }
    };

    void run();

    return {
      ready,
      close() {
        closed = true;
        currentAbort?.abort();
        settleReady();
      }
    };
  }

  private processSseFrame(frame: string, onEvent: (event: RoomEvent) => void): void {
    const lines = frame.split("\n");
    const dataLines: string[] = [];
    let id: string | undefined;

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);

      if (field === "id") {
        id = value;
      } else if (field === "data") {
        dataLines.push(value);
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    try {
      const parsed = JSON.parse(rawData) as RoomEvent;
      if (id && !parsed.id) {
        parsed.id = id;
      }
      onEvent(parsed);
    } catch {
      // Ignore malformed SSE payloads
    }
  }
}
