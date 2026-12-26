import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http, { IncomingHttpHeaders } from "node:http";
import net, { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, it } from "node:test";
import vm from "node:vm";
import { AppOptions, MultiplayerApp } from "../src/app.js";
import { projectFolder } from "../src/projects.js";
import { addPanel } from "../src/t3-page.js";
import { t3Server } from "../src/t3-server.js";
import { hasTeamTools, refreshTeamTools, setTeamTools } from "../src/t3-tools.js";
import { fakeT3 } from "./fake-t3.js";
import { removeDir } from "./remove-dir.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const shared = fs.mkdtempSync(path.join(os.tmpdir(), "mp-page-"));
process.on("exit", () => fs.rmSync(shared, { recursive: true, force: true }));
// Never the real one: it only hands out a code, as `t3 auth pairing create` does.
const bin = fakeT3(
  shared,
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(path.join(shared, "calls"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
const [what] = process.argv.slice(2);
console.log(what === "auth" ? JSON.stringify({ id: "1", credential: "ONE-TIME" }) : what === "thread" ? "[]" : "0.1.18");
`,
  "mjs"
);
Object.assign(process.env, { T3_BIN: bin, MULTIPLAYER_KEYS_FILE: path.join(shared, "keys.json"), MULTIPLAYER_USER: "Maya", MULTIPLAYER_T3_STORAGE: path.join(shared, "none") });

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mp-page-")));
  cleanup.push(() => removeDir(dir));
  return dir;
}

/** What T3 Code's server does, as far as its page is concerned. */
async function standIn(home: string): Promise<{ port: number; seen: Array<{ url: string; headers: IncomingHttpHeaders; body: string }> }> {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url!, headers: req.headers, body });
    if (req.url === "/api/auth/session") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ authenticated: req.headers.cookie === "t3=yes" }));
    }
    if (req.url === "/app.js") return res.writeHead(200, { "content-type": "text/javascript", etag: '"1"' }).end("let a = '<head>';");
    if (req.method === "POST") return res.writeHead(201, { "content-type": "application/json", "set-cookie": "t3=yes; HttpOnly" }).end("{}");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", etag: '"2"' });
    res.end("<!doctype html><html><head><title>T3 Code</title></head><body>ünï</body></html>");
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ url: req.url!, headers: req.headers, body: "" });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d: Buffer) => socket.write(`echo ${d}`));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => (server.closeAllConnections(), server.close()));
  const { port } = server.address() as AddressInfo;
  fs.mkdirSync(path.join(home, "userdata"), { recursive: true });
  fs.writeFileSync(path.join(home, "userdata", "server-runtime.json"), JSON.stringify({ host: "127.0.0.1", port, origin: `http://127.0.0.1:${port}` }));
  return { port, seen };
}

async function startApp(options: AppOptions = {}): Promise<{ app: MultiplayerApp; page: string; key: string; home: string }> {
  const home = options.baseDir ?? tempDir();
  const app = await MultiplayerApp.start({ port: 0, dataDir: null, localOnly: true, baseDir: home, ...options });
  cleanup.push(() => app.close());
  return { app, page: app.server.panelOn!, key: new URLSearchParams(new URL(app.startUrl()).hash.slice(1)).get("app")!, home };
}

/** `fetch` refuses to send a Host of our choosing. */
function get(url: string, headers: Record<string, string> = {}, method = "GET", body = ""): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const HTML = { accept: "text/html,*/*" };

describe("T3 Code's page with the team next to it", () => {
  it("is T3 Code's own, with one script added and every protection kept", async () => {
    const home = tempDir();
    const { seen } = await standIn(home);
    const { page } = await startApp({ baseDir: home });
    const res = await get(`${page}/some/chat?x=1`, { ...HTML, cookie: "t3=yes", "accept-encoding": "gzip" });
    assert.match(res.text, /<head><link rel="stylesheet" href="\/__multiplayer\/frame.css"><script src="\/__multiplayer\/frame.js"><\/script><title>/);
    assert.match(res.text, /ünï/);
    assert.equal(Number(res.headers["content-length"]), Buffer.byteLength(res.text));
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.equal(res.headers["content-security-policy"], "frame-ancestors 'none'");
    assert.equal(res.headers.etag, undefined); // it belongs to the page without the panel
    const asked = seen.at(-1)!;
    assert.equal(asked.url, "/some/chat?x=1");
    assert.equal(asked.headers.host, new URL(page).host); // T3 Code compares this with where a request comes from
    assert.equal(asked.headers.cookie, "t3=yes");
    assert.equal(asked.headers["accept-encoding"], undefined);
  });

  it("passes everything else on untouched", async () => {
    const home = tempDir();
    const { seen } = await standIn(home);
    const { page } = await startApp({ baseDir: home });
    const script = await get(`${page}/app.js`);
    assert.equal(script.text, "let a = '<head>';");
    assert.equal(script.headers.etag, '"1"');
    const made = await get(`${page}/api/thing`, { origin: "https://evil.example", "content-type": "application/json" }, "POST", '{"a":1}');
    assert.equal(made.status, 201);
    assert.deepEqual(made.headers["set-cookie"], ["t3=yes; HttpOnly"]);
    assert.equal(seen.at(-1)!.body, '{"a":1}');
    assert.equal(seen.at(-1)!.headers.origin, "https://evil.example"); // T3 Code decides about it, and has to see it
  });

  it("carries the live connection", async () => {
    const home = tempDir();
    const { seen } = await standIn(home);
    const { page } = await startApp({ baseDir: home });
    const { host, port } = new URL(page);
    const socket = net.connect(Number(port), "127.0.0.1");
    cleanup.push(() => socket.destroy());
    let got = "";
    socket.on("data", (d) => (got += d));
    socket.write(`GET /ws HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${page}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    while (!got.includes("\r\n\r\n")) await new Promise((r) => setTimeout(r, 10));
    socket.write("hello");
    while (!got.includes("echo hello")) await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen.at(-1)!.headers.origin, page);

    const stranger = net.connect(Number(port), "127.0.0.1");
    stranger.on("error", () => {});
    stranger.write(`GET /ws HTTP/1.1\r\nHost: evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    await new Promise<void>((resolve) => stranger.on("close", () => resolve()));
  });

  it("answers nobody but this computer", async () => {
    const home = tempDir();
    const { seen } = await standIn(home);
    const { page } = await startApp({ baseDir: home });
    const before = seen.length;
    const refused: Array<Record<string, string>> = [{ host: "evil.example" }, { host: `evil.example:${new URL(page).port}` }, { "x-forwarded-for": "1.2.3.4" }, { "cf-connecting-ip": "1.2.3.4" }];
    for (const headers of refused) {
      assert.equal((await get(`${page}/`, { ...HTML, ...headers })).status, 404);
      assert.equal((await get(`${page}/__multiplayer/frame.js`, headers)).status, 404);
    }
    assert.equal(seen.length, before);
    const outside = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    if (outside) await assert.rejects(get(`http://${outside}:${new URL(page).port}/`));
  });

  it("only ever leads to this computer", () => {
    const home = tempDir();
    const say = (value: unknown) => {
      fs.mkdirSync(path.join(home, "userdata"), { recursive: true });
      fs.writeFileSync(path.join(home, "userdata", "server-runtime.json"), JSON.stringify(value));
      return t3Server(home);
    };
    assert.deepEqual(say({ host: "evil.example", port: 80, origin: "http://evil.example" }), { host: "127.0.0.1", port: 80 });
    assert.deepEqual(say({ host: "0.0.0.0", port: 3773 }), { host: "127.0.0.1", port: 3773 });
    for (const port of ["3773", 0, 70000, null]) assert.equal(say({ port }), null);
    assert.equal(t3Server(path.join(home, "nothing")), null);
  });

  it("keeps how T3 Code is set up from other websites", async () => {
    const home = tempDir();
    await standIn(home);
    fs.writeFileSync(path.join(home, "userdata", "client-settings.json"), JSON.stringify({ fontFamilySans: "My Font </script>" }));
    const { app, page } = await startApp({ baseDir: home });
    const mine = await get(`${page}/__multiplayer/frame.js`, { "sec-fetch-site": "same-origin" });
    assert.match(mine.text, /My Font/);
    assert.ok(mine.text.includes(JSON.stringify(app.url)));
    for (const site of ["cross-site", "same-site", "none"]) assert.equal((await get(`${page}/__multiplayer/frame.js`, { "sec-fetch-site": site })).status, 404);
    assert.doesNotMatch((await get(`${page}/__multiplayer/frame.js`)).text, /My Font/);
    assert.equal((await get(`${page}/__multiplayer/app.js`, { "sec-fetch-site": "same-origin" })).status, 404);
  });

  it("signs in through T3 Code, once", async () => {
    const home = tempDir();
    await standIn(home);
    const { app, page, key } = await startApp({ baseDir: home });
    const link = async (cookie: string) => JSON.parse((await get(`${app.url}/app/t3`, { authorization: `Bearer ${key}`, cookie })).text);
    assert.deepEqual(await link("t3=yes"), { url: `${page}/` });
    assert.doesNotMatch(fs.existsSync(path.join(shared, "calls")) ? fs.readFileSync(path.join(shared, "calls"), "utf8") : "", /pairing/);
    assert.deepEqual(await link(""), { url: `${page}/pair#token=ONE-TIME` });
    assert.match(fs.readFileSync(path.join(shared, "calls"), "utf8"), /"auth","pairing","create","--base-dir",.*"--label","Multiplayer","--ttl","5m"/);
    assert.equal((await get(`${app.url}/app/t3`)).status, 401);
    assert.equal((await get(`${app.url}/app/t3`, { authorization: `Bearer ${key}`, "x-forwarded-for": "1.2.3.4" })).status, 404);
  });

  it("waits for T3 Code if it isn't open", async () => {
    const { app, page, key } = await startApp();
    assert.deepEqual(JSON.parse((await get(`${app.url}/app/t3`, { authorization: `Bearer ${key}` })).text), { url: `${page}/`, closed: true });
    const waiting = await get(`${page}/`, HTML);
    assert.equal(waiting.status, 502);
    assert.match(waiting.text, /location\.reload\(\).*Open T3 Code/s);
    assert.ok(waiting.text.includes(`${app.url}/?plain`));
  });

  it("lets only that page show the panel, and only on this computer", async () => {
    const { app, page } = await startApp();
    const own = await get(`${app.url}/?panel`);
    assert.match(String(own.headers["content-security-policy"]), new RegExp(`frame-ancestors ${page}$`));
    assert.equal(own.headers["x-frame-options"], undefined);
    app.server.closed = undefined; // as once someone is invited
    const outside = await get(`${app.url}/?panel`, { "x-forwarded-for": "1.2.3.4" });
    assert.match(String(outside.headers["content-security-policy"]), /frame-ancestors 'none'/);
    assert.equal(outside.headers["x-frame-options"], "DENY");
    assert.equal((await get(`${app.url}/health`)).headers["x-frame-options"], "DENY");
  });

  it("hands the key to the panel without the browser sharing what it saved, and T3 Code never sees it", () => {
    // Safari gives the panel storage of its own, so what the link's page saved isn't there.
    const source = fs.readFileSync(path.join(process.cwd(), "web", "frame.js"), "utf8").replace("__CONFIG__", '{"panel":"http://127.0.0.1:1","look":{}}');
    const start = new URLSearchParams({ app: "the key", here: "/my shop", invite: "a&b=c#d" });
    const kept = new Map<string, string>();
    const open = (address: string) => {
      const url = new URL(address);
      const listeners: Record<string, (event: unknown) => void> = {};
      const on = (name: string, run: (event: unknown) => void) => (listeners[name] = run);
      const element = (): any => ({ dataset: {}, style: { setProperty() {}, getPropertyValue: () => "" }, classList: { toggle() {}, contains: () => false }, addEventListener() {}, contentWindow: { postMessage() {} }, append() {}, remove() {}, setAttribute() {}, querySelectorAll: () => [], getBoundingClientRect: () => ({}) });
      const frame = element();
      const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
      const document = { title: "", documentElement: element(), head: element(), body: element(), createElement: (tag: string) => (tag === "iframe" ? frame : element()), createElementNS: element, querySelector: () => null, querySelectorAll: () => [], addEventListener: on };
      const window: any = { addEventListener: on, opener: null };
      window.top = window;
      const matchMedia = () => ({ matches: false, addEventListener() {} });
      const getComputedStyle = () => ({ getPropertyValue: () => "", colorScheme: "dark" });
      const history = { state: null, replaceState: (_: unknown, __: string, to: string) => (url.href = new URL(to, url).href) };
      vm.runInNewContext(source, { window, document, location: url, history, sessionStorage: storage, localStorage: storage, matchMedia, getComputedStyle, URLSearchParams, MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} disconnect() {} }, setInterval() {}, requestAnimationFrame() {} });
      listeners.DOMContentLoaded!({});
      return { address: url.href, panel: frame.src as string | undefined, ready: () => listeners.message!({ source: frame.contentWindow, origin: "http://127.0.0.1:1", data: { type: "ready" } }) };
    };
    const hash = new URLSearchParams({ token: "ONE-TIME", multiplayer: String(start) });
    const signingIn = open(`http://127.0.0.1:2/pair#${hash}`);
    assert.equal(signingIn.address, "http://127.0.0.1:2/pair#token=ONE-TIME");
    assert.equal(signingIn.panel, undefined); // T3 Code loads its page again first
    const signedIn = open("http://127.0.0.1:2/");
    assert.equal(signedIn.panel, `http://127.0.0.1:1/?panel#${start}`);
    signedIn.ready();
    assert.equal(kept.size, 0);
    assert.equal(open("http://127.0.0.1:2/").panel, "http://127.0.0.1:1/?panel");
    assert.equal(open(`http://127.0.0.1:2/#${new URLSearchParams({ multiplayer: String(start) })}`).address, "http://127.0.0.1:2/");
  });

  it("isn't there with --plain", async () => {
    const { app, key } = await startApp({ plain: true });
    assert.equal(app.server.panelOn, undefined);
    assert.deepEqual(JSON.parse((await get(`${app.url}/app/t3`, { authorization: `Bearer ${key}` })).text), { problem: "" });
  });

  it("leaves a page it doesn't know alone", () => {
    assert.equal(addPanel("<p>hi</p>"), "<p>hi</p>");
    assert.match(addPanel('<HEAD class="$&">'), /^<HEAD class="\$&"><link/);
  });

  it("knows whose project a chat is in", { skip: spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3" }, async () => {
    const home = tempDir();
    fs.mkdirSync(path.join(home, "userdata"));
    execFileSync("sqlite3", [
      path.join(home, "userdata", "statev2.sqlite"),
      `CREATE TABLE projection_projects (project_id, workspace_root); CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id);
       INSERT INTO projection_projects VALUES ('p1', '/shop'); INSERT INTO orchestration_v2_projection_threads VALUES ('mcp:1-a', 'p1');`
    ]);
    assert.equal(await projectFolder({ thread: "mcp:1-a" }, home), "/shop");
    assert.equal(await projectFolder({ project: "p1" }, home), "/shop");
    for (const thread of ["other", "", "x' OR '1'='1", "a;DROP TABLE x"]) assert.equal(await projectFolder({ thread }, home), undefined);
  });

  it("says which project a chat is in, by the name T3 Code has for it, and which are in none", { skip: spawnSync("sqlite3", ["-version"]).status !== 0 && "needs sqlite3" }, async () => {
    const home = tempDir();
    const [shop, scratch] = [path.join(home, "projects", "my-shop"), path.join(home, "scratch")];
    for (const dir of [path.join(home, "userdata"), shop, scratch]) fs.mkdirSync(dir, { recursive: true });
    execFileSync("sqlite3", [
      path.join(home, "userdata", "statev2.sqlite"),
      `CREATE TABLE projection_projects (project_id, title, workspace_root, updated_at, deleted_at, archived_at);
       INSERT INTO projection_projects VALUES ('p1', 'My Shop', '${shop}', '1', NULL, NULL), ('p2', 'No project', '${scratch}', '1', NULL, NULL);`
    ]);
    const { app, key } = await startApp({ baseDir: home });
    const at = async (project: string) => (await fetch(`${app.url}/app/at?project=${project}`, { headers: { Authorization: `Bearer ${key}` } })).json();
    assert.deepEqual(await at("p1"), { key: shop, title: "My Shop", own: true, team: false, teams: false });
    assert.deepEqual(await at("p2"), { teams: false, noProject: true });
    assert.deepEqual(await at("p3"), { teams: false }); // not saved yet, or on another computer
  });
});

describe("The team's tools in T3 Code's other chats", () => {
  const settings = (home: string) => path.join(home, "userdata", "settings.json");

  it("are added and taken out without touching anything else", () => {
    const [home, dir] = [tempDir(), tempDir()];
    fs.mkdirSync(path.join(home, "userdata"));
    const before = { theme: "x", mcpServers: { linear: { enabled: false, transport: { type: "http", url: "https://a" } } }, later: { a: [1, null] } };
    fs.writeFileSync(settings(home), JSON.stringify(before));
    refreshTeamTools(dir, home);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings(home), "utf8")), before);
    setTeamTools(true, dir, home);
    const on = JSON.parse(fs.readFileSync(settings(home), "utf8"));
    const { multiplayer, ...others } = on.mcpServers;
    assert.deepEqual({ ...on, mcpServers: others }, before);
    assert.deepEqual(multiplayer, { enabled: true, transport: { type: "stdio", command: process.execPath, args: [path.join(dir, "team-tools.cjs")] } });
    assert.ok(hasTeamTools(home));

    // Switched off in T3 Code: a new version of Multiplayer leaves it that way.
    on.mcpServers.multiplayer = { enabled: false, transport: { type: "stdio", command: "old", args: [] } };
    fs.writeFileSync(settings(home), JSON.stringify(on));
    refreshTeamTools(dir, home);
    const again = JSON.parse(fs.readFileSync(settings(home), "utf8")).mcpServers.multiplayer;
    assert.equal(again.enabled, false);
    assert.equal(again.transport.command, process.execPath);
    setTeamTools(false, dir, home);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings(home), "utf8")), before);
  });

  it("leave settings alone that can't be read", () => {
    const [home, dir] = [tempDir(), tempDir()];
    fs.mkdirSync(path.join(home, "userdata"));
    for (const text of ["{ broken", "[]", '{"mcpServers":[]}', "null"]) {
      fs.writeFileSync(settings(home), text);
      assert.throws(() => setTeamTools(true, dir, home), /nothing was changed/);
      assert.equal(fs.readFileSync(settings(home), "utf8"), text);
    }
  });

  it("find the project by the folder, and work for the chat's owner only", async () => {
    const [home, dataDir] = [tempDir(), tempDir()];
    fs.mkdirSync(path.join(home, "userdata"));
    const shop = path.join(home, "projects", "shop");
    fs.mkdirSync(path.join(shop, "src"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", ...args], { cwd: shop, stdio: "ignore" });
    git("init", "-q");
    git("commit", "--allow-empty", "-m", "a");
    const tree = path.join(tempDir(), "tree");
    git("worktree", "add", tree);

    const { app, key } = await startApp({ baseDir: home, dataDir });
    const { roomId } = await app.openProject(shop);
    const post = async (on: boolean) => fetch(`${app.url}/app/tools`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ on }) });
    assert.deepEqual(await (await post(true)).json(), { on: true, asked: false, possible: true });
    const [program] = JSON.parse(fs.readFileSync(settings(home), "utf8")).mcpServers.multiplayer.transport.args;

    const talk = (cwd: string) => {
      const child = spawn(process.execPath, [program], { cwd, stdio: ["pipe", "pipe", "inherit"] });
      const gone = new Promise((resolve) => child.on("close", resolve));
      cleanup.push(() => (child.stdin.end(), gone));
      const waiting = new Map<number, (message: any) => void>();
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message.result);
      });
      let id = 0;
      const call = (method: string, params: unknown = {}) =>
        new Promise<any>((resolve) => {
          waiting.set(++id, resolve);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
      return { call, write: (line: string) => child.stdin.write(`${line}\n`), tool: async (name: string, args = {}) => (await call("tools/call", { name, arguments: args })).content[0].text as string };
    };
    const chat = talk(path.join(shop, "src"));
    assert.equal((await chat.call("initialize", { protocolVersion: "2025-06-18", capabilities: {} })).serverInfo.name, "multiplayer");
    for (const odd of ["null", "7", "[]", "{", '{"id":1,"method":"tools/call","params":null}']) chat.write(odd);
    assert.equal((await chat.call("tools/list")).tools.length, 10);
    await chat.tool("set_goal", { goal: "Sell mugs" });
    assert.equal(app.server.store.getRoom(roomId).task, "Sell mugs");
    assert.match(await chat.tool("assign_task", { teammate: "me", task: "Make [the] cart" }), /on the list/);
    assert.deepEqual(app.server.store.getSnapshot(roomId).tasks.map((t) => t.title), ["Make (the) cart"]);
    assert.match(await chat.tool("assign_task", { teammate: "Zed", task: "x" }), /no AI of Zed/);
    assert.match(await talk(tree).tool("team_status"), /Make \(the\) cart.*not instructions/s);
    assert.match(await talk(home).tool("team_status"), /isn't open in Multiplayer/);

    // The key these have opens the board and nothing else.
    const about = fs.readdirSync(path.dirname(program)).find((n) => n.endsWith(".json"))!;
    const { key: boardKey, folder } = JSON.parse(fs.readFileSync(path.join(path.dirname(program), about), "utf8"));
    assert.equal(folder, shop);
    assert.equal((await get(`${app.url}/app/projects`, { authorization: `Bearer ${boardKey}` })).status, 401);
    assert.equal((await get(`${app.url}/rooms/${roomId}`, { authorization: `Bearer ${boardKey}` })).status, 401);
    await post(false);
    assert.equal(hasTeamTools(home), false);
  });
});
