import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { readChanges } from "../src/changes.js";
import { RoomClient } from "../src/client.js";
import { ChatTab, ModelChoice, RoomEvent, TurnAssignment, defaultRules, parseAgentDirectives } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";
import { AgentDriver, AgentTurnResult, SendThreadOptions, StartThreadOptions } from "../src/t3-driver.js";
import { createT3Runner } from "../src/t3-run.js";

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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mp-t3-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(task = "Collaborate on Flow with teammates and their T3 Code AIs.") {
  const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null, reportWindowMs: 30 });
  cleanup.push(() => server.close());
  const { url } = await server.listen();
  const base = new RoomClient({ serverUrl: url });
  const { room, joinToken } = await base.createRoom({ name: "Flow", task, mode: "code", turnPolicy: "lead", maxTurns: 0 });
  const client = base.withToken(joinToken);
  const turns: TurnAssignment[] = [];
  const sub = client.subscribe(room.id, (ev: RoomEvent) => {
    if (ev.type === "turn.assigned") turns.push(ev.data as TurnAssignment);
  });
  cleanup.push(() => sub.close());
  await sub.ready;
  const connect = async (name: string, driver: AgentDriver) => {
    const worker = new AgentWorker({ client, roomId: room.id, name: `${name}'s AI`, ownerName: name, project: ".", driver });
    cleanup.push(() => worker.stop());
    return worker.start();
  };
  const person = async (name: string) => (await client.joinRoom(room.id, { name, kind: "human" })).participant;
  const chat = async (id: string): Promise<ChatTab> =>
    (await client.getSnapshot(room.id)).tabs.find((t) => t.id === id)!;
  return { url, room, client, turns, connect, person, chat };
}

type Call = { kind: "start" | "send"; threadId: string; message: string; title?: string; model?: string };

/** Answers like T3 Code would: every start is a new thread. */
class Threads implements AgentDriver {
  calls: Call[] = [];
  configured: Array<[string, ModelChoice | undefined]> = [];
  private n = 0;
  constructor(private readonly reply: (call: Call) => string | Promise<string>) {}

  async start(o: StartThreadOptions): Promise<AgentTurnResult> {
    const call: Call = { kind: "start", threadId: `t${++this.n}`, message: o.message, title: o.title, model: o.model };
    this.calls.push(call);
    return { threadId: call.threadId, text: await this.reply(call) };
  }
  async send(o: SendThreadOptions): Promise<AgentTurnResult> {
    const call: Call = { kind: "send", threadId: o.threadId, message: o.message };
    this.calls.push(call);
    return { threadId: o.threadId, text: await this.reply(call) };
  }
  async models(): Promise<ModelChoice[]> {
    return [{ provider: "codex", model: "gpt-5" }];
  }
  async configure(threadId: string, choice?: ModelChoice): Promise<ModelChoice> {
    this.configured.push([threadId, choice]);
    return choice ?? { provider: "claudeAgent", model: "claude-opus-5-6" };
  }
}

describe("Works like T3 Code", () => {
  it("does what it's asked by default instead of stopping at a plan", () => {
    assert.match(defaultRules("code", "lead"), /only stop at a plan when someone asks for one/);
    const parsed = parseAgentDirectives("[GOAL: A recipe app]\nOn it.");
    assert.deepEqual([parsed.goal, parsed.cleanText], ["A recipe app", "On it."]);
  });

  it("starts a project from the first chat message: goal, tasks and teammates' work", async () => {
    const { client, room, connect, person, chat } = await setup();
    const lead = new Threads(({ message }) =>
      message.includes("PRIVATE CHAT")
        ? "[GOAL: A recipe app]\n[ASSIGN: @Ben's AI | Build the API]\nI'll do the page myself."
        : "[PASS]"
    );
    const ben = new Threads(() => "[COMPLETE: Build the API]\nThe API is up.");
    const leadAgent = await connect("Ana", lead);
    await client.setLead(room.id, leadAgent.id);
    await connect("Ben", ben);
    const ana = await person("Ana");
    const tab = await client.createTab(room.id, { ownerId: ana.id });

    await client.postTabMessage(room.id, tab.id, { senderId: ana.id, text: "Let's build a recipe app" });
    const waiting = () => client.getSnapshot(room.id).then((s) => s.participants.find((p) => p.asks));
    await waitFor(async () => Boolean(await waiting()));
    assert.equal(ben.calls.length, 0, "Ben hasn't agreed yet");
    const benAgent = (await waiting())!;
    assert.deepEqual([benAgent.name, benAgent.asks!.length, benAgent.asks![0]!.from, benAgent.asks![0]!.text], ["Ben's AI", 1, "Ana's AI", "Build the API"]);
    await client.answerAsk(room.id, benAgent.id, benAgent.asks![0]!.id, true);
    await waitFor(async () => (await client.getSnapshot(room.id)).tasks[0]?.status === "done");

    const snap = await client.getSnapshot(room.id);
    assert.equal(snap.room.task, "A recipe app");
    assert.ok(snap.messages.some((m) => m.text === "Goal: A recipe app"));
    assert.match(lead.calls[0]!.message, /has no goal yet[\s\S]*Ana says:\nLet's build a recipe app$/);
    assert.equal(lead.calls[0]!.title, "Let's build a recipe app");
    assert.match(ben.calls[0]!.message, /Shared Task:\nA recipe app/);
    assert.match((await chat(tab.id)).messages.at(-1)!.text, /I'll do the page myself\.\nAssigned @Ben's AI: Build the API/);
  });

  it("gives every chat its own thread and runs them side by side", async () => {
    const { client, room, connect, person, chat } = await setup("Ship it");
    const waiting: Array<() => void> = [];
    const driver = new Threads(async (call) => {
      if (call.message.endsWith("slow question")) await new Promise<void>((r) => waiting.push(r));
      return `From ${call.threadId}`;
    });
    await connect("Ana", driver);
    const ana = await person("Ana");
    const [one, two] = [
      await client.createTab(room.id, { ownerId: ana.id }),
      await client.createTab(room.id, { ownerId: ana.id })
    ];
    const ask = (tab: ChatTab, text: string) => client.postTabMessage(room.id, tab.id, { senderId: ana.id, text });

    await ask(one, "slow question");
    await waitFor(() => waiting.length === 1);
    await ask(two, "quick question");
    await waitFor(async () => (await chat(two.id)).messages.length === 2);
    assert.match(driver.calls[1]!.message, /at the same time[\s\S]*Chat with Ana: slow question/);
    assert.equal((await chat(one.id)).messages.length, 1);
    waiting[0]!();
    await waitFor(async () => (await chat(one.id)).messages.length === 2);
    assert.deepEqual([(await chat(one.id)).threadId, (await chat(two.id)).threadId], ["t1", "t2"]);

    // Nothing happened in between, so the AI gets exactly what was typed
    await ask(two, "and then?");
    await waitFor(async () => (await chat(two.id)).messages.length === 4);
    assert.deepEqual([driver.calls[2]!.kind, driver.calls[2]!.threadId, driver.calls[2]!.message], ["send", "t2", "and then?"]);

    // Someone joins: the next message says there is help now
    await connect("Ben", new Threads(() => "[PASS]"));
    await ask(two, "go on");
    await waitFor(async () => (await chat(two.id)).messages.length === 6);
    assert.match(driver.calls.at(-1)!.message, /Other AIs connected now: Ben's AI\.[\s\S]*Ana says:\ngo on$/);
  });

  it("shows the model a chat runs on and switches it", async () => {
    const { client, room, connect, person, chat } = await setup("Ship it");
    const driver = new Threads(() => "OK.");
    const agent = await connect("Ana", driver);
    const ana = await person("Ana");
    const tab = await client.createTab(room.id, { ownerId: ana.id });
    const ask = async (id: string, count: number) => {
      await client.postTabMessage(room.id, id, { senderId: ana.id, text: "Hi" });
      await waitFor(async () => (await chat(id)).messages.length === count);
    };

    await ask(tab.id, 2);
    assert.deepEqual((await chat(tab.id)).model, { provider: "claudeAgent", model: "claude-opus-5-6" });
    const me = (await client.getSnapshot(room.id)).participants.find((p) => p.id === agent.id)!;
    assert.deepEqual(me.models, [{ provider: "codex", model: "gpt-5" }]);

    const gpt = { provider: "codex", model: "gpt-5" };
    await client.updateTab(room.id, tab.id, { model: gpt });
    await ask(tab.id, 4);
    assert.deepEqual(driver.configured.at(-1), ["t1", gpt]);

    // A new chat keeps the model used last, and names that could be mistaken for options are refused
    const next = await client.createTab(room.id, { ownerId: ana.id });
    assert.deepEqual(next.model, gpt);
    await ask(next.id, 2);
    assert.equal(driver.calls.at(-1)!.model, "gpt-5");
    await assert.rejects(client.updateTab(room.id, tab.id, { model: { provider: "codex", model: "--yolo" } }), /valid model/);
  });

  it("asks the lead for work when an AI joins a project that is under way", async () => {
    const { client, room, turns, connect } = await setup();
    const quiet = () => new Threads(() => "[PASS]");
    const lead = await connect("Ana", quiet());
    await client.setLead(room.id, lead.id);
    await connect("Ben", quiet());
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(turns.length, 0, "nothing to hand out before there is a goal");

    await client.updateRoom(room.id, { task: "A recipe app" });
    await connect("Cleo", quiet());
    const news = (await client.getSnapshot(room.id)).participants.find((p) => p.id === lead.id)!.asks!;
    assert.deepEqual([news.length, news[0]!.kind, news[0]!.text], [1, "news", "Cleo's AI just joined and has nothing to do."]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(turns.length, 0, "Ana decides whether her AI looks into it");
    await client.answerAsk(room.id, lead.id, news[0]!.id, true);
    await waitFor(() => turns.length === 1);
    assert.equal(turns[0]!.participantId, lead.id);
    assert.match(turns[0]!.reason, /Cleo's AI just joined.*Ana agreed/);
  });

  it("keeps someone's chats on their own AI while it is away", async () => {
    const { client, room, connect, person } = await setup("Ship it");
    const lead = await connect("Ana", new Threads(() => "OK."));
    await client.setLead(room.id, lead.id);
    const mine = (await client.joinRoom(room.id, { name: "Ben's AI", kind: "agent", ownerName: "Ben" })).participant;
    const ben = await person("Ben");
    const tab = await client.createTab(room.id, { ownerId: ben.id });
    await client.leaveRoom(room.id, mine.id);
    const res = await client.postTabMessage(room.id, tab.id, { senderId: ben.id, text: "Hi" });
    assert.equal(res.tabTurn, null);
  });
});

describe("Changes", () => {
  function repo(): string {
    const dir = tempDir();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" });
    git("init", "-b", "work");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
    git("add", ".");
    git("commit", "-m", "first");
    return dir;
  }

  it("counts edits, new files and leaves secrets unread", async () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n2\nthree\n");
    fs.writeFileSync(path.join(dir, "ä b.txt"), "new\n");
    fs.writeFileSync(path.join(dir, ".env.local"), "KEY=hunter2\n");
    fs.writeFileSync(path.join(dir, "ignored.txt"), "x\n");
    fs.writeFileSync(path.join(dir, "image.bin"), Buffer.from([0, 1, 2]));
    const { summary, patches } = (await readChanges(dir))!;
    assert.equal(summary.branch, "work");
    assert.deepEqual(
      summary.files.map((f) => [f.path, f.added, f.removed]).sort(),
      [[".env.local", 1, 0], ["a.txt", 2, 1], ["image.bin", 0, 0], ["ä b.txt", 1, 0]].sort()
    );
    assert.deepEqual(Object.keys(patches).sort(), ["a.txt", "ä b.txt"]);
    assert.match(patches["a.txt"]!, /^-two$/m);
    assert.doesNotMatch(JSON.stringify(patches), /hunter2/);
    assert.equal(await readChanges(tempDir()), null);
  });

  it("shares counts with the team and diffs on request", async () => {
    const { client, room, url } = await setup("Ship it");
    const worker = new AgentWorker({
      client,
      roomId: room.id,
      name: "Ana's AI",
      project: ".",
      driver: new Threads(() => "OK."),
      readChanges: async () => ({ summary: { branch: "ana", files: [{ path: "a.ts", added: 3, removed: 1 }] }, patches: { "a.ts": "+x" } })
    });
    cleanup.push(() => worker.stop());
    const me = await worker.start();
    const get = async () => (await client.getSnapshot(room.id)).participants.find((p) => p.id === me.id)!;
    await waitFor(async () => (await get()).changes?.files.length === 1);
    const token = (client as unknown as { token: string }).token;
    const route = `${url}/rooms/${room.id}/participants/${me.id}/changes`;
    assert.equal((await fetch(route)).status, 401);
    const body = (await (await fetch(`${route}?token=${token}`)).json()) as { patches: object };
    assert.deepEqual(body.patches, { "a.ts": "+x" });
  });
});

describe("t3 command line", () => {
  it("lists models used before and switches a thread's model", async () => {
    const bin = path.join(tempDir(), "t3");
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[1] === "list") console.log(JSON.stringify([
  { providerInstanceId: "codex", model: "gpt-5" }, { providerInstanceId: "codex", model: "gpt-5" }, { providerInstanceId: "claudeAgent", model: "opus" }]));
else if (args.includes("nope")) { console.error("Unknown model nope"); process.exit(1); }
else { const i = args.indexOf("--model"); console.log(JSON.stringify({ instanceId: "codex", model: i < 0 ? "gpt-5" : args[i + 1], options: [] })); }
`,
      { mode: 0o755 }
    );
    const runner = createT3Runner({ spawn, bin, timeoutMs: 4000, pollMs: 0 });
    assert.deepEqual(await runner.models("."), [
      { provider: "codex", model: "gpt-5" },
      { provider: "claudeAgent", model: "opus" }
    ]);
    assert.deepEqual(await runner.configure("t1"), { provider: "codex", model: "gpt-5" });
    assert.deepEqual(await runner.configure("t1", { provider: "codex", model: "o9" }), { provider: "codex", model: "o9" });
    const err = await runner.configure("t1", { provider: "codex", model: "nope" }).catch((e: unknown) => e);
    assert.equal(runner.explain(err), "Unknown model nope");
  });

  it("starts in a project nobody has chatted in with the model used last elsewhere", async () => {
    const bin = path.join(tempDir(), "t3");
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[1] === "list") console.log(JSON.stringify(args.includes("/used") ? [{ providerInstanceId: "codex", model: "gpt-5" }] : []));
else if (!args.includes("--model")) { console.error("Pass modelSelection: the project has no default model."); process.exit(1); }
else { console.error("Thread th1"); console.log("Hello from " + args[args.indexOf("--model") + 1]); }
`,
      { mode: 0o755 }
    );
    const run = (projects: string[]) => createT3Runner({ spawn, bin, timeoutMs: 4000, pollMs: 0, projects: async () => projects });
    assert.equal((await run(["/new", "/empty", "/used"]).turn({ project: "/new", message: "Hi" })).text, "Hello from gpt-5");
    const never = run(["/new"]);
    assert.match(never.explain(await never.turn({ project: "/new", message: "Hi" }).catch((e: unknown) => e)), /Send one message in T3 Code itself/);
  });
});
