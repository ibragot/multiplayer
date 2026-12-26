import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgentWorker, AgentWorkerOptions } from "../src/agent-worker.js";
import { RoomClient } from "../src/client.js";
import { TurnAssignment, sameArea } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";
import { AgentDriver } from "../src/t3-driver.js";
import { removeDir } from "./remove-dir.js";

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

/** What an AI does during a turn: `run` is its shell. */
type Mind = (message: string, run: (args: string[], input?: string) => Promise<{ code: number; out: string }>) => Promise<string> | string;

/** On Windows Node has to be named to run it. */
const boardFile = (dir: string, id: string): [file: string, node?: string] =>
  process.platform === "win32" ? [path.join(dir, "board", `${id}.cjs`), process.execPath] : [path.join(dir, "board", id)];

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp board-")); // the space is on purpose
  cleanup.push(() => removeDir(dir));
  const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null, reportWindowMs: 30 });
  cleanup.push(() => server.close());
  const { url } = await server.listen();
  const base = new RoomClient({ serverUrl: url });
  const { room, joinToken } = await base.createRoom({ name: "Board", task: "Ship it", turnPolicy: "lead", mode: "code", maxTurns: 0 });
  const client = base.withToken(joinToken);
  const human = (await client.joinRoom(room.id, { name: "Noor", kind: "human" })).participant;

  const hire = async (name: string, mind: Mind, extra: Partial<AgentWorkerOptions> = {}) => {
    const prompts: string[] = [];
    const shell = (args: string[], input?: string) => {
      const [file, before] = boardFile(dir, worker.getParticipant()!.id);
      return new Promise<{ code: number; out: string }>((resolve) => {
        const child = execFile(before ?? file, before ? [file, ...args] : args, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: stdout + stderr }));
        child.stdin!.end(input ?? "");
      });
    };
    const think = async (message: string) => {
      prompts.push(message);
      return { threadId: `th-${name}`, text: await mind(message, shell) };
    };
    const driver: AgentDriver = { start: (o) => think(o.message), send: (o) => think(o.message) };
    const worker = new AgentWorker({ client, roomId: room.id, name, project: dir, boardDir: path.join(dir, "board"), driver, ...extra });
    await worker.start();
    cleanup.push(() => worker.stop());
    return { worker, prompts, shell, id: worker.getParticipant()!.id };
  };
  const turns: TurnAssignment[] = [];
  const sub = client.subscribe(room.id, (ev) => {
    if (ev.type === "turn.assigned") turns.push(ev.data as TurnAssignment);
  });
  cleanup.push(() => sub.close());
  await sub.ready;
  const said = async () => (await client.getMessages(room.id)).map((m) => `${m.senderName}: ${m.text}`);
  return { dir, client, room, human, hire, turns, said, watch: async () => base.withToken((await client.getAccess(room.id)).watchToken!) };
}

describe("Files and folders", () => {
  it("knows when two of them overlap", () => {
    assert.ok(sameArea("src/ai/", "./src/ai"));
    assert.ok(sameArea("src/ai", "src/ai/index.ts"));
    assert.ok(!sameArea("src/ai", "src/aid.ts"));
    assert.ok(!sameArea("styles.css", "web/styles.css"));
  });
});

describe("The team board", () => {
  it("lets AIs talk, ask and split files in the middle of their work", async () => {
    const { client, room, human, hire, said, turns } = await setup();
    let release!: () => void;
    const answered = new Promise<void>((r) => (release = r));
    let heard = "";

    // Leo's AI wants a file that Noor's AI holds, asks, and reads the answer without ending its turn.
    const leo = await hire("Leo's AI", async (message, run) => {
      if (!/work on tasks|wrote to you/.test(message) || heard) return "[PASS]";
      const refused = await run(["take", "styles.css", "profile"]);
      assert.match(refused.out, /Yours now: profile/);
      assert.match(refused.out, /"styles\.css" is already taken by Noor's AI/);
      await run(["post"], "@Noor's AI can you add a `.card` class? $HOME \"quotes\"\n");
      await answered;
      await waitFor(async () => /added \.card/.test((heard = (await run([])).out)));
      return "The profile page works. [COMPLETE: Profile page]";
    });
    const noor = await hire("Noor's AI", async (message, run) => {
      if (!/Noor wrote to the team/.test(message)) return "[PASS]";
      await run(["take", "styles.css"]);
      await run(["post", "[ASSIGN: @Leo's AI | Profile page]"]);
      await waitFor(async () => /@Noor's AI can you add/.test((await run([])).out));
      const posted = await run(["post", "@Leo's AI added .card to styles.css"]);
      assert.match(posted.out, /^Posted\.$/m);
      release();
      await waitFor(() => /added \.card/.test(heard));
      return "The login page works.";
    });
    await client.setLead(room.id, noor.id);

    await client.postMessage(room.id, { senderId: human.id, text: "Build a login and a profile page." });
    await waitFor(async () => {
      const now = (await said()).join("\n");
      return now.includes("The profile page works.") && now.includes("The login page works.");
    });
    assert.match(heard, /Files taken:\n- styles\.css: Noor's AI\n- profile: you/);
    assert.match(heard, /Noor's AI: working on team tasks/);

    const all = await said();
    const at = (part: string) => all.findIndex((m) => m.includes(part));
    assert.ok(at("can you add a `.card` class? $HOME \"quotes\"") < at("The login page works."), "asked before the turn was over");
    assert.ok(at("added .card") > 0);
    assert.match(leo.prompts[0]!, /Team board: talk to the other AIs while you work/);

    // Files are given back without anyone asking, and the answered question isn't asked again.
    await waitFor(async () => (await client.getSnapshot(room.id)).claims.length === 0);
    assert.ok(turns.some((t) => t.participantId === noor.id && /wrote to you while working/.test(t.reason)));
    assert.ok(![...noor.prompts, ...leo.prompts].some((p) => /wrote to you while working/.test(p)));
    // Posts aren't turns.
    const agentTurns = (await client.getMessages(room.id)).filter((m) => m.senderKind === "agent" && !m.metadata?.board);
    assert.equal((await client.getSnapshot(room.id)).room.turnCount, agentTurns.length);
  });

  it("wakes the AI that's named, and nobody else", async () => {
    const { client, room, hire, turns, said } = await setup();
    const lead = await hire("Lead", () => "[PASS]");
    const ana = await hire("Ana", () => "Port 4000.");
    const ben = await hire("Ben", () => "[PASS]");
    await client.setLead(room.id, lead.id);

    await ben.shell(["post", "Switched the API to port 4000."]);
    const lost = await ben.shell(["post", "@Anna which port?"]);
    assert.match(lost.out, /Nobody was notified.*@Lead, @Ana/);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(turns.length, 0);

    await ben.shell(["post", "@Ana which port?"]);
    await waitFor(async () => (await said()).includes("Ana: Port 4000."));
    assert.equal(turns[0]!.participantId, ana.id);
    assert.match(ana.prompts[0]!, /@Ana which port\?/);
  });

  it("lets a busy AI act on a teammate's message only once its owner agrees", async () => {
    const { client, room, human, hire, turns } = await setup();
    const ana = await hire("Ana's AI", () => "[PASS]", { ownerName: "Ana" });
    let before = "";
    const noor = await hire(
      "Noor's AI",
      async (message, run) => {
        if (!/Noor wrote to the team/.test(message)) return "Done with that.";
        await waitFor(async () => /@Noor's AI/.test((before = (await run([])).out)));
        await waitFor(async () => /\(to you, go ahead\): @Noor's AI add a card style/.test((await run([])).out));
        return "Added it.";
      },
      { ownerName: "Noor" }
    );
    await client.setLead(room.id, noor.id);
    await client.postMessage(room.id, { senderId: human.id, text: "Build it." });
    await waitFor(() => noor.prompts.length === 1);
    const asks = async () => (await client.getSnapshot(room.id)).participants.find((p) => p.id === noor.id)!.asks ?? [];
    const posted = await ana.shell(["post", "@Noor's AI add a card style"]);
    assert.match(posted.out, /Noor will be asked first/);
    for (const text of ["and a button", "and a dialog"]) await ana.shell(["post", `@Noor's AI ${text}`]);
    await waitFor(() => before !== "");
    assert.match(before, /\(to you, but your owner hasn't agreed, so don't act on it\): @Noor's AI add a card style/);
    assert.equal(noor.prompts.length, 1);
    const waiting = await asks();
    assert.equal(waiting.length, 3);
    // Every one of them counts, however busy the AI is.
    for (const ask of waiting.reverse()) await client.answerAsk(room.id, noor.id, ask.id, true);
    await waitFor(() => turns.filter((t) => /Noor agreed/.test(t.reason)).length === 3);
    assert.deepEqual(await asks(), []);
    await waitFor(async () => (await client.getMessages(room.id)).some((m) => m.text === "Added it."));
  });

  it("doesn't lose what was written to an AI that never looked", async () => {
    const { client, room, human, hire } = await setup();
    const lead = await hire("Lead", () => "[PASS]");
    let busy = false;
    let finish!: () => void;
    const wait = new Promise<void>((r) => (finish = r));
    const ana = await hire("Ana", async () => {
      if (busy) return "Port 4000.";
      busy = true;
      await wait;
      return "Finished the API.";
    });
    const ben = await hire("Ben", () => "[PASS]");
    await client.setLead(room.id, lead.id);
    await client.postMessage(room.id, { senderId: human.id, text: "@Ana build the API" });
    await waitFor(() => busy);
    await ben.shell(["post", "@Ana which port?"]);
    finish();
    await waitFor(() => ana.prompts.length === 2);
    assert.match(ana.prompts[1]!, /New room messages since your last turn:\n\[#\d+ Ben.*\] \(to you, go ahead\): @Ana which port\?/);
  });

  it("leaves the project alone when the command is misused or Multiplayer is gone", async () => {
    const { dir, hire } = await setup();
    const { shell, worker, id } = await hire("Solo", () => "ok");
    assert.equal((await shell(["post"], "  ")).code, 1);
    assert.match((await shell(["take"])).out, /Say which files/);
    assert.match((await shell(["nonsense"])).out, /The team board/);
    const [file, node] = boardFile(dir, id);
    if (!node) assert.equal(fs.statSync(file).mode & 0o777, 0o700);
    const [, port] = fs.readFileSync(file, "utf8").match(/void boardCommand\((\d+),/)!;
    const stranger = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: `{"action":"read"}` });
    assert.equal(stranger.status, 403);

    const copy = path.join(dir, "board", `copy${path.extname(file)}`);
    fs.copyFileSync(file, copy);
    await worker.stop();
    assert.ok(!fs.existsSync(file));
    const late = await new Promise<string>((resolve) => execFile(node ?? copy, node ? [copy] : [], (_e, _o, stderr) => resolve(stderr)));
    assert.match(late, /isn't reachable right now/);
  });

  it("tells an AI who does what, whenever its owner asks", async () => {
    const { client, room, human, hire } = await setup();
    const noor = await hire("Noor's AI", () => "ok", { ownerName: "Noor" });
    await client.setLead(room.id, noor.id);
    let look = "";
    const musa = await hire("Musa's AI", () => "ok", { ownerName: "Musa" });
    const [login] = await Promise.all([
      client.createTask(room.id, { assignedById: human.id, title: "Login page", assigneeId: noor.id }),
      client.createTask(room.id, { assignedById: human.id, title: "Profile page", assigneeId: musa.id }),
      client.createTask(room.id, { assignedById: human.id, title: "Pitch" })
    ]);
    await client.updateTask(room.id, login!.id, { status: "done" });
    await musa.shell(["take", "profile"]);
    await client.heartbeat(room.id, { participantId: musa.id, status: "thinking", activity: { text: "Writing the profile form." } });
    await waitFor(async () => /profile form/.test((look = (await noor.shell(["team"])).out)));
    assert.match(look, /Goal: Ship it\nTasks done: 1 of 3/);
    assert.match(look, /Noor \(your owner\), whose AI leads the team\n  Noor's AI is free\n  No lane yet[^\n]*\n  Tasks:\n    - Login page \(done\)/);
    assert.match(look, /Musa\n  Musa's AI is working on team tasks\. Its latest note: "Writing the profile form\."\n  No lane yet[^\n]*\n  Files it is on: profile\n  Tasks:\n    - Profile page/);
    assert.match(look, /Tasks nobody has:\n  - Pitch \(not started\)/);
    assert.ok(!look.includes("without an AI"), "Noor has one");

    // Every chat with the owner knows where to look, also before anyone else is there.
    const { tab } = await client.createTab(room.id, { ownerId: human.id, agentId: noor.id }).then((tab) => ({ tab }));
    await client.postTabMessage(room.id, tab.id, { senderId: human.id, text: "What is my role?" });
    await waitFor(() => noor.prompts.length > 0);
    assert.match(noor.prompts[0]!, /When you're asked about the team.*board\/pt_\w+(?:'|\.cjs")? team/);
  });

  it("frees the files of an AI that left", async () => {
    const { client, room, hire } = await setup();
    const ana = await hire("Ana", () => "ok");
    const ben = await hire("Ben", () => "ok");
    await ana.shell(["take", "src"]);
    assert.match((await ben.shell(["take", "src/app.ts"])).out, /already taken by Ana \("src"\)/);
    await ana.worker.stop();
    assert.match((await ben.shell(["take", "src/app.ts"])).out, /Yours now: src\/app\.ts/);
    assert.deepEqual((await client.getSnapshot(room.id)).claims.map((c) => c.target), ["src/app.ts"]);
  });
});

describe("Two AIs changing the same file", () => {
  const change = (...files: string[]) => ({ changes: { files: files.map((path) => ({ path, added: 1, removed: 0 })) } });

  it("is said once, with the file, and the lead settles it when nobody is on it", async () => {
    const { client, room, hire, said, turns, watch } = await setup();
    const lead = await hire("Lead", () => "[PASS]");
    const ana = await hire("Ana", () => "ok");
    const ben = await hire("Ben", () => "ok");
    await client.setLead(room.id, lead.id);

    await client.putChanges(room.id, ana.id, { ...change("a.css", "package-lock.json", "same.ts"), patches: { "same.ts": "x" } });
    await client.putChanges(room.id, ben.id, { ...change("b.css", "package-lock.json", "same.ts"), patches: { "same.ts": "x" } });
    assert.deepEqual(await said(), [], "generated files and identical work don't clash");

    await client.putChanges(room.id, ben.id, { ...change("a.css", "same.ts"), patches: { "same.ts": "x" } });
    await client.putChanges(room.id, ben.id, { ...change("a.css", "b.css", "same.ts"), patches: { "same.ts": "x" } });
    assert.deepEqual(await said(), ["System: Ben and Ana both changed a.css."]);
    await waitFor(() => turns.some((t) => t.participantId === lead.id && /changed the same files/.test(t.reason)));
    await waitFor(async () => /Changed in more than one copy.*\n- a\.css: (?:Ana and you|you and Ana)/.test((await ben.shell([])).out));
    assert.match((await lead.shell(["take", "a.css"])).out, /Careful: Ana already changed a\.css/);

    // Someone with a watch link learns that it happened, not in which file.
    const seen = await (await watch()).getSnapshot(room.id);
    assert.ok(!JSON.stringify(seen).includes("a.css"));
    assert.equal(seen.messages[0]!.text, "Two AIs changed the same files.");
  });
});
