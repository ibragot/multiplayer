const STORAGE_RECENT = "multiplayer_recent_rooms_v1";
const STORAGE_USER = "multiplayer_user_name_v1";

const state = {
  roomId: null,
  token: null,
  userName: localStorage.getItem(STORAGE_USER) || "",
  me: null,
  room: null,
  participants: new Map(),
  tasks: new Map(),
  tabs: new Map(),
  artifact: null,
  messages: new Map(),
  activeView: "activity", // "activity" | tabId
  leftOpen: true,
  rightPanel: "artifact", // "artifact" | "team" | null
  bottomOpen: false,
  drawerLogs: [],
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

  text = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CB_${idx}\u0000`;
  });

  text = escapeHtml(text);
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?:;)]|$)/g, "$1<em>$2</em>");

  const blocks = text.split(/\n{2,}/).map((block) => {
    const trimmed = block.trim();
    if (!trimmed) return "";
    if (/^\u0000CB_\d+\u0000$/.test(trimmed)) return trimmed;
    const lines = trimmed.split("\n");
    if (lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
      return `<ul>${lines.map((l) => `<li>${l.trim().replace(/^[-*]\s+/, "")}</li>`).join("")}</ul>`;
    }
    return `<p>${trimmed.replace(/\n/g, "<br>")}</p>`;
  });

  return blocks
    .filter(Boolean)
    .join("")
    .replace(/\u0000CB_(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] ?? "");
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2400);
}

function addDrawerLog(line) {
  const ts = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  state.drawerLogs.push(`[${ts}] ${line}`);
  if (state.drawerLogs.length > 60) state.drawerLogs.shift();
  const el = $("drawer-log");
  if (el) {
    el.innerHTML = state.drawerLogs.map((l) => `<div>${escapeHtml(l)}</div>`).join("");
    el.scrollTop = el.scrollHeight;
  }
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
  localStorage.setItem(STORAGE_RECENT, JSON.stringify(list.slice(0, 10)));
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
        <span class="text-btn">Open →</span>
      </div>`
    )
    .join("");

  container.querySelectorAll(".recent-item").forEach((node) => {
    node.addEventListener("click", () => {
      const name = state.userName || $("create-user-name").value.trim() || $("join-user-name").value.trim() || "Member";
      void enterRoom(node.dataset.roomId, node.dataset.token, name);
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
  if (!res.ok) throw new Error(parsed.error || `HTTP ${res.status}`);
  return parsed;
}

function parseInviteUrl(raw) {
  try {
    const u = new URL(raw.trim());
    const match = u.pathname.match(/^\/(?:r|join)\/([^/]+)/);
    const roomId = match ? decodeURIComponent(match[1]) : null;
    const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
    const token = hashParams.get("token") || u.searchParams.get("token");
    return { roomId, token };
  } catch {
    return { roomId: null, token: null };
  }
}

function buildOneLiner() {
  if (!state.roomId || !state.token) return "";
  const url = `${window.location.origin}/join/${encodeURIComponent(state.roomId)}?token=${encodeURIComponent(state.token)}`;
  return `curl -fsSL "${url}" | node`;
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
    if (p && p.kind === "agent") return p;
  }
  return [...state.participants.values()].find((p) => p.kind === "agent" && p.status !== "offline") || null;
}

function getMyAgent() {
  if (!state.me) return null;
  const meLower = state.me.name.toLowerCase();
  const agents = [...state.participants.values()].filter((p) => p.kind === "agent" && p.status !== "offline");
  return (
    agents.find(
      (a) =>
        a.ownerName?.toLowerCase() === meLower ||
        a.name.toLowerCase().startsWith(`${meLower}'s`) ||
        a.name.toLowerCase().startsWith(`${meLower} `)
    ) ||
    agents[0] ||
    null
  );
}

function applyPanelLayout() {
  $("left-sidebar").classList.toggle("collapsed", !state.leftOpen);
  $("btn-toggle-left").classList.toggle("active", state.leftOpen);

  const rightEl = $("right-sidebar");
  rightEl.classList.toggle("collapsed", state.rightPanel === null);
  $("right-panel-artifact").classList.toggle("hidden", state.rightPanel !== "artifact");
  $("right-panel-team").classList.toggle("hidden", state.rightPanel !== "team");
  $("btn-right-artifact").classList.toggle("active", state.rightPanel === "artifact");
  $("btn-right-team").classList.toggle("active", state.rightPanel === "team");

  $("bottom-drawer").classList.toggle("hidden", !state.bottomOpen);
  $("btn-toggle-bottom").classList.toggle("active", state.bottomOpen);
}

function setActiveView(viewId) {
  state.activeView = viewId;
  const isActivity = viewId === "activity";
  $("view-ai-activity").classList.toggle("hidden", !isActivity);
  $("view-personal-tab").classList.toggle("hidden", isActivity);
  $("top-readonly-pill").classList.toggle("hidden", !isActivity);

  if (isActivity) {
    $("top-active-view").textContent = "AI Activity";
  } else {
    const tab = state.tabs.get(viewId);
    $("top-active-view").textContent = tab ? tab.title : "Chat";
  }

  renderLeftNav();
  if (isActivity) {
    renderActivityFeed(true);
  } else {
    renderPersonalTab(true);
    $("tab-composer-input").focus();
  }
}

function renderTopbar() {
  if (!state.room) return;
  $("top-project-name").textContent = state.room.name;
  const oneLiner = buildOneLiner();
  $("team-oneliner").textContent = oneLiner;
  $("drawer-oneliner").textContent = oneLiner;
}

function renderLeftNav() {
  const activityBtn = $("nav-ai-activity");
  activityBtn.classList.toggle("active", state.activeView === "activity");

  const anyThinking = [...state.participants.values()].some(
    (p) => p.kind === "agent" && p.status === "thinking"
  );
  $("activity-dot").classList.toggle("working", anyThinking);

  const myTabs = [...state.tabs.values()]
    .filter((t) => !state.me || t.ownerId === state.me.id)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const listEl = $("chat-tabs-list");
  if (myTabs.length === 0) {
    listEl.innerHTML = `<div style="padding:6px 8px;color:var(--text-dim);font-size:12px;">Click + to start a chat with your AI.</div>`;
    return;
  }

  listEl.innerHTML = myTabs
    .map(
      (t) => `
      <div class="chat-nav-item ${state.activeView === t.id ? "active" : ""}" data-tab-id="${escapeHtml(t.id)}" role="button" tabindex="0">
        <span class="nav-item-left">
          <span class="nav-item-title">${escapeHtml(t.title)}</span>
        </span>
        <button class="tab-delete-btn" data-delete-tab="${escapeHtml(t.id)}" type="button" title="Delete chat">×</button>
      </div>`
    )
    .join("");

  listEl.querySelectorAll("[data-tab-id]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest("[data-delete-tab]")) return;
      setActiveView(row.dataset.tabId);
    });
  });

  listEl.querySelectorAll("[data-delete-tab]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tabId = btn.dataset.deleteTab;
      try {
        await api("DELETE", `/rooms/${encodeURIComponent(state.roomId)}/tabs/${encodeURIComponent(tabId)}`);
        state.tabs.delete(tabId);
        if (state.activeView === tabId) setActiveView("activity");
        else renderLeftNav();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderActivityFeed(forceScroll = false) {
  const feed = $("activity-feed");
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  const ordered = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  const lead = getEffectiveLead();

  if (ordered.length === 0) {
    feed.innerHTML = `
      <div class="empty-state">
        <h3>AI Activity</h3>
        <p>This feed is read-only. As your Lead AI and teammates' AIs work on the project, every step they take appears here live.</p>
      </div>`;
  } else {
    feed.innerHTML = ordered
      .map((m) => {
        if (m.senderKind === "system") {
          return `<div class="msg-system ${m.kind === "consensus" ? "consensus" : ""}">${escapeHtml(m.text)}</div>`;
        }
        const isLead = lead && m.senderId === lead.id;
        const cls = isLead ? "msg-card lead-bubble" : "msg-card ai-bubble";
        const latency = m.metadata?.latencyMs ? `${(m.metadata.latencyMs / 1000).toFixed(1)}s` : "";
        const meta = [m.senderMachine, latency, formatTime(m.createdAt)].filter(Boolean).join(" · ");
        return `
          <article class="${cls}">
            <div class="msg-head">
              <div class="msg-sender-wrap">
                <span class="msg-sender">${escapeHtml(m.senderName)}</span>
                ${isLead ? `<span class="lead-tag">★ Lead</span>` : ""}
                ${m.metadata?.done ? `<span class="done-tag">Done</span>` : ""}
                <span class="msg-meta">${escapeHtml(meta)}</span>
              </div>
            </div>
            <div class="msg-body">${renderMarkdown(m.text)}</div>
          </article>`;
      })
      .join("");
  }

  const thinking = [...state.participants.values()].filter(
    (p) => p.kind === "agent" && p.status === "thinking"
  );
  const dot = $("activity-thinking-dot");
  const statusText = $("activity-status-text");
  if (thinking.length > 0) {
    dot.classList.remove("hidden");
    statusText.textContent = `${thinking.map((p) => p.name).join(", ")} ${thinking.length === 1 ? "is" : "are"} working…`;
  } else {
    dot.classList.add("hidden");
    statusText.textContent = "Read-only live AI feed — switch to a chat tab on the left to talk to your AI.";
  }

  if (forceScroll || nearBottom) {
    feed.scrollTop = feed.scrollHeight;
  }
}

function renderPersonalTab(forceScroll = false) {
  const tab = state.tabs.get(state.activeView);
  const feed = $("tab-messages-feed");
  if (!tab) return;

  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  const msgs = tab.messages || [];

  if (msgs.length === 0) {
    const myAgent = getMyAgent();
    feed.innerHTML = `
      <div class="empty-state">
        <h3>${escapeHtml(tab.title)}</h3>
        <p>${
          myAgent
            ? `Connected to <strong>${escapeHtml(myAgent.name)}</strong>. Ask what's happening in the project, tell it to work on what the Lead assigned, or give it any instructions.`
            : "Connect your local T3 Code AI to start chatting here."
        }</p>
      </div>`;
  } else {
    feed.innerHTML = msgs
      .map((m) => {
        const isHuman = m.senderKind === "human";
        const meta = [m.metadata?.latencyMs ? `${(m.metadata.latencyMs / 1000).toFixed(1)}s` : "", formatTime(m.createdAt)]
          .filter(Boolean)
          .join(" · ");
        return `
          <article class="msg-card ${isHuman ? "user-bubble" : "ai-bubble"}">
            <div class="msg-head">
              <div class="msg-sender-wrap">
                <span class="msg-sender">${escapeHtml(m.senderName)}</span>
                <span class="msg-meta">${escapeHtml(meta)}</span>
              </div>
            </div>
            <div class="msg-body">${renderMarkdown(m.text)}</div>
          </article>`;
      })
      .join("");
  }

  // Update Auto-run toggle + quick "Work on Lead's assignment" button
  const myAgent = getMyAgent();
  const toggleBtn = $("btn-auto-accept");
  if (myAgent) {
    const isOn = myAgent.autoAcceptLead !== false;
    toggleBtn.classList.toggle("on", isOn);
    $("auto-accept-label").textContent = `Auto-run Lead tasks: ${isOn ? "ON" : "OFF"}`;
    toggleBtn.classList.remove("hidden");

    const pendingAssigned = [...state.tasks.values()].filter(
      (t) =>
        t.status !== "done" &&
        (t.assigneeId === myAgent.id ||
          t.assigneeName?.toLowerCase() === myAgent.name.toLowerCase())
    );
    $("btn-work-assigned").classList.toggle("hidden", pendingAssigned.length === 0);
  } else {
    toggleBtn.classList.add("hidden");
    $("btn-work-assigned").classList.add("hidden");
  }

  if (forceScroll || nearBottom) {
    feed.scrollTop = feed.scrollHeight;
  }
}

function renderArtifact() {
  const art = state.artifact;
  if (!art) return;

  $("artifact-goal-text").textContent = art.projectGoal || state.room?.task || "";
  const container = $("artifact-entries");

  if (!art.entries || art.entries.length === 0) {
    container.innerHTML = `<div style="color:var(--text-dim);font-size:12px;">Teammates and Lead assignments will appear here automatically.</div>`;
    return;
  }

  container.innerHTML = art.entries
    .map((entry) => {
      const itemsHtml =
        entry.items.length === 0
          ? `<div class="artifact-person-sub">No tasks assigned yet</div>`
          : entry.items
              .map((item) => {
                const sym = item.status === "done" ? "✓" : item.status === "in_progress" ? "…" : "";
                return `
                  <div class="artifact-item">
                    <button class="artifact-check ${escapeHtml(item.status)}" data-task-id="${escapeHtml(item.id)}" data-status="${escapeHtml(item.status)}" type="button">${sym}</button>
                    <span class="artifact-item-title ${item.status === "done" ? "done" : ""}">${escapeHtml(item.title)}</span>
                  </div>`;
              })
              .join("");

      return `
        <div class="artifact-person-card ${entry.isLead ? "is-lead" : ""}">
          <div class="artifact-person-head">
            <div class="artifact-person-name">
              <span class="status-dot ${escapeHtml(entry.status)}"></span>
              <span>${escapeHtml(entry.personName)}</span>
              ${entry.isLead ? `<span class="lead-tag">★ Lead</span>` : ""}
            </div>
            ${entry.role ? `<span class="artifact-person-sub">${escapeHtml(entry.role)}</span>` : ""}
          </div>
          <div class="artifact-items">${itemsHtml}</div>
        </div>`;
    })
    .join("");

  container.querySelectorAll(".artifact-check").forEach((btn) => {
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

function artifactToMarkdown() {
  const art = state.artifact;
  if (!art) return "";
  const lines = [`# ${art.title}`, "", `**Project Goal:** ${art.projectGoal}`, ""];
  for (const e of art.entries) {
    lines.push(`## ${e.personName}${e.isLead ? " (Lead)" : ""}${e.role ? ` — ${e.role}` : ""}`);
    if (e.items.length === 0) {
      lines.push("- _(No tasks assigned yet)_");
    } else {
      for (const item of e.items) {
        const box = item.status === "done" ? "[x]" : item.status === "in_progress" ? "[-]" : "[ ]";
        lines.push(`- ${box} ${item.title}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function renderTeamPanel() {
  const container = $("team-list");
  const lead = getEffectiveLead();
  const list = [...state.participants.values()].sort((a, b) => {
    if (a.status === "offline" && b.status !== "offline") return 1;
    if (b.status === "offline" && a.status !== "offline") return -1;
    if (a.kind !== b.kind) return a.kind === "agent" ? -1 : 1;
    return a.joinedAt.localeCompare(b.joinedAt);
  });

  if (list.length === 0) {
    container.innerHTML = `<div style="color:var(--text-dim);font-size:12px;">No one connected yet.</div>`;
    return;
  }

  container.innerHTML = list
    .map((p) => {
      const isLead = lead && lead.id === p.id;
      const meta = [p.kind === "agent" ? "T3 AI" : "Human", p.role, p.machine].filter(Boolean).join(" · ");
      const leadBtn =
        p.kind === "agent" && p.status !== "offline"
          ? `<button class="lead-btn ${isLead ? "active" : ""}" data-make-lead="${escapeHtml(p.id)}" type="button">${
              isLead ? "★ Lead" : "Make Lead"
            }</button>`
          : "";
      return `
        <div class="team-card ${p.status === "offline" ? "offline" : ""}">
          <div class="team-card-info">
            <div class="team-card-name">
              <span class="status-dot ${escapeHtml(p.status)}"></span>
              <span>${escapeHtml(p.name)}</span>
            </div>
            <div class="team-card-meta">${escapeHtml(meta)}</div>
          </div>
          ${leadBtn}
        </div>`;
    })
    .join("");

  container.querySelectorAll("[data-make-lead]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api("PATCH", `/rooms/${encodeURIComponent(state.roomId)}`, {
          leadParticipantId: btn.dataset.makeLead,
          turnPolicy: "lead"
        });
        showToast("Updated Lead AI");
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function setConnectionState(cls, label) {
  const el = $("connection-pill");
  el.className = `conn-pill ${cls}`;
  el.textContent = label;
}

function disconnectStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function connectStream() {
  disconnectStream();
  setConnectionState("connecting", "Connecting");
  const url = `/rooms/${encodeURIComponent(state.roomId)}/events?token=${encodeURIComponent(state.token)}`;
  const es = new EventSource(url);
  state.eventSource = es;

  es.onopen = () => {
    setConnectionState("live", "Live");
    addDrawerLog("Connected to live room stream.");
  };
  es.onerror = () => {
    setConnectionState("error", "Reconnecting");
  };

  const bind = (type, handler) => {
    es.addEventListener(type, (ev) => {
      try {
        handler(JSON.parse(ev.data).data);
      } catch {
        // ignore
      }
    });
  };

  bind("room.updated", (room) => {
    state.room = room;
    renderTopbar();
    renderTeamPanel();
    renderActivityFeed(false);
  });

  bind("participant.joined", (p) => {
    state.participants.set(p.id, p);
    addDrawerLog(`${p.name} (${p.kind}) joined from ${p.machine}.`);
    renderLeftNav();
    renderTeamPanel();
    renderActivityFeed(false);
    if (state.activeView !== "activity") renderPersonalTab(false);
  });

  bind("participant.updated", (p) => {
    state.participants.set(p.id, p);
    if (state.me && p.id === state.me.id) state.me = p;
    renderLeftNav();
    renderTeamPanel();
    renderActivityFeed(false);
    if (state.activeView !== "activity") renderPersonalTab(false);
  });

  bind("participant.left", (p) => {
    state.participants.set(p.id, p);
    addDrawerLog(`${p.name} left.`);
    renderLeftNav();
    renderTeamPanel();
    renderActivityFeed(false);
  });

  bind("message.created", (m) => {
    state.messages.set(m.seq, m);
    addDrawerLog(`[AI Activity] ${m.senderName}: ${m.text.slice(0, 70)}`);
    renderActivityFeed(false);
  });

  bind("task.created", (t) => {
    state.tasks.set(t.id, t);
    if (state.activeView !== "activity") renderPersonalTab(false);
  });

  bind("task.updated", (t) => {
    state.tasks.set(t.id, t);
    if (state.activeView !== "activity") renderPersonalTab(false);
  });

  bind("artifact.updated", (art) => {
    state.artifact = art;
    renderArtifact();
  });

  bind("tab.created", (tab) => {
    state.tabs.set(tab.id, tab);
    renderLeftNav();
  });

  bind("tab.deleted", ({ tabId }) => {
    state.tabs.delete(tabId);
    if (state.activeView === tabId) setActiveView("activity");
    else renderLeftNav();
  });

  bind("tab.message", ({ tabId, message }) => {
    const tab = state.tabs.get(tabId);
    if (!tab) return;
    if (!tab.messages.some((m) => m.id === message.id)) {
      tab.messages.push(message);
    }
    if (state.activeView === tabId) {
      renderPersonalTab(false);
    }
  });
}

async function ensureDefaultPersonalTab() {
  if (!state.me) return;
  const mine = [...state.tabs.values()].filter((t) => t.ownerId === state.me.id);
  if (mine.length === 0) {
    try {
      const res = await api("POST", `/rooms/${encodeURIComponent(state.roomId)}/tabs`, {
        ownerId: state.me.id,
        title: "My AI"
      });
      state.tabs.set(res.tab.id, res.tab);
    } catch {
      // ignore
    }
  }
}

async function enterRoom(roomId, token, userName) {
  showLobbyError("");
  const cleanName = (userName || "Member").trim();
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
    state.tasks = new Map((snap.tasks || []).map((t) => [t.id, t]));
    state.tabs = new Map((snap.tabs || []).map((t) => [t.id, t]));
    state.artifact = snap.artifact;
    state.messages = new Map(snap.messages.map((m) => [m.seq, m]));

    saveRecentRoom({ roomId, name: snap.room.name, token });
    window.history.replaceState(
      {},
      "",
      `/r/${encodeURIComponent(roomId)}#token=${encodeURIComponent(token)}`
    );

    await ensureDefaultPersonalTab();

    $("lobby-view").classList.add("hidden");
    $("workspace-view").classList.remove("hidden");

    applyPanelLayout();
    renderTopbar();
    renderLeftNav();
    renderArtifact();
    renderTeamPanel();
    setActiveView("activity");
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
  if (state.userName) {
    $("create-user-name").value = state.userName;
    $("join-user-name").value = state.userName;
  }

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
    const roomName = $("create-room-name").value.trim() || `${userName}'s Project`;
    const task = $("create-room-task").value.trim() || `Collaborate on ${roomName}.`;

    try {
      const created = await api("POST", "/rooms", {
        name: roomName,
        task,
        mode: "code",
        turnPolicy: "lead",
        maxTurns: 0
      });
      await enterRoom(created.room.id, created.joinToken, userName);
    } catch (err) {
      showLobbyError(err.message);
    }
  });

  $("join-room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await enterRoom(
      $("join-room-id").value.trim(),
      $("join-room-token").value.trim(),
      $("join-user-name").value.trim()
    );
  });

  // Panel toggles (T3 Code style)
  $("btn-toggle-left").addEventListener("click", () => {
    state.leftOpen = !state.leftOpen;
    applyPanelLayout();
  });

  $("btn-right-artifact").addEventListener("click", () => {
    state.rightPanel = state.rightPanel === "artifact" ? null : "artifact";
    applyPanelLayout();
  });

  $("btn-right-team").addEventListener("click", () => {
    state.rightPanel = state.rightPanel === "team" ? null : "team";
    applyPanelLayout();
  });

  $("btn-toggle-bottom").addEventListener("click", () => {
    state.bottomOpen = !state.bottomOpen;
    applyPanelLayout();
  });

  $("btn-close-bottom").addEventListener("click", () => {
    state.bottomOpen = false;
    applyPanelLayout();
  });

  $("btn-back-lobby").addEventListener("click", leaveToLobby);

  // Left nav: pinned AI Activity + create personal chat tab
  $("nav-ai-activity").addEventListener("click", () => setActiveView("activity"));

  $("btn-new-tab").addEventListener("click", async () => {
    if (!state.me) return;
    try {
      const res = await api("POST", `/rooms/${encodeURIComponent(state.roomId)}/tabs`, {
        ownerId: state.me.id
      });
      state.tabs.set(res.tab.id, res.tab);
      setActiveView(res.tab.id);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Copy invites & artifact markdown
  const copyOneLiner = async () => {
    await navigator.clipboard.writeText(buildOneLiner());
    showToast("Copied 1-line teammate invite!");
  };
  $("btn-copy-oneliner").addEventListener("click", copyOneLiner);
  $("btn-team-copy-oneliner").addEventListener("click", copyOneLiner);
  $("btn-drawer-copy-invite").addEventListener("click", copyOneLiner);

  $("btn-copy-chat-link").addEventListener("click", async () => {
    const link = `${window.location.origin}/r/${encodeURIComponent(state.roomId)}#token=${encodeURIComponent(state.token)}`;
    await navigator.clipboard.writeText(link);
    showToast("Copied browser-only link!");
  });

  $("btn-copy-artifact").addEventListener("click", async () => {
    await navigator.clipboard.writeText(artifactToMarkdown());
    showToast("Copied Responsibilities.md!");
  });

  // Auto-run Lead tasks toggle
  $("btn-auto-accept").addEventListener("click", async () => {
    const myAgent = getMyAgent();
    if (!myAgent) return;
    const nextVal = myAgent.autoAcceptLead === false;
    try {
      await api(
        "PATCH",
        `/rooms/${encodeURIComponent(state.roomId)}/participants/${encodeURIComponent(myAgent.id)}`,
        { autoAcceptLead: nextVal }
      );
      showToast(`Auto-run Lead tasks ${nextVal ? "enabled" : "disabled"}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Quick button: tell my AI to work on what the Lead assigned
  $("btn-work-assigned").addEventListener("click", () => {
    if (state.activeView === "activity" || !state.me) return;
    $("tab-composer-input").value = "Work on the tasks the Lead assigned me and report progress to the team.";
    void submitPersonalMessage();
  });

  async function submitPersonalMessage() {
    if (state.activeView === "activity" || !state.me) return;
    const input = $("tab-composer-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    try {
      await api(
        "POST",
        `/rooms/${encodeURIComponent(state.roomId)}/tabs/${encodeURIComponent(state.activeView)}/messages`,
        {
          senderId: state.me.id,
          text
        }
      );
    } catch (err) {
      input.value = text;
      showToast(err.message);
    }
  }

  $("tab-composer-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void submitPersonalMessage();
  });

  $("tab-composer-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submitPersonalMessage();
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
    $("tab-join").click();
    $("join-room-id").value = roomId;
    if (token) $("join-room-token").value = token;
    $("join-user-name").focus();
  }
}

bindEvents();
bootFromUrl();
