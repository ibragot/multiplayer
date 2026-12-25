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

  const root = document.documentElement;
  const frame = document.createElement("iframe");
  Object.assign(frame, { id: "multiplayer", title: "Your team, by Multiplayer", allow: "clipboard-write" });
  let ready = false;
  const tell = (message) => ready && frame.contentWindow?.postMessage(message, panel);
  // T3 Code loads its page again once the browser is signed in, so the panel waits for that.
  const signingIn = location.pathname === "/pair" && location.hash.includes("token=");
  const started = Date.now();
  const load = () => {
    if (!frame.src && (!signingIn || location.pathname !== "/pair" || Date.now() - started > 10_000)) frame.src = `${panel}/?panel`;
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

  window.addEventListener("message", ({ source, origin, data }) => {
    if (source !== frame.contentWindow || origin !== panel || !data) return;
    if (data.type === "ready") {
      ready = true;
      told = at = "";
      tellColours();
      tellPlace();
    } else if (data.type === "size") {
      root.dataset.multiplayer = data.open ? "open" : "closed";
      frame.classList.toggle("covering", data.covering === true);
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
    relabel();
    new MutationObserver(relabel).observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    new MutationObserver(() => requestAnimationFrame(tellColours)).observe(root, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => requestAnimationFrame(tellColours));
    setInterval(() => {
      load();
      tellPlace();
      tellColours();
    }, 500);
  });
})();
