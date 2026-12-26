import { decodeInvite, encodeInvite, looksLikeCode } from "./invite-code.js";

const theme = window.MultiplayerTheme;

const STORAGE_RECENT = "multiplayer_recent_rooms_v1";
const STORAGE_USER = "multiplayer_user_name_v1";
const STORAGE_LAYOUT = "multiplayer_layout_v1";
const STORAGE_APP = "multiplayer_app_v1"; // key to the app on this computer
const STORAGE_NOTIFY = "multiplayer_notify_v1";

const STORAGE_PANEL = "multiplayer_panel_v1";

/** This is the panel next to T3 Code: the same page, with only the team in it. */
const PANEL = theme?.panel === true;
const unlessPanel = (query) => (PANEL ? { matches: false, addEventListener() {} } : window.matchMedia(query));
const narrow = unlessPanel("(max-width: 1080px)");
const phone = unlessPanel("(max-width: 720px)");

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
  role: null, // "owner" | "member" | "watcher"
  access: {}, // what the owner needs to know: links, who is asking to join, who is in
  appKey: "", // from the link, also for a browser that doesn't remember it
  app: null, // set on a person's own computer, where the page can open projects: { userName, problem }
  projects: [], // what the sidebar lists there
  projectKey: null, // the one that's open
  switching: null, // the one being opened
  allProjects: false, // whether the sidebar shows more than the latest
  reach: null, // who can open an invite: "anywhere" | "wifi" | "here"
  inviteSoon: false, // a link that works from anywhere is on its way
  inviteFailed: false,
  canCreate: true, // whether projects can be started on this server
  userName: loadUserName(),
  me: null,
  room: null,
  participants: new Map(),
  tasks: new Map(),
  claims: new Map(), // files an AI took, so the others stay out
  tabs: new Map(),
  artifact: null,
  messages: new Map(),
  activeView: "activity", // "activity" | tabId
  layout: { left: true, right: true, panel: "artifact", ...load(STORAGE_LAYOUT, {}) },
  drafts: new Map(),
  unread: new Set(),
  confirmDelete: null,
  confirmRemove: null,
  newLink: false, // the invite link stopped working and there is another one
  panel: { open: true, tab: "activity", ...(PANEL ? load(STORAGE_PANEL, {}) : {}) }, // next to T3 Code
  chat: null, // the chat that's open in T3 Code: { thread } or { project }
  here: null, // the project it's in: { key, title, own, team }. `team` means it's shared, and only then is there anything to see
  pinned: false, // or a project they went to from another chat
  hasTeams: false,
  sharing: null, // the project that's being shared right now: { title, error }
  leaving: false,
  live: false, // whether Live chat fills the page next to T3 Code's sidebar
  unseen: false, // something was said on it since
  laneOf: null, // whose lane the dialog is about
  tools: null, // whether other T3 Code chats can use the team's tools: { on, asked, possible }
  focus: null, // show only this AI in Live chat
  expanded: new Set(), // long messages opened by the reader
  editingTask: null,
  changesOf: null, // whose changes the dialog shows
  pendingInvite: null,
  listening: null, // AbortController of the running live connection
  lostSince: 0,
  idleSince: 0, // when the last AI stopped working
  clockSkew: 0 // this computer's clock minus the host's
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

/** The same text gives the same HTML until someone joins or gets another name, so each is worked out once. */
const madeMarkdown = { names: "", html: new Map() };

function renderMarkdown(raw) {
  const names = [...state.participants.values()].map((p) => p.name).join("\n");
  if (madeMarkdown.names !== names || madeMarkdown.html.size > 2000) Object.assign(madeMarkdown, { names, html: new Map() });
  const text = String(raw ?? "");
  if (!madeMarkdown.html.has(text)) madeMarkdown.html.set(text, makeMarkdown(text));
  return madeMarkdown.html.get(text);
}

function makeMarkdown(raw) {
  const stash = [];
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;

  let text = raw
    .replace(/\u0000/g, "")
    // The details of a task are for the AI that does it. People find them by clicking the task.
    .replace(/^(Assigned @[^:\n]+: )(.+)$/gm, (_m, who, task) => who + headline(task));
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

/* ---------- Notifications ---------- */

const canNotify = () => !PANEL && window.isSecureContext && "Notification" in window;
const notifyOn = () => canNotify() && load(STORAGE_NOTIFY, false) && Notification.permission === "granted";

function notify(title, body, view) {
  if (!notifyOn() || (document.visibilityState === "visible" && document.hasFocus())) return;
  let note;
  try {
    note = new Notification(title, { body: body.replace(/\s+/g, " ").slice(0, 160), icon: "/ui/icon.svg", tag: view });
  } catch {
    return; // Chrome on Android says it can, and then doesn't
  }
  note.onclick = () => {
    window.focus();
    if (state.room && (view === "activity" || state.tabs.has(view))) setActiveView(view);
    note.close();
  };
}

async function toggleNotify() {
  if (notifyOn()) {
    save(STORAGE_NOTIFY, false);
  } else {
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    save(STORAGE_NOTIFY, permission === "granted");
    if (permission !== "granted") showToast("Your browser blocks notifications for this page. Allow them in its site settings.");
  }
  renderSettings();
}

/* ---------- Server ---------- */

async function api(method, path, body, tokenOverride, signal) {
  const token = tokenOverride ?? state.token;
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res;
  let text;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal });
    text = await res.text();
  } catch {
    throw new Error("Can't reach the project. Is the host still running it?");
  }
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // A page from something in between, such as a Wi-Fi's sign-in page. The project itself said nothing.
    throw new Error("Can't reach the project. Is the host still running it?");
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

const isWatching = () => state.role === "watcher";

/** The AI running on this person's own machine. Same rule as the server. */
function getMyAgent() {
  if (!state.me) return null;
  const me = state.me.name.toLowerCase();
  const mine = agents().filter(
    (a) =>
      a.memberId === state.me.memberId &&
      (a.memberId || !a.ownerName || a.ownerName.toLowerCase() === me || a.name.toLowerCase().startsWith(`${me}'s`))
  );
  return mine.find((a) => a.status !== "offline") || mine[0] || null;
}

/** Who answers in a chat: your own AI, never someone else's. */
function getChatAgent() {
  const mine = getMyAgent();
  return isOnline(mine) ? mine : null;
}

const myTabs = () =>
  [...state.tabs.values()].filter((t) => t.ownerId === state.me?.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

function openTasksFor(agent) {
  if (!agent) return [];
  const name = agent.name.toLowerCase();
  return [...state.tasks.values()].filter(
    (t) => t.status !== "done" && (t.assigneeId === agent.id || t.assigneeName?.toLowerCase() === name)
  );
}

const isOnline = (p) => Boolean(p) && p.status !== "offline";
/** On team work. Chats run next to it, in threads of their own. */
const isWorking = (p) => p?.status === "thinking";
const isBusy = (p) => isWorking(p) || Boolean(p?.chattingSince);

/** Where this person's AI stopped to ask something, if it did. */
function myQuestion() {
  const mine = getMyAgent();
  return [mine, ...myTabs().filter((t) => t.agentId === mine?.id)].find((x) => x?.activity?.needsInput);
}
const ownerOf = (agent) => agent.ownerName || agent.name.replace(/'s\s+AI$/i, "").trim();
const taskAssignee = (t) =>
  state.participants.get(t.assigneeId) || agents().find((a) => a.name.toLowerCase() === t.assigneeName?.toLowerCase());

const placeholderGoal = (goal) => /^Collaborate on .+\.$/.test(goal || "");

/** The AIs have begun working as a team. */
const hasStarted = () => state.tasks.size > 0 || [...state.messages.values()].some((m) => m.senderKind === "agent");

/** The AIs stopped because they agree they're done, not because someone paused them. */
function isFinished() {
  const last = [...state.messages.values()].findLast((m) => m.senderKind === "system" && !m.metadata?.aside);
  return state.room.status === "paused" && last?.kind === "consensus";
}

const allDone = () => state.tasks.size > 0 && [...state.tasks.values()].every((t) => t.status === "done");

/** What others want from this person's AI. It does none of it before they agree. */
function myAsks() {
  const mine = getMyAgent();
  return isOnline(mine) ? mine.asks || [] : [];
}

/** The AI whose owner still has to agree to a task. */
const waitingFor = (taskId) => agents().find((a) => a.asks?.some((x) => x.taskId === taskId));

/** Whether this person can press Start on a task. */
function canStart(task) {
  if (isWatching()) return false;
  const agent = taskAssignee(task);
  if (task.status === "done" || !isOnline(agent) || isWorking(agent)) return false;
  return agent.id === getMyAgent()?.id && !waitingFor(task.id);
}

/** Keep the page in the colours of this person's own T3 Code. */
function syncTheme() {
  theme.setT3(getMyAgent()?.t3Theme);
}

/* ---------- Next to T3 Code ---------- */

/** Only T3 Code's page on this computer can have this panel in it; the server sees to that. */
const tellPage = (message) => PANEL && window.parent.postMessage(message, "*");

/** Whether there's anything to see in T3 Code: only while the open chat is in a shared project. */
const isOn = () => Boolean(state.here?.team);
const isLive = () => isOn() && state.live && Boolean(state.room);

function applyPanel() {
  const { open } = state.panel;
  const live = isLive();
  // Live chat is in the middle then, so the side has the other two.
  const tab = live && state.panel.tab === "activity" ? "artifact" : state.panel.tab;
  document.documentElement.toggleAttribute("data-live", live);
  $("btn-right-artifact").setAttribute("aria-selected", String(tab === "artifact"));
  $("btn-right-team").setAttribute("aria-selected", String(tab === "team"));
  document.documentElement.dataset.panel = !isOn() ? "off" : open || live ? "open" : "closed";
  document.body.dataset.tab = tab;
  for (const btn of document.querySelectorAll("[data-panel-tab]")) btn.setAttribute("aria-selected", String(btn.dataset.panelTab === tab));
  $("right-panel-artifact").hidden = tab !== "artifact";
  $("right-panel-team").hidden = tab !== "team";
  document.documentElement.toggleAttribute("data-no-side", live && !open);
  const does = !live ? "Hide your team" : open ? "Hide tasks and team" : "Show tasks and team";
  $("btn-toggle-right").title = does;
  $("btn-toggle-right").setAttribute("aria-label", does);
  $("btn-toggle-right").setAttribute("aria-expanded", String(open));
  tellShow();
}

/** What T3 Code's page shows of this. Only ever yes or no, never text from anyone. */
function tellShow() {
  tellPage({
    type: "show",
    on: isOn(),
    open: state.panel.open,
    live: isLive(),
    covering: document.querySelector("dialog[open]") !== null,
    project: Boolean(state.here),
    teams: state.hasTeams,
    online: !state.lostSince,
    unseen: state.unseen && !isLive()
  });
}

function setPanel(patch) {
  Object.assign(state.panel, patch);
  save(STORAGE_PANEL, state.panel);
  applyPanel();
  if (state.room) render(true);
}

/** Live chat in the middle, where a chat would be. */
function setLive(live) {
  state.live = live;
  if (live) state.unseen = false;
  if (live && state.focus) state.focus = null;
  applyPanel();
  if (state.room) render(true);
  // It may have been about another project than the chat that's under it.
  if (!live && state.pinned) void followChat(state.at).catch(() => {});
}

/** Which project the open chat is in, if it's one on this computer. The panel follows it only into shared ones. */
async function setHere(here) {
  Object.assign(state, { here, pinned: false });
  if (!isOn()) state.live = false;
  applyPanel();
  if (isOn() && here.key !== state.projectKey) await openProject(here.key, here.title);
}

const lookUp = async (about) => {
  const { teams, ...found } = await appApi("GET", `at?${new URLSearchParams(about ?? {})}`);
  state.hasTeams = teams;
  return found;
};

/** Shares the project of the open chat, or gets the code for one that's shared already. */
async function share() {
  if (!state.app) return notConnected();
  if (isOn()) {
    while (state.switching) await new Promise((resolve) => setTimeout(resolve, 100)); // it was opening already
    if (!state.room) throw new Error("The project isn't open yet. Try again in a moment.");
    return openInvite();
  }
  const about = state.chat;
  state.sharing = { title: state.here?.title ?? "this project" };
  renderInvite();
  $("invite-dialog").showModal();
  try {
    const found = await lookUp(about);
    if (!found.key) throw new Error("This chat isn't in a project. Open one that is, then share it.");
    const opened = await appApi("POST", found.team ? "open" : "share", { key: found.key, title: found.title }, AbortSignal.timeout(90_000));
    Object.assign(state, { here: { ...found, team: true }, hasTeams: true });
    await enterProject(opened);
    state.sharing = null;
    if ($("invite-dialog").open) await openInvite();
  } catch (err) {
    state.sharing = { ...state.sharing, error: err.message };
    renderInvite();
  }
}

/** Into Live chat of the team this person was in last, whatever chat is open. */
async function goToLive() {
  if (!isOn()) {
    const [team] = (await appApi("GET", "teams")).teams;
    if (!team) return;
    await setHere({ ...team, team: true });
    state.pinned = true;
  }
  if (state.room) setLive(true);
}

/** This browser has no key to the app yet, or the app didn't answer. */
function notConnected() {
  if (state.broken) return notice("Multiplayer couldn't start", state.broken, "Try again", () => location.reload());
  notice("Multiplayer isn't connected here yet", "Click Connect. If that doesn't work, run npx t3-multiplayer again: it opens this page the right way.", "Connect", () => window.open("/", "_top")); // that page has the key, and comes back here with it
}

function notice(title, text, label = "OK", run) {
  $("notice-title").textContent = title;
  $("notice-text").textContent = text;
  $("btn-notice").textContent = label;
  state.noticed = run;
  if (!$("notice-dialog").open) $("notice-dialog").showModal();
}

/** The project says this person isn't in it any more. If that's so, T3 Code goes back to normal. */
async function checkOver() {
  if (state.leaving || state.checkingOver || !state.projectKey) return;
  state.checkingOver = true;
  try {
    const { projectKey: key, room } = state;
    const seen = isOn() && state.here.key === key;
    const { over } = await appApi("POST", "over", { key });
    if (!over || state.projectKey !== key) return;
    leaveRoom();
    await followChat(state.at);
    if (seen && room) notice(`${room.name} has ended`, "Its host ended it, or took you off the team. Your code, branches and chats are as you left them.");
  } catch {
    // The app is closed as well, so there's no telling yet.
  } finally {
    state.checkingOver = false;
  }
}

/** Whether leaving ends it for the others too, because the project is on this computer. */
const isHost = () => (state.here ? state.here.own === true : state.role === "owner");

function openLeave() {
  const name = state.room?.name ?? state.here?.title ?? "this project";
  const host = isHost();
  $("leave-title").textContent = host ? `End ${name} for everyone?` : `Leave ${name}?`;
  setHtml(
    $("leave-text"),
    (host
      ? ["The project runs on your computer, so it ends for the whole team. Everyone's AI stops, Live chat, lanes and tasks close, and everyone's T3 Code goes back to normal.", "If you share it again, it starts fresh with a new code."]
      : ["Your AI stops, your lane ends, and tasks you didn't finish go back to the lead. The team sees on Live chat that you left.", "To come back you need a code, and the host has to let you in again."]
    )
      .concat(host ? "Nobody's code, branches, uncommitted changes or chats are touched." : "Your code, branches, uncommitted changes and chats stay as they are.")
      .map((line) => `<p class="dialog-note">${line}</p>`)
      .join("")
  );
  $("btn-leave").textContent = host ? "End for everyone" : "Leave team";
  $("leave-error").hidden = true;
  $("leave-dialog").showModal();
}

async function leaveTeam() {
  if (state.leaving) return;
  const name = state.room?.name ?? state.here?.title ?? "the project";
  state.leaving = true;
  $("btn-leave").disabled = true;
  try {
    const { reached } = await appApi("POST", "leave", { key: state.here?.key ?? state.projectKey });
    leaveRoom();
    state.here = null;
    $("leave-dialog").close();
    if (PANEL) await followChat(state.at);
    else {
      showBlank(`You left ${name}`, "", [["Open another project", "all"]]);
      void refreshProjects();
    }
    if (!reached) notice(`You left ${name}`, "The host's computer couldn't be reached, so they still see you on the team. Ask them to remove you there.");
  } catch (err) {
    $("leave-error").textContent = err.message;
    $("leave-error").hidden = false;
  } finally {
    state.leaving = false;
    $("btn-leave").disabled = false;
  }
}

/** The way to a chat inside T3 Code, from its link. */
const chatPath = (threadUrl) => String(threadUrl ?? "").match(/\/([\w-]+\/[\w:.%-]+)\/?(?:[?#].*)?$/)?.[1];

/** The chat this person's AI does its work for the team in, right there in T3 Code. */
function openThread(threadUrl) {
  const path = chatPath(threadUrl);
  if (path) tellPage({ type: "open", path: `/${path}` });
}

async function followChat({ path = "", project } = {}) {
  const thread = path.match(/^\/(?!(?:draft|settings|projects)\/)[\w-]+\/([\w:.%-]+)$/)?.[1];
  const about = project ? { project } : thread ? { thread: decodeURIComponent(thread) } : null;
  state.chat = about;
  if (!state.app) return;
  let found = await lookUp(about);
  // T3 Code takes a moment to save a chat that was only just started.
  for (let i = 0; about && i < 5 && !found.key && !found.noProject && state.chat === about; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    found = await lookUp(about);
  }
  if (state.chat === about) await setHere(found.key ? found : null);
}

function bindPanel() {
  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || !data) return;
    if (data.type === "look") theme.setLook({ dark: data.dark, colours: data.colours, font: data.font, size: data.size });
    else if (data.type === "at") {
      if (state.at && state.at.path !== String(data.path)) setLive(false);
      state.at = { path: String(data.path), project: data.project };
      if (data.signIn) void signIn();
      void followChat(state.at).catch(() => {});
    } else if (data.type === "live") {
      if (data.open === true) attempt(goToLive);
      else setLive(false);
    } else if (data.type === "share") attempt(share);
    else if (data.type === "join") {
      if (state.app) openPicker("join");
      else notConnected();
    }
  });
  $("btn-close-live").addEventListener("click", () => setLive(false));
  $("rail").addEventListener("click", () => setPanel({ open: true }));
  $("view-tabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-panel-tab]")?.dataset.panelTab;
    if (tab) setPanel({ tab });
  });
  // Links to a chat open it here instead of in another tab.
  document.addEventListener("click", (e) => {
    const link = e.target.closest("a[data-thread]");
    if (!link) return;
    e.preventDefault();
    openThread(link.href);
  });
  const watch = new MutationObserver(applyPanel);
  for (const dialog of document.querySelectorAll("dialog")) watch.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  showBlank("Opening…");
  tellPage({ type: "ready" });
}

/** T3 Code asks for a code, for example after it was reinstalled. It's this person's own computer, so get one. */
async function signIn() {
  if (Date.now() - (state.signedInAt ?? 0) < 60_000) return;
  state.signedInAt = Date.now();
  const { url } = await appApi("GET", "t3").catch(() => ({}));
  const token = url && new URLSearchParams(new URL(url).hash.slice(1)).get("token");
  if (token) tellPage({ type: "sign-in", token });
}

/** What the closed panel shows: who is there, and whether something needs an answer. */
function renderRail() {
  const waiting = waitingCount();
  $("rail-count").hidden = waiting === 0;
  $("rail-count").textContent = waiting;
  setHtml(
    $("rail-team"),
    onlineAgents()
      .slice(0, 8)
      .map((a) => `<span class="rail-person">${avatar(ownerOf(a))}<span class="dot" data-status="${isBusy(a) ? "thinking" : "online"}"></span></span>`)
      .join("")
  );
}

async function setTools(on) {
  state.tools = await appApi("POST", "tools", { on });
  if (on) showToast("Done. New chats in T3 Code know your team now.");
  renderAttention();
  renderSettings();
}

/* ---------- Layout ---------- */

function applyLayout() {
  if (PANEL) return applyPanel();
  const { left, right, panel } = state.layout;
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

/** How much of a long history is on the page at first, and is added with each "Show earlier messages". */
const FEED_PAGE = 120;

/**
 * The latest part of a long list. While someone reads further up, nothing is taken away above them,
 * and everyone else keeps a page that stays quick however long the project goes on.
 */
function latestOf(items, feed, what, forceScroll) {
  if (feed.showing !== what) Object.assign(feed, { showing: what, pages: 1, from: null });
  if (forceScroll) feed.pages = 1;
  const known = feed.from !== null && items.some((item) => item.id === feed.from);
  if (forceScroll || !known || nearBottom(feed)) feed.from = (items.at(-FEED_PAGE * feed.pages) ?? items[0])?.id ?? null;
  const at = Math.max(0, items.findIndex((item) => item.id === feed.from));
  return { items: items.slice(at), more: at ? `<button class="link-btn earlier" type="button" data-earlier="${feed.id}">Show earlier messages</button>` : "" };
}

/** Adds a page above what is being read, which stays where it is. */
function showEarlier(feed) {
  const below = feed.scrollHeight - feed.scrollTop;
  feed.pages++;
  feed.from = null;
  render();
  feed.scrollTop = feed.scrollHeight - below;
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
  state.idleSince = agents().some(isBusy) ? 0 : state.idleSince || Date.now();
  renderTopbar();
  renderAttention();
  renderLeftNav();
  renderArtifact();
  renderTeam();
  if (PANEL) {
    renderRail();
    tellShow();
  }
  if (state.activeView === "activity") renderActivity(forceScroll);
  else renderChat(forceScroll);
  tick();
}

function formatElapsed(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

const elapsed = (iso) => `<span class="elapsed" data-since="${escapeHtml(iso)}"></span>`;

/** Keeps "how long" labels moving without re-rendering anything. */
function tick() {
  const now = Date.now() - state.clockSkew;
  for (const el of document.querySelectorAll("[data-since]")) {
    el.textContent = formatElapsed(now - Date.parse(el.dataset.since));
  }
  for (const el of document.querySelectorAll("[data-ago]")) {
    const minutes = Math.floor((now - Date.parse(el.dataset.ago)) / 60_000);
    el.textContent =
      minutes < 1 ? "now" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
  }
}

function setActiveView(viewId) {
  const input = $("tab-composer-input");
  if (state.activeView !== "activity") state.drafts.set(state.activeView, input.value);
  state.activeView = viewId;
  if (!PANEL) save(`multiplayer_view_${state.roomId}`, viewId);
  state.unread.delete(viewId);
  state.confirmDelete = null;
  closeMentions();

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
  $("top-active-view").textContent = tab ? chatTitle(tab) : "Live chat";

  const mine = getMyAgent();
  const thread = $("link-open-thread");
  // Links only open on the machine the thread lives on.
  const threadUrl = tab ? tab.agentId === mine?.id && tab.threadUrl : mine?.threadUrl;
  thread.hidden = !/^https:\/\//.test(threadUrl);
  if (!thread.hidden) thread.href = threadUrl;
  if (PANEL) Object.assign(thread, { title: "Open your AI's team chat" }).dataset.thread = "";

  const paused = state.room.status === "paused";
  const pause = $("btn-pause");
  // While paused, Live chat has its own bar with the way forward.
  pause.hidden = onlineAgents().length === 0 || !hasStarted() || isFinished() || (paused && !tab);
  pause.title = paused ? "Let the AIs carry on" : "Stop handing out new work. AIs finish what they're on.";
  setHtml(pause, `${icon(paused ? "play" : "pause")}<span>${paused ? "Resume" : "Pause"}</span>`);

  const waiting = waitingCount();
  document.title = `${waiting ? `(${waiting}) ` : ""}${name} · Multiplayer`;
}

const waitingCount = () => state.unread.size + (state.access.requests?.length || 0) + myAsks().length + (myQuestion() ? 1 : 0);

/** One line under the top bar for the thing that needs this person now. */
function renderAttention() {
  const el = $("attention");
  const mine = getMyAgent();
  const [ask, ...moreAsks] = myAsks();
  const question = myQuestion();
  let html = "";
  if (state.lostSince && Date.now() - state.lostSince > 3000) {
    html = `<p><strong>Connection lost.</strong> Trying to get back. ${state.app && state.role === "owner" ? "If this stays, start <code>npx t3-multiplayer</code> again." : "If this stays, check that the host is still running the project."}</p>`;
  } else if (state.access.requests?.length) {
    const [{ id, name }, ...others] = state.access.requests;
    html = `
      <p><strong>${escapeHtml(name)} wants to join.</strong> Teammates can see your changes, so only let in people you know.${others.length ? ` ${others.length} more waiting.` : ""}</p>
      <button class="btn btn-quiet btn-sm" type="button" data-answer="deny" data-request="${escapeHtml(id)}">Decline</button>
      <button class="btn btn-primary btn-sm" type="button" data-answer="allow" data-request="${escapeHtml(id)}">Let in</button>`;
  } else if (state.newLink) {
    html = `
      <p><strong>Your code changed.</strong> The old one stopped working, so teammates need the new one to get back in. You don't have to let them in again.</p>
      <button class="btn btn-quiet btn-sm" type="button" data-link-sent>Done</button>
      <button class="btn btn-primary btn-sm" type="button" data-copy-invite>Copy code</button>`;
  } else if (question) {
    html = `
      <p><strong>Your AI has a question.</strong> It carries on once you answer${PANEL ? "" : " in T3 Code"}.</p>
      ${/^https:\/\//.test(question.threadUrl) ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(question.threadUrl)}" target="_blank" rel="noopener noreferrer" ${PANEL ? "data-thread" : ""}>${PANEL ? "Answer" : "Answer in T3 Code"}</a>` : ""}`;
  } else if (ask && (ask.kind === "lane" || ask.kind === "lead")) {
    const lane = ask.lane;
    const folders = lane?.folders.length ? ` It covers ${lane.folders.map((f) => `<code>${escapeHtml(f)}</code>`).join(", ")}.` : "";
    const giver = ask.from === mine?.name ? "Your AI asks for" : `${escapeHtml(ask.from)} wants to give your AI`;
    html = lane
      ? `
      <p class="ask-text"><strong>${giver} the lane “${escapeHtml(lane.name)}”.</strong>${folders} <span class="ask-details whole">Say yes once. From then on your AI does whatever anyone on the team asks in this lane, without asking you again. You can end it under Team.</span></p>
      <button class="btn btn-quiet btn-sm" type="button" data-ask="${escapeHtml(ask.id)}" data-agree="no">No</button>
      <button class="btn btn-primary btn-sm" type="button" data-ask="${escapeHtml(ask.id)}" data-agree="yes">Yes</button>`
      : `
      <p class="ask-text"><strong>Let your AI lead by itself?</strong> ${inlineCode(ask.text)} <span class="ask-details whole">Say yes once. From then on it reads what the team reports, checks and merges their pull requests, and hands out the next work without asking you again.</span></p>
      <button class="btn btn-quiet btn-sm" type="button" data-ask="${escapeHtml(ask.id)}" data-agree="no">Ask me each time</button>
      <button class="btn btn-primary btn-sm" type="button" data-ask="${escapeHtml(ask.id)}" data-agree="yes">Yes</button>`;
  } else if (ask) {
    const news = ask.kind === "news";
    // One teammate's answer fits here. News from several is for the activity feed.
    const said =
      news && ask.text === `${ask.from} reported back.`
        ? opening([...state.messages.values()].findLast((m) => m.senderKind === "agent" && m.senderName === ask.from))
        : "";
    const title = headline(ask.text);
    const details = title.endsWith("…") ? ask.text : ask.text.slice(title.length).replace(/^[\s.!?:;|–—]+/, "");
    const what =
      ask.kind === "task"
        ? `<strong>${escapeHtml(ask.from)} wants your AI to:</strong> ${inlineCode(title)}${details ? `<span class="ask-details">${inlineCode(details)}</span>` : ""}`
        : news
          ? `<strong>${inlineCode(ask.text)}</strong> ${said ? `<span class="ask-details">${inlineCode(said)}</span> ` : ""}Should your AI look at it and plan what's next?`
          : `<strong>${escapeHtml(ask.from)} wrote to your AI:</strong> ${inlineCode(ask.text)}`;
    html = `
      <p class="ask-text">${what}${moreAsks.length ? ` <span class="more-asks">${moreAsks.length} more after this</span>` : ""}</p>
      <button class="btn btn-quiet btn-sm" type="button" data-ask="${escapeHtml(ask.id)}" data-agree="no">${news ? "Not now" : "Disagree"}</button>
      <button class="btn btn-primary btn-sm" type="button" data-ask="${escapeHtml(ask.id)}" data-agree="yes">${news ? "Go ahead" : "Agree"}</button>`;
  } else if (!state.app && mine && !isOnline(mine) && state.tabs.get(state.activeView)?.messages.length !== 0) {
    // An empty chat already shows the command.
    html = `
      <p><strong>Your AI is disconnected.</strong> Run the command again in your project folder to bring it back.</p>
      <button class="btn btn-quiet btn-sm" type="button" data-copy-oneliner>Copy command</button>`;
  }
  const offer = !html && PANEL && state.tools?.possible && !state.tools.on && !state.tools.asked;
  el.classList.toggle("offer", offer);
  if (offer) {
    html = `
      <p><strong>Let your AI write on Live chat?</strong> Then tell any chat what the team should do, and it posts it there. This adds tools called “multiplayer” to T3 Code's settings.</p>
      <button class="btn btn-quiet btn-sm" type="button" data-tools="off">No thanks</button>
      <button class="btn btn-primary btn-sm" type="button" data-tools="on">Allow</button>`;
  }
  el.hidden = !html;
  setHtml(el, html);
  const { request, ask: asked } = el.querySelector("[data-request], [data-ask]")?.dataset ?? {};
  const about = request ?? asked;
  if (el.about !== about) Object.assign(el, { about, changedAt: performance.now() });
}

/** The bar goes on to the next question at once, so a second click, or one already on its way, isn't an answer to that. */
const justChanged = (e) => e.detail > 1 || performance.now() - ($("attention").changedAt ?? 0) < 350;

function renderLeftNav() {
  $("nav-ai-activity").classList.toggle("active", state.activeView === "activity");
  const online = onlineAgents();
  const working = online.filter(isBusy);
  $("nav-ai-activity").querySelector(".live-pill").classList.toggle("off", !online.length || Boolean(state.lostSince));
  $("nav-activity-sub").textContent =
    working.length === 1
      ? `${working[0].name} is working`
      : working.length > 1
        ? `${working.length} AIs working`
        : state.room.status !== "open"
          ? isFinished()
            ? "Finished"
            : "Paused"
          : online.length
            ? allDone()
              ? "All tasks done"
              : "No one is working right now"
            : "No AIs connected";

  renderProjects();
}

function renderChatRows() {
  return myTabs()
      .map((t) => {
        const title = escapeHtml(chatTitle(t));
        const id = escapeHtml(t.id);
        const unread = state.unread.has(t.id);
        const confirming = state.confirmDelete === t.id;
        const cls = `nav-row ${state.activeView === t.id ? "active" : ""} ${unread ? "unread" : ""}`;
        return `
          <div class="chat-row">
            <button class="${cls}" type="button" data-tab-id="${id}">
              <span class="nav-text"><span class="nav-title">${title}</span></span>
              ${renderChatState(t, unread)}
            </button>
            <button class="chat-delete ${confirming ? "confirm" : ""}" data-delete-tab="${id}" type="button" aria-label="Delete chat ${title}">
              ${confirming ? "Delete?" : icon("close")}
            </button>
          </div>`;
      })
      .join("");
}

const monogram = (name) =>
  `<span class="monogram" style="--hue:${hueOf(name)}" aria-hidden="true">${escapeHtml([...name][0]?.toUpperCase() || "M")}</span>`;

/** Every project with the open one's chats under it, like T3 Code. A teammate's browser only has the one. */
function renderProjects() {
  if (!state.app) return setHtml($("chat-tabs-list"), state.room ? renderChatRows() : "");
  const LATEST = 8;
  const shown = state.projects.filter((p, i) => state.allProjects || i < LATEST || p.status || p.key === state.projectKey);
  const rows = shown.map((p) => {
    const current = p.key === state.projectKey && state.room;
    const title = current ? state.room.name : p.title;
    const key = escapeHtml(p.key);
    const asks = !current && p.requests > 0;
    const side = current
      ? `<button class="project-side icon-btn icon-btn-sm" type="button" data-new-chat aria-label="New chat in ${escapeHtml(title)}" title="New chat">${icon("new")}</button>`
      : p.team && !p.status
        ? `<button class="project-side quiet icon-btn icon-btn-sm" type="button" data-leave="${escapeHtml(p.roomId)}" aria-label="Remove ${escapeHtml(title)} from the list" title="Remove from list">${icon("close")}</button>`
        : "";
    const status = current
      ? ""
      : state.switching === p.key
        ? `<span class="chat-state"><span class="dot" data-status="thinking"></span></span>`
        : asks
          ? `<span class="chat-state asks">Wants in</span>`
          : p.status
            ? `<span class="chat-state" title="${p.status === "thinking" ? "Your AI is working" : "Your AI is connected"}"><span class="dot" data-status="${p.status}"></span></span>`
            : "";
    return `
      <div class="project-row">
        <button class="nav-row ${current ? "current" : ""}" type="button" data-project="${key}" title="${escapeHtml(p.team ? `A teammate's project. Your copy: ${p.where}` : p.where)}" ${current ? 'aria-current="true"' : ""}>
          ${monogram(title)}
          <span class="nav-text"><span class="nav-title">${escapeHtml(title)}</span></span>
          ${p.team ? `<span class="project-team" title="A teammate's project">${icon("team")}</span>` : ""}
          ${status}
        </button>
        ${side}
      </div>
      ${current ? `<div class="project-chats">${renderChatRows()}</div>` : ""}`;
  });
  const hidden = state.projects.length - shown.length;
  if (hidden > 0) rows.push(`<button class="show-more" type="button" data-show-more>Show more</button>`);
  setHtml($("chat-tabs-list"), rows.join(""));
}

function renderChatState(tab, unread) {
  if (tab.activity?.needsInput) return `<span class="chat-state asks">Question</span>`;
  if (tab.activity) return `<span class="chat-state"><span class="dot" data-status="thinking" title="Working"></span></span>`;
  if (unread) return `<span class="chat-state"><span class="dot" title="New reply"></span></span>`;
  return tab.messages?.length ? `<span class="chat-state" data-ago="${escapeHtml(tab.updatedAt)}"></span>` : "";
}

const inlineCode = (text) => escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");

/** AIs write a task as a title followed by details. This is the title, same rule as the server's. */
function headline(task) {
  const text = task.trim();
  const first = /^(.{3,90}?)(?:[.!?:;](?=\s|$)|\n|\s+[|–—]\s)/s.exec(text)?.[1] ?? text;
  return first.length > 90 ? `${first.slice(0, 88).replace(/\s+\S*$/, "")}…` : first;
}

/** The start of what an AI told the team, without the names it was meant for. */
function opening(message) {
  const text = (message?.text ?? "").replace(/^(?:@[^\n:,]{1,40}?'s AI[:,]?\s*)+/, "").replace(/\s+/g, " ").trim();
  return text.length > 180 ? `${text.slice(0, 178).replace(/\s+\S*$/, "")}…` : text;
}

const plain = (text) => escapeHtml(String(text).replace(/[`*#]/g, ""));

/** What an AI is up to, in one or two lines. */
function describeAgent(agent) {
  const open = openTasksFor(agent).sort((a, b) => (b.status === "in_progress") - (a.status === "in_progress"));
  const title = open[0] ? plain(headline(open[0].title)) : "";
  if (!isOnline(agent)) return "Offline";
  if (isWorking(agent)) {
    const activity = agent.activity;
    const mine = agent.id === getMyAgent()?.id;
    if (activity?.needsInput) {
      return `<strong>${mine ? "Waiting for your answer in T3 Code" : `Waiting for ${escapeHtml(ownerOf(agent))} to answer a question`}</strong>`;
    }
    const step = activity?.steps.at(-1);
    return step ? plain(step) : title ? `Working on ${title}` : "Thinking…";
  }
  // What is said in a private chat stays between the AI and its owner.
  if (agent.chattingSince) return `Working with ${agent.id === getMyAgent()?.id ? "you" : escapeHtml(ownerOf(agent))} in a chat`;
  if (title) {
    return waitingFor(open[0].id)
      ? `Waiting for ${agent.id === getMyAgent()?.id ? "you" : escapeHtml(ownerOf(agent))} to agree: ${title}`
      : `Up next: ${title}`;
  }
  const didSomething = [...state.tasks.values()].some((t) => taskAssignee(t)?.id === agent.id);
  return didSomething ? "All tasks done" : "Nothing to do yet";
}

/** The AI's own notes while it works, newest last. */
function renderSteps(activity, limit) {
  const steps = (activity?.steps || []).slice(-limit);
  if (!steps.length) return "";
  return `<ol class="steps">${steps.map((text) => `<li>${plain(text)}</li>`).join("")}</ol>`;
}

const isLong = (text) => text.length > 1500 || text.split("\n").length > 24;

function renderEntry(m, lead) {
  const collapsed = isLong(m.text) && !state.expanded.has(m.id);
  const sender = state.participants.get(m.senderId);
  const mine = getMyAgent();
  const toMe = mine && m.senderId !== mine.id && m.mentions?.includes(mine.name);
  if (m.metadata?.lane) return renderLane(m, sender);
  return `
    <article class="entry ${toMe ? "to-me" : ""}">
      ${avatar(sender?.ownerName || m.senderName)}
      <div class="entry-head">
        <strong>${escapeHtml(m.senderName)}</strong>
        ${m.senderId === lead?.id ? `<span class="lead-tag">Lead</span>` : ""}
        ${sender?.lane ? `<span class="lane-tag" title="${escapeHtml(sender.lane.folders.join(", "))}">${escapeHtml(sender.lane.name)}</span>` : ""}
        ${timeTag(m.createdAt)}
      </div>
      <div class="prose ${collapsed ? "collapsed" : ""}">${renderMarkdown(m.text)}</div>
      ${collapsed ? `<button class="link-btn more" type="button" data-expand="${escapeHtml(m.id)}">Show all</button>` : ""}
    </article>`;
}

/** Someone took a lane, or finished it. */
function renderLane(m, sender) {
  return `
    <article class="entry lane-entry">
      ${avatar(sender?.ownerName || m.senderName)}
      <div class="entry-head">
        <strong>${escapeHtml(m.senderName)}</strong>
        ${timeTag(m.createdAt)}
      </div>
      <div class="prose"><p>${escapeHtml(m.text)}</p></div>
    </article>`;
}

function renderEvent(m, isLast) {
  const cls = m.metadata?.error ? "error" : m.kind === "consensus" ? "consensus" : "";
  const agent = state.participants.get(m.metadata?.participantId);
  const retry = !isWatching() && m.metadata?.error && isLast && agent && agent.id === getMyAgent()?.id && isOnline(agent) && !isWorking(agent);
  return `
    <div class="event ${cls}">
      <span>${inlineCode(m.text)}</span>
      ${retry ? `<button class="link-btn" type="button" data-retry-agent="${escapeHtml(agent.id)}">Try again</button>` : timeTag(m.createdAt)}
    </div>`;
}

function renderCards(lead) {
  const roster = agents().sort(
    (a, b) =>
      isOnline(b) - isOnline(a) || (b.id === lead?.id) - (a.id === lead?.id) || a.joinedAt.localeCompare(b.joinedAt)
  );
  $("activity-now").hidden = roster.length === 0;
  setHtml(
    $("activity-now"),
    roster
      .map((a) => {
        const cls = isBusy(a) ? "working" : isOnline(a) ? "" : "offline";
        const since = a.activity?.startedAt || a.chattingSince;
        return `
          <button class="now-card ${cls} ${a.activity?.needsInput ? "blocked" : ""}" type="button" data-focus="${escapeHtml(a.id)}" aria-pressed="${state.focus === a.id}">
            ${avatar(ownerOf(a))}
            <span class="now-body">
              <span class="now-name"><span>${escapeHtml(a.name)}</span>${a.id === lead?.id ? `<span class="lead-tag">Lead</span>` : ""}${since ? elapsed(since) : ""}</span>
              <span class="now-state">${describeAgent(a)}</span>
            </span>
          </button>`;
      })
      .join("")
  );
}

function renderActivity(forceScroll = false) {
  const lead = getLead();
  const focus = state.participants.get(state.focus);
  renderCards(lead);
  renderLiveNote();

  if (state.messages.size === 0 && !focus) {
    $("paused-banner").hidden = true;
    const text = PANEL && onlineAgents().length
      ? "This is where your team's AIs talk to each other. Tell your own AI in any chat what the team should do, and it writes it here."
      : isWatching()
      ? "When the team's AIs talk to each other or finish something, it shows up here."
      : onlineAgents().length
      ? "Tell your AI what you're building. The AIs talk to each other here while they work, and everyone can follow along."
      : "Once AIs are connected and working, everyone can follow along here.";
    fillFeed(
      $("activity-feed"),
      `<div class="empty"><h2>Nothing here yet</h2><p>${text}</p>${isWatching() || PANEL ? "" : `<div class="suggestions"><button class="btn btn-quiet" type="button" data-open-chat>Open my chat</button></div>`}</div>`
    );
    return;
  }

  const ordered = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  const shown = focus
    ? ordered.filter(
        (m) => m.senderId === focus.id || m.mentions?.includes(focus.name) || m.metadata?.participantId === focus.id || m.metadata?.overlap?.participantIds.includes(focus.id)
      )
    : ordered;
  const latest = latestOf(shown, $("activity-feed"), `activity ${state.roomId} ${focus?.id}`, forceScroll);
  let html = latest.more + latest.items
    .map((m) => (m.senderKind === "system" ? renderEvent(m, m === ordered.at(-1)) : renderEntry(m, lead)))
    .join("");

  if (focus) {
    html = `
      <div class="focus-bar">
        <span>Only showing ${escapeHtml(focus.name)}</span>
        <button class="link-btn" type="button" data-focus="${escapeHtml(focus.id)}">Show everyone</button>
      </div>
      ${html || `<p class="quiet">${escapeHtml(focus.name)} hasn't said anything to the team yet.</p>`}`;
    const activity = focus.activity;
    if (activity) {
      html += `<div class="live">${renderWorkingLine(`${escapeHtml(focus.name)} is working`, activity)}${renderSteps(activity, 12)}</div>`;
    }
  }
  fillFeed($("activity-feed"), html, forceScroll);
  renderPaused();
}

/** Why there is nowhere to type. */
function renderLiveNote() {
  const text = isWatching()
    ? "Only the team's AIs write here."
    : `Only the AIs write here. To say something, tell ${PANEL ? "your AI in one of your chats" : "your own AI in a chat"}.`;
  setHtml($("live-note"), `${icon("lock")}<span>${text}</span>`);
}

function renderWorkingLine(label, activity) {
  return `<div class="working-line"><span class="dot" data-status="thinking"></span><span>${label}</span>${activity ? elapsed(activity.startedAt) : ""}</div>`;
}

function renderPaused() {
  const online = onlineAgents();
  const paused = state.room.status === "paused";
  // Tasks are left but nobody is on them: offer to get the lead going again.
  const left = [...state.tasks.values()].some((t) => t.status !== "done");
  const asking = agents().some((a) => isOnline(a) && a.asks?.length);
  const idle = !paused && left && !asking && state.idleSince > 0 && Date.now() - state.idleSince > 4000;
  $("paused-banner").hidden = online.length === 0 || (!paused && !idle) || myAsks().length > 0;
  const finished = isFinished();
  const stillGoing = online.filter(isWorking).length;
  $("paused-banner").firstElementChild.textContent = finished
    ? "All done. What's next?"
    : stillGoing
      ? `Paused. ${stillGoing === 1 ? "One AI is" : `${stillGoing} AIs are`} finishing up first.`
      : paused
        ? "The AIs are paused."
        : "There are tasks left, but nobody is working on them.";
  $("btn-resume").textContent = finished ? "Keep going" : paused ? "Resume" : "Ask the lead to continue";
  $("btn-open-chat").hidden = !finished || PANEL;
  $("btn-resume").className = `btn btn-sm ${finished ? "btn-quiet" : "btn-primary"}`;
  $("paused-banner").classList.toggle("finished", finished);
}

/** What happens between sending a message and getting the answer. */
function renderPending(tab, agent, last) {
  if (!agent) {
    return `<div class="working-line"><span class="dot"></span>No AI is online to answer. Try again once yours is connected.</div>`;
  }
  const name = escapeHtml(agent.name);
  if (tab.activity) return renderWorkingLine(`${name} is working`, tab.activity) + renderSteps(tab.activity, 5);
  const waited = Date.now() - state.clockSkew - Date.parse(last.createdAt);
  if (waited < 20_000) return renderWorkingLine(`Sent to ${name}`);
  return `<div class="working-line"><span class="dot"></span><span>${name} hasn't picked this up.</span><button class="link-btn" type="button" data-ask-again>Send again</button></div>`;
}

function renderChat(forceScroll = false) {
  const tab = state.tabs.get(state.activeView);
  if (!tab) return;
  const mine = getMyAgent();
  const mineOnline = mine && mine.status !== "offline";
  const agent = getChatAgent(tab);
  const messages = tab.messages || [];
  const pending = isWorking(mine) ? [] : openTasksFor(mine);

  let html;
  if (messages.length === 0) {
    const building = placeholderGoal(state.room.task);
    const where = state.app
      ? `<button class="project-pick" type="button" data-pick-project title="Choose another project">${escapeHtml(state.room.name)}${icon("chevron")}</button>`
      : escapeHtml(state.room.name);
    const title = !agent ? "Connect your AI" : `What should we build in ${where}?`;
    let body;
    if (!agent) {
      body = `
        <p>${mine ? "Your AI is offline." : "Your chats run on your own T3 Code."} Paste this into a terminal and choose your copy of the project. This page moves on as soon as your AI joins.</p>
        <div class="copy-box"><code>${escapeHtml(buildOneLiner())}</code><button class="btn btn-primary btn-sm" type="button" data-copy-oneliner>Copy command</button></div>`;
    } else {
      const others = onlineAgents().filter((a) => a.id !== agent.id);
      const help = building
        ? others.length
          ? `Describe it below. ${agent.id === getLead()?.id ? "Your AI shares the work with" : "Also here:"} ${escapeHtml(others.map((a) => a.name).join(", "))}.`
          : "Describe it below and your AI gets to work. Teammates can join at any time."
        : "";
      const suggestions = building
        ? ""
        : ["What is everyone working on?", "What am I responsible for?"]
            .map((s) => `<button class="btn btn-quiet" type="button" data-suggest="${escapeHtml(s)}">${escapeHtml(s)}</button>`)
            .join("");
      body = `
        ${help ? `<p>${help}</p>` : ""}
        <div class="suggestions">${suggestions}</div>`;
    }
    html = `<div class="empty"><h2>${title}</h2>${body}</div>`;
  } else {
    const latest = latestOf(messages, $("tab-messages-feed"), tab.id, forceScroll);
    html = latest.more + latest.items
      .map((m) => {
        if (m.senderKind === "human") return `<div class="bubble prose">${renderMarkdown(m.text)}</div>`;
        if (m.metadata?.error) {
          return `
            <article class="problem">
              <p><strong>${escapeHtml(m.senderName)} couldn't answer.</strong> ${escapeHtml(m.text)}</p>
              ${m === messages.at(-1) ? `<button class="btn btn-quiet btn-sm" type="button" data-ask-again>Try again</button>` : ""}
            </article>`;
        }
        const took = m.metadata?.latencyMs ? `, took ${formatElapsed(m.metadata.latencyMs)}` : "";
        return `
          <article class="reply">
            <div class="prose">${renderMarkdown(m.text)}</div>
            <div class="reply-meta">
              <span>${escapeHtml(m.senderName)}, ${timeTag(m.createdAt)}${took}</span>
              <button class="icon-btn icon-btn-sm" type="button" data-copy-message="${escapeHtml(m.id)}" aria-label="Copy reply" title="Copy reply">${icon("copy")}</button>
            </div>
          </article>`;
      })
      .join("");

    const last = messages[messages.length - 1];
    if (tab.activity || last.senderKind === "human") html += renderPending(tab, agent, last);
  }
  // Team work goes on next to this chat.
  const elsewhere = isWorking(agent);
  $("chat-status").hidden = !elsewhere;
  if (elsewhere) {
    setHtml(
      $("chat-status"),
      `<span class="dot" data-status="thinking"></span><span>On team work: ${describeAgent(agent)}</span>${agent.activity ? elapsed(agent.activity.startedAt) : ""}`
    );
  }
  fillFeed($("tab-messages-feed"), html, forceScroll);

  const input = $("tab-composer-input");
  input.placeholder = agent
    ? messages.length
      ? `Message ${agent.name}`
      : "Ask anything, or describe what to build. @ mentions a teammate's AI"
    : mine
      ? "Your AI is disconnected"
      : "Connect your AI to start";
  input.disabled = !agent;
  $("btn-tab-send").disabled = !agent || !input.value.trim();

  renderModelPicker(tab, agent);

  const work = $("btn-work-assigned");
  work.hidden = !mineOnline || pending.length === 0 || myAsks().length > 0;
  work.textContent = pending.length === 1 ? "Start my task" : `Start my ${pending.length} tasks`;
}

/** "claude-opus-5-6" reads better as "Claude Opus 5.6". */
function modelName(id) {
  return id
    .replace(/^.*\//, "")
    .replace(/(\d)-(?=\d{1,2}(?:-|$))/g, "$1.")
    .replace(/^gpt-/i, "GPT\u2011")
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function renderModelPicker(tab, agent) {
  const select = $("select-model");
  const mine = agent && agent.id === getMyAgent()?.id;
  const known = new Map([tab.model, ...(agent?.models || [])].filter(Boolean).map((m) => [`${m.provider} ${m.model}`, m]));
  select.hidden = !mine || known.size === 0;
  // An open list would close if its options were replaced.
  if (select.hidden || document.activeElement === select) return;
  const options = [...known].map(([key, m]) => `<option value="${escapeHtml(key)}">${escapeHtml(modelName(m.model))}</option>`);
  setHtml(select, (tab.model ? "" : `<option value="">Default model</option>`) + options.join(""));
  select.value = tab.model ? `${tab.model.provider} ${tab.model.model}` : "";
}

/* ---------- Changes ---------- */

const sumChanges = (files) => files.reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), { added: 0, removed: 0 });
const plusMinus = ({ added, removed }) => `<span class="plus-minus"><span>+${added}</span> <span>−${removed}</span></span>`;

function renderChangesRow(agent) {
  const files = agent?.changes?.files;
  if (!files?.length) return "";
  return `
    <button class="changes-row" type="button" data-changes="${escapeHtml(agent.id)}" title="See what changed">
      <span>${files.length === 1 ? "1 changed file" : `${files.length} changed files`}</span>${plusMinus(sumChanges(files))}
    </button>`;
}

/** The files an AI is on right now. The others stay out of them. */
function renderTaken(agent) {
  const files = isOnline(agent) ? [...state.claims.values()].filter((c) => c.ownerId === agent.id).map((c) => c.target) : [];
  if (!files.length) return "";
  const more = files.length > 3 ? ` +${files.length - 3}` : "";
  return `<p class="taken" title="${escapeHtml(files.join("\n"))}">Working in ${files.slice(0, 3).map((f) => `<code>${escapeHtml(f)}</code>`).join(", ")}${more}</p>`;
}

function renderDiff(patch) {
  let before = 0;
  let after = 0;
  const rows = [];
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      if (rows.length) rows.push(`<div class="gap"></div>`);
      before = Number(hunk[1]);
      after = Number(hunk[2]);
    } else if (before || after) {
      const mark = line[0];
      if (mark === "\\") continue; // "No newline at end of file"
      const kind = mark === "+" ? "add" : mark === "-" ? "del" : "";
      const number = mark === "-" ? before : after;
      if (mark !== "+") before++;
      if (mark !== "-") after++;
      rows.push(`<div class="${kind}"><i>${number}</i><span>${escapeHtml(line.slice(1)) || " "}</span></div>`);
    }
  }
  return rows.length ? `<div class="diff">${rows.join("")}</div>` : `<p class="dialog-note">Nothing to show for this file.</p>`;
}

async function openChanges(agentId) {
  state.changesOf = agentId;
  setHtml($("changes-files"), "");
  $("changes-title").textContent = `${state.participants.get(agentId)?.name}'s changes`;
  await loadChanges();
  if (!$("changes-dialog").open) $("changes-dialog").showModal();
}

async function loadChanges() {
  const id = state.changesOf;
  const agent = state.participants.get(id);
  const { changes, patches } = await api("GET", roomPath(`/participants/${encodeURIComponent(id)}/changes`));
  if (state.changesOf !== id) return;
  const files = changes?.files || [];
  const opened = new Set([...document.querySelectorAll("#changes-files details[open]")].map((d) => d.dataset.path));
  const where = [changes?.branch && `on ${changes.branch}`, changes?.base && `compared with ${changes.base}`].filter(Boolean);
  $("changes-about").textContent = `In ${ownerOf(agent)}'s project folder${where.length ? `, ${where.join(", ")}` : ""}`;
  setHtml(
    $("changes-files"),
    files
      .map((f) => {
        const patch = patches[f.path];
        const name = `<span class="file-name">${escapeHtml(f.path)}</span>${f.isNew ? `<small>New</small>` : ""}${plusMinus(f)}`;
        if (!patch) return `<div class="file"><div class="file-head" title="Private, binary or too large to show">${name}</div></div>`;
        const open = files.length === 1 || opened.has(f.path) ? "open" : "";
        return `<details class="file" data-path="${escapeHtml(f.path)}" ${open}><summary class="file-head">${name}</summary>${renderDiff(patch)}</details>`;
      })
      .join("") || `<p class="dialog-note">No changes right now.</p>`
  );
}

/* ---------- Responsibilities ---------- */

function renderTask(item) {
  const task = state.tasks.get(item.id);
  const agent = task && taskAssignee(task);
  const id = escapeHtml(item.id);
  const waiting = item.status === "todo" && waitingFor(item.id);
  // Under way, but its AI isn't working right now.
  const label = item.status === "in_progress" ? "Continue" : "Start";
  return `
    <div class="task" data-status="${escapeHtml(item.status)}">
      <button class="task-mark" type="button" data-task-toggle="${id}" aria-label="${item.status === "done" ? "Mark as not done" : "Mark as done"}: ${escapeHtml(headline(item.title))}" title="${item.status === "done" ? "Mark as not done" : "Mark as done"}"><span>${icon("check")}</span></button>
      <button class="task-text" type="button" data-task-edit="${id}" title="${headline(item.title) === item.title.trim() ? "Edit task" : escapeHtml(item.title)}">
        <span class="task-title">${inlineCode(headline(item.title))}</span>
        ${waiting ? `<span class="task-state">Waiting for ${waiting.id === getMyAgent()?.id ? "you" : escapeHtml(ownerOf(waiting))} to agree</span>` : ""}
        ${item.status === "in_progress" ? `<span class="task-state">${isWorking(agent) ? "In progress" : "Started"}</span>` : ""}
      </button>
      ${task && canStart(task) ? `<button class="btn btn-quiet btn-sm task-start" type="button" data-task-start="${id}">${label}</button>` : ""}
    </div>`;
}

function renderArtifact() {
  const art = state.artifact;
  const goal = state.room.task || art?.projectGoal || "";
  $("artifact-goal-text").textContent = placeholderGoal(goal) ? "No goal yet" : goal;
  $("btn-edit-goal").textContent = placeholderGoal(goal) ? "Add a goal" : "Edit";

  const tasks = [...state.tasks.values()];
  const done = tasks.filter((t) => t.status === "done").length;
  $("artifact-progress").hidden = tasks.length === 0;
  setHtml(
    $("artifact-progress"),
    `<progress value="${done}" max="${tasks.length || 1}" aria-label="Tasks done"></progress><span>${done} of ${tasks.length} done</span>`
  );

  if (!art?.entries?.length) {
    setHtml($("artifact-entries"), `<p class="panel-note">Once AIs connect, this shows who is responsible for what.</p>`);
    return;
  }
  const lead = getLead();
  setHtml(
    $("artifact-entries"),
    art.entries
      .map((entry) => {
        const agent = state.participants.get(entry.agentId);
        const idle = state.room.status === "open" && isOnline(agent) && !isBusy(agent) && entry.items.every((i) => i.status === "done");
        const canAsk = !isWatching() && idle && hasStarted() && isOnline(lead) && !isWorking(lead) && lead.id !== agent.id;
        const empty = entry.items.length ? "" : `<p class="person-empty">Nothing assigned yet</p>`;
        return `
          <section class="person">
            <div class="person-head">
              ${avatar(entry.personName)}
              <span class="person-name">${escapeHtml(entry.personName)}</span>
              ${entry.agentId && entry.agentId === lead?.id ? `<span class="lead-tag">Lead</span>` : ""}
              ${agent && !isOnline(agent) ? `<span class="person-count">Offline</span>` : ""}
            </div>
            ${entry.items.map(renderTask).join("")}${empty}
            ${renderTaken(agent)}
            ${renderChangesRow(agent)}
            ${canAsk ? `<button class="link-btn person-ask" type="button" data-ask-lead="${escapeHtml(agent.id)}">Ask the lead for work</button>` : ""}
          </section>`;
      })
      .join("")
  );
}

function openTaskDialog(task) {
  state.editingTask = task?.id ?? null;
  $("task-title").textContent = task ? "Edit task" : "Add a task";
  $("task-text").value = task?.title ?? "";
  $("btn-task-delete").hidden = !task;
  $("btn-task-save").textContent = task ? "Save" : "Add";
  $("btn-task-start").textContent = task ? "Save and start" : "Add and start";
  const chosen = task ? taskAssignee(task)?.id || "" : getMyAgent()?.id || "";
  const options = agents().filter((a) => isOnline(a) || a.id === chosen);
  $("task-assignee").innerHTML =
    options.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join("") +
    `<option value="">Nobody yet</option>`;
  $("task-assignee").value = chosen;
  updateTaskDialog();
  $("task-dialog").showModal();
}

function updateTaskDialog() {
  const agent = state.participants.get($("task-assignee").value);
  const mayRun = isOnline(agent) && agent.id === getMyAgent()?.id;
  $("task-ask-note").hidden = !agent || agent.id === getMyAgent()?.id;
  $("task-ask-note").textContent = agent ? `${ownerOf(agent)} is asked first. Their AI starts if they agree.` : "";
  $("btn-task-start").hidden = !mayRun || state.tasks.get(state.editingTask)?.status === "done";
}

async function submitTask(start) {
  const title = $("task-text").value.trim();
  const assigneeId = $("task-assignee").value || null;
  const id = state.editingTask;
  const { task } = id
    ? await api("PATCH", roomPath(`/tasks/${encodeURIComponent(id)}`), { title, assigneeId })
    : await api("POST", roomPath("/tasks"), { assignedById: state.me.id, title, assigneeId: assigneeId ?? undefined });
  $("task-dialog").close();
  if (start) await startTasks(assigneeId, [task.id]);
}

/** Have an AI work on tasks it was given. Its card and the task show that it started. */
const startTasks = (agentId, taskIds) => trigger({ participantId: agentId, taskIds });

async function trigger(body) {
  const { turn } = await api("POST", roomPath("/trigger"), { requestedById: state.me.id, ...body });
  if (turn) return;
  const agent = state.participants.get(body.participantId) || getLead();
  if (agent) showToast(`Asked ${ownerOf(agent)}. Their AI goes on if they agree.`);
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
  const removable = new Set(state.role === "owner" ? list.map((p) => p.memberId).filter(Boolean) : []);
  // Leaving is for whoever's computer keeps the project, or their part of it, connected.
  $("btn-leave-team").hidden = !state.app || isWatching() || (!PANEL && isHost() && !state.access.members?.length);
  $("btn-leave-team").textContent = isHost() ? "End for everyone" : "Leave team";
  setHtml(
    $("team-list"),
    list
      .map((p) => {
        const offline = p.status === "offline";
        const model = p.model ? `, ${modelName(p.model)}` : "";
        const about = p.kind === "agent" ? (p.machine ? `On ${p.machine.replace(/\.local$/, "")}${model}` : modelName(p.model || "AI")) : p.id === state.me?.id ? "You" : "Teammate";
        const action =
          p.kind !== "agent" || offline
            ? ""
            : p.id === lead?.id
              ? `<span class="lead-tag">Lead</span>`
              : state.role === "owner"
                ? `<button class="btn btn-quiet btn-sm" data-make-lead="${escapeHtml(p.id)}" type="button">Make lead</button>`
                : "";
        // One button per person, on the first of their two rows.
        const confirming = state.confirmRemove === p.memberId;
        const remove = !removable.delete(p.memberId)
          ? ""
          : `<button class="chat-delete member-remove ${confirming ? "confirm" : ""}" data-remove="${escapeHtml(p.memberId)}" type="button" aria-label="Remove ${escapeHtml(p.ownerName || p.name)} from the project" title="Remove from the project">${confirming ? "Remove?" : icon("close")}</button>`;
        return `
          <div class="member ${offline ? "offline" : ""}">
            ${avatar(p.ownerName || p.name)}
            <div class="member-text">
              <span>${escapeHtml(p.name)}</span>
              <small>${escapeHtml(offline ? `${about}, offline` : about)}</small>
              ${renderMemberLane(p)}
            </div>
            ${action}${remove}
          </div>`;
      })
      .join("")
  );
}

/** Everyone can take a lane for their own AI; the lead gives them to others. Same rule as the server. */
function mayGiveLane(agent) {
  if (isWatching() || agent.kind !== "agent") return false;
  const mine = getMyAgent();
  return agent.id === mine?.id || state.role === "owner" || (mine && getLead()?.id === mine.id);
}

function renderMemberLane(p) {
  if (p.kind !== "agent") return "";
  const mine = p.id === getMyAgent()?.id;
  const offered = p.asks?.find((a) => a.kind === "lane")?.lane;
  const what = p.lane
    ? `<span class="lane-tag" title="${escapeHtml(p.lane.folders.join(", "))}">${escapeHtml(p.lane.name)}</span> ${escapeHtml(p.lane.folders.join(", "))}`
    : offered
      ? `Waiting for ${mine ? "you" : escapeHtml(ownerOf(p))} to say yes to “${escapeHtml(offered.name)}”`
      : "No lane yet";
  const id = escapeHtml(p.id);
  return `
    <small class="member-lane">${what}</small>
    <span class="member-actions">
      ${mayGiveLane(p) ? `<button class="link-btn" type="button" data-lane="${id}">${p.lane ? "Change lane" : mine ? "Take a lane" : "Give lane"}</button>` : ""}
      ${mine && p.leads ? `<button class="link-btn" type="button" data-stop-leading>Ask me about each report</button>` : ""}
    </span>`;
}

function openLaneDialog(agent) {
  state.laneOf = agent.id;
  const mine = agent.id === getMyAgent()?.id;
  $("lane-title").textContent = mine ? "Your AI's lane" : `A lane for ${agent.name}`;
  $("lane-name").value = agent.lane?.name ?? "";
  $("lane-folders").value = agent.lane?.folders.join(", ") ?? "";
  $("lane-note").textContent = mine
    ? "Your AI does whatever anyone on the team asks in this lane, without asking you each time. Others stay out of these folders."
    : `${ownerOf(agent)} is asked once. After a yes, whatever the team asks in this lane starts by itself.`;
  $("lane-form").querySelector("[type=submit]").textContent = mine ? "Take lane" : "Give lane";
  $("btn-lane-end").hidden = !agent.lane;
  $("lane-dialog").showModal();
}

async function submitLane() {
  const agent = state.participants.get(state.laneOf);
  const own = agent.id === getMyAgent()?.id;
  const folders = $("lane-folders").value.split(/[,\n]/).map((f) => f.trim()).filter(Boolean);
  const lane = { name: $("lane-name").value.trim(), folders };
  const { asked } = await api("POST", roomPath("/lanes"), { participantId: state.me.id, to: agent.id, lane, own });
  $("lane-dialog").close();
  showToast(asked ? `Asked ${ownerOf(agent)}` : own ? "Your AI has its lane" : "They have that lane already");
}

const endLane = (agentId, what) => api("DELETE", roomPath(`/lanes/${encodeURIComponent(agentId)}?${new URLSearchParams({ by: state.me.id, what })}`));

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
  $("btn-tools").setAttribute("aria-checked", String(state.tools?.on === true));
  $("notify-setting").hidden = !canNotify();
  $("btn-notify").setAttribute("aria-checked", String(notifyOn()));
}

function openSettings() {
  $("name-setting").hidden = !state.app;
  $("tools-setting").hidden = !PANEL || !state.tools?.possible;
  if (state.app) $("setting-name").value = state.app.userName;
  renderSettings();
  $("settings-dialog").showModal();
}

function openProjectDialog() {
  $("project-name").value = state.room.name;
  $("project-goal").value = placeholderGoal(state.room.task) ? "" : state.room.task;
  $("project-dialog").showModal();
}

/* ---------- Invites ---------- */

const inviteLink = (origin, token) => `${origin}/r/${encodeURIComponent(state.roomId)}#token=${encodeURIComponent(token)}`;

/** Connects this person's own AI. It carries their key, so nobody has to let them in again. */
const buildOneLiner = () => `npx t3-multiplayer "${inviteLink(shareOrigin(), state.token)}"`;

/** Where teammates reach this project. The host's own page is on an address only they can open. */
const shareOrigin = () => state.access.shareUrl || location.origin;
const buildInvite = () => inviteLink(shareOrigin(), state.access.inviteToken);
const inviteCode = () => encodeInvite({ serverUrl: shareOrigin(), roomId: state.roomId, token: state.access.inviteToken });
const inviteMessage = () =>
  `Join ${state.room.name} on Multiplayer. Run this in a terminal, then click Collaborate, "Join with a code" and paste the code:\n\nnpx t3-multiplayer\n\n${inviteCode()}`;

async function openInvite() {
  const { roomId } = state;
  state.access = await api("GET", roomPath("/access"));
  // Nobody outside can reach this computer until there is someone to invite.
  const own = state.app && state.role === "owner";
  if (own) Object.assign(state, { reach: null, repository: undefined, inviteSoon: false, inviteFailed: false });
  renderInvite();
  if (!$("invite-dialog").open) $("invite-dialog").showModal();
  if (!own) return;
  await getInvite(roomId);
  if (state.reach) $("invite-dialog").querySelector("[data-copy-invite]").focus();
}

/** Gets the best link there is, and keeps asking while the dialog is open and a better one is on its way. */
async function getInvite(roomId, wifi = false) {
  const run = (state.inviteRun = (state.inviteRun || 0) + 1);
  const wanted = () => state.inviteRun === run && state.roomId === roomId && $("invite-dialog").open;
  while (wanted()) {
    const { reach, url, repository, soon = false, failed = false } = await appApi("POST", "invite", { roomId, wifi });
    if (!wanted()) return;
    Object.assign(state, { reach, inviteSoon: soon, inviteFailed: failed, repository: repository ?? null });
    if (url) state.access.shareUrl = new URL(url).origin;
    renderInvite();
    if (!soon) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

function renderInvite() {
  const { sharing } = state;
  if (sharing) {
    $("invite-title").textContent = `Collaborate on ${sharing.title}`;
    $("invite-link").textContent = sharing.error ? "Not shared" : "Connecting your AI…";
    for (const button of $("invite-dialog").querySelectorAll("[data-copy-invite], [data-copy-message-invite]")) button.disabled = true;
    for (const id of ["invite-watch", "invite-repository"]) $(id).hidden = true;
    $("invite-warning").hidden = !sharing.error;
    $("invite-warning").className = "dialog-warning";
    setHtml($("invite-warning"), escapeHtml(sharing.error));
    return;
  }
  const own = state.app && state.role === "owner";
  const ready = !own || Boolean(state.reach);
  $("invite-title").textContent = `Collaborate on ${state.room.name}`;
  $("invite-link").textContent = ready ? inviteCode() : "Getting a code that works from anywhere…";
  for (const button of $("invite-dialog").querySelectorAll("[data-copy-invite], [data-copy-message-invite], #btn-copy-chat-link")) button.disabled = !ready;
  $("invite-watch").hidden = state.role !== "owner";
  // Teammates' AIs work through it, so it has to be there and they have to be on it.
  const repository = state.repository;
  $("invite-repository").hidden = !own || repository === undefined;
  $("invite-repository").className = repository ? "dialog-note" : "dialog-warning";
  setHtml(
    $("invite-repository"),
    repository
      ? `They get the project from ${/^github\.com\/[^/]+\/[^/]+$/.test(repository) ? `GitHub, so <a class="link-btn" href="https://${escapeHtml(repository)}/settings/access" target="_blank" rel="noopener noreferrer">add them as collaborators</a>` : `${escapeHtml(repository)}, so give them access`} there first.`
      : "This project isn't on GitHub yet, so your teammates can't get it. Ask your AI to put it there."
  );
  const waiting = own && !ready && state.inviteSoon;
  const here = ready && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|$)/.test(shareOrigin());
  const wifi = own && state.reach === "wifi";
  const install = /^Win/.test(navigator.platform)
    ? "run <code>winget install Cloudflare.cloudflared</code> once, then start Multiplayer again in a new terminal."
    : "run <code>brew install cloudflared</code> once and start Multiplayer again.";
  $("invite-warning").hidden = !waiting && !here && !wifi;
  $("invite-warning").className = here ? "dialog-warning" : "dialog-note";
  setHtml(
    $("invite-warning"),
    waiting
      ? 'It shows up here as soon as it works, which can take Cloudflare 20 minutes on a bad day. All on the same Wi-Fi? <button class="link-btn" type="button" data-wifi-invite>Use a Wi-Fi code now</button>'
      : here
        ? "This code only works on this computer. Connect to the internet and start Multiplayer again to invite people."
        : state.inviteSoon
          ? "This code works on your Wi-Fi. One that works from anywhere takes its place here as soon as it's ready."
          : state.inviteFailed
            ? "This code works on your Wi-Fi. Couldn't get one that works from anywhere. Close this and click Collaborate again in a moment to retry."
            : `This code works on your Wi-Fi. To invite people anywhere, ${install}`
  );
}

function parseInviteUrl(raw) {
  // Accepts a code or a link, or a whole message or command with one in it.
  const code = decodeInvite(String(raw));
  if (code) return { origin: code.serverUrl, roomId: code.roomId, token: code.token };
  const found = String(raw).match(/(?:https?:\/\/)?[\w.-]+(?::\d+)?\/(?:r|join)\/[^\s"'<>]+/i);
  if (!found) return null;
  try {
    // Some apps leave out the start of a link.
    const link = /^https?:/i.test(found[0]) ? found[0] : `${/trycloudflare\.com/i.test(found[0]) ? "https" : "http"}://${found[0]}`;
    const u = new URL(link);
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
  state.listening?.abort();
  state.listening = null;
  state.lostSince = 0;
}

function applySnapshot(snap) {
  Object.assign(state, {
    room: snap.room,
    participants: new Map(snap.participants.map((p) => [p.id, p])),
    tasks: new Map((snap.tasks || []).map((t) => [t.id, t])),
    claims: new Map((snap.claims || []).map((c) => [c.id, c])),
    tabs: new Map((snap.tabs || []).map((t) => [t.id, t])),
    artifact: snap.artifact,
    messages: new Map(snap.messages.map((m) => [m.seq, m]))
  });
  state.me = state.participants.get(state.me?.id) || state.me;
  syncTheme();
}

/** Back after a break: fetch what was missed. */
async function catchUp() {
  try {
    applySnapshot(await api("GET", roomPath()));
    if (state.role === "owner") state.access = await api("GET", roomPath("/access"));
    if (state.activeView !== "activity" && !state.tabs.has(state.activeView)) setActiveView("activity");
    else render();
  } catch (err) {
    if (err.status !== 401 && err.status !== 403 && err.status !== 404) return;
    if (PANEL) return checkOver();
    if (state.app) {
      leaveRoom();
      void refreshProjects();
      return showBlank("This project isn't available any more", "Your teammate stopped it, or removed you. If they send a new code, paste it here.", [["Join with a code", "join"], ["Open another project", "all"]]);
    }
    leaveToLobby();
    showLobbyError("You don't have access to this project any more. Ask your teammate for a new link.");
  }
}

/**
 * A browser keeps about six connections to one address, and listening takes one. Tabs in the background
 * share three of them, so a new tab always gets through. Null if all three are taken.
 */
async function backgroundSlot() {
  for (const n of [1, 2, 3]) {
    const release = await new Promise((resolve) => {
      navigator.locks
        .request(`multiplayer-listening-${n}`, { ifAvailable: true }, (lock) => (lock ? new Promise((done) => resolve(done)) : resolve(null)))
        .catch(() => resolve(null));
    });
    if (release) return release;
  }
  return null;
}

/** Waits, or until someone looks at this tab. */
const untilSeen = (ms) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    document.addEventListener("visibilitychange", done);
  });

/** Listens for news, one long request after another. Unlike event streams, that gets through every tunnel. */
async function connectStream(lastEventId) {
  state.listening?.abort();
  const { signal } = (state.listening = new AbortController());
  const handlers = eventHandlers();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let after = lastEventId;
  let retryMs = 1000;
  let connected = false;

  const live = () => {
    if (signal.aborted) return;
    setConnection("online", "Live");
    retryMs = 1000;
    connected = true;
    if (!state.lostSince) return;
    state.lostSince = 0;
    // The app was started again, so have it connect this project's AI too.
    if (state.app && state.projectKey) void appApi("POST", "open", { key: state.projectKey }).catch(() => {});
    return catchUp();
  };

  setConnection("thinking", "Connecting");
  while (!signal.aborted) {
    const query = new URLSearchParams();
    if (state.me) query.set("participant", state.me.id);
    if (after) query.set("after", after);
    // A first quick answer shows that we're through; from then on the server holds on for news.
    if (!connected) query.set("wait", "0");
    // Without locks, so on a plain Wi-Fi link, it listens as if the tab were in front.
    const background = document.hidden && Boolean(navigator.locks);
    const release = background ? await backgroundSlot() : null;
    if (signal.aborted) return release?.();
    const brief = background && !release;
    if (brief) query.set("wait", "0");
    const request = new AbortController();
    const stop = () => request.abort();
    signal.addEventListener("abort", stop);
    let moved = false; // to the background or back, where listening goes differently
    const move = () => {
      if (!navigator.locks || document.hidden === background) return;
      moved = true;
      stop();
    };
    document.addEventListener("visibilitychange", move);
    const timeout = setTimeout(stop, 60_000);
    try {
      const news = await api("GET", roomPath(`/events?${query}`), undefined, undefined, request.signal);
      if (signal.aborted) return;
      // What is fetched now has all of this news already, and none of it may be undone by it.
      const missed = live();
      after = news.lastEventId;
      state.clockSkew = Date.now() - Date.parse(news.now);
      if (missed || news.reset) await (missed ?? catchUp());
      if (signal.aborted) return;
      for (const event of news.events) {
        try {
          handlers[event.type]?.(event.data);
        } catch (err) {
          console.error(err); // one odd event isn't a lost connection
        }
      }
      if (news.events.length) render();
      if (brief) await untilSeen(4000);
    } catch (err) {
      if (signal.aborted) return;
      if (moved) continue;
      connected = false;
      setConnection("thinking", "Reconnecting");
      if (!state.lostSince) {
        state.lostSince = Date.now();
        setTimeout(render, 3200);
      }
      // Removed from the project, or the link was replaced. If not, this goes on.
      if (err.status === 401 || err.status === 403 || err.status === 404) {
        await catchUp();
        if (signal.aborted) return;
      }
      await sleep(retryMs);
      retryMs = Math.min(retryMs * 2, 5000);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      document.removeEventListener("visibilitychange", move);
      release?.();
    }
  }
}

/** What each kind of event changes on this page. */
function eventHandlers() {
  const handlers = {};
  const bind = (type, handler) => (handlers[type] = handler);

  const notifyQuestion = (view) => notify("Your AI has a question", "It carries on once you answer in T3 Code.", view);
  const setParticipant = (p) => {
    const before = state.participants.get(p.id);
    state.participants.set(p.id, p);
    if (p.id === state.me?.id) state.me = p;
    if (p.id === getMyAgent()?.id && p.activity?.needsInput && !before?.activity?.needsInput) notifyQuestion("activity");
    if (p.id === getMyAgent()?.id) {
      const known = new Set(before?.asks?.map((a) => a.id));
      const fresh = p.asks?.find((a) => !known.has(a.id));
      if (fresh) notify(fresh.kind === "news" ? "News for your AI" : fresh.kind === "lane" ? `A lane for your AI: ${fresh.lane.name}` : fresh.kind === "lead" ? "Let your AI lead by itself?" : `${fresh.from} wants something from your AI`, fresh.text, "activity");
    }
    if ($("changes-dialog").open && state.changesOf === p.id && JSON.stringify(p.changes) !== JSON.stringify(before?.changes)) {
      void loadChanges().catch(() => {});
    }
    syncTheme();
  };

  bind("room.updated", (room) => {
    state.room = room;
    if (PANEL && room.status === "closed") void checkOver(); // ended from another window
  });
  bind("participant.joined", setParticipant);
  bind("participant.updated", setParticipant);
  bind("participant.left", setParticipant);
  bind("participant.removed", ({ participantId }) => state.participants.delete(participantId));
  bind("access.updated", (access) => {
    const known = new Set(state.access.requests?.map((r) => r.id));
    for (const r of access.requests) if (!known.has(r.id)) notify(`${r.name} wants to join`, "Open the page to let them in.", "activity");
    state.access = access;
    if (access.newLink) state.newLink = true;
    if ($("invite-dialog").open) renderInvite();
  });
  bind("message.created", (m) => {
    state.messages.set(m.seq, m);
    if (m.senderKind === "agent" && !(state.live || (state.panel.open && state.panel.tab === "activity" && PANEL))) state.unseen = true;
    if (m.kind === "consensus") notify(state.room.name, m.text, "activity");
  });
  bind("task.created", (t) => {
    state.tasks.set(t.id, t);
  });
  bind("task.updated", (t) => state.tasks.set(t.id, t));
  bind("task.deleted", ({ taskId }) => state.tasks.delete(taskId));
  bind("claim.created", (c) => state.claims.set(c.id, c));
  bind("claim.released", (c) => state.claims.delete(c.id));
  bind("artifact.updated", (art) => (state.artifact = art));
  bind("tab.created", (tab) => state.tabs.set(tab.id, tab));
  bind("tab.updated", (tab) => {
    const before = state.tabs.get(tab.id);
    if (!before) return;
    state.tabs.set(tab.id, { ...tab, messages: before.messages });
    if (tab.ownerId === state.me.id && tab.activity?.needsInput && !before.activity?.needsInput) notifyQuestion(tab.id);
  });
  bind("tab.deleted", ({ tabId }) => removeTab(tabId));
  bind("tab.message", ({ tabId, message }) => {
    const tab = state.tabs.get(tabId);
    if (!tab || tab.messages.some((m) => m.id === message.id)) return;
    tab.messages.push(message);
    tab.updatedAt = message.createdAt;
    if (message.senderKind === "human" || tab.ownerId !== state.me.id) return;
    if (state.activeView !== tabId || document.hidden) state.unread.add(tabId);
    notify(`${message.senderName} replied`, message.text, tabId);
  });
  return handlers;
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

const accessOf = (roomId, token) => api("GET", `/rooms/${encodeURIComponent(roomId)}/access`, undefined, token);
const savedToken = (roomId) => load(STORAGE_RECENT, []).find((r) => r.roomId === roomId)?.token;

/** The key lives in this browser, not in the address bar where a screenshot would show it. */
function hideToken(roomId, token) {
  if (PANEL) return; // its address isn't shown anywhere
  const hash = savedToken(roomId) === token ? "" : `#token=${encodeURIComponent(token)}`;
  history.replaceState({}, "", `/r/${encodeURIComponent(roomId)}${hash}`);
}

let waitTimer = null;

/** Replaces the forms while something is going on. */
function showBusy(title, text, cancel) {
  $("lobby-wait").hidden = !title;
  $("lobby-forms").hidden = Boolean(title);
  $("lobby-wait-title").textContent = title || "";
  $("lobby-wait-text").textContent = text || "";
  $("btn-stop-waiting").hidden = !cancel;
  state.cancel = cancel;
}

function showWaiting(name, cancel) {
  showBusy("Waiting for the host to let you in", `They see your name, ${name}, on their page. This page moves on by itself.`, cancel);
  $("lobby-lead").textContent = "Almost there.";
}

/** Ask the host, then wait for their click. */
async function askToJoin(roomId, invite, name) {
  const { key } = await api("POST", `/rooms/${encodeURIComponent(roomId)}/access`, { name }, invite);
  saveRecentRoom({ roomId, name: "Project", token: key });
  hideToken(roomId, key);
  await waitForHost(roomId, key, name);
}

async function waitForHost(roomId, key, name) {
  showWaiting(name, () => {
    clearTimeout(waitTimer);
    forgetRoom(roomId);
    leaveToLobby();
  });
  const check = async () => {
    const access = await accessOf(roomId, key).catch((err) => (err.status < 500 ? { role: "gone" } : { role: "pending" }));
    if (access.role === "pending") return void (waitTimer = setTimeout(check, 1500));
    if (access.role === "member") return enterRoom(roomId, key, access.name);
    forgetRoom(roomId);
    await showStart();
    showLobbyError(access.role === "declined" ? "The host didn't let you in." : "The host stopped the project. Open the invite again to ask once more.");
  };
  await check();
}

function forgetRoom(roomId) {
  save(STORAGE_RECENT, load(STORAGE_RECENT, []).filter((r) => r.roomId !== roomId));
  renderRecentRooms();
}

/** Opens a project with whatever kind of link this is. */
async function openLink(roomId, token, userName) {
  showLobbyError("");
  clearTimeout(waitTimer);
  try {
    const saved = savedToken(roomId);
    let access = await accessOf(roomId, token);
    // An invite or watch link opened by someone who is already in.
    if (saved && saved !== token && (access.role === "invited" || access.role === "watcher")) {
      const mine = await accessOf(roomId, saved).catch(() => null);
      if (mine && mine.role !== "invited" && mine.role !== "declined") [access, token] = [mine, saved];
    }
    $("lobby-lead").textContent = access.role === "invited" ? `You're invited to ${access.roomName}. What should they call you?` : access.roomName;
    if (access.role === "watcher") return await enterRoom(roomId, token, "");
    if (access.role === "pending") return await waitForHost(roomId, token, access.name);
    if (access.role === "declined") throw new Error("The host didn't let you in.");
    if (access.role === "member") return await enterRoom(roomId, token, access.name);
    const name = (userName || "").trim();
    if (!name) return showNameForm(roomId, token);
    if (access.role === "invited") return await askToJoin(roomId, token, name);
    await enterRoom(roomId, token, name);
  } catch (err) {
    if (err.status === 404 || err.status === 401) forgetRoom(roomId);
    await showStart();
    showLobbyError(err.status === 404 || err.status === 401 ? "This link doesn't work any more. Ask your teammate for a new one." : err.message);
  }
}

/** Only the name is missing. */
function showNameForm(roomId, token) {
  state.pendingInvite = { roomId, token };
  showBusy();
  showLobbyTab("join");
  $("lobby-tabs").hidden = true;
  $("join-link-field").hidden = true;
  $("join-user-name").focus();
}

async function enterRoom(roomId, token, userName) {
  const name = (userName || "").trim() || "Member";
  try {
    await joinRoom(roomId, token, name);
  } catch (err) {
    if (err.status === 404 || err.status === 401) forgetRoom(roomId);
    showWorkspace(false);
    state.room = null;
    await showStart();
    showLobbyError(
      err.status === 409 && /already active/i.test(err.message)
        ? `Someone called ${name} is already in this project. Use a different name.`
        : err.status === 404 || err.status === 401
          ? "This project doesn't exist any more. Ask your teammate for a new link."
          : err.message
    );
  }
}

async function joinRoom(roomId, token, name) {
  const { role } = await accessOf(roomId, token);
  if (role === "watcher") return enterWatching(roomId, token);
  // Remembered per browser, so closing the tab and coming back keeps your chats.
  const pidKey = `multiplayer_pid_${roomId}`;

  const joined = await api(
    "POST",
    `/rooms/${encodeURIComponent(roomId)}/join`,
    { participantId: load(pidKey, undefined), name, kind: "human", machine: "Web App" },
    token
  );
  Object.assign(state, {
    roomId,
    token,
    role,
    userName: name,
    me: joined.participant,
    unread: new Set(),
    focus: null,
    clockSkew: Date.now() - Date.parse(joined.participant.lastSeenAt),
    activeView: "activity"
  });
  applySnapshot(joined.snapshot);
  state.access = await api("GET", roomPath("/access"));

  save(pidKey, joined.participant.id);
  try {
    localStorage.setItem(STORAGE_USER, name);
  } catch {}
  saveRecentRoom({ roomId, name: state.room.name, token });
  hideToken(roomId, token);

  if (!PANEL && ![...state.tabs.values()].some((t) => t.ownerId === state.me.id)) {
    const res = await api("POST", roomPath("/tabs"), { ownerId: state.me.id, title: "My AI" }).catch(() => null);
    if (res) state.tabs.set(res.tab.id, res.tab);
  }

  openWorkspace();
  // Straight to the composer, like T3 Code, or back to whatever was open last time.
  const lastView = PANEL ? "activity" : load(`multiplayer_view_${roomId}`, null);
  setActiveView(lastView === "activity" || state.tabs.has(lastView) ? lastView : myTabs()[0]?.id || "activity");
  connectStream(joined.lastEventId);
}

function openWorkspace() {
  document.body.dataset.role = state.role;
  delete document.body.dataset.blank;
  $("view-blank").hidden = true;
  // Everything in this panel is a button that changes something.
  $("artifact-entries").inert = isWatching();
  $("top-project-name").disabled = isWatching();
  showWorkspace(true);
  if (narrow.matches) state.layout.right = false;
  if (phone.matches) state.layout.left = false;
  applyLayout();
}

/** Follow along without being in the project. */
async function enterWatching(roomId, token) {
  Object.assign(state, { roomId, token, role: "watcher", me: null, access: {}, focus: null });
  const snapshot = await api("GET", roomPath());
  applySnapshot(snapshot);
  saveRecentRoom({ roomId, name: state.room.name, token });
  hideToken(roomId, token);
  openWorkspace();
  setActiveView("activity");
  connectStream(snapshot.lastEventId);
}

/** Lets go of the open project. What was typed stays. */
function leaveRoom() {
  if (state.activeView !== "activity") state.drafts.set(state.activeView, $("tab-composer-input").value);
  disconnectStream();
  if (state.roomId && state.me) {
    void api("POST", roomPath("/leave"), { participantId: state.me.id }).catch(() => {});
  }
  // Someone may be pasting an invite while their last project is still opening.
  for (const dialog of document.querySelectorAll("dialog[open]:not(#picker)")) if (!(state.sharing && dialog.id === "invite-dialog")) dialog.close();
  Object.assign(state, { live: false, unseen: false, laneOf: null, roomId: null, token: null, role: null, access: {}, newLink: false, me: null, room: null, pendingInvite: null, projectKey: null });
  document.title = "Multiplayer — Companion for T3 Code";
}

function leaveToLobby() {
  leaveRoom();
  $("join-link-field").hidden = false;
  history.replaceState({}, "", "/");
  showWorkspace(false);
  void showStart();
}

const LOBBY_LEAD = $("lobby-lead").textContent;

function showLobbyTab(which) {
  const joining = which === "join" || !state.canCreate;
  $("tab-create").setAttribute("aria-selected", String(!joining));
  $("tab-join").setAttribute("aria-selected", String(joining));
  $("create-room-form").hidden = joining;
  $("join-room-form").hidden = !joining;
  showLobbyError("");
}

/** The first page for someone whose own computer isn't running the app. */
async function showStart() {
  $("lobby-tabs").hidden = Boolean(state.pendingInvite) || !state.canCreate;
  $("lobby-lead").textContent = LOBBY_LEAD;
  renderRecentRooms();
  showLobbyTab(state.pendingInvite || $("tab-join").getAttribute("aria-selected") === "true" ? "join" : "create");
  showBusy();
}

/* ---------- Projects, on a person's own computer ---------- */

const appKey = () => state.appKey || load(STORAGE_APP, "");
const appApi = (method, path, body, signal) => api(method, `/app/${path}`, body, appKey(), signal);

/** Rows keep their place while the page is open, so nothing moves under the pointer. */
function setProjects(rows) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const known = new Set(state.projects.map((row) => row.key));
  state.projects = [...rows.filter((row) => !known.has(row.key)), ...state.projects.flatMap((row) => byKey.get(row.key) || [])];
}

async function refreshProjects() {
  if (!state.app) return;
  try {
    setProjects((await appApi("GET", "projects")).projects);
    renderProjects();
  } catch {
    // The app is closed; the connection already says so.
  }
}

/** What's there instead of a project: a sentence and what to do about it. */
function showBlank(title, text = "", actions = []) {
  document.body.dataset.blank = "";
  delete document.body.dataset.role;
  for (const id of ["view-ai-activity", "view-personal-tab", "attention"]) $(id).hidden = true;
  $("view-blank").hidden = false;
  $("blank-title").textContent = title;
  $("blank-text").textContent = text;
  setHtml(
    $("blank-actions"),
    actions.map(([label, mode], i) => `<button class="btn ${i ? "btn-quiet" : "btn-primary"}" type="button" data-blank-action="${mode}">${label}</button>`).join("")
  );
  setHtml($("connection-pill"), "");
  showWorkspace(true);
  applyLayout();
  renderProjects();
}

/** Switches to a project and connects your AI to it. */
async function openProject(key, title) {
  if (state.switching === key || (state.room && state.projectKey === key)) return;
  state.switching = key;
  // Whoever clicks another project meanwhile gets that one.
  const run = (state.openRun = (state.openRun ?? 0) + 1);
  const current = () => state.openRun === run;
  const row = state.projects.find((p) => p.key === key);
  title ||= row?.title || "project";
  if (PANEL && state.room) leaveRoom(); // it's about another project than the chat now
  if (state.room) renderProjects();
  else showBlank(`Opening ${title}…`);
  try {
    const opened = await appApi("POST", "open", { key, title }, AbortSignal.timeout(90_000));
    if (current()) await enterProject(opened);
  } catch (err) {
    if (!current()) return;
    state.switching = null;
    if (state.room) return showToast(err.message);
    if (PANEL) return waitForProject(key, title, err.message);
    showBlank(`${title} couldn't be opened`, err.message, [["Try again", "retry"], row?.team ? ["Paste a new code", "join"] : ["Open another project", "all"]]);
    state.retry = () => openProject(key, title);
  } finally {
    if (current()) state.switching = null;
    void refreshProjects();
  }
}

/** A teammate's computer may be off. It opens by itself once they're back, unless it's over. */
async function waitForProject(key, title, why) {
  const { over } = await appApi("POST", "over", { key }).catch(() => ({}));
  if (over) return followChat(state.at);
  state.retry = () => openProject(key, title);
  showBlank(`${title} couldn't be opened`, why, [["Try again", "retry"], ...(state.here?.own ? [] : [["Paste a new code", "join"]]), [isHost() ? "End for everyone" : "Leave team", "leave"]]);
  setTimeout(() => state.here?.key === key && !state.room && !state.leaving && !document.querySelector("dialog[open]") && void openProject(key, title), 20_000);
}

/** Stays where they are after all. */
function stopSwitching() {
  state.openRun = (state.openRun ?? 0) + 1;
  state.switching = null;
  renderProjects();
}

async function enterProject({ key, roomId, token, userName }) {
  leaveRoom();
  state.projectKey = key;
  await joinRoom(roomId, token, userName);
}

/** Straight into the project you were in last, or the one this terminal or address is about. */
async function startApp({ invite, roomId }) {
  const { problem, projects, here: folder, userName, theme: colours } = state.app;
  theme.setT3(colours);
  state.userName = userName;
  setProjects(projects);
  // Nothing opens by itself here: the panel follows the chats into shared projects.
  if (PANEL) return invite && openPicker("join", invite);
  $("projects-label").hidden = false;
  $("chats-label").hidden = true;
  $("btn-back-lobby").hidden = true;
  if (problem) {
    state.retry = () => location.reload();
    return showBlank("T3 Code isn't ready", problem, [["Try again", "retry"]]);
  }
  const target = projects.find((p) => roomId && p.roomId === roomId) || projects.find((p) => p.key === folder) || projects[0];
  if (target) await openProject(target.key);
  else showBlank("Add a project to start", "It can be a new one, a folder you have, or a teammate's.", [["Add a project", "add"], ["Join with a code", "join"]]);
  if (invite) openPicker("join", invite);
}

/* ---------- The picker: open, add or join ---------- */

const GIT_LINK = /^(?:https?:\/\/|ssh:\/\/|git@|(?:github|gitlab)\.com\/)\S+$/i;
const PICKER = {
  all: { hint: "Search projects, or paste a code" },
  add: { hint: "Name a new project, or paste a code" },
  new: { hint: "Project name", back: "add" },
  clone: { hint: "https://github.com/you/project", back: "add" },
  folder: { hint: "~/", back: "add" },
  join: { hint: "Paste the code your teammate sent", back: PANEL ? "" : "add" },
  copy: { hint: "Search projects, or name a new one", back: "join" },
  waiting: { hint: "" }
};
const picker = { mode: "all", rows: [], at: 0, invite: "", folder: null, busy: false, run: 0 };

function openPicker(mode, text = "") {
  if (!$("picker").open) {
    Object.assign(picker, { invite: "", folder: null, busy: false });
    $("picker").showModal();
  }
  Object.assign(picker, { mode, at: 0 });
  if (PANEL && mode === "copy") void refreshProjects().then(renderPicker);
  $("picker-input").value = text;
  $("picker-error").hidden = true;
  $("picker-input").focus();
  void pickerInput();
}

function pickerError(message) {
  $("picker-error").textContent = message || "";
  $("picker-error").hidden = !message;
}

const act = (icon, title, sub, run) => ({ icon, title, sub, run });
const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;

const HOW_TO_INVITE = "Ask your teammate to click Collaborate, then Add people, and send you the whole code.";

/** Why this isn't an invite, for text that looks like it was meant to be one. */
function inviteProblem(text, mode) {
  if (!text || parseInviteUrl(text)) return "";
  if (looksLikeCode(text)) return `Part of this code is missing. ${HOW_TO_INVITE}`;
  const ofProject = /\/r\/rm_/i.test(text);
  if (ofProject && /(?:127\.0\.0\.1|localhost)[:/]/i.test(text)) return `This is the address of your teammate's own page, which only opens on their computer. ${HOW_TO_INVITE}`;
  if (ofProject || /\.trycloudflare\.com/i.test(text)) return `Part of this invite is missing. ${HOW_TO_INVITE}`;
  return mode === "join" ? `This isn't a code. ${HOW_TO_INVITE}` : "";
}

/** What the text typed so far can mean. */
function pickerRows(text) {
  const { mode, invite } = picker;
  const words = text.toLowerCase();
  const link = parseInviteUrl(text);
  const create = (name) => act("plus", `Create "${name}"`, "New project", () => pickNew(name));
  const clone = (url) => act("git", `Clone ${baseName(url.replace(/\.git$/, ""))}`, url, () => pickNew(url));
  const browse = act("folder", "Browse a folder", "On this computer", () => openPicker("folder", "~/"));
  const ways = [
    act("plus", "New project", "In an empty folder", () => openPicker("new")),
    browse,
    act("git", "Clone from GitHub", "Or another link", () => openPicker("clone"))
  ];

  if (mode === "waiting") return [act("close", "Cancel", "", stopJoining)];
  // An invite is one wherever it's pasted, also where a project's name or another link was asked for.
  if (link) return [act("invite", "Join this team", new URL(link.origin).host, () => pickInvite(text))];
  if (inviteProblem(text, mode)) return [];
  if (mode === "new") return text ? [create(text)] : [];
  if (mode === "clone") return GIT_LINK.test(text) ? [clone(text)] : [];
  if (mode === "folder") return folderRows(text);
  if (mode === "join") return [];

  const smart = GIT_LINK.test(text)
    ? [clone(text)]
    : /^(?:[~/]|[a-z]:[\\/])/i.test(text)
      ? [act("folder", "Browse this folder", text, () => openPicker("folder", text))]
      : null;
  if (smart) return smart;

  const mine = mode === "add" ? [] : state.projects.filter((p) => !(invite && p.team));
  const found = mine
    .filter((p) => `${p.title} ${p.where}`.toLowerCase().includes(words))
    .map((p) => ({ monogram: p.title, title: p.title, sub: p.where, run: () => pickProject(p.key, p.title) }));
  if (text) return [...found, create(text)];
  const add = invite ? ways : [...ways, act("invite", "Join with a code", "From a teammate", () => openPicker("join"))];
  if (found.length) found[0].heading = invite ? "Your copy of the project" : "Projects";
  add[0].heading = invite ? "Get a copy" : mode === "add" ? "Add a project" : "Add another";
  return [...(invite ? [act("git", "Try again", "", () => join(""))] : []), ...found, ...add];
}

function folderRows(text) {
  const { folder } = picker;
  if (!folder) return [];
  const typed = text.slice(Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\")) + 1).toLowerCase();
  const slash = folder.path.includes("\\") ? "\\" : "/";
  const go = (path) => () => openPicker("folder", path.endsWith(slash) ? path : path + slash);
  const inside = folder.folders.filter((f) => f.title.toLowerCase().startsWith(typed)).map((f) => act("folder", f.title, "", go(f.path)));
  if (typed) return inside;
  return [
    act("check", `Use ${baseName(folder.path)}`, folder.where, () => pickProject(folder.path, baseName(folder.path))),
    ...(folder.parent ? [act("back", "Parent folder", "", go(folder.parent))] : []),
    ...inside
  ];
}

async function pickerInput() {
  const { mode } = picker;
  const text = $("picker-input").value.trim();
  const run = ++picker.run;
  const problem = inviteProblem(text, mode);
  const invite = Boolean(problem || parseInviteUrl(text));
  if (mode === "folder" && !invite) {
    const at = text.replace(/[^\\/]*$/, "") || "~/";
    if (picker.folderAt !== at || !picker.folder) {
      const folder = await appApi("GET", `folders?${new URLSearchParams({ path: at })}`).catch((err) => ({ error: err.message }));
      if (run !== picker.run) return;
      pickerError(folder.error);
      Object.assign(picker, { folder: folder.error ? null : folder, folderAt: at });
    }
  }
  picker.at = 0;
  if (mode !== "folder" || invite) pickerError(problem);
  renderPicker();
}

function renderPicker() {
  const { mode } = picker;
  picker.rows = picker.busy ? [] : pickerRows($("picker-input").value.trim());
  $("picker-back").hidden = !PICKER[mode].back;
  $("picker-input").placeholder = PICKER[mode].hint;
  $("picker-input").parentElement.hidden = mode === "waiting";
  const note = picker.busy
    ? picker.busy
    : mode === "waiting"
      ? picker.copying
        ? "You're in. Getting the project, then Live chat opens."
        : `Waiting for the host to let you in. They see your name, ${state.app.userName}, on their page.`
      : mode === "join"
        ? `You join as ${state.app.userName}. You can change that in Settings.`
        : "";
  $("picker-note").hidden = !note;
  $("picker-note").textContent = note;
  setHtml(
    $("picker-list"),
    picker.rows
      .map(
        (row, i) => `
          ${row.heading ? `<h3>${row.heading}</h3>` : ""}
          <button type="button" role="option" id="pick-${i}" tabindex="-1" data-pick="${i}" aria-selected="${i === picker.at}">
            ${row.monogram ? monogram(row.monogram) : icon(row.icon)}
            <span class="picker-title">${escapeHtml(row.title)}</span>
            <span class="picker-sub">${escapeHtml(row.sub || "")}</span>
          </button>`
      )
      .join("")
  );
  $("picker-list").hidden = !picker.rows.length;
  $("picker-input").setAttribute("aria-activedescendant", picker.rows.length ? `pick-${picker.at}` : "");
}

function movePick(to) {
  if (!picker.rows.length) return;
  picker.at = (to + picker.rows.length) % picker.rows.length;
  for (const el of $("picker-list").querySelectorAll("[data-pick]")) el.setAttribute("aria-selected", String(Number(el.dataset.pick) === picker.at));
  $(`pick-${picker.at}`).scrollIntoView({ block: "nearest" });
  $("picker-input").setAttribute("aria-activedescendant", `pick-${picker.at}`);
}

/** Shows what's going on while something takes a moment. */
async function whileBusy(note, work) {
  if (picker.busy) return;
  picker.busy = note;
  pickerError("");
  renderPicker();
  try {
    return await work();
  } catch (err) {
    pickerError(err.message);
  } finally {
    picker.busy = false;
    if ($("picker").open) renderPicker();
  }
}

async function pickNew(nameOrLink) {
  const project = await whileBusy(GIT_LINK.test(nameOrLink) ? "Copying the code…" : "Creating…", () => appApi("POST", "new", { name: nameOrLink }));
  if (project) await pickProject(project.path, project.title);
}

async function pickProject(key, title) {
  if (picker.invite) return join(key);
  $("picker").close();
  await openProject(key, title);
}

/** A team this person was on before still knows which folder is theirs. */
async function pickInvite(text) {
  const { origin, roomId, token } = parseInviteUrl(text);
  picker.invite = `${origin}/r/${encodeURIComponent(roomId)}#${new URLSearchParams({ token })}`;
  await join("");
}

async function join(path) {
  const run = Symbol();
  Object.assign(picker, { joining: run, copying: false });
  let letIn = false;
  openPicker("waiting");
  try {
    let now = await appApi("POST", "join", { invite: picker.invite, path });
    while (now.state === "waiting" || now.state === "copying") {
      if (picker.copying !== (now.state === "copying")) {
        picker.copying = now.state === "copying";
        renderPicker();
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (picker.joining !== run) return;
      now = await appApi("GET", "join");
    }
    if (picker.joining !== run) return;
    if (now.state === "copy") {
      // The host said yes, but there's no getting the project from here. So they can say where it is.
      picker.joining = null;
      openPicker("copy");
      return pickerError(now.error);
    }
    if (now.state === "failed") throw new Error(now.error);
    picker.joining = null;
    letIn = true;
    if (PANEL) Object.assign(state, { here: { key: now.project.key, team: true }, pinned: true, hasTeams: true });
    $("picker").close();
    await enterProject(now.project);
    if (PANEL) setLive(true); // the board is what they came for
    void refreshProjects();
  } catch (err) {
    if (!letIn && picker.joining !== run) return; // they stopped waiting
    if (letIn && !state.room) return showBlank("Couldn't open the project", err.message, [["Try the code again", "join"], ...(PANEL ? [] : [["Open another project", "all"]])]);
    picker.joining = null;
    const { invite } = picker;
    if (!$("picker").open) return showToast(err.message);
    picker.invite = "";
    openPicker("join", invite);
    pickerError(err.message);
  }
}

function stopJoining() {
  if (picker.joining) void appApi("DELETE", "join").catch(() => {});
  picker.joining = null;
  $("picker").close();
}

/* ---------- Chat actions ---------- */

function resizeComposer() {
  const input = $("tab-composer-input");
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

async function sendMessage(text, tabId = state.activeView) {
  if (tabId === "activity" || !text.trim()) return;
  await api("POST", roomPath(`/tabs/${encodeURIComponent(tabId)}/messages`), {
    senderId: state.me.id,
    text: text.trim()
  });
  if (state.activeView !== tabId) return;
  const feed = $("tab-messages-feed");
  feed.scrollTop = feed.scrollHeight;
}

async function submitComposer() {
  const input = $("tab-composer-input");
  const text = input.value;
  const tabId = state.activeView;
  if ($("btn-tab-send").disabled) return;
  input.value = "";
  resizeComposer();
  $("btn-tab-send").disabled = true;
  try {
    await sendMessage(text, tabId);
  } catch (err) {
    // It goes back where it was typed, before anything typed since.
    const back = (since) => (since?.trim() ? `${text}\n${since}` : text);
    if (state.activeView === tabId) {
      input.value = back(input.value);
      resizeComposer();
      $("btn-tab-send").disabled = false;
    } else state.drafts.set(tabId, back(state.drafts.get(tabId)));
    showToast(err.message);
  }
}

/** Ask the last question again, after an error or when nobody picked it up. */
function askAgain() {
  const last = state.tabs.get(state.activeView)?.messages.findLast((m) => m.senderKind === "human");
  return last ? sendMessage(last.text) : undefined;
}

/* @ in the composer offers the other AIs, so "tell @Alex's AI to ..." is easy to write. */
let mentionIndex = 0;

function mentionQuery() {
  const input = $("tab-composer-input");
  const before = input.value.slice(0, input.selectionStart);
  const m = before.match(/(?:^|\s)@([^\s@]*)$/);
  return m && { text: m[1].toLowerCase(), start: before.length - m[1].length - 1, end: before.length };
}

function mentionOptions() {
  const query = mentionQuery();
  if (!query) return [];
  const mine = getChatAgent(state.tabs.get(state.activeView));
  return onlineAgents().filter((a) => a.id !== mine?.id && a.name.toLowerCase().includes(query.text));
}

function renderMentions() {
  const options = mentionOptions();
  mentionIndex = Math.min(mentionIndex, Math.max(options.length - 1, 0));
  $("mention-menu").hidden = options.length === 0;
  setHtml(
    $("mention-menu"),
    options
      .map(
        (a, i) =>
          `<button type="button" role="option" tabindex="-1" aria-selected="${i === mentionIndex}" data-mention="${escapeHtml(a.name)}">${avatar(ownerOf(a))}<span>${escapeHtml(a.name)}</span></button>`
      )
      .join("")
  );
}

function closeMentions() {
  mentionIndex = 0;
  $("mention-menu").hidden = true;
}

function insertMention(name) {
  const input = $("tab-composer-input");
  const query = mentionQuery();
  if (!query) return;
  input.setRangeText(`@${name} `, query.start, query.end, "end");
  closeMentions();
  input.focus();
}

async function newChat() {
  const blank = myTabs().find((t) => !t.messages?.length);
  if (blank) return setActiveView(blank.id);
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

  // Projects
  click("btn-add-project", () => openPicker("add"));
  on("picker-input", "input", (e) => {
    // Pasting one is clear enough; typing goes on until a row is picked.
    if (e.inputType === "insertFromPaste" && !picker.busy && picker.mode !== "waiting" && parseInviteUrl($("picker-input").value)) {
      return void attempt(() => pickInvite($("picker-input").value));
    }
    pickerError("");
    void pickerInput();
  });
  on("picker-list", "mousemove", (e) => {
    const at = e.target.closest("[data-pick]")?.dataset.pick;
    if (at !== undefined && Number(at) !== picker.at) movePick(Number(at));
  });
  on("picker-list", "click", (e) => {
    const at = e.target.closest("[data-pick]")?.dataset.pick;
    if (at !== undefined) attempt(async () => picker.rows[at]?.run());
  });
  const goBack = () => {
    const to = PICKER[picker.mode].back;
    if (picker.mode === "copy") picker.invite = "";
    // Back to the list of projects if that's where it started, or to whose copy it is while joining.
    openPicker(picker.invite && to === "add" ? "copy" : to);
  };
  click("picker-back", goBack);
  on("picker", "keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      movePick(picker.at + (e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter" && e.target.id !== "picker-back") {
      e.preventDefault();
      attempt(async () => picker.rows[picker.at]?.run());
    } else if (e.key === "Backspace" && !$("picker-input").value && PICKER[picker.mode].back) {
      e.preventDefault();
      goBack();
    }
  });
  on("picker", "cancel", (e) => {
    if (picker.mode === "waiting") return stopJoining();
    if (!PICKER[picker.mode].back) return;
    e.preventDefault();
    goBack();
  });
  on("picker", "click", (e) => {
    if (e.target === $("picker") && !picker.busy) (picker.mode === "waiting" ? stopJoining : () => $("picker").close())();
  });
  on("blank-actions", "click", (e) => {
    const action = e.target.closest("[data-blank-action]")?.dataset.blankAction;
    if (action === "retry") state.retry?.();
    else if (action === "leave") openLeave();
    else if (action) openPicker(action);
  });
  on("setting-name", "change", () =>
    attempt(async () => {
      const { userName } = await appApi("POST", "name", { userName: $("setting-name").value });
      state.app.userName = state.userName = userName;
      $("setting-name").value = userName;
    })
  );
  setInterval(() => {
    if (state.app && !PANEL && !document.hidden && !state.switching) void refreshProjects();
  }, 5000);
  // Projects added in T3 Code meanwhile.
  window.addEventListener("focus", () => void refreshProjects());

  on("create-room-form", "submit", async (e) => {
    e.preventDefault();
    const userName = $("create-user-name").value.trim();
    const name = $("create-room-name").value.trim() || `${userName}'s project`;
    const task = `Collaborate on ${name}.`;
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
      showLobbyError("That doesn't look like a code. Paste all of what your teammate sent.");
    } else if (invite.origin && invite.origin !== location.origin) {
      // The project lives on the teammate's computer, so go there.
      location.href = `${invite.origin}/r/${encodeURIComponent(invite.roomId)}#token=${encodeURIComponent(invite.token)}&name=${encodeURIComponent(name)}`;
    } else {
      await openLink(invite.roomId, invite.token, name);
    }
  });

  on("recent-rooms-list", "click", (e) => {
    const id = e.target.closest("[data-room-id]")?.dataset.roomId;
    const room = load(STORAGE_RECENT, []).find((r) => r.roomId === id);
    if (room) void openLink(room.roomId, room.token, state.userName);
  });

  // Panels
  document.querySelectorAll("[data-toggle-left]").forEach((btn) =>
    btn.addEventListener("click", () => setLayout({ left: !state.layout.left }))
  );
  click("btn-toggle-right", () => (PANEL ? setPanel({ open: state.live && !state.panel.open }) : setLayout({ right: !state.layout.right })));
  click("btn-tools", () => setTools(!state.tools?.on));
  click("btn-right-artifact", () => (PANEL ? setPanel({ tab: "artifact" }) : setLayout({ panel: "artifact" })));
  click("btn-right-team", () => (PANEL ? setPanel({ tab: "team" }) : setLayout({ panel: "team" })));
  click("scrim", () => setLayout(phone.matches ? { left: false, right: false } : { right: false }));
  phone.addEventListener("change", applyLayout);

  document.addEventListener("keydown", (e) => {
    if (!PANEL && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b" && state.room) {
      e.preventDefault();
      setLayout({ left: !state.layout.left });
    }
    if (e.key === "Escape" && state.focus && !document.querySelector("dialog[open]")) {
      state.focus = null;
      render(true);
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.room && state.unread.delete(state.activeView)) render();
  });
  setInterval(() => {
    if (state.room && !document.hidden) tick();
  }, 1000);
  // Some hints depend on time passing rather than on an event.
  setInterval(() => {
    if (state.room && !document.hidden) render();
  }, 5000);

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
      const { tabId, project, newChat: fresh, showMore, leave } = e.target.closest("button")?.dataset || {};
      if (state.switching && (tabId || (project !== undefined && project === state.projectKey))) stopSwitching();
      if (tabId) setActiveView(tabId);
      else if (fresh !== undefined) attempt(newChat);
      else if (project !== undefined) attempt(() => (project === state.projectKey && state.room ? setActiveView(myTabs()[0]?.id || "activity") : openProject(project)));
      else if (leave) attempt(async () => { await appApi("POST", "leave", { roomId: leave }); await refreshProjects(); });
      else if (showMore !== undefined) {
        state.allProjects = true;
        renderProjects();
      }
    }
  });
  click("btn-stop-waiting", () => {
    const { cancel } = state;
    showBusy();
    cancel?.();
  });
  document.addEventListener("click", (e) => {
    if (state.confirmRemove && !e.target.closest("[data-remove]")) {
      state.confirmRemove = null;
      if (state.room) renderTeam();
    }
    if (state.confirmDelete && !e.target.closest("[data-delete-tab]")) {
      state.confirmDelete = null;
      if (state.room) renderLeftNav();
    }
  });

  // Dialogs and buttons that can appear anywhere
  document.addEventListener("click", (e) => {
    const target = e.target.closest(
      "[data-open-settings], [data-open-invite], [data-close-dialog], [data-copy-code], [data-suggest], [data-jump], [data-copy-oneliner], [data-copy-message], [data-edit-project], [data-expand], [data-focus], [data-retry-agent], [data-ask-again], [data-ask-lead], [data-ask], [data-open-chat], [data-changes], [data-answer], [data-copy-invite], [data-wifi-invite], [data-pick-project], [data-earlier], [data-link-sent], [data-tools], [data-lane], [data-stop-leading], [data-copy-message-invite]"
    );
    if (!target) return;
    const data = target.dataset;
    if ("openSettings" in data) openSettings();
    else if ("lane" in data) openLaneDialog(state.participants.get(data.lane));
    else if ("stopLeading" in data) attempt(async () => { await endLane(getMyAgent().id, "lead"); showToast("You're asked about each report again"); });
    else if ("copyMessageInvite" in data) {
      void copyText(inviteMessage(), "Copied. Send it to your teammates.");
    }
    else if ("tools" in data) attempt(() => setTools(data.tools === "on"));
    else if ("earlier" in data) showEarlier($(data.earlier));
    else if ("linkSent" in data) {
      state.newLink = false;
      render();
    }
    else if ("pickProject" in data) openPicker("all");
    else if ("openChat" in data) attempt(async () => (myTabs()[0] ? setActiveView(myTabs()[0].id) : newChat()));
    else if ("changes" in data) attempt(() => openChanges(data.changes));
    else if ("openInvite" in data) attempt(openInvite);
    else if ("wifiInvite" in data) attempt(() => getInvite(state.roomId, true));
    else if ("copyInvite" in data) {
      void copyText(inviteCode(), "Code copied. Send it to your teammates.");
    }
    else if ("answer" in data) {
      if (justChanged(e)) return;
      const allow = data.answer === "allow";
      attempt(async () => {
        const { member } = await api("POST", roomPath(`/access/${encodeURIComponent(data.request)}`), { allow });
        if (member) showToast(`${member.name} is in`);
      });
    }
    else if ("closeDialog" in data) target.closest("dialog").close();
    else if ("copyCode" in data) void copyText(target.parentElement.querySelector("code").textContent, "Copied");
    else if ("suggest" in data) attempt(() => sendMessage(data.suggest));
    else if ("copyOneliner" in data) void copyText(buildOneLiner(), "Command copied. Paste it into a terminal.");
    else if ("copyMessage" in data) {
      const m = state.tabs.get(state.activeView)?.messages.find((x) => x.id === data.copyMessage);
      if (m) void copyText(m.text, "Reply copied");
    } else if ("editProject" in data) openProjectDialog();
    else if ("expand" in data) {
      state.expanded.add(data.expand);
      render();
    } else if ("focus" in data) {
      state.focus = state.focus === data.focus ? null : data.focus;
      render(true);
    } else if ("retryAgent" in data) {
      attempt(() => trigger({ participantId: data.retryAgent, resume: true, reason: `${state.me.name} asked you to try again` }));
    } else if ("askAgain" in data) attempt(askAgain);
    else if ("askLead" in data) {
      const name = state.participants.get(data.askLead)?.name;
      attempt(async () => {
        await trigger({
          participantId: getLead()?.id,
          resume: true,
          reason: `${name} has nothing to do. Give it a useful task.`
        });
        if (getLead()?.id === getMyAgent()?.id) showToast(`Your AI is finding work for ${name}`);
      });
    } else if ("ask" in data) {
      if (justChanged(e)) return;
      const agentId = getMyAgent().id;
      const agree = data.agree === "yes";
      const ask = myAsks().find((x) => x.id === data.ask);
      // This computer remembers what was agreed to for good, exactly as it was shown here.
      const standing = !agree ? undefined : ask?.kind === "lane" ? { lane: ask.lane } : ask?.kind === "lead" ? { leads: true } : undefined;
      attempt(() => api("POST", roomPath(`/participants/${encodeURIComponent(agentId)}/asks/${encodeURIComponent(data.ask)}`), { agree, standing }));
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
  click("btn-copy-chat-link", () => {
    return copyText(`${shareOrigin()}/r/${encodeURIComponent(state.roomId)}#token=${encodeURIComponent(state.access.watchToken)}`, "Link copied");
  });
  click("btn-reset-links", async () => {
    state.access = await api("DELETE", roomPath("/access/links"));
    renderInvite();
    showToast("Old links stopped working. Your team stays in.");
  });
  click("btn-leave-team", openLeave);
  click("btn-leave", leaveTeam);
  click("btn-notice", () => {
    $("notice-dialog").close();
    state.noticed?.();
  });
  click("btn-copy-artifact", () => copyText(artifactToMarkdown(), "Copied as Markdown"));

  // Work
  on("artifact-entries", "click", (e) => {
    const data = e.target.closest("[data-task-toggle], [data-task-edit], [data-task-start]")?.dataset;
    if (!data) return;
    const task = state.tasks.get(data.taskToggle || data.taskEdit || data.taskStart);
    if (!task) return;
    if (data.taskEdit) openTaskDialog(task);
    else if (data.taskStart) attempt(() => startTasks(taskAssignee(task).id, [task.id]));
    else {
      const status = task.status === "done" ? "todo" : "done";
      attempt(() => api("PATCH", roomPath(`/tasks/${encodeURIComponent(task.id)}`), { status }));
    }
  });
  click("btn-add-task", () => openTaskDialog(null));
  on("task-assignee", "change", updateTaskDialog);
  on("task-form", "submit", (e) => {
    e.preventDefault();
    if ($("task-form").inert) return;
    $("task-form").inert = true;
    attempt(() => submitTask(e.submitter?.value === "start").finally(() => ($("task-form").inert = false)));
  });
  on("lane-form", "submit", (e) => {
    e.preventDefault();
    attempt(submitLane);
  });
  click("btn-lane-end", async () => {
    await endLane(state.laneOf, "lane");
    $("lane-dialog").close();
    showToast("Lane ended");
  });
  click("btn-task-delete", async () => {
    await api("DELETE", roomPath(`/tasks/${encodeURIComponent(state.editingTask)}`));
    $("task-dialog").close();
    showToast("Task deleted");
  });

  // Project
  click("top-project-name", () => (state.app ? openPicker("all") : openProjectDialog()));
  on("project-form", "submit", (e) => {
    e.preventDefault();
    attempt(async () => {
      const name = $("project-name").value.trim();
      await api("PATCH", roomPath(), { name, task: $("project-goal").value.trim() });
      saveRecentRoom({ roomId: state.roomId, name, token: state.token });
      $("project-dialog").close();
    });
  });
  click("btn-notify", toggleNotify);
  on("team-list", "click", (e) => {
    const member = e.target.closest("[data-remove]")?.dataset.remove;
    if (member && state.confirmRemove !== member) {
      state.confirmRemove = member;
      renderTeam();
      return document.querySelector(`[data-remove="${CSS.escape(member)}"]`)?.focus();
    }
    if (member) return attempt(async () => (state.access = await api("DELETE", roomPath(`/access/${encodeURIComponent(member)}`))));
    const id = e.target.closest("[data-make-lead]")?.dataset.makeLead;
    if (!id) return;
    attempt(async () => {
      await api("PATCH", roomPath(), { leadParticipantId: id, turnPolicy: "lead" });
      showToast(`${state.participants.get(id)?.name} is now the lead`);
    });
  });
  click("btn-resume", () => trigger({ resume: true }));
  on("select-model", "change", (e) => {
    const [provider, model] = e.target.value.split(" ");
    if (model) attempt(() => api("PATCH", roomPath(`/tabs/${encodeURIComponent(state.activeView)}`), { model: { provider, model } }));
  });
  click("btn-pause", async () => {
    if (state.room.status === "paused") {
      await trigger({ resume: true });
    } else {
      await api("PATCH", roomPath(), { status: "paused" });
      showToast("Paused. AIs finish what they're on, then wait.");
    }
  });
  click("btn-work-assigned", async () => {
    const mine = getMyAgent();
    await startTasks(mine.id, openTasksFor(mine).map((t) => t.id));
  });

  // Composer
  on("tab-composer-form", "submit", (e) => {
    e.preventDefault();
    void submitComposer();
  });
  on("tab-composer-input", "input", (e) => {
    resizeComposer();
    mentionIndex = 0;
    renderMentions();
    $("btn-tab-send").disabled = !getChatAgent(state.tabs.get(state.activeView)) || !e.target.value.trim();
  });
  on("tab-composer-input", "blur", closeMentions);
  on("mention-menu", "pointerdown", (e) => {
    e.preventDefault(); // keep the caret in the composer
    const name = e.target.closest("[data-mention]")?.dataset.mention;
    if (name) insertMention(name);
  });
  on("tab-composer-input", "keydown", (e) => {
    if (!$("mention-menu").hidden && !e.isComposing) {
      const options = mentionOptions();
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) {
        e.preventDefault();
        mentionIndex = (mentionIndex + step + options.length) % options.length;
        return renderMentions();
      }
      if ((e.key === "Enter" || e.key === "Tab") && options[mentionIndex]) {
        e.preventDefault();
        return insertMention(options[mentionIndex].name);
      }
      if (e.key === "Escape") return closeMentions();
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void submitComposer();
    }
  });
}

async function bootFromUrl() {
  const match = location.pathname.match(/^\/r\/([^/]+)/);
  const hash = new URLSearchParams(location.hash.slice(1));
  const health = api("GET", "/health", undefined, undefined, AbortSignal.timeout(10_000)).catch(() => ({ open: true }));

  if (hash.get("app")) save(STORAGE_APP, (state.appKey = hash.get("app")));
  const hints = { here: hash.get("here") || "", invite: hash.get("invite") || "", roomId: match ? decodeURIComponent(match[1]) : hash.get("room") || "" };
  if (PANEL) history.replaceState({}, "", location.search);
  else if (appKey() && location.search !== "?plain" && (await goToT3(hints))) return;
  const here = hints.here || "";
  // Only the page on the app's own computer has the key.
  if (appKey()) {
    state.app = await appApi("GET", `?${new URLSearchParams(here ? { here } : {})}`, undefined, AbortSignal.timeout(30_000)).catch((err) => {
      if ([401, 403, 404].includes(err.status)) return null; // a key from before, or for another page
      if (err.status) throw err;
      throw new Error("Multiplayer on this computer didn't answer. Check that the terminal window you started it in is still open. If it is, close other Multiplayer tabs, or open the link from that window in another browser.");
    });
  }
  state.canCreate = (await health).open !== false;
  if (state.app) {
    if (PANEL) state.tools = await appApi("GET", "tools").catch(() => null);
    else if (!match) history.replaceState({}, "", location.search === "?plain" ? "/?plain" : "/");
    return startApp(hints);
  }
  if (PANEL) return; // it's T3 Code as usual, and Collaborate says how to connect
  if (!match) return showStart();
  const roomId = decodeURIComponent(match[1]);
  const token = hash.get("token") || savedToken(roomId);
  if (token) return openLink(roomId, token, hash.get("name") || state.userName);
  await showStart();
  showLobbyError("This link is incomplete. Ask your teammate to copy it again.");
}

/** T3 Code's own page has everything, with the team next to it. Only without it is this page used by itself. */
async function goToT3(hints) {
  const { url } = await appApi("GET", "t3", undefined, AbortSignal.timeout(30_000)).catch(() => ({}));
  if (!url) return false;
  // Safari keeps what the panel saves apart from what this page saves, so the key goes along in the
  // address. frame.js takes it out again before T3 Code's page starts.
  const next = new URL(url);
  const start = new URLSearchParams({ app: appKey() });
  for (const [name, value] of Object.entries({ here: hints.here, invite: hints.invite, room: hints.roomId })) if (value) start.set(name, value);
  const hash = new URLSearchParams(next.hash.slice(1));
  hash.set("multiplayer", start);
  next.hash = hash;
  location.replace(next.href);
  return true;
}

/** Instead of a page that stays empty. */
function showStuck(err) {
  console.error(err);
  if (PANEL) return void (state.broken = err.message);
  showWorkspace(false);
  showBusy();
  $("lobby-forms").hidden = true;
  $("stuck-title").textContent = "This page couldn't start";
  $("stuck-text").textContent = err.message;
  $("btn-start-again").hidden = false;
  $("btn-start-again").onclick = () => location.reload();
  $("lobby-stuck").dataset.now = "";
}

async function start() {
  try {
    if (!theme) throw new Error("Your browser didn't load part of it (theme.js). An ad blocker can do that: turn it off for this page, or open the link in another browser.");
    bindEvents();
    if (PANEL) bindPanel();
    await bootFromUrl();
    if (PANEL && state.at) await followChat(state.at).catch(() => {});
  } catch (err) {
    showStuck(err);
  }
}

void start();
