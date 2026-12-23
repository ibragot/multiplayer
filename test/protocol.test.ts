import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAgentSpec } from "../src/cli.js";
import { Participant, headline, parseAgentDirectives, parseMentions } from "../src/protocol.js";
import { parseT3Output } from "../src/t3-driver.js";

function makeParticipant(name: string): Participant {
  const now = new Date().toISOString();
  return {
    id: `pt_${name.toLowerCase().replace(/\s+/g, "_")}`,
    roomId: "rm_test",
    name,
    kind: "agent",
    machine: "test-host",
    status: "online",
    joinedAt: now,
    lastSeenAt: now
  };
}

describe("parseMentions", () => {
  const roster = [
    makeParticipant("Agent A"),
    makeParticipant("Agent B"),
    makeParticipant("Codex"),
    makeParticipant("Noureldin")
  ];

  it("matches single-word and multi-word mentions", () => {
    const mentions = parseMentions("Hey @Agent A and @Codex, can you review this?", roster);
    assert.deepEqual(mentions.sort(), ["Agent A", "Codex"]);
  });

  it("matches quoted and slugified mentions case-insensitively", () => {
    const mentions = parseMentions('Looping in @"agent b" and @agent-a!', roster);
    assert.deepEqual(mentions.sort(), ["Agent A", "Agent B"]);
  });

  it("ignores unknown handles and email addresses", () => {
    const mentions = parseMentions("Email test@example.com or ping @UnknownPerson", roster);
    assert.deepEqual(mentions, []);
  });
});

describe("parseAgentDirectives", () => {
  it("parses [PASS]", () => {
    const d = parseAgentDirectives("  [PASS]  ");
    assert.equal(d.pass, true);
    assert.equal(d.done, false);
    assert.equal(d.cleanText, "");
  });

  it("takes the backticks around a tag away with it", () => {
    const said = parseAgentDirectives("`[COMPLETE: Schedule]`\nPushed `a.js`.\n`[ASSIGN: @Leo's AI | Footer]`\n``[DONE]``");
    assert.deepEqual([said.cleanText, said.completions, said.assignments[0]!.title, said.done], ["Pushed `a.js`.", ["Schedule"], "Footer", true]);
    assert.equal(parseAgentDirectives("`[PASS]`").pass, true);
  });

  it("extracts claims, releases, and [DONE]", () => {
    const raw = [
      "[CLAIM: src/routes/health.ts]",
      "[CLAIM: test/health.test.ts]",
      "I will implement the /health handler and unit test.",
      "[RELEASE: docs/plan.md]",
      "[DONE]"
    ].join("\n");

    const d = parseAgentDirectives(raw);
    assert.equal(d.pass, false);
    assert.equal(d.done, true);
    assert.deepEqual(d.claims, ["src/routes/health.ts", "test/health.test.ts"]);
    assert.deepEqual(d.releases, ["docs/plan.md"]);
    assert.equal(d.cleanText, "I will implement the /health handler and unit test.");
  });
});

describe("parseAgentSpec", () => {
  it("parses name and key=value attributes", () => {
    const spec = parseAgentSpec(
      "Alice:role=Backend:provider=codex:model=gpt-5:option=reasoningEffort=high:worktree=main:branch=feat/health"
    );
    assert.equal(spec.name, "Alice");
    assert.equal(spec.role, "Backend");
    assert.equal(spec.provider, "codex");
    assert.equal(spec.model, "gpt-5");
    assert.deepEqual(spec.options, ["reasoningEffort=high"]);
    assert.equal(spec.worktree, "main");
    assert.equal(spec.branch, "feat/health");
  });

  it("rejects unknown attributes", () => {
    assert.throws(() => parseAgentSpec("Alice:bogus=1"), /Unknown --agent attribute/);
  });
});

describe("parseT3Output", () => {
  it("parses JSON object with threadId and reply/text", () => {
    const res = parseT3Output(JSON.stringify({ threadId: "thr_123", reply: "Hello room!" }), "");
    assert.equal(res.threadId, "thr_123");
    assert.equal(res.text, "Hello room!");
  });

  it("parses nested thread + assistant messages format", () => {
    const res = parseT3Output(
      JSON.stringify({
        thread: { threadId: "thr_456" },
        messages: [
          { role: "user", text: "hi" },
          { role: "assistant", text: "Plan looks solid." }
        ]
      }),
      ""
    );
    assert.equal(res.threadId, "thr_456");
    assert.equal(res.text, "Plan looks solid.");
  });

  it("falls back to plain text stdout + stderr Thread line", () => {
    const res = parseT3Output("Let's add /health first.\n", "Thread thr_789\n");
    assert.equal(res.threadId, "thr_789");
    assert.equal(res.text, "Let's add /health first.");
  });
});

describe("Task titles", () => {
  it("are the first sentence of what the lead wrote", () => {
    assert.equal(headline("Build the schedule section. Your files: schedule.js only."), "Build the schedule section");
    assert.equal(headline("Profile page, in `profile/`"), "Profile page, in `profile/`");
    assert.equal(headline("Schedule section | Your files are a.css"), "Schedule section");
    assert.equal(headline("Move to v1.2 of the API"), "Move to v1.2 of the API");
    assert.ok(headline("word ".repeat(60)).length <= 90);
  });
});
