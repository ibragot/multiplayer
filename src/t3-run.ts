import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { ModelChoice } from "./protocol.js";

/** The project was closed while the AI's owner still had a question to answer. */
export class StoppedWaiting extends Error {
  constructor() {
    super("Nobody waits for this answer any more.");
  }
}

export interface T3Progress {
  threadId: string;
  /** Opens the thread in T3 Code. */
  url?: string;
  /** The latest note the AI wrote while working. */
  text?: string;
  /** The AI stopped to ask its owner something in T3 Code. */
  needsInput?: boolean;
}

export interface T3TurnRequest {
  /** Continue this thread. Without it a new thread is started. */
  threadId?: string;
  project?: string;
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
  /** Nobody waits for the reply any more. */
  signal?: AbortSignal;
}

export interface T3TurnResult {
  threadId: string;
  text: string;
  waitingForInput?: boolean;
  raw?: unknown;
}

export interface T3RunnerDeps {
  spawn: (bin: string, args: string[], options: SpawnOptions) => ChildProcess;
  bin: string;
  timeoutMs: number;
  /** How often to look at what the AI is doing. 0 turns live progress off. */
  pollMs: number;
  /** Folders of the projects in T3 Code, latest used first. */
  projects?: (baseDir?: string) => Promise<string[]>;
}

/** Runs T3 Code threads through the `t3` CLI and reports what the AI is doing along the way. */
export function createT3Runner(deps: T3RunnerDeps) {
  type Json = Record<string, any>;
  type Exec = { code: number | null; stdout: string; stderr: string };

  const exec = (
    args: string[],
    input: string,
    timeoutMs: number,
    onStderr?: (text: string) => void
  ): Promise<Exec> =>
    new Promise((resolve, reject) => {
      const child: ChildProcess = deps.spawn(deps.bin, args, { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(
        () =>
          settle(() => {
            child.kill("SIGTERM");
            reject(new Error("t3 timed out after " + Math.round(timeoutMs / 1000) + "s"));
          }),
        timeoutMs
      );
      child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr!.on("data", (chunk: Buffer) => {
        err.push(chunk);
        if (onStderr) onStderr(Buffer.concat(err).toString("utf8"));
      });
      child.on("error", (e) => settle(() => reject(e)));
      child.on("close", (code) =>
        settle(() =>
          resolve({
            code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8")
          })
        )
      );
      // A command that exits early closes its stdin; the exit code tells the story.
      child.stdin!.on("error", () => {});
      child.stdin!.end(input, "utf8");
    });

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const failed = (res: Exec) => res.code !== 0 && res.code !== 2;
  const said = (res: Exec) => res.stderr + "\n" + res.stdout;
  const threadLine = (text: string): string => {
    const match = text.match(/^Thread[ \t]+(\S+)[ \t]*$/m);
    return match ? match[1]! : "";
  };

  const parse = (stdout: string, stderr: string, fallbackThreadId?: string): T3TurnResult => {
    const trimmed = stdout.trim();
    let obj: Json | null = null;
    const tryParse = (raw: string) => {
      try {
        const value = JSON.parse(raw);
        // Only take JSON that looks like the CLI's own output: a reply can be JSON too.
        const ours = value && typeof value === "object" && !Array.isArray(value);
        if (ours && (value.threadId || value.id || value.thread || value.reply || value.text)) obj = value;
      } catch {
        // plain text reply
      }
    };
    if (trimmed) {
      tryParse(trimmed);
      if (!obj) {
        for (const line of trimmed.split("\n").reverse()) {
          if (line.trim().startsWith("{")) tryParse(line.trim());
          if (obj) break;
        }
      }
    }
    if (!obj) {
      return { threadId: fallbackThreadId || threadLine(stderr) || threadLine(stdout), text: trimmed };
    }
    const json: Json = obj;
    const threadId =
      json.threadId ||
      json.id ||
      (json.thread && (json.thread.threadId || json.thread.id)) ||
      threadLine(stderr) ||
      fallbackThreadId ||
      "";
    const fromMessages = Array.isArray(json.messages)
      ? json.messages.filter((m: Json) => m && m.role === "assistant" && m.text).map((m: Json) => m.text)
      : [];
    const candidates = [
      json.reply,
      json.text,
      json.content,
      json.output,
      json.response,
      json.message && json.message.text,
      json.message && json.message.content,
      fromMessages[fromMessages.length - 1]
    ];
    const text = candidates.find((c) => typeof c === "string" && c.trim()) || "";
    return { threadId, text: text.trim(), waitingForInput: Boolean(json.waitingForInput), raw: json };
  };

  const baseArgs = (baseDir?: string) => (baseDir ? ["--base-dir", baseDir] : []);

  const show = async (threadId: string, baseDir?: string): Promise<Json | null> => {
    const args = ["thread", "show", ...baseArgs(baseDir), "--json", "--messages", "3", threadId];
    const res = await exec(args, "", 15_000).catch(() => null);
    if (!res || res.code !== 0) return null;
    try {
      const value = JSON.parse(res.stdout);
      return value && value.thread ? value : null;
    } catch {
      return null;
    }
  };

  const lastReply = (snapshot: Json, runId?: string | null): string => {
    const texts = (snapshot.messages || []).filter(
      (m: Json) => m.role === "assistant" && m.text && (!runId || m.runId === runId)
    );
    return texts.length ? String(texts[texts.length - 1].text).trim() : "";
  };

  /** Reports the AI's latest note every few seconds until `stop()`. */
  const watch = (onProgress: ((p: T3Progress) => void) | undefined, baseDir?: string) => {
    let threadId = "";
    let running = false;
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        const snapshot = await show(threadId, baseDir);
        if (stopped) return;
        if (snapshot && snapshot.thread.activeRunId) {
          onProgress!({
            threadId,
            url: snapshot.thread.link,
            text: lastReply(snapshot, snapshot.thread.activeRunId),
            needsInput: snapshot.thread.pendingRequestCount > 0
          });
        }
        await sleep(deps.pollMs);
      }
    };
    return {
      follow(id: string) {
        if (!onProgress || deps.pollMs <= 0 || running || !id) return;
        running = true;
        threadId = id;
        void loop();
      },
      stop() {
        stopped = true;
      }
    };
  };

  /**
   * The AI asked its owner a question in T3 Code: wait for the answer, then for the reply. The owner may
   * take as long as they like; only the AI's own time counts.
   */
  const waitForAnswer = async (threadId: string, deadline: number, req: T3TurnRequest): Promise<string | null> => {
    let misses = 0;
    let lookedAt = Date.now();
    while (Date.now() < deadline && misses < 5 && !req.signal?.aborted) {
      const snapshot = await show(threadId, req.baseDir);
      if (!snapshot) {
        misses++;
      } else {
        misses = 0;
        const needsInput = snapshot.thread.pendingRequestCount > 0;
        if (needsInput) deadline += Date.now() - lookedAt;
        if (!needsInput && !snapshot.thread.activeRunId) return lastReply(snapshot, snapshot.thread.latestRunId);
        if (req.onProgress) {
          req.onProgress({
            threadId,
            url: snapshot.thread.link,
            text: lastReply(snapshot, snapshot.thread.activeRunId),
            needsInput
          });
        }
      }
      lookedAt = Date.now();
      await sleep(Math.max(deps.pollMs, 250));
    }
    return null;
  };

  /**
   * T3 Code takes whatever is sent to a thread with an open question for the answer to it. So news from the
   * team waits until its owner has answered.
   */
  const untilAnswered = async (threadId: string, req: T3TurnRequest): Promise<void> => {
    while (!req.signal?.aborted) {
      const snapshot = await show(threadId, req.baseDir);
      if (!snapshot || !(snapshot.thread.pendingRequestCount > 0)) return;
      req.onProgress?.({ threadId, url: snapshot.thread.link, text: lastReply(snapshot, snapshot.thread.activeRunId), needsInput: true });
      await sleep(Math.max(deps.pollMs, 250));
    }
    throw new StoppedWaiting();
  };

  /**
   * Models used in this project before, latest first. The CLI has no list of all of them, so for a
   * project nobody has chatted in yet these are the ones used in the latest other project.
   */
  const models = async (project: string, baseDir?: string): Promise<ModelChoice[]> => {
    const here = await modelsIn(project, baseDir);
    if (here.length > 0) return here;
    const others = (await deps.projects?.(baseDir).catch(() => [])) ?? [];
    for (const other of others.filter((p) => p !== project).slice(0, 8)) {
      const found = await modelsIn(other, baseDir);
      if (found.length > 0) return found;
    }
    return [];
  };

  const modelsIn = async (project: string, baseDir?: string): Promise<ModelChoice[]> => {
    const args = ["thread", "list", ...baseArgs(baseDir), "--project", project, "--json"];
    const res = await exec(args, "", 15_000).catch(() => null);
    if (!res || res.code !== 0) return [];
    try {
      const seen = new Map<string, ModelChoice>();
      for (const t of JSON.parse(res.stdout) as Json[]) {
        if (!t || !t.providerInstanceId || !t.model) continue;
        const key = `${t.providerInstanceId} ${t.model}`;
        if (!seen.has(key)) seen.set(key, { provider: t.providerInstanceId, model: t.model });
      }
      return [...seen.values()];
    } catch {
      return [];
    }
  };

  /** What stops T3 Code from answering here, if anything. */
  const check = async (): Promise<string | null> => {
    try {
      await exec(["--version"], "", 20_000);
      return null;
    } catch (err) {
      return /timed out/.test(String(err)) ? "T3 Code isn't answering. Quit it, open it again, then try again." : explain(err);
    }
  };

  /** Whether the T3 Code app is open. Its command line tool can't do anything without it. */
  const running = async (project: string, baseDir?: string): Promise<boolean> => {
    const args = ["thread", "list", ...baseArgs(baseDir), "--project", project, "--json"];
    const res = await exec(args, "", 20_000).catch(() => null);
    return !res || !/No running T3 Code server/i.test(said(res));
  };

  /** Switches a thread to another model, or just reports the one it uses. */
  const configure = async (threadId: string, choice?: ModelChoice, baseDir?: string): Promise<ModelChoice | null> => {
    const args = ["thread", "configure", ...baseArgs(baseDir)];
    if (choice) args.push("--provider", choice.provider, "--model", choice.model);
    const res = await exec([...args, "--json", threadId], "", 15_000);
    if (res.code !== 0) throw new Error("t3 thread configure failed: " + said(res).trim());
    const now = JSON.parse(res.stdout);
    return now.instanceId && now.model ? { provider: now.instanceId, model: now.model } : null;
  };

  const turn = async (req: T3TurnRequest): Promise<T3TurnResult> => {
    const timeoutMs = req.timeoutMs || deps.timeoutMs;
    if (req.threadId) await untilAnswered(req.threadId, req);
    const deadline = Date.now() + timeoutMs;
    const progress = watch(req.onProgress, req.baseDir);
    try {
      let res: Exec;
      if (req.threadId) {
        progress.follow(req.threadId);
        const args = ["thread", "send", ...baseArgs(req.baseDir), "--wait", "--json", req.threadId, "-"];
        res = await exec(args, req.message, timeoutMs);
        if (failed(res)) throw new Error("t3 thread send failed: " + (said(res).trim() || "exit code " + res.code));
      } else {
        const project = req.project || ".";
        const start = (provider?: string, model?: string) => {
          const args = ["thread", "start", ...baseArgs(req.baseDir)];
          if (req.title) args.push("--title", req.title);
          if (provider) args.push("--provider", provider);
          if (model) args.push("--model", model);
          for (const option of req.options || []) args.push("--option", option);
          if (req.worktree) args.push("--worktree", req.worktree);
          if (req.branch) args.push("--branch", req.branch);
          // Without --json the CLI prints the thread id right away, which is what
          // lets us follow along. The reply still arrives alone on stdout.
          args.push("--wait", project, "-");
          return exec(args, req.message, timeoutMs, (stderr) => progress.follow(threadLine(stderr)));
        };
        res = await start(req.provider, req.model);
        if (failed(res) && /project.*not found|not a.*project/i.test(said(res))) {
          await exec(["project", "add", ...baseArgs(req.baseDir), project], "", 15_000).catch(() => null);
          res = await start(req.provider, req.model);
        }
        if (failed(res) && !req.provider && !req.model && /modelSelection|default model/i.test(said(res))) {
          const [recent] = await models(project, req.baseDir);
          if (recent) res = await start(recent.provider, recent.model);
        }
        if (failed(res)) throw new Error("t3 thread start failed: " + (said(res).trim() || "exit code " + res.code));
      }

      const result = parse(res.stdout, res.stderr, req.threadId);
      if (!result.threadId) throw new Error("t3 did not say which thread it started: " + res.stdout.slice(0, 300));
      if (res.code === 2) {
        progress.stop();
        result.waitingForInput = true;
        const reply = await waitForAnswer(result.threadId, deadline, req);
        if (reply !== null) {
          result.text = reply;
          result.waitingForInput = false;
        } else if (req.signal?.aborted) throw new StoppedWaiting();
      }
      return result;
    } finally {
      progress.stop();
    }
  };

  /** Turns a raw failure into something a person can act on. */
  const explain = (error: unknown): string => {
    const raw = error instanceof Error ? error.message : String(error);
    if (/ENOENT/.test(raw)) {
      return "T3 Code wasn't found on this computer. Get it from t3.codes, open it once, then try again.";
    }
    if (/modelSelection|default model/i.test(raw)) {
      return "T3 Code doesn't know which AI to use yet. Send one message in T3 Code itself, then try again.";
    }
    if (/timed out/.test(raw)) {
      return "It took too long to answer. The work may still be running in T3 Code.";
    }
    const line = raw
      .replace(/^t3 thread (?:start|send|configure) failed:\s*/, "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !/^Thread\s+\S+$/.test(l))
      ?.replace(/^Thread \S+ stopped with status (\w+)(?:: |\.$)/, (_m, status) => (/: /.test(_m) ? "" : `The run ended early (${status}).`));
    return (line || "T3 Code stopped without saying why.").slice(0, 300);
  };

  return { turn, models, configure, check, running, parse, explain };
}
