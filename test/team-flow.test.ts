import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { RoomClient } from "../src/client.js";
import { Participant, RoomEvent, TurnAssignment } from "../src/protocol.js";
import { RoomServer, RoomServerOptions } from "../src/server.js";
import { AgentDriver, AgentTurnResult, SendThreadOptions, StartThreadOptions } from "../src/t3-driver.js";
import { T3Progress, createT3Runner } from "../src/t3-run.js";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-flow-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(options: RoomServerOptions = {}, maxTurns = 0) {
  const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null, reportWindowMs: 40, ...options });
  cleanup.push(() => server.close());
  const { url } = await server.listen();
  const base = new RoomClient({ serverUrl: url });
  const { room, joinToken } = await base.createRoom({ name: "Flow", task: "Ship it", turnPolicy: "lead", maxTurns });
  const client = base.withToken(joinToken);
  const join = async (name: string, kind: "agent" | "human", ownerName?: string) =>
    (await client.joinRoom(room.id, { name, kind, ownerName })).participant;
  const post = (route: string, body: unknown, method = "POST") =>
    fetch(`${url}/rooms/${room.id}${route}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${joinToken}` },
      body: JSON.stringify(body)
    });
  const turns: TurnAssignment[] = [];
  let heard = 0;
  const sub = client.subscribe(room.id, (ev: RoomEvent) => {
    heard = Number(ev.id);
    if (ev.type === "turn.assigned") turns.push(ev.data as TurnAssignment);
  });
  cleanup.push(() => sub.close());
  await sub.ready;
  /** Until everything that has happened so far has been heard here too. */
  const arrive = async () => {
    const res = await fetch(`${url}/rooms/${room.id}/events`, { headers: { Authorization: `Bearer ${joinToken}` } });
    const { lastEventId } = (await res.json()) as { lastEventId: string };
    await waitFor(() => heard >= Number(lastEventId));
  };
  return { server, url, room, joinToken, client, join, post, turns, arrive };
}

describe("Lead mode runs the team side by side", () => {
  it("starts everyone at once, starts their tasks, and gathers reports into one lead turn", async () => {
    const { client, room, join, turns, arrive } = await setup({ reportWindowMs: 300 });
    const lead = await join("Lead", "agent");
    const a = await join("Ana", "agent");
    const b = await join("Ben", "agent");
    const human = await join("Noor", "human");
    await client.setLead(room.id, lead.id);

    await client.postMessage(room.id, { senderId: human.id, text: "Let's go." });
    await arrive();
    assert.equal(turns.at(-1)!.participantId, lead.id);
    let snap = await client.getSnapshot(room.id);

    for (const [name, title] of [["Ana", "API"], ["Ben", "UI"], ["Lead", "Glue"]] as const) {
      await client.createTask(room.id, { assignedById: lead.id, assigneeName: name, title });
    }
    const said = await client.postMessage(room.id, { senderId: lead.id, text: "@Ana takes the API, @Ben the UI." });
    assert.deepEqual(said.assignedTurns.map((t) => t.participantId), [a.id, b.id, lead.id]);
    snap = await client.getSnapshot(room.id);
    assert.ok(snap.tasks.every((t) => t.status === "in_progress"));

    // The lead can't call it done while others are still working
    await client.postMessage(room.id, { senderId: lead.id, text: "My part is finished.", done: true });
    assert.equal((await client.getSnapshot(room.id)).room.status, "open");

    await arrive();
    const before = turns.length;
    await client.postMessage(room.id, { senderId: a.id, text: "API is up." });
    await client.postMessage(room.id, { senderId: b.id, text: "UI is up." });
    await waitFor(() => turns.length > before);
    await new Promise((r) => setTimeout(r, 400)); // and no second one
    const leadTurns = turns.slice(before);
    assert.deepEqual(leadTurns.map((t) => t.participantId), [lead.id]);
    assert.match(leadTurns[0]!.reason, /nobody else is working/);

    await client.postMessage(room.id, { senderId: lead.id, text: "All good.", done: true });
    assert.equal((await client.getSnapshot(room.id)).room.status, "paused");
  });

  it("lets the lead react while a slow teammate is still busy", async () => {
    const { client, room, join, turns } = await setup();
    const lead = await join("Lead", "agent");
    const a = await join("Ana", "agent");
    await join("Ben", "agent");
    await client.setLead(room.id, lead.id);
    await client.triggerTurn(room.id, {});
    await client.postMessage(room.id, { senderId: lead.id, text: "@Ana and @Ben, go." });
    await client.postMessage(room.id, { senderId: a.id, text: "Quick one, done." });
    await waitFor(() => /Ana reported back/.test(turns.at(-1)?.reason ?? ""));
    assert.match(turns.at(-1)!.reason, /Ana reported back; still working: Ben/);
    // Nothing to hand out yet: passing must not pause or wake anyone
    await client.passTurn(room.id, lead.id);
    assert.equal((await client.getSnapshot(room.id)).room.status, "open");
  });

  it("stops after an error instead of retrying in a loop", async () => {
    const { client, room, join, turns, arrive } = await setup();
    const lead = await join("Lead", "agent");
    const a = await join("Ana", "agent");
    await client.setLead(room.id, lead.id);
    await client.triggerTurn(room.id, {});
    await client.postMessage(room.id, { senderId: lead.id, text: "@Ana go." });
    await arrive();
    const before = turns.length;
    await client.passTurn(room.id, a.id, undefined, "error: Usage limit reached");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(turns.length, before);
    const last = (await client.getMessages(room.id)).at(-1)!;
    assert.equal(last.text, "Ana hit a problem: Usage limit reached");
    assert.deepEqual([last.metadata?.error, last.metadata?.participantId], [true, a.id]);
  });

  it("waits for approval, then starts exactly the approved tasks and reopens a paused room", async () => {
    const { client, room, join, turns, arrive } = await setup({}, 2);
    const lead = await join("Lead", "agent", "Noor");
    const a = await join("Ana's AI", "agent", "Ana");
    const human = await join("Ana", "human");
    await client.setLead(room.id, lead.id);
    const task = await client.createTask(room.id, { assignedById: lead.id, assigneeName: "Ana's AI", title: "API" });
    const same = await client.createTask(room.id, { assignedById: lead.id, assigneeName: "Ana's AI", title: "api" });
    assert.equal(same.id, task.id, "a repeated assignment is not a second task");

    const said = await client.postMessage(room.id, { senderId: lead.id, text: "@Ana's AI please." });
    assert.equal(said.assignedTurns.length, 0);
    const { asks } = (await client.getSnapshot(room.id)).participants.find((p) => p.id === a.id)!;
    assert.deepEqual(asks!.map((x) => [x.kind, x.from, x.text]), [["task", "Lead", "API"]], "one question, not two");

    // Out of turns: pauses, and pressing Start gives the team another batch
    await client.postMessage(room.id, { senderId: lead.id, text: "Waiting." });
    assert.equal((await client.getSnapshot(room.id)).room.status, "paused");
    await client.triggerTurn(room.id, { participantId: a.id, taskIds: [task.id], requestedById: human.id });
    await arrive();
    assert.equal(turns.at(-1)!.participantId, a.id);
    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.room.status, "open");
    assert.ok(snap.room.maxTurns > snap.room.turnCount);
    assert.equal(snap.tasks[0]!.status, "in_progress");
  });

  it("deletes tasks for everyone", async () => {
    const { client, room, join, post } = await setup();
    const human = await join("Noor", "human");
    const task = await client.createTask(room.id, { assignedById: human.id, title: "Oops" });
    assert.equal((await post(`/tasks/${task.id}`, undefined, "DELETE")).status, 200);
    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.tasks.length + snap.artifact.entries.length, 0);
  });
});

describe("Presence", () => {
  it("follows the open page and hands on work when an AI disappears", async () => {
    const { client, room, join, turns } = await setup({ presenceGraceMs: 400 });
    const human = await join("Noor", "human");
    const lead = await join("Lead", "agent");
    const a = await join("Ana", "agent");
    await client.setLead(room.id, lead.id);
    const status = async (p: Participant) =>
      (await client.getSnapshot(room.id)).participants.find((x) => x.id === p.id)!.status;
    const open = async (p: Participant) => {
      const sub = client.subscribe(room.id, () => {}, { participantId: p.id, reconnect: false });
      await sub.ready;
      return sub;
    };

    // A reload is not a departure
    (await open(human)).close();
    const again = await open(human);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(await status(human), "online");
    again.close();
    await waitFor(async () => (await status(human)) === "offline");
    const back = await open(human);
    assert.equal(await status(human), "online");
    back.close();

    const page = await open(a);
    await client.triggerTurn(room.id, {});
    await client.postMessage(room.id, { senderId: lead.id, text: "@Ana go." });
    page.close();
    await waitFor(async () => (await status(a)) === "offline");
    await waitFor(() => /Ana disconnected before finishing/.test(turns.at(-1)?.reason ?? ""));
  });

  it("starts with nobody online after a restart and replays what a client missed", async () => {
    const dataDir = tempDir();
    const first = new RoomServer({ host: "127.0.0.1", port: 0, dataDir });
    const { url, port } = await first.listen();
    const { room, joinToken } = await new RoomClient({ serverUrl: url }).createRoom({ task: "Keep going" });
    const client = new RoomClient({ serverUrl: url, token: joinToken });
    const agent = (await client.joinRoom(room.id, { name: "Ana", kind: "agent" })).participant;
    const seen: string[] = [];
    const sub = client.subscribe(room.id, (ev) => seen.push(ev.type), { participantId: agent.id });
    cleanup.push(() => sub.close());
    await sub.ready;
    await client.heartbeat(room.id, { participantId: agent.id, status: "thinking" });
    await waitFor(() => seen.length > 0);
    await first.close();

    const second = new RoomServer({ host: "127.0.0.1", port, dataDir });
    cleanup.push(() => second.close());
    const loaded = second.store.getParticipant(room.id, agent.id)!;
    assert.deepEqual([loaded.status, loaded.activity], ["offline", undefined]);
    await second.listen();
    // The first request may still go out on a connection the old server closed
    await waitFor(() => client.updateRoom(room.id, { name: "Renamed" }).then(() => true, () => false));
    await waitFor(() => seen.includes("room.updated"));
    await waitFor(() => second.store.getParticipant(room.id, agent.id)!.status === "online");
  });
});

describe("Live progress", () => {
  it("shows the AI's notes while it works and clears them with the reply", async () => {
    const { client, room, join } = await setup();
    const human = await join("Noor", "human");
    let finish!: () => void;
    class SlowDriver implements AgentDriver {
      prompts: string[] = [];
      async start(options: StartThreadOptions): Promise<AgentTurnResult> {
        this.prompts.push(options.message);
        const url = "https://app.t3.codes/threads/e/t1";
        options.onProgress?.({ threadId: "t1", url, text: "Reading the code" });
        await new Promise((r) => setTimeout(r, 40));
        options.onProgress?.({ threadId: "t1", url, text: "Writing tests [CLAIM: a.ts]", needsInput: true });
        await new Promise<void>((r) => (finish = r));
        return { threadId: "t1", text: "Here you go." };
      }
      send(options: SendThreadOptions): Promise<AgentTurnResult> {
        this.prompts.push(options.message);
        return Promise.reject(new Error("t3 thread send failed: Thread t1 stopped with status failed: Usage limit reached"));
      }
    }
    const driver = new SlowDriver();
    const worker = new AgentWorker({ client, roomId: room.id, name: "Noor's AI", ownerName: "Noor", project: ".", driver });
    cleanup.push(() => worker.stop());
    const agent = await worker.start();
    const chat = async () => (await client.getSnapshot(room.id)).tabs.find((t) => t.id === tab.id)!;
    const me = async () => (await client.getSnapshot(room.id)).participants.find((p) => p.id === agent.id)!;

    const tab = await client.createTab(room.id, { ownerId: human.id });
    await client.postTabMessage(room.id, tab.id, { senderId: human.id, text: "Hi" });
    await waitFor(async () => (await chat()).activity?.needsInput === true);
    const working = await chat();
    assert.deepEqual(working.activity!.steps, ["Reading the code", "Writing tests"]);
    assert.equal(working.threadUrl, "https://app.t3.codes/threads/e/t1");
    // A chat is its own thread, so the AI is still free for team work
    assert.deepEqual([(await me()).status, (await me()).threadId], ["online", undefined]);

    finish();
    const messages = async () => (await chat()).messages;
    await waitFor(async () => (await messages()).length === 2);
    await waitFor(async () => (await chat()).activity === undefined);

    // A failure is marked as one, in words the owner can use
    await client.postTabMessage(room.id, tab.id, { senderId: human.id, text: "And again" });
    await waitFor(async () => (await messages()).length === 4);
    const problem = (await messages()).at(-1)!;
    assert.deepEqual([problem.text, problem.metadata?.error], ["Usage limit reached", true]);
    assert.equal((await me()).status, "online");

    // Team work runs in a thread of its own that knows what was said here
    await client.triggerTurn(room.id, {});
    await waitFor(() => driver.prompts.length === 3);
    assert.match(driver.prompts[2]!, /You are: Noor's AI[\s\S]*Rules: [\s\S]*private chats[\s\S]*- Noor: Hi\n- You: Here you go\./);
    finish();
  });

  it("tells an AI already at work when the goal or the rules change", async () => {
    const { client, room } = await setup();
    const prompts: string[] = [];
    const reply = async (o: { message: string }) => {
      prompts.push(o.message);
      return { threadId: "t1", text: "OK." };
    };
    const worker = new AgentWorker({ client, roomId: room.id, name: "Ana", project: ".", driver: { start: reply, send: reply } });
    cleanup.push(() => worker.stop());
    await worker.start();
    const turn = async (body: object, n: number) => {
      await client.triggerTurn(room.id, body);
      await waitFor(async () => (await client.getMessages(room.id)).filter((m) => m.senderKind === "agent").length === n);
    };
    await turn({}, 1);
    await turn({}, 2);
    assert.doesNotMatch(prompts[1]!, /goal changed|rules changed/);
    await client.updateRoom(room.id, { task: "Ship version two", mode: "code" });
    await turn({}, 3);
    assert.match(prompts[2]!, /The rules changed[\s\S]*The goal changed[\s\S]*Ship version two/);
  });

  it("follows a real t3 process, including a question to the owner", async () => {
    const dir = tempDir();
    const bin = path.join(dir, "t3");
    // Same contract as the t3 CLI: thread id on stderr first, reply on stdout, exit 2 when it needs an answer.
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require("fs"); const [cmd, sub] = process.argv.slice(2); const log = ${JSON.stringify(path.join(dir, "log"))};
const seen = fs.existsSync(log) ? Number(fs.readFileSync(log, "utf8")) : 0;
if (sub === "show") {
  fs.writeFileSync(log, String(seen + 1));
  const waiting = seen < 4; const run = seen < 6 ? "r1" : null;
  console.log(JSON.stringify({ thread: { link: "https://t3/x", activeRunId: run, latestRunId: "r1", pendingRequestCount: waiting ? 1 : 0 },
    messages: [{ role: "user", runId: "r1", text: "hi" }, { role: "assistant", runId: "r1", text: run ? "Which database?" : "SQLite it is." }] }));
} else {
  console.error("Thread th-1");
  setTimeout(() => { console.error("Thread th-1 is waiting for an answer. Open it in T3 Code to respond."); process.exit(2); }, 250);
}
`,
      { mode: 0o755 }
    );
    const updates: T3Progress[] = [];
    const runner = createT3Runner({ spawn, bin, timeoutMs: 8000, pollMs: 40 });
    const result = await runner.turn({ message: "hi", onProgress: (p) => updates.push(p) });
    assert.deepEqual([result.threadId, result.text, result.waitingForInput], ["th-1", "SQLite it is.", false]);
    assert.ok(updates.some((u) => u.needsInput && u.text === "Which database?" && u.url === "https://t3/x"));
  });
});
