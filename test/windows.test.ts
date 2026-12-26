import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { openBoard } from "../src/board.js";
import { readCmdFile, spawnT3, t3Command } from "../src/command.js";
import { detectLanIp } from "../src/tunnel.js";
import { fakeT3 } from "./fake-t3.js";
import { removeDir } from "./remove-dir.js";

const windows = process.platform === "win32";
const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp wïn-")); // the space and the ï are on purpose
  cleanup.push(() => removeDir(dir));
  return dir;
}

describe("The t3 command on Windows", () => {
  it("reads the file T3 Code's app writes", () => {
    const text = [
      "@echo off",
      "rem Written by T3 Code: runs the desktop app's bundled t3 CLI.",
      "setlocal EnableExtensions DisableDelayedExpansion",
      'set "T3CODE_CLI_PATH=C:\\Users\\Zoë 100%%\\.t3\\bin\\t3.cmd"',
      'if not defined T3CODE_HOME set "T3CODE_HOME=C:\\Users\\Zoë 100%%\\.t3"',
      'set "ELECTRON_RUN_AS_NODE=1"',
      'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
      '"C:\\Users\\Zoë 100%%\\AppData\\Local\\Programs\\t3code\\T3 Code.exe" "C:\\Users\\Zoë 100%%\\AppData\\Local\\Programs\\t3code\\resources\\app.asar\\bin.mjs" %*',
      "exit /b %ERRORLEVEL%"
    ].join("\r\n");
    const home = "C:\\Users\\Zoë 100%";
    const file = `${home}\\.t3\\bin\\t3.cmd`;
    const command = readCmdFile(file, text, {})!;
    assert.equal(command.file, `${home}\\AppData\\Local\\Programs\\t3code\\T3 Code.exe`);
    assert.deepEqual(command.args, [`${home}\\AppData\\Local\\Programs\\t3code\\resources\\app.asar\\bin.mjs`]);
    assert.deepEqual(command.env, {
      T3CODE_CLI_PATH: file,
      T3CODE_HOME: `${home}\\.t3`,
      ELECTRON_RUN_AS_NODE: "1",
      T3CODE_DESKTOP_CLI_LAUNCHER: "1"
    });
    assert.equal(readCmdFile(file, text, { T3CODE_HOME: "D:\\t3" })!.env.T3CODE_HOME, undefined);
  });

  it("reads the files its installer and npm write", () => {
    const installed = readCmdFile("C:\\Users\\leo\\.local\\bin\\t3.cmd", '@echo off\r\n"C:\\Users\\leo\\.local\\share\\t3\\t3.exe" %*\r\n', {});
    assert.deepEqual(installed, { file: "C:\\Users\\leo\\.local\\share\\t3\\t3.exe", args: [], env: {} });

    const npm = [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\t3\\dist\\bin.mjs" %*'
    ].join("\r\n");
    const command = readCmdFile("C:\\npm\\t3.cmd", npm, {})!;
    assert.deepEqual(command.args, ["C:\\npm\\node_modules\\t3\\dist\\bin.mjs"]);
    assert.equal(readCmdFile("C:\\t3.cmd", "@echo off\r\n", {}), null);
  });

  it("passes every character on as it is", async () => {
    const bin = fakeT3(tempDir(), "process.stdin.resume().on('end', () => console.log(JSON.stringify(process.argv.slice(2))));\n");
    const args = ["--title", 'Fix 100% of "it" & calc | more ^ > x %PATH% !a! ünï', "a\\", ""];
    const child = spawnT3(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout!.on("data", (d) => (out += d));
    child.stdin!.end();
    await new Promise((resolve) => child.on("close", resolve));
    assert.deepEqual(JSON.parse(out), args);
  });

  it("finds it in T3 Code's own folder", () => {
    const home = tempDir();
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    const made = fakeT3(bin, "");
    if (!windows) fs.renameSync(made, path.join(bin, "t3"));
    const { PATH, T3CODE_HOME } = process.env;
    cleanup.push(() => {
      process.env.PATH = PATH;
      if (T3CODE_HOME === undefined) delete process.env.T3CODE_HOME;
      else process.env.T3CODE_HOME = T3CODE_HOME;
    });
    process.env.PATH = "";
    process.env.T3CODE_HOME = home;
    const command = t3Command("t3");
    if (windows) assert.deepEqual(command.args, [path.join(bin, "fake-t3.cjs")]);
    else assert.equal(command.file, path.join(bin, "t3"));
  });
});

describe("The link for the same Wi-Fi", () => {
  it("leaves out virtual machines", () => {
    const at = (address: string) => [{ address, family: "IPv4", internal: false } as os.NetworkInterfaceInfo];
    assert.equal(detectLanIp({ "vEthernet (WSL)": at("172.20.0.1"), "Ethernet 2": at("192.168.56.1"), "Bluetooth": at("169.254.1.2"), "Wi-Fi": at("192.168.1.7") }), "192.168.1.7");
    assert.equal(detectLanIp({ "vEthernet (Default Switch)": at("172.20.0.1"), "Ethernet 3": at("192.168.1.8") }), "192.168.1.8");
    assert.equal(detectLanIp({}), null);
  });
});

describe("The team board in every Windows shell", { skip: !windows && "only on Windows" }, () => {
  const shells: Record<string, (line: string) => [string, string[]]> = {
    powershell: (line) => ["powershell", ["-NoProfile", "-Command", line]],
    pwsh: (line) => ["pwsh", ["-NoProfile", "-Command", line]],
    "Git Bash": (line) => ["C:\\Program Files\\Git\\bin\\bash.exe", ["-c", line]]
  };
  for (const [name, start] of Object.entries(shells)) {
    it(name, async () => {
      const posts: string[] = [];
      const taken: string[][] = [];
      const board = await openBoard(tempDir(), "p_1", tempDir(), {
        read: () => "Nothing new",
        team: () => "",
        post: async (text) => (posts.push(text), "Posted"),
        take: async (targets) => (taken.push(targets), "Yours"),
        release: async () => "",
        assign: async () => "",
        complete: async () => "",
        goal: async () => "",
        lanes: () => "",
        lane: async () => "",
        endLane: async () => "",
        handBack: async () => ""
      });
      cleanup.push(() => board.close());
      const sh = (line: string) =>
        new Promise<string>((resolve) => execFile(...start(line), (err, stdout, stderr) => resolve(err ? `${err.message}${stderr}` : stdout.trim())));
      assert.equal(await sh(board.command), "Nothing new");
      assert.equal(await sh(`${board.command} post '@Maya the API is on port 3000 & costs $5'`), "Posted");
      assert.equal(await sh(`${board.command} take src/ai/ web/app.js`), "Yours");
      assert.deepEqual(posts, ["@Maya the API is on port 3000 & costs $5"]);
      assert.deepEqual(taken, [["src/ai/", "web/app.js"]]);
    });
  }
});
