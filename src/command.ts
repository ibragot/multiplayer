import { ChildProcess, SpawnOptions, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Command {
  file: string;
  /** Come before the command's own arguments. */
  args: string[];
  env: Record<string, string>;
}

/**
 * On Windows the t3 command is a .cmd file, which Node can only start through cmd.exe. That would
 * let a `%` or `&` in a chat's title run as a command, so this reads which program the file starts
 * and with what, and that is started directly. Knows the files T3 Code, its installer and npm write.
 */
export function readCmdFile(file: string, text: string, env: Record<string, string | undefined> = process.env): Command | null {
  const here = `${path.win32.dirname(file)}\\`;
  const expand = (value: string) =>
    value.replace(/%%|%~dp0|%([^%]+)%/gi, (all, name?: string) => {
      if (all === "%%") return "%";
      if (!name || /^dp0$/i.test(name)) return here;
      if (/^_prog$/i.test(name)) return process.execPath;
      return env[name] ?? "";
    });

  const lines = text.split(/\r?\n/);
  const run = lines.findLast((line) => line.includes("%*"));
  const [program, ...args] = [...(run ?? "").matchAll(/"([^"]*)"/g)].map((m) => expand(m[1]!));
  if (!program) return null;

  const set: Record<string, string> = {};
  for (const line of lines) {
    const [, unless, name, value] = line.match(/^\s*(?:if not defined (\w+) )?set "((?:T3CODE|ELECTRON)_\w+)=([^"]*)"\s*$/i) ?? [];
    if (name && !(unless && env[unless])) set[name] = expand(value!);
  }
  return { file: path.win32.normalize(program), args: args.map((a) => (/^[a-z]:\\/i.test(a) ? path.win32.normalize(a) : a)), env: set };
}

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * How to start T3 Code's command line tool. The app keeps one in its own folder, so it's found
 * there even if nobody ever set it up for the terminal.
 */
export function t3Command(wanted = process.env.T3_BIN || "t3"): Command {
  const windows = process.platform === "win32";
  const names = windows && !path.extname(wanted) ? [`${wanted}.exe`, `${wanted}.cmd`] : [wanted];
  const folders = [
    ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean),
    ...(process.env.T3CODE_HOME ? [path.join(process.env.T3CODE_HOME, "bin")] : []),
    path.join(os.homedir(), ".t3", "bin"),
    path.join(os.homedir(), ".local", "bin")
  ];
  const places = /[\\/]/.test(wanted) ? names : folders.flatMap((folder) => names.map((name) => path.join(folder.replace(/^"|"$/g, ""), name)));
  const found = places.find(isFile);
  if (found && windows && /\.(?:cmd|bat)$/i.test(found)) {
    const command = readCmdFile(found, fs.readFileSync(found, "utf8"));
    if (command) return command;
  }
  return { file: found ?? wanted, args: [], env: {} };
}

/** Like `spawn`, for the t3 command. */
export function spawnT3(bin: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const command = t3Command(bin);
  return spawn(command.file, [...command.args, ...args], {
    ...options,
    env: { ...(options.env ?? process.env), ...command.env },
    windowsHide: true
  });
}
