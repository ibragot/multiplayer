import { spawn } from "node:child_process";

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
}

export interface SendThreadOptions {
  threadId: string;
  message: string;
  baseDir?: string;
  timeoutMs?: number;
}

export interface AgentTurnResult {
  threadId: string;
  text: string;
  waitingForInput?: boolean;
  raw?: unknown;
}

export interface AgentDriver {
  start(options: StartThreadOptions): Promise<AgentTurnResult>;
  send(options: SendThreadOptions): Promise<AgentTurnResult>;
}

export interface T3DriverConfig {
  t3Bin?: string;
  defaultTimeoutMs?: number;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runT3Command(
  t3Bin: string,
  args: string[],
  stdinText: string,
  timeoutMs: number
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(t3Bin, args, {
      stdio: ["pipe", "pipe", "pipe"]
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            child.kill("SIGTERM");
            reject(new Error(`t3 command timed out after ${timeoutMs}ms: ${t3Bin} ${args.join(" ")}`));
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8")
      });
    });

    child.stdin.write(stdinText, "utf8");
    child.stdin.end();
  });
}

function extractTextFromJson(obj: Record<string, unknown>): string | undefined {
  for (const key of ["reply", "text", "content", "output", "response"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }

  if (obj.message && typeof obj.message === "object" && obj.message !== null) {
    const msg = obj.message as Record<string, unknown>;
    if (typeof msg.text === "string" && msg.text.trim()) return msg.text.trim();
    if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
  }

  if (Array.isArray(obj.messages)) {
    for (let i = obj.messages.length - 1; i >= 0; i--) {
      const m = obj.messages[i] as Record<string, unknown> | undefined;
      if (!m) continue;
      if (m.role === "assistant" && typeof m.text === "string" && m.text.trim()) {
        return m.text.trim();
      }
    }
  }

  return undefined;
}

function extractThreadIdFromJson(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.threadId === "string" && obj.threadId.trim()) return obj.threadId.trim();
  if (typeof obj.id === "string" && obj.id.trim()) return obj.id.trim();
  if (obj.thread && typeof obj.thread === "object" && obj.thread !== null) {
    const t = obj.thread as Record<string, unknown>;
    if (typeof t.threadId === "string" && t.threadId.trim()) return t.threadId.trim();
    if (typeof t.id === "string" && t.id.trim()) return t.id.trim();
  }
  return undefined;
}

function parseThreadIdFromText(text: string): string | undefined {
  const match = text.match(/^Thread\s+(\S+)/m);
  return match?.[1]?.trim();
}

export function parseT3Output(
  stdout: string,
  stderr: string,
  fallbackThreadId?: string
): AgentTurnResult {
  const trimmedOut = stdout.trim();
  let parsedJson: Record<string, unknown> | undefined;

  if (trimmedOut) {
    try {
      const parsed = JSON.parse(trimmedOut) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        parsedJson = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to line-delimited JSON (take last JSON object line) or plain text
      const lines = trimmedOut.split("\n").reverse();
      for (const line of lines) {
        const candidate = line.trim();
        if (!candidate.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(candidate) as unknown;
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            parsedJson = parsed as Record<string, unknown>;
            break;
          }
        } catch {
          // continue
        }
      }
    }
  }

  if (parsedJson) {
    const threadId =
      extractThreadIdFromJson(parsedJson) ??
      parseThreadIdFromText(stderr) ??
      fallbackThreadId ??
      "";
    const text = extractTextFromJson(parsedJson) ?? "";
    const waitingForInput = Boolean(parsedJson.waitingForInput);
    return { threadId, text, waitingForInput, raw: parsedJson };
  }

  const threadId =
    parseThreadIdFromText(stderr) ??
    parseThreadIdFromText(stdout) ??
    fallbackThreadId ??
    "";
  return {
    threadId,
    text: trimmedOut
  };
}

export class T3AgentDriver implements AgentDriver {
  private readonly t3Bin: string;
  private readonly defaultTimeoutMs: number;

  constructor(config: T3DriverConfig = {}) {
    this.t3Bin = config.t3Bin ?? process.env.T3_BIN ?? "t3";
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 5 * 60 * 1000;
  }

  private async detectProjectModel(
    project: string,
    baseDir?: string
  ): Promise<{ provider: string; model: string } | null> {
    const args = ["thread", "list", "--project", project, "--json"];
    if (baseDir) args.push("--base-dir", baseDir);
    const res = await runT3Command(this.t3Bin, args, "", 15_000).catch(() => null);
    if (!res || res.code !== 0) return null;
    try {
      const list = JSON.parse(res.stdout.trim()) as Array<Record<string, unknown>>;
      if (!Array.isArray(list)) return null;
      for (const item of list) {
        const provider = item.providerInstanceId;
        const model = item.model;
        if (typeof provider === "string" && provider && typeof model === "string" && model) {
          return { provider, model };
        }
      }
    } catch {
      // ignore parse failures
    }
    return null;
  }

  async start(options: StartThreadOptions): Promise<AgentTurnResult> {
    const buildArgs = (provider?: string, model?: string): string[] => {
      const args = ["thread", "start"];
      if (options.baseDir) args.push("--base-dir", options.baseDir);
      if (options.title) args.push("--title", options.title);
      if (provider) args.push("--provider", provider);
      if (model) args.push("--model", model);
      if (options.options) {
        for (const opt of options.options) {
          args.push("--option", opt);
        }
      }
      if (options.worktree) args.push("--worktree", options.worktree);
      if (options.branch) args.push("--branch", options.branch);
      args.push("--wait", "--json", options.project, "-");
      return args;
    };

    const timeout = options.timeoutMs ?? this.defaultTimeoutMs;
    let res = await runT3Command(
      this.t3Bin,
      buildArgs(options.provider, options.model),
      options.message,
      timeout
    );

    // If the folder isn't registered as a T3 Code project yet, add it automatically and retry.
    if (
      res.code !== 0 &&
      res.code !== 2 &&
      /project.*not found|not a.*project/i.test(`${res.stderr}\n${res.stdout}`)
    ) {
      await runT3Command(this.t3Bin, ["project", "add", options.project], "", 15_000).catch(
        () => null
      );
      res = await runT3Command(
        this.t3Bin,
        buildArgs(options.provider, options.model),
        options.message,
        timeout
      );
    }

    // If the project has no default model configured and none was specified,
    // inherit the most recently used thread's provider/model in this project.
    if (
      res.code !== 0 &&
      res.code !== 2 &&
      !options.provider &&
      !options.model &&
      /modelSelection|default model/i.test(`${res.stderr}\n${res.stdout}`)
    ) {
      const detected = await this.detectProjectModel(options.project, options.baseDir);
      if (detected) {
        res = await runT3Command(
          this.t3Bin,
          buildArgs(detected.provider, detected.model),
          options.message,
          timeout
        );
      }
    }

    // Exit code 2 means the thread paused waiting for an answer; still treat output as a reply
    if (res.code !== 0 && res.code !== 2) {
      const detail = (res.stderr || res.stdout || `exit code ${String(res.code)}`).trim();
      throw new Error(`t3 thread start failed: ${detail}`);
    }

    const parsed = parseT3Output(res.stdout, res.stderr);
    if (!parsed.threadId) {
      throw new Error(
        `t3 thread start succeeded but no threadId was found in output: ${res.stdout.slice(0, 300)}`
      );
    }
    if (res.code === 2) {
      parsed.waitingForInput = true;
    }
    return parsed;
  }

  async send(options: SendThreadOptions): Promise<AgentTurnResult> {
    const args = ["thread", "send"];
    if (options.baseDir) args.push("--base-dir", options.baseDir);
    args.push("--wait", "--json", options.threadId, "-");

    const res = await runT3Command(
      this.t3Bin,
      args,
      options.message,
      options.timeoutMs ?? this.defaultTimeoutMs
    );

    if (res.code !== 0 && res.code !== 2) {
      const detail = (res.stderr || res.stdout || `exit code ${String(res.code)}`).trim();
      throw new Error(`t3 thread send failed: ${detail}`);
    }

    const parsed = parseT3Output(res.stdout, res.stderr, options.threadId);
    if (res.code === 2) {
      parsed.waitingForInput = true;
    }
    return parsed;
  }
}
