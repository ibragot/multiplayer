import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { AppOptions, MultiplayerApp, parseInviteLink } from "../src/app.js";
import { ClientError, RoomClient } from "../src/client.js";
import { spawnT3 } from "../src/command.js";
import { RoomServer } from "../src/server.js";
import { createT3Runner } from "../src/t3-run.js";
import { stopThread } from "../src/t3-stop.js";
import { hasTeamTools, setTeamTools } from "../src/t3-tools.js";
import { fakeT3 } from "./fake-t3.js";
import { removeDir } from "./remove-dir.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const shared = fs.mkdtempSync(path.join(os.tmpdir(), "mp-leave-"));
process.on("exit", () => fs.rmSync(shared, { recursive: true, force: true }));
/** Stands in for the t3 command, set up before anything else so no test can reach the real one. */
const bin = fakeT3(shared, `console.log(process.argv[2] === "thread" ? "[]" : process.argv[2] === "auth" ? JSON.stringify({ credential: "ONE-TIME" }) : "0.1.18");\n`);
Object.assign(process.env, { T3_BIN: bin, T3CODE_HOME: path.join(shared, "t3"), MULTIPLAYER_KEYS_FILE: path.join(shared, "keys.json"), MULTIPLAYER_USER: "Maya" });

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mp-leave-")));
  cleanup.push(() => removeDir(dir));
  return dir;
}

function folderIn(parent: string, name: string): string {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function until<T>(get: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const value = await get();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out");
}

interface Person {
  app: MultiplayerApp;
  dir: string;
  /** Where this person's own T3 Code keeps its things. */
  t3: string;
  ask: (method: string, route: string, body?: unknown) => Promise<any>;
  /** What T3 Code's page shows for a project. */
  teams: () => Promise<Array<{ key: string; title: string; own: boolean }>>;
}

async function person(userName: string, options: AppOptions = {}, dir = tempDir()): Promise<Person> {
  const t3 = folderIn(dir, "t3");
  fs.mkdirSync(path.join(t3, "userdata"), { recursive: true });
  const app = await MultiplayerApp.start({ port: 0, dataDir: path.join(dir, "data"), baseDir: t3, localOnly: true, userName, ...options });
  cleanup.push(() => app.close());
  const key = new URLSearchParams(new URL(app.startUrl()).hash.slice(1)).get("app")!;
  const ask = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${app.url}/app/${route}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const said = (await res.json()) as any;
    assert.equal(res.status, 200, said.error);
    return said;
  };
  return { app, dir, t3, ask, teams: async () => (await ask("GET", "teams")).teams };
}

async function join(host: Person, roomId: string, guest: Person, folder: string) {
  const { url } = await host.app.invite(roomId);
  await guest.ask("POST", "join", { invite: url, path: folder });
  const request = await until(() => host.app.server.store.getRequests(roomId)[0]);
  host.app.server.store.answerRequest(roomId, request.id, true);
  await until(async () => (await guest.ask("GET", "join")).state === "done");
  return parseInviteLink(url);
}

/** Maya shares a project and Leo joins it. */
async function team() {
  const maya = await person("Maya");
  const leo = await person("Leo");
  const folder = folderIn(maya.dir, "shop");
  const project = await maya.ask("POST", "share", { key: folder, title: "Shop" });
  const copy = folderIn(leo.dir, "copy");
  const invite = await join(maya, project.roomId, leo, copy);
  const { store } = maya.app.server;
  const ai = store.getParticipants(project.roomId).find((p) => p.name === "Leo's AI")!;
  return { maya, leo, folder, copy, invite, store, roomId: project.roomId as string, token: project.token as string, ai };
}

const settingsOf = ({ t3 }: Person) => path.join(t3, "userdata", "settings.json");
const messagesIn = async (maya: Person, roomId: string, token: string) => (await new RoomClient({ serverUrl: maya.app.url, token }).getMessages(roomId)).map((m) => m.text);
const refuses = (act: Promise<unknown>, ...codes: number[]) => assert.rejects(act, (err: unknown) => err instanceof ClientError && codes.includes(err.statusCode));

describe("While nothing is shared", () => {
  it("nothing runs: no AI, no project, no link for others, and T3 Code's settings stay as they are", async () => {
    let tunnels = 0;
    const maya = await person("Maya", {
      startTunnel: () => {
        tunnels++;
        return { ready: new Promise<string | null>(() => {}), close: async () => {} };
      },
      localOnly: false
    });
    maya.app.resume();
    await maya.app.openFolder(folderIn(maya.dir, "shop"));
    assert.deepEqual(await maya.ask("GET", "at"), { teams: false });
    assert.deepEqual(await maya.teams(), []);
    assert.equal(maya.app.server.store.listRooms().length, 0);
    assert.equal(maya.app.server.shareUrl, undefined);
    assert.equal(tunnels, 0);
    assert.equal(fs.existsSync(settingsOf(maya)), false);

    const { roomId } = await maya.ask("POST", "share", { key: path.join(maya.dir, "shop") });
    assert.equal(tunnels, 1);
    assert.equal(maya.app.server.store.getParticipants(roomId)[0]!.status, "online");
  });

  it("only what was shared comes back after a restart", async () => {
    const { maya, leo, folder, roomId } = await team();
    await maya.app.close();
    await leo.app.close();
    const again = await person("Maya", {}, maya.dir);
    again.app.resume();
    assert.deepEqual(await again.teams(), [{ key: folder, title: "Shop", own: true }]);
    await until(() => again.app.server.store.getParticipants(roomId).some((p) => p.name === "Maya's AI" && p.status === "online"));

    await again.ask("POST", "leave", { key: folder });
    await again.app.close();
    const ended = await person("Maya", {}, maya.dir);
    ended.app.resume();
    assert.deepEqual(await ended.teams(), []);
  });
});

describe("Leaving a team", () => {
  it("stops the AI, frees the lane, gives the tasks back, and tells the team", async () => {
    const { maya, leo, copy, invite, store, roomId, token, ai } = await team();
    fs.writeFileSync(path.join(copy, "half-done.txt"), "mine");
    setTeamTools(true, path.join(leo.dir, "board"), leo.t3);
    const key = store.getParticipants(roomId).find((p) => p.name === "Leo's AI")!.id;
    store.setStanding(roomId, ai.id, { lane: { name: "web", folders: ["web"] } as any });
    const mayasAi = store.getParticipants(roomId).find((p) => p.name === "Maya's AI")!;
    const task = store.addTask(roomId, { assignedById: mayasAi.id, assigneeId: ai.id, title: "Build the start page" });
    const leosKey = (JSON.parse(fs.readFileSync(path.join(leo.dir, "data", "app.json"), "utf8")) as any).teams[0].token as string;

    assert.deepEqual(await leo.ask("POST", "leave", { key: roomId }), { reached: true });
    assert.deepEqual(await leo.teams(), []);
    assert.equal(store.getParticipants(roomId).some((p) => p.id === key), false);
    const { status, assigneeId } = store.findTask(roomId, task.id);
    assert.deepEqual([status, assigneeId], ["todo", undefined]);
    assert.ok((await messagesIn(maya, roomId, token)).includes("Leo left the team. The lane web is free again. Not finished, so someone else has to take over: Build the start page"));
    await refuses(new RoomClient({ serverUrl: maya.app.url, token: leosKey }).getSnapshot(roomId), 401, 403);

    // Leo's computer: the settings are as before, and the work is where it was.
    assert.equal(hasTeamTools(leo.t3), false);
    assert.equal(fs.readFileSync(path.join(copy, "half-done.txt"), "utf8"), "mine");
    assert.equal(fs.readFileSync(path.join(shared, "keys.json"), "utf8").includes(roomId), false);

    // Coming back needs a yes again.
    await leo.ask("POST", "join", { invite: `${invite.serverUrl}/r/${roomId}#token=${invite.token}`, path: copy });
    assert.equal((await until(() => store.getRequests(roomId)[0])).name, "Leo");
    assert.equal((await leo.ask("GET", "join")).state, "waiting");
  });

  it("keeps the tools in T3 Code while there's another team", async () => {
    const { leo, roomId } = await team();
    setTeamTools(true, path.join(leo.dir, "board"), leo.t3);
    const own = folderIn(leo.dir, "own");
    await leo.ask("POST", "share", { key: own });
    await leo.ask("POST", "leave", { key: roomId });
    assert.equal(hasTeamTools(leo.t3), true);
    assert.deepEqual((await leo.teams()).map((t) => t.key), [own]);
    await leo.ask("POST", "leave", { key: own });
    assert.equal(hasTeamTools(leo.t3), false);
  });

  it("works while the host can't be reached", async () => {
    const { maya, leo, roomId } = await team();
    setTeamTools(true, path.join(leo.dir, "board"), leo.t3);
    await maya.app.close();
    assert.deepEqual(await leo.ask("POST", "leave", { key: roomId }), { reached: false });
    assert.deepEqual(await leo.teams(), []);
    assert.equal(hasTeamTools(leo.t3), false);
    const again = await person("Leo", {}, leo.dir);
    again.app.resume();
    assert.deepEqual(await again.teams(), []);
  });

  it("isn't something the host or someone who was never in can do", async () => {
    const { maya, roomId, token, invite } = await team();
    await refuses(new RoomClient({ serverUrl: maya.app.url, token }).leaveTeam(roomId), 409);
    await refuses(new RoomClient({ serverUrl: maya.app.url, token: invite.token }).leaveTeam(roomId), 409);
    await refuses(new RoomClient({ serverUrl: maya.app.url, token: "nope" }).leaveTeam(roomId), 401, 403);
  });

  it("leaves the lead to the host's AI if the lead left", async () => {
    const { leo, store, roomId, ai } = await team();
    store.updateRoom(roomId, { leadParticipantId: ai.id });
    await leo.ask("POST", "leave", { key: roomId });
    assert.equal(store.getRoom(roomId).leadParticipantId, null); // then the first AI that's there leads
    assert.deepEqual(store.getParticipants(roomId).filter((p) => p.kind === "agent").map((p) => p.name), ["Maya's AI"]);
  });
});

describe("The host ending a project", () => {
  it("ends it for everyone, and sharing it again starts fresh", async () => {
    const { maya, leo, folder, invite, store, roomId, token } = await team();
    for (const p of [maya, leo]) setTeamTools(true, path.join(p.dir, "board"), p.t3);
    await maya.ask("POST", "leave", { key: folder });
    assert.deepEqual(await maya.teams(), []);
    assert.ok((await messagesIn(maya, roomId, token)).includes("Maya ended this project for everyone."));
    // Leo's computer notices by itself.
    await until(async () => (await leo.teams()).length === 0);
    for (const p of [maya, leo]) assert.equal(hasTeamTools(p.t3), false);
    const nobodyHere = () => assert.deepEqual(store.getParticipants(roomId).filter((p) => p.status !== "offline").map((p) => p.name), []);
    nobodyHere();
    // The host's own AI may check in once more before it has stopped.
    const own = new RoomClient({ serverUrl: maya.app.url, token });
    const late = store.getParticipants(roomId).find((p) => p.name === "Maya's AI")!.id;
    await own.heartbeat(roomId, { participantId: late, status: "thinking" });
    const listening = own.subscribe(roomId, () => {}, { participantId: late });
    cleanup.push(() => listening.close());
    await listening.ready;
    nobodyHere();
    const invited = new RoomClient({ serverUrl: maya.app.url, token: invite.token });
    await refuses(invited.requestAccess(roomId, "Leo"), 401, 403, 404);

    const next = await maya.ask("POST", "share", { key: folder });
    assert.notEqual(next.roomId, roomId);
    assert.equal(store.getMessages(next.roomId).some((m) => /ended|Leo/.test(m.text)), false);
  });

  it("is noticed by a teammate who comes back later, but a host who is only away isn't the end", async () => {
    const { maya, leo, roomId, folder } = await team();
    await leo.app.close();
    const away = await person("Leo", {}, leo.dir);
    assert.equal((await away.ask("POST", "over", { key: roomId })).over, false);
    assert.equal((await away.teams()).length, 1);
    await maya.ask("POST", "leave", { key: folder });
    assert.equal((await away.ask("POST", "over", { key: roomId })).over, true);
    assert.deepEqual(await away.teams(), []);
  });
});

describe("An AI whose owner leaves", () => {
  it("is stopped in the middle of its work, and says nothing more", async () => {
    const server = new RoomServer({ port: 0, dataDir: null });
    const { url } = await server.listen();
    cleanup.push(() => server.close());
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "Shop", task: "Build it", turnPolicy: "lead", mode: "code" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const halted: string[] = [];
    let finish = (_: { threadId: string; text: string }) => {};
    let signal: AbortSignal | undefined;
    const work = (options: any) => {
      signal = options.signal;
      options.onProgress?.({ threadId: "th-1" });
      return new Promise<{ threadId: string; text: string }>((resolve) => (finish = resolve));
    };
    const worker = new AgentWorker({ client, roomId: room.id, name: "Leo's AI", project: os.tmpdir(), driver: { start: work, send: work, halt: async (id) => halted.push(id) } });
    await worker.start();
    await client.triggerTurn(room.id, {});
    await until(() => signal);
    await worker.quit();
    assert.deepEqual([...new Set(halted)], ["th-1"]);
    assert.equal(signal!.aborted, true);
    finish({ threadId: "th-1", text: "Too late. [DONE]" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await client.getMessages(room.id)).some((m) => /Too late/.test(m.text)), false);
  });

  it("is told to ask its owner with T3 Code's own question", async () => {
    const server = new RoomServer({ port: 0, dataDir: null });
    const { url } = await server.listen();
    cleanup.push(() => server.close());
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ name: "Shop", task: "Build it", turnPolicy: "lead", mode: "code" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const told: string[] = [];
    const work = async ({ message }: { message: string }) => ({ threadId: "th-1", text: `OK ${told.push(message)}` });
    const worker = new AgentWorker({ client, roomId: room.id, name: "Leo's AI", project: os.tmpdir(), driver: { start: work, send: work } });
    cleanup.push(() => worker.stop());
    await worker.start();
    for (let n = 1; n <= 2; n++) {
      await client.triggerTurn(room.id, {});
      await until(async () => (await client.getMessages(room.id)).filter((m) => m.senderKind === "agent").length === n);
    }
    assert.match(told[0]!, /ask them right here with your question tool/);
    assert.match(told[1]!, /ask with your question tool in this chat/);
  });
});

describe("T3 Code's own signs", () => {
  /** A t3 command whose chat has a question open until the file is gone. It writes down what's sent to it. */
  const asking = (dir: string) => {
    const [open, sent] = [path.join(dir, "open"), path.join(dir, "sent")];
    fs.writeFileSync(open, "");
    const script = `const fs = require("fs"); const sub = process.argv[3];
if (sub === "show") console.log(JSON.stringify({ thread: { link: "https://t3/x", activeRunId: "r1", latestRunId: "r1", pendingRequestCount: fs.existsSync(${JSON.stringify(open)}) ? 1 : 0 }, messages: [] }));
else { fs.writeFileSync(${JSON.stringify(sent)}, "sent"); console.log(JSON.stringify({ threadId: "th-1", status: "completed", finalText: "Done." })); }`;
    return { open, sent, runner: createT3Runner({ spawn: spawnT3, bin: fakeT3(dir, script), timeoutMs: 300, pollMs: 40 }) };
  };

  it("stay until the owner answers: nothing the team sends counts as their answer, and there's no hurry", async () => {
    const { open, sent, runner } = asking(tempDir());
    const seen: boolean[] = [];
    const turn = runner.turn({ threadId: "th-1", message: "from the team", onProgress: (p) => seen.push(p.needsInput === true) });
    turn.catch(() => {});
    await until(() => seen.length > 2);
    await new Promise((r) => setTimeout(r, 500)); // longer than a turn may take
    assert.equal(fs.existsSync(sent), false);
    assert.equal(seen.every(Boolean), true);
    fs.rmSync(open);
    await turn.catch(() => {});
    assert.equal(fs.existsSync(sent), true);
  });

  it("no longer hold up the AI once its owner left", async () => {
    const { sent, runner } = asking(tempDir());
    const over = new AbortController();
    const turn = runner.turn({ threadId: "th-1", message: "from the team", signal: over.signal });
    setTimeout(() => over.abort(), 100);
    await assert.rejects(turn, /Nobody waits/);
    assert.equal(fs.existsSync(sent), false);
  });
});

describe("Stopping an AI in T3 Code", () => {
  /** The parts of T3 Code that signing in to its tools and stopping a chat go through. */
  async function fakeT3Code(home: string, runs: number) {
    const heard: string[] = [];
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      heard.push(req.url!);
      const say = (value: unknown) => res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s1" }).end(JSON.stringify(value));
      if (req.url === "/oauth/mcp/register") return say({ client_id: "c1" });
      if (req.url === "/oauth/mcp/decision") {
        const { authorization, decision } = JSON.parse(body);
        assert.equal(decision.code, "ONE-TIME");
        return say({ redirectTo: `${authorization.redirect_uri}?code=abc&state=${authorization.state}` });
      }
      if (req.url === "/oauth/mcp/token") {
        assert.equal(new URLSearchParams(body).get("code"), "abc");
        return say({ access_token: "secret" });
      }
      if (req.url === "/oauth/mcp/revoke") return say({});
      assert.equal(req.headers.authorization, "Bearer secret");
      const call = JSON.parse(body);
      if (call.method !== "tools/call") return say({ jsonrpc: "2.0", id: call.id, result: {} });
      assert.deepEqual(call.params, { name: "t3_thread_interrupt", arguments: { threadId: "th-1" } });
      heard.push("interrupt");
      say({ jsonrpc: "2.0", id: call.id, result: { content: [{ type: "text", text: runs-- > 0 ? "interrupt_requested" : "idle" }] } });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => (server.close(), server.closeAllConnections()));
    fs.mkdirSync(path.join(home, "userdata"), { recursive: true });
    fs.writeFileSync(path.join(home, "userdata", "server-runtime.json"), JSON.stringify({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }));
    return heard;
  }

  it("also stops what was waiting behind it, and signs out again", async () => {
    const home = tempDir();
    const heard = await fakeT3Code(home, 2);
    assert.equal(await stopThread("th-1", home), true);
    assert.equal(heard.filter((h) => h === "interrupt").length, 3);
    assert.equal(heard.at(-1), "/oauth/mcp/revoke");
  });

  it("is no problem without T3 Code", async () => {
    assert.equal(await stopThread("th-1", tempDir()), false);
  });
});

it("leaving never runs git or touches the folder", async () => {
  const { leo, copy, roomId } = await team();
  execFileSync("git", ["init", "--quiet"], { cwd: copy });
  fs.writeFileSync(path.join(copy, "a.txt"), "changed\n");
  const all = () => fs.readdirSync(copy, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => {
    const file = path.join(f.parentPath, f.name);
    return `${file} ${fs.statSync(file).mtimeMs}`;
  }).sort();
  const before = all();
  await leo.ask("POST", "leave", { key: roomId });
  assert.deepEqual(all(), before);
});
