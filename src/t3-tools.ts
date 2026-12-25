import fs from "node:fs";
import path from "node:path";
import { ProjectError, t3Home } from "./projects.js";
import { saveFile } from "./save.js";
import { teamTools } from "./team-tools.js";

/** What the tools are called in T3 Code's settings. */
const NAME = "multiplayer";

const settingsFile = (baseDir?: string) => path.join(t3Home(baseDir), "userdata", "settings.json");
const program = (dir: string) => path.join(dir, "team-tools.cjs");

type Settings = Record<string, unknown> & { mcpServers?: Record<string, unknown> };

/** Null if the file is there but isn't something to add to: then it's left alone. */
function readSettings(baseDir?: string): Settings | null {
  let raw: string;
  try {
    raw = fs.readFileSync(settingsFile(baseDir), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
  }
  try {
    const settings = JSON.parse(raw) as Settings;
    const { mcpServers = {} } = settings;
    const ok = [settings, mcpServers].every((value) => value && typeof value === "object" && !Array.isArray(value));
    return ok ? settings : null;
  } catch {
    return null;
  }
}

const transport = (dir: string) => ({ type: "stdio", command: process.execPath, args: [program(dir)] });

export function hasTeamTools(baseDir?: string): boolean {
  return Boolean(readSettings(baseDir)?.mcpServers?.[NAME]);
}

/** Writes the program out again, since this may be another version of Multiplayer or of Node than last time. */
export function refreshTeamTools(dir: string, baseDir?: string): void {
  if (!hasTeamTools(baseDir)) return;
  setTeamTools(true, dir, baseDir);
}

/**
 * Adds the team's tools to T3 Code's chats, or takes them out again. This is the only thing
 * Multiplayer ever changes in T3 Code's settings, and only when its owner asks for it.
 */
export function setTeamTools(on: boolean, dir: string, baseDir?: string): void {
  const settings = readSettings(baseDir);
  if (!settings) throw new ProjectError("T3 Code's settings couldn't be read, so nothing was changed.");
  if (on) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(program(dir), `// The team's tools for T3 Code chats, from Multiplayer.\n${teamTools.toString()}\nvoid teamTools(__dirname);\n`, { mode: 0o600 });
  }
  const { [NAME]: before, ...others } = settings.mcpServers ?? {};
  const wanted = on ? { enabled: true, ...(before as object), transport: transport(dir) } : undefined;
  if (JSON.stringify(before) === JSON.stringify(wanted)) return;
  const file = settingsFile(baseDir);
  if (!fs.existsSync(path.dirname(file))) throw new ProjectError("Open T3 Code once first.");
  // Someone may keep it elsewhere and link to it.
  saveFile(fs.existsSync(file) ? fs.realpathSync(file) : file, `${JSON.stringify({ ...settings, mcpServers: { ...others, ...(wanted ? { [NAME]: wanted } : {}) } }, null, 2)}\n`);
}
