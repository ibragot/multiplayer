import os from "node:os";
import { EventSubscription, RoomClient } from "./client.js";
import {
  Claim,
  Message,
  Participant,
  PublicRoom,
  RoomEvent,
  T3ThemeInfo,
  TabTurnAssignment,
  TaskItem,
  TurnAssignment,
  parseAgentDirectives
} from "./protocol.js";
import { AgentDriver, T3AgentDriver } from "./t3-driver.js";

export interface AgentWorkerOptions {
  client: RoomClient;
  roomId: string;
  name: string;
  project: string;
  role?: string;
  ownerName?: string;
  autoAcceptLead?: boolean;
  /** Reads the T3 Code colour theme on this machine so the owner's web app can match it. */
  readTheme?: () => T3ThemeInfo | null;
  themePollMs?: number;
  machine?: string;
  provider?: string;
  model?: string;
  modelOptions?: string[];
  worktree?: string;
  branch?: string;
  existingThreadId?: string;
  baseDir?: string;
  titlePrefix?: string;
  driver?: AgentDriver;
  heartbeatMs?: number;
  turnTimeoutMs?: number;
  onLog?: (line: string) => void;
}

export class AgentWorker {
  private readonly opts: AgentWorkerOptions;
  private readonly driver: AgentDriver;
  private readonly machine: string;

  private participant: Participant | null = null;
  private room: PublicRoom | null = null;
  private participants = new Map<string, Participant>();
  private claims = new Map<string, Claim>();
  private tasks = new Map<string, TaskItem>();
  private messages = new Map<number, Message>();

  private threadId: string | undefined;
  private hasSentInitialContext = false;
  private lastDeliveredSeq = 0;

  private subscription: EventSubscription | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private themeTimer: NodeJS.Timeout | null = null;
  private lastTheme = "";
  private turnChain: Promise<void> = Promise.resolve();
  private handledTurnIds = new Set<string>();
  private stopped = false;

  constructor(options: AgentWorkerOptions) {
    this.opts = options;
    this.driver = options.driver ?? new T3AgentDriver();
    this.machine = options.machine ?? os.hostname();
    this.threadId = options.existingThreadId;
  }

  getParticipant(): Participant | null {
    return this.participant;
  }

  getThreadId(): string | undefined {
    return this.threadId;
  }

  private log(msg: string): void {
    this.opts.onLog?.(`[${this.opts.name}] ${msg}`);
  }

  async start(): Promise<Participant> {
    this.stopped = false;

    const theme = this.opts.readTheme?.() ?? null;
    this.lastTheme = JSON.stringify(theme);
    const joined = await this.opts.client.joinRoom(this.opts.roomId, {
      name: this.opts.name,
      kind: "agent",
      role: this.opts.role,
      ownerName: this.opts.ownerName,
      autoAcceptLead: this.opts.autoAcceptLead,
      t3Theme: theme ?? undefined,
      machine: this.machine,
      provider: this.opts.provider,
      model: this.opts.model,
      threadId: this.threadId,
      worktree: this.opts.worktree,
      branch: this.opts.branch
    });

    this.participant = joined.participant;
    this.room = joined.snapshot.room;
    this.participants.clear();
    for (const p of joined.snapshot.participants) {
      this.participants.set(p.id, p);
    }
    this.claims.clear();
    for (const c of joined.snapshot.claims) {
      this.claims.set(c.id, c);
    }
    this.tasks.clear();
    for (const t of joined.snapshot.tasks ?? []) {
      this.tasks.set(t.id, t);
    }
    this.messages.clear();
    for (const m of joined.snapshot.messages) {
      this.messages.set(m.seq, m);
    }

    const latestSeq = joined.snapshot.messages.reduce((max, m) => Math.max(max, m.seq), 0);

    this.subscription = this.opts.client.subscribe(
      this.opts.roomId,
      (ev) => this.handleEvent(ev),
      {
        afterSeq: latestSeq,
        onError: (err) => this.log(`stream error: ${err.message}`)
      }
    );
    await this.subscription.ready;

    const hbMs = this.opts.heartbeatMs ?? 20_000;
    if (hbMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        if (!this.participant || this.stopped) return;
        void this.opts.client
          .heartbeat(this.opts.roomId, {
            participantId: this.participant.id,
            threadId: this.threadId
          })
          .catch(() => {
            // ignore transient heartbeat failures
          });
      }, hbMs);
      this.heartbeatTimer.unref();
    }

    if (this.opts.readTheme) {
      this.themeTimer = setInterval(() => this.syncTheme(), this.opts.themePollMs ?? 5_000);
      this.themeTimer.unref();
    }

    // If reconnecting and our turn is already active, process it
    if (
      joined.snapshot.activeTurn &&
      joined.snapshot.activeTurn.participantId === this.participant.id
    ) {
      this.enqueueTurn(joined.snapshot.activeTurn);
    }

    this.log(`joined room ${this.opts.roomId} as ${this.participant.name} (${this.participant.id})`);
    return this.participant;
  }

  /** Follow theme changes made in T3 Code while the room is open. */
  private syncTheme(): void {
    if (!this.participant || this.stopped) return;
    const theme = this.opts.readTheme?.();
    if (!theme) return;
    const key = JSON.stringify(theme);
    if (key === this.lastTheme) return;
    this.lastTheme = key;
    this.opts.client
      .updateParticipant(this.opts.roomId, this.participant.id, { t3Theme: theme })
      .catch(() => {
        this.lastTheme = ""; // retry on the next tick
      });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.themeTimer) {
      clearInterval(this.themeTimer);
      this.themeTimer = null;
    }

    this.subscription?.close();
    this.subscription = null;

    if (this.participant) {
      try {
        await this.opts.client.leaveRoom(this.opts.roomId, this.participant.id);
      } catch {
        // best-effort leave
      }
    }
  }

  private handleEvent(event: RoomEvent): void {
    if (this.stopped) return;

    switch (event.type) {
      case "room.updated":
        this.room = event.data as PublicRoom;
        break;
      case "participant.joined":
      case "participant.updated":
      case "participant.left": {
        const p = event.data as Participant;
        this.participants.set(p.id, p);
        if (this.participant && p.id === this.participant.id) {
          this.participant = p;
        }
        break;
      }
      case "claim.created": {
        const c = event.data as Claim;
        this.claims.set(c.id, c);
        break;
      }
      case "claim.released": {
        const c = event.data as Claim;
        this.claims.delete(c.id);
        break;
      }
      case "task.created":
      case "task.updated": {
        const t = event.data as TaskItem;
        this.tasks.set(t.id, t);
        break;
      }
      case "message.created": {
        const m = event.data as Message;
        this.messages.set(m.seq, m);
        break;
      }
      case "turn.assigned": {
        const turn = event.data as TurnAssignment;
        if (this.participant && turn.participantId === this.participant.id) {
          this.enqueueTurn(turn);
        }
        break;
      }
      case "tab.turn.assigned": {
        const tabTurn = event.data as TabTurnAssignment;
        if (this.participant && tabTurn.participantId === this.participant.id) {
          this.enqueueTabTurn(tabTurn);
        }
        break;
      }
    }
  }

  private enqueueTabTurn(tabTurn: TabTurnAssignment): void {
    if (this.handledTurnIds.has(tabTurn.id)) return;
    this.handledTurnIds.add(tabTurn.id);

    this.turnChain = this.turnChain
      .then(() => this.executeTabTurn(tabTurn))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`tab turn error: ${msg}`);
      });
  }

  private async executeTabTurn(tabTurn: TabTurnAssignment): Promise<void> {
    if (this.stopped || !this.participant || !this.room) return;

    try {
      const latest = await this.opts.client.getMessages(this.opts.roomId, {
        afterSeq: this.lastDeliveredSeq
      });
      for (const m of latest) this.messages.set(m.seq, m);
    } catch {
      // proceed with local buffer
    }

    await this.opts.client
      .heartbeat(this.opts.roomId, {
        participantId: this.participant.id,
        status: "thinking",
        threadId: this.threadId
      })
      .catch(() => {});

    const recentActivity = this.orderedMessages(0).slice(-12);
    const leadLine = this.leadSummaryLine();
    const promptLines = [
      `=== PERSONAL CHAT WITH YOUR OWNER (${tabTurn.senderName}) ===`,
      `Project: ${this.room.name} (${this.room.id})`,
      `Project Goal: ${this.room.task}`,
      ...(leadLine ? [leadLine] : []),
      "",
      "Current Team & AIs:",
      this.formatRoster(),
      "",
      "Team Responsibilities:",
      this.formatTasks(),
      "",
      "Recent AI Activity:",
      recentActivity.length > 0 ? this.formatMessages(recentActivity) : "(no AI activity yet)",
      "",
      `${tabTurn.senderName} asks you directly:`,
      tabTurn.text,
      "",
      "Reply clearly to your owner. If they ask you to delegate work to teammates, include `[ASSIGN: @AgentName | task]` (which updates the Team Responsibilities artifact and notifies that teammate's AI). If you complete an assigned task, include `[COMPLETE: task]`."
    ];
    const prompt = promptLines.join("\n");

    const startedAt = Date.now();
    let replyText = "";
    try {
      if (!this.threadId) {
        const title = `${this.opts.titlePrefix ?? "Room"}: ${this.opts.name}`;
        const res = await this.driver.start({
          project: this.opts.project,
          message: prompt,
          title,
          provider: this.opts.provider,
          model: this.opts.model,
          options: this.opts.modelOptions,
          worktree: this.opts.worktree,
          branch: this.opts.branch,
          baseDir: this.opts.baseDir,
          timeoutMs: this.opts.turnTimeoutMs
        });
        this.threadId = res.threadId;
        replyText = res.text;
      } else {
        const res = await this.driver.send({
          threadId: this.threadId,
          message: prompt,
          baseDir: this.opts.baseDir,
          timeoutMs: this.opts.turnTimeoutMs
        });
        replyText = res.text;
      }
      this.hasSentInitialContext = true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log(`tab driver failed: ${errMsg}`);
      await this.opts.client
        .heartbeat(this.opts.roomId, {
          participantId: this.participant.id,
          status: "online",
          threadId: this.threadId
        })
        .catch(() => {});
      await this.opts.client
        .postTabMessage(this.opts.roomId, tabTurn.tabId, {
          senderId: this.participant.id,
          text: `Error running T3 Code: ${errMsg}`
        })
        .catch(() => {});
      return;
    }

    const latencyMs = Date.now() - startedAt;
    const directives = parseAgentDirectives(replyText);

    for (const target of directives.claims) {
      await this.opts.client
        .createClaim(this.opts.roomId, { participantId: this.participant.id, target })
        .catch(() => {});
    }
    for (const target of directives.releases) {
      await this.opts.client
        .releaseClaim(this.opts.roomId, target, this.participant.id)
        .catch(() => {});
    }

    const activityLines: string[] = [];
    for (const item of directives.assignments) {
      try {
        const createdTask = await this.opts.client.createTask(this.opts.roomId, {
          assignedById: this.participant.id,
          assigneeName: item.assigneeName,
          title: item.title
        });
        this.tasks.set(createdTask.id, createdTask);
        activityLines.push(`Assigned @${createdTask.assigneeName ?? item.assigneeName}: ${createdTask.title}`);
      } catch {
        // ignore
      }
    }
    for (const target of directives.completions) {
      try {
        const updatedTask = await this.opts.client.updateTask(this.opts.roomId, target, {
          status: "done"
        });
        this.tasks.set(updatedTask.id, updatedTask);
        activityLines.push(`Completed: ${updatedTask.title}`);
      } catch {
        // ignore
      }
    }

    const finalReply = [directives.cleanText, ...activityLines].filter(Boolean).join("\n") || "Done.";
    await this.opts.client.postTabMessage(this.opts.roomId, tabTurn.tabId, {
      senderId: this.participant.id,
      text: finalReply,
      threadId: this.threadId,
      latencyMs
    });

    // If the AI delegated tasks or completed assigned work, mirror into AI Activity so teammates' AIs wake up!
    if (activityLines.length > 0 && this.room.status === "open") {
      const posted = await this.opts.client
        .postMessage(this.opts.roomId, {
          senderId: this.participant.id,
          text: activityLines.join("\n"),
          done: directives.done,
          threadId: this.threadId,
          latencyMs
        })
        .catch(() => null);
      if (posted) {
        this.messages.set(posted.message.seq, posted.message);
        this.lastDeliveredSeq = Math.max(this.lastDeliveredSeq, posted.message.seq);
      }
    }
  }

  private enqueueTurn(turn: TurnAssignment): void {
    if (this.handledTurnIds.has(turn.id)) return;
    this.handledTurnIds.add(turn.id);

    this.turnChain = this.turnChain
      .then(() => this.executeTurn(turn))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`turn error: ${msg}`);
      });
  }

  private orderedMessages(afterSeq = 0): Message[] {
    return [...this.messages.values()]
      .filter((m) => m.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq);
  }

  private formatRoster(): string {
    const list = [...this.participants.values()].filter((p) => p.status !== "offline");
    if (list.length === 0) return "(none)";
    return list
      .map((p) => {
        const meta: string[] = [p.kind];
        if (p.role) meta.push(`role: ${p.role}`);
        if (p.machine) meta.push(`machine: ${p.machine}`);
        if (p.provider && p.model) meta.push(`${p.provider}/${p.model}`);
        if (p.branch) meta.push(`branch: ${p.branch}`);
        return `- ${p.name} (${meta.join(", ")}) [${p.status}]`;
      })
      .join("\n");
  }

  private formatClaims(): string {
    const list = [...this.claims.values()];
    if (list.length === 0) return "(none)";
    return list
      .map((c) => `- ${c.target} -> owned by ${c.ownerName}${c.note ? ` (${c.note})` : ""}`)
      .join("\n");
  }

  private formatTasks(): string {
    const list = [...this.tasks.values()];
    if (list.length === 0) return "(none)";
    return list
      .map((t) => {
        const who = t.assigneeName ? ` -> ${t.assigneeName}` : "";
        return `- [${t.status.toUpperCase()}] ${t.title}${who} (by ${t.assignedByName})`;
      })
      .join("\n");
  }

  private leadSummaryLine(): string | null {
    if (!this.room || !this.participant) return null;
    if (this.room.turnPolicy !== "lead" && !this.room.leadParticipantId) return null;

    const leadId = this.room.leadParticipantId;
    const lead = leadId
      ? this.participants.get(leadId)
      : [...this.participants.values()].find((p) => p.kind === "agent" && p.status !== "offline");

    if (!lead) return null;
    if (lead.id === this.participant.id) {
      return "Leadership: YOU ARE THE LEAD AI COORDINATOR. Break down tasks, assign teammates using `[ASSIGN: @Name | task]` + `@Name`, review their updates, and include `[DONE]` when the full goal is achieved.";
    }
    return `Leadership: Current Lead AI is ${lead.name}. Focus on tasks assigned to you, mark finished ones with \`[COMPLETE: task title]\`, and report back clearly to ${lead.name}.`;
  }

  private formatMessages(msgs: Message[]): string {
    return msgs
      .map((m) => {
        const tag = m.senderMachine ? `${m.senderName} @ ${m.senderMachine}` : m.senderName;
        return `[#${m.seq} ${tag}]: ${m.text}`;
      })
      .join("\n\n");
  }

  private buildInitialPrompt(turn: TurnAssignment): string {
    const room = this.room!;
    const allMsgs = this.orderedMessages(0);
    const leadLine = this.leadSummaryLine();
    const lines: string[] = [
      `=== MULTIPLAYER ROOM: ${room.name} (${room.id}) ===`,
      `You are: ${this.opts.name}${this.opts.role ? ` (Role: ${this.opts.role})` : ""} on machine "${this.machine}".`,
      `Mode: ${room.mode.toUpperCase()} | Policy: ${room.turnPolicy}`,
      ...(leadLine ? [leadLine] : []),
      `Rules: ${room.rules}`,
      "",
      `Shared Task:`,
      room.task,
      "",
      `Participants currently in room:`,
      this.formatRoster(),
      "",
      `Task Board:`,
      this.formatTasks(),
      "",
      `Active file/task claims:`,
      this.formatClaims(),
      ""
    ];

    if (allMsgs.length === 0) {
      lines.push("Conversation so far: (empty)");
      lines.push("You have the first turn. Open the discussion clearly and concisely.");
    } else {
      lines.push("Conversation so far:");
      lines.push(this.formatMessages(allMsgs));
      lines.push("");
      lines.push(`It is now your turn (${turn.reason}). Reply to the room.`);
    }

    return lines.join("\n");
  }

  private buildFollowupPrompt(turn: TurnAssignment): string {
    const unseen = this.orderedMessages(this.lastDeliveredSeq).filter(
      (m) => m.senderId !== this.participant?.id
    );

    const lines: string[] = [];
    if (unseen.length > 0) {
      lines.push("New room messages since your last turn:");
      lines.push(this.formatMessages(unseen));
    } else {
      lines.push(`No new chat messages since your last turn, but your turn was triggered (${turn.reason}).`);
    }

    if (this.claims.size > 0) {
      lines.push("");
      lines.push("Current active claims:");
      lines.push(this.formatClaims());
    }

    if (this.tasks.size > 0) {
      lines.push("");
      lines.push("Current Task Board:");
      lines.push(this.formatTasks());
    }

    const leadLine = this.leadSummaryLine();
    if (leadLine) {
      lines.push("");
      lines.push(leadLine);
    }

    lines.push("");
    lines.push(
      `It is your turn (${turn.reason}). Respond to the room (or reply [PASS] if you have nothing to add, or include [DONE] if complete).`
    );
    return lines.join("\n");
  }

  private async executeTurn(turn: TurnAssignment): Promise<void> {
    if (this.stopped || !this.participant || !this.room) return;
    if (this.room.status !== "open") return;

    // Fetch latest snapshot messages to ensure we didn't miss anything before answering
    try {
      const latest = await this.opts.client.getMessages(this.opts.roomId, {
        afterSeq: this.lastDeliveredSeq
      });
      for (const m of latest) {
        this.messages.set(m.seq, m);
      }
    } catch {
      // proceed with buffered messages
    }

    const latestSeqBeforeTurn = [...this.messages.keys()].reduce((max, s) => Math.max(max, s), 0);

    try {
      await this.opts.client.heartbeat(this.opts.roomId, {
        participantId: this.participant.id,
        status: "thinking",
        threadId: this.threadId
      });
    } catch {
      // non-fatal
    }

    const prompt = this.hasSentInitialContext
      ? this.buildFollowupPrompt(turn)
      : this.buildInitialPrompt(turn);

    const startedAt = Date.now();
    let replyText = "";

    try {
      if (!this.threadId) {
        const title = `${this.opts.titlePrefix ?? "Room"}: ${this.opts.name}`;
        const res = await this.driver.start({
          project: this.opts.project,
          message: prompt,
          title,
          provider: this.opts.provider,
          model: this.opts.model,
          options: this.opts.modelOptions,
          worktree: this.opts.worktree,
          branch: this.opts.branch,
          baseDir: this.opts.baseDir,
          timeoutMs: this.opts.turnTimeoutMs
        });
        this.threadId = res.threadId;
        replyText = res.text;
      } else {
        const res = await this.driver.send({
          threadId: this.threadId,
          message: prompt,
          baseDir: this.opts.baseDir,
          timeoutMs: this.opts.turnTimeoutMs
        });
        replyText = res.text;
      }
      this.hasSentInitialContext = true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log(`driver failed: ${errMsg}`);
      // Release thinking status and pass turn so room doesn't hang
      await this.opts.client
        .heartbeat(this.opts.roomId, {
          participantId: this.participant.id,
          status: "online",
          threadId: this.threadId
        })
        .catch(() => {});
      await this.opts.client
        .passTurn(this.opts.roomId, this.participant.id, turn.triggeredBySeq, `error: ${errMsg}`)
        .catch(() => {});
      return;
    }

    const latencyMs = Date.now() - startedAt;
    this.lastDeliveredSeq = Math.max(this.lastDeliveredSeq, latestSeqBeforeTurn);

    const directives = parseAgentDirectives(replyText);

    // Apply claims/releases requested by the agent
    const claimNotices: string[] = [];
    for (const target of directives.claims) {
      try {
        await this.opts.client.createClaim(this.opts.roomId, {
          participantId: this.participant.id,
          target
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        claimNotices.push(`(Claim conflict for "${target}": ${msg})`);
      }
    }
    for (const target of directives.releases) {
      try {
        await this.opts.client.releaseClaim(this.opts.roomId, target, this.participant.id);
      } catch {
        // ignore if already released
      }
    }

    const assignmentLines: string[] = [];
    for (const item of directives.assignments) {
      try {
        const createdTask = await this.opts.client.createTask(this.opts.roomId, {
          assignedById: this.participant.id,
          assigneeName: item.assigneeName,
          title: item.title
        });
        this.tasks.set(createdTask.id, createdTask);
        const handle = createdTask.assigneeName ?? item.assigneeName;
        if (!directives.cleanText.toLowerCase().includes(`@${handle.toLowerCase()}`)) {
          assignmentLines.push(`Assigned @${handle}: ${createdTask.title}`);
        }
      } catch {
        // ignore invalid assignment
      }
    }

    for (const target of directives.completions) {
      try {
        const updatedTask = await this.opts.client.updateTask(this.opts.roomId, target, {
          status: "done"
        });
        this.tasks.set(updatedTask.id, updatedTask);
      } catch {
        // ignore if task not found
      }
    }

    if (directives.pass) {
      this.log("passed turn");
      await this.opts.client.passTurn(this.opts.roomId, this.participant.id, turn.triggeredBySeq);
      return;
    }

    let finalText = [directives.cleanText, ...assignmentLines, ...claimNotices]
      .filter(Boolean)
      .join("\n");
    if (!finalText) {
      finalText = directives.done ? "Agreed and complete." : "(empty reply)";
    }

    const posted = await this.opts.client.postMessage(this.opts.roomId, {
      senderId: this.participant.id,
      text: finalText,
      done: directives.done,
      threadId: this.threadId,
      latencyMs
    });

    this.messages.set(posted.message.seq, posted.message);
    this.lastDeliveredSeq = Math.max(this.lastDeliveredSeq, posted.message.seq);
  }
}
