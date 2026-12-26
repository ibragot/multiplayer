// Runs on T3 Code's own page, first thing. It puts the team panel beside the page and leaves the rest to T3 Code.
// The panel is another origin: this only takes the few messages below from it, and never any text to show.
(() => {
  const { panel, look } = __CONFIG__;
  if (window.top !== window || window.opener) return; // chats popped out into a window of their own

  // The same colours, fonts and settings as in the app. Whatever was changed there since last time wins.
  const SEEN = "multiplayer:look";
  try {
    const before = JSON.parse(localStorage.getItem(SEEN)) ?? {};
    for (const [key, value] of Object.entries(look)) {
      if (before[key] === value) continue;
      if (value === null) {
        if (key in before) localStorage.removeItem(key);
      } else localStorage.setItem(key, value);
    }
    if (Object.keys(look).length) localStorage.setItem(SEEN, JSON.stringify(look));
  } catch {
    // Without storage T3 Code uses its own defaults.
  }

  // The key and what the start link asked for are for the panel, so they leave the address before T3 Code
  // reads it. They wait in this tab until the panel has them, because signing in loads the page again.
  const START = "multiplayer:start";
  let start = "";
  const given = new URLSearchParams(location.hash.slice(1));
  if (given.has("multiplayer")) {
    start = given.get("multiplayer");
    given.delete("multiplayer");
    const rest = String(given);
    history.replaceState(history.state, "", `${location.pathname}${location.search}${rest && `#${rest}`}`);
  }
  try {
    if (start) sessionStorage.setItem(START, start);
    else start = sessionStorage.getItem(START) ?? "";
  } catch {
    // Then only signing in again loses it, and the panel offers to connect.
  }

  const root = document.documentElement;
  const frame = document.createElement("iframe");
  Object.assign(frame, { id: "multiplayer", title: "Your team, by Multiplayer", allow: "clipboard-write" });
  let ready = false;
  const tell = (message) => ready && frame.contentWindow?.postMessage(message, panel);
  // T3 Code loads its page again once the browser is signed in, so the panel waits for that.
  const signingIn = location.pathname === "/pair" && location.hash.includes("token=");
  const started = Date.now();
  const load = () => {
    if (!frame.src && (!signingIn || location.pathname !== "/pair" || Date.now() - started > 10_000)) frame.src = `${panel}/?panel${start && `#${start}`}`;
  };

  // T3 Code's colours, as they are right now.
  const COLOURS = ["background", "foreground", "card", "popover", "popover-foreground", "primary", "primary-foreground", "secondary", "secondary-foreground", "muted-foreground", "accent", "accent-foreground", "border", "input", "ring", "destructive", "destructive-foreground", "warning", "warning-foreground", "success", "sidebar", "sidebar-foreground", "sidebar-muted-foreground", "sidebar-border"];
  let told = "";
  const tellColours = () => {
    const style = getComputedStyle(root);
    // The browser works out what each colour comes to, whatever way T3 Code writes it.
    const probe = document.createElement("i");
    probe.hidden = true;
    document.body.append(probe);
    const colours = {};
    for (const name of COLOURS) {
      if (!style.getPropertyValue(`--${name}`).trim()) continue;
      probe.style.color = `var(--${name})`;
      colours[name] = getComputedStyle(probe).color;
    }
    probe.remove();
    const dark = style.colorScheme.includes("dark") ? !style.colorScheme.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches : root.classList.contains("dark");
    frame.style.colorScheme = dark ? "dark" : "light";
    const message = { type: "look", dark, colours, font: getComputedStyle(document.body).fontFamily, size: style.fontSize };
    if (JSON.stringify(message) === told) return;
    told = JSON.stringify(message);
    tell(message);
  };

  let at = "";
  /** A chat that wasn't sent yet is only known to this page. */
  const draftProject = (pathname) => {
    const id = pathname.match(/^\/draft\/([^/]+)$/)?.[1];
    if (!id) return undefined;
    try {
      const { projectId } = JSON.parse(localStorage.getItem("t3code:composer-drafts:v1")).state.draftThreadsByThreadKey[id];
      return typeof projectId === "string" ? projectId : undefined;
    } catch {
      return undefined; // T3 Code keeps it some other way now
    }
  };
  const tellPlace = () => {
    const { pathname } = location;
    const project = draftProject(pathname);
    if (`${pathname} ${project}` === at) return;
    at = `${pathname} ${project}`;
    tell({ type: "at", path: pathname, project, signIn: pathname === "/pair" && !location.hash.includes("token=") });
  };

  /* ---------- In T3 Code's page ----------
     While the open project isn't shared, the only thing here is Collaborate in the top bar, and the page is
     T3 Code's own in every other way. In a shared one, Live chat is above the chats and the panel is on the
     right. All of it is made here from fixed words: the panel only says which of them to show. */
  const ICONS = {
    chat: "M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
    people: "M10 11.500a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7ZM3.500 20c.5-3.700 3-6 6.500-6 1.700 0 3.100.5 4.200 1.400M18.500 14v6M15.500 17h6",
    key: "M14 5h4a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-4M4 12h10M10 8l4 4-4 4"
  };
  const make = (tag, props = {}, ...children) => {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children);
    return el;
  };
  const picture = (name) => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
  };
  const button = (icon, label, onclick, props = {}) => make("button", { type: "button", onclick, ...props }, picture(icon), ...(label ? [make("span", { textContent: label })] : []));

  /** What the panel said last. Off is how it starts and what it goes back to. */
  let now = { on: false, live: false, project: false, teams: false };

  /* The menu under Collaborate */
  const menu = make("div", { id: "multiplayer-menu", role: "menu", ariaLabel: "Collaborate", hidden: true });
  let openedBy = null;
  const closeMenu = () => {
    menu.hidden = true;
    openedBy?.setAttribute("aria-expanded", "false");
    openedBy = null;
  };
  /** The panel may still be starting, or T3 Code may only just have opened this chat. */
  let wanted = null;
  const ask = (message) => {
    closeMenu();
    tellPlace();
    if (ready) tell(message);
    else wanted = message;
  };
  const choice = (icon, label, note, message) => {
    const el = button(icon, label, () => ask(message), { role: "menuitem", tabIndex: -1 });
    if (note) el.append(make("small", { textContent: note }));
    return el;
  };
  const items = {
    share: choice("people", "Share this project", "", { type: "share" }),
    add: choice("people", "Add people", "", { type: "share" }),
    none: choice("people", "Share this project", "Open a chat in it first", { type: "share" }),
    join: choice("key", "Join with a code", "", { type: "join" }),
    live: choice("chat", "Go to Live chat", "", { type: "live", open: true })
  };
  items.none.disabled = true;
  menu.append(...Object.values(items));
  const openMenu = (from) => {
    if (openedBy) return closeMenu();
    items.share.hidden = now.on || !now.project;
    items.add.hidden = !now.on;
    items.none.hidden = now.on || now.project;
    items.live.hidden = now.on || !now.teams;
    openedBy = from;
    from.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    const at = from.getBoundingClientRect();
    const left = Math.max(8, Math.min(at.left, innerWidth - menu.offsetWidth - 8));
    const below = at.bottom + 4 + menu.offsetHeight <= innerHeight;
    Object.assign(menu.style, { left: `${left}px`, top: `${below ? at.bottom + 4 : at.top - 4 - menu.offsetHeight}px` });
    [...menu.children].find((el) => !el.hidden && !el.disabled)?.focus();
  };
  menu.addEventListener("keydown", (e) => {
    const all = [...menu.children].filter((el) => !el.hidden && !el.disabled);
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) all[(all.indexOf(document.activeElement) + step + all.length) % all.length]?.focus();
    else if (e.key === "Escape" || e.key === "Tab") {
      const from = openedBy;
      closeMenu();
      from?.focus();
    } else return;
    // Escape and the arrows do other things in T3 Code.
    e.preventDefault();
    e.stopPropagation();
  });

  const WHY = "Work on this project with other people";
  const collaborate = (id, label) => {
    const el = button("people", label, () => openMenu(el), { id, title: WHY, ariaLabel: "Collaborate", ariaHasPopup: "menu", ariaExpanded: "false" });
    return el;
  };
  const share = collaborate("multiplayer-collaborate", "Collaborate");
  /** Where there is no top bar, it's one more icon at the end of the sidebar. */
  const small = collaborate("multiplayer-small", "");
  const liveRow = button("chat", "Live chat", () => tell({ type: "live", open: true }), { id: "multiplayer-live" });
  liveRow.append(make("span", { className: "mp-live" }, make("i"), "Live"));

  /** With less room than this in the top bar, its icon says enough. */
  const ROOM_FOR_WORDS = 520;
  /** T3 Code has no top bar for a moment while it opens a chat. */
  const NO_BAR_MS = 1000;
  let barSeen = Date.now();
  let bar = null;
  const fit = () => {
    share.classList.toggle("mp-small", bar.clientWidth < ROOM_FOR_WORDS);
    // T3 Code keeps the end of the bar free for its buttons, but in a small window not quite enough of it.
    const theirs = bar.querySelector("[data-workspace-titlebar-controls]")?.getBoundingClientRect();
    const row = share.parentElement;
    const end = row.getBoundingClientRect().right - (parseFloat(getComputedStyle(row).paddingRight) || 0);
    const margin = theirs?.width ? `${Math.max(0, Math.ceil(end + 8 - theirs.left))}px` : "0px";
    if (share.style.marginRight !== margin) share.style.marginRight = margin;
  };
  const resized = new ResizeObserver(() => bar && fit());

  /** After the project's name, where it takes its own room from the name's: T3 Code's buttons have theirs. */
  const inTopBar = () => {
    const name = document.querySelector("header[data-chat-header] nav");
    const header = name?.closest("header");
    // A side panel of T3 Code's made as wide as the page leaves the chat, and with it the top bar, no width.
    const there = Boolean(header) && header.parentElement.clientWidth > 0;
    if (there) {
      barSeen = Date.now();
      if (name.nextSibling !== share) name.after(share);
      if (bar !== header) {
        resized.disconnect();
        resized.observe((bar = header));
      }
      fit();
    }
    return there || Date.now() - barSeen < NO_BAR_MS;
  };

  /** T3 Code draws its page again now and then, so this looks whether everything is still there. */
  const inPlace = () => {
    const sidebar = document.querySelector('[data-app-sidebar], [data-slot="sidebar-container"]');
    const icons = sidebar?.querySelector('[data-slot="sidebar-footer"] ul');
    if (inTopBar()) {
      if (small.isConnected) small.remove();
    } else if (icons && small.parentElement !== icons) icons.append(small);
    if (openedBy && !openedBy.isConnected) closeMenu();

    const header = sidebar?.querySelector('[data-slot="sidebar-group"]')?.parentElement;
    if (!now.on) {
      if (liveRow.isConnected) liveRow.remove();
    } else if (header && liveRow.parentElement !== header && !header.closest('[data-slot="scroll-area-viewport"]')) header.append(liveRow);
    // Live chat goes where the chats go: from the sidebar's edge on.
    const box = now.live && sidebar?.getBoundingClientRect();
    if (box) root.style.setProperty("--multiplayer-left", `${box.right > 0 && box.left <= 0 ? Math.round(box.right) : 0}px`);
    else if (root.style.getPropertyValue("--multiplayer-left")) root.style.removeProperty("--multiplayer-left");
  };

  /** Typing goes on where it was before the panel had something open, and T3 Code's shortcuts work again. */
  let before = null;
  const cover = (covering) => {
    if (covering === frame.classList.contains("covering")) return;
    frame.classList.toggle("covering", covering);
    if (covering) {
      before = document.activeElement === frame ? before : document.activeElement;
      frame.focus();
    } else if (document.activeElement === frame) {
      frame.blur();
      window.focus();
      if (before?.isConnected && before !== document.body) before.focus();
    }
  };

  const show = (said) => {
    now = { on: said.on === true, live: said.on === true && said.live === true, project: said.project === true, teams: said.teams === true };
    // With nothing here at all, it's T3 Code's page and nothing else.
    if (now.on) root.dataset.multiplayer = said.open ? "open" : "closed";
    else delete root.dataset.multiplayer;
    cover(said.covering === true);
    frame.classList.toggle("live", now.live);
    liveRow.classList.toggle("mp-offline", said.online !== true);
    liveRow.classList.toggle("mp-unseen", said.unseen === true);
    liveRow.setAttribute("aria-current", String(now.live));
    inPlace();
  };

  window.addEventListener("message", ({ source, origin, data }) => {
    if (source !== frame.contentWindow || origin !== panel || !data) return;
    if (data.type === "ready") {
      ready = true;
      try {
        sessionStorage.removeItem(START);
      } catch {
        // It was never there.
      }
      told = at = "";
      tellColours();
      tellPlace();
      if (wanted) tell(wanted);
      wanted = null;
    } else if (data.type === "show") show(data);
    else if (data.type === "open" && /^\/[\w-]+\/[\w:.%-]+$/.test(data.path)) {
      // T3 Code's page listens for this, so it goes there without loading again.
      history.pushState({}, "", data.path);
      window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
    } else if (data.type === "sign-in" && location.pathname === "/pair" && typeof data.token === "string") {
      location.hash = new URLSearchParams({ token: data.token });
      location.reload();
    }
  });

  document.addEventListener("DOMContentLoaded", () => {
    load();
    document.body.append(frame, menu);
    inPlace();
    new MutationObserver(() => inPlace()).observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", () => (closeMenu(), inPlace()));
    window.addEventListener("blur", closeMenu); // into the panel, for example
    document.addEventListener("pointerdown", (e) => {
      if (openedBy && !menu.contains(e.target) && !openedBy.contains(e.target)) closeMenu();
    }, true);
    // Clicking a chat goes back to the chats, also the one that was open before.
    document.addEventListener("click", (e) => {
      if (now.live && e.target instanceof Element && e.target.closest("#root") && !e.target.closest('#multiplayer-live, #multiplayer-small, [data-slot="sidebar-rail"], input')) tell({ type: "live", open: false });
    }, true);
    new MutationObserver(() => requestAnimationFrame(tellColours)).observe(root, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => requestAnimationFrame(tellColours));
    setInterval(() => {
      inPlace();
      load();
      tellPlace();
      tellColours();
    }, 500);
  });
})();
