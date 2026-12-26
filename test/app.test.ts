import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import { AppOptions, MultiplayerApp, findRunningApp, parseInviteLink } from "../src/app.js";
import { RoomClient } from "../src/client.js";
import { copyOf, createProject, listFolders, listProjects, projectAt, repositoryName, repositoryOf } from "../src/projects.js";
import { startTunnel } from "../src/tunnel.js";
import { fakeT3 } from "./fake-t3.js";
import { removeDir } from "./remove-dir.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const shared = fs.mkdtempSync(path.join(os.tmpdir(), "mp-app-"));
process.on("exit", () => fs.rmSync(shared, { recursive: true, force: true }));
// Stands in for the t3 command: writes down what it was asked to do. Set up before anything
// else rather than in a hook, so no test can ever reach the real one.
const bin = fakeT3(
  shared,
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(path.join(shared, "calls"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(process.argv[2] === "thread" ? "[]" : "0.1.16");
`,
  "mjs"
);
Object.assign(process.env, { T3_BIN: bin, T3CODE_HOME: path.join(shared, "t3"), MULTIPLAYER_KEYS_FILE: path.join(shared, "keys.json"), MULTIPLAYER_USER: "Maya" });

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mp-app-")));
  cleanup.push(() => removeDir(dir));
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

/** A repository that git finds under its GitHub address without going there. Returns its owner's copy. */
function onGitHub(dir: string, name: string): string {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Maya", "-c", "user.email=maya@example.com", ...args], { cwd, stdio: "pipe" });
  const bare = folderIn(dir, `github/${name}.git`);
  git(bare, "init", "-q", "--bare", "-b", "main");
  const settings = path.join(dir, "gitconfig");
  const base = `${pathToFileURL(path.join(dir, "github")).href}/`;
  fs.writeFileSync(settings, `[url "${base}"]\n\tinsteadOf = https://github.com/\n\tinsteadOf = git@github.com:\n[protocol "file"]\n\tallow = always\n`);
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = settings;
  cleanup.push(() => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  });
  const own = folderIn(dir, "own");
  git(own, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(own, "hello.txt"), "hi\n");
  git(own, "add", ".");
  git(own, "commit", "-qm", "Start");
  git(own, "remote", "add", "origin", `https://github.com/${name}.git`);
  git(own, "push", "-q", "origin", "main");
  return own;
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

  it("tells teammates where the code is, and nothing else from the address", async () => {
    for (const url of ["https://github.com/you/app.git", "https://you:ghp_secret@github.com/you/app", "git@github.com:you/app.git", "ssh://git@github.com/you/app.git/", "github.com/you/app"]) {
      assert.equal(repositoryName(url), "github.com/you/app", url);
    }
    assert.equal(repositoryName("https://gitlab.com/team/web/app.git"), "gitlab.com/team/web/app");
    for (const url of ["https://github.com/you", "https://github.com/../app", "https://github.com/-u/app", "https://github.com.evil.com/you/app", "https://evil.com/github.com/you/app", "/srv/app.git", "ext::sh -c x", "https://127.0.0.1/you/app", "github.com/you/app --upload-pack=x"]) {
      assert.equal(repositoryName(url), undefined, url);
    }
    const dir = tempDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    assert.equal(await repositoryOf(dir), undefined);
    execFileSync("git", ["remote", "add", "origin", "https://t0ken@github.com/you/app.git"], { cwd: dir });
    assert.equal(await repositoryOf(dir), "github.com/you/app");
    assert.equal(await repositoryOf(folderIn(dir, "part")), undefined, "a part of a repository isn't all of it");
  });

  it("uses the copy someone has only if there's nothing of theirs in it", async () => {
    const dir = tempDir();
    onGitHub(dir, "you/app");
    const home = path.join(dir, "home");
    const first = await copyOf("github.com/you/app", home);
    assert.deepEqual(first, { title: "app", path: path.join(home, "projects", "app") });
    assert.equal(fs.readFileSync(path.join(first.path, "hello.txt"), "utf8").trim(), "hi"); // git on Windows changes the line ending
    assert.equal((await copyOf("github.com/You/App", home)).path, first.path);
    assert.equal((await copyOf("github.com/you/app", home, (at) => at === first.path)).path, path.join(home, "projects", "app-2"));
    fs.writeFileSync(path.join(first.path, "private.txt"), "not for the team");
    fs.writeFileSync(path.join(home, "projects", "app-2", "hello.txt"), "changed");
    assert.equal((await copyOf("github.com/you/app", home)).path, path.join(home, "projects", "app-3"));
    await assert.rejects(copyOf("github.com/you/other", home), /Couldn't get github.com\/you\/other.*invitation/);
    assert.equal(fs.existsSync(path.join(home, "projects", "other")), false);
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
    const { app, key } = await startApp({ baseDir: dir, userName: "Noor" });
    const opens = await Promise.all([1, 2].map(() => ask(app, key, "POST", "open", { key: folder, title: "The Shop" })));
    assert.equal(opens[0]!.status, 200, opens[0]!.body.error);
    assert.deepEqual(opens[0]!.body, opens[1]!.body);

    const [room, ...others] = app.server.store.listRooms();
    assert.equal(others.length, 0);
    assert.equal(room!.name, "The Shop");
    assert.deepEqual(opens[0]!.body, { key: folder, roomId: room!.id, token: room!.joinToken, userName: "Noor" });
    const [agent] = app.server.store.getParticipants(room!.id);
    assert.equal(agent!.name, "Noor's AI");
    assert.equal(room!.leadParticipantId, agent!.id);

    const { projects } = (await ask(app, key, "GET", "projects")).body;
    assert.deepEqual([projects[0].key, projects[0].status, projects[0].roomId], [folder, "online", room!.id]);
    // Where the folder is stays between the owner and this computer.
    const page = await fetch(`${app.url}/rooms/${room!.id}`, { headers: { Authorization: `Bearer ${room!.joinToken}` } });
    assert.doesNotMatch(await page.text(), new RegExp(folder));

    const missing = await ask(app, key, "POST", "open", { key: path.join(dir, "nope") });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /no folder/);
  });

  it("can't be reached by others until someone is invited, and stays reachable after", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    const first = await startApp({ dataDir });
    const { roomId } = await first.app.openProject(folderIn(dir, "shop"));
    assert.equal(first.app.server.shareUrl, undefined);
    const { body } = await ask(first.app, first.key, "POST", "invite", { roomId });
    assert.equal(new URL(body.url).origin, first.app.server.shareUrl);
    assert.equal(parseInviteLink(body.url).roomId, roomId);
    await first.app.close();

    const again = await startApp({ dataDir });
    await again.app.openProject(folderIn(dir, "other"));
    assert.equal(again.app.server.shareUrl, undefined);
    await again.app.openProject(path.join(dir, "shop"));
    await until(async () => again.app.server.shareUrl);
  });

  it("gets the link that works from anywhere ahead of time, and offers the Wi-Fi meanwhile", async () => {
    let ready = (_url: string | null) => {};
    let asked = 0;
    const startTunnel = () => {
      asked++;
      return { ready: new Promise<string | null>((resolve) => (ready = resolve)), close: async () => {} };
    };
    const { app, key } = await startApp({ localOnly: false, startTunnel });
    app.prepareInvites();
    const { roomId } = await app.openProject(folderIn(tempDir(), "shop"));
    const fromOutside = async (path: string) => (await fetch(`${app.url}${path}`, { headers: { "cf-connecting-ip": "203.0.113.7" } })).status;

    // The way in exists before anyone is invited, but leads nowhere.
    for (const path of ["/", "/health", "/app/projects", `/rooms/${roomId}`]) assert.equal(await fromOutside(path), 404);
    assert.equal((await fetch(`${app.url}/health`)).status, 200);
    assert.equal(app.server.shareUrl, undefined);

    const invite = async (wifi?: boolean) => (await ask(app, key, "POST", "invite", { roomId, wifi })).body;
    assert.deepEqual(await invite(), { url: "", code: "", reach: null, soon: true });
    assert.equal(await fromOutside("/health"), 200);
    const nearby = await invite(true);
    assert.equal(nearby.soon, true);
    assert.notEqual(nearby.reach, "anywhere");
    assert.equal(parseInviteLink(nearby.url).roomId, roomId);

    ready("https://some-words-here.trycloudflare.com");
    await until(async () => app.server.shareUrl === "https://some-words-here.trycloudflare.com");
    const best = await invite();
    assert.equal(best.reach, "anywhere");
    assert.equal(best.soon, undefined);
    assert.equal(new URL(best.url).origin, "https://some-words-here.trycloudflare.com");
    assert.equal(asked, 1);
  });

  it("falls back to the Wi-Fi when Cloudflare gives no link", async () => {
    const { app } = await startApp({ localOnly: false, startTunnel: () => ({ ready: Promise.resolve(null), close: async () => {} }) });
    app.prepareInvites();
    const { roomId } = await app.openProject(folderIn(tempDir(), "shop"));
    const { url, reach, soon, failed } = await app.invite(roomId);
    assert.ok(url);
    assert.notEqual(reach, "anywhere");
    assert.deepEqual([soon, failed], [undefined, true]);
  });

  it("shows cloudflared's address only once it can be opened", { skip: process.platform === "win32" && "uses a shell script" }, async () => {
    const dir = tempDir();
    const fake = path.join(dir, "cloudflared");
    fs.writeFileSync(fake, "#!/bin/sh\necho 'asking https://api.trycloudflare.com/tunnel' >&2\necho 'https://quick-' >&2\necho 'at https://two-words.trycloudflare.com' >&2\nexec sleep 60\n", { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${before}`;
    try {
      const tries: string[] = [];
      const tunnel = startTunnel("http://127.0.0.1:1", { pollMs: 5, isOpen: async (host) => ![1, 3].includes(tries.push(host)) })!;
      assert.equal(await tunnel.ready, "https://two-words.trycloudflare.com");
      assert.deepEqual(tries, Array(8).fill("two-words.trycloudflare.com"));
      await tunnel.close();

      const stopped = startTunnel("http://127.0.0.1:1", { pollMs: 5, isOpen: async () => false })!;
      setTimeout(() => void stopped.close(), 100);
      assert.equal(await stopped.ready, null);
    } finally {
      process.env.PATH = before;
    }
  });

  it("goes back to the same project next time, and tells same-named folders apart", async () => {
    const dir = tempDir();
    const [one, two] = [folderIn(dir, "one/app"), folderIn(dir, "two/app")];
    const dataDir = path.join(dir, "data");
    const first = await startApp({ dataDir });
    const a = await first.app.openProject(one);
    await ask(first.app, first.key, "POST", "open", { key: one });
    const b = (await ask(first.app, first.key, "POST", "open", { key: two })).body;
    assert.notEqual(a.roomId, b.roomId);
    assert.equal((await ask(first.app, first.key, "POST", "name", { userName: " Someone " })).body.userName, "Someone");
    assert.equal((await ask(first.app, first.key, "POST", "name", { userName: " " })).status, 400);
    await first.app.close();

    const again = await startApp({ dataDir });
    assert.equal(again.key, first.key); // so tabs left open keep working
    assert.notEqual(again.key, (await startApp()).key);
    const list = (await ask(again.app, again.key, "GET")).body;
    assert.equal(list.userName, "Someone");
    // Latest opened first, which is the one the page opens on.
    assert.deepEqual(list.projects.slice(0, 2).map((p: any) => [p.key, p.roomId, p.status]), [[two, b.roomId, undefined], [one, a.roomId, undefined]]);
    const back = await again.app.openProject(two, { title: "Another title" });
    assert.deepEqual([back.roomId, back.resumed, back.userName], [b.roomId, true, "Someone"]);
    // A different name doesn't leave a second AI behind.
    const agents = again.app.server.store.getParticipants(b.roomId).filter((p) => p.kind === "agent");
    assert.deepEqual(agents.map((p) => p.ownerName), ["Someone"]);
    await again.app.close();

    const clean = await startApp({ dataDir });
    const fresh = await clean.app.openProject(two, { fresh: true });
    assert.notEqual(fresh.roomId, b.roomId);
    await clean.app.close();
    assert.equal((await (await startApp({ dataDir })).app.openProject(two)).roomId, fresh.roomId);
  });

  it("joins a teammate and works with their project from its own page", async () => {
    const dir = tempDir();
    const host = await startApp({ userName: "Maya" });
    const project = await host.app.openProject(folderIn(dir, "host"));
    const dataDir = path.join(dir, "leo");
    const { app, key } = await startApp({ userName: "Leo", dataDir });
    const copy = path.dirname(folderIn(dir, "copy/.git"));

    const link = (await host.app.invite(project.roomId)).url;
    const invite = `Join us!\n\nnpx t3-multiplayer\n\n${link}`;
    assert.equal((await ask(app, key, "POST", "join", { invite: "hello", path: copy })).status, 400);
    assert.deepEqual((await ask(app, key, "POST", "join", { invite, path: copy })).body, { state: "waiting" });

    const owner = new RoomClient({ serverUrl: host.app.url, token: project.token });
    const request = await until(async () => (await owner.getAccess(project.roomId)).requests?.[0]);
    assert.equal(request.name, "Leo");
    assert.equal((await ask(host.app, host.key, "GET", "projects")).body.projects.find((p: any) => p.key === project.key).requests, 1);
    await owner.answerRequest(project.roomId, request.id, true);

    const { project: joined } = await until(async () => {
      const { body } = await ask(app, key, "GET", "join");
      assert.notEqual(body.state, "failed", body.error);
      return body.state === "done" && body;
    });
    assert.deepEqual([joined.key, joined.roomId, joined.userName], [project.roomId, project.roomId, "Leo"]);
    assert.ok(host.app.server.store.getParticipants(project.roomId).some((p) => p.name === "Leo's AI" && p.status !== "offline"));

    // Leo's own address answers for Maya's project, with Leo's key and no more than that key allows.
    const leo = new RoomClient({ serverUrl: app.url, token: joined.token });
    assert.equal((await leo.getAccess(project.roomId)).role, "member");
    const { participant } = await leo.joinRoom(project.roomId, { name: "Leo", kind: "human" });
    assert.equal(host.app.server.store.getParticipant(project.roomId, participant.id)?.name, "Leo");
    const events: string[] = [];
    const sub = leo.subscribe(project.roomId, (e) => events.push(e.type));
    cleanup.push(() => sub.close());
    await sub.ready;
    await leo.createTask(project.roomId, { assignedById: participant.id, title: "Write tests" });
    await until(async () => events.includes("task.created"));
    await assert.rejects(leo.resetLinks(project.roomId), /403|owner|host/i);
    const nobody = new RoomClient({ serverUrl: app.url, token: "nope" });
    await assert.rejects(nobody.getSnapshot(project.roomId));

    // Next time it's in the list and opens without asking again.
    await app.close();
    const again = await startApp({ userName: "Leo", dataDir });
    // Started from that folder, it's the team that opens, not the folder by itself.
    const at = async () => (await ask(again.app, again.key, "GET", `?here=${encodeURIComponent(copy)}`)).body.here;
    assert.equal(await at(), project.roomId);
    const row = (await ask(again.app, again.key, "GET", "projects")).body.projects[0];
    assert.deepEqual([row.title, row.team, row.roomId], ["host", true, project.roomId]);
    // Two pages can ask for it at once, but its AI connects only once.
    for (const reopened of await Promise.all([1, 2].map(() => ask(again.app, again.key, "POST", "open", { key: row.key })))) {
      assert.equal(reopened.body.token, joined.token, reopened.body.error);
    }
    await ask(again.app, again.key, "POST", "open", { key: copy });
    assert.equal(await at(), project.roomId, "also when it was used by itself since");
    await ask(again.app, again.key, "POST", "leave", { key: project.roomId });
    assert.equal((await ask(again.app, again.key, "GET", "projects")).body.projects.some((p: any) => p.team), false);
  });

  it("needs only the code: the project comes along once the host says yes", async () => {
    const dir = tempDir();
    const folder = onGitHub(dir, "maya/shop");
    const host = await startApp({ userName: "Maya" });
    const project = await host.app.openProject(folder);
    const { code, repository } = await host.app.invite(project.roomId);
    assert.equal(repository, "github.com/maya/shop");
    const { store } = host.app.server;
    const { app, key } = await startApp({ userName: "Leo", baseDir: path.join(dir, "leo") });

    await ask(app, key, "POST", "join", { invite: code });
    const request = await until(async () => store.getRequests(project.roomId)[0]);
    // Whoever only has the code doesn't hear where it is.
    const outside = new RoomClient({ serverUrl: host.app.url, token: parseInviteLink(code).token });
    assert.equal((await outside.getAccess(project.roomId)).repository, undefined);
    assert.equal(fs.existsSync(path.join(dir, "leo", "projects")), false);
    store.answerRequest(project.roomId, request.id, true);

    const done = async () => {
      const { body } = await ask(app, key, "GET", "join");
      return !["waiting", "copying"].includes(body.state) && body;
    };
    const joined = await until(done);
    assert.equal(joined.state, "done", joined.error);
    assert.ok(fs.existsSync(path.join(dir, "leo", "projects", "shop", "hello.txt")));
    assert.ok(store.getParticipants(project.roomId).some((p) => p.name === "Leo's AI" && p.status !== "offline"));
  });

  it("asks for a copy only when the project can't be had, without asking the host twice", async () => {
    const dir = tempDir();
    const host = await startApp({ userName: "Maya" });
    const project = await host.app.openProject(folderIn(dir, "host"));
    const { code, repository } = await host.app.invite(project.roomId);
    assert.equal(repository, undefined);
    const { store } = host.app.server;
    const { app, key } = await startApp({ userName: "Leo", baseDir: path.join(dir, "leo") });
    await ask(app, key, "POST", "join", { invite: code });
    const request = await until(async () => store.getRequests(project.roomId)[0]);
    store.answerRequest(project.roomId, request.id, true);
    const state = async (wanted: string) =>
      until(async () => {
        const { body } = await ask(app, key, "GET", "join");
        assert.notEqual(body.state, "failed", body.error);
        return body.state === wanted && body;
      });
    assert.match((await state("copy")).error, /isn't on GitHub/);
    await ask(app, key, "POST", "join", { invite: code, path: folderIn(dir, "copy") });
    assert.equal((await state("done")).project.roomId, project.roomId);
    assert.equal(store.getRequests(project.roomId).length, 0);
  });

  it("says so when the teammate's computer is gone", async () => {
    const { app } = await startApp();
    app.server.elsewhere = () => "http://127.0.0.1:1";
    const res = await fetch(`${app.url}/rooms/rm_x`, { headers: { Authorization: "Bearer x" } });
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as any).error, /teammate's computer/);
    // Only for the page on this computer.
    const port = Number(new URL(app.url).port);
    const status = await new Promise((resolve) =>
      http.get({ port, path: "/rooms/rm_x", headers: { Host: "abc.trycloudflare.com" } }, (r) => (r.resume(), resolve(r.statusCode)))
    );
    assert.notEqual(status, 502);
  });

  it("says why joining failed, and can be cancelled", async () => {
    const dir = tempDir();
    const host = await startApp();
    const project = await host.app.openProject(folderIn(dir, "host"));
    const invite = (await host.app.invite(project.roomId)).url;
    const { app, key } = await startApp({ userName: "Leo" });
    const { store } = host.app.server;

    await ask(app, key, "POST", "join", { invite, path: dir });
    const asked = await until(async () => store.getRequests(project.roomId)[0]);
    store.answerRequest(project.roomId, asked.id, false);
    const failed = await until(async () => {
      const { body } = await ask(app, key, "GET", "join");
      return body.state === "failed" && body;
    });
    assert.match(failed.error, /didn't let you in/);

    await ask(app, key, "POST", "join", { invite, path: dir });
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
    const { app, key } = await startApp({ dataDir });
    const running = await findRunningApp(dataDir);
    assert.equal(running!.startUrl(), app.startUrl());
    // T3 Code gets to know the folder. Nothing of ours starts in it.
    await running!.open(folderIn(dir, "shop"));
    const added = fs.readFileSync(path.join(shared, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    assert.ok(added.some((args) => args[0] === "project" && args.at(-1) === path.join(dir, "shop")));
    assert.equal(app.server.store.listRooms().length, 0);
    assert.deepEqual((await ask(app, key, "GET", "teams")).body, { teams: [] });
    if (process.platform !== "win32") {
      for (const file of ["running.json", "app.json"]) assert.equal(fs.statSync(path.join(dataDir, file)).mode & 0o777, 0o600);
    }
    // After an update, the old one has to make way first.
    const file = path.join(dataDir, "running.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), version: "0.0.1" }));
    await assert.rejects(findRunningApp(dataDir), /Press Ctrl\+C there/);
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
