import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RoomServer } from "../src/server.js";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/bin.js", import.meta.url));

const servers: RoomServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

async function runCliBin(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [cliPath, ...args], {
    timeout: 10_000
  });
}

describe("CLI end-to-end commands", () => {
  it("runs create, rooms, send, inspect, pause, resume, close against a live server", async () => {
    const server = new RoomServer({ host: "127.0.0.1", port: 0, dataDir: null });
    servers.push(server);
    const { url } = await server.listen();

    const createdOut = await runCliBin([
      "create",
      "--server",
      url,
      "--name",
      "CLI Test Room",
      "--task",
      "Verify CLI flow",
      "--json"
    ]);
    const created = JSON.parse(createdOut.stdout) as {
      room: { id: string; name: string };
      joinToken: string;
    };
    assert.equal(created.room.name, "CLI Test Room");

    const roomsOut = await runCliBin(["rooms", "--server", url, "--json"]);
    const rooms = JSON.parse(roomsOut.stdout) as Array<{ id: string }>;
    assert.ok(rooms.some((r) => r.id === created.room.id));

    await runCliBin([
      "send",
      created.room.id,
      "Hello from CLI test",
      "--server",
      url,
      "--token",
      created.joinToken,
      "--as",
      "Tester"
    ]);

    const inspectOut = await runCliBin([
      "inspect",
      created.room.id,
      "--server",
      url,
      "--token",
      created.joinToken,
      "--json"
    ]);
    const snap = JSON.parse(inspectOut.stdout) as {
      room: { status: string };
      messages: Array<{ senderName: string; text: string }>;
    };
    assert.equal(snap.room.status, "open");
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.messages[0]?.senderName, "Tester");
    assert.equal(snap.messages[0]?.text, "Hello from CLI test");

    await runCliBin(["pause", created.room.id, "--server", url, "--token", created.joinToken]);
    await runCliBin(["resume", created.room.id, "--server", url, "--token", created.joinToken]);
    const closeOut = await runCliBin([
      "close",
      created.room.id,
      "--server",
      url,
      "--token",
      created.joinToken
    ]);
    assert.match(closeOut.stdout, /status is now: closed/);
  });
});
