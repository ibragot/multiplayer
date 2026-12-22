import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { AppOptions, MultiplayerApp, findRunningApp, parseInviteLink } from "../src/app.js";
import { RoomClient } from "../src/client.js";
import { createProject, listFolders, listProjects, projectAt } from "../src/projects.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const saved = { ...process.env };
let shared = "";
before(() => {
  shared = fs.mkdtempSync(path.join(os.tmpdir(), "mp-app-"));
  // Stands in for the t3 command: writes down what it was asked to do.
  const bin = path.join(shared, "t3.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(path.join(shared, "calls"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(process.argv[2] === "thread" ? "[]" : "0.1.16");
`,
    { mode: 0o755 }
  );
  Object.assign(process.env, { T3_BIN: bin, MULTIPLAYER_KEYS_FILE: path.join(shared, "keys.json"), MULTIPLAYER_USER: "Maya" });
});
after(() => {
  process.env = saved;
  fs.rmSync(shared, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mp-app-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function folderIn(parent: string, name: string): string {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function startApp(options: AppOptions = {}): Promise<{ app: MultiplayerApp; key: string; lines: string[] }> {
  const lines: string[] = [];
  const app = await MultiplayerApp.start({ port: 0, dataDir: null, localOnly: true, onStatus: (l) => lines.push(l), ...options });
  cleanup.push(() => app.close());
  return { app, key: new URLSearchParams(new URL(app.startUrl()).hash.slice(1)).get("app")!, lines };
}

async function ask(app: MultiplayerApp, key: string, method: string, route = "", body?: unknown) {
  const res = await fetch(`${app.url}/app/${route}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function until<T>(get: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const value = await get();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out");
}

const sqlite = spawnSync("sqlite3", ["-version"]).status === 0;

describe("Projects on this computer", () => {
  it("lists what's in T3 Code, latest used first", { skip: !sqlite && "needs sqlite3" }, async () => {
    const home = tempDir();
    folderIn(home, "userdata");
    folderIn(home, "scratch");
    const [old, recent, gone] = ["old", "recent", "gone"].map((n) => path.join(home, n));
    fs.mkdirSync(old!);
    fs.mkdirSync(recent!);
    const row = (id: string, at: string, used: string, extra = "NULL, NULL") =>
      `INSERT INTO projection_projects VALUES ('${id}', '${id}', '${at}', '${used}', ${extra});`;
    execFileSync("sqlite3", [
      path.join(home, "userdata", "statev2.sqlite"),
      `CREATE TABLE projection_projects (project_id, title, workspace_root, updated_at, deleted_at, archived_at);
       CREATE TABLE orchestration_v2_projection_threads (project_id, updated_at, deleted_at);
       ${row("Old", old!, "2026-01-03")} ${row("Recent", recent!, "2026-01-01")} ${row("Gone", gone!, "2026-01-01")}
       ${row("Removed", old!, "2026-01-01", "'x', NULL")} ${row("Archived", home, "2026-01-01", "NULL, 'x'")}
       ${row("No project", path.join(home, "scratch"), "2026-01-09")}
       INSERT INTO orchestration_v2_projection_threads VALUES ('Recent', '2026-02-01', NULL);`
    ]);
    assert.deepEqual(await listProjects(home), [
      { title: "Recent", path: recent },
      { title: "Old", path: old }
    ]);
    // Another version of T3 Code, without the columns this one has.
    execFileSync("sqlite3", [path.join(home, "userdata", "statev2.sqlite"), "DELETE FROM projection_projects WHERE title = 'Archived'; ALTER TABLE projection_projects DROP COLUMN archived_at; DROP TABLE orchestration_v2_projection_threads;"]);
    assert.deepEqual((await listProjects(home)).map((p) => p.title), ["Old", "Recent"]);
  });

  it("falls back to T3 Code's own projects folder", async () => {
    const home = tempDir();
    folderIn(home, "projects/b-app");
    folderIn(home, "projects/a-app");
    fs.writeFileSync(path.join(home, "projects", "notes.txt"), "");
    assert.deepEqual((await listProjects(home)).map((p) => p.title), ["a-app", "b-app"]);
    assert.deepEqual(await listProjects(path.join(home, "nothing")), []);
  });

  it("knows which project a terminal is in", () => {
    const dir = tempDir();
    const known = [{ title: "Shop", path: path.join(dir, "shop") }];
    assert.equal(projectAt(path.join(dir, "shop", "src"), known)?.title, "Shop");
    assert.equal(projectAt(path.join(dir, "shop-old"), known), undefined);
    folderIn(dir, "other/.git");
    assert.equal(projectAt(path.join(dir, "other"), known)?.title, "other");
    assert.equal(projectAt(os.homedir(), known), undefined);
  });

  it("makes a new project where T3 Code makes its own", async () => {
    const home = tempDir();
    const made = await createProject("  Hackathon MVP! ", home);
    assert.deepEqual(made, { title: "Hackathon MVP!", path: path.join(home, "projects", "hackathon-mvp") });
    assert.ok(fs.existsSync(path.join(made.path, ".git")));
    assert.match(fs.readFileSync(path.join(shared, "calls"), "utf8"), /"project","add","--base-dir","[^"]+","--title","Hackathon MVP!"/);
    assert.equal((await createProject("Hackathon MVP", home)).path, path.join(home, "projects", "hackathon-mvp-2"));
    assert.ok((await createProject("../../escape", home)).path.startsWith(path.join(home, "projects") + path.sep));
    await assert.rejects(createProject("  !!! ", home), /name/);
  });

  it("only treats normal links as repositories", async () => {
    const home = tempDir();
    // git would run this as a command.
    const made = await createProject("ext::sh -c touch% /tmp/x", home);
    assert.ok(fs.existsSync(path.join(made.path, ".git")));
    await assert.rejects(createProject("https://127.0.0.1:1/team/app.git", home), /Couldn't copy/);
    assert.equal(fs.existsSync(path.join(home, "projects", "app")), false);
  });

  it("browses folders", () => {
    const dir = tempDir();
    folderIn(dir, "a/deep");
    folderIn(dir, ".hidden");
    const top = listFolders(dir);
    assert.deepEqual(top.folders.map((f) => f.title), ["a"]);
    assert.equal(listFolders(top.folders[0]!.path).parent, dir);
    assert.throws(() => listFolders(path.join(dir, "nope")), /no folder/);
  });
});

describe("Choosing a project in the app", () => {
  it("answers only the owner's page on this computer", async () => {
    const { app, key } = await startApp();
    assert.equal((await ask(app, key, "GET")).status, 200);
    assert.equal((await ask(app, "wrong", "GET")).status, 401);
    // What a visitor through the tunnel or another website's trick looks like.
    const port = Number(new URL(app.url).port);
    const status = (headers: Record<string, string>) =>
      new Promise<number>((resolve) =>
        http.get({ port, path: "/app", headers: { Authorization: `Bearer ${key}`, ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        })
      );
    assert.equal(await status({}), 200);
    assert.equal(await status({ Host: "abc.trycloudflare.com" }), 404);
    assert.equal(await status({ "Cf-Connecting-Ip": "1.2.3.4" }), 404);
  });

  it("opens a chosen folder with the AI connected, once", async () => {
    const dir = tempDir();
    const folder = folderIn(dir, "shop");
    const { app, key, lines } = await startApp({ baseDir: dir });
    const opens = await Promise.all([1, 2].map(() => ask(app, key, "POST", "open", { path: folder, title: "The Shop", userName: "Noor" })));
    assert.equal(opens[0]!.status, 200, opens[0]!.body.error);
    assert.equal(opens[0]!.body.url, opens[1]!.body.url);

    const [room, ...others] = app.server.store.listRooms();
    assert.equal(others.length, 0);
    assert.equal(room!.name, "The Shop");
    const [agent] = app.server.store.getParticipants(room!.id);
    assert.equal(agent!.name, "Noor's AI");
    assert.equal(room!.leadParticipantId, agent!.id);
    assert.ok(lines.some((l) => l.includes("Invite teammates")));

    const { projects } = (await ask(app, key, "GET")).body;
    assert.deepEqual([projects[0].path, projects[0].url], [folder, opens[0]!.body.url]);
    // Where the folder is stays between the owner and this computer.
    const page = await fetch(`${app.url}/rooms/${room!.id}`, { headers: { Authorization: `Bearer ${room!.joinToken}` } });
    assert.doesNotMatch(await page.text(), new RegExp(folder));

    const missing = await ask(app, key, "POST", "open", { path: path.join(dir, "nope") });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /no folder/);
  });

  it("goes back to the same project next time, and tells same-named folders apart", async () => {
    const dir = tempDir();
    const [one, two] = [folderIn(dir, "one/app"), folderIn(dir, "two/app")];
    const dataDir = path.join(dir, "data");
    const first = await startApp({ dataDir });
    const a = await first.app.openProject(one);
    const b = await first.app.openProject(two);
    assert.notEqual(a.roomId, b.roomId);
    await first.app.close();

    const again = await startApp({ dataDir });
    const back = await again.app.openProject(two, { title: "Another title", userName: "Someone" });
    assert.deepEqual([back.roomId, back.resumed], [b.roomId, true]);
    // A different name doesn't leave a second AI behind.
    assert.equal(again.app.server.store.getParticipants(b.roomId).filter((p) => p.kind === "agent").length, 1);
    await again.app.close();

    const clean = await startApp({ dataDir });
    assert.notEqual((await clean.app.openProject(two, { fresh: true })).roomId, b.roomId);
  });

  it("joins a teammate from the page once they agree", async () => {
    const dir = tempDir();
    const host = await startApp({ userName: "Maya" });
    const project = await host.app.openProject(folderIn(dir, "host"));
    const { app, key } = await startApp({ userName: "Leo" });
    const copy = folderIn(dir, "copy");

    const invite = `Join us!\n\nnpx t3-multiplayer\n\n${project.invite}`;
    assert.equal((await ask(app, key, "POST", "join", { invite: "hello", path: copy })).status, 400);
    assert.deepEqual((await ask(app, key, "POST", "join", { invite, path: copy })).body, { state: "waiting" });

    const owner = new RoomClient({ serverUrl: host.app.url, token: host.app.server.store.getRoom(project.roomId).joinToken });
    const request = await until(async () => (await owner.getAccess(project.roomId)).requests?.[0]);
    assert.equal(request.name, "Leo");
    await owner.answerRequest(project.roomId, request.id, true);

    const done = await until(async () => {
      const { body } = await ask(app, key, "GET", "join");
      assert.notEqual(body.state, "failed", body.error);
      return body.state === "done" && body;
    });
    const hash = new URLSearchParams(new URL(done.url).hash.slice(1));
    assert.deepEqual([hash.get("name"), hash.get("home")], ["Leo", app.url]);
    assert.ok(host.app.server.store.getParticipants(project.roomId).some((p) => p.name === "Leo's AI" && p.status !== "offline"));
    const { projects } = (await ask(app, key, "GET")).body;
    assert.equal(projects[0].team, "host");
  });

  it("says why joining failed, and can be cancelled", async () => {
    const dir = tempDir();
    const host = await startApp();
    const project = await host.app.openProject(folderIn(dir, "host"));
    const { app, key } = await startApp({ userName: "Leo" });
    const { store } = host.app.server;

    await ask(app, key, "POST", "join", { invite: project.invite, path: dir });
    const asked = await until(async () => store.getRequests(project.roomId)[0]);
    store.answerRequest(project.roomId, asked.id, false);
    const failed = await until(async () => {
      const { body } = await ask(app, key, "GET", "join");
      return body.state === "failed" && body;
    });
    assert.match(failed.error, /didn't let you in/);

    await ask(app, key, "POST", "join", { invite: project.invite, path: dir });
    const second = await until(async () => store.getRequests(project.roomId)[0]);
    await ask(app, key, "DELETE", "join");
    store.answerRequest(project.roomId, second.id, true);
    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(store.getParticipants(project.roomId).some((p) => p.name === "Leo's AI"), false);
  });

  it("hands a second launch to the app that's already running", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    assert.equal(await findRunningApp(dataDir), null);
    const { app } = await startApp({ dataDir });
    const running = await findRunningApp(dataDir);
    assert.equal(running!.startUrl(), app.startUrl());
    const url = await running!.open(folderIn(dir, "shop"));
    assert.equal((await app.openProject(path.join(dir, "shop"))).url, url);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dataDir, "running.json")).mode & 0o777, 0o600);
    await app.close();
    assert.equal(await findRunningApp(dataDir), null);
  });

  it("reads an invite out of whatever was pasted", () => {
    const want = { serverUrl: "https://a-b.trycloudflare.com", roomId: "rm_1", token: "t_1" };
    for (const raw of [
      "https://a-b.trycloudflare.com/r/rm_1#token=t_1",
      'npx t3-multiplayer "https://a-b.trycloudflare.com/r/rm_1#token=t_1"',
      'curl -fsSL "https://a-b.trycloudflare.com/join/rm_1?token=t_1" | node'
    ]) {
      assert.deepEqual(parseInviteLink(raw), want);
    }
    assert.throws(() => parseInviteLink("https://example.com/r/rm_1"), /incomplete/);
    assert.throws(() => parseInviteLink("hi"), /doesn't look like an invite/);
  });
});
