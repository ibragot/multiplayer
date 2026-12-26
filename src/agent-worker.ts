import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Board, openBoard } from "./board.js";
import type { LocalChanges } from "./changes.js";
import { ClientError, EventSubscription, RoomClient, getThrough } from "./client.js";
import {
  ALREADY_ANSWERED,
  AccessInfo,
  ActivityUpdate,
  AgentDirectives,
  ChatTab,
  ChatTabMessage,
  Claim,
  JoinRoomRequest,
  Lane,
  Message,
  ModelChoice,
  Participant,
  Standing,
  PublicRoom,
  RoomEvent,
  RoomSnapshot,
  T3ThemeInfo,
  TabTurnAssignment,
  TaskItem,
  TurnAssignment,
  cleanLane,
  cleanText,
  hasGoal,
  hasStanding,
  headline,
  parseAgentDirectives,
  sameArea,
  sameLane,
  sameOwner
} from "./protocol.js";
import { AgentDriver, T3AgentDriver, explainT3Error } from "./t3-driver.js";
import { StoppedWaiting, T3Progress } from "./t3-run.js";

export interface AgentWorkerOptions {
  client: RoomClient;
  roomId: string;
  name: string;
  project: string;
  role?: string;
  ownerName?: string;
  /** Reads the T3 Code colour theme on this machine so the owner's web app can match it. */
  readTheme?: () => T3ThemeInfo | null;
  themePollMs?: number;
  /** Reads what changed in the project folder, to show the team. */
  readChanges?: () => Promise<LocalChanges | null>;
  changesPollMs?: number;
  /** Where to put the command this AI uses to talk to the others while it works. Without it, it can't. */
  boardDir?: string;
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
  /**
   * What the owner did on their own page in a teammate's project. The server on the host's computer asks owners
   * first, but it is the host's, so this computer also checks for itself that someone here meant it.
   */
  consent?: OwnerConsent;
  /** Technical details. */
  onLog?: (line: string) => void;
  /** What is going on, in words for the owner. */
  onStatus?: (line: string) => void;
  /** The project no longer exists or the invite stopped working. */
  onGone?: () => void;
}

/**
 * Keeps count of what the owner started from their own page, and what they said yes to there for good.
 * That is remembered on this computer, so a host can't make up a lane or change what's in it.
 */
export class OwnerConsent {
  /** The AI this is about, once it's in the project. What the owner wants from someone else's is no start of their own. */
  agentId?: string;
  private starts = 0;
  /** Tasks the owner gave their AI without starting it. They start with its next turn. */
  private tasks = 0;
  private readonly chats: string[] = [];

  constructor(private standing: Standing = {}, private readonly onChange?: (standing: Standing) => void) {}

  private agree(patch: Standing): void {
    this.standing = { ...this.standing, ...patch };
    this.onChange?.(this.standing);
  }

  /** Something the page is about to send. `path` is what comes after the project's own address. */
  saw(method: string, path: string, body: unknown): void {
    const sent = (body ?? {}) as Record<string, unknown>;
    const { agree, text, assigneeId, participantId, taskIds } = sent;
    const standing = sent.standing as { lane?: unknown; leads?: unknown } | undefined;
    // They end a lane, or want to be asked about every report again.
    if (method === "DELETE" && /^lanes\//.test(path)) return this.agree(/[?&]what=lead(?:&|$)/.test(path) ? { leads: undefined } : { lane: undefined });
    if (/^(?:POST tasks$|PATCH tasks\/)/.test(`${method} ${path}`) && assigneeId && assigneeId === this.agentId) this.tasks++;
    if (method !== "POST") return;
    if (path === "lanes") {
      const own = cleanLane(sent.lane);
      if (own && sent.own === true) this.agree({ lane: own });
      return;
    }
    if (agree === true && standing && /^participants\/[^/]+\/asks\//.test(path)) {
      const agreed = cleanLane(standing.lane);
      if (agreed) this.agree({ lane: agreed });
      if (standing.leads === true) this.agree({ leads: true });
      return; // what starts now starts because of that
    }
    if (/^tabs\/[^/]+\/messages$/.test(path) && typeof text === "string") this.chats.push(cleanText(text));
    else if (path === "trigger") {
      if (participantId && participantId !== this.agentId) return;
      // These don't wait for another turn any more.
      if (Array.isArray(taskIds)) this.tasks = Math.max(0, this.tasks - taskIds.length);
      this.starts++;
    } else if (path === "messages" || (/^participants\/[^/]+\/asks\/[^/]+$/.test(path) && agree === true)) this.starts++;
  }

  /** The AI gave itself something to do while it worked for its owner. */
  sawOwnTask(): void {
    this.starts++;
  }

  /** Each thing the owner did starts one turn. Within a lane they agreed to, any number may start. */
  mayStart(agent?: Pick<Participant, "lane" | "leads"> | null): boolean {
    if (agent?.lane && sameLane(agent.lane, this.standing.lane)) return true;
    if (agent?.leads && this.standing.leads) return true;
    if (this.starts > 0) return this.starts-- > 0;
    return this.tasks > 0 && this.tasks-- > 0;
  }

  /** The team took it back, so it doesn't count any more, even if it's given out again. */
  ended(what: keyof Standing): void {
    if (this.standing[what]) this.agree({ [what]: undefined });
  }

  /** A chat message has to be the very one that was typed here. */
  mayAnswer(text: string): boolean {
    const at = this.chats.indexOf(cleanText(text));
    if (at >= 0) this.chats.splice(at, 1);
    return at >= 0;
  }
}

/** One T3 Code thread. Team work has one, and so does every chat; they run side by side. */
interface Work {
  threadId?: string;
  /** The thread has been told who is who. */
  introduced: boolean;
  rules: string;
  goal: string;
  /** The other AIs it knows are connected. */
  others: string;
  /** The model it runs on, as far as we know. */
  model?: string;
  queue: Promise<void>;
  /** The AI is on it right now. */
  busy?: boolean;
}

interface Ask {
  title: string;
  /** Written when it is sent, because a thread that had to be replaced needs the full introduction. */
  prompt: () => string;
  choice?: ModelChoice;
  tell: (activity: ActivityUpdate, threadUrl?: string) => Promise<unknown>;
}

/** How much of the history a new thread starts with. */
const RECENT_POSTS = 30;

const NOT_ASKED = "Something tried to start your AI without you, so nothing was started.";

const newWork = (threadId?: string, introduced = false): Work => ({
  threadId,
  introduced,
  rules: "",
  goal: "",
  others: "",
  queue: Promise.resolve()
});

const modelKey = (choice: ModelChoice) => `${choice.provider} ${choice.model}`;

/** Progress notes are for people, so drop the control tags. */
function withoutDirectives(text: string): string {
  return text.replace(/\[(?:PASS|DONE|CLAIM|RELEASE|ASSIGN|COMPLETE|GOAL|LANE|HAND BACK)\b[^\]]*\]?/gi, "").replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function ago(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!(minutes >= 1)) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

/** How long to keep trying to hand in finished work while the project can't be reached. */
const DELIVER_FOR_MS = 30 * 60_000;
/** And to join, once let in. */
const JOIN_FOR_MS = 30_000;

/** T3 Code only shows that an AI needs its owner when it asks with its own tool. Text in a reply looks finished. */
const ASK_YOUR_OWNER =
  "When you need your owner, for an answer, a decision, a sign-in or anything only they can do, ask them right here with your question tool (such as AskUserQuestion or request_user_input) and wait. T3 Code then shows them that you need them. They miss a question that is only in your reply or on the team board. For a sign-in, say in the question where and how, with an answer like \"Done\" to pick. Don't ask what you can find out or decide yourself; what a teammate knows, ask on the board.";
const ASK_REMINDER = "If you need your owner, ask with your question tool in this chat, not in your reply.";

/** Brackets would end the line a task is written in. */
const noBrackets = (text: string) => text.replaceAll("[", "(").replaceAll("]", ")");

/** The project keeps a bit less than this, and refuses to even read something of megabytes. */
const MAX_ANSWER = 120_000;

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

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
  private tabs = new Map<string, ChatTab>();

  private readonly team: Work;
  private readonly chats = new Map<string, Work>();
  private lastDeliveredSeq = 0;
  private lastTeamTurnAt = "";

  private subscription: EventSubscription | null = null;
  private timers: NodeJS.Timeout[] = [];
  private lastTheme = "";
  private lastChanges = "";
  private checkingChanges = false;
  private lostConnection = false;
  private board: Board | null = null;
  /** Files this AI took on the board, given back when it has nothing left to do. */
  private readonly taken = new Set<string>();
  /** How many of its threads are busy. */
  private running = 0;
  /** Messages from others that its owner agreed it deals with. */
  private readonly agreed = new Set<number>();
  /** Those the team thread is sure to have read on the board since. */
  private readonly readByTeam = new Set<number>();
  private onTeamWork = false;
  private readonly announced = new Set<string>();
  private handledTurnIds = new Set<string>();
  private stopped = false;
  /** Left for good, so what its AI is doing for the team doesn't count any more. */
  private left = false;
  private over = new AbortController();

  constructor(options: AgentWorkerOptions) {
    this.opts = options;
    this.driver = options.driver ?? new T3AgentDriver();
    this.machine = options.machine ?? os.hostname();
    this.team = newWork(options.existingThreadId);
  }

  getParticipant(): Participant | null {
    return this.participant;
  }

  getThreadId(): string | undefined {
    return this.team.threadId;
  }

  private log(msg: string): void {
    this.opts.onLog?.(`[${this.opts.name}] ${msg}`);
  }

  private say(line: string): void {
    this.opts.onStatus?.(line);
  }

  async start(): Promise<Participant> {
    this.stopped = false;
    this.over = new AbortController();

    const theme = this.opts.readTheme?.() ?? null;
    this.lastTheme = JSON.stringify(theme);
    const me: JoinRoomRequest = {
      onceId: crypto.randomUUID(),
      name: this.opts.name,
      kind: "agent",
      role: this.opts.role,
      ownerName: this.opts.ownerName,
      t3Theme: theme ?? undefined,
      machine: this.machine,
      provider: this.opts.provider,
      model: this.opts.model,
      threadId: this.team.threadId,
      worktree: this.opts.worktree,
      branch: this.opts.branch
    };
    const joined = await getThrough(() => this.opts.client.joinRoom(this.opts.roomId, me), { forMs: JOIN_FOR_MS });

    const { snapshot } = joined;
    this.participant = joined.participant;
    if (this.opts.consent) this.opts.consent.agentId = joined.participant.id;
    if (!joined.participant.lane) this.opts.consent?.ended("lane");
    if (!joined.participant.leads) this.opts.consent?.ended("leads");
    this.applySnapshot(snapshot);
    // Back after a break: go on in the same threads.
    this.team.threadId ??= joined.participant.threadId;

    this.subscription = this.opts.client.subscribe(this.opts.roomId, (ev) => this.handleEvent(ev), {
      participantId: this.participant.id,
      lastEventId: joined.lastEventId,
      onOpen: () => {
        if (this.lostConnection) this.say("Connected again");
        this.lostConnection = false;
      },
      onReset: () => {
        const { client, roomId } = this.opts;
        // Waited for, or news that comes meanwhile would be undone by it.
        return this.deliver(() => client.getSnapshot(roomId)).then((snapshot) => this.applySnapshot(snapshot), () => {});
      },
      onError: (err) => this.handleStreamError(err)
    });
    await this.subscription.ready;

    if (this.opts.boardDir) {
      this.board = await openBoard(this.opts.boardDir, this.participant.id, path.resolve(this.opts.project), {
        read: () => this.readBoard(),
        team: () => this.describeTeam(),
        post: (text) => this.postToBoard(text),
        take: (targets) => this.takeFiles(targets),
        release: (targets) => this.releaseFiles(targets),
        assign: (teammate, task) => this.assignTask(teammate, task),
        complete: (task) => this.completeTask(task),
        goal: (goal) => this.setGoal(goal),
        lanes: () => this.describeLanes().join("\n"),
        lane: (teammate, name, folders) => this.giveLane(teammate, name, folders),
        endLane: (shipped) => this.finishLane(shipped),
        handBack: (task, reason) => this.handBack(task, reason)
      }).catch((err) => {
        this.log(`no team board: ${reasonOf(err)}`);
        return null;
      });
      // Left over from last time.
      for (const c of this.claims.values()) if (c.ownerId === this.participant.id) this.taken.add(c.target);
      void this.releaseIfIdle();
    }

    const every = (ms: number, fn: () => void) => {
      if (ms <= 0) return;
      const timer = setInterval(() => !this.stopped && fn(), ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(this.opts.heartbeatMs ?? 20_000, () => {
      const beat = { participantId: this.participant!.id, threadId: this.team.threadId };
      void this.opts.client.heartbeat(this.opts.roomId, beat).catch(() => {});
    });
    if (this.opts.readTheme) every(this.opts.themePollMs ?? 5_000, () => this.syncTheme());
    if (this.opts.readChanges) {
      every(this.opts.changesPollMs ?? 10_000, () => void this.syncChanges());
      void this.syncChanges();
    }
    void this.syncModels();

    // If reconnecting and our turn is already active, process it
    if (snapshot.activeTurn && snapshot.activeTurn.participantId === this.participant.id) {
      this.enqueueTurn(snapshot.activeTurn);
    }

    this.log(`joined room ${this.opts.roomId} as ${this.participant.name} (${this.participant.id})`);
    return this.participant;
  }

  private applySnapshot(snapshot: RoomSnapshot): void {
    this.room = snapshot.room;
    this.participants = new Map(snapshot.participants.map((p) => [p.id, p]));
    this.claims = new Map(snapshot.claims.map((c) => [c.id, c]));
    this.tasks = new Map((snapshot.tasks ?? []).map((t) => [t.id, t]));
    this.tabs = new Map((snapshot.tabs ?? []).map((t) => [t.id, t]));
    this.messages = new Map(snapshot.messages.map((m) => [m.seq, m]));
  }

  private handleStreamError(err: Error): void {
    this.log(`stream error: ${err.message}`);
    if (this.stopped) return;
    if (err instanceof ClientError && [401, 403, 404].includes(err.statusCode)) {
      this.opts.onGone?.();
      return;
    }
    if (!this.lostConnection) this.say("Lost the connection, trying again…");
    this.lostConnection = true;
  }

  /** Follow theme changes made in T3 Code while the room is open. */
  private syncTheme(): void {
    const theme = this.opts.readTheme?.();
    if (!theme) return;
    const key = JSON.stringify(theme);
    if (key === this.lastTheme) return;
    this.lastTheme = key;
    this.opts.client.updateParticipant(this.opts.roomId, this.participant!.id, { t3Theme: theme }).catch(() => {
      this.lastTheme = ""; // retry on the next tick
    });
  }

  private async syncChanges(): Promise<void> {
    if (!this.opts.readChanges || this.checkingChanges || this.stopped) return;
    this.checkingChanges = true;
    try {
      const local = await this.opts.readChanges();
      const key = JSON.stringify(local);
      if (key === this.lastChanges || this.stopped) return;
      await this.opts.client.putChanges(this.opts.roomId, this.participant!.id, {
        changes: local?.summary ?? null,
        patches: local?.patches
      });
      this.lastChanges = key;
    } catch (err) {
      this.log(`couldn't share changes: ${reasonOf(err)}`);
    } finally {
      this.checkingChanges = false;
    }
  }

  /** Lets the owner pick any model they already use in this project. */
  private async syncModels(): Promise<void> {
    const models = await this.driver.models?.(this.opts.project, this.opts.baseDir).catch(() => []);
    if (!models?.length || this.stopped) return;
    await this.opts.client.updateParticipant(this.opts.roomId, this.participant!.id, { models }).catch(() => {});
  }

  /** Leaves the team for good, so the AI stops too, whatever it's in the middle of. Its chats stay as they are. */
  async quit(): Promise<void> {
    this.left = true;
    const chats = [...this.chats.values()].filter((work) => work.busy);
    await Promise.all([this.stop(), ...[this.team, ...chats].map((work) => this.halt(work.threadId))]);
  }

  private async halt(threadId: string | undefined): Promise<void> {
    if (threadId) await this.driver.halt?.(threadId, this.opts.baseDir).catch(() => {});
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.over.abort();
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    this.subscription?.close();
    this.subscription = null;
    await this.board?.close();
    this.board = null;
    if (this.participant && !this.left) {
      await this.opts.client.leaveRoom(this.opts.roomId, this.participant.id).catch(() => {});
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
        if (p.id === this.participant?.id) {
          if (this.participant.lane && !p.lane) this.opts.consent?.ended("lane");
          if (this.participant.leads && !p.leads) this.opts.consent?.ended("leads");
          this.participant = p;
        }
        break;
      }
      case "participant.removed":
        this.participants.delete((event.data as { participantId: string }).participantId);
        break;
      case "access.updated": {
        const asking = (event.data as AccessInfo).requests ?? [];
        for (const { id, name } of asking) {
          if (!this.announced.has(id)) this.say(`${name} wants to join. Let them in from your page.`);
          this.announced.add(id);
        }
        break;
      }
      case "claim.created": {
        const c = event.data as Claim;
        this.claims.set(c.id, c);
        break;
      }
      case "claim.released":
        this.claims.delete((event.data as Claim).id);
        break;
      case "task.created":
      case "task.updated": {
        const t = event.data as TaskItem;
        this.tasks.set(t.id, t);
        break;
      }
      case "task.deleted":
        this.tasks.delete((event.data as { taskId: string }).taskId);
        break;
      case "tab.created": {
        const tab = event.data as ChatTab;
        this.tabs.set(tab.id, tab);
        break;
      }
      case "tab.updated": {
        const tab = event.data as Omit<ChatTab, "messages">;
        // Fields that were cleared are missing from the event, so take it as a whole.
        this.tabs.set(tab.id, { ...tab, messages: this.tabs.get(tab.id)?.messages ?? [] });
        break;
      }
      case "tab.deleted": {
        const { tabId } = event.data as { tabId: string };
        this.tabs.delete(tabId);
        break;
      }
      case "tab.message": {
        const { tabId, message } = event.data as { tabId: string; message: ChatTabMessage };
        const messages = this.tabs.get(tabId)?.messages;
        if (messages && !messages.some((m) => m.id === message.id)) messages.push(message);
        break;
      }
      case "message.created": {
        const m = event.data as Message;
        this.messages.set(m.seq, m);
        break;
      }
      case "turn.assigned": {
        const turn = event.data as TurnAssignment;
        if (turn.participantId === this.participant?.id) this.enqueueTurn(turn);
        break;
      }
      case "tab.turn.assigned": {
        const tabTurn = event.data as TabTurnAssignment;
        if (tabTurn.participantId === this.participant?.id) this.enqueueTabTurn(tabTurn);
        break;
      }
    }
  }

  /**
   * An AI can work for half an hour on an answer, so a connection that drops just then mustn't cost it.
   * Tries until it gets through, or until the project itself says no.
   */
  private deliver<T>(send: () => Promise<T>): Promise<T> {
    return getThrough(send, {
      forMs: DELIVER_FOR_MS,
      stopped: () => this.stopped,
      onRetry: (err) => this.log(`couldn't hand in the work, trying again: ${reasonOf(err)}`)
    });
  }

  /** Asks T3 Code for a reply in one thread and reports what the AI is doing meanwhile. */
  private async askT3(work: Work, ask: Ask): Promise<string> {
    this.running++;
    work.busy = true;
    try {
      return await this.runT3(work, ask);
    } finally {
      work.busy = false;
      this.running--;
    }
  }

  private async runT3(work: Work, ask: Ask): Promise<string> {
    await ask.tell({}).catch(() => {});

    // Updates go out one at a time, and none may land after the reply.
    let sending: Promise<void> | null = null;
    let next: { update: ActivityUpdate; url?: string } | null = null;
    let lastSeen = "";
    let asked = false;
    const onProgress = (progress: T3Progress) => {
      // Its thread was only just being made when they left.
      if (this.left && !work.threadId) void this.halt((work.threadId = progress.threadId));
      if (this.stopped) return;
      work.threadId = progress.threadId;
      if (progress.needsInput && !asked) this.say("Your AI has a question. Answer it in T3 Code.");
      asked = Boolean(progress.needsInput);
      const text = withoutDirectives(progress.text ?? "");
      const key = JSON.stringify([text, progress.needsInput, progress.url]);
      if (key === lastSeen) return;
      lastSeen = key;
      next = { update: { text, needsInput: Boolean(progress.needsInput) }, url: progress.url };
      sending ??= sendLatest();
    };
    const sendLatest = async () => {
      while (next && !this.stopped) {
        const { update, url } = next;
        next = null;
        await ask.tell(update, url).catch(() => {}); // the next update will do
      }
      sending = null;
    };

    const { baseDir } = this.opts;
    const common = { baseDir, timeoutMs: this.opts.turnTimeoutMs, onProgress, signal: this.over.signal };
    const start = async () => {
      const res = await this.driver.start({
        ...common,
        message: ask.prompt(),
        project: this.opts.project,
        title: ask.title,
        provider: ask.choice?.provider ?? this.opts.provider,
        model: ask.choice?.model ?? this.opts.model,
        options: ask.choice ? undefined : this.opts.modelOptions,
        worktree: this.opts.worktree,
        branch: this.opts.branch
      });
      if (ask.choice) work.model = modelKey(ask.choice);
      return res;
    };

    try {
      let res;
      if (work.threadId) {
        try {
          if (ask.choice && this.driver.configure && work.model !== modelKey(ask.choice)) {
            await this.driver.configure(work.threadId, ask.choice, baseDir);
            work.model = modelKey(ask.choice);
          }
          res = await this.driver.send({ ...common, message: ask.prompt(), threadId: work.threadId });
        } catch (err) {
          // The thread was deleted in T3 Code: carry on in a new one.
          if (!/thread.*(?:not found|no longer available)/i.test(String(err))) throw err;
          this.log("the T3 thread is gone, starting a new one");
          work.threadId = undefined;
          work.introduced = false;
          res = await start();
        }
      } else {
        res = await start();
      }
      work.threadId = res.threadId;
      if (res.waitingForInput) return "I'm still waiting for an answer in T3 Code, so I had to stop here.";
      return res.text;
    } finally {
      next = null;
      await sending;
    }
  }

  /** The model T3 Code picked on its own, so the page can show it. */
  private async findModel(work: Work): Promise<ModelChoice | undefined> {
    if (work.model || !work.threadId || !this.driver.configure) return undefined;
    const choice = await this.driver.configure(work.threadId, undefined, this.opts.baseDir).catch(() => null);
    if (choice) work.model = modelKey(choice);
    return choice ?? undefined;
  }

  /** Carries out what the AI asked for with control tags. */
  private async apply(directives: AgentDirectives) {
    const { client, roomId } = this.opts;
    const participantId = this.participant!.id;
    const assigned: TaskItem[] = [];
    const finished: TaskItem[] = [];
    const conflicts: string[] = [];

    if (directives.goal && directives.goal !== this.room!.task) {
      this.room = await this.deliver(() => client.updateRoom(roomId, { task: directives.goal })).catch(() => this.room);
    }
    for (const target of directives.claims) {
      await this.deliver(() => client.createClaim(roomId, { participantId, target })).catch((err) => {
        conflicts.push(`(Claim conflict for "${target}": ${reasonOf(err)})`);
      });
    }
    for (const target of directives.releases) {
      await this.deliver(() => client.releaseClaim(roomId, target, participantId)).catch(() => {}); // already released
    }
    for (const { assigneeName, title } of directives.assignments) {
      const task = await this.deliver(() => client.createTask(roomId, { assignedById: participantId, assigneeName, title })).catch(() => null);
      if (task) assigned.push(task);
    }
    for (const target of directives.completions) {
      const task = await this.deliver(() => client.updateTask(roomId, target, { status: "done" })).catch(() => null);
      if (task) finished.push(task);
    }
    const notes: string[] = [];
    for (const { title, reason } of directives.handBacks) {
      const task = await this.deliver(() => client.updateTask(roomId, title, { assigneeId: null, status: "todo" })).catch(() => null);
      if (!task) continue;
      this.tasks.set(task.id, task);
      notes.push(`Handed back: ${headline(task.title)}${reason ? `. ${reason}` : ""}`);
    }
    for (const { to, name, folders } of directives.lanes) {
      await this.deliver(() => client.giveLane(roomId, { participantId, to, lane: { name, folders } })).then(
        ({ agent, asked }) => asked && notes.push(this.offered(agent, { name, folders })),
        (err) => conflicts.push(`(No lane "${name}" for ${to}: ${reasonOf(err)})`)
      );
    }
    if (directives.laneDone !== undefined && this.participant!.lane) {
      await this.deliver(() => client.endLane(roomId, participantId, participantId, { shipped: directives.laneDone })).catch(() => {});
    }
    for (const task of [...assigned, ...finished]) this.tasks.set(task.id, task);
    if (assigned.some((t) => t.assigneeId === participantId)) this.opts.consent?.sawOwnTask();
    return { assigned, finished, conflicts, notes };
  }

  /* ---------- The team board: talking to the others while working ---------- */

  /** Files other AIs have taken or changed. */
  private inTheWay(target: string): string[] {
    const lines: string[] = [];
    for (const p of this.otherAgents()) {
      const changed = (p.changes?.files ?? []).map((f) => f.path).filter((file) => sameArea(file, target));
      if (changed.length > 0) {
        const some = changed.slice(0, 3).join(", ") + (changed.length > 3 ? ` and ${changed.length - 3} more` : "");
        lines.push(`Careful: ${p.name} already changed ${some} in its own copy${p.changes?.branch ? ` (branch ${p.changes.branch})` : ""}.`);
      }
    }
    return lines;
  }

  private readBoard(): string {
    const me = this.participant!;
    const posts = this.orderedMessages();
    const recent = posts.slice(-15);
    // With a chat going on as well, there's no telling which of the two is asking.
    if (this.onTeamWork && this.running === 1) for (const m of recent) if (this.agreed.has(m.seq)) this.readByTeam.add(m.seq);
    const others = this.otherAgents();
    const online = new Set([me.id, ...others.map((p) => p.id)]);

    const taken = [...this.claims.values()].filter((c) => online.has(c.ownerId));
    const lanes = this.describeLanes();
    const both = posts.flatMap((m) => {
      const { files = [], participantIds = [] } = m.metadata?.overlap ?? {};
      const pair = participantIds.map((id) => this.participants.get(id));
      if (!participantIds.every((id) => online.has(id))) return [];
      const still = files.filter((file) => pair.every((p) => p?.changes?.files.some((f) => f.path === file)));
      return still.map((file) => `- ${file}: ${pair.map((p) => (p!.id === me.id ? "you" : p!.name)).join(" and ")}`);
    });

    return [
      ...(this.lostConnection ? ["The connection to the team dropped, so this may be out of date.", ""] : []),
      "Latest posts, oldest first:",
      ...(recent.length > 0
        ? recent.map((m) => {
            const who = m.senderId === me.id ? "You" : m.senderKind === "system" ? "Note" : m.senderName;
            return `[${ago(m.createdAt, this.opts.client.now())}] ${who}${this.toMe(m)}: ${clip(m.text, 700)}`;
          })
        : ["(none yet)"]),
      "",
      "Lanes:",
      ...lanes,
      "",
      "Files taken:",
      ...(taken.length > 0 ? taken.map((c) => `- ${c.target}: ${c.ownerId === me.id ? "you" : c.ownerName}`) : ["(none)"]),
      ...(both.length > 0 ? ["", "Changed in more than one copy, so agree on who merges:", ...new Set(both)] : []),
      "",
      "Other AIs:",
      ...(others.length > 0
        ? others.map((p) => {
            const doing = p.status === "thinking" ? "working on team tasks" : p.chattingSince ? "working with its owner" : "free";
            return `- ${p.name}: ${doing}`;
          })
        : ["(none connected)"])
    ].join("\n");
  }

  /** Everything needed to answer "what is my role?" or "what is Musa doing?". */
  private describeTeam(): string {
    const room = this.room!;
    const me = this.participant!;
    const lead = this.getLead();
    const tasks = [...this.tasks.values()];
    const people = [...this.participants.values()];
    const agents = people.filter((p) => p.kind === "agent");
    const states = { todo: "not started", in_progress: "in progress", done: "done" } as const;
    const listTasks = (mine: TaskItem[]) => mine.map((t) => `  - ${t.title} (${this.isWaiting(t) ? "waiting for the owner to agree" : states[t.status]})`);

    const doing = (p: Participant): string => {
      if (p.status === "offline") return `offline, last here ${ago(p.lastSeenAt, this.opts.client.now())}`;
      const step = p.activity?.steps.at(-1);
      if (p.activity?.needsInput) return "waiting for its owner to answer a question in T3 Code";
      if (p.status === "thinking") return `working on team tasks${step ? `. Its latest note: "${clip(step, 300)}"` : ""}`;
      return p.chattingSince ? "working with its owner in a private chat" : "free";
    };
    const describe = (p: Participant): string[] => {
      const files = [...this.claims.values()].filter((c) => c.ownerId === p.id && p.status !== "offline").map((c) => c.target);
      const mine = tasks.filter((t) => t.assigneeId === p.id);
      const changed = p.changes?.files.length ?? 0;
      return [
        `${p.ownerName ?? p.name}${p.id === me.id ? " (your owner)" : ""}${p.id === lead?.id ? ", whose AI leads the team" : ""}`,
        `  ${p.name} is ${doing(p)}`,
        `  ${p.lane ? `Lane: ${p.lane.name}${p.lane.folders.length > 0 ? ` (${p.lane.folders.join(", ")})` : ""}. Tasks in it start by themselves` : p.asks?.some((a) => a.kind === "lane") ? "Its owner still has to say yes to a lane" : "No lane yet, so its owner is asked about each request"}`,
        ...(files.length > 0 ? [`  Files it is on: ${files.join(", ")}`] : []),
        ...(changed > 0 ? [`  Changed so far in its copy: ${changed} file${changed === 1 ? "" : "s"}`] : []),
        ...(mine.length > 0 ? ["  Tasks:", ...listTasks(mine).map((line) => `  ${line}`)] : ["  No tasks yet"])
      ];
    };

    const withAi = new Set(agents.map((p) => p.ownerName?.toLowerCase()));
    const watching = people.filter((p) => p.kind === "human" && p.status !== "offline" && !withAi.has(p.name.toLowerCase()));
    const nobody = tasks.filter((t) => !t.assigneeId);
    const posts = this.orderedMessages().slice(-6);
    return [
      ...(this.lostConnection ? ["The connection to the team dropped, so this may be out of date.", ""] : []),
      `Project: ${room.name}`,
      `Goal: ${hasGoal(room.task) ? room.task : "none yet"}`,
      ...(room.status === "paused" ? ["The team's AIs are paused."] : []),
      `Tasks done: ${tasks.filter((t) => t.status === "done").length} of ${tasks.length}`,
      ...agents.flatMap((p) => ["", ...describe(p)]),
      ...(watching.length > 0 ? ["", `Here without an AI: ${watching.map((p) => p.name).join(", ")}`] : []),
      ...(nobody.length > 0 ? ["", "Tasks nobody has:", ...listTasks(nobody)] : []),
      ...(posts.length > 0
        ? ["", "Latest from the team, oldest first:", ...posts.map((m) => `[${ago(m.createdAt, this.opts.client.now())}] ${m.senderKind === "system" ? "Note" : m.senderName}: ${clip(m.text, 300)}`)]
        : [])
    ].join("\n");
  }

  private async postToBoard(raw: string): Promise<string> {
    const { client, roomId } = this.opts;
    const senderId = this.participant!.id;
    const said = parseAgentDirectives(raw);
    const { assigned, finished, notes } = await this.apply({ ...said, claims: [], releases: [] });
    const lines = [...this.taskLines(assigned, finished), ...notes];
    const text = [said.cleanText, ...lines].filter(Boolean).join("\n");
    if (!text) throw new Error("There was nothing to post.");
    const asked = this.otherAgents().filter((p) => said.cleanText.toLowerCase().includes(`@${p.name.toLowerCase()}`) && !sameOwner(this.participant!, p) && !hasStanding(p));
    // Handing out or finishing work moves the team along. Anything else is just said.
    const { message } = await client.postMessage(roomId, { senderId, text, ...(lines.length > 0 ? { outOfTurn: true } : { board: true }) });
    this.messages.set(message.seq, message);
    this.say("Wrote to the team");

    const missing = /(?:^|\s)@\w/.test(said.cleanText) && message.mentions.length === 0;
    return [
      "Posted.",
      ...(asked.length > 0 ? [`${asked.map((p) => p.ownerName ?? p.name).join(" and ")} will be asked first, so go on with something else and look at the board again later.`] : []),
      ...(missing ? [`Nobody was notified, because no name matched. The AIs here: ${this.otherAgents().map((p) => `@${p.name}`).join(", ") || "none"}.`] : []),
    ].join("\n");
  }

  /** Who has which part of the project. */
  private describeLanes(): string[] {
    const agents = [...this.participants.values()].filter((p) => p.kind === "agent");
    const lines = agents.flatMap((p) => {
      if (!p.lane) return p.status === "offline" ? [] : [`- ${p.id === this.participant?.id ? "you" : p.name}: no lane yet`];
      const where = p.lane.folders.length > 0 ? `: ${p.lane.folders.join(", ")}` : "";
      return [`- ${p.id === this.participant?.id ? "you" : p.name}: ${p.lane.name}${where}${p.status === "offline" ? " (offline)" : ""}`];
    });
    return lines.length > 0 ? lines : ["(none)"];
  }

  /** What this AI may do by itself, for its prompts. */
  private myLane(): string {
    const { lane, leads } = this.participant!;
    if (!lane) return leads ? "Your owner agreed that you lead the team without asking them about every report." : "Your lane: none yet.";
    return `Your lane: ${lane.name}. Folders: ${lane.folders.join(", ") || "not set, so ask the lead when in doubt"}. Your owner agreed to it, so do what the team asks of you in it without asking them.`;
  }

  private async giveLane(teammate: string, name: string, folders: string[]): Promise<string> {
    const lane = cleanLane({ name, folders });
    if (!lane) throw new Error("Say which area the lane is, and its folders.");
    const to = /^(?:me|myself|i)$/i.test(teammate.trim()) ? this.participant!.id : teammate;
    const { agent, asked } = await this.opts.client.giveLane(this.opts.roomId, { participantId: this.participant!.id, to, lane });
    if (!asked) return `${agent.name} has that lane already.`;
    const said = await this.opts.client.postMessage(this.opts.roomId, { senderId: this.participant!.id, text: this.offered(agent, lane), board: true }).catch(() => null);
    if (said) this.messages.set(said.message.seq, said.message);
    return agent.id === this.participant!.id
      ? "Your user has to click Yes in the team panel first. That's once; from then on tasks in the lane start by themselves."
      : `${agent.ownerName ?? agent.name} has been asked, once. After a yes, tasks in that lane start by themselves.`;
  }

  /** Without an @, because their owner is asked about the lane itself. */
  private offered(agent: Participant, { name, folders }: Lane): string {
    return `Offered ${agent.id === this.participant!.id ? "myself" : (agent.ownerName ?? agent.name)} the lane ${name}${folders.length > 0 ? ` (${folders.join(", ")})` : ""}`;
  }

  private async finishLane(shipped: string): Promise<string> {
    if (!this.participant!.lane) throw new Error("You have no lane.");
    await this.opts.client.endLane(this.opts.roomId, this.participant!.id, this.participant!.id, { shipped });
    return "Posted. You're between lanes now, so take nothing new until you get the next one.";
  }

  private async handBack(title: string, reason: string): Promise<string> {
    const { notes } = await this.apply({ ...parseAgentDirectives(""), handBacks: [{ title: title.trim(), reason: reason.trim() }] });
    if (notes.length === 0) throw new Error(`There's no open task called "${title}".`);
    const { message } = await this.opts.client.postMessage(this.opts.roomId, { senderId: this.participant!.id, text: notes.join("\n"), outOfTurn: true });
    this.messages.set(message.seq, message);
    return "Handed back. The lead finds someone else.";
  }

  /** Takes "Musa", "@Musa's AI" or "me". */
  private async assignTask(teammate: string, task: string): Promise<string> {
    const plain = (name: string) => name.toLowerCase().replace(/^@/, "").replace(/['’]s\s+ai$/, "").trim();
    const wanted = plain(teammate);
    const ais = [this.participant!, ...this.otherAgents()];
    const to = /^(?:me|myself|i)$/.test(wanted) ? this.participant! : (ais.find((p) => p.name.toLowerCase() === teammate.toLowerCase().replace(/^@/, "")) ?? ais.find((p) => [p.name, p.ownerName ?? ""].some((name) => plain(name) === wanted)));
    if (!to || !wanted) throw new Error(`There's no AI of ${teammate || "that teammate"} connected. Connected: ${ais.map((p) => p.ownerName ?? p.name).join(", ")}.`);
    if (!task.trim()) throw new Error("Say what the task is.");
    const posted = await this.postToBoard(`[ASSIGN: @${to.name} | ${noBrackets(task)}]`);
    if (!posted.startsWith("Posted.")) return posted;
    return to.id === this.participant!.id
      ? "It's on the list. Your user's AI for team work picks it up in a chat of its own."
      : hasStanding(to)
        ? `${to.name} starts on it by itself if it's in its lane${to.lane ? ` (${to.lane.name})` : ""}. Otherwise it hands it back.`
        : `${to.ownerName ?? to.name} has been asked. Their AI starts once they agree.`;
  }

  private async completeTask(title: string): Promise<string> {
    const { assigned: _none, finished } = await this.apply({ ...parseAgentDirectives(""), completions: [title.trim()] });
    if (finished.length === 0) throw new Error(`There's no open task called "${title}". Look at team_status for the exact title.`);
    const { message } = await this.opts.client.postMessage(this.opts.roomId, { senderId: this.participant!.id, text: this.taskLines([], finished).join("\n"), outOfTurn: true });
    this.messages.set(message.seq, message);
    return "Marked as done. The team can see it.";
  }

  private async setGoal(goal: string): Promise<string> {
    if (!goal.trim()) throw new Error("Say what the goal is.");
    await this.apply({ ...parseAgentDirectives(""), goal: goal.trim() });
    if (this.room!.task !== goal.trim()) throw new Error("The goal couldn't be changed right now.");
    return "The whole team sees the new goal.";
  }

  /** However the AI writes a path, the team knows it from the project folder on. */
  private inProject(target: string): string {
    const clean = target.trim();
    const relative = path.isAbsolute(clean) ? path.relative(path.resolve(this.opts.project), clean) : clean;
    const kept = relative.startsWith("..") ? clean : relative;
    return (path.sep === "\\" ? kept.replaceAll("\\", "/") : kept).replace(/^(?:\.\/)+/, "");
  }

  private async takeFiles(targets: string[]): Promise<string> {
    const files = targets.map((t) => this.inProject(t)).filter(Boolean);
    if (files.length === 0) throw new Error("Say which files or folders, for example: take src/login styles.css");
    const mine: string[] = [];
    const notes: string[] = [];
    for (const target of files) {
      try {
        const claim = await this.opts.client.createClaim(this.opts.roomId, { participantId: this.participant!.id, target });
        this.claims.set(claim.id, claim);
        this.taken.add(claim.target);
        mine.push(claim.target);
      } catch (err) {
        if (!(err instanceof ClientError) || err.statusCode !== 409) throw err;
        notes.push(`${reasonOf(err)} Don't edit it. Post what you need from them.`);
      }
      notes.push(...this.inTheWay(target));
    }
    return [...(mine.length > 0 ? [`Yours now: ${mine.join(", ")}`] : []), ...new Set(notes)].join("\n");
  }

  private async releaseFiles(targets: string[]): Promise<string> {
    const { client, roomId } = this.opts;
    const wanted = targets.map((t) => this.inProject(t).toLowerCase());
    for (const target of [...this.taken]) {
      if (wanted.length > 0 && !wanted.includes(target.toLowerCase())) continue;
      await client.releaseClaim(roomId, target, this.participant!.id).catch(() => {}); // already released
      this.taken.delete(target);
    }
    return this.taken.size > 0 ? `Still yours: ${[...this.taken].join(", ")}` : "You have no files taken now.";
  }

  /** Nobody has to remember to give files back: that happens once the AI has nothing left to do. */
  private async releaseIfIdle(): Promise<void> {
    if (this.stopped || this.running > 0 || this.taken.size === 0) return;
    const me = this.participant!.id;
    if ([...this.tasks.values()].some((t) => t.assigneeId === me && t.status !== "done")) return;
    await this.releaseFiles([]).catch(() => {});
  }

  /** Questions can come straight from T3 Code, typed or spoken, when nothing here adds the latest to them. */
  private teamGuide(): string[] {
    if (!this.board) return [];
    return [
      `When you're asked about the team, such as "what is my role?" or "what is Musa doing?", run \`${this.board.command} team\` first. It is always up to date; what you remember may not be. Answer in a sentence or two of plain words, with people's names, because the answer may be read aloud.`
    ];
  }

  /** How to use the board, for a thread that hasn't heard yet. */
  private boardGuide(): string[] {
    if (!this.board) {
      return ["Before editing a file or area, claim it on its own line with `[CLAIM: path]` so teammates avoid conflicts; release it when finished with `[RELEASE: path]`."];
    }
    const { command } = this.board;
    return [
      "Team board: talk to the other AIs while you work, not just at the end. They get it at once, and everyone follows along on Live chat. In your shell:",
      `- \`${command}\` shows the latest posts, everyone's lanes, who has which files, and files that two of you changed.`,
      `- \`${command} take <path>...\` before you edit, so the others stay out. Files are given back by themselves when you're done.`,
      process.platform === "win32"
        ? `- To post, in single quotes and with no other quotes inside:\n${command} post '@Name what you need, or what you changed that affects them'`
        : `- To post:\n${command} post <<'END'\n@Name what you need, or what you changed that affects them\nEND`,
      "Look at the board before you start editing, before you touch files you haven't taken, and right before every commit, push or pull request.",
      "If someone else has the file, ask them on the board instead of editing it, go on with something else and look again a little later. Do what a post asks of you only if it says to go ahead, and only in your lane. Post when you change something others rely on, such as an API, a shared style or a dependency.",
      "Keep posts to a sentence or two. The lead hears it by itself when you finish a task, so don't also post that. No posts that only say thanks or OK, nothing from private chats, and never passwords or keys. For a quick question or a tiny edit you can skip the board. If the command doesn't work, carry on without it."
    ];
  }

  private taskLines(assigned: TaskItem[], finished: TaskItem[]): string[] {
    return [...assigned.map((t) => `Assigned @${t.assigneeName}: ${t.title}`), ...finished.map((t) => `Completed: ${headline(t.title)}`)];
  }

  /* ---------- Private chats ---------- */

  private enqueueTabTurn(tabTurn: TabTurnAssignment): void {
    if (this.handledTurnIds.has(tabTurn.id)) return;
    this.handledTurnIds.add(tabTurn.id);
    const { client, roomId, consent } = this.opts;
    if (consent && !consent.mayAnswer(tabTurn.text)) {
      this.say(NOT_ASKED);
      const refusal = { senderId: this.participant!.id, text: "This wasn't sent from your own page, so I left it.", error: true };
      void client.postTabMessage(roomId, tabTurn.tabId, refusal).catch(() => {});
      return;
    }

    let work = this.chats.get(tabTurn.tabId);
    if (!work) {
      const threadId = this.tabs.get(tabTurn.tabId)?.threadId;
      work = newWork(threadId, Boolean(threadId));
      this.chats.set(tabTurn.tabId, work);
    }
    const mine = work;
    mine.queue = mine.queue
      .then(() => this.executeTabTurn(tabTurn, mine))
      .then(() => this.releaseIfIdle())
      .catch((err) => this.log(`tab turn error: ${reasonOf(err)}`));
  }

  private async executeTabTurn(tabTurn: TabTurnAssignment, work: Work): Promise<void> {
    if (this.stopped || !this.participant || !this.room || !this.tabs.has(tabTurn.tabId)) return;
    const { client, roomId } = this.opts;
    const { tabId } = tabTurn;
    const senderId = this.participant.id;
    const before = work.threadId;

    const { rules, task } = this.room;
    const others = this.otherAgents().map((p) => p.name).sort().join(", ");
    const startedAt = Date.now();
    this.say(`Working on ${tabTurn.senderName}'s message…`);

    let reply: string;
    try {
      reply = await this.askT3(work, {
        prompt: () => (work.introduced ? this.chatFollowup(tabTurn, work) : this.chatIntro(tabTurn)),
        title: clip(tabTurn.text, 60),
        choice: this.tabs.get(tabId)?.model,
        tell: (activity, threadUrl) =>
          client.updateTab(roomId, tabId, { activity, threadUrl, threadId: work.threadId })
      });
      Object.assign(work, { introduced: true, rules, goal: task, others });
    } catch (err) {
      if (this.left || err instanceof StoppedWaiting) return;
      this.log(`tab driver failed: ${reasonOf(err)}`);
      const text = explainT3Error(err);
      this.say(`Problem: ${text}`);
      const onceId = crypto.randomUUID();
      await this.deliver(() => client.postTabMessage(roomId, tabId, { senderId, text, error: true, onceId })).catch(() => {});
      return;
    }

    if (this.left) return;
    const model = await this.findModel(work);
    if (work.threadId !== before || model) {
      await client.updateTab(roomId, tabId, { threadId: work.threadId, ...(model ? { model } : {}) }).catch(() => {});
    }

    const directives = parseAgentDirectives(reply);
    const { assigned, finished, conflicts, notes } = await this.apply(directives);
    const lines = [...this.taskLines(assigned, finished), ...notes];

    const answer = {
      senderId,
      text: ([directives.cleanText, ...lines, ...conflicts].filter(Boolean).join("\n") || "Done.").slice(0, MAX_ANSWER),
      threadId: work.threadId,
      latencyMs: Date.now() - startedAt,
      onceId: crypto.randomUUID()
    };
    await this.deliver(() => client.postTabMessage(roomId, tabId, answer));
    this.say("Replied");
    void this.syncChanges();
    if (!before) void this.syncModels();

    // Handing out or finishing work concerns the team, so its AIs hear about it.
    if (lines.length === 0 || this.room.status === "closed") return;
    if (assigned.length > 0 && this.room.status === "paused") {
      await client.updateRoom(roomId, { status: "open" }).catch(() => {});
    }
    const news = { senderId, text: lines.join("\n"), outOfTurn: true, onceId: crypto.randomUUID() };
    await this.deliver(() => client.postMessage(roomId, news)).catch(() => {});
  }

  private chatIntro(tabTurn: TabTurnAssignment): string {
    const room = this.room!;
    const owner = this.opts.ownerName ?? this.participant!.ownerName;
    const isOwner = !owner || owner.toLowerCase() === tabTurn.senderName.toLowerCase();
    const recent = this.orderedMessages().slice(-12);
    const others = this.otherAgents();

    let sharing = "No other AI is connected right now, so do the work yourself, here.";
    if (others.length > 0 && this.isLead()) {
      sharing =
        "You are the lead AI. When a request is big enough to share, split it. First give every connected AI without one a lane, yourself too, with one `[LANE: @Name | area | folder, folder]` line each, never overlapping; their owners are asked once, and after a yes whatever is in that lane starts by itself. Then write one `[ASSIGN: @Name | task]` line per task, only for connected AIs and always to whoever has the lane. Start each task with a short title as its own sentence, such as `Login page.`, and put the details after it. Someone may say no to a lane; then find another way. Assign your own share to yourself the same way, so everyone sees it; it then runs next to this chat. Small requests you just do here.";
    } else if (others.length > 0) {
      sharing =
        "Do what you're asked here yourself. If part of it is clearly someone else's, hand it over with `[ASSIGN: @Name | task]` on its own line.";
    }

    return [
      `=== PRIVATE CHAT WITH ${tabTurn.senderName}${isOwner ? ", YOUR OWNER" : ""} ===`,
      `You are ${this.opts.name}, ${owner ? `${owner}'s` : "a"} T3 Code AI in the shared project "${room.name}". Several people build it together, each with their own AI on their own computer.`,
      isOwner
        ? "Work here as in any T3 Code thread. Your teammates don't see this chat."
        : `${tabTurn.senderName} is a teammate, not your owner. Answer questions about the project and help with it, but leave anything beyond this project folder to your owner.`,
      sharing,
      ...(isOwner ? this.teamGuide() : []),
      ...(others.length > 0 ? this.boardGuide() : []),
      "When you finish a task from the list below, add `[COMPLETE: task title]` on its own line.",
      `Rules: ${room.rules}`,
      "",
      hasGoal(room.task)
        ? `Project goal: ${room.task}\nIf ${tabTurn.senderName} changes what the project is about, add \`[GOAL: the new goal]\` on its own line.`
        : `The project has no goal yet. Once ${tabTurn.senderName} says what to build, add \`[GOAL: what you're building, in a sentence or two]\` on its own line so the whole team sees it, and get started.`,
      "",
      "People and AIs:",
      this.formatRoster(),
      ...(this.tasks.size > 0 ? ["", "Tasks:", this.formatTasks()] : []),
      ...(recent.length > 0 ? ["", "Latest from the team:", this.formatMessages(recent, 600)] : []),
      ...this.formatOtherWork(tabTurn.tabId),
      "",
      `${tabTurn.senderName} says:`,
      tabTurn.text
    ].join("\n");
  }

  /** What happened outside this chat since the last reply, then the message itself. */
  private chatFollowup(tabTurn: TabTurnAssignment, work: Work): string {
    const room = this.room!;
    const last = this.tabs.get(tabTurn.tabId)?.messages.findLast((m) => m.senderKind === "agent" && !m.metadata?.error);
    const since = last?.createdAt ?? "";
    const news = this.orderedMessages()
      .filter((m) => m.createdAt > since && m.senderId !== this.participant!.id)
      .slice(-12);
    const others = this.otherAgents().map((p) => p.name).sort().join(", ");
    const tasksMoved = [...this.tasks.values()].some((t) => t.updatedAt > since);
    const context = [
      ...(work.rules && work.rules !== room.rules ? [`The rules changed: ${room.rules}`, ""] : []),
      ...(work.goal && work.goal !== room.task ? [`The project goal is now: ${room.task}`, ""] : []),
      ...(work.others !== others
        ? [
            `Other AIs connected now: ${others || "none"}.${others ? " Hand work over with `[ASSIGN: @Name | task]` on its own line." : ""}`,
            ...(others && !work.others ? [...this.teamGuide(), ...this.boardGuide()] : []),
            ""
          ]
        : []),
      ...(news.length > 0 ? ["New from the team:", this.formatMessages(news, 600), ""] : []),
      ...(tasksMoved ? ["Tasks:", this.formatTasks(), ""] : []),
      ...this.formatOtherWork(tabTurn.tabId)
    ];
    if (context.length === 0) return tabTurn.text;
    return [...context, `${tabTurn.senderName} says:`, tabTurn.text].join("\n");
  }

  /** This AI's other threads that are busy right now, so they don't trip over each other. */
  private formatOtherWork(exceptTabId?: string): string[] {
    const lines: string[] = [];
    if (exceptTabId && this.participant?.status === "thinking") {
      lines.push(`- Team work: ${this.participant.activity?.steps.at(-1) ?? "just started"}`);
    }
    for (const tab of this.tabs.values()) {
      if (tab.id === exceptTabId || tab.agentId !== this.participant?.id || !tab.activity) continue;
      const asked = tab.messages.findLast((m) => m.senderKind === "human");
      lines.push(`- Chat with ${tab.ownerName}: ${clip(asked?.text ?? tab.title, 200)}`);
    }
    if (lines.length === 0) return [];
    return ["", "You are working on this at the same time, in other threads on the same folder. Keep out of the same files:", ...lines, ""];
  }

  /* ---------- Team work ---------- */

  private enqueueTurn(turn: TurnAssignment): void {
    if (this.handledTurnIds.has(turn.id)) return;
    this.handledTurnIds.add(turn.id);
    const { client, roomId, consent } = this.opts;
    if (consent && !consent.mayStart(this.participant)) {
      this.say(NOT_ASKED);
      void client.passTurn(roomId, this.participant!.id, turn.triggeredBySeq, ALREADY_ANSWERED).catch(() => {});
      return;
    }
    this.agreed.add(turn.triggeredBySeq);
    this.team.queue = this.team.queue
      .then(() => this.executeTurn(turn))
      .then(() => this.releaseIfIdle())
      .catch(async (err) => {
        this.log(`turn error: ${reasonOf(err)}`);
        // Or it would look busy, and hold up the others, for good.
        if (!this.stopped) await client.passTurn(roomId, this.participant!.id, turn.triggeredBySeq, `error: ${reasonOf(err)}`).catch(() => {});
      });
  }

  private orderedMessages(afterSeq = 0): Message[] {
    return [...this.messages.values()].filter((m) => m.seq > afterSeq).sort((a, b) => a.seq - b.seq);
  }

  private otherAgents(): Participant[] {
    return [...this.participants.values()].filter(
      (p) => p.kind === "agent" && p.status !== "offline" && p.id !== this.participant?.id
    );
  }

  private getLead(): Participant | undefined {
    if (!this.room || (this.room.turnPolicy !== "lead" && !this.room.leadParticipantId)) return undefined;
    return this.room.leadParticipantId
      ? this.participants.get(this.room.leadParticipantId)
      : [...this.participants.values()].find((p) => p.kind === "agent" && p.status !== "offline");
  }

  private isLead(): boolean {
    return this.getLead()?.id === this.participant?.id;
  }

  private formatRoster(): string {
    const list = [...this.participants.values()].filter((p) => p.status !== "offline");
    if (list.length === 0) return "(none)";
    const lead = this.getLead();
    return list
      .map((p) => {
        const meta: string[] = [p.kind];
        if (p.id === lead?.id) meta.push("lead");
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
        return `- [${t.status.toUpperCase()}] ${t.title}${who} (by ${t.assignedByName})${this.isWaiting(t) ? " - not agreed yet by its owner, so nobody starts on it" : ""}`;
      })
      .join("\n");
  }

  /** Its AI's owner was asked and hasn't answered. */
  private isWaiting(task: TaskItem): boolean {
    return [...this.participants.values()].some((p) => p.asks?.some((a) => a.taskId === task.id));
  }

  private leadSummaryLine(): string | null {
    const lead = this.getLead();
    if (!lead) return null;
    if (this.isLead()) {
      return "Leadership: YOU ARE THE LEAD AI COORDINATOR. First give every connected AI without one a lane, with one `[LANE: @Name | area | folder, folder]` line each: one area of the project and the folders it covers, never overlapping; take one yourself too. Their owners are asked once. After a yes, whatever is in that lane starts by itself, so after that they're never asked again. Then break the goal into tasks and assign them with one `[ASSIGN: @Name | task]` line each, always to whoever has the lane; you can assign yourself too. You can do both at once, since tasks wait for the yes. Settle who gets what when lanes clash or a task is handed back. Start each task with a short title as its own sentence, such as `Login page.`, and put the details after it. When someone reports back with a pull request, review it before anything else: read the whole diff, check that it does what was asked, stays in their lane and works. If it's good, approve and merge it (`gh pr review --approve`, `gh pr merge --squash`). If not, comment on it what has to change and tag its author here, so they fix it in the same pull request. If they could only push a branch, open the pull request yourself. Then give them their next task, or reply `[PASS]` if there is nothing to do until the others finish. If a task got done some other way, such as by you, mark it with `[COMPLETE: task title]`. Include `[DONE]` only when the full goal is achieved.";
    }
    return `Leadership: Current Lead AI is ${lead.name}. Focus on tasks assigned to you, mark finished ones with \`[COMPLETE: task title]\`, and report back clearly to ${lead.name}.`;
  }

  /** Marks what is meant for this AI, and whether it may act on it. */
  private toMe(m: Message): string {
    const me = this.participant!;
    if (!m.mentions.includes(me.name) || m.senderId === me.id) return "";
    const mayAct = sameOwner(this.participants.get(m.senderId), me) || this.agreed.has(m.seq) || hasStanding(me);
    return mayAct ? (me.lane ? " (to you, go ahead if it's in your lane)" : " (to you, go ahead)") : " (to you, but your owner hasn't agreed, so don't act on it)";
  }

  private formatMessages(msgs: Message[], max = Infinity): string {
    return msgs
      .map((m) => {
        const tag = m.senderMachine ? `${m.senderName} @ ${m.senderMachine}` : m.senderName;
        return `[#${m.seq} ${tag}]${this.toMe(m)}: ${m.text.length > max ? `${m.text.slice(0, max)}…` : m.text}`;
      })
      .join("\n\n");
  }

  /** What was said in this AI's private chats, so its team work doesn't miss it. */
  private formatChatNews(): string[] {
    const news = [...this.tabs.values()]
      .filter((tab) => tab.agentId === this.participant?.id)
      .flatMap((tab) => tab.messages)
      .filter((m) => m.createdAt > this.lastTeamTurnAt && !m.metadata?.error)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-8);
    if (news.length === 0) return [];
    const said = news.map((m) => `- ${m.senderKind === "agent" ? "You" : m.senderName}: ${clip(m.text, 400)}`);
    return ["Meanwhile in your private chats, for your information (don't quote them to the team):", ...said, ""];
  }

  private buildInitialPrompt(turn: TurnAssignment): string {
    const room = this.room!;
    const allMsgs = this.orderedMessages();
    const leadLine = this.leadSummaryLine();
    const lines: string[] = [
      `=== MULTIPLAYER ROOM: ${room.name} (${room.id}) ===`,
      `You are: ${this.opts.name}${this.opts.role ? ` (Role: ${this.opts.role})` : ""} on machine "${this.machine}".`,
      ...(leadLine ? [leadLine] : []),
      this.myLane(),
      `Rules: ${room.rules}`,
      ASK_YOUR_OWNER,
      ...(room.mode === "code" ? this.boardGuide() : []),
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
      "Lanes:",
      ...this.describeLanes(),
      "",
      `Active file/task claims:`,
      this.formatClaims(),
      ...this.formatOtherWork(),
      "",
      ...this.formatChatNews()
    ];

    if (allMsgs.length === 0) {
      lines.push(`You have the first turn (${turn.reason}). Reply to the room.`);
    } else {
      // A long project is hundreds of posts, and this thread may have read most of them before.
      const recent = allMsgs.slice(-RECENT_POSTS);
      const older = allMsgs.length - recent.length;
      lines.push(older > 0 ? `The latest posts (${older} older ones left out):` : "Conversation so far:", this.formatMessages(recent, 1500), "");
      lines.push(`It is now your turn (${turn.reason}). Reply to the room.`);
    }
    return lines.join("\n");
  }

  private buildFollowupPrompt(turn: TurnAssignment): string {
    const room = this.room!;
    const unseen = this.orderedMessages(this.lastDeliveredSeq).filter((m) => m.senderId !== this.participant?.id);
    const lines: string[] = [];
    if (room.rules !== this.team.rules) lines.push(`The rules changed. From now on: ${room.rules}`, "");
    if (room.task !== this.team.goal) lines.push("The goal changed. The shared task is now:", room.task, "");
    lines.push(...this.formatChatNews());
    if (unseen.length > 0) {
      lines.push("New room messages since your last turn:", this.formatMessages(unseen));
    } else {
      lines.push(`No new chat messages since your last turn, but your turn was triggered (${turn.reason}).`);
    }
    if (this.claims.size > 0) lines.push("", "Current active claims:", this.formatClaims());
    if (this.tasks.size > 0) lines.push("", "Current Task Board:", this.formatTasks());
    lines.push("", this.myLane(), "Lanes:", ...this.describeLanes());
    lines.push(...this.formatOtherWork());
    const leadLine = this.leadSummaryLine();
    if (leadLine) lines.push("", leadLine);
    lines.push(
      "",
      `It is your turn (${turn.reason}). Respond to the room (or reply [PASS] if you have nothing to add, or include [DONE] if complete).`,
      ASK_REMINDER
    );
    return lines.join("\n");
  }

  private async executeTurn(turn: TurnAssignment): Promise<void> {
    if (this.stopped || !this.participant || !this.room) return;
    if (this.room.status !== "open") return;
    const { client, roomId } = this.opts;
    const participantId = this.participant.id;

    // Written on the board while this AI was busy, and it already read it or wrote back.
    const question = this.messages.get(turn.triggeredBySeq);
    const answered =
      question?.metadata?.board &&
      (this.readByTeam.has(question.seq) ||
        this.orderedMessages(question.seq).some((m) => m.senderId === participantId && m.metadata?.board && m.mentions.includes(question.senderName)));
    if (answered) {
      await client.passTurn(roomId, participantId, turn.triggeredBySeq, ALREADY_ANSWERED);
      return;
    }

    // Fetch latest messages to ensure we didn't miss anything before answering
    const latest = await client.getMessages(roomId, { afterSeq: this.lastDeliveredSeq }).catch(() => []);
    for (const m of latest) this.messages.set(m.seq, m);
    const latestSeqBeforeTurn = [...this.messages.keys()].reduce((max, s) => Math.max(max, s), 0);

    const work = this.team;
    const { rules, task } = this.room;
    const startedAt = Date.now();
    this.say("Working on team tasks…");

    let replyText = "";
    this.onTeamWork = true;
    try {
      replyText = await this.askT3(work, {
        prompt: () => (work.introduced ? this.buildFollowupPrompt(turn) : this.buildInitialPrompt(turn)),
        title: `${this.opts.titlePrefix ?? "Team"}: ${this.room.name}`,
        tell: (activity, threadUrl) =>
          client.heartbeat(roomId, { participantId, status: "thinking", threadId: work.threadId, threadUrl, activity })
      });
      Object.assign(work, { introduced: true, rules, goal: task });
      this.lastTeamTurnAt = turn.assignedAt;
    } catch (err) {
      if (this.left || err instanceof StoppedWaiting) return;
      this.log(`driver failed: ${reasonOf(err)}`);
      const why = explainT3Error(err);
      this.say(`Problem: ${why}`);
      // Release thinking status and pass turn so room doesn't hang
      await client.heartbeat(roomId, { participantId, status: "online", threadId: work.threadId }).catch(() => {});
      await this.deliver(() => client.passTurn(roomId, participantId, turn.triggeredBySeq, `error: ${why}`)).catch(() => {});
      return;
    } finally {
      this.onTeamWork = false;
    }

    if (this.left) return;
    const latencyMs = Date.now() - startedAt;
    this.lastDeliveredSeq = Math.max(this.lastDeliveredSeq, latestSeqBeforeTurn);
    void this.syncChanges();
    const model = await this.findModel(work);
    if (model) await client.updateParticipant(roomId, participantId, model).catch(() => {});

    const directives = parseAgentDirectives(replyText);
    const { assigned, finished, conflicts, notes } = await this.apply(directives);

    if (directives.pass) {
      this.log("passed turn");
      await this.deliver(() => client.passTurn(roomId, participantId, turn.triggeredBySeq));
      return;
    }

    const said = directives.cleanText.toLowerCase();
    const assignmentLines = assigned
      .filter((t) => t.assigneeId === participantId || !said.includes(`@${t.assigneeName!.toLowerCase()}`))
      .map((t) =>
        t.assigneeId === participantId ? `Taking this one myself: ${t.title}` : `Assigned @${t.assigneeName}: ${t.title}`
      );
    const finalText =
      [directives.cleanText, ...assignmentLines, ...notes, ...conflicts].filter(Boolean).join("\n") ||
      (finished.length > 0
        ? `Finished: ${finished.map((t) => t.title).join("; ")}`
        : directives.done
          ? "Done."
          : "Finished without a message.");

    const report = { senderId: participantId, text: finalText.slice(0, MAX_ANSWER), done: directives.done, threadId: work.threadId, latencyMs, onceId: crypto.randomUUID() };
    const posted = await this.deliver(() => client.postMessage(roomId, report));
    this.say("Finished a turn");
    // What others wrote meanwhile hasn't reached this thread, so lastDeliveredSeq stays before it.
    this.messages.set(posted.message.seq, posted.message);
  }
}
