import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { FakeElement, el } from "./fake-page.js";

const PANEL = "http://127.0.0.1:1";
const file = (name: string) => fs.readFileSync(path.join(process.cwd(), "web", name), "utf8");

/** The parts of T3 Code's page that web/frame.js goes by, with the attributes T3 Code 0.1.18 gives them. */
const topBar = () =>
  el("header", { "data-chat-header": "true" }, el("div", { "data-workspace-titlebar-controls": "true" }), el("div", {}, el("nav", { "aria-label": "Thread breadcrumb" })));
const sidebarOf = () =>
  el(
    "div",
    { "data-app-sidebar": "" },
    el("div", {}, el("div", { "data-slot": "sidebar-group" })),
    el("div", {}, el("div", { "data-slot": "scroll-area-viewport" }, el("div", { "data-slot": "sidebar-group" }, el("ul", {}, el("li", { "data-thread-item": "a" }))))),
    el("div", { "data-slot": "sidebar-footer" }, el("ul", {}, el("li")))
  );

function openPage() {
  const html = el("html");
  const [head, body] = [el("head"), el("body")];
  const column = el("div", { "data-chat-column": "true" }, topBar());
  const root = Object.assign(el("div", {}, sidebarOf(), column), { id: "root" });
  body.append(root);
  html.append(head, body);

  const listeners: Record<string, (event: unknown) => void> = {};
  const on = (name: string, run: (event: unknown) => void) => {
    const before = listeners[name];
    listeners[name] = before ? (event) => (before(event), run(event)) : run;
  };
  const redrawn: Array<() => void> = [];
  const sent: any[] = [];
  let now = 1_000_000;
  const document = {
    title: "Shop - T3 Code",
    activeElement: null,
    documentElement: html,
    head,
    body,
    createElement: (tag: string) => {
      const made = new FakeElement(tag);
      if (tag === "iframe") made.contentWindow = { postMessage: (message: unknown) => sent.push(message) };
      return made;
    },
    createElementNS: (_: string, tag: string) => new FakeElement(tag),
    querySelector: (s: string) => html.querySelector(s),
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    addEventListener: on
  };
  const window: any = { addEventListener: on, opener: null, focus() {} };
  window.top = window;
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  vm.runInNewContext(file("frame.js").replace("__CONFIG__", JSON.stringify({ panel: PANEL, look: {} })), {
    window,
    document,
    location: new URL("http://127.0.0.1:2/env/chat"),
    history: {},
    sessionStorage: storage,
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "", colorScheme: "dark", paddingRight: "0" }),
    URLSearchParams,
    innerWidth: 1280,
    innerHeight: 800,
    Element: FakeElement,
    Date: { now: () => now },
    MutationObserver: class {
      constructor(private readonly run: () => void) {}
      observe(what: FakeElement) {
        if (what === body) redrawn.push(this.run);
      }
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    setInterval() {},
    requestAnimationFrame() {}
  });
  /** The page as T3 Code made it, before anything of ours is in it. */
  const theirs = describePage(root);
  listeners.DOMContentLoaded!({});
  const frame = html.querySelector("#multiplayer")!;
  const hear = (data: unknown, from: { source?: unknown; origin?: string } = {}) => listeners.message!({ source: frame.contentWindow, origin: PANEL, data, ...from });
  hear({ type: "ready" });
  sent.length = 0;
  const one = (selector: string) => {
    const found = html.querySelectorAll(selector);
    assert.equal(found.length, 1, `${selector} is there ${found.length} times`);
    return found[0]!;
  };
  return {
    html,
    root,
    column,
    document,
    theirs,
    sent,
    hear,
    one,
    has: (selector: string) => html.querySelector(selector) !== null,
    /** The panel says what to show. */
    show: (data: object = {}) => hear({ type: "show", on: false, open: false, live: false, covering: false, project: true, teams: false, online: true, unseen: false, ...data }),
    /** T3 Code changed something on its page. */
    redraw: (after = 0) => {
      now += after;
      for (const run of redrawn) run();
    },
    /** Clicks Collaborate, and says what it offers. */
    menu: (from = COLLABORATE) => {
      one(from).onclick!({});
      return one("#multiplayer-menu").children.filter((item) => !item.hidden);
    }
  };
}

/** Everything in a part of the page, without what Multiplayer put there. */
const describePage = (at: FakeElement): string =>
  `<${at.tag} ${JSON.stringify([at.attributes, at.className, at.title, at.textContent, Object.keys(at.style).length])}>${at.children
    .filter((child) => child.id !== "multiplayer-collaborate")
    .map(describePage)
    .join("")}</>`;

const COLLABORATE = "#multiplayer-collaborate";
const SMALL = "#multiplayer-small";
const LIVE = "#multiplayer-live";
const words = (items: FakeElement[]) => items.map((item) => item.all().map((e) => e.textContent).filter(Boolean).join(": "));

describe("T3 Code's page while nothing is shared", () => {
  it("is T3 Code's own, with Collaborate after the project's name as the only addition", () => {
    const page = openPage();
    for (const told of [null, {}, { project: false }, { teams: true }]) {
      if (told) page.show(told);
      page.redraw();
      assert.equal(describePage(page.root), page.theirs);
      assert.equal(page.one(COLLABORATE).previousSibling, page.one("header nav"));
      for (const other of [SMALL, LIVE]) assert.equal(page.has(other), false);
      assert.equal(page.html.dataset.multiplayer, undefined);
      assert.equal(page.document.title, "Shop - T3 Code");
    }
  });

  it("looks like that again after a project was left, without loading again", () => {
    const page = openPage();
    page.show({ on: true, open: true, live: true });
    assert.equal(page.html.dataset.multiplayer, "open");
    page.one(LIVE);
    page.show();
    assert.equal(describePage(page.root), page.theirs);
    assert.equal(page.has(LIVE), false);
    assert.equal(page.html.dataset.multiplayer, undefined);
    assert.equal(page.html.style.getPropertyValue("--multiplayer-left"), "");
    assert.equal(page.one("#multiplayer").className, "");
  });

  it("only changes how T3 Code looks where a shared project is open", () => {
    // Whatever the styles say about something that isn't ours has to need the mark of a shared project.
    const rules = file("frame.css").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{/g);
    const ours = /#multiplayer|\.mp-|\[data-multiplayer/;
    for (const [, selectors] of rules) {
      if (/^\s*(?:@|from$|to$|[\d.]+%)/.test(selectors!)) continue; // the inside of these is looked at by itself
      for (const selector of selectors!.split(/,(?![^(]*\))/)) assert.match(selector, ours, selector);
    }
  });
});

describe("Collaborate", () => {
  it("offers to share the project or to join with a code", () => {
    const page = openPage();
    page.show();
    const [share, join, ...more] = page.menu();
    assert.deepEqual(words([share!, join!]), ["Share this project", "Join with a code"]);
    assert.equal(more.length, 0);
    share!.onclick!({});
    assert.equal(page.sent.at(-1).type, "share");
    assert.equal(page.one("#multiplayer-menu").hidden, true);
    page.menu()[1]!.onclick!({});
    assert.equal(page.sent.at(-1).type, "join");
  });

  it("says why there's nothing to share without a project, and adds people to a shared one", () => {
    const page = openPage();
    page.show({ project: false });
    const [none] = page.menu();
    assert.equal(none!.disabled, true);
    assert.deepEqual(words([none!]), ["Share this project: Open a chat in it first"]);
    page.one(COLLABORATE).onclick!({}); // closes it
    page.show({ on: true, open: true });
    assert.deepEqual(words(page.menu()), ["Add people", "Join with a code"]);
  });

  it("leads back to a team from a project that isn't shared", () => {
    const page = openPage();
    page.show({ teams: true });
    const live = page.menu().at(-1)!;
    assert.deepEqual(words([live]), ["Go to Live chat"]);
    live.onclick!({});
    assert.deepEqual({ ...page.sent.at(-1) }, { type: "live", open: true });
  });

  it("closes with Escape, without T3 Code hearing it", () => {
    const page = openPage();
    page.menu();
    let heard = true;
    page.one("#multiplayer-menu").hear("keydown", { key: "Escape", stopPropagation: () => (heard = false) });
    assert.equal(page.one("#multiplayer-menu").hidden, true);
    assert.equal(heard, false);
  });

  it("says where the page is before it asks for a code, so it's for the chat that was just opened", () => {
    const page = openPage();
    page.hear({ type: "ready" }); // the panel started again and knows nothing
    page.show();
    page.menu()[0]!.onclick!({});
    assert.deepEqual(page.sent.map((m) => m.type).slice(-2), ["at", "share"]);
  });

  it("leaves the word out where there's little room, and keeps clear of T3 Code's buttons", () => {
    const page = openPage();
    const [share, header] = [page.one(COLLABORATE), page.one("header")];
    assert.equal(share.classList.contains("mp-small"), false);
    header.width = 360;
    page.redraw();
    assert.equal(share.classList.contains("mp-small"), true);
    assert.equal((share as any).ariaLabel, "Collaborate");
    // The bar's own room for them ends at 800, and they begin at 0 here.
    assert.equal(share.style.marginRight, "808px");
  });

  it("is a small icon in the sidebar while there's no top bar, but not for a moment without one", () => {
    const page = openPage();
    page.one("header").remove();
    page.redraw(200);
    assert.equal(page.has(SMALL), false);
    page.redraw(1000);
    assert.equal(page.one(SMALL).parentElement, page.one('[data-slot="sidebar-footer"] ul'));
    assert.equal(page.menu(SMALL).length, 2);
    page.column.append(topBar());
    page.redraw();
    assert.equal(page.has(SMALL), false);
    page.one(COLLABORATE);
    page.column.width = 0; // T3 Code's side panel, as wide as the page
    page.redraw(1000);
    page.one(SMALL);
  });
});

describe("T3 Code's page in a shared project", () => {
  it("has Live chat under Search, and T3 Code's title and logo stay", () => {
    const page = openPage();
    page.show({ on: true, open: true, unseen: true });
    const live = page.one(LIVE);
    assert.equal(live.previousSibling!.dataset.slot, "sidebar-group");
    assert.equal(live.classList.contains("mp-unseen"), true);
    live.onclick!({});
    assert.deepEqual({ ...page.sent.at(-1) }, { type: "live", open: true });
    assert.equal(page.document.title, "Shop - T3 Code");
    assert.equal(page.html.dataset.multiplayer, "open");
    page.show({ on: true });
    assert.equal(page.html.dataset.multiplayer, "closed"); // hidden, which isn't leaving
    page.one(LIVE);
  });

  it("puts everything back once when T3 Code draws its page again", () => {
    const page = openPage();
    page.show({ on: true, open: true });
    for (let i = 0; i < 3; i++) {
      page.one("header").remove();
      page.column.append(topBar());
      page.one("[data-app-sidebar]").remove();
      page.root.append(sidebarOf());
      page.redraw();
      page.redraw();
      for (const selector of [COLLABORATE, LIVE]) page.one(selector);
    }
  });

  it("shows no text that came from the panel, and listens to nobody else", () => {
    const page = openPage();
    const all = () => page.html.all().flatMap((e) => [e.textContent, e.title, (e as any).ariaLabel ?? ""]).filter(Boolean).join("|");
    const before = all();
    const evil = "<b>Ana says hi</b>";
    page.hear({ type: "show", on: evil, open: evil, live: evil, covering: evil, project: evil, teams: evil, online: evil, unseen: evil, label: evil, title: evil, name: evil });
    assert.equal(all(), before);
    assert.equal(page.html.dataset.multiplayer, undefined);
    for (const from of [{ origin: "http://evil.example" }, { source: {} }]) {
      page.hear({ type: "show", on: true, open: true }, from);
      assert.equal(page.html.dataset.multiplayer, undefined);
    }
  });

  it("says whose panel it is, inside the panel", () => {
    assert.match(file("index.html"), /panel-only">Multiplayer, unofficial</);
    assert.doesNotMatch(file("frame.js") + file("frame.css"), /unofficial|favicon|document\.title/i);
  });
});
