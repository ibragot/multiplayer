import { spawnT3 } from "./command.js";
import type { ModelChoice } from "./protocol.js";
import { listProjects } from "./projects.js";
import { T3Progress, T3TurnResult, createT3Runner } from "./t3-run.js";
import { stopThread } from "./t3-stop.js";

export interface StartThreadOptions {
  project: string;
  message: string;
  title?: string;
  provider?: string;
  model?: string;
  options?: string[];
  worktree?: string;
  branch?: string;
  baseDir?: string;
  timeoutMs?: number;
  onProgress?: (progress: T3Progress) => void;
  signal?: AbortSignal;
}

export interface SendThreadOptions {
  threadId: string;
  message: string;
  baseDir?: string;
  timeoutMs?: number;
  onProgress?: (progress: T3Progress) => void;
  signal?: AbortSignal;
}

export type AgentTurnResult = T3TurnResult;

export interface AgentDriver {
  start(options: StartThreadOptions): Promise<AgentTurnResult>;
  send(options: SendThreadOptions): Promise<AgentTurnResult>;
  models?(project: string, baseDir?: string): Promise<ModelChoice[]>;
  configure?(threadId: string, choice?: ModelChoice, baseDir?: string): Promise<ModelChoice | null>;
  /** Stops whatever the AI is doing in a thread. */
  halt?(threadId: string, baseDir?: string): Promise<unknown>;
}

export interface T3DriverConfig {
  t3Bin?: string;
  defaultTimeoutMs?: number;
  pollMs?: number;
}

/** Coding tasks take a while, so give up only when something is clearly stuck. */
export const DEFAULT_TURN_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_POLL_MS = 3000;

export class T3AgentDriver implements AgentDriver {
  private readonly runner: ReturnType<typeof createT3Runner>;

  constructor(config: T3DriverConfig = {}) {
    this.runner = createT3Runner({
      spawn: spawnT3,
      bin: config.t3Bin ?? process.env.T3_BIN ?? "t3",
      timeoutMs: config.defaultTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      pollMs: config.pollMs ?? Number(process.env.MULTIPLAYER_POLL_MS || DEFAULT_POLL_MS),
      projects: async (baseDir) => (await listProjects(baseDir)).map((p) => p.path)
    });
  }

  start(options: StartThreadOptions): Promise<AgentTurnResult> {
    return this.runner.turn(options);
  }

  send(options: SendThreadOptions): Promise<AgentTurnResult> {
    return this.runner.turn(options);
  }

  models(project: string, baseDir?: string): Promise<ModelChoice[]> {
    return this.runner.models(project, baseDir);
  }

  configure(threadId: string, choice?: ModelChoice, baseDir?: string): Promise<ModelChoice | null> {
    return this.runner.configure(threadId, choice, baseDir);
  }

  halt(threadId: string, baseDir?: string): Promise<boolean> {
    return stopThread(threadId, baseDir);
  }
}

const { parse, explain } = createT3Runner({ spawn: spawnT3, bin: "", timeoutMs: 0, pollMs: 0 });

/** Why no AI can run on this computer, if so. */
export function t3Problem(): Promise<string | null> {
  return createT3Runner({ spawn: spawnT3, bin: process.env.T3_BIN ?? "t3", timeoutMs: 0, pollMs: 0 }).check();
}

/** Looks for problems before anyone sends a first message. `fatal` ones can't be fixed while this runs. */
export async function checkT3(project: string, baseDir?: string): Promise<{ fatal?: string; note?: string }> {
  const { check, running } = createT3Runner({ spawn: spawnT3, bin: process.env.T3_BIN ?? "t3", timeoutMs: 0, pollMs: 0 });
  const [fatal, open] = await Promise.all([check(), running(project, baseDir)]);
  if (fatal) return { fatal };
  return open ? {} : { note: "T3 Code isn't open. Open it, or your AI can't answer." };
}

export const parseT3Output = parse;
/** A failure in words the owner can act on. */
export const explainT3Error = explain;
