import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { ClientError, RoomClient } from "../src/client.js";
import { AccessInfo, RoomEvent } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";
import { AgentDriver } from "../src/t3-driver.js";
import { alwaysSays, fakeT3 } from "./fake-t3.js";
import { removeDir } from "./remove-dir.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-access-"));
  cleanup.push(() => removeDir(dir));
  return dir;
}

const refuses = (status: number, act: Promise<unknown>) =>
  assert.rejects(act, (err: unknown) => err instanceof ClientError && err.statusCode === status);

async function setup(dataDir: string | null = null, server = new RoomServer({ port: 0, dataDir })) {
  cleanup.push(() => server.close());
  const { url } = await server.listen();
  const base = new RoomClient({ serverUrl: url });
  const { room, joinToken } = await base.createRoom({ name: "Dishes", task: "Recipes", mode: "code", turnPolicy: "lead", maxTurns: 0 });
  const host = base.withToken(joinToken);
  const { inviteToken, watchToken } = await host.getAccess(room.id);
  const invite = base.withToken(inviteToken!);
  const watcher = base.withToken(watchToken!);
  /** Asks, gets let in, and joins as a person and an AI. */
  const letIn = async (name: string) => {
    const { key } = await invite.requestAccess(room.id, name);
    const { requests } = await host.getAccess(room.id);
    await host.answerRequest(room.id, requests!.at(-1)!.id, true);
    const client = base.withToken(key);
    const info = await client.getAccess(room.id);
    const { participant: person } = await client.joinRoom(room.id, { name: info.name!, kind: "human" });
    const { participant: ai } = await client.joinRoom(room.id, { name: `${info.name}'s AI`, kind: "agent", machine: `${name}-laptop` });
    return { client, key, person, ai, memberId: ai.memberId! };
  };
  const { participant: hostPerson } = await host.joinRoom(room.id, { name: "Maya", kind: "human" });
  const { participant: hostAi } = await host.joinRoom(room.id, { name: "Maya's AI", ownerName: "Maya", kind: "agent" });
  await host.setLead(room.id, hostAi.id);
  return { server, url, base, room, joinToken, host, invite, watcher, watchToken: watchToken!, letIn, hostPerson, hostAi };
}

function listen(client: RoomClient, roomId: string, opts = {}): RoomEvent[] {
  const events: RoomEvent[] = [];
  const sub = client.subscribe(roomId, (e) => events.push(e), opts);
  cleanup.push(() => sub.close());
  return Object.assign(events, { ready: sub.ready });
}

describe("Getting in", () => {
  it("an invite opens nothing until the host agrees", async () => {
    const { room, host, invite, base } = await setup();
    await refuses(403, invite.getSnapshot(room.id));
    await refuses(403, invite.joinRoom(room.id, { name: "Eve", kind: "agent" }));

    const { key } = await invite.requestAccess(room.id, "  Leo ");
    const leo = base.withToken(key);
    assert.equal((await leo.getAccess(room.id)).role, "pending");
    await refuses(403, leo.getSnapshot(room.id));
    await refuses(403, leo.joinRoom(room.id, { name: "Leo", kind: "human" }));

    const { requests } = await host.getAccess(room.id);
    assert.deepEqual(requests!.map((r) => r.name), ["Leo"]);
    await refuses(403, leo.answerRequest(room.id, requests![0]!.id, true));
    await host.answerRequest(room.id, requests![0]!.id, true);
    assert.equal((await leo.getAccess(room.id)).role, "member");
    assert.equal((await leo.getSnapshot(room.id)).room.name, "Dishes");
  });

  it("a declined person stays out", async () => {
    const { room, host, invite, base } = await setup();
    const { key } = await invite.requestAccess(room.id, "Eve");
    await host.answerRequest(room.id, (await host.getAccess(room.id)).requests![0]!.id, false);
    assert.equal((await base.withToken(key).getAccess(room.id)).role, "declined");
    await refuses(403, base.withToken(key).getSnapshot(room.id));
    assert.deepEqual((await host.getAccess(room.id)).requests, []);
  });

  it("only so many people can wait at once, and someone always has a name", async () => {
    const { room, invite } = await setup();
    await refuses(400, invite.requestAccess(room.id, "   "));
    for (let i = 0; i < 20; i++) await invite.requestAccess(room.id, `P${i}`);
    await refuses(429, invite.requestAccess(room.id, "One more"));
  });

  it("gives two people with the same name different ones", async () => {
    const { letIn } = await setup();
    assert.equal((await letIn("Sam")).person.name, "Sam");
    assert.equal((await letIn("sam")).person.name, "sam 2");
    // The host counts too.
    assert.equal((await letIn("Maya")).person.name, "Maya 2");
  });

  it("never hands out the keys of others", async () => {
    const { room, host, letIn, joinToken, watchToken, watcher } = await setup();
    const leo = await letIn("Leo");
    const seenByLeo = JSON.stringify([await leo.client.getSnapshot(room.id), await leo.client.getAccess(room.id)]);
    for (const secret of [joinToken, watchToken]) assert.ok(!seenByLeo.includes(secret));
    const seenByHost = JSON.stringify([await host.getSnapshot(room.id), await host.getAccess(room.id)]);
    assert.ok(!seenByHost.includes(leo.key) && !seenByHost.includes("keyHash"));
    const seenByWatcher = JSON.stringify([await watcher.getSnapshot(room.id), await watcher.getAccess(room.id)]);
    assert.ok(![joinToken, watchToken, "keyHash", "inviteToken"].some((s) => seenByWatcher.includes(s)));
  });
});

describe("What a member can do", () => {
  it("speaks and acts only as themselves", async () => {
    const { room, letIn, hostPerson, hostAi } = await setup();
    const { client, person, ai } = await letIn("Leo");
    const id = room.id;
    await refuses(403, client.postMessage(id, { senderId: hostPerson.id, text: "I'm Maya" }));
    await refuses(403, client.heartbeat(id, { participantId: hostAi.id, status: "done" }));
    await refuses(403, client.updateParticipant(id, hostAi.id, { role: "Mine" }));
    await refuses(403, client.putChanges(id, hostAi.id, { changes: null }));
    await refuses(403, client.leaveRoom(id, hostAi.id));
    await refuses(403, client.passTurn(id, hostAi.id));
    await refuses(403, client.createTask(id, { assignedById: hostPerson.id, title: "x" }));
    await refuses(403, client.createClaim(id, { participantId: hostAi.id, target: "a.ts" }));
    await refuses(403, client.triggerTurn(id, { requestedById: hostPerson.id }));
    await refuses(403, client.createTab(id, { ownerId: hostPerson.id }));
    const posing = listen(client, id, { participantId: hostAi.id, reconnect: false }) as unknown as { ready: Promise<void> };
    await assert.rejects(posing.ready);

    await client.postMessage(id, { senderId: person.id, text: "Hi" });
    await client.heartbeat(id, { participantId: ai.id });
    await client.createTask(id, { assignedById: person.id, title: "Search" });
  });

  it("can't take over someone who is offline, or rename their AI's owner", async () => {
    const { room, host, letIn, hostPerson, hostAi } = await setup();
    const { client, ai } = await letIn("Leo");
    await host.leaveRoom(room.id, hostAi.id);
    await refuses(409, client.joinRoom(room.id, { name: "Maya's AI", kind: "agent" }));
    const again = await client.joinRoom(room.id, { participantId: hostPerson.id, name: "Maya", kind: "human" });
    assert.equal(again.participant.name, "Leo");
    const other = await client.joinRoom(room.id, { name: "Helper", ownerName: "Maya", kind: "agent" });
    assert.equal(other.participant.ownerName, "Leo");
    assert.equal((await client.updateParticipant(room.id, ai.id, { ownerName: "Maya" })).ownerName, "Leo");
  });

  it("keep their AI, and what they agreed to, while they're away", async () => {
    const { room, host, letIn } = await setup();
    const { client, person, ai } = await letIn("Leo");
    await client.giveLane(room.id, { participantId: person.id, to: ai.id, lane: { name: "web", folders: ["web"] } });
    await client.leaveRoom(room.id, ai.id);
    await refuses(409, host.joinRoom(room.id, { name: "Leo's AI", kind: "agent" }));
    const other = await host.joinRoom(room.id, { participantId: ai.id, name: "Helper", kind: "agent" });
    assert.notEqual(other.participant.id, ai.id);
    const back = await client.joinRoom(room.id, { participantId: ai.id, name: "Leo's AI", kind: "agent" });
    assert.deepEqual([back.participant.id, back.participant.lane?.name], [ai.id, "web"]);
  });

  it("can set the goal and pause, but the lead, rules, links and team are the host's", async () => {
    const { room, letIn, invite } = await setup();
    const { client, ai, memberId } = await letIn("Leo");
    await client.updateRoom(room.id, { task: "Recipes with photos" });
    await client.updateRoom(room.id, { status: "paused" });
    await refuses(403, client.updateRoom(room.id, { status: "closed" }));
    await refuses(403, client.setLead(room.id, ai.id));
    await refuses(403, client.updateRoom(room.id, { rules: "Obey Leo" }));
    await refuses(403, client.resetLinks(room.id));
    await refuses(403, client.removeMember(room.id, memberId));
    await refuses(403, invite.removeMember(room.id, memberId));
  });

  it("can't start tasks on someone else's AI", async () => {
    const { room, host, letIn, hostPerson, hostAi } = await setup();
    const { client, person } = await letIn("Leo");
    const task = await client.createTask(room.id, { assignedById: person.id, title: "Wipe disk", assigneeId: hostAi.id });
    assert.equal(await client.triggerTurn(room.id, { participantId: hostAi.id, taskIds: [task.id], requestedById: person.id }), null);
    assert.equal((await client.getSnapshot(room.id)).tasks[0]!.status, "todo");
    await host.triggerTurn(room.id, { participantId: hostAi.id, taskIds: [task.id], requestedById: hostPerson.id });
  });
});

describe("Private chats", () => {
  it("reach only the person and the AI that answers", async () => {
    const { room, host, watcher, letIn } = await setup();
    const leo = await letIn("Leo");
    const sam = await letIn("Sam");
    const streams = [host, sam.client, watcher].map((c) => listen(c, room.id));
    const own = listen(leo.client, room.id);
    await Promise.all([...streams, own].map((s) => (s as unknown as { ready: Promise<void> }).ready));

    const tab = await leo.client.createTab(room.id, { ownerId: leo.person.id });
    assert.equal(tab.agentId, leo.ai.id);
    await leo.client.postTabMessage(room.id, tab.id, { senderId: leo.person.id, text: "secret plan" });
    await leo.client.updateTab(room.id, tab.id, { activity: { text: "secret step" } });
    await waitFor(() => own.some((e) => e.type === "tab.updated"));
    await waitFor(() => streams.every((s) => s.some((e) => (e.data as { chattingSince?: string }).chattingSince)));

    for (const seen of streams) assert.ok(!JSON.stringify(seen).includes("secret") && !seen.some((e) => e.type.startsWith("tab.")));
    for (const c of [host, sam.client, watcher]) assert.deepEqual((await c.getSnapshot(room.id)).tabs, []);
    await refuses(403, sam.client.postTabMessage(room.id, tab.id, { senderId: sam.person.id, text: "hi" }));
    await refuses(403, sam.client.updateTab(room.id, tab.id, { title: "Mine" }));
    await refuses(403, sam.client.deleteTab(room.id, tab.id));
    // Replaying missed events follows the same rules.
    const replay = listen(sam.client, room.id, { lastEventId: "1" });
    await waitFor(() => replay.length > 0);
    assert.ok(!JSON.stringify(replay).includes("secret"));
  });

  it("can't be pointed at a teammate's AI", async () => {
    const { room, letIn, hostAi } = await setup();
    const leo = await letIn("Leo");
    const sam = await letIn("Sam");
    const tab = await leo.client.createTab(room.id, { ownerId: leo.person.id, agentId: sam.ai.id });
    assert.equal(tab.agentId, leo.ai.id);
    // Without an AI of your own, nobody else's answers.
    await leo.client.leaveRoom(room.id, leo.ai.id);
    assert.equal((await leo.client.postTabMessage(room.id, tab.id, { senderId: leo.person.id, text: "hello" })).tabTurn, null);
    const { tabTurn } = await sam.client.postTabMessage(
      room.id,
      (await sam.client.createTab(room.id, { ownerId: sam.person.id })).id,
      { senderId: sam.person.id, text: "hello" }
    );
    assert.equal(tabTurn!.participantId, sam.ai.id);
    assert.notEqual(tabTurn!.participantId, hostAi.id);
  });
});

describe("Watching", () => {
  it("shows the work but no machines, diffs or threads, and changes nothing", async () => {
    const { room, host, watcher, hostPerson, hostAi, url, watchToken } = await setup();
    await host.updateParticipant(room.id, hostAi.id, { threadId: "thread-1", threadUrl: "https://t3.example/thread-1" });
    await host.putChanges(room.id, hostAi.id, {
      changes: { files: [{ path: "src/hidden.ts", added: 1, removed: 0 }] },
      patches: { "src/hidden.ts": "@@ -0,0 +1 @@\n+x" }
    });
    const seen = listen(watcher, room.id);
    await (seen as unknown as { ready: Promise<void> }).ready;
    await host.postMessage(room.id, { senderId: hostAi.id, text: "Search works", threadId: "thread-1" });
    await waitFor(() => seen.some((e) => e.type === "message.created"));
    const all = JSON.stringify([seen, await watcher.getSnapshot(room.id)]);
    assert.ok(all.includes("Search works"));
    for (const secret of ["thread-1", "hidden.ts", os.hostname()]) assert.ok(!all.includes(secret), secret);

    await refuses(403, watcher.joinRoom(room.id, { name: "Eve", kind: "human" }));
    await refuses(403, watcher.postMessage(room.id, { senderId: hostPerson.id, text: "x" }));
    await refuses(403, watcher.updateRoom(room.id, { status: "paused" }));
    await refuses(403, watcher.triggerTurn(room.id));
    await refuses(409, watcher.requestAccess(room.id, "Eve"));
    const diff = await fetch(`${url}/rooms/${room.id}/participants/${hostAi.id}/changes?token=${watchToken}`);
    assert.equal(diff.status, 403);
    assert.equal((await fetch(`${url}/join/${room.id}?token=${watchToken}`)).status, 403);
  });
});

describe("The host stays in control", () => {
  it("removing someone cuts them off at once and frees their tasks", async () => {
    const { room, host, letIn, hostPerson } = await setup();
    const leo = await letIn("Leo");
    let gone = false;
    const driver: AgentDriver = { start: async () => ({ threadId: "t", text: "ok" }), send: async () => ({ threadId: "t", text: "ok" }) };
    const worker = new AgentWorker({ client: leo.client, roomId: room.id, name: "Leo's other AI", project: ".", driver, onGone: () => (gone = true) });
    cleanup.push(() => worker.stop());
    await worker.start();
    const task = await host.createTask(room.id, { assignedById: hostPerson.id, title: "Search", assigneeId: leo.ai.id });

    await host.removeMember(room.id, leo.memberId);
    await waitFor(() => gone);
    await refuses(401, leo.client.getSnapshot(room.id));
    const snap = await host.getSnapshot(room.id);
    assert.ok(!snap.participants.some((p) => /Leo/.test(p.name)));
    assert.equal(snap.tasks.find((t) => t.id === task.id)!.assigneeId, undefined);
    assert.deepEqual((await host.getAccess(room.id)).members, []);
  });

  it("new links make the old ones useless without throwing anyone out", async () => {
    const { room, host, invite, watcher, letIn } = await setup();
    const leo = await letIn("Leo");
    const stream = watcher.subscribe(room.id, () => {});
    cleanup.push(() => stream.close());
    await stream.ready;
    const fresh = await host.resetLinks(room.id);
    await refuses(401, invite.getAccess(room.id));
    await refuses(401, watcher.getSnapshot(room.id));
    assert.equal((await leo.client.getAccess(room.id)).inviteToken, fresh.inviteToken);
  });

  it("remembers who is in after a restart, and keeps the files private", async () => {
    const dataDir = path.join(tempDir(), "data");
    const first = await setup(dataDir);
    const leo = await first.letIn("Leo");
    await first.server.close();
    const again = new RoomServer({ port: 0, dataDir });
    cleanup.push(() => again.close());
    const { url } = await again.listen();
    const client = new RoomClient({ serverUrl: url, token: leo.key });
    assert.equal((await client.getAccess(first.room.id)).name, "Leo");
    const file = path.join(dataDir, "rooms", first.room.id, "room.json");
    assert.ok(!fs.readFileSync(file, "utf8").includes(leo.key));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o077, 0);
      assert.equal(fs.statSync(dataDir).mode & 0o077, 0);
    }
  });

  it("strangers can't start or list projects on a host's server", async () => {
    const server = new RoomServer({ port: 0, dataDir: null, adminToken: "s3cret" });
    cleanup.push(() => server.close());
    const { url } = await server.listen();
    const anyone = new RoomClient({ serverUrl: url });
    await refuses(401, anyone.createRoom({ task: "Mine now" }));
    await refuses(401, anyone.listRooms());
    assert.equal(((await (await fetch(`${url}/health`)).json()) as { open: boolean }).open, false);
  });
});

describe("Listening", () => {
  it("answers at once when there is news, and otherwise holds on without a stream", async () => {
    const server = new RoomServer({ port: 0, dataDir: null, pollHoldMs: 300 });
    const { room, host, url, joinToken, hostPerson } = await setup(null, server);
    const ask = async (query: string) => {
      const res = await fetch(`${url}/rooms/${room.id}/events?${query}`, { headers: { Authorization: `Bearer ${joinToken}` } });
      assert.match(res.headers.get("content-type")!, /application\/json/);
      return (await res.json()) as { events: RoomEvent[]; lastEventId: string; reset?: boolean };
    };
    const { lastEventId } = await ask("");
    const started = Date.now();
    const quiet = await ask(`after=${lastEventId}`);
    assert.deepEqual([quiet.events, quiet.reset], [[], undefined]);
    assert.ok(Date.now() - started >= 280);

    const waiting = ask(`after=${lastEventId}`);
    await host.postMessage(room.id, { senderId: hostPerson.id, text: "News" });
    const news = await waiting;
    assert.ok(news.events.some((e) => e.type === "message.created"));
    assert.deepEqual((await ask(`after=${news.lastEventId}&wait=0`)).events, []);
    assert.equal((await ask("after=1")).reset, true);
  });
});

describe("Other websites", () => {
  it("can't read responses, frame the page or post without JSON", async () => {
    const { url } = await setup();
    const page = await fetch(`${url}/`, { headers: { Origin: "https://evil.example" } });
    assert.equal(page.headers.get("access-control-allow-origin"), null);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'.*frame-ancestors 'none'/);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const post = await fetch(`${url}/rooms`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"task":"x"}' });
    assert.equal(post.status, 415);
  });
});

describe("The command a teammate pastes", () => {
  it("asks once, waits for the host, and needs no asking the next time", async () => {
    const { room, host, url } = await setup();
    const { inviteToken } = await host.getAccess(room.id);
    const dir = tempDir();
    const bin = fakeT3(dir, alwaysSays("[]"));
    const script = await (await fetch(`${url}/join/${room.id}?token=${inviteToken}&noOpen=1`)).text();
    const run = () => {
      const child = spawn(process.execPath, ["-"], {
        cwd: dir,
        env: { ...process.env, T3_BIN: bin, MULTIPLAYER_USER: "Leo", MULTIPLAYER_KEYS_FILE: path.join(dir, "keys.json") }
      });
      const said = { out: "", exited: false, how: "" };
      child.stdout.on("data", (d) => (said.out += d));
      child.stderr.on("data", (d) => (said.out += d));
      child.on("close", (code, signal) => {
        said.exited = true;
        said.how = String(signal ?? code);
      });
      child.stdin.end(script);
      cleanup.push(() => child.kill("SIGKILL"));
      return { child, said };
    };
    const joins = ({ said }: ReturnType<typeof run>) =>
      waitFor(online).catch(() => assert.fail(`${said.exited ? `It stopped (${said.how})` : "It's stuck"} after saying: ${said.out.replace(/token=[^&\s]+/g, "token")}`));
    const online = async () => (await host.getSnapshot(room.id)).participants.some((p) => p.name === "Leo's AI" && p.status !== "offline");

    const first = run();
    let access: AccessInfo;
    await waitFor(async () => (access = await host.getAccess(room.id)).requests!.length === 1);
    await waitFor(() => /Asked the host to let you in as Leo/.test(first.said.out));
    assert.equal(await online(), false);
    await host.answerRequest(room.id, access!.requests![0]!.id, true);
    await joins(first);
    await waitFor(() => /Your page/.test(first.said.out));
    assert.ok(!first.said.out.includes(inviteToken!));
    first.child.kill("SIGINT");
    await waitFor(() => first.said.exited);
    // Windows ends it without a goodbye, so there it's the server that notices.
    await waitFor(async () => !(await online()), process.platform === "win32" ? 45_000 : undefined);

    const second = run();
    await joins(second);
    assert.doesNotMatch(second.said.out, /Asked the host/);
  });

  it("says what to do when T3 Code's command is missing", async () => {
    const { room, host, url } = await setup();
    const { inviteToken } = await host.getAccess(room.id);
    const script = await (await fetch(`${url}/join/${room.id}?token=${inviteToken}&noOpen=1`)).text();
    const child = spawn(process.execPath, ["-"], { env: { ...process.env, T3_BIN: "/nope/t3" } });
    let out = "";
    child.stderr.on("data", (d) => (out += d));
    child.stdin.end(script);
    const code = await new Promise((r) => child.on("close", r));
    assert.equal(code, 1);
    assert.match(out, /T3 Code wasn't found on this computer/);
    assert.deepEqual((await host.getAccess(room.id)).requests, []);
  });
});
