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
  let waiting = 0;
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

  // T3 Code's name and logo are theirs, so this says what the page really is.
  const relabel = () => {
    const name = document.title.replace(/^\(\d+\) /, "").replace(/T3 Code(?: \([^)]*\))?/g, "Multiplayer") || "Multiplayer";
    const title = waiting ? `(${waiting}) ${name}` : name;
    if (document.title !== title) document.title = title;
    for (const icon of document.querySelectorAll('link[rel~="icon"]')) {
      if (!icon.href.endsWith("/__multiplayer/icon.svg")) icon.href = "/__multiplayer/icon.svg";
    }
  };

  /* ---------- In T3 Code's top bar and sidebar ----------
     Collaborate next to the project's name, Live chat above the chats once the project is shared, and
     Join with a code below them. All of it is made here from fixed words: the panel only says which of
     them to show. */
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
  const collaborate = (folder, title) => {
    tellPlace(); // the chat may have been opened just now
    tell({ type: "collaborate", folder, title });
  };
  const button = (icon, label, onclick, props = {}) => make("button", { type: "button", onclick, ...props }, picture(icon), ...(label ? [make("span", { textContent: label })] : []));
  const liveRow = button("chat", "Live chat", () => tell({ type: "live", open: true }), { className: "mp-row mp-live-row" });
  liveRow.append(make("span", { className: "mp-live" }, make("i"), "Live"));
  const WHY = "Work on this project with other people";
  const share = button("people", "Collaborate", () => collaborate(), { id: "multiplayer-collaborate", title: WHY, ariaLabel: "Collaborate" });
  share.hidden = true;
  // Collaborate is in here too, but only shows while there is no top bar for it.
  const section = make(
    "div",
    { id: "multiplayer-team" },
    make("div", { className: "mp-line mp-shared" }, liveRow, button("people", "", () => collaborate(), { className: "mp-icon mp-instead", title: "Add people", ariaLabel: "Add people" })),
    button("people", "Collaborate", () => collaborate(), { className: "mp-row mp-own mp-instead", title: WHY })
  );
  section.dataset.what = "none";
  const join = button("key", "Join with a code", () => tell({ type: "join" }), { id: "multiplayer-join" });
  let live = false;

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
    section.classList.toggle("mp-no-bar", !there && Date.now() - barSeen >= NO_BAR_MS);
  };

  /** Above "Settled" at the end of the chats, or at the end of the sidebar while T3 Code shows something else there. */
  const inEnd = (sidebar) => {
    const settled = sidebar?.querySelector('[data-testid="sidebar-settled-header"]');
    const before = settled ?? sidebar?.querySelector('[data-slot="sidebar-footer"]');
    if (before && before.previousSibling !== join) before.before(join);
  };

  /** T3 Code draws its page again now and then, so this looks whether everything is still there. */
  const inPlace = () => {
    inTopBar();
    const sidebar = document.querySelector('[data-app-sidebar], [data-slot="sidebar-container"]');
    inEnd(sidebar);
    const header = sidebar?.querySelector('[data-slot="sidebar-group"]')?.parentElement;
    if (header && section.parentElement !== header && !header.closest('[data-slot="scroll-area-viewport"]')) header.append(section);
    for (const folder of sidebar?.querySelectorAll('[data-testid="sidebar-project-folder"]') ?? []) {
      const row = folder.querySelector("[data-project-folder]");
      if (!row || folder.querySelector(":scope > .mp-folder")) continue;
      const title = () => row.querySelector("span")?.textContent.trim() ?? "";
      folder.append(button("people", "", (e) => (e.stopPropagation(), collaborate(row.dataset.projectFolder, title())), { className: "mp-folder", title: "Collaborate", ariaLabel: "Collaborate on this project" }));
    }
    // Live chat goes where the chats go: from the sidebar's edge on.
    const box = sidebar?.getBoundingClientRect();
    root.style.setProperty("--multiplayer-left", `${box && box.right > 0 && box.left <= 0 ? Math.round(box.right) : 0}px`);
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
    } else if (data.type === "size") {
      root.dataset.multiplayer = data.open ? "open" : "closed";
      frame.classList.toggle("covering", data.covering === true);
      frame.classList.toggle("live", data.live === true);
    } else if (data.type === "team") {
      live = data.live === true;
      section.dataset.what = ["own", "shared"].includes(data.what) ? data.what : "none";
      section.classList.toggle("mp-project", data.project === true);
      share.hidden = data.project !== true;
      section.classList.toggle("mp-offline", data.online !== true);
      section.classList.toggle("mp-unseen", data.unseen === true);
      liveRow.setAttribute("aria-current", String(live));
    } else if (data.type === "waiting") {
      waiting = Number(data.count) || 0;
      relabel();
    } else if (data.type === "open" && /^\/[\w-]+\/[\w:.%-]+$/.test(data.path)) {
      // T3 Code's page listens for this, so it goes there without loading again.
      history.pushState({}, "", data.path);
      window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
    } else if (data.type === "sign-in" && location.pathname === "/pair" && typeof data.token === "string") {
      location.hash = new URLSearchParams({ token: data.token });
      location.reload();
    }
  });

  root.dataset.multiplayer = "closed";
  document.addEventListener("DOMContentLoaded", () => {
    load();
    document.body.append(frame);
    inPlace();
    new MutationObserver(() => inPlace()).observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", inPlace);
    // Clicking a chat goes back to the chats, also the one that was open before.
    document.addEventListener("click", (e) => {
      if (live && e.target instanceof Element && e.target.closest("#root") && !e.target.closest('#multiplayer-team, #multiplayer-join, .mp-folder, [data-project-folder], [data-slot="sidebar-rail"], input')) tell({ type: "live", open: false });
    }, true);
    relabel();
    new MutationObserver(relabel).observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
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
