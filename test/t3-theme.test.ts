import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { AgentWorker } from "../src/agent-worker.js";
import { RoomClient } from "../src/client.js";
import { T3ThemeInfo } from "../src/protocol.js";
import { RoomServer } from "../src/server.js";
import { sanitizeT3Theme } from "../src/store.js";
import { readT3Theme, t3LocalStorageDirs } from "../src/t3-theme.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mp-theme-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10 }));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/* Minimal LevelDB writers, enough to imitate T3 Code's localStorage files. */

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...out, n]);
}

const sized = (b: Buffer) => Buffer.concat([varint(b.length), b]);
const storageKey = (name: string) => Buffer.from(`_t3code://app\u0000\u0001t3code:${name}`, "latin1");
const latin1 = (text: string) => Buffer.concat([Buffer.from([1]), Buffer.from(text, "latin1")]);
const utf16 = (text: string) => Buffer.concat([Buffer.from([0]), Buffer.from(text, "utf16le")]);

function logFile(seq: number, ops: Array<[string, Buffer | null]>): Buffer {
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(BigInt(seq), 0);
  header.writeUInt32LE(ops.length, 8);
  let batch = Buffer.concat([
    header,
    ...ops.map(([name, value]) =>
      Buffer.concat([Buffer.from([value ? 1 : 0]), sized(storageKey(name)), value ? sized(value) : Buffer.alloc(0)])
    )
  ]);
  // Split into 32 KiB blocks with FIRST/MIDDLE/LAST fragments like LevelDB does.
  const out: Buffer[] = [];
  let first = true;
  do {
    const part = batch.subarray(0, 32768 - 7);
    batch = batch.subarray(part.length);
    const head = Buffer.alloc(7);
    head.writeUInt16LE(part.length, 4);
    head[6] = first ? (batch.length ? 2 : 1) : batch.length ? 3 : 4;
    out.push(head, part);
    first = false;
  } while (batch.length > 0);
  return Buffer.concat(out);
}

function tableFile(seq: number, entries: Array<[string, Buffer]>, snappy: boolean): Buffer {
  const block = (items: Array<[Buffer, Buffer]>) =>
    Buffer.concat([
      ...items.map(([k, v]) => Buffer.concat([varint(0), varint(k.length), varint(v.length), k, v])),
      Buffer.from([0, 0, 0, 0, 1, 0, 0, 0])
    ]);
  const internal = (name: string) => {
    const trailer = Buffer.alloc(8);
    trailer.writeBigUInt64LE((BigInt(seq) << 8n) | 1n);
    return Buffer.concat([storageKey(name), trailer]);
  };
  const compress = (raw: Buffer) => {
    const parts = [varint(raw.length)];
    for (let i = 0; i < raw.length; i += 60) {
      const chunk = raw.subarray(i, i + 60);
      parts.push(Buffer.from([(chunk.length - 1) << 2]), chunk);
    }
    return Buffer.concat(parts);
  };
  const sorted = [...entries].sort((a, b) => Buffer.compare(storageKey(a[0]), storageKey(b[0])));
  const raw = block(sorted.map(([name, value]) => [internal(name), value]));
  const data = snappy ? compress(raw) : raw;
  const handle = (offset: number, size: number) => Buffer.concat([varint(offset), varint(size)]);
  const trailer = (type: number) => Buffer.from([type, 0, 0, 0, 0]);
  const index = block([[internal(sorted.at(-1)![0]), handle(0, data.length)]]);
  const footer = Buffer.alloc(48);
  Buffer.concat([handle(0, 0), handle(data.length + 5, index.length)]).copy(footer);
  return Buffer.concat([data, trailer(snappy ? 1 : 0), index, trailer(0), footer]);
}

let count = 0;
function storage(files: Record<string, Buffer>): string {
  const dir = path.join(tmp, String(count++));
  fs.mkdirSync(dir);
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
  return dir;
}
const read = (files: Record<string, Buffer>) => readT3Theme({ fs, path, dirs: [storage(files)] });

const ocean = (appearance: "light" | "dark") => ({ id: "ocean", appearance });

describe("Reading the local T3 Code theme", () => {
  it("returns null without T3 Code, and the stock theme when none was picked", () => {
    assert.equal(readT3Theme({ fs, path, dirs: [path.join(tmp, "missing")] }), null);
    assert.equal(read({ "1.ldb": Buffer.from("not a table") }), null);
    assert.deepEqual(read({ "1.log": logFile(1, [["ui-state", latin1("{}")]]) }), {
      mode: "system",
      light: { id: "t3-code", appearance: "light" },
      dark: { id: "t3-code", appearance: "dark" }
    });
  });

  it("reads plain and compressed tables, and prefers the newest write", () => {
    const old: Array<[string, Buffer]> = [
      ["theme", latin1("t3-ocean")],
      ["theme-appearance-mode", latin1("dark")]
    ];
    const expected: T3ThemeInfo = { mode: "dark", light: ocean("light") as never, dark: ocean("dark") as never };
    assert.deepEqual(read({ "1.ldb": tableFile(5, old, false) }), expected);
    assert.deepEqual(read({ "1.ldb": tableFile(5, old, true) }), expected);

    const newer = read({ "1.ldb": tableFile(5, old, true), "2.log": logFile(9, [["theme", utf16("grove")]]) });
    assert.equal(newer?.dark.id, "grove");
    assert.equal(newer?.mode, "dark");

    const cleared = read({ "1.ldb": tableFile(5, old, true), "2.log": logFile(9, [["theme", null]]) });
    assert.equal(cleared?.dark.id, "t3-code");
  });

  it("resolves custom themes, light/dark mixes and records larger than a log block", () => {
    const custom = {
      id: "neon",
      label: "Neon",
      appearance: "dark",
      colors: { canvas: "#12001f", accent: "#ff3df2" },
      css: "x".repeat(70_000)
    };
    const log = (extra: Array<[string, Buffer | null]>) => ({
      "1.log": logFile(1, [["themes:v1", latin1(JSON.stringify([custom]))], ["theme", latin1("neon")], ...extra])
    });
    const plain = read(log([]));
    // A dark-only theme stays dark whichever appearance is asked for.
    assert.equal(plain?.mode, "dark");
    assert.equal(plain?.light.appearance, "dark");
    assert.deepEqual(plain?.dark, { id: "neon", label: "Neon", appearance: "dark", colors: custom.colors });

    const mixed = read(
      log([
        ["theme-halves:v1", latin1(JSON.stringify({ light: "iris" }))],
        ["theme-appearance-mode", latin1("system")]
      ])
    );
    assert.equal(mixed?.mode, "system");
    assert.deepEqual(mixed?.light, { id: "iris", appearance: "light" });
    assert.equal(mixed?.dark.id, "neon");
  });

  it("knows where each platform keeps the files", () => {
    const j = path.posix.join;
    assert.match(t3LocalStorageDirs("darwin", "/h", {}, j)[0]!, /Application Support\/t3code-v2\/Local Storage\/leveldb$/);
    assert.match(t3LocalStorageDirs("win32", "/h", { APPDATA: "/roam" }, j)[0]!, /^\/roam\/t3code-v2/);
    assert.match(t3LocalStorageDirs("linux", "/h", {}, j)[0]!, /^\/h\/\.config\/t3code-v2/);
  });
});

describe("Sharing the theme with the room", () => {
  it("keeps only plain colour values", () => {
    const clean = sanitizeT3Theme({
      mode: "dark",
      light: { id: "ocean", appearance: "light", extra: "dropped" },
      dark: {
        id: "neon",
        label: "Neon",
        appearance: "dark",
        colors: {
          canvas: "oklch(0.24 0.02 250)",
          accent: "#ff3df2",
          text: "url(https://evil.example/x)",
          border: "red; background: url(x)",
          "bad-role": "#fff"
        }
      }
    });
    assert.deepEqual(clean?.light, { id: "ocean", appearance: "light" });
    assert.deepEqual(clean?.dark.colors, { canvas: "oklch(0.24 0.02 250)", accent: "#ff3df2" });
    assert.equal(sanitizeT3Theme({ mode: "neon", light: {}, dark: {} }), undefined);
    assert.equal(sanitizeT3Theme("ocean"), undefined);
  });

  async function room() {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    cleanups.push(() => server.close());
    const { url } = await server.listen();
    const base = new RoomClient({ serverUrl: url });
    const { room, joinToken } = await base.createRoom({ name: "Themes", task: "Match colours" });
    const client = base.withToken(joinToken);
    const themeId = async () => (await client.getSnapshot(room.id)).participants[0]?.t3Theme?.dark.id;
    const until = async (id: string, ms: number) => {
      const end = Date.now() + ms;
      while ((await themeId()) !== id) {
        if (Date.now() > end) throw new Error(`Theme never became ${id}, it is ${await themeId()}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    return { url, room, joinToken, client, until };
  }

  it("sends the host's theme on join and follows later changes", async () => {
    const { room: r, client, until } = await room();
    const make = (id: string): T3ThemeInfo => ({
      mode: "dark",
      light: { id, appearance: "light" },
      dark: { id, appearance: "dark" }
    });
    let current: T3ThemeInfo | null = make("ocean");
    const worker = new AgentWorker({
      client,
      roomId: r.id,
      name: "Host AI",
      project: ".",
      readTheme: () => current,
      themePollMs: 20
    });
    cleanups.push(() => worker.stop());
    await worker.start();
    await until("ocean", 500);
    current = make("ember");
    await until("ember", 2000);
    current = null; // unreadable for a moment: keep the last known theme
    await new Promise((res) => setTimeout(res, 80));
    await until("ember", 500);
  });

  it("works from the zero-install join script", async () => {
    const { url, room: r, joinToken, until } = await room();
    const dir = storage({
      "1.log": logFile(1, [["theme", latin1("iris")], ["theme-appearance-mode", latin1("dark")]])
    });
    const script = await (await fetch(`${url}/join/${r.id}?token=${joinToken}&noOpen=1`)).text();
    const child = spawn(process.execPath, ["-"], {
      env: { ...process.env, T3_BIN: process.execPath, MULTIPLAYER_NO_OPEN: "1", MULTIPLAYER_T3_STORAGE: dir, MULTIPLAYER_KEYS_FILE: path.join(dir, "keys.json") },
      stdio: ["pipe", "ignore", "inherit"]
    });
    cleanups.push(() => void child.kill("SIGKILL"));
    child.stdin.end(script);
    await until("iris", 15_000);
    fs.writeFileSync(path.join(dir, "2.log"), logFile(9, [["theme", latin1("grove")]]));
    await until("grove", 15_000);
  });
});
