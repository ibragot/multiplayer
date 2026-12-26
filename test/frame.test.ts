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
const chats = (settled = true) =>
  el("ul", {}, el("li", { "data-thread-item": "a" }), ...(settled ? [el("li", { "data-testid": "sidebar-settled-header" }), el("li", { "data-testid": "sidebar-settled-placeholder" })] : []));
const sidebarOf = (list: FakeElement) =>
  el(
    "div",
    { "data-app-sidebar": "" },
    el("div", {}, el("div", { "data-slot": "sidebar-group" })),
    el("div", {}, el("div", { "data-slot": "scroll-area-viewport" }, el("div", { "data-slot": "sidebar-group" }, list))),
    el("div", { "data-slot": "sidebar-footer" })
  );

function openPage() {
  const html = el("html");
  const [head, body] = [el("head"), el("body")];
  const column = el("div", { "data-chat-column": "true" }, topBar());
  const list = chats();
  const sidebar = sidebarOf(list);
  body.append(el("div", { "data-root": "" }, sidebar, column));
  html.append(head, body);

  const listeners: Record<string, (event: unknown) => void> = {};
  const on = (name: string, run: (event: unknown) => void) => (listeners[name] ??= run);
  const redrawn: Array<() => void> = [];
  const sent: any[] = [];
  let now = 1_000_000;
  const document = {
    title: "",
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
  const window: any = { addEventListener: on, opener: null };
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
  listeners.DOMContentLoaded!({});
  const frame = html.querySelector("#multiplayer")!;
  const hear = (data: unknown, from: { source?: unknown; origin?: string } = {}) => listeners.message!({ source: frame.contentWindow, origin: PANEL, data, ...from });
  hear({ type: "ready" });
  sent.length = 0;
  return {
    html,
    column,
    sidebar,
    list,
    sent,
    hear,
    team: (data: object) => hear({ type: "team", what: "own", project: true, live: false, online: true, unseen: false, ...data }),
    /** T3 Code changed something on its page. */
    redraw: (after = 0) => {
      now += after;
      for (const run of redrawn) run();
    },
    one: (selector: string) => {
      const found = html.querySelectorAll(selector);
      assert.equal(found.length, 1, `${selector} is there ${found.length} times`);
      return found[0]!;
    }
  };
}
type Page = ReturnType<typeof openPage>;

const COLLABORATE = "#multiplayer-collaborate";
const JOIN = "#multiplayer-join";
/** What the page's styles go by to show Collaborate in the sidebar after all. */
const inSidebarInstead = (page: Page) => page.one("#multiplayer-team").classList.contains("mp-no-bar");

describe("Multiplayer's buttons on T3 Code's page", () => {
  it("puts Collaborate after the project's name in the top bar, for the project that's open", () => {
    const page = openPage();
    const share = page.one(COLLABORATE);
    assert.equal(share.previousSibling, page.one("header nav"));
    assert.equal(share.hidden, true); // nothing is known about a project yet
    page.team({});
    assert.equal(share.hidden, false);
    page.team({ what: "shared" }); // to add more people
    assert.equal(share.hidden, false);
    page.team({ what: "shared", project: false }); // a chat without a project, next to a shared one in the panel
    assert.equal(share.hidden, true);
    share.onclick!({});
    assert.deepEqual({ ...page.sent.at(-1) }, { type: "collaborate", folder: undefined, title: undefined });
  });

  it("says where the page is before it asks for a code, so it's for the chat that was just opened", () => {
    const page = openPage();
    page.hear({ type: "ready" }); // the panel started again and knows nothing
    page.one(COLLABORATE).onclick!({});
    assert.deepEqual(page.sent.map((m) => m.type).slice(-2), ["at", "collaborate"]);
  });

  it("leaves the word out where there's little room, and keeps clear of T3 Code's buttons", () => {
    const page = openPage();
    const [share, header] = [page.one(COLLABORATE), page.one("header")];
    assert.equal(share.classList.contains("mp-small"), false);
    header.width = 360;
    page.redraw();
    assert.equal(share.classList.contains("mp-small"), true);
    assert.equal(share.attributes["aria-label"] ?? (share as any).ariaLabel, "Collaborate");
    // The bar's own room for them ends at 800, and they begin at 0 here.
    assert.equal(share.style.marginRight, "808px");
  });

  it("falls back to the sidebar while there's no top bar, but not for a moment without one", () => {
    const page = openPage();
    page.team({});
    page.one("header").remove();
    page.redraw(200);
    assert.equal(inSidebarInstead(page), false);
    page.redraw(1000);
    assert.equal(inSidebarInstead(page), true);
    page.column.append(topBar());
    page.redraw();
    assert.equal(inSidebarInstead(page), false);
    page.one(COLLABORATE);
    page.column.width = 0; // T3 Code's side panel, as wide as the page
    page.redraw(1000);
    assert.equal(inSidebarInstead(page), true);
  });

  it("keeps Live chat right under Search and Join with a code right above Settled, whatever is shared", () => {
    const page = openPage();
    for (const what of ["none", "own", "shared"]) {
      page.team({ what });
      page.redraw();
      const team = page.one("#multiplayer-team");
      assert.equal(team.dataset.what, what);
      assert.equal(team.previousSibling!.dataset.slot, "sidebar-group");
      assert.equal(page.one(JOIN).nextSibling, page.one('[data-testid="sidebar-settled-header"]'));
      assert.equal(page.one(JOIN).hidden, false);
    }
    page.one(JOIN).onclick!({});
    assert.equal(page.sent.at(-1).type, "join");
  });

  it("keeps Join with a code while T3 Code has no Settled row, such as in a search", () => {
    const page = openPage();
    const place = page.list.parent!;
    page.list.remove();
    place.append(chats(false));
    page.redraw();
    assert.equal(page.one(JOIN).nextSibling, page.one('[data-slot="sidebar-footer"]'));
    place.children[0]!.remove();
    place.append(chats());
    page.redraw();
    assert.equal(page.one(JOIN).nextSibling, page.one('[data-testid="sidebar-settled-header"]'));
  });

  it("puts everything back once when T3 Code draws its page again", () => {
    const page = openPage();
    page.team({ what: "shared" });
    for (let i = 0; i < 3; i++) {
      page.html.querySelector("header")!.remove();
      page.column.append(topBar());
      const place = page.html.querySelector("[data-app-sidebar]")!.parent!;
      page.html.querySelector("[data-app-sidebar]")!.remove();
      place.append(sidebarOf(chats()));
      page.redraw();
      page.redraw();
      for (const selector of [COLLABORATE, JOIN, "#multiplayer-team"]) page.one(selector);
    }
    assert.equal(page.one(COLLABORATE).hidden, false);
    assert.equal(page.one("#multiplayer-team").dataset.what, "shared");
  });

  it("keeps the button on each project while T3 Code groups chats by project", () => {
    const page = openPage();
    const folder = (key: string) => el("li", { "data-testid": "sidebar-project-folder" }, el("button", { "data-project-folder": key }, Object.assign(el("span"), { textContent: "Shop" })));
    page.list.append(folder("mac:/shop"), folder("mac:/bills"));
    page.redraw();
    page.redraw();
    const buttons = page.html.querySelectorAll(".mp-folder");
    assert.equal(buttons.length, 2);
    buttons[0]!.onclick!({ stopPropagation() {} });
    assert.deepEqual({ ...page.sent.at(-1) }, { type: "collaborate", folder: "mac:/shop", title: "Shop" });
  });

  it("shows no text that came from the panel, and listens to nobody else", () => {
    const page = openPage();
    const words = () => page.html.all().flatMap((e) => [e.textContent, e.title, (e as any).ariaLabel ?? ""]).filter(Boolean).join("|");
    const before = words();
    const evil = "<b>Ana says hi</b>";
    page.hear({ type: "team", what: evil, project: evil, live: evil, online: evil, unseen: evil, label: evil, title: evil, name: evil });
    assert.equal(words(), before);
    assert.equal(page.one("#multiplayer-team").dataset.what, "none");
    assert.equal(page.one(COLLABORATE).hidden, true);
    for (const from of [{ origin: "http://evil.example" }, { source: {} }]) {
      page.hear({ type: "team", what: "shared", project: true }, from);
      assert.equal(page.one(COLLABORATE).hidden, true);
    }
  });

  it("says in the Collaborate window where Live chat will be", () => {
    assert.match(file("index.html"), /<span id="invite-live" hidden> Live chat will appear in your sidebar\.<\/span>/);
  });
});
