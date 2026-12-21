const theme = window.MultiplayerTheme;

const STORAGE_RECENT = "multiplayer_recent_rooms_v1";
const STORAGE_USER = "multiplayer_user_name_v1";
const STORAGE_LAYOUT = "multiplayer_layout_v1";

const narrow = window.matchMedia("(max-width: 1080px)");
const phone = window.matchMedia("(max-width: 720px)");

function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private window: fine, it just won't be remembered.
  }
}

function loadUserName() {
  try {
    return localStorage.getItem(STORAGE_USER) || "";
  } catch {
    return "";
  }
}

const state = {
  roomId: null,
  token: null,
  userName: loadUserName(),
  me: null,
  room: null,
  participants: new Map(),
  tasks: new Map(),
  tabs: new Map(),
  artifact: null,
  messages: new Map(),
  activeView: "activity", // "activity" | tabId
  layout: { left: true, right: true, panel: "artifact", bottom: false, ...load(STORAGE_LAYOUT, {}) },
  drafts: new Map(),
  unread: new Set(),
  confirmDelete: null,
  pendingInvite: null,
  logs: [],
  eventSource: null
};

const $ = (id) => document.getElementById(id);
const roomPath = (rest = "") => `/rooms/${encodeURIComponent(state.roomId)}${rest}`;
const icon = (name) => `<svg class="i" aria-hidden="true"><use href="#i-${name}" /></svg>`;

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only touches the DOM when something changed, so live updates never clear a text selection. */
function setHtml(el, html) {
  if (el.renderedHtml === html) return false;
  el.renderedHtml = html;
  el.innerHTML = html;
  return true;
}

/* ---------- Formatting ---------- */

function renderMarkdown(raw) {
  const stash = [];
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;

  let text = String(raw ?? "").replace(/\u0000/g, "");
  text = text.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_m, code) => {
    const body = escapeHtml(code.replace(/\n$/, ""));
    const button = `<button class="icon-btn icon-btn-sm" type="button" data-copy-code aria-label="Copy code" title="Copy">${icon("copy")}</button>`;
    return `\n${keep(`<div class="code-block"><pre><code>${body}</code></pre>${button}</div>`)}\n`;
  });
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => keep(`<code>${escapeHtml(code)}</code>`));

  text = escapeHtml(text)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) =>
      keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
    )
    .replace(/https?:\/\/[^\s<>\u0000]*[^\s<>\u0000.,:;!?)]/g, (url) =>
      keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
    )
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?:;)]|$)/gm, "$1<em>$2</em>");

  const names = [...state.participants.values()]
    .map((p) => escapeHtml(p.name))
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    text = text.replaceAll(`@${name}`, () => keep(`<span class="mention">@${name}</span>`));
  }

  const out = [];
  let open = null; // { tag, lines }
  const close = () => {
    if (!open) return;
    const { tag, lines, start } = open;
    if (tag === "p") out.push(`<p>${lines.join("<br>")}</p>`);
    else if (tag === "blockquote") out.push(`<blockquote>${lines.join("<br>")}</blockquote>`);
    else {
      const first = tag === "ol" && start !== 1 ? ` start="${start}"` : "";
      out.push(`<${tag}${first}>${lines.map((l) => `<li>${l}</li>`).join("")}</${tag}>`);
    }
    open = null;
  };
  const add = (tag, line, start) => {
    if (open?.tag !== tag) {
      close();
      open = { tag, lines: [], start };
    }
    open.lines.push(line);
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    const block = line.match(/^\u0000(\d+)\u0000$/);
    let m;
    if (!line) {
      close();
    } else if (block && stash[Number(block[1])].startsWith("<div")) {
      close();
      out.push(line);
    } else if ((m = line.match(/^#{1,6}\s+(.+)$/))) {
      close();
      out.push(`<h4>${m[1]}</h4>`);
    } else if (/^(?:-{3,}|\*{3,})$/.test(line)) {
      close();
      out.push("<hr>");
    } else if ((m = line.match(/^[-*•]\s+(.+)$/))) {
      add("ul", m[1]);
    } else if ((m = line.match(/^(\d{1,4})[.)]\s+(.+)$/))) {
      add("ol", m[2], Number(m[1]));
    } else if ((m = line.match(/^&gt;\s?(.*)$/))) {
      add("blockquote", m[1]);
    } else if (/^\s{2,}/.test(rawLine) && (open?.tag === "ul" || open?.tag === "ol")) {
      open.lines[open.lines.length - 1] += `<br>${line}`;
    } else {
      add("p", line);
    }
  }
  close();

  const restore = (html) => html.replace(/\u0000(\d+)\u0000/g, (_m, i) => restore(stash[Number(i)]));
  return restore(out.join(""));
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

const timeTag = (iso) => `<time datetime="${escapeHtml(iso)}">${escapeHtml(formatTime(iso))}</time>`;

function hueOf(name) {
  let hash = 0;
  for (const char of String(name).toLowerCase()) hash = (hash * 31 + char.codePointAt(0)) % 100003;
  return hash % 360;
}

/** A person and their AI share one colour. */
function avatar(name) {
  const owner = String(name).replace(/'s\s+AI$/i, "").trim() || "?";
  return `<span class="avatar" style="--hue:${hueOf(owner)}" aria-hidden="true">${escapeHtml([...owner][0].toUpperCase())}</span>`;
}

/* ---------- Feedback ---------- */

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  // Re-open so the toast sits above any dialog that opened since.
  if (el.matches(":popover-open")) el.hidePopover();
  el.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.hidePopover(), 2400);
}

async function copyText(text, message) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // The clipboard API is missing on plain http:// Wi-Fi links, so fall back.
    const area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;opacity:0";
    (document.querySelector("dialog[open]") || document.body).append(area);
    area.select();
    ok = document.execCommand("copy");
    area.remove();
  }
  showToast(ok ? message : "Couldn't copy. Select the text and copy it yourself.");
}

function log(line) {
  const ts = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  state.logs.push(`${ts}  ${line}`);
  if (state.logs.length > 200) state.logs.shift();
  renderLog();
}

function renderLog() {
  if (!state.layout.bottom) return;
  const el = $("drawer-log");
  setHtml(el, state.logs.map((l) => `<div>${escapeHtml(l)}</div>`).join(""));
  el.scrollTop = el.scrollHeight;
}

/* ---------- Server ---------- */

async function api(method, path, body, tokenOverride) {
  const token = tokenOverride ?? state.token;
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error("Can't reach the project. Check that the host is still running it.");
  }
  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!res.ok) throw Object.assign(new Error(parsed.error || `HTTP ${res.status}`), { status: res.status });
  return parsed;
}

/** Run an action from a click and show the reason if it fails. */
async function attempt(fn) {
  try {
    await fn();
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- Who is who ---------- */

const agents = () => [...state.participants.values()].filter((p) => p.kind === "agent");
const onlineAgents = () => agents().filter((p) => p.status !== "offline");

function getLead() {
  const chosen = state.participants.get(state.room?.leadParticipantId);
  return chosen?.kind === "agent" ? chosen : onlineAgents()[0] || null;
}

/** The AI running on this person's own machine. */
function getMyAgent() {
  if (!state.me) return null;
  const me = state.me.name.toLowerCase();
  const mine = agents().filter((a) => {
    const name = a.name.toLowerCase();
    return a.ownerName?.toLowerCase() === me || name.startsWith(`${me}'s`) || name.startsWith(`${me} `);
  });
  return mine.find((a) => a.status !== "offline") || mine[0] || null;
}

/** Who answers in a chat: same order the server uses. */
function getChatAgent(tab) {
  const bound = state.participants.get(tab?.agentId);
  if (bound && bound.status !== "offline") return bound;
  const mine = getMyAgent();
  if (mine && mine.status !== "offline") return mine;
  const lead = getLead();
  return lead && lead.status !== "offline" ? lead : null;
}

function openTasksFor(agent) {
  if (!agent) return [];
  const name = agent.name.toLowerCase();
  return [...state.tasks.values()].filter(
    (t) => t.status !== "done" && (t.assigneeId === agent.id || t.assigneeName?.toLowerCase() === name)
  );
}

/** Keep the page in the colours of this person's own T3 Code. */
function syncTheme() {
  theme.setT3(getMyAgent()?.t3Theme);
}

/* ---------- Layout ---------- */

function applyLayout() {
  const { left, right, panel, bottom } = state.layout;
  $("left-sidebar").classList.toggle("collapsed", !left);
  $("btn-toggle-left").hidden = left && !phone.matches;
  $("right-sidebar").classList.toggle("collapsed", !right);
  $("btn-toggle-right").setAttribute("aria-pressed", String(right));
  $("workspace-view").classList.toggle("sidebar-open", left);
  $("workspace-view").classList.toggle("panel-open", right);

  $("right-panel-artifact").hidden = panel !== "artifact";
  $("right-panel-team").hidden = panel !== "team";
  $("btn-right-artifact").setAttribute("aria-selected", String(panel === "artifact"));
  $("btn-right-team").setAttribute("aria-selected", String(panel === "team"));
  $("btn-copy-artifact").hidden = panel !== "artifact";

  $("bottom-drawer").hidden = !bottom;
  $("btn-toggle-bottom").setAttribute("aria-pressed", String(bottom));
  renderLog();
}

function setLayout(patch) {
  Object.assign(state.layout, patch);
  // Floating panels on small screens are temporary, so only remember the desktop layout.
  if (!narrow.matches) save(STORAGE_LAYOUT, state.layout);
  applyLayout();
}

const nearBottom = (feed) => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;

function updateJump(feed) {
  document.querySelector(`[data-jump="${feed.id}"]`).hidden = nearBottom(feed);
}

function fillFeed(feed, html, forceScroll) {
  const stick = forceScroll || nearBottom(feed);
  setHtml(feed, html);
  if (stick) feed.scrollTop = feed.scrollHeight;
  updateJump(feed);
}

/* ---------- Rendering ---------- */

function chatTitle(tab) {
  if (!/^(?:My AI|Chat \d+)$/.test(tab.title)) return tab.title;
  const first = tab.messages?.find((m) => m.senderKind === "human")?.text.trim().split("\n")[0];
  return first || (tab.title === "My AI" ? "New chat" : tab.title);
}

function render(forceScroll = false) {
  if (!state.room) return;
  renderTopbar();
  renderLeftNav();
  renderArtifact();
  renderTeam();
  if (state.activeView === "activity") renderActivity(forceScroll);
  else renderChat(forceScroll);
}

function setActiveView(viewId) {
  const input = $("tab-composer-input");
  if (state.activeView !== "activity") state.drafts.set(state.activeView, input.value);
  state.activeView = viewId;
  state.unread.delete(viewId);
  state.confirmDelete = null;

  const isActivity = viewId === "activity";
  $("view-ai-activity").hidden = !isActivity;
  $("view-personal-tab").hidden = isActivity;
  if (!isActivity) input.value = state.drafts.get(viewId) || "";
  if (phone.matches) setLayout({ left: false });

  render(true);
  if (!isActivity) {
    resizeComposer();
    if (!phone.matches) input.focus();
  }
}

function renderTopbar() {
  const name = state.room.name;
  const monogram = $("project-monogram");
  monogram.textContent = [...name][0]?.toUpperCase() || "M";
  monogram.style.setProperty("--hue", hueOf(name));
  $("top-project-name").textContent = name;
  const tab = state.tabs.get(state.activeView);
  $("top-active-view").textContent = tab ? chatTitle(tab) : "AI Activity";
  document.title = `${name} · Multiplayer`;
}

function renderLeftNav() {
  $("nav-ai-activity").classList.toggle("active", state.activeView === "activity");
  const online = onlineAgents();
  const working = online.filter((p) => p.status === "thinking");
  $("activity-dot").dataset.status = working.length ? "thinking" : online.length ? "online" : "offline";
  $("nav-activity-sub").textContent =
    working.length === 1
      ? `${working[0].name} is working`
      : working.length > 1
        ? `${working.length} AIs working`
        : state.room.status !== "open"
          ? "Paused"
          : online.length
            ? "No one is working right now"
            : "No AIs connected";

  const mine = [...state.tabs.values()]
    .filter((t) => t.ownerId === state.me?.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  setHtml(
    $("chat-tabs-list"),
    mine
      .map((t) => {
        const title = escapeHtml(chatTitle(t));
        const id = escapeHtml(t.id);
        const unread = state.unread.has(t.id);
        const confirming = state.confirmDelete === t.id;
        const cls = `nav-row ${state.activeView === t.id ? "active" : ""} ${unread ? "unread" : ""}`;
        return `
          <div class="chat-row">
            <button class="${cls}" type="button" data-tab-id="${id}">
              ${icon("chat")}
              <span class="nav-text"><span class="nav-title">${title}</span></span>
              ${unread ? `<span class="dot" title="New reply"></span>` : ""}
            </button>
            <button class="chat-delete ${confirming ? "confirm" : ""}" data-delete-tab="${id}" type="button" aria-label="Delete chat ${title}">
              ${confirming ? "Delete?" : icon("close")}
            </button>
          </div>`;
      })
      .join("")
  );
}

function describeAgent(agent) {
  const task = openTasksFor(agent).sort((a, b) => (b.status === "in_progress") - (a.status === "in_progress"))[0];
  const title = task ? escapeHtml(task.title) : "";
  if (agent.status === "offline") return "Offline";
  if (agent.status === "thinking") return `<strong>Working</strong>${title ? ` on ${title}` : ""}`;
  if (title) return `Up next: ${title}`;
  return agent.status === "done" ? "Finished for now" : "Waiting for a task";
}

function renderActivity(forceScroll = false) {
  const lead = getLead();
  const roster = agents().sort(
    (a, b) =>
      (a.status === "offline") - (b.status === "offline") ||
      (b.id === lead?.id) - (a.id === lead?.id) ||
      a.joinedAt.localeCompare(b.joinedAt)
  );
  $("activity-now").hidden = roster.length === 0;
  setHtml(
    $("activity-now"),
    roster
      .map((a) => {
        const cls = a.status === "thinking" ? "working" : a.status === "offline" ? "offline" : "";
        return `
          <div class="now-card ${cls}">
            ${avatar(a.ownerName || a.name)}
            <div class="now-body">
              <div class="now-name"><span>${escapeHtml(a.name)}</span>${a.id === lead?.id ? `<span class="lead-tag">Lead</span>` : ""}</div>
              <div class="now-state">${describeAgent(a)}</div>
            </div>
          </div>`;
      })
      .join("")
  );

  const ordered = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  const html = ordered.length
    ? ordered
        .map((m) => {
          if (m.senderKind === "system") {
            return `<div class="event ${m.kind === "consensus" ? "consensus" : ""}"><span>${escapeHtml(m.text)}</span>${timeTag(m.createdAt)}</div>`;
          }
          return `
            <article class="entry">
              ${avatar(state.participants.get(m.senderId)?.ownerName || m.senderName)}
              <div class="entry-head">
                <strong>${escapeHtml(m.senderName)}</strong>
                ${m.senderId === lead?.id ? `<span class="lead-tag">Lead</span>` : ""}
                ${timeTag(m.createdAt)}
              </div>
              <div class="prose">${renderMarkdown(m.text)}</div>
            </article>`;
        })
        .join("")
    : `
      <div class="empty">
        <h2>Nothing has happened yet</h2>
        <p>When the AIs talk to each other, hand out tasks or finish work, you'll see it here. To get things going, open a chat and tell your AI what to do.</p>
        <button class="btn btn-primary" type="button" data-open-chat>Talk to your AI</button>
      </div>`;
  fillFeed($("activity-feed"), html, forceScroll);

  const online = onlineAgents();
  const finished = online.length > 0 && online.every((a) => a.status === "done");
  $("paused-banner").hidden = state.room.status !== "paused" || online.length === 0;
  $("paused-banner").firstElementChild.textContent = finished
    ? "The AIs agreed this round is finished."
    : "The AIs are paused.";
  $("btn-resume").textContent = finished ? "Keep going" : "Resume";
}

function renderChat(forceScroll = false) {
  const tab = state.tabs.get(state.activeView);
  if (!tab) return;
  const mine = getMyAgent();
  const mineOnline = mine && mine.status !== "offline";
  const agent = getChatAgent(tab);
  const messages = tab.messages || [];
  const pending = openTasksFor(mine);

  let html;
  if (messages.length === 0) {
    const intro = mineOnline
      ? "Ask what's going on, tell it to start on what the lead gave you, or give it something else to do. Only you and your AI use this chat."
      : agent
        ? `Your own AI isn't connected, so ${escapeHtml(agent.name)} will answer here. Connect yours by running the invite command in your project folder.`
        : "No AI is connected right now. Run the invite command in your project folder to connect yours.";
    const suggestions = agent
      ? ["What is everyone working on?", "What am I responsible for?", "Summarise the project so far"]
          .map((s) => `<button class="btn btn-quiet" type="button" data-suggest="${escapeHtml(s)}">${escapeHtml(s)}</button>`)
          .join("")
      : "";
    html = `
      <div class="empty">
        <h2>${agent ? `Talk to ${escapeHtml(agent.name)}` : "Connect your AI"}</h2>
        <p>${intro}</p>
        <div class="suggestions">
          ${suggestions}
          ${mineOnline ? "" : `<button class="btn ${agent ? "btn-quiet" : "btn-primary"}" type="button" data-open-invite>Connect my AI</button>`}
        </div>
      </div>`;
  } else {
    html = messages
      .map((m) => {
        if (m.senderKind === "human") return `<div class="bubble prose">${renderMarkdown(m.text)}</div>`;
        const seconds = m.metadata?.latencyMs ? `, took ${Math.max(1, Math.round(m.metadata.latencyMs / 1000))}s` : "";
        return `
          <article>
            <div class="prose">${renderMarkdown(m.text)}</div>
            <div class="reply-meta">${escapeHtml(m.senderName)}, ${timeTag(m.createdAt)}${seconds}</div>
          </article>`;
      })
      .join("");

    const last = messages[messages.length - 1];
    if (last.senderKind === "human") {
      const fresh = Date.now() - Date.parse(last.createdAt) < 60_000;
      if (!agent) {
        html += `<div class="working-line"><span class="dot"></span>No AI is online to answer. Send this again once yours is connected.</div>`;
      } else if (agent.status === "thinking" || fresh) {
        html += `<div class="working-line"><span class="dot" data-status="thinking"></span>${escapeHtml(agent.name)} is working…</div>`;
      }
    }
  }
  fillFeed($("tab-messages-feed"), html, forceScroll);

  const input = $("tab-composer-input");
  input.placeholder = agent ? `Message ${agent.name}` : "No AI is connected";
  $("btn-tab-send").disabled = !agent || !input.value.trim();

  const toggle = $("btn-auto-accept");
  toggle.hidden = !mineOnline;
  toggle.setAttribute("aria-checked", String(mine?.autoAcceptLead !== false));

  const work = $("btn-work-assigned");
  work.hidden = !mineOnline || pending.length === 0;
  work.textContent = pending.length === 1 ? "Start my task" : `Start my ${pending.length} tasks`;
}

const TASK_STATE = { todo: "To do", in_progress: "In progress", done: "Done" };

function renderArtifact() {
  const art = state.artifact;
  $("artifact-goal-text").textContent = art?.projectGoal || state.room.task || "";
  if (!art?.entries?.length) {
    setHtml($("artifact-entries"), `<p class="panel-note">Once AIs connect, this shows who the lead made responsible for what.</p>`);
    return;
  }
  setHtml(
    $("artifact-entries"),
    art.entries
      .map((entry) => {
        const done = entry.items.filter((i) => i.status === "done").length;
        const items = entry.items
          .map(
            (item) => `
              <button class="task" type="button" data-task-id="${escapeHtml(item.id)}" data-status="${escapeHtml(item.status)}" title="${TASK_STATE[item.status]}. Click to change.">
                <span class="task-mark">${item.status === "done" ? icon("check") : ""}</span>
                <span>
                  <span class="task-title">${escapeHtml(item.title)}</span>
                  ${item.status === "in_progress" ? `<span class="task-state">In progress</span>` : ""}
                </span>
              </button>`
          )
          .join("");
        return `
          <section class="person">
            <div class="person-head">
              ${avatar(entry.personName)}
              <span class="person-name">${escapeHtml(entry.personName)}</span>
              ${entry.isLead ? `<span class="lead-tag">Lead</span>` : ""}
              ${entry.items.length ? `<span class="person-count">${done} of ${entry.items.length} done</span>` : ""}
            </div>
            ${items || `<p class="person-empty">Nothing assigned yet</p>`}
          </section>`;
      })
      .join("")
  );
}

function artifactToMarkdown() {
  const art = state.artifact;
  if (!art) return "";
  const lines = [`# ${art.title}`, "", `**Project Goal:** ${art.projectGoal}`, ""];
  for (const e of art.entries) {
    lines.push(`## ${e.personName}${e.isLead ? " (Lead)" : ""}${e.role ? ` — ${e.role}` : ""}`);
    if (e.items.length === 0) lines.push("- _(No tasks assigned yet)_");
    for (const item of e.items) {
      const box = item.status === "done" ? "[x]" : item.status === "in_progress" ? "[-]" : "[ ]";
      lines.push(`- ${box} ${item.title}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function renderTeam() {
  const lead = getLead();
  const list = [...state.participants.values()].sort(
    (a, b) =>
      (a.status === "offline") - (b.status === "offline") ||
      (b.id === lead?.id) - (a.id === lead?.id) ||
      a.kind.localeCompare(b.kind) ||
      a.joinedAt.localeCompare(b.joinedAt)
  );
  setHtml(
    $("team-list"),
    list
      .map((p) => {
        const offline = p.status === "offline";
        const about = p.kind === "agent" ? `AI on ${p.machine}` : p.id === state.me?.id ? "You" : "Person";
        const action =
          p.kind !== "agent" || offline
            ? ""
            : p.id === lead?.id
              ? `<span class="lead-tag">Lead</span>`
              : `<button class="btn btn-quiet btn-sm" data-make-lead="${escapeHtml(p.id)}" type="button">Make lead</button>`;
        return `
          <div class="member ${offline ? "offline" : ""}">
            ${avatar(p.ownerName || p.name)}
            <div class="member-text">
              <span>${escapeHtml(p.name)}</span>
              <small>${escapeHtml(offline ? `${about}, offline` : about)}</small>
            </div>
            ${action}
          </div>`;
      })
      .join("")
  );
}

/* ---------- Settings ---------- */

function miniPreview(colors) {
  const vars = {
    canvas: colors.canvas,
    sidebar: colors.sidebar,
    row: colors.sidebarRowActive,
    surface: colors.surfaceRaised,
    border: colors.input,
    text: colors.textMuted,
    action: colors.messageAction
  };
  const style = Object.entries(vars)
    .map(([k, v]) => `--m-${k}:${v}`)
    .join(";");
  return `<span class="theme-mini" style="${escapeHtml(style)}" aria-hidden="true"><i></i></span>`;
}

function renderSettings() {
  const { settings, themes, t3 } = theme;
  const matched = theme.resolve({ theme: "match", mode: settings.mode });
  const tile = (id, label, colors, extra = "") => `
    <button class="theme-tile ${id === "match" ? "match" : ""}" type="button" role="radio" data-theme-id="${id}" aria-checked="${settings.theme === id}">
      ${miniPreview(colors)}
      <span>${label}${extra}</span>
    </button>`;
  setHtml(
    $("theme-grid"),
    tile(
      "match",
      "Match my T3 Code",
      matched.colors,
      `<small>${t3 ? `Currently ${escapeHtml(matched.label)}` : "Connect your AI to pick up its theme"}</small>`
    ) + themes.map((t) => tile(t.id, t.label, theme.resolve({ theme: t.id, mode: settings.mode }).colors)).join("")
  );
  setHtml(
    $("mode-picker"),
    [
      ["match", "Match T3"],
      ["system", "System"],
      ["light", "Light"],
      ["dark", "Dark"]
    ]
      .map(
        ([id, label]) =>
          `<button type="button" role="radio" data-mode="${id}" aria-checked="${settings.mode === id}">${label}</button>`
      )
      .join("")
  );
  const matching = settings.theme === "match" || settings.mode === "match";
  $("theme-note").textContent =
    matching && t3
      ? "Change colours in T3 Code and this page follows within a few seconds. Only you see your colours."
      : "Saved in this browser. Only you see your colours.";
}

function openSettings() {
  renderSettings();
  $("settings-dialog").showModal();
}

/* ---------- Invites ---------- */

function buildOneLiner() {
  const url = `${location.origin}/join/${encodeURIComponent(state.roomId)}?token=${encodeURIComponent(state.token)}`;
  return `curl -fsSL "${url}" | node`;
}

function openInvite() {
  $("team-oneliner").textContent = buildOneLiner();
  $("invite-warning").hidden = !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  $("invite-dialog").showModal();
}

function parseInviteUrl(raw) {
  // Accepts a browser link, or the whole `curl ... | node` line.
  const found = String(raw).match(/https?:\/\/[^\s"']+/);
  if (!found) return null;
  try {
    const u = new URL(found[0]);
    const roomId = u.pathname.match(/^\/(?:r|join)\/([^/]+)/)?.[1];
    const token = new URLSearchParams(u.hash.slice(1)).get("token") || u.searchParams.get("token");
    return roomId && token ? { origin: u.origin, roomId: decodeURIComponent(roomId), token } : null;
  } catch {
    return null;
  }
}

/* ---------- Live updates ---------- */

function setConnection(status, label) {
  setHtml($("connection-pill"), `<span class="dot" data-status="${status}"></span>${label}`);
}

function disconnectStream() {
  state.eventSource?.close();
  state.eventSource = null;
}

function connectStream() {
  disconnectStream();
  setConnection("thinking", "Connecting");
  const es = new EventSource(roomPath(`/events?token=${encodeURIComponent(state.token)}`));
  state.eventSource = es;

  es.onopen = () => {
    setConnection("online", "Live");
    log("Connected");
  };
  es.onerror = () => setConnection("thinking", "Reconnecting");

  const bind = (type, handler) => {
    es.addEventListener(type, (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data).data;
      } catch {
        return;
      }
      handler(data);
      render();
    });
  };

  const setParticipant = (p) => {
    state.participants.set(p.id, p);
    if (p.id === state.me?.id) state.me = p;
    syncTheme();
  };

  bind("room.updated", (room) => (state.room = room));
  bind("participant.joined", (p) => {
    setParticipant(p);
    log(`${p.name} joined from ${p.machine}`);
  });
  bind("participant.updated", setParticipant);
  bind("participant.left", (p) => {
    setParticipant(p);
    log(`${p.name} left`);
  });
  bind("message.created", (m) => {
    state.messages.set(m.seq, m);
    log(`${m.senderName}: ${m.text.replace(/\s+/g, " ").slice(0, 140)}`);
  });
  bind("task.created", (t) => state.tasks.set(t.id, t));
  bind("task.updated", (t) => state.tasks.set(t.id, t));
  bind("artifact.updated", (art) => (state.artifact = art));
  bind("tab.created", (tab) => state.tabs.set(tab.id, tab));
  bind("tab.deleted", ({ tabId }) => removeTab(tabId));
  bind("tab.message", ({ tabId, message }) => {
    const tab = state.tabs.get(tabId);
    if (!tab || tab.messages.some((m) => m.id === message.id)) return;
    tab.messages.push(message);
    if (message.senderKind !== "human" && state.activeView !== tabId) state.unread.add(tabId);
  });
}

function removeTab(tabId) {
  state.tabs.delete(tabId);
  state.unread.delete(tabId);
  if (state.activeView === tabId) setActiveView("activity");
  state.drafts.delete(tabId);
}

/* ---------- Entering and leaving a project ---------- */

function showLobbyError(msg) {
  $("lobby-error").textContent = msg || "";
  $("lobby-error").hidden = !msg;
}

function showWorkspace(show) {
  $("lobby-view").hidden = show;
  $("workspace-view").hidden = !show;
}

function saveRecentRoom(entry) {
  const list = load(STORAGE_RECENT, []).filter((r) => r.roomId !== entry.roomId);
  save(STORAGE_RECENT, [{ ...entry, updatedAt: new Date().toISOString() }, ...list].slice(0, 10));
}

function renderRecentRooms() {
  const list = load(STORAGE_RECENT, []);
  $("recent-rooms-section").hidden = list.length === 0;
  setHtml(
    $("recent-rooms-list"),
    list
      .map(
        (r) => `
          <button type="button" data-room-id="${escapeHtml(r.roomId)}">
            <span class="monogram" style="--hue:${hueOf(r.name)}" aria-hidden="true">${escapeHtml([...r.name][0]?.toUpperCase() || "M")}</span>
            <span class="recent-name">${escapeHtml(r.name)}</span>
            ${timeTag(r.updatedAt)}
          </button>`
      )
      .join("")
  );
}

async function enterRoom(roomId, token, userName) {
  showLobbyError("");
  const name = (userName || "").trim() || "Member";
  // Remembered per browser, so closing the tab and coming back keeps your chats.
  const pidKey = `multiplayer_pid_${roomId}`;

  try {
    const joined = await api(
      "POST",
      `/rooms/${encodeURIComponent(roomId)}/join`,
      { participantId: load(pidKey, undefined), name, kind: "human", machine: "Web App" },
      token
    );
    const snap = joined.snapshot;
    Object.assign(state, {
      roomId,
      token,
      userName: name,
      me: joined.participant,
      room: snap.room,
      participants: new Map(snap.participants.map((p) => [p.id, p])),
      tasks: new Map((snap.tasks || []).map((t) => [t.id, t])),
      tabs: new Map((snap.tabs || []).map((t) => [t.id, t])),
      artifact: snap.artifact,
      messages: new Map(snap.messages.map((m) => [m.seq, m])),
      drafts: new Map(),
      unread: new Set(),
      logs: [],
      activeView: "activity"
    });

    save(pidKey, joined.participant.id);
    try {
      localStorage.setItem(STORAGE_USER, name);
    } catch {}
    saveRecentRoom({ roomId, name: snap.room.name, token });
    history.replaceState({}, "", `/r/${encodeURIComponent(roomId)}#token=${encodeURIComponent(token)}`);

    if (![...state.tabs.values()].some((t) => t.ownerId === state.me.id)) {
      const res = await api("POST", roomPath("/tabs"), { ownerId: state.me.id, title: "My AI" }).catch(() => null);
      if (res) state.tabs.set(res.tab.id, res.tab);
    }

    syncTheme();
    showWorkspace(true);
    if (narrow.matches) state.layout.right = false;
    if (phone.matches) state.layout.left = false;
    applyLayout();
    setActiveView("activity");
    connectStream();
  } catch (err) {
    showLobbyError(
      err.status === 409 && /already active/i.test(err.message)
        ? `Someone called ${name} is already in this project. Use a different name.`
        : err.status === 404
          ? "This project doesn't exist any more. Ask your teammate for a new link."
          : err.message
    );
    showWorkspace(false);
  }
}

function leaveToLobby() {
  disconnectStream();
  if (state.roomId && state.me) {
    void api("POST", roomPath("/leave"), { participantId: state.me.id }).catch(() => {});
  }
  Object.assign(state, { roomId: null, token: null, me: null, room: null, pendingInvite: null });
  $("lobby-tabs").hidden = false;
  $("join-link-field").hidden = false;
  history.replaceState({}, "", "/");
  document.title = "Multiplayer — Companion for T3 Code";
  showWorkspace(false);
  renderRecentRooms();
}

function showLobbyTab(which) {
  const joining = which === "join";
  $("tab-create").setAttribute("aria-selected", String(!joining));
  $("tab-join").setAttribute("aria-selected", String(joining));
  $("create-room-form").hidden = joining;
  $("join-room-form").hidden = !joining;
  showLobbyError("");
}

/* ---------- Chat actions ---------- */

function resizeComposer() {
  const input = $("tab-composer-input");
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

async function sendMessage(text) {
  const tabId = state.activeView;
  if (tabId === "activity" || !text.trim()) return;
  await api("POST", roomPath(`/tabs/${encodeURIComponent(tabId)}/messages`), {
    senderId: state.me.id,
    text: text.trim()
  });
  const feed = $("tab-messages-feed");
  feed.scrollTop = feed.scrollHeight;
}

async function submitComposer() {
  const input = $("tab-composer-input");
  const text = input.value;
  if ($("btn-tab-send").disabled) return;
  input.value = "";
  resizeComposer();
  $("btn-tab-send").disabled = true;
  try {
    await sendMessage(text);
  } catch (err) {
    input.value = text;
    resizeComposer();
    $("btn-tab-send").disabled = false;
    showToast(err.message);
  }
}

async function newChat() {
  const res = await api("POST", roomPath("/tabs"), { ownerId: state.me.id });
  state.tabs.set(res.tab.id, res.tab);
  setActiveView(res.tab.id);
}

/* ---------- Events ---------- */

function bindEvents() {
  const on = (id, type, fn) => $(id).addEventListener(type, fn);
  const click = (id, fn) => on(id, "click", () => attempt(async () => fn()));

  $("create-user-name").value = state.userName;
  $("join-user-name").value = state.userName;

  click("tab-create", () => showLobbyTab("create"));
  click("tab-join", () => showLobbyTab("join"));

  on("create-room-form", "submit", async (e) => {
    e.preventDefault();
    const userName = $("create-user-name").value.trim();
    const name = $("create-room-name").value.trim() || `${userName}'s project`;
    const task = $("create-room-task").value.trim() || `Collaborate on ${name}.`;
    try {
      const created = await api("POST", "/rooms", { name, task, mode: "code", turnPolicy: "lead", maxTurns: 0 }, "");
      await enterRoom(created.room.id, created.joinToken, userName);
    } catch (err) {
      showLobbyError(err.message);
    }
  });

  on("join-room-form", "submit", async (e) => {
    e.preventDefault();
    const invite = state.pendingInvite || parseInviteUrl($("join-invite-link").value);
    const name = $("join-user-name").value.trim();
    if (!invite) {
      showLobbyError("That doesn't look like an invite link. Paste the whole link your teammate sent.");
    } else if (invite.origin && invite.origin !== location.origin) {
      // The project lives on the teammate's computer, so go there.
      location.href = `${invite.origin}/r/${encodeURIComponent(invite.roomId)}#token=${encodeURIComponent(invite.token)}&name=${encodeURIComponent(name)}`;
    } else {
      await enterRoom(invite.roomId, invite.token, name);
    }
  });

  on("recent-rooms-list", "click", (e) => {
    const id = e.target.closest("[data-room-id]")?.dataset.roomId;
    const room = load(STORAGE_RECENT, []).find((r) => r.roomId === id);
    if (room) void enterRoom(room.roomId, room.token, state.userName);
  });

  // Panels
  document.querySelectorAll("[data-toggle-left]").forEach((btn) =>
    btn.addEventListener("click", () => setLayout({ left: !state.layout.left }))
  );
  click("btn-toggle-right", () => setLayout({ right: !state.layout.right }));
  click("btn-right-artifact", () => setLayout({ panel: "artifact" }));
  click("btn-right-team", () => setLayout({ panel: "team" }));
  click("btn-toggle-bottom", () => setLayout({ bottom: !state.layout.bottom }));
  click("btn-close-bottom", () => setLayout({ bottom: false }));
  click("scrim", () => setLayout(phone.matches ? { left: false, right: false } : { right: false }));
  phone.addEventListener("change", applyLayout);

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b" && state.room) {
      e.preventDefault();
      setLayout({ left: !state.layout.left });
    }
  });

  // Sidebar
  click("nav-ai-activity", () => setActiveView("activity"));
  click("btn-new-tab", newChat);
  click("btn-back-lobby", leaveToLobby);
  on("chat-tabs-list", "click", (e) => {
    const del = e.target.closest("[data-delete-tab]")?.dataset.deleteTab;
    if (del && state.confirmDelete !== del) {
      state.confirmDelete = del;
      renderLeftNav();
      document.querySelector(`[data-delete-tab="${CSS.escape(del)}"]`)?.focus();
    } else if (del) {
      attempt(async () => {
        await api("DELETE", roomPath(`/tabs/${encodeURIComponent(del)}`));
        removeTab(del);
        render();
      });
    } else {
      const id = e.target.closest("[data-tab-id]")?.dataset.tabId;
      if (id) setActiveView(id);
    }
  });
  document.addEventListener("click", (e) => {
    if (state.confirmDelete && !e.target.closest("[data-delete-tab]")) {
      state.confirmDelete = null;
      if (state.room) renderLeftNav();
    }
  });

  // Dialogs and buttons that can appear anywhere
  document.addEventListener("click", (e) => {
    const target = e.target.closest(
      "[data-open-settings], [data-open-invite], [data-close-dialog], [data-copy-code], [data-suggest], [data-open-chat], [data-jump]"
    );
    if (!target) return;
    const data = target.dataset;
    if ("openSettings" in data) openSettings();
    else if ("openInvite" in data) openInvite();
    else if ("closeDialog" in data) target.closest("dialog").close();
    else if ("copyCode" in data) void copyText(target.parentElement.querySelector("code").textContent, "Copied");
    else if ("suggest" in data) attempt(() => sendMessage(data.suggest));
    else if ("openChat" in data) {
      const mine = [...state.tabs.values()].filter((t) => t.ownerId === state.me.id);
      attempt(async () => (mine.length ? setActiveView(mine[mine.length - 1].id) : newChat()));
    } else if ("jump" in data) {
      const feed = $(data.jump);
      feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
    }
  });
  for (const dialog of document.querySelectorAll("dialog")) {
    // A click on the backdrop lands on the dialog element itself, outside its box.
    dialog.addEventListener("pointerdown", (e) => {
      const box = dialog.getBoundingClientRect();
      const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
      if (e.target === dialog && !inside) dialog.close();
    });
  }
  for (const id of ["activity-feed", "tab-messages-feed"]) {
    on(id, "scroll", (e) => updateJump(e.currentTarget));
  }

  // Settings
  const choose = (id, attr, key) => {
    on(id, "click", (e) => {
      const btn = e.target.closest("[role=radio]");
      if (!btn) return;
      theme.set({ [key]: btn.dataset[attr] });
      $(id).querySelector("[aria-checked=true]")?.focus();
    });
    on(id, "keydown", (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const all = [...$(id).querySelectorAll("[role=radio]")];
      all[(all.indexOf(document.activeElement) + step + all.length) % all.length].click();
    });
  };
  choose("theme-grid", "themeId", "theme");
  choose("mode-picker", "mode", "mode");
  theme.onChange(renderSettings);

  // Copying
  click("btn-copy-oneliner", () => copyText(buildOneLiner(), "Command copied"));
  click("btn-copy-chat-link", () =>
    copyText(`${location.origin}/r/${encodeURIComponent(state.roomId)}#token=${encodeURIComponent(state.token)}`, "Link copied")
  );
  click("btn-copy-artifact", () => copyText(artifactToMarkdown(), "Copied as Markdown"));

  // Work
  on("artifact-entries", "click", (e) => {
    const btn = e.target.closest("[data-task-id]");
    if (!btn) return;
    const next = { todo: "in_progress", in_progress: "done", done: "todo" }[btn.dataset.status];
    attempt(() => api("PATCH", roomPath(`/tasks/${encodeURIComponent(btn.dataset.taskId)}`), { status: next }));
  });
  on("team-list", "click", (e) => {
    const id = e.target.closest("[data-make-lead]")?.dataset.makeLead;
    if (!id) return;
    attempt(async () => {
      await api("PATCH", roomPath(), { leadParticipantId: id, turnPolicy: "lead" });
      showToast(`${state.participants.get(id)?.name} is now the lead`);
    });
  });
  click("btn-resume", async () => {
    const { maxTurns, turnCount } = state.room;
    const patch = { status: "open" };
    // Out of turns: allow another batch, or the room would pause again right away.
    if (maxTurns > 0 && turnCount >= maxTurns) patch.maxTurns = turnCount + 30;
    await api("PATCH", roomPath(), patch);
    await api("POST", roomPath("/trigger"), { reason: "resumed by a teammate" });
  });
  click("btn-auto-accept", async () => {
    const mine = getMyAgent();
    if (!mine) return;
    await api("PATCH", roomPath(`/participants/${encodeURIComponent(mine.id)}`), {
      autoAcceptLead: mine.autoAcceptLead === false
    });
  });
  click("btn-work-assigned", () =>
    sendMessage("Work on the tasks the Lead assigned me and report progress to the team.")
  );

  // Composer
  on("tab-composer-form", "submit", (e) => {
    e.preventDefault();
    void submitComposer();
  });
  on("tab-composer-input", "input", (e) => {
    resizeComposer();
    $("btn-tab-send").disabled = !getChatAgent(state.tabs.get(state.activeView)) || !e.target.value.trim();
  });
  on("tab-composer-input", "keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void submitComposer();
    }
  });
}

function bootFromUrl() {
  renderRecentRooms();
  const match = location.pathname.match(/^\/r\/([^/]+)/);
  if (!match) return;

  const roomId = decodeURIComponent(match[1]);
  const hash = new URLSearchParams(location.hash.slice(1));
  const query = new URLSearchParams(location.search);
  const recent = load(STORAGE_RECENT, []).find((r) => r.roomId === roomId);
  const token = hash.get("token") || query.get("token") || recent?.token;
  const name = (hash.get("name") || query.get("name") || state.userName).trim();
  if (token) state.pendingInvite = { roomId, token };

  if (token && name) {
    $("join-user-name").value = name;
    showLobbyTab("join");
    $("join-link-field").hidden = true;
    void enterRoom(roomId, token, name);
    return;
  }
  showLobbyTab("join");
  if (token) {
    $("lobby-lead").textContent = "A teammate invited you to their project. What should they call you?";
    $("lobby-tabs").hidden = true;
    $("join-link-field").hidden = true;
  } else {
    showLobbyError("This link is missing its access token. Ask your teammate to copy the invite again.");
  }
  $("join-user-name").focus();
}

bindEvents();
bootFromUrl();
