import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { RoomClient } from "../src/client.js";
import { PublicRoom } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";
import { AgentDriver, AgentTurnResult, SendThreadOptions, StartThreadOptions } from "../src/t3-driver.js";

const activeServers: RoomServer[] = [];
const activeWorkers: AgentWorker[] = [];

afterEach(async () => {
  while (activeWorkers.length > 0) {
    await activeWorkers.pop()!.stop();
  }
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

class MockDriver implements AgentDriver {
  readonly calls: Array<{ type: "start" | "send"; threadId: string; message: string }> = [];
  private seq = 0;
  private readonly responder: (
    callNum: number,
    message: string,
    type: "start" | "send"
  ) => Promise<string> | string;

  constructor(
    responder: (callNum: number, message: string, type: "start" | "send") => Promise<string> | string
  ) {
    this.responder = responder;
  }

  async start(options: StartThreadOptions): Promise<AgentTurnResult> {
    this.seq += 1;
    const threadId = `mock_thread_${this.seq}`;
    this.calls.push({ type: "start", threadId, message: options.message });
    const text = await this.responder(this.seq, options.message, "start");
    return { threadId, text };
  }

  async send(options: SendThreadOptions): Promise<AgentTurnResult> {
    this.seq += 1;
    this.calls.push({ type: "send", threadId: options.threadId, message: options.message });
    const text = await this.responder(this.seq, options.message, "send");
    return { threadId: options.threadId, text };
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("AgentWorker multi-agent integration", () => {
  it("runs a cross-machine 2-agent session with claims, incremental prompts, and [DONE] consensus", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    activeServers.push(server);
    const { url } = await server.listen();

    const base = new RoomClient({ serverUrl: url });
    const { room, joinToken } = await base.createRoom({
      name: "Health Endpoint Room",
      task: "Add GET /health and a test",
      mode: "code",
      maxTurns: 10
    });
    const client = base.withToken(joinToken);

    const driverA = new MockDriver((call) => {
      if (call === 1) {
        return "[CLAIM: src/health.ts]\nI will build GET /health returning { ok: true }. Can you take the test?";
      }
      return "[RELEASE: src/health.ts]\nSounds great—split agreed. [DONE]";
    });

    const driverB = new MockDriver((call) => {
      if (call === 1) {
        return "[CLAIM: test/health.test.ts]\nYes, I will write the integration test for /health.";
      }
      return "All set on my end too. [DONE]";
    });

    const workerA = new AgentWorker({
      client,
      roomId: room.id,
      name: "Agent A",
      role: "Backend",
      machine: "macbook-pro",
      project: "/repo/app",
      driver: driverA
    });
    const workerB = new AgentWorker({
      client,
      roomId: room.id,
      name: "Agent B",
      role: "Tester",
      machine: "linux-box",
      project: "/repo/app",
      driver: driverB
    });
    activeWorkers.push(workerA, workerB);

    await workerA.start();
    await workerB.start();

    let pausedRoom: PublicRoom | null = null;
    const sub = client.subscribe(room.id, (ev) => {
      if (ev.type === "room.updated") {
        const r = ev.data as PublicRoom;
        if (r.status === "paused") pausedRoom = r;
      }
    });
    await sub.ready;

    await client.triggerTurn(room.id, { participantName: "Agent A" });
    await waitFor(() => pausedRoom !== null);
    sub.close();

    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.room.status, "paused");
    assert.equal(snap.room.turnCount, 4);

    // Agent A started once, then continued via send() with only new messages
    assert.equal(driverA.calls.length, 2);
    assert.equal(driverA.calls[0]?.type, "start");
    assert.equal(driverA.calls[1]?.type, "send");
    assert.match(driverA.calls[1]!.message, /New room messages since your last turn/);
    assert.match(driverA.calls[1]!.message, /linux-box/);

    // Agent A released src/health.ts; Agent B still holds test/health.test.ts
    assert.deepEqual(
      snap.claims.map((c) => c.target),
      ["test/health.test.ts"]
    );

    // Consensus system message emitted
    const consensus = snap.messages.find((m) => m.kind === "consensus");
    assert.ok(consensus, "expected consensus message");
    assert.match(consensus.text, /goal is reached/);
  });

  it("supports human @mention targeting, [PASS], existing thread attachment, and error recovery", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    activeServers.push(server);
    const { url } = await server.listen();

    const base = new RoomClient({ serverUrl: url });
    const { room, joinToken } = await base.createRoom({
      task: "Triage a bug",
      maxTurns: 10
    });
    const client = base.withToken(joinToken);

    const failingDriver = new MockDriver(() => {
      throw new Error("simulated provider timeout");
    });
    const passDriver = new MockDriver(() => "[PASS]");
    const attachedDriver = new MockDriver(() => "Attached thread checking in—bug found in parser! [DONE]");

    const workerFail = new AgentWorker({
      client,
      roomId: room.id,
      name: "Flaky",
      project: ".",
      driver: failingDriver
    });
    const workerPass = new AgentWorker({
      client,
      roomId: room.id,
      name: "Quiet",
      project: ".",
      driver: passDriver
    });
    const workerAttached = new AgentWorker({
      client,
      roomId: room.id,
      name: "Investigator",
      project: ".",
      existingThreadId: "existing_thr_99",
      driver: attachedDriver
    });
    activeWorkers.push(workerFail, workerPass, workerAttached);

    await workerFail.start();
    await workerPass.start();
    await workerAttached.start();

    // Human mentions @Flaky -> Flaky throws -> auto-passes to Quiet -> Quiet [PASS]es -> Investigator answers!
    const human = (await client.joinRoom(room.id, { name: "Noureldin", kind: "human" })).participant;
    await client.postMessage(room.id, {
      senderId: human.id,
      text: "@Flaky can you check the parser?"
    });

    await waitFor(async () => {
      const msgs = await client.getMessages(room.id);
      return msgs.some((m) => m.senderName === "Investigator");
    });

    // Verify existingThreadId used send() directly without calling start()
    assert.equal(attachedDriver.calls.length, 1);
    assert.equal(attachedDriver.calls[0]?.type, "send");
    assert.equal(attachedDriver.calls[0]?.threadId, "existing_thr_99");

    // Quiet should NOT have posted any chat message because it returned [PASS]
    const msgs = await client.getMessages(room.id);
    assert.equal(msgs.some((m) => m.senderName === "Quiet"), false);
    assert.equal(msgs.some((m) => m.senderName === "Investigator"), true);
  });
});
