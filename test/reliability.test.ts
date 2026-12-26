import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentWorker } from "../src/agent-worker.js";
import { MultiplayerApp } from "../src/app.js";
import { readChanges } from "../src/changes.js";
import { RoomClient } from "../src/client.js";
import { RoomServer } from "../src/server.js";
import { RoomStore } from "../src/store.js";
import { startTunnel } from "../src/tunnel.js";
import { fakeT3 } from "./fake-t3.js";
import { removeDir } from "./remove-dir.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mp-reliable-")));
  dirs.push(dir);
  return dir;
};
after(async () => {
  for (const dir of dirs) await removeDir(dir);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => unknown, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (what()) return;
  throw new Error("It never happened.");
}
const say = (store: RoomStore, roomId: string, text: string) =>
  store.appendMessage(roomId, { senderId: "system", senderName: "System", senderKind: "system", text });

describe("A project after the computer lost power", () => {
  it("only misses the message that was being written", () => {
    const dir = tempDir();
    const store = new RoomStore(dir);
    const { id } = store.createRoom({ name: "Shop", task: "Build it" });
    say(store, id, "one");
    say(store, id, "two");
    fs.appendFileSync(path.join(dir, "rooms", id, "messages.jsonl"), '{"seq":3,"id":"msg_x","te');

    const back = new RoomStore(dir);
    assert.deepEqual(back.getMessages(id).map((m) => m.text), ["one", "two"]);
    say(back, id, "three");
    assert.deepEqual(new RoomStore(dir).getMessages(id).map((m) => m.text), ["one", "two", "three"]);
  });

  it("comes back from its copy when its own file is empty", () => {
    const dir = tempDir();
    const store = new RoomStore(dir);
    const { id, joinToken } = store.createRoom({ name: "Shop", task: "Build it" });
    fs.writeFileSync(path.join(dir, "rooms", id, "room.json"), "");
    assert.equal(new RoomStore(dir).getRoom(id).joinToken, joinToken);
  });

  it("goes on when nothing can be saved, and saves again once it can", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs a folder nobody can write to" : false }, (t) => {
    const said = t.mock.method(console, "error", () => {});
    const dir = tempDir();
    const store = new RoomStore(dir);
    const { id } = store.createRoom({ name: "Shop", task: "Build it" });
    const folder = path.join(dir, "rooms", id);
    fs.chmodSync(folder, 0o500);
    store.updateRoom(id, { name: "Shop 2" });
    store.updateRoom(id, { name: "Shop 3" });
    fs.chmodSync(folder, 0o700);
    assert.equal(store.getRoom(id).name, "Shop 3");
    store.updateRoom(id, { task: "Build more" });
    assert.equal(new RoomStore(dir).getRoom(id).name, "Shop 3");
    assert.equal(said.mock.callCount(), 2);
  });

  it("starts with a list of projects that got damaged", async () => {
    const dataDir = path.join(tempDir(), "data");
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, "app.json"), JSON.stringify({ key: "x", teams: [null, { roomId: 4 }], opened: [], shared: "no" }));
    const app = await MultiplayerApp.start({ port: 0, dataDir, localOnly: true, baseDir: tempDir() });
    try {
      const { key } = JSON.parse(fs.readFileSync(path.join(dataDir, "running.json"), "utf8")) as { key: string };
      const res = await fetch(`${app.url}/app/projects`, { headers: { Authorization: `Bearer ${key}` } });
      assert.equal(res.status, 200);
    } finally {
      await app.close();
    }
  });
});

describe("A connection that drops", () => {
  it("doesn't cost an AI the answer it was working on, and nobody gets it twice", async () => {
    const server = new RoomServer({ port: 0, dataDir: null, presenceGraceMs: 200 });
    const { url, port } = await server.listen();
    let down = false;
    let swallow = false; // the request gets there, the answer doesn't come back
    const sockets = new Set<net.Socket>();
    const between = net.createServer((near) => {
      if (down) return void near.destroy();
      const far = net.connect(port, "127.0.0.1");
      for (const s of [near, far]) {
        sockets.add(s);
        s.on("error", () => {});
        s.on("close", () => (near.destroy(), far.destroy(), sockets.delete(s)));
      }
      near.on("data", (d) => {
        far.write(d);
        if (swallow && /POST .*\/messages /.test(d.toString())) {
          swallow = false;
          setTimeout(() => near.destroy(), 0);
        }
      });
      far.on("data", (d) => !near.destroyed && near.write(d));
    });
    await new Promise<void>((r) => between.listen(0, "127.0.0.1", r));
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "A", task: "t", turnPolicy: "lead", mode: "code" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const omar = (await client.joinRoom(room.id, { name: "Omar", kind: "human" })).participant;

    let atWork: (() => void) | null = null;
    const finish = () => {
      atWork!();
      atWork = null;
    };
    const work = async () => {
      await new Promise<void>((r) => (atWork = r));
      return { threadId: "t", text: "Here you go." };
    };
    const worker = new AgentWorker({
      client: new RoomClient({ serverUrl: `http://127.0.0.1:${(between.address() as net.AddressInfo).port}`, token: joinToken }),
      roomId: room.id,
      name: "Omar's AI",
      ownerName: "Omar",
      project: os.tmpdir(),
      driver: { start: work, send: work }
    });
    try {
      const ai = await worker.start();
      const answers = () => server.store.getMessages(room.id).filter((m) => m.senderKind === "agent").length;
      const busy = () => atWork && server.store.getParticipant(room.id, ai.id)?.status === "thinking";

      await client.triggerTurn(room.id, { participantId: ai.id, requestedById: omar.id, reason: "go" });
      await until(busy);
      down = true;
      for (const s of sockets) s.destroy();
      finish();
      await sleep(400);
      assert.equal(answers(), 0);
      down = false;
      await until(() => answers() === 1);
      await until(() => server.store.getParticipant(room.id, ai.id)?.status === "online");

      await client.triggerTurn(room.id, { participantId: ai.id, requestedById: omar.id, reason: "again" });
      await until(busy);
      swallow = true;
      finish();
      await until(() => answers() === 2);
      await sleep(900); // longer than it waits before it tries again
      assert.equal(answers(), 2);
      assert.equal(swallow, false);
    } finally {
      await worker.stop();
      for (const s of sockets) s.destroy();
      between.close();
      await server.close();
    }
  });

  it("lets someone who only watches start listening where their page left off", async () => {
    const server = new RoomServer({ port: 0, dataDir: null });
    const { url } = await server.listen();
    try {
      const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "A", task: "t" });
      const host = new RoomClient({ serverUrl: url, token: joinToken });
      const me = (await host.joinRoom(room.id, { name: "Maya", kind: "human" })).participant;
      const watcher = host.withToken(server.store.getRoom(room.id).watchToken);
      const { lastEventId } = await watcher.getSnapshot(room.id);
      await host.postMessage(room.id, { senderId: me.id, text: "right after" });
      const res = await fetch(`${url}/rooms/${room.id}/events?wait=0&after=${lastEventId}`, { headers: { Authorization: `Bearer ${server.store.getRoom(room.id).watchToken}` } });
      const { events } = (await res.json()) as { events: Array<{ data: { text?: string } }> };
      assert.ok(events.some((e) => e.data.text === "right after"));
    } finally {
      await server.close();
    }
  });

  it("gets another link when Cloudflare closes the one teammates have", async () => {
    const tunnels: Array<{ open: (url: string) => void; die: () => void }> = [];
    const app = await MultiplayerApp.start({
      port: 0,
      dataDir: null,
      baseDir: tempDir(),
      startTunnel: () => {
        let open!: (url: string) => void;
        let die!: () => void;
        const tunnel = { ready: new Promise<string>((r) => (open = r)), gone: new Promise<void>((r) => (die = r)), close: async () => {} };
        tunnels.push({ open, die });
        return tunnel;
      }
    });
    try {
      app.prepareInvites();
      const { id } = app.server.store.createRoom({ name: "A", task: "t" });
      tunnels[0]!.open("https://one.trycloudflare.com");
      await until(() => tunnels.length === 1);
      await sleep(10);
      assert.equal(new URL((await app.invite(id)).url).host, "one.trycloudflare.com");
      tunnels[0]!.die();
      await until(() => tunnels.length === 2);
      assert.equal((await app.invite(id)).reach, null);
      tunnels[1]!.open("https://two.trycloudflare.com");
      await until(() => app.server.shareUrl === "https://two.trycloudflare.com");
      assert.equal(new URL((await app.invite(id)).url).host, "two.trycloudflare.com");
    } finally {
      await app.close();
    }
  });

  it("knows a dead link from being offline", { skip: process.platform === "win32" && "uses a shell script" }, async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "cloudflared"), "#!/bin/sh\necho 'at https://two-words.trycloudflare.com' >&2\nexec sleep 60\n", { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${before}`;
    try {
      // Offline for a long time, then up, then really gone.
      const states = [...Array<null>(20).fill(null), true, false, false, false, true, ...Array<boolean>(20).fill(false)];
      let asked = 0;
      const tunnel = startTunnel("http://127.0.0.1:1", { pollMs: 1, checkMs: 1, isOpen: async () => true, stillOpen: async () => states[asked++]! })!;
      assert.ok(await tunnel.ready);
      await tunnel.gone;
      assert.equal(asked, 30);
    } finally {
      process.env.PATH = before;
    }
  });
});

it("only writes a project to the disk when something it keeps has changed", () => {
  const dir = tempDir();
  const store = new RoomStore(dir);
  const { id } = store.createRoom({ name: "Shop", task: "Build it" });
  const ai = store.joinParticipant(id, { name: "Ana's AI", kind: "agent" }).participant;
  const ana = store.joinParticipant(id, { name: "Ana", kind: "human" }).participant;
  const tab = store.createTab(id, { ownerId: ana.id });
  const file = path.join(dir, "rooms", id, "room.json");
  const writes = (act: () => unknown) => {
    fs.rmSync(file, { force: true });
    act();
    return fs.existsSync(file);
  };
  assert.equal(writes(() => store.updateParticipant(id, ai.id, { status: "thinking" })), false);
  assert.equal(writes(() => store.updateParticipant(id, ai.id, { activity: { text: "Reading" } })), false);
  assert.equal(writes(() => store.updateTab(id, tab.id, { activity: { text: "Reading" } })), false);
  assert.equal(writes(() => store.updateParticipant(id, ai.id, { threadId: "t1" })), true);
  assert.equal(writes(() => store.updateParticipant(id, ai.id, { threadId: "t1", activity: { text: "Writing" } })), false);
  assert.equal(writes(() => store.updateTab(id, tab.id, { threadId: "t2" })), true);
  assert.equal(writes(() => store.updateTab(id, tab.id, { title: "Search" })), true);
  assert.deepEqual(new RoomStore(dir).getTab(id, tab.id).title, "Search");
});

it("takes changes with nonsense in them", () => {
  const store = new RoomStore();
  const { id } = store.createRoom({ name: "Shop", task: "Build it" });
  const ai = store.joinParticipant(id, { name: "Ana's AI", kind: "agent" }).participant;
  const files = [null, 7, "x", {}, { path: "a.ts", added: "3", removed: -1 }] as never;
  assert.deepEqual(store.setChanges(id, ai.id, { files }).changes?.files, [{ path: "a.ts", added: 3, removed: 0, isNew: undefined }]);
});

it("shares changes in any script without being too much for the host", async () => {
  const project = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: project });
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(project, `f${i}.txt`), "你好世界一二三四五六七八九十\n".repeat(1700));
  const changes = await readChanges(project);
  assert.equal(changes?.summary.files.length, 20);
  const size = Buffer.byteLength(JSON.stringify(changes));
  assert.ok(size > 300_000 && size < 900_000, String(size));
});

it("shows someone's own work next to downloads and huge files", async () => {
  const project = tempDir();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", "-c", "commit.gpgsign=false", ...args], { cwd: project });
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), text);
  };
  git("init", "-q");
  write("data.csv", "a,b,c,1234567890\n");
  write("src/app.js", "old\n");
  git("add", ".");
  git("commit", "-qm", "Start");
  // One line, so counting lines doesn't tell.
  write("data.csv", "x".repeat(40 * 1024 * 1024));
  write("src/app.js", "mine\n");
  write("src/new.js", "mine too\n");
  for (let i = 0; i < 400; i++) write(`web/node_modules/p${i}/index.js`, "theirs\n");
  const changes = await readChanges(project);
  assert.deepEqual(changes?.summary.files.map((f) => f.path), ["data.csv", "src/app.js", "src/new.js"]);
  assert.deepEqual(Object.keys(changes.patches), ["src/app.js", "src/new.js"]);
  assert.match(changes.patches["src/app.js"]!, /\+mine/);
});

it("gives an answer again only to who got it before, and nobody someone else's name", async () => {
  const server = new RoomServer({ port: 0, dataDir: null });
  const { url } = await server.listen();
  try {
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "A", task: "t", turnPolicy: "lead", mode: "code" });
    const host = new RoomClient({ serverUrl: url, token: joinToken });
    const letIn = async (name: string) => {
      const { key } = await host.withToken(server.store.getRoom(room.id).inviteToken!).requestAccess(room.id, name);
      await host.answerRequest(room.id, server.store.getRequests(room.id)[0]!.id, true);
      const client = host.withToken(key);
      return { client, id: (await client.joinRoom(room.id, { name, kind: "human" })).participant.id };
    };
    const invited = host.withToken(server.store.getRoom(room.id).inviteToken!);
    const asked = await invited.requestAccess(room.id, "Omar", "0b7c4f1e-6a55-4c39-9d5e-8f1f2f1c9a10");
    assert.deepEqual(await invited.requestAccess(room.id, "Omar", "0b7c4f1e-6a55-4c39-9d5e-8f1f2f1c9a10"), asked);
    assert.notEqual((await invited.requestAccess(room.id, "Omar", "short")).key, (await invited.requestAccess(room.id, "Omar", "short")).key);
    assert.equal(server.store.getRequests(room.id).length, 3);
    for (const r of server.store.getRequests(room.id)) await host.answerRequest(room.id, r.id, false);

    const omar = await letIn("Omar");
    const eve = await letIn("Eve");
    const first = await omar.client.postMessage(room.id, { senderId: omar.id, text: "from Omar", onceId: "same" });
    const again = await omar.client.postMessage(room.id, { senderId: omar.id, text: "from Omar", onceId: "same" });
    assert.equal(again.message.id, first.message.id);
    assert.equal((await eve.client.postMessage(room.id, { senderId: eve.id, text: "from Eve", onceId: "same" })).message.text, "from Eve");

    await omar.client.joinRoom(room.id, { name: "Omar's AI", kind: "agent" });
    const mine = (await eve.client.joinRoom(room.id, { name: "Eve's AI", kind: "agent" })).participant;
    await assert.rejects(eve.client.joinRoom(room.id, { participantId: mine.id, name: "omar's ai", kind: "agent" }), /Someone else here is called/);
  } finally {
    await server.close();
  }
});

for (const lost of ["the question", "the answer"]) {
  it(`joins even if ${lost} gets lost on the way, and only once`, async () => {
    const server = new RoomServer({ port: 0, dataDir: null });
    const { url } = await server.listen();
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "A", task: "t", turnPolicy: "lead", mode: "code" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const join = client.joinRoom.bind(client);
    let tries = 0;
    client.joinRoom = async (...args) => {
      const dropped = tries++ === 0;
      const answer = dropped && lost === "the question" ? null : await join(...args);
      if (dropped) throw new TypeError("fetch failed");
      return answer!;
    };
    const work = async () => ({ threadId: "t", text: "" });
    const worker = new AgentWorker({ client, roomId: room.id, name: "Omar's AI", project: os.tmpdir(), driver: { start: work, send: work } });
    try {
      const me = await worker.start();
      assert.equal(tries, 2);
      assert.deepEqual(server.store.getParticipants(room.id).map((p) => [p.id, p.status]), [[me.id, "online"]]);
      // Someone else by that name still can't.
      await assert.rejects(join(room.id, { name: "Omar's AI", kind: "agent", onceId: "other" }), /already active/);
    } finally {
      await worker.stop();
      await server.close();
    }
  });
}

it("lets an AI that stopped come straight back, whatever it had still sent", async () => {
  const server = new RoomServer({ port: 0, dataDir: null });
  const { url } = await server.listen();
  try {
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "A", task: "t", turnPolicy: "lead", mode: "code" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const { id } = (await client.joinRoom(room.id, { name: "Omar's AI", kind: "agent" })).participant;
    const status = () => server.store.getParticipant(room.id, id)!.status;
    await client.leaveRoom(room.id, id);
    // All of this was on its way before the goodbye, and arrives after it.
    const late = client.subscribe(room.id, () => {}, { participantId: id, reconnect: false });
    await late.ready;
    await client.heartbeat(room.id, { participantId: id, status: "online" });
    await client.postMessage(room.id, { senderId: id, text: "Finished that.", threadId: "t1", done: true });
    assert.equal(status(), "offline");
    late.close();

    assert.equal((await client.joinRoom(room.id, { name: "Omar's AI", kind: "agent" })).participant.id, id);
    assert.equal(status(), "online");
    await client.heartbeat(room.id, { participantId: id, status: "thinking" });
    assert.equal(status(), "thinking");
  } finally {
    await server.close();
  }
});

it("keeps a quiet connection for longer than Cloudflare does", async () => {
  const server = new RoomServer({ port: 0, dataDir: null });
  const { url } = await server.listen();
  try {
    const kept = (await fetch(`${url}/health`)).headers.get("keep-alive");
    assert.ok(Number(kept?.match(/timeout=(\d+)/)?.[1]) > 90, String(kept));
  } finally {
    await server.close();
  }
});

// Windows has no signals to send, so this can't be played there.
describe("The public link when the app stops", { skip: process.platform === "win32" }, () => {
  const runs: Array<[string, NodeJS.Signals[]]> = [
    ["the window is closed", ["SIGHUP"]],
    ["Ctrl+C is pressed", ["SIGINT"]],
    ["Ctrl+C is pressed twice", ["SIGINT", "SIGINT"]]
  ];
  for (const [name, signals] of runs) {
    it(`is gone after ${name}`, async () => {
      const home = tempDir();
      const pidFile = path.join(home, "pid");
      // One that won't stop when asked nicely.
      fs.writeFileSync(path.join(home, "cloudflared"), `#!/bin/sh\ntrap '' HUP INT TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
      const t3 = fakeT3(home, 'console.log(process.argv[2] === "thread" ? "[]" : "0.1.18");');
      const app = spawn(process.execPath, [fileURLToPath(new URL("../src/bin.js", import.meta.url)), "--no-open", "--port", "0"], {
        cwd: home,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, PATH: `${home}${path.delimiter}${process.env.PATH}`, HOME: home, MULTIPLAYER_DATA_DIR: path.join(home, "data"), MULTIPLAYER_NO_OPEN: "1", T3_BIN: t3, T3CODE_HOME: path.join(home, ".t3") }
      });
      let out = "";
      app.stdout.on("data", (d) => (out += d));
      const stopped = new Promise((r) => app.once("exit", r));
      const running = () => {
        try {
          process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        await until(() => /Press Ctrl\+C/.test(out));
        assert.equal(fs.existsSync(pidFile), false); // nothing is shared yet
        const link = new URL(out.match(/http\S+#app=\S+/)![0]);
        const shared = await fetch(`${link.origin}/app/share`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${link.hash.slice("#app=".length)}` },
          body: JSON.stringify({ key: home })
        });
        assert.equal(shared.status, 200, await shared.text());
        await until(() => fs.existsSync(pidFile) && running());
        for (const signal of signals) {
          app.kill(signal);
          await sleep(100);
        }
        await stopped;
        await until(() => !running(), 2000);
      } finally {
        app.kill("SIGKILL");
        if (running()) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
      }
    });
  }
});

describe("Something between a teammate and the project", () => {
  it("that answers with a web page isn't taken for the project", async (t) => {
    const server = new RoomServer({ port: 0, dataDir: null });
    const { url } = await server.listen();
    t.after(() => server.close());
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "Shop", task: "Build it" });
    // Cloudflare without a tunnel, a school's filter, a filter that says "not found", and a Wi-Fi's sign-in page.
    let page = 0;
    const between = http.createServer((req, res) => {
      if (page) return void res.writeHead(page, { "Content-Type": "text/html" }).end("<!doctype html><title>Sign in</title>");
      req.pipe(http.request(url + req.url, { method: req.method, headers: req.headers }, (r) => r.pipe(res.writeHead(r.statusCode!, r.headers)))
        .on("error", () => res.destroy()));
    });
    await new Promise<void>((r) => between.listen(0, "127.0.0.1", r));
    t.after(() => (between.close(), between.closeAllConnections()));
    const serverUrl = `http://127.0.0.1:${(between.address() as net.AddressInfo).port}`;
    const client = new RoomClient({ serverUrl, token: joinToken });
    let gone = false;
    const worker = new AgentWorker({ client, roomId: room.id, name: "Omar's AI", project: tempDir(), onGone: () => (gone = true), driver: { start: async () => ({ threadId: "t", text: "ok" }), send: async () => ({ threadId: "t", text: "ok" }) } as never });
    await worker.start();
    t.after(() => worker.stop());
    const heard: { seq: number; text: string }[] = [];
    const sub = client.subscribe(room.id, (e) => e.type === "message.created" && heard.push(e.data as { seq: number; text: string }));
    t.after(() => sub.close());
    await sub.ready;
    const owner = new RoomClient({ serverUrl: url, token: joinToken });
    const { participant } = await owner.joinRoom(room.id, { name: "Maya", kind: "human" });
    for (const status of [530, 403, 404, 200]) {
      page = status;
      await owner.postMessage(room.id, { senderId: participant.id, text: `during ${status}` });
      await assert.rejects(client.getAccess(room.id), (err: Error) => !/doctype|undefined/i.test(err.message) && /reachable|network/.test(err.message));
      between.closeAllConnections();
      await sleep(700);
      page = 0;
      await until(() => heard.some((m) => m.text === `during ${status}`), 12_000);
    }
    assert.equal(gone, false);
    assert.equal(new Set(heard.map((m) => m.seq)).size, heard.length, "nothing twice");
  });

  it("knows what time it is for the host, whatever this computer's clock says", async () => {
    const at = Date.now() - 3 * 3600_000;
    const host = http.createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ events: [], lastEventId: "1", now: new Date(at).toISOString() })));
    await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
    const client = new RoomClient({ serverUrl: `http://127.0.0.1:${(host.address() as net.AddressInfo).port}`, token: "x" });
    const sub = client.subscribe("shop", () => {});
    await sub.ready;
    sub.close();
    assert.ok(Math.abs(client.now() - at) < 10_000);
    host.closeAllConnections();
    host.close();
  });
});

describe("An answer that is out of the ordinary", () => {
  it("arrives when it's far too long, finishes its task, and leaves the AI free", async () => {
    const server = new RoomServer({ port: 0, dataDir: null });
    const { url } = await server.listen();
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "Shop", task: "Build it" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const reply = async () => ({ threadId: "t", text: `\u001b[32mAll \u001b[1mgood\u001b[0m\n${"A line of it.\n".repeat(200_000)}[COMPLETE: Footer]` });
    const worker = new AgentWorker({ client, roomId: room.id, name: "Maya's AI", project: tempDir(), driver: { start: reply, send: reply } as never });
    const ai = await worker.start();
    const { participant } = await client.joinRoom(room.id, { name: "Maya", kind: "human" });
    await client.createTask(room.id, { assignedById: participant.id, assigneeId: ai.id, title: "Footer" });
    await client.triggerTurn(room.id, { requestedById: participant.id, participantId: ai.id });
    await until(() => server.store.getMessages(room.id).some((m) => m.senderId === ai.id));
    const answer = server.store.getMessages(room.id).find((m) => m.senderId === ai.id)!.text;
    assert.match(answer, /^All good\nA line of it\./);
    assert.ok(answer.length <= 100_001);
    const now = server.store.getSnapshot(room.id);
    assert.equal(now.tasks[0]!.status, "done");
    assert.equal(now.participants.find((p) => p.id === ai.id)!.status, "online");
    await worker.stop();
    await server.close();
  });
});
