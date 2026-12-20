import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { RoomClient } from "../src/client.js";
import { PublicRoom, parseAgentDirectives } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";
import { AgentDriver, AgentTurnResult, SendThreadOptions, StartThreadOptions } from "../src/t3-driver.js";

const servers: RoomServer[] = [];
const workers: AgentWorker[] = [];

afterEach(async () => {
  while (workers.length > 0) {
    await workers.pop()!.stop();
  }
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

class ScriptedDriver implements AgentDriver {
  private turn = 0;
  readonly seenPrompts: string[] = [];
  private readonly fn: (turn: number, prompt: string) => string;

  constructor(fn: (turn: number, prompt: string) => string) {
    this.fn = fn;
  }

  async start(opts: StartThreadOptions): Promise<AgentTurnResult> {
    this.turn += 1;
    this.seenPrompts.push(opts.message);
    return { threadId: `thr_${this.turn}`, text: this.fn(this.turn, opts.message) };
  }

  async send(opts: SendThreadOptions): Promise<AgentTurnResult> {
    this.turn += 1;
    this.seenPrompts.push(opts.message);
    return { threadId: opts.threadId, text: this.fn(this.turn, opts.message) };
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("Companion Web App static serving & security", () => {
  it("serves SPA routes, CSS, JS, SVG, manifest, and blocks path traversal", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    servers.push(server);
    const { url } = await server.listen();

    const home = await fetch(`${url}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type") ?? "", /text\/html/);
    const html = await home.text();
    assert.match(html, /Multiplayer/);
    assert.match(html, /\/ui\/app\.js/);

    const roomRoute = await fetch(`${url}/r/rm_demo123`);
    assert.equal(roomRoute.status, 200);
    assert.match(await roomRoute.text(), /id="workspace-view"/);

    const css = await fetch(`${url}/ui/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /text\/css/);

    const js = await fetch(`${url}/ui/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);

    const icon = await fetch(`${url}/ui/icon.svg`);
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get("content-type") ?? "", /image\/svg\+xml/);

    const manifest = await fetch(`${url}/manifest.json`);
    assert.equal(manifest.status, 200);
    const parsedManifest = (await manifest.json()) as { name: string };
    assert.equal(parsedManifest.name, "Multiplayer for T3 Code");

    // Path traversal must be blocked
    const traversal = await fetch(`${url}/ui/..%2Fpackage.json`);
    assert.equal(traversal.status, 404);
  });
});

describe("Lead AI Coordinator mode & Task Board", () => {
  it("parses [ASSIGN] and [COMPLETE] directives", () => {
    const parsed = parseAgentDirectives(
      [
        "[ASSIGN: @Backend AI | Implement GET /health]",
        "[ASSIGN: @Tester AI | Add health integration test]",
        "Splitting this across both teammates now.",
        "[COMPLETE: Plan architecture]"
      ].join("\n")
    );
    assert.deepEqual(parsed.assignments, [
      { assigneeName: "Backend AI", title: "Implement GET /health" },
      { assigneeName: "Tester AI", title: "Add health integration test" }
    ]);
    assert.deepEqual(parsed.completions, ["Plan architecture"]);
    assert.equal(parsed.cleanText, "Splitting this across both teammates now.");
  });

  it("routes human prompt -> Lead AI -> assigned teammates -> back to Lead AI -> [DONE] and supports switching Lead", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    servers.push(server);
    const { url } = await server.listen();

    const base = new RoomClient({ serverUrl: url });
    const { room, joinToken } = await base.createRoom({
      name: "Lead Coordination Room",
      task: "Build and test /health",
      mode: "code",
      turnPolicy: "lead",
      maxTurns: 10
    });
    const client = base.withToken(joinToken);

    const leadDriver = new ScriptedDriver((turn) => {
      if (turn === 1) {
        return [
          "[ASSIGN: @Backend AI | Build GET /health]",
          "[ASSIGN: @Tester AI | Write /health test]",
          "@Backend AI please build the route, and @Tester AI please write the test."
        ].join("\n");
      }
      return "Both tasks are complete and verified. Ready for the team! [DONE]";
    });

    const backendDriver = new ScriptedDriver(
      () => "[COMPLETE: Build GET /health]\nImplemented GET /health returning 200 OK."
    );
    const testerDriver = new ScriptedDriver(
      () => "[COMPLETE: Write /health test]\nAdded and passed the /health test."
    );

    const wLead = new AgentWorker({
      client,
      roomId: room.id,
      name: "Lead AI",
      role: "Architect",
      machine: "noureldin-mbp",
      project: ".",
      driver: leadDriver
    });
    const wBackend = new AgentWorker({
      client,
      roomId: room.id,
      name: "Backend AI",
      role: "Backend",
      machine: "alex-mac",
      project: ".",
      driver: backendDriver
    });
    const wTester = new AgentWorker({
      client,
      roomId: room.id,
      name: "Tester AI",
      role: "QA",
      machine: "sam-linux",
      project: ".",
      driver: testerDriver
    });
    workers.push(wLead, wBackend, wTester);

    const pLead = await wLead.start();
    const pBackend = await wBackend.start();
    await wTester.start();

    await client.setLead(room.id, pLead.id);

    let pausedRoom: PublicRoom | null = null;
    const sub = client.subscribe(room.id, (ev) => {
      if (ev.type === "room.updated") {
        const r = ev.data as PublicRoom;
        if (r.status === "paused") pausedRoom = r;
      }
    });
    await sub.ready;

    // Human kicks off the room -> must route to Lead AI first!
    const human = (await client.joinRoom(room.id, { name: "Noureldin", kind: "human" })).participant;
    await client.postMessage(room.id, {
      senderId: human.id,
      text: "Let's ship GET /health with a test."
    });

    await waitFor(() => pausedRoom !== null);
    sub.close();

    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.room.status, "paused");

    // Verify speaking order: Human -> Lead AI -> Backend AI -> Tester AI -> Lead AI ([DONE])
    const speakers = snap.messages
      .filter((m) => m.senderKind !== "system")
      .map((m) => m.senderName);
    assert.deepEqual(speakers, ["Noureldin", "Lead AI", "Backend AI", "Tester AI", "Lead AI"]);

    // Verify Task Board recorded both assignments and marked both done
    assert.equal(snap.tasks.length, 2);
    assert.ok(snap.tasks.every((t) => t.status === "done"));
    assert.deepEqual(
      snap.tasks.map((t) => t.assigneeName),
      ["Backend AI", "Tester AI"]
    );

    // Verify Lead prompt told Lead AI it was the Lead coordinator
    assert.match(leadDriver.seenPrompts[0] ?? "", /YOU ARE THE LEAD AI COORDINATOR/);

    // Switch Lead to Backend AI, resume room, send human follow-up -> must route to Backend AI!
    await client.setLead(room.id, pBackend.id);
    await client.updateRoom(room.id, { status: "open" });

    const beforeCount = (await client.getMessages(room.id)).length;
    const follow = await client.postMessage(room.id, {
      senderId: human.id,
      text: "Now let's also add uptime to /health."
    });
    assert.equal(follow.assignedTurns.length, 1);
    assert.equal(follow.assignedTurns[0]?.participantId, pBackend.id);

    await waitFor(async () => (await client.getMessages(room.id)).length > beforeCount + 1);
  });
});
