import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ClientError, RoomClient } from "../src/client.js";
import { RoomEvent } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";

const cleanupDirs: string[] = [];
const activeServers: RoomServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

async function startTestServer(opts?: { dataDir?: string | null; adminToken?: string }) {
  const server = new RoomServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: opts?.dataDir ?? null,
    adminToken: opts?.adminToken
  });
  activeServers.push(server);
  const info = await server.listen();
  return { server, info };
}

describe("RoomServer HTTP API, auth, persistence & claims", () => {
  it("enforces room join tokens and optional admin token", async () => {
    const { info } = await startTestServer({ adminToken: "super-secret-admin" });
    const unauthed = new RoomClient({ serverUrl: info.url });
    const admin = new RoomClient({ serverUrl: info.url, token: "super-secret-admin" });

    const health = await unauthed.health();
    assert.equal(health.status, "ok");

    await assert.rejects(
      () => unauthed.createRoom({ task: "Test auth" }),
      (err: unknown) => err instanceof ClientError && err.statusCode === 401
    );

    const created = await admin.createRoom({ task: "Protected room" });
    assert.ok(created.joinToken.length >= 20);

    // Wrong token rejected
    await assert.rejects(
      () => unauthed.withToken("wrong-token").getSnapshot(created.room.id),
      (err: unknown) => err instanceof ClientError && err.statusCode === 401
    );

    // Correct join token succeeds
    const snap = await unauthed.withToken(created.joinToken).getSnapshot(created.room.id);
    assert.equal(snap.room.task, "Protected room");
  });

  it("persists rooms, participants, claims, and messages across server restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "multiplayer-store-"));
    cleanupDirs.push(tmpDir);

    const { server: s1, info: i1 } = await startTestServer({ dataDir: tmpDir });
    const baseClient = new RoomClient({ serverUrl: i1.url });
    const created = await baseClient.createRoom({
      id: "persist-room",
      name: "Persistence Check",
      task: "Survive restart",
      mode: "code"
    });
    const c1 = baseClient.withToken(created.joinToken);
    const { participant } = await c1.joinRoom("persist-room", {
      name: "Alice",
      kind: "agent",
      machine: "mbp"
    });
    await c1.createClaim("persist-room", {
      participantId: participant.id,
      target: "src/server.ts"
    });
    await c1.postMessage("persist-room", {
      senderId: participant.id,
      text: "First persisted message"
    });

    await s1.close();
    activeServers.pop();

    // Boot a brand-new server pointing at the same dataDir
    const { info: i2 } = await startTestServer({ dataDir: tmpDir });
    const c2 = new RoomClient({ serverUrl: i2.url, token: created.joinToken });
    const snap = await c2.getSnapshot("persist-room");

    assert.equal(snap.room.name, "Persistence Check");
    assert.equal(snap.room.turnCount, 1);
    assert.equal(snap.participants.length, 1);
    assert.equal(snap.participants[0]?.name, "Alice");
    assert.equal(snap.claims.length, 1);
    assert.equal(snap.claims[0]?.target, "src/server.ts");
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.messages[0]?.seq, 1);
    assert.equal(snap.messages[0]?.text, "First persisted message");
  });

  it("prevents conflicting file claims and enforces owner release", async () => {
    const { info } = await startTestServer();
    const base = new RoomClient({ serverUrl: info.url });
    const { room, joinToken } = await base.createRoom({ task: "Code together", mode: "code" });
    const client = base.withToken(joinToken);

    const a = (await client.joinRoom(room.id, { name: "Alice", kind: "agent" })).participant;
    const b = (await client.joinRoom(room.id, { name: "Bob", kind: "agent" })).participant;

    await client.createClaim(room.id, { participantId: a.id, target: "src/health.ts" });

    // Bob cannot claim the same target (case-insensitive)
    await assert.rejects(
      () => client.createClaim(room.id, { participantId: b.id, target: "SRC/HEALTH.TS" }),
      (err: unknown) => err instanceof ClientError && err.statusCode === 409
    );

    // Bob cannot release Alice's claim
    await assert.rejects(
      () => client.releaseClaim(room.id, "src/health.ts", b.id),
      (err: unknown) => err instanceof ClientError && err.statusCode === 403
    );

    // Alice releases, then Bob can claim it
    await client.releaseClaim(room.id, "src/health.ts", a.id);
    const bobClaim = await client.createClaim(room.id, {
      participantId: b.id,
      target: "src/health.ts"
    });
    assert.equal(bobClaim.ownerName, "Bob");
  });

  it("coordinates turns across round-robin, @mentions, pass, leave, and maxTurns", async () => {
    const { info } = await startTestServer();
    const base = new RoomClient({ serverUrl: info.url });
    const { room, joinToken } = await base.createRoom({
      task: "3-agent coordination",
      turnPolicy: "mention-or-broadcast",
      maxTurns: 4
    });
    const client = base.withToken(joinToken);

    const a = (await client.joinRoom(room.id, { name: "Agent A", kind: "agent" })).participant;
    const b = (await client.joinRoom(room.id, { name: "Agent B", kind: "agent" })).participant;
    const c = (await client.joinRoom(room.id, { name: "Agent C", kind: "agent" })).participant;

    // 1. Agent A explicitly mentions Agent C -> jumps straight to C
    const r1 = await client.postMessage(room.id, {
      senderId: a.id,
      text: "@Agent C what do you think?"
    });
    assert.equal(r1.assignedTurns.length, 1);
    assert.equal(r1.assignedTurns[0]?.participantId, c.id);

    // 2. Agent C passes -> rotates cleanly to Agent A? Wait: A authored seq 1, so C passes to B!
    const passRes = await client.passTurn(room.id, c.id, r1.message.seq);
    assert.equal(passRes.nextTurn?.participantId, b.id);

    // 3. Agent B replies without mentions -> rotates to Agent C
    const r2 = await client.postMessage(room.id, {
      senderId: b.id,
      text: "I can handle the tests."
    });
    assert.equal(r2.assignedTurns[0]?.participantId, c.id);

    // 4. Agent C leaves while holding activeTurn -> automatically hands off to Agent A
    const events: RoomEvent[] = [];
    const sub = client.subscribe(room.id, (ev) => events.push(ev), { reconnect: false });
    await sub.ready;

    await client.leaveRoom(room.id, c.id);
    for (let i = 0; i < 200 && !events.some((e) => e.type === "turn.assigned"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    sub.close();

    const reassigned = events.find((e) => e.type === "turn.assigned");
    assert.ok(reassigned, "expected turn.assigned event after active agent left");
    assert.equal((reassigned.data as { participantId: string }).participantId, a.id);

    // 5. Two more agent messages reach maxTurns=4 and auto-pause the room
    await client.postMessage(room.id, { senderId: a.id, text: "Turn 3" });
    const r4 = await client.postMessage(room.id, { senderId: b.id, text: "Turn 4" });
    assert.equal(r4.assignedTurns.length, 0);

    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.room.status, "paused");
    assert.equal(snap.room.turnCount, 4);
    assert.ok(snap.messages.some((m) => m.senderKind === "system" && m.text.includes("paused for you to check in")));
  });

  it("auto-pauses the room when all eligible agents pass or fail", async () => {
    const { info } = await startTestServer();
    const base = new RoomClient({ serverUrl: info.url });
    const { room, joinToken } = await base.createRoom({ task: "Pass check", maxTurns: 10 });
    const client = base.withToken(joinToken);

    const a = (await client.joinRoom(room.id, { name: "Agent A", kind: "agent" })).participant;
    const b = (await client.joinRoom(room.id, { name: "Agent B", kind: "agent" })).participant;

    await client.triggerTurn(room.id, { participantId: a.id });
    const p1 = await client.passTurn(room.id, a.id, 0, "error: simulated failure");
    assert.equal(p1.nextTurn?.participantId, b.id);

    const p2 = await client.passTurn(room.id, b.id, 0);
    assert.equal(p2.nextTurn, null);

    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.room.status, "paused");
    assert.ok(snap.messages.some((m) => m.text.includes("simulated failure")));
    assert.ok(snap.messages.some((m) => m.text.includes("so they paused")));
  });
});
