import fs from "node:fs";
import path from "node:path";

/**
 * Stands in for the t3 command: a Node script, started the way T3 Code sets its own up on this
 * system. On Windows that is a .cmd file like the ones the app writes.
 */
export function fakeT3(dir: string, source: string, type: "cjs" | "mjs" = "cjs"): string {
  const script = path.join(dir, `fake-t3.${type}`);
  fs.writeFileSync(script, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  if (process.platform !== "win32") return script;
  const cmd = path.join(dir, "t3.cmd");
  fs.writeFileSync(
    cmd,
    [
      "@echo off",
      "rem Written by T3 Code: runs the desktop app's bundled t3 CLI.",
      "setlocal EnableExtensions DisableDelayedExpansion",
      'set "ELECTRON_RUN_AS_NODE=1"',
      `if exist "${process.execPath}" goto run`,
      "exit /b 127",
      ":run",
      `"${process.execPath}" "${script}" %*`,
      'set "t3_exit=%ERRORLEVEL%"',
      "exit /b %t3_exit%",
      ""
    ].join("\r\n")
  );
  return cmd;
}

/** Answers every call with the same line. */
export const alwaysSays = (line: string) => `process.stdin.resume().on("end", () => console.log(${JSON.stringify(line)}));\n`;
