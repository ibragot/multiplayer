const STORAGE_RECENT = "multiplayer_recent_rooms_v1";
const STORAGE_USER = "multiplayer_user_name_v1";

const state = {
  roomId: null,
  token: null,
  userName: localStorage.getItem(STORAGE_USER) || "",
  me: null,
  room: null,
  participants: new Map(),
  claims: new Map(),
  tasks: new Map(),
  messages: new Map(),
  eventSource: null
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderMarkdown(rawText) {
  const codeBlocks = [];
  let text = String(rawText ?? "");

  // Extract fenced code blocks before escaping inline markdown
  text = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  text = escapeHtml(text);

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // Bold
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // Italic
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?:;)]|$)/g, "$1<em>$2</em>");
  // @mentions highlighted
  const participantNames = [...state.participants.values()]
    .map((p) => p.name)
    .sort((a, b) => b.length - a.length);
  for (const name of participantNames) {
    const escaped = escapeHtml(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[\\s(\\[{"'])@(${escaped})(?=$|[\\s.,:;!?\\)\\]}"'])`, "gi");
    text = text.replace(re, `$1<span class="mention-pill">@$2</span>`);
  }

  // Convert paragraphs & bullet lists
  const blocks = text.split(/\n{2,}/).map((block) => {
    const trimmed = block.trim();
    if (!trimmed) return "";
    if (/^\u0000CODEBLOCK_\d+\u0000$/.test(trimmed)) return trimmed;
    const lines = trimmed.split("\n");
    if (lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
      const items = lines.map((l) => `<li>${l.trim().replace(/^[-*]\s+/, "")}</li>`).join("");
      return `<ul>${items}</ul>`;
    }
    return `<p>${trimmed.replace(/\n/g, "<br>")}</p>`;
  });

  let html = blocks.filter(Boolean).join("");
  html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] ?? "");
  return html;
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function showLobbyError(msg) {
  const el = $("lobby-error");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function getRecentRooms() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_RECENT) || "[]");
  } catch {
    return [];
  }
}

function saveRecentRoom(entry) {
  const list = getRecentRooms().filter((r) => r.roomId !== entry.roomId);
  list.unshift({
    roomId: entry.roomId,
    name: entry.name || entry.roomId,
    token: entry.token,
    updatedAt: new Date().toISOString()
  });
  localStorage.setItem(STORAGE_RECENT, JSON.stringify(list.slice(0, 12)));
  renderRecentRooms();
}

function renderRecentRooms() {
  const list = getRecentRooms();
  const sec = $("recent-rooms-section");
  const container = $("recent-rooms-list");
  if (list.length === 0) {
    sec.classList.add("hidden");
    return;
  }
  sec.classList.remove("hidden");
  container.innerHTML = list
    .map(
      (r) => `
      <div class="recent-item" data-room-id="${escapeHtml(r.roomId)}" data-token="${escapeHtml(r.token)}">
        <div>
          <div class="recent-name">${escapeHtml(r.name)}</div>
          <div class="recent-meta">${escapeHtml(r.roomId)}</div>
        </div>
        <span class="btn btn-ghost btn-xs">Open →</span>
      </div>`
    )
    .join("");

  container.querySelectorAll(".recent-item").forEach((node) => {
    node.addEventListener("click", () => {
      const roomId = node.dataset.roomId;
      const token = node.dataset.token;
      const name = state.userName || $("create-user-name").value.trim() || $("join-user-name").value.trim() || "Human";
      void enterRoom(roomId, token, name);
    });
  });
}

async function api(method, path, body, tokenOverride) {
  const token = tokenOverride ?? state.token;
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!res.ok) {
    throw new Error(parsed.error || `HTTP ${res.status}`);
  }
  return parsed;
}

function parseInviteUrl(raw) {
  try {
    const u = new URL(raw.trim());
    const match = u.pathname.match(/\/r\/([^/]+)/);
    const roomId = match ? decodeURIComponent(match[1]) : null;
    const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
    const token = hashParams.get("token") || u.searchParams.get("token");
    return { roomId, token };
  } catch {
    return { roomId: null, token: null };
  }
}

function formatTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function getEffectiveLead() {
  if (!state.room) return null;
  if (state.room.leadParticipantId) {
    const p = state.participants.get(state.room.leadParticipantId);
    if (p && p.kind === "agent" && p.status !== "offline") return p;
  }
  if (state.room.turnPolicy === "lead") {
    return [...state.participants.values()].find((p) => p.kind === "agent" && p.status !== "offline") || null;
  }
  return null;
}

function setConnectionState(cls, label) {
  const el = $("connection-pill");
  el.className = `conn-pill ${cls}`;
  el.textContent = label;
}

function renderTopbar() {
  if (!state.room) return;
  $("room-title").textContent = state.room.name;
  $("room-task-line").textContent = state.room.task;

  const statusBadge = $("room-status-badge");
  statusBadge.className = `status-badge ${state.room.status}`;
  statusBadge.textContent = state.room.status.toUpperCase();

  const maxLabel = state.room.maxTurns === 0 ? "∞" : String(state.room.maxTurns);
  $("room-turns-badge").textContent = `${state.room.turnCount} / ${maxLabel} turns`;

  const lead = getEffectiveLead();
  const leadBadge = $("room-lead-badge");
  if (lead) {
    leadBadge.textContent = `★ Lead: ${lead.name}`;
    leadBadge.classList.remove("hidden");
  } else {
    leadBadge.classList.add("hidden");
  }

  $("select-policy").value = state.room.turnPolicy;
  $("select-mode").value = state.room.mode;

  const pauseBtn = $("btn-toggle-pause");
  if (state.room.status === "open") {
    pauseBtn.textContent = "Pause";
    pauseBtn.disabled = false;
  } else if (state.room.status === "paused") {
    pauseBtn.textContent = "Resume";
    pauseBtn.disabled = false;
  } else {
    pauseBtn.textContent = "Closed";
    pauseBtn.disabled = true;
  }
}

function renderParticipants() {
  const container = $("participants-list");
  const list = [...state.participants.values()].sort((a, b) => {
    if (a.status === "offline" && b.status !== "offline") return 1;
    if (b.status === "offline" && a.status !== "offline") return -1;
    if (a.kind !== b.kind) return a.kind === "agent" ? -1 : 1;
    return a.joinedAt.localeCompare(b.joinedAt);
  });

  const lead = getEffectiveLead();

  if (list.length === 0) {
    container.innerHTML = `<div class="empty-note">No participants yet.</div>`;
  } else {
    container.innerHTML = list
      .map((p) => {
        const isLead = lead && lead.id === p.id;
        const metaParts = [p.role, p.machine && `@ ${p.machine}`, p.model].filter(Boolean);
        const leadBtn =
          p.kind === "agent" && p.status !== "offline"
            ? `<button class="lead-pill-btn ${isLead ? "active" : ""}" data-action="lead" data-id="${escapeHtml(p.id)}" type="button">${
                isLead ? "★ Lead AI" : "Make Lead"
              }</button>`
            : "";
        const triggerBtn =
          p.kind === "agent" && p.status !== "offline"
            ? `<button class="btn btn-ghost btn-xs" data-action="trigger" data-id="${escapeHtml(p.id)}" type="button" title="Give turn to ${escapeHtml(p.name)}">▶ Turn</button>`
            : "";

        return `
          <div class="participant-card ${isLead ? "is-lead" : ""} ${p.status === "offline" ? "offline" : ""}">
            <div class="participant-top">
              <div class="participant-identity">
                <span class="status-dot ${escapeHtml(p.status)}" title="${escapeHtml(p.status)}"></span>
                <span class="participant-name">${escapeHtml(p.name)}</span>
              </div>
              <span class="kind-tag ${escapeHtml(p.kind)}">${p.kind === "agent" ? "AI" : "Human"}</span>
            </div>
            ${metaParts.length ? `<div class="participant-meta">${escapeHtml(metaParts.join(" · "))}</div>` : ""}
            ${leadBtn || triggerBtn ? `<div class="participant-actions">${leadBtn}${triggerBtn}</div>` : ""}
          </div>`;
      })
      .join("");
  }

  container.querySelectorAll("[data-action='lead']").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      try {
        await api("PATCH", `/rooms/${encodeURIComponent(state.roomId)}`, {
          leadParticipantId: id,
          turnPolicy: "lead"
        });
        showToast("Updated Lead AI");
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  container.querySelectorAll("[data-action='trigger']").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      try {
        await api("POST", `/rooms/${encodeURIComponent(state.roomId)}/trigger`, {
          participantId: id,
          reason: `triggered by ${state.me?.name || "human"}`
        });
        showToast("Turn assigned");
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  // Update task assignee dropdown & mention chips & thinking bar
  const assigneeSelect = $("new-task-assignee");
  const prevVal = assigneeSelect.value;
  const onlineList = list.filter((p) => p.status !== "offline");
  assigneeSelect.innerHTML =
    `<option value="">Unassigned</option>` +
    onlineList
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${p.kind === "agent" ? "AI" : "Human"})</option>`)
      .join("");
  if (prevVal) assigneeSelect.value = prevVal;

  renderMentionChips(onlineList);
  renderThinkingBar(onlineList);
}

function renderMentionChips(onlineList) {
  const wrap = $("mention-chips");
  const others = onlineList.filter((p) => !state.me || p.id !== state.me.id);
  if (others.length === 0) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = others
    .map(
      (p) =>
        `<button type="button" class="chip-btn" data-mention="${escapeHtml(p.name)}">@${escapeHtml(p.name)}</button>`
    )
    .join("");
  wrap.querySelectorAll(".chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = $("composer-input");
      const prefix = input.value && !input.value.endsWith(" ") ? " " : "";
      input.value += `${prefix}@${btn.dataset.mention} `;
      input.focus();
    });
  });
}

function renderThinkingBar(onlineList) {
  const thinking = onlineList.filter((p) => p.status === "thinking");
  const bar = $("thinking-bar");
  if (thinking.length === 0) {
    bar.classList.add("hidden");
    return;
  }
  const names = thinking.map((p) => `${p.name}${p.machine ? ` (${p.machine})` : ""}`).join(", ");
  $("thinking-text").textContent = `${names} ${thinking.length === 1 ? "is" : "are"} working in T3 Code…`;
  bar.classList.remove("hidden");
}

function renderTasks() {
  const list = [...state.tasks.values()];
  $("tasks-count").textContent = String(list.length);
  const container = $("tasks-list");
  if (list.length === 0) {
    container.innerHTML = `<div class="empty-note">No tasks assigned yet.</div>`;
    return;
  }
  container.innerHTML = list
    .map((t) => {
      const symbol = t.status === "done" ? "✓" : t.status === "in_progress" ? "…" : "";
      return `
        <div class="task-item">
          <button class="task-check ${escapeHtml(t.status)}" data-task-id="${escapeHtml(t.id)}" data-status="${escapeHtml(t.status)}" type="button" title="Toggle status">${symbol}</button>
          <div class="task-body">
            <div class="task-title ${t.status === "done" ? "done" : ""}">${escapeHtml(t.title)}</div>
            ${t.assigneeName ? `<div class="task-assignee">→ ${escapeHtml(t.assigneeName)}</div>` : ""}
          </div>
        </div>`;
    })
    .join("");

  container.querySelectorAll(".task-check").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.taskId;
      const cur = btn.dataset.status;
      const next = cur === "todo" ? "in_progress" : cur === "in_progress" ? "done" : "todo";
      try {
        await api("PATCH", `/rooms/${encodeURIComponent(state.roomId)}/tasks/${encodeURIComponent(id)}`, {
          status: next
        });
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderClaims() {
  const list = [...state.claims.values()];
  $("claims-count").textContent = String(list.length);
  const container = $("claims-list");
  if (list.length === 0) {
    container.innerHTML = `<div class="empty-note">No files claimed.</div>`;
    return;
  }
  container.innerHTML = list
    .map(
      (c) => `
      <div class="claim-item">
        <div style="min-width:0">
          <div class="claim-target">${escapeHtml(c.target)}</div>
          <div class="claim-owner">${escapeHtml(c.ownerName)}</div>
        </div>
        <button class="btn btn-ghost btn-xs" data-release="${escapeHtml(c.id)}" type="button" title="Release claim">✕</button>
      </div>`
    )
    .join("");

  container.querySelectorAll("[data-release]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(
          "DELETE",
          `/rooms/${encodeURIComponent(state.roomId)}/claims/${encodeURIComponent(btn.dataset.release)}`
        );
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderMessages(forceScroll = false) {
  const feed = $("messages-feed");
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
  const ordered = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  const lead = getEffectiveLead();

  if (ordered.length === 0) {
    feed.innerHTML = `
      <div class="empty-chat">
        <h3>Room is ready</h3>
        <p>Connect one or more local T3 Code AIs using <strong>Connect T3 AI</strong>, share the invite link with teammates, and send a message to kick off collaboration.</p>
      </div>`;
    return;
  }

  feed.innerHTML = ordered
    .map((m) => {
      if (m.senderKind === "system") {
        return `<div class="msg-system ${m.kind === "consensus" ? "consensus" : ""}">${escapeHtml(m.text)}</div>`;
      }
      const isSelf = state.me && m.senderId === state.me.id;
      const isLeadMsg = lead && m.senderId === lead.id;
      const cardClasses = [
        "msg-card",
        isSelf ? "self" : "",
        m.senderKind === "agent" ? "agent" : "",
        isLeadMsg ? "lead-agent" : ""
      ]
        .filter(Boolean)
        .join(" ");

      const roleTag = isLeadMsg
        ? `<span class="lead-badge">★ Lead AI</span>`
        : `<span class="kind-tag ${escapeHtml(m.senderKind)}">${m.senderKind === "agent" ? "AI" : "Human"}</span>`;

      const latency =
        m.metadata?.latencyMs !== undefined ? `${(m.metadata.latencyMs / 1000).toFixed(1)}s` : "";
      const subParts = [m.senderMachine, latency, formatTime(m.createdAt)].filter(Boolean);
      const donePill = m.metadata?.done ? `<span class="msg-done-pill">DONE</span>` : "";
      const threadPill = m.metadata?.threadId
        ? `<button type="button" class="msg-thread-pill" data-copy-thread="${escapeHtml(m.metadata.threadId)}" title="Copy T3 thread ID">T3: ${escapeHtml(m.metadata.threadId.slice(0, 12))}…</button>`
        : "";

      return `
        <article class="${cardClasses}">
          <div class="msg-header">
            <div class="msg-sender-group">
              <span class="msg-sender">${escapeHtml(m.senderName)}</span>
              ${roleTag}
              ${donePill}
              <span class="msg-sub">${escapeHtml(subParts.join(" · "))}</span>
            </div>
            ${threadPill}
          </div>
          <div class="msg-content">${renderMarkdown(m.text)}</div>
        </article>`;
    })
    .join("");

  feed.querySelectorAll("[data-copy-thread]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(btn.dataset.copyThread);
      showToast("Copied T3 thread ID");
    });
  });

  if (forceScroll || nearBottom) {
    feed.scrollTop = feed.scrollHeight;
  }
}

function buildOneLinerCommand(overrides = {}) {
  if (!state.roomId || !state.token) return "";
  const params = new URLSearchParams({ token: state.token });
  if (overrides.name) params.set("name", overrides.name);
  if (overrides.role) params.set("role", overrides.role);
  if (overrides.project) params.set("project", overrides.project);
  if (overrides.branch) params.set("branch", overrides.branch);
  const url = `${window.location.origin}/join/${encodeURIComponent(state.roomId)}?${params.toString()}`;
  return `curl -fsSL "${url}" | node`;
}

function updateJoinAgentCommand() {
  if (!state.roomId || !state.token) return;
  $("gen-agent-cmd").textContent = buildOneLinerCommand({
    name: $("gen-agent-name").value.trim(),
    role: $("gen-agent-role").value.trim(),
    project: $("gen-agent-project").value.trim(),
    branch: $("gen-agent-branch").value.trim()
  });
}

function disconnectStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function connectStream() {
  disconnectStream();
  setConnectionState("connecting", "Connecting…");
  const url = `/rooms/${encodeURIComponent(state.roomId)}/events?token=${encodeURIComponent(state.token)}`;
  const es = new EventSource(url);
  state.eventSource = es;

  es.onopen = () => setConnectionState("live", "Live");
  es.onerror = () => setConnectionState("error", "Reconnecting…");

  const bind = (type, handler) => {
    es.addEventListener(type, (ev) => {
      try {
        const parsed = JSON.parse(ev.data);
        handler(parsed.data);
      } catch {
        // ignore malformed frames
      }
    });
  };

  bind("room.updated", (room) => {
    state.room = room;
    renderTopbar();
    renderParticipants();
    renderMessages(false);
  });

  bind("participant.joined", (p) => {
    state.participants.set(p.id, p);
    renderTopbar();
    renderParticipants();
  });

  bind("participant.updated", (p) => {
    state.participants.set(p.id, p);
    if (state.me && p.id === state.me.id) state.me = p;
    renderTopbar();
    renderParticipants();
  });

  bind("participant.left", (p) => {
    state.participants.set(p.id, p);
    renderTopbar();
    renderParticipants();
  });

  bind("message.created", (m) => {
    state.messages.set(m.seq, m);
    renderMessages(false);
  });

  bind("claim.created", (c) => {
    state.claims.set(c.id, c);
    renderClaims();
  });

  bind("claim.released", (c) => {
    state.claims.delete(c.id);
    renderClaims();
  });

  bind("task.created", (t) => {
    state.tasks.set(t.id, t);
    renderTasks();
  });

  bind("task.updated", (t) => {
    state.tasks.set(t.id, t);
    renderTasks();
  });
}

async function enterRoom(roomId, token, userName) {
  showLobbyError("");
  const cleanName = (userName || "Human").trim();
  localStorage.setItem(STORAGE_USER, cleanName);
  state.userName = cleanName;
  state.roomId = roomId;
  state.token = token;

  const sessionKey = `multiplayer_pid_${roomId}`;
  const savedPid = sessionStorage.getItem(sessionKey) || undefined;

  try {
    const joined = await api(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/join`,
      {
        participantId: savedPid,
        name: cleanName,
        kind: "human",
        machine: "Web App"
      },
      token
    );

    state.me = joined.participant;
    sessionStorage.setItem(sessionKey, joined.participant.id);

    const snap = joined.snapshot;
    state.room = snap.room;
    state.participants = new Map(snap.participants.map((p) => [p.id, p]));
    state.claims = new Map(snap.claims.map((c) => [c.id, c]));
    state.tasks = new Map((snap.tasks || []).map((t) => [t.id, t]));
    state.messages = new Map(snap.messages.map((m) => [m.seq, m]));

    saveRecentRoom({ roomId, name: snap.room.name, token });

    // Update address bar with shareable link (token stays safely in #hash)
    const nextUrl = `/r/${encodeURIComponent(roomId)}#token=${encodeURIComponent(token)}`;
    window.history.replaceState({}, "", nextUrl);

    $("gen-agent-name").value = "";
    $("lobby-view").classList.add("hidden");
    $("workspace-view").classList.remove("hidden");

    renderTopbar();
    renderParticipants();
    renderTasks();
    renderClaims();
    renderMessages(true);
    connectStream();
  } catch (err) {
    showLobbyError(err.message);
    $("workspace-view").classList.add("hidden");
    $("lobby-view").classList.remove("hidden");
  }
}

function leaveToLobby() {
  disconnectStream();
  if (state.roomId && state.me) {
    void api("POST", `/rooms/${encodeURIComponent(state.roomId)}/leave`, {
      participantId: state.me.id
    }).catch(() => {});
  }
  state.roomId = null;
  state.token = null;
  state.me = null;
  state.room = null;
  window.history.replaceState({}, "", "/");
  $("workspace-view").classList.add("hidden");
  $("lobby-view").classList.remove("hidden");
  renderRecentRooms();
}

function bindEvents() {
  // Pre-fill saved user name
  if (state.userName) {
    $("create-user-name").value = state.userName;
    $("join-user-name").value = state.userName;
  }

  // Lobby tabs
  $("tab-create").addEventListener("click", () => {
    $("tab-create").classList.add("active");
    $("tab-join").classList.remove("active");
    $("create-room-form").classList.remove("hidden");
    $("join-room-form").classList.add("hidden");
    showLobbyError("");
  });

  $("tab-join").addEventListener("click", () => {
    $("tab-join").classList.add("active");
    $("tab-create").classList.remove("active");
    $("join-room-form").classList.remove("hidden");
    $("create-room-form").classList.add("hidden");
    showLobbyError("");
  });

  $("join-invite-link").addEventListener("input", (e) => {
    const parsed = parseInviteUrl(e.target.value);
    if (parsed.roomId) $("join-room-id").value = parsed.roomId;
    if (parsed.token) $("join-room-token").value = parsed.token;
  });

  $("create-room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showLobbyError("");
    const userName = $("create-user-name").value.trim() || "Host";
    const roomName = $("create-room-name").value.trim() || `${userName}'s Room`;
    const task =
      $("create-room-task").value.trim() ||
      "Collaborate with teammates and their T3 Code AIs.";
    const mode = $("create-room-mode").value;
    const turnPolicy = $("create-room-policy").value;
    const maxTurns = Number.parseInt($("create-room-max-turns").value, 10) || 0;

    try {
      const created = await api("POST", "/rooms", {
        name: roomName,
        task,
        mode,
        turnPolicy,
        maxTurns
      });
      await enterRoom(created.room.id, created.joinToken, userName);
    } catch (err) {
      showLobbyError(err.message);
    }
  });

  $("join-room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const userName = $("join-user-name").value.trim();
    const roomId = $("join-room-id").value.trim();
    const token = $("join-room-token").value.trim();
    await enterRoom(roomId, token, userName);
  });

  $("btn-back-lobby").addEventListener("click", leaveToLobby);
  $("btn-toggle-sidebar").addEventListener("click", () => {
    $("sidebar").classList.toggle("open");
  });

  $("select-policy").addEventListener("change", async (e) => {
    try {
      await api("PATCH", `/rooms/${encodeURIComponent(state.roomId)}`, {
        turnPolicy: e.target.value
      });
      showToast(`Policy set to ${e.target.value}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $("select-mode").addEventListener("change", async (e) => {
    try {
      await api("PATCH", `/rooms/${encodeURIComponent(state.roomId)}`, {
        mode: e.target.value
      });
      showToast(`Mode set to ${e.target.value}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $("btn-toggle-pause").addEventListener("click", async () => {
    if (!state.room) return;
    const nextStatus = state.room.status === "open" ? "paused" : "open";
    try {
      await api("PATCH", `/rooms/${encodeURIComponent(state.roomId)}`, { status: nextStatus });
      showToast(nextStatus === "open" ? "Room resumed" : "Room paused");
    } catch (err) {
      showToast(err.message);
    }
  });

  $("btn-copy-oneliner").addEventListener("click", async () => {
    await navigator.clipboard.writeText(buildOneLinerCommand());
    showToast("Copied 1-line friend invite! Send it to your teammate.");
  });

  $("btn-copy-invite").addEventListener("click", async () => {
    const inviteUrl = `${window.location.origin}/r/${encodeURIComponent(state.roomId)}#token=${encodeURIComponent(state.token)}`;
    await navigator.clipboard.writeText(inviteUrl);
    showToast("Browser chat link copied!");
  });

  const openConnectModal = () => {
    updateJoinAgentCommand();
    $("connect-modal").classList.remove("hidden");
  };
  $("btn-connect-agent-top").addEventListener("click", openConnectModal);
  $("btn-connect-agent-side").addEventListener("click", openConnectModal);
  $("btn-close-connect-modal").addEventListener("click", () => {
    $("connect-modal").classList.add("hidden");
  });
  $("connect-modal").addEventListener("click", (e) => {
    if (e.target === $("connect-modal")) $("connect-modal").classList.add("hidden");
  });
  for (const id of ["gen-agent-name", "gen-agent-role", "gen-agent-project", "gen-agent-branch"]) {
    $(id).addEventListener("input", updateJoinAgentCommand);
  }
  $("btn-copy-agent-cmd").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("gen-agent-cmd").textContent);
    showToast("Copied join-agent command!");
  });

  // Add Task form
  $("add-task-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = $("new-task-title").value.trim();
    const assigneeId = $("new-task-assignee").value || undefined;
    if (!title || !state.me) return;
    try {
      await api("POST", `/rooms/${encodeURIComponent(state.roomId)}/tasks`, {
        assignedById: state.me.id,
        title,
        assigneeId
      });
      $("new-task-title").value = "";
    } catch (err) {
      showToast(err.message);
    }
  });

  // Composer submit & Enter shortcut
  const sendCurrentMessage = async () => {
    const input = $("composer-input");
    const text = input.value.trim();
    if (!text || !state.me) return;
    input.value = "";
    try {
      await api("POST", `/rooms/${encodeURIComponent(state.roomId)}/messages`, {
        senderId: state.me.id,
        text
      });
    } catch (err) {
      input.value = text;
      showToast(err.message);
    }
  };

  $("composer-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void sendCurrentMessage();
  });

  $("composer-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendCurrentMessage();
    }
  });

  $("btn-trigger-ai").addEventListener("click", async () => {
    try {
      const res = await api("POST", `/rooms/${encodeURIComponent(state.roomId)}/trigger`, {
        reason: `requested by ${state.me?.name || "human"}`
      });
      showToast(`Triggered ${res.turn.participantName}`);
    } catch (err) {
      showToast(err.message);
    }
  });
}

function bootFromUrl() {
  renderRecentRooms();
  const match = window.location.pathname.match(/^\/r\/([^/]+)/);
  if (!match) return;

  const roomId = decodeURIComponent(match[1]);
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const urlParams = new URLSearchParams(window.location.search);
  let token = hashParams.get("token") || urlParams.get("token");
  const urlName = hashParams.get("name") || urlParams.get("name");
  const effectiveName = (urlName || state.userName || "").trim();

  if (!token) {
    const recent = getRecentRooms().find((r) => r.roomId === roomId);
    if (recent) token = recent.token;
  }

  if (roomId && token && effectiveName) {
    void enterRoom(roomId, token, effectiveName);
  } else if (roomId) {
    // Switch to Join tab with pre-filled ID & token so teammate just types their name
    $("tab-join").click();
    $("join-room-id").value = roomId;
    if (token) $("join-room-token").value = token;
    $("join-user-name").focus();
  }
}

bindEvents();
bootFromUrl();
