import assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MultiplayerApp } from "../src/app.js";
import { t3Command } from "../src/command.js";
import { createProject, listProjects } from "../src/projects.js";
import { checkT3, explainT3Error, T3AgentDriver } from "../src/t3-driver.js";
import { openBrowser } from "../src/tunnel.js";

/** Needs T3 Code installed and open, and adds a project to it, so only GitHub's throwaway computers run it. */
const enabled = process.env.MULTIPLAYER_REAL_T3 === "1";

describe("With the real T3 Code", { skip: !enabled && "needs MULTIPLAYER_REAL_T3=1" }, () => {
  const cleanup: Array<() => unknown> = [];
  after(async () => {
    while (cleanup.length > 0) await cleanup.pop()!();
  });

  it("finds its command, the running app and its projects", async () => {
    console.log(t3Command());
    const made = await createProject("Real try 100% & more");
    assert.deepEqual(await checkT3(made.path), {});
    const project = (await listProjects()).find((p) => p.path === made.path);
    if (Number(process.versions.node.split(".")[0]) >= 24) assert.equal(project?.title, "Real try 100% & more");
    else assert.ok(project);
  });

  it("asks an AI, or says why it can't", async () => {
    const [project] = await listProjects();
    const driver = new T3AgentDriver();
    const answer = await driver.start({ project: project!.path, title: "Say hi & %PATH%", message: "Say hi. ünï" }).then(
      (r) => r.text,
      (err: unknown) => explainT3Error(err)
    );
    console.log(`Answer: ${answer}`);
    assert.doesNotMatch(answer, /wasn't found|ENOENT|EINVAL|isn't open/);
  });

  it("opens the app on a project", async () => {
    const [project] = await listProjects();
    const app = await MultiplayerApp.start({ port: 0, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "mp-real-")), localOnly: true });
    cleanup.push(() => app.close());
    const room = await app.openProject(project!.path);
    assert.ok(room.roomId);
    assert.match(await (await fetch(app.url)).text(), /<title>/);
  });

  it("signs in to T3 Code's own page, with the team in it", async () => {
    const app = await MultiplayerApp.start({ port: 0, dataDir: null, localOnly: true });
    cleanup.push(() => app.close());
    const key = new URLSearchParams(new URL(app.startUrl()).hash.slice(1)).get("app")!;
    const link = (await (await fetch(`${app.url}/app/t3`, { headers: { Authorization: `Bearer ${key}` } })).json()) as { url: string; closed?: true };
    console.log(link.url?.replace(/token=.*/, "token=…"), link.closed ?? "");
    assert.match(link.url, /\/pair#token=./);
    const html = await (await fetch(new URL("/", link.url), { headers: { accept: "text/html" } })).text();
    assert.match(html, /<head><link rel="stylesheet" href="\/__multiplayer\/frame.css">/);
    assert.match(html, /id="root"/);
    // What the page does with the code.
    const { origin } = new URL(link.url);
    const paired = await fetch(`${origin}/api/auth/browser-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ credential: new URLSearchParams(new URL(link.url).hash.slice(1)).get("token") })
    });
    assert.equal(paired.status, 200, await paired.clone().text());
    const cookie = paired.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    assert.equal(((await (await fetch(`${origin}/api/auth/session`, { headers: { cookie } })).json()) as { authenticated: boolean }).authenticated, true);
  });

  it("makes a link that works from anywhere", async () => {
    const [project] = await listProjects();
    const app = await MultiplayerApp.start({ port: 0, dataDir: null });
    cleanup.push(() => app.close());
    app.prepareInvites();
    const { roomId } = await app.openProject(project!.path);
    const started = Date.now();
    const nearby = await app.invite(roomId, true);
    console.log(`Meanwhile: ${nearby.reach}`);
    assert.match(await (await fetch(new URL("/", nearby.url))).text(), /<title>/);

    // Cloudflare can take its time.
    let invite = nearby;
    while (invite.soon && Date.now() - started < 30 * 60_000) {
      await new Promise((r) => setTimeout(r, 2000));
      invite = await app.invite(roomId);
    }
    console.log(`From anywhere after ${Math.round((Date.now() - started) / 1000)} s`);
    const { url } = invite;
    assert.match(url, /^https:\/\/[\w-]+\.trycloudflare\.com\/r\//);
    const res = await fetch(new URL("/", url));
    assert.match(await res.text(), /<title>/);
  });

  it("opens the browser with the whole link", { skip: process.platform !== "win32" }, async () => {
    openBrowser("http://127.0.0.1:4398/#app=try&here=D%3A%5Ca");
    let seen = "";
    for (let i = 0; i < 15 && !seen.includes("4398"); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      seen = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object Name -notmatch 'powershell|rundll32' | ForEach-Object CommandLine | Select-String 4398"], { encoding: "utf8", windowsHide: true });
    }
    console.log(seen.trim());
    assert.ok(seen.replace(/\s+/g, "").includes("127.0.0.1:4398/#app=try&here=D%3A%5Ca"));
  });

  it("starts from the command line", async () => {
    const child: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("../src/bin.js", import.meta.url)), "--no-open", "--local", "--port", "4399"], { stdio: ["ignore", "pipe", "pipe"] });
    cleanup.push(() => child.kill());
    let out = "";
    child.stdout!.on("data", (d) => (out += d));
    child.stderr!.on("data", (d) => (out += d));
    for (let i = 0; i < 100 && !/127\.0\.0\.1:4399|localhost:4399/.test(out); i++) await new Promise((r) => setTimeout(r, 200));
    console.log(out.replace(/app=[^&\s]+/g, "app=…"));
    assert.match(out, /:4399/);
  });
});
