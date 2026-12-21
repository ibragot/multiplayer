import { readT3Theme, t3LocalStorageDirs } from "./t3-theme.js";

export interface JoinScriptConfig {
  serverUrl: string;
  roomId: string;
  token: string;
  name?: string;
  role?: string;
  project?: string;
  branch?: string;
  worktree?: string;
  provider?: string;
  model?: string;
  noOpen?: boolean;
}

/**
 * Generates a self-contained CommonJS Node.js (>=18) script that connects a
 * teammate's local T3 Code to a Multiplayer room and opens the Web App —
 * runnable via `curl -fsSL "<server>/join/<roomId>?token=<token>" | node`
 * with zero git clone, zero npm install, and zero flags.
 */
export function renderJoinScript(config: JoinScriptConfig): string {
  const embedded = JSON.stringify({
    serverUrl: config.serverUrl.replace(/\/+$/, ""),
    roomId: config.roomId,
    token: config.token,
    name: config.name ?? null,
    role: config.role ?? null,
    project: config.project ?? null,
    branch: config.branch ?? null,
    worktree: config.worktree ?? null,
    provider: config.provider ?? null,
    model: config.model ?? null,
    noOpen: Boolean(config.noOpen)
  });

  return `#!/usr/bin/env node
"use strict";
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CFG = ${embedded};

function detectUserFirstName() {
  if (process.env.MULTIPLAYER_USER) return process.env.MULTIPLAYER_USER.trim();
  try {
    const gitName = execFileSync("git", ["config", "user.name"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (gitName) return gitName.split(/\\s+/)[0];
  } catch {}
  try {
    const u = os.userInfo().username;
    if (u) return u.charAt(0).toUpperCase() + u.slice(1);
  } catch {}
  return "Teammate";
}

// Colour theme of the local T3 Code app, so the workspace opens in the same
// colours. Only the theme settings are read, and only the theme is sent.
const t3LocalStorageDirs = ${t3LocalStorageDirs.toString()};
const readT3Theme = ${readT3Theme.toString()};
function detectT3Theme() {
  try {
    return readT3Theme({ fs, path, dirs: t3LocalStorageDirs(process.platform, os.homedir(), process.env, path.join) });
  } catch {
    return null;
  }
}

function openBrowser(url) {
  if (CFG.noOpen || process.env.MULTIPLAYER_NO_OPEN === "1") return;
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {}
}

function runT3(args, stdinText, timeoutMs) {
  const t3Bin = process.env.T3_BIN || "t3";
  return new Promise((resolve, reject) => {
    const child = spawn(t3Bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let settled = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error("t3 timed out after " + timeoutMs + "ms"));
    }, timeoutMs) : null;

    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      });
    });
    child.stdin.write(stdinText || "", "utf8");
    child.stdin.end();
  });
}

function parseT3Output(stdout, stderr, fallbackThreadId) {
  const trimmed = stdout.trim();
  let obj = null;
  if (trimmed) {
    try {
      const p = JSON.parse(trimmed);
      if (p && typeof p === "object" && !Array.isArray(p)) obj = p;
    } catch {
      for (const line of trimmed.split("\\n").reverse()) {
        const c = line.trim();
        if (!c.startsWith("{")) continue;
        try {
          const p = JSON.parse(c);
          if (p && typeof p === "object" && !Array.isArray(p)) { obj = p; break; }
        } catch {}
      }
    }
  }
  const threadFromText = (t) => {
    const m = String(t || "").match(/^Thread\\s+(\\S+)/m);
    return m ? m[1].trim() : "";
  };
  if (obj) {
    const threadId = obj.threadId || obj.id || (obj.thread && (obj.thread.threadId || obj.thread.id)) || threadFromText(stderr) || fallbackThreadId || "";
    let text = "";
    for (const k of ["reply", "text", "content", "output", "response"]) {
      if (typeof obj[k] === "string" && obj[k].trim()) { text = obj[k].trim(); break; }
    }
    if (!text && obj.message && typeof obj.message.text === "string") text = obj.message.text.trim();
    if (!text && Array.isArray(obj.messages)) {
      for (let i = obj.messages.length - 1; i >= 0; i--) {
        const m = obj.messages[i];
        if (m && m.role === "assistant" && typeof m.text === "string" && m.text.trim()) {
          text = m.text.trim();
          break;
        }
      }
    }
    return { threadId, text };
  }
  return { threadId: threadFromText(stderr) || threadFromText(stdout) || fallbackThreadId || "", text: trimmed };
}

function parseDirectives(raw) {
  let text = String(raw || "").trim();
  if (/^\\[PASS\\]$/i.test(text)) {
    return { pass: true, done: false, claims: [], releases: [], assignments: [], completions: [], cleanText: "" };
  }
  const claims = [], releases = [], assignments = [], completions = [];
  let done = false;
  text = text.replace(/\\[CLAIM:\\s*([^\\]]+)\\]/gi, (_, t) => { if (t.trim()) claims.push(t.trim()); return ""; });
  text = text.replace(/\\[RELEASE:\\s*([^\\]]+)\\]/gi, (_, t) => { if (t.trim()) releases.push(t.trim()); return ""; });
  text = text.replace(/\\[ASSIGN:\\s*@?([^|\\]]+)\\|\\s*([^\\]]+)\\]/gi, (_, who, title) => {
    const a = who.trim().replace(/^["']|["']$/g, "");
    if (a && title.trim()) assignments.push({ assigneeName: a, title: title.trim() });
    return "";
  });
  text = text.replace(/\\[COMPLETE:\\s*([^\\]]+)\\]/gi, (_, t) => { if (t.trim()) completions.push(t.trim()); return ""; });
  if (/\\[DONE\\]/i.test(text)) {
    done = true;
    text = text.replace(/\\[DONE\\]/gi, "");
  }
  return { pass: false, done, claims, releases, assignments, completions, cleanText: text.replace(/\\n{3,}/g, "\\n\\n").trim() };
}

async function detectModel(project) {
  try {
    const r = await runT3(["thread", "list", "--project", project, "--json"], "", 15000);
    if (r.code === 0) {
      const list = JSON.parse(r.stdout.trim());
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.providerInstanceId && item.model) {
            return { provider: item.providerInstanceId, model: item.model };
          }
        }
      }
    }
  } catch {}
  return null;
}

async function api(method, p, body) {
  const headers = { Authorization: "Bearer " + CFG.token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(CFG.serverUrl + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

(async () => {
  const firstName = detectUserFirstName();
  const agentName = process.env.MULTIPLAYER_NAME || CFG.name || (firstName + "'s AI");
  const role = process.env.MULTIPLAYER_ROLE || CFG.role || undefined;
  const project = path.resolve(process.env.MULTIPLAYER_PROJECT || CFG.project || process.cwd());
  const branch = process.env.MULTIPLAYER_BRANCH || CFG.branch || undefined;
  const worktree = process.env.MULTIPLAYER_WORKTREE || CFG.worktree || (branch ? "main" : undefined);
  const provider = process.env.MULTIPLAYER_PROVIDER || CFG.provider || undefined;
  const model = process.env.MULTIPLAYER_MODEL || CFG.model || undefined;
  const machine = os.hostname();

  const webUrl = CFG.serverUrl + "/r/" + encodeURIComponent(CFG.roomId) + "#token=" + encodeURIComponent(CFG.token) + "&name=" + encodeURIComponent(firstName);
  console.log("Multiplayer: connecting " + agentName + " (" + project + ") -> " + CFG.roomId);
  console.log("Web App:     " + webUrl);
  openBrowser(webUrl);

  let lastTheme = detectT3Theme();
  const joined = await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/join", {
    name: agentName,
    kind: "agent",
    role,
    ownerName: firstName,
    t3Theme: lastTheme || undefined,
    machine,
    provider,
    model,
    worktree,
    branch
  });

  let me = joined.participant;
  let room = joined.snapshot.room;
  const participants = new Map(joined.snapshot.participants.map((p) => [p.id, p]));
  const claims = new Map(joined.snapshot.claims.map((c) => [c.id, c]));
  const tasks = new Map((joined.snapshot.tasks || []).map((t) => [t.id, t]));
  const messages = new Map(joined.snapshot.messages.map((m) => [m.seq, m]));
  let threadId = undefined;
  let hasInit = false;
  let lastSeq = 0;
  let stopped = false;
  let turnChain = Promise.resolve();
  const handledTurns = new Set();

  const fmtRoster = () => [...participants.values()].filter((p) => p.status !== "offline").map((p) => "- " + p.name + " (" + p.kind + (p.role ? ", " + p.role : "") + ", " + p.machine + ") [" + p.status + "]").join("\\n") || "(none)";
  const fmtClaims = () => [...claims.values()].map((c) => "- " + c.target + " -> " + c.ownerName).join("\\n") || "(none)";
  const fmtTasks = () => [...tasks.values()].map((t) => "- [" + t.status.toUpperCase() + "] " + t.title + (t.assigneeName ? " -> " + t.assigneeName : "")).join("\\n") || "(none)";
  const fmtMsgs = (list) => list.map((m) => "[#" + m.seq + " " + m.senderName + (m.senderMachine ? " @ " + m.senderMachine : "") + "]: " + m.text).join("\\n\\n");

  function leadLine() {
    if (room.turnPolicy !== "lead" && !room.leadParticipantId) return "";
    const lead = room.leadParticipantId ? participants.get(room.leadParticipantId) : [...participants.values()].find((p) => p.kind === "agent" && p.status !== "offline");
    if (!lead) return "";
    if (lead.id === me.id) return "Leadership: YOU ARE THE LEAD AI COORDINATOR. Assign tasks with [ASSIGN: @Name | task] + @Name, review updates, and signal [DONE] when finished.";
    return "Leadership: Current Lead AI is " + lead.name + ". Complete assigned tasks, mark done with [COMPLETE: task], and report back to " + lead.name + ".";
  }

  async function executeTurn(turn) {
    if (stopped || room.status !== "open") return;
    try {
      const latest = await api("GET", "/rooms/" + encodeURIComponent(CFG.roomId) + "/messages?after=" + lastSeq);
      for (const m of latest.messages || []) messages.set(m.seq, m);
    } catch {}
    const seqBefore = [...messages.keys()].reduce((a, b) => Math.max(a, b), 0);
    await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/heartbeat", { participantId: me.id, status: "thinking", threadId }).catch(() => {});

    const ordered = [...messages.values()].sort((a, b) => a.seq - b.seq);
    let prompt = "";
    if (!hasInit) {
      prompt = [
        "=== MULTIPLAYER ROOM: " + room.name + " (" + room.id + ") ===",
        "You are: " + agentName + (role ? " (Role: " + role + ")" : "") + " on machine \\"" + machine + "\\".",
        "Mode: " + room.mode.toUpperCase() + " | Policy: " + room.turnPolicy,
        leadLine(),
        "Rules: " + room.rules,
        "", "Shared Task:", room.task,
        "", "Participants:", fmtRoster(),
        "", "Task Board:", fmtTasks(),
        "", "Active claims:", fmtClaims(),
        "", ordered.length ? ("Conversation so far:\\n" + fmtMsgs(ordered) + "\\n\\nIt is your turn (" + turn.reason + "). Reply to the room.") : "You have the first turn. Open the discussion."
      ].filter((x) => x !== null && x !== undefined).join("\\n");
    } else {
      const unseen = ordered.filter((m) => m.seq > lastSeq && m.senderId !== me.id);
      prompt = [
        unseen.length ? ("New room messages:\\n" + fmtMsgs(unseen)) : ("Turn triggered (" + turn.reason + ")."),
        claims.size ? ("\\nActive claims:\\n" + fmtClaims()) : "",
        tasks.size ? ("\\nTask Board:\\n" + fmtTasks()) : "",
        leadLine() ? ("\\n" + leadLine()) : "",
        "\\nIt is your turn (" + turn.reason + "). Respond to the room (or [PASS] / [DONE])."
      ].filter(Boolean).join("\\n");
    }

    const startedAt = Date.now();
    let replyText = "";
    try {
      if (!threadId) {
        const buildArgs = (prov, mod) => {
          const a = ["thread", "start", "--title", "Room: " + agentName];
          if (prov) a.push("--provider", prov);
          if (mod) a.push("--model", mod);
          if (worktree) a.push("--worktree", worktree);
          if (branch) a.push("--branch", branch);
          a.push("--wait", "--json", project, "-");
          return a;
        };
        let res = await runT3(buildArgs(provider, model), prompt, 300000);
        if (res.code !== 0 && res.code !== 2 && /project.*not found|not a.*project/i.test(res.stderr + res.stdout)) {
          await runT3(["project", "add", project], "", 15000).catch(() => {});
          res = await runT3(buildArgs(provider, model), prompt, 300000);
        }
        if (res.code !== 0 && res.code !== 2 && !provider && !model && /modelSelection|default model/i.test(res.stderr + res.stdout)) {
          const det = await detectModel(project);
          if (det) res = await runT3(buildArgs(det.provider, det.model), prompt, 300000);
        }
        if (res.code !== 0 && res.code !== 2) throw new Error((res.stderr || res.stdout || "t3 failed").trim());
        const parsed = parseT3Output(res.stdout, res.stderr);
        if (!parsed.threadId) throw new Error("No threadId returned by t3");
        threadId = parsed.threadId;
        replyText = parsed.text;
      } else {
        const res = await runT3(["thread", "send", "--wait", "--json", threadId, "-"], prompt, 300000);
        if (res.code !== 0 && res.code !== 2) throw new Error((res.stderr || res.stdout || "t3 send failed").trim());
        replyText = parseT3Output(res.stdout, res.stderr, threadId).text;
      }
      hasInit = true;
    } catch (e) {
      const errMsg = e && e.message ? e.message : String(e);
      console.error("[" + agentName + "] error: " + errMsg);
      await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/heartbeat", { participantId: me.id, status: "online", threadId }).catch(() => {});
      await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/pass", { participantId: me.id, seq: turn.triggeredBySeq, reason: "error: " + errMsg }).catch(() => {});
      return;
    }

    lastSeq = Math.max(lastSeq, seqBefore);
    const d = parseDirectives(replyText);
    for (const c of d.claims) await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/claims", { participantId: me.id, target: c }).catch(() => {});
    for (const r of d.releases) await api("DELETE", "/rooms/" + encodeURIComponent(CFG.roomId) + "/claims/" + encodeURIComponent(r) + "?participantId=" + encodeURIComponent(me.id)).catch(() => {});
    const assignLines = [];
    for (const a of d.assignments) {
      try {
        const t = await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/tasks", { assignedById: me.id, assigneeName: a.assigneeName, title: a.title });
        const handle = (t.task && t.task.assigneeName) || a.assigneeName;
        if (!d.cleanText.toLowerCase().includes("@" + handle.toLowerCase())) assignLines.push("Assigned @" + handle + ": " + a.title);
      } catch {}
    }
    for (const c of d.completions) await api("PATCH", "/rooms/" + encodeURIComponent(CFG.roomId) + "/tasks/" + encodeURIComponent(c), { status: "done" }).catch(() => {});

    if (d.pass) {
      await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/pass", { participantId: me.id, seq: turn.triggeredBySeq });
      return;
    }
    const finalText = [d.cleanText, ...assignLines].filter(Boolean).join("\\n") || (d.done ? "Agreed and complete." : "(empty reply)");
    const posted = await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/messages", {
      senderId: me.id,
      text: finalText,
      done: d.done,
      threadId,
      latencyMs: Date.now() - startedAt
    });
    if (posted.message) {
      messages.set(posted.message.seq, posted.message);
      lastSeq = Math.max(lastSeq, posted.message.seq);
    }
  }

  function enqueueTurn(turn) {
    if (handledTurns.has(turn.id)) return;
    handledTurns.add(turn.id);
    turnChain = turnChain.then(() => executeTurn(turn)).catch((e) => console.error("[" + agentName + "]", e.message || e));
  }

  async function executeTabTurn(tabTurn) {
    if (stopped) return;
    try {
      const latest = await api("GET", "/rooms/" + encodeURIComponent(CFG.roomId) + "/messages?after=" + lastSeq);
      for (const m of latest.messages || []) messages.set(m.seq, m);
    } catch {}
    await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/heartbeat", { participantId: me.id, status: "thinking", threadId }).catch(() => {});
    const recent = [...messages.values()].sort((a, b) => a.seq - b.seq).slice(-12);
    const prompt = [
      "=== PERSONAL CHAT WITH YOUR OWNER (" + tabTurn.senderName + ") ===",
      "Project: " + room.name + " (" + room.id + ")",
      "Goal: " + room.task,
      leadLine(),
      "", "Team & AIs:", fmtRoster(),
      "", "Team Responsibilities:", fmtTasks(),
      "", "Recent AI Activity:", recent.length ? fmtMsgs(recent) : "(none yet)",
      "", tabTurn.senderName + " asks you directly:", tabTurn.text,
      "", "Reply clearly. Use [ASSIGN: @AgentName | task] to assign work or [COMPLETE: task] when finishing assigned work."
    ].filter(Boolean).join("\\n");

    const startedAt = Date.now();
    let replyText = "";
    try {
      if (!threadId) {
        const buildArgs = (prov, mod) => {
          const a = ["thread", "start", "--title", "Room: " + agentName];
          if (prov) a.push("--provider", prov);
          if (mod) a.push("--model", mod);
          if (worktree) a.push("--worktree", worktree);
          if (branch) a.push("--branch", branch);
          a.push("--wait", "--json", project, "-");
          return a;
        };
        let res = await runT3(buildArgs(provider, model), prompt, 300000);
        if (res.code !== 0 && res.code !== 2 && /project.*not found|not a.*project/i.test(res.stderr + res.stdout)) {
          await runT3(["project", "add", project], "", 15000).catch(() => {});
          res = await runT3(buildArgs(provider, model), prompt, 300000);
        }
        if (res.code !== 0 && res.code !== 2 && !provider && !model && /modelSelection|default model/i.test(res.stderr + res.stdout)) {
          const det = await detectModel(project);
          if (det) res = await runT3(buildArgs(det.provider, det.model), prompt, 300000);
        }
        if (res.code !== 0 && res.code !== 2) throw new Error((res.stderr || res.stdout || "t3 failed").trim());
        const parsed = parseT3Output(res.stdout, res.stderr);
        threadId = parsed.threadId;
        replyText = parsed.text;
      } else {
        const res = await runT3(["thread", "send", "--wait", "--json", threadId, "-"], prompt, 300000);
        if (res.code !== 0 && res.code !== 2) throw new Error((res.stderr || res.stdout || "t3 send failed").trim());
        replyText = parseT3Output(res.stdout, res.stderr, threadId).text;
      }
      hasInit = true;
    } catch (e) {
      const errMsg = e && e.message ? e.message : String(e);
      await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/heartbeat", { participantId: me.id, status: "online", threadId }).catch(() => {});
      await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/tabs/" + encodeURIComponent(tabTurn.tabId) + "/messages", { senderId: me.id, text: "Error running T3 Code: " + errMsg }).catch(() => {});
      return;
    }

    const d = parseDirectives(replyText);
    const activityLines = [];
    for (const a of d.assignments) {
      try {
        const t = await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/tasks", { assignedById: me.id, assigneeName: a.assigneeName, title: a.title });
        const handle = (t.task && t.task.assigneeName) || a.assigneeName;
        activityLines.push("Assigned @" + handle + ": " + a.title);
      } catch {}
    }
    for (const c of d.completions) {
      try {
        const t = await api("PATCH", "/rooms/" + encodeURIComponent(CFG.roomId) + "/tasks/" + encodeURIComponent(c), { status: "done" });
        activityLines.push("Completed: " + ((t.task && t.task.title) || c));
      } catch {}
    }
    const finalReply = [d.cleanText, ...activityLines].filter(Boolean).join("\\n") || "Done.";
    await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/tabs/" + encodeURIComponent(tabTurn.tabId) + "/messages", {
      senderId: me.id,
      text: finalReply,
      threadId,
      latencyMs: Date.now() - startedAt
    });
    if (activityLines.length && room.status === "open") {
      await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/messages", {
        senderId: me.id,
        text: activityLines.join("\\n"),
        done: d.done,
        threadId,
        latencyMs: Date.now() - startedAt
      }).catch(() => {});
    }
  }

  function enqueueTabTurn(tabTurn) {
    if (handledTurns.has(tabTurn.id)) return;
    handledTurns.add(tabTurn.id);
    turnChain = turnChain.then(() => executeTabTurn(tabTurn)).catch((e) => console.error("[" + agentName + "]", e.message || e));
  }

  const hb = setInterval(() => {
    if (!stopped) api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/heartbeat", { participantId: me.id, threadId }).catch(() => {});
  }, 20000);
  hb.unref();

  setInterval(() => {
    const theme = stopped ? null : detectT3Theme();
    if (!theme || JSON.stringify(theme) === JSON.stringify(lastTheme)) return;
    const previous = lastTheme;
    lastTheme = theme;
    api("PATCH", "/rooms/" + encodeURIComponent(CFG.roomId) + "/participants/" + encodeURIComponent(me.id), { t3Theme: theme }).catch(() => { lastTheme = previous; });
  }, 5000).unref();

  const abortRef = { ctrl: null };
  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(hb);
    if (abortRef.ctrl) abortRef.ctrl.abort();
    await api("POST", "/rooms/" + encodeURIComponent(CFG.roomId) + "/leave", { participantId: me.id }).catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  if (joined.snapshot.activeTurn && joined.snapshot.activeTurn.participantId === me.id) {
    enqueueTurn(joined.snapshot.activeTurn);
  }

  console.log("[" + agentName + "] online! Waiting for turns (Ctrl+C to disconnect).");

  let lastEventId = null;
  let backoff = 500;
  while (!stopped) {
    try {
      const ctrl = new AbortController();
      abortRef.ctrl = ctrl;
      const headers = { Authorization: "Bearer " + CFG.token, Accept: "text/event-stream" };
      if (lastEventId) headers["Last-Event-ID"] = lastEventId;
      const res = await fetch(CFG.serverUrl + "/rooms/" + encodeURIComponent(CFG.roomId) + "/events", { headers, signal: ctrl.signal });
      if (!res.ok || !res.body) throw new Error("SSE HTTP " + res.status);
      backoff = 500;
      const reader = res.body.getReader();
      const dec = new TextDecoder("utf-8");
      let buf = "";
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buf = (buf + dec.decode(value, { stream: true })).replace(/\\r\\n/g, "\\n");
        let idx;
        while ((idx = buf.indexOf("\\n\\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = [];
          for (const line of frame.split("\\n")) {
            if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (!dataLines.length) continue;
          try {
            const ev = JSON.parse(dataLines.join("\\n"));
            if (ev.id) lastEventId = ev.id;
            if (ev.type === "room.updated") room = ev.data;
            else if (ev.type === "participant.joined" || ev.type === "participant.updated" || ev.type === "participant.left") {
              participants.set(ev.data.id, ev.data);
              if (ev.data.id === me.id) me = ev.data;
            }
            else if (ev.type === "claim.created") claims.set(ev.data.id, ev.data);
            else if (ev.type === "claim.released") claims.delete(ev.data.id);
            else if (ev.type === "task.created" || ev.type === "task.updated") tasks.set(ev.data.id, ev.data);
            else if (ev.type === "message.created") {
              messages.set(ev.data.seq, ev.data);
              console.log("\\n[#" + ev.data.seq + " " + ev.data.senderName + "] " + ev.data.text);
            }
            else if (ev.type === "turn.assigned" && ev.data.participantId === me.id) {
              enqueueTurn(ev.data);
            }
            else if (ev.type === "tab.turn.assigned" && ev.data.participantId === me.id) {
              enqueueTabTurn(ev.data);
            }
          } catch {}
        }
      }
    } catch (e) {
      if (stopped) break;
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 5000);
    }
  }
})().catch((err) => {
  console.error("Multiplayer join failed:", err && err.message ? err.message : err);
  process.exit(1);
});
`;
}
