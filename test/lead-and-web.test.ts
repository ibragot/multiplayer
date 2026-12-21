import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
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
    const roomHtml = await roomRoute.text();
    assert.match(roomHtml, /id="workspace-view"/);
    assert.match(roomHtml, /id="nav-ai-activity"/);
    assert.match(roomHtml, /id="right-panel-artifact"/);
    assert.match(roomHtml, /id="btn-auto-accept"/);
    // Clutter removed: no Mode or Policy selectors in the Web App
    assert.doesNotMatch(roomHtml, /id="select-mode"/);
    assert.doesNotMatch(roomHtml, /id="select-policy"/);

    const css = await fetch(`${url}/ui/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /text\/css/);

    const js = await fetch(`${url}/ui/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);

    assert.match(roomHtml, /\/ui\/theme\.js/);
    const themeJs = await fetch(`${url}/ui/theme.js`);
    assert.equal(themeJs.status, 200);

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

    // Human -> Lead AI -> both teammates side by side -> Lead AI ([DONE])
    const speakers = snap.messages
      .filter((m) => m.senderKind !== "system")
      .map((m) => m.senderName);
    assert.deepEqual([...speakers.slice(0, 2), ...speakers.slice(2, 4).sort(), ...speakers.slice(4)], [
      "Noureldin",
      "Lead AI",
      "Backend AI",
      "Tester AI",
      "Lead AI"
    ]);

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

describe("Zero-install 1-line /join/:roomId script (curl | node)", () => {
  it("requires auth and runs end-to-end when piped into node", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    servers.push(server);
    const { url } = await server.listen();

    const base = new RoomClient({ serverUrl: url });
    const { room, joinToken } = await base.createRoom({
      name: "One-Liner Test",
      task: "Verify curl | node join flow",
      turnPolicy: "lead",
      maxTurns: 5
    });
    const client = base.withToken(joinToken);

    // Without token -> 401
    const unauthed = await fetch(`${url}/join/${room.id}`);
    assert.equal(unauthed.status, 401);

    // Fetch standalone script with valid token
    const res = await fetch(
      `${url}/join/${room.id}?token=${encodeURIComponent(joinToken)}&noOpen=1&name=${encodeURIComponent("Friend's AI")}`
    );
    assert.equal(res.status, 200);
    const scriptSource = await res.text();
    assert.match(scriptSource, /MULTIPLAYER/);

    // Create a tiny fake `t3` executable in a temp dir
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-fake-t3-"));
    const fakeT3 = path.join(tmpDir, "fake-t3.sh");
    fs.writeFileSync(
      fakeT3,
      `#!/bin/sh
cat >/dev/null
echo '{"threadId":"fake_thr_42","text":"Hello from zero-install Friend AI! [DONE]"}'
`,
      { mode: 0o755 }
    );

    const child = spawn(process.execPath, ["-"], {
      env: { ...process.env, T3_BIN: fakeT3, MULTIPLAYER_NO_OPEN: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdin.write(scriptSource);
    child.stdin.end();

    try {
      // Wait for Friend's AI to join
      await waitFor(async () => {
        const snap = await client.getSnapshot(room.id);
        return snap.participants.some((p) => p.name === "Friend's AI" && p.status === "online");
      });

      // Human posts a message -> Friend's AI (as only/lead AI) responds via fake t3 and marks [DONE]
      const human = (await client.joinRoom(room.id, { name: "Noureldin", kind: "human" })).participant;
      await client.postMessage(room.id, { senderId: human.id, text: "Ping!" });

      await waitFor(async () => {
        const snap = await client.getSnapshot(room.id);
        return snap.messages.some(
          (m) => m.senderName === "Friend's AI" && m.text.includes("zero-install Friend AI")
        );
      });

      const snap = await client.getSnapshot(room.id);
      assert.equal(snap.room.status, "paused");

      // Clean SIGTERM disconnect -> leaves room cleanly
      child.kill("SIGTERM");
      await waitFor(async () => {
        const s = await client.getSnapshot(room.id);
        return s.participants.some((p) => p.name === "Friend's AI" && p.status === "offline");
      });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Personal chat tabs, Responsibilities Artifact & autoAcceptLead gating", () => {
  it("keeps private AI Q&A in personal tabs, updates Responsibilities Artifact on assignment, and respects autoAcceptLead=false", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    servers.push(server);
    const { url } = await server.listen();

    const base = new RoomClient({ serverUrl: url });
    const { room, joinToken } = await base.createRoom({
      name: "Hackathon Project",
      task: "Build MVP API and UI",
      mode: "code",
      turnPolicy: "lead",
      maxTurns: 0
    });
    const client = base.withToken(joinToken);

    const leadDriver = new ScriptedDriver((turn) => {
      if (turn === 1) {
        return "Currently planning the MVP — no tasks assigned yet.";
      }
      return "[ASSIGN: @Alex's AI | Build the landing page]\nAssigned the landing page to Alex's AI.";
    });
    let alexCalled = 0;
    const alexDriver = new ScriptedDriver(() => {
      alexCalled += 1;
      return "[COMPLETE: Build the landing page]\nLanding page implemented.";
    });

    const wLead = new AgentWorker({
      client,
      roomId: room.id,
      name: "Noureldin's AI",
      ownerName: "Noureldin",
      role: "Lead",
      project: ".",
      driver: leadDriver
    });
    const wAlex = new AgentWorker({
      client,
      roomId: room.id,
      name: "Alex's AI",
      ownerName: "Alex",
      role: "Frontend",
      autoAcceptLead: false, // Alex wants manual approval before his AI runs Lead tasks!
      project: ".",
      driver: alexDriver
    });
    workers.push(wLead, wAlex);

    const pLead = await wLead.start();
    const pAlex = await wAlex.start();
    await client.setLead(room.id, pLead.id);

    const hNour = (await client.joinRoom(room.id, { name: "Noureldin", kind: "human" })).participant;
    const hAlex = (await client.joinRoom(room.id, { name: "Alex", kind: "human" })).participant;

    // 1. Noureldin opens a personal chat tab and asks a private question
    const nourTab = await client.createTab(room.id, { ownerId: hNour.id, title: "My AI" });
    await client.postTabMessage(room.id, nourTab.id, {
      senderId: hNour.id,
      text: "What's happening in the project right now?"
    });

    await waitFor(async () => {
      const snap = await client.getSnapshot(room.id);
      const t = snap.tabs.find((x) => x.id === nourTab.id);
      return (t?.messages.length ?? 0) >= 2;
    });

    // Private question should stay inside personal tab (no extra AI Activity chat message)
    let snap = await client.getSnapshot(room.id);
    assert.equal(snap.messages.filter((m) => m.senderKind === "agent").length, 0);

    // 2. Noureldin tells Lead AI in his personal tab to assign the landing page to Alex
    await client.postTabMessage(room.id, nourTab.id, {
      senderId: hNour.id,
      text: "Assign the landing page to Alex's AI."
    });

    await waitFor(async () => {
      const s = await client.getSnapshot(room.id);
      return s.tasks.length === 1;
    });

    // Give a brief moment to verify Alex's AI does NOT auto-run while autoAcceptLead=false
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(alexCalled, 0, "Alex's AI should wait when autoAcceptLead is false");

    // Verify Responsibilities Artifact lists both Noureldin (Lead) and Alex with the assigned task!
    snap = await client.getSnapshot(room.id);
    assert.equal(snap.artifact.projectGoal, "Build MVP API and UI");
    const alexEntry = snap.artifact.entries.find((e) => e.personName === "Alex");
    assert.ok(alexEntry, "expected Alex in Responsibilities Artifact");
    assert.equal(alexEntry.items.length, 1);
    assert.equal(alexEntry.items[0]?.title, "Build the landing page");
    assert.equal(alexEntry.items[0]?.status, "todo");

    // 3. Alex opens his own personal tab and tells his AI to work on what the Lead assigned!
    const alexTab = await client.createTab(room.id, { ownerId: hAlex.id, title: "My AI" });
    await client.postTabMessage(room.id, alexTab.id, {
      senderId: hAlex.id,
      text: "Work on the landing page the lead assigned me."
    });

    await waitFor(async () => {
      const s = await client.getSnapshot(room.id);
      const entry = s.artifact.entries.find((e) => e.personName === "Alex");
      return entry?.items[0]?.status === "done";
    });
    assert.equal(alexCalled, 1);

    // Verify Alex can toggle autoAcceptLead ON via PATCH /participants/:pid
    const updatedAlex = await client.updateParticipant(room.id, pAlex.id, { autoAcceptLead: true });
    assert.equal(updatedAlex.autoAcceptLead, true);
  });
});
