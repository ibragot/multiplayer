import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readChanges } from "./changes.js";
import { t3Command } from "./command.js";

/** A project folder on this computer. */
export interface LocalProject {
  title: string;
  path: string;
}

export interface FolderListing {
  path: string;
  /** Missing at the top of the disk. */
  parent?: string;
  folders: LocalProject[];
}

/** A mistake the person can fix, in words meant for them. */
export class ProjectError extends Error {}

/** The team let them in, but their copy of the project couldn't be had. */
export class NoCopyError extends ProjectError {}

interface Ran {
  ok: boolean;
  out: string;
  err: string;
}

function run(bin: string, args: string[], opts: { cwd?: string; timeout?: number; env?: Record<string, string> } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...opts, env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, out, stderr) => resolve({ ok: !err, out: String(out), err: String(stderr) || String(err?.message ?? "") })
    );
    child.stdin?.end(); // nobody is there to answer a question
  });
}

/** Where T3 Code keeps its data, and the projects it creates itself. */
export function t3Home(baseDir?: string): string {
  return expandHome(baseDir || process.env.T3CODE_HOME || "~/.t3");
}

export function expandHome(folder: string): string {
  return path.resolve(folder.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
}

export function isFolder(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** Read-only, through whichever SQLite this computer has. */
async function query(file: string, sql: string): Promise<Record<string, unknown>[] | null> {
  const { ok, out } = await run("sqlite3", ["-readonly", "-json", file, sql]);
  if (ok) {
    try {
      return out.trim() ? (JSON.parse(out) as Record<string, unknown>[]) : [];
    } catch {
      return null;
    }
  }
  const { emitWarning } = process;
  try {
    process.emitWarning = () => {}; // Node 22 calls its own SQLite experimental
    const name = "node:sqlite";
    const { DatabaseSync } = (await import(name)) as {
      DatabaseSync: new (file: string, opts: object) => { prepare(sql: string): { all(): Record<string, unknown>[] }; close(): void };
    };
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Titles and folders of the projects in T3 Code, nothing else. The `t3` command has no list of them. */
async function fromT3(home: string): Promise<LocalProject[] | null> {
  const used = (threads: string) =>
    `(SELECT max(t.updated_at) FROM ${threads} t WHERE t.project_id = p.project_id AND t.deleted_at IS NULL)`;
  const select = (order: string, where = "") =>
    `SELECT p.title AS title, p.workspace_root AS path FROM projection_projects p WHERE p.deleted_at IS NULL ${where} ORDER BY ${order} DESC`;
  for (const name of ["statev2.sqlite", "state.sqlite"]) {
    const file = path.join(home, "userdata", name);
    if (!fs.existsSync(file)) continue;
    // T3 Code changes between versions, so ask for less if this one doesn't know a column.
    for (const sql of [
      select(`coalesce(${used("orchestration_v2_projection_threads")}, p.updated_at)`, "AND p.archived_at IS NULL"),
      select(`coalesce(${used("projection_threads")}, p.updated_at)`),
      select("p.updated_at")
    ]) {
      const rows = await query(file, sql);
      if (rows) return rows.map((r) => ({ title: String(r.title), path: String(r.path) }));
    }
  }
  return null;
}

/** The folder of a project in T3 Code, by its own id or that of a chat in it. */
export async function projectFolder({ thread, project }: { thread?: string; project?: string }, baseDir?: string): Promise<string | undefined> {
  const id = project || thread || "";
  if (!/^[\w:.-]{1,200}$/.test(id)) return undefined; // it goes into a query
  for (const [name, threads] of [["statev2.sqlite", "orchestration_v2_projection_threads"], ["state.sqlite", "projection_threads"]] as const) {
    const file = path.join(t3Home(baseDir), "userdata", name);
    if (!fs.existsSync(file)) continue;
    const rows = await query(file, `SELECT workspace_root AS path FROM projection_projects WHERE project_id = ${project ? `'${id}'` : `(SELECT project_id FROM ${threads} WHERE thread_id = '${id}')`}`);
    if (rows?.[0]) return String(rows[0].path);
  }
  return undefined;
}

function subfolders(folder: string): LocalProject[] {
  try {
    return fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => ({ title: entry.name, path: path.join(folder, entry.name) }))
      .filter((entry) => isFolder(entry.path))
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
  } catch {
    return [];
  }
}

/** The projects in T3 Code on this computer, latest used first. */
export async function listProjects(baseDir?: string): Promise<LocalProject[]> {
  const home = t3Home(baseDir);
  const found = (await fromT3(home)) ?? subfolders(path.join(home, "projects"));
  const seen = new Set<string>([path.join(home, "scratch")]); // T3 Code's "No project"
  return found.filter((p) => {
    if (seen.has(p.path) || !isFolder(p.path)) return false;
    seen.add(p.path);
    return true;
  });
}

/** The project a terminal is in, if it is in one. */
export function projectAt(folder: string, known: LocalProject[]): LocalProject | undefined {
  const inside = known
    .filter((p) => folder === p.path || folder.startsWith(p.path + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (inside) return inside;
  if (folder === os.homedir() || !fs.existsSync(path.join(folder, ".git"))) return undefined;
  return { title: path.basename(folder), path: folder };
}

export function listFolders(folder: string): FolderListing {
  const at = expandHome(folder || "~");
  if (!isFolder(at)) throw new ProjectError("There's no folder at that place.");
  const parent = path.dirname(at);
  return { path: at, ...(parent === at ? {} : { parent }), folders: subfolders(at).slice(0, 500) };
}

/**
 * A repository as "github.com/you/app". It's all a teammate is told and all that's believed from one, so
 * neither a key someone keeps in the address nor a way to make git do something else gets through.
 */
export function repositoryName(url: string): string | undefined {
  const found = url.trim().match(/^(?:https:\/\/(?:[^\s/@]*@)?|ssh:\/\/git@|git@)?(github\.com|gitlab\.com|bitbucket\.org)[/:]([\w./-]+?)(?:\.git)?\/*$/i);
  const parts = found?.[2]!.split("/") ?? [];
  if (parts.length < 2 || parts.some((part) => !/^[\w.][\w.-]*$/.test(part) || /^\.+$/.test(part))) return undefined;
  return `${found![1]!.toLowerCase()}/${parts.join("/")}`;
}

/** Where the code of a project is shared. Nothing if it's only on this computer, or a part of something bigger. */
export async function repositoryOf(folder: string): Promise<string | undefined> {
  const [origin, inside] = await Promise.all([
    run("git", ["config", "--get", "remote.origin.url"], { cwd: folder }),
    run("git", ["rev-parse", "--show-prefix"], { cwd: folder })
  ]);
  return origin.ok && inside.ok && !inside.out.trim() ? repositoryName(origin.out) : undefined;
}

/**
 * This person's own copy of a teammate's repository. One they already have is used if nothing in it was
 * changed: the team sees what changes there, and nobody asked them whether it may see older work.
 */
export async function copyOf(repository: string, baseDir?: string, inUse: (folder: string) => boolean = () => false): Promise<LocalProject> {
  const name = repositoryName(repository);
  if (!name) throw new NoCopyError("That isn't a repository Multiplayer can get.");
  const known = await listProjects(baseDir);
  const same = await Promise.all(
    known.map(async (p) => !inUse(p.path) && (await repositoryOf(p.path))?.toLowerCase() === name.toLowerCase() && (await readChanges(p.path))?.summary.files.length === 0)
  );
  const mine = known.find((_, i) => same[i]);
  if (mine) return mine;

  const title = name.split("/").pop()!;
  const folder = freeFolder(title, baseDir);
  const [host, ...rest] = name.split("/");
  const https = `https://${name}.git`;
  // However this computer signs in: git by itself, GitHub's own command, or an SSH key.
  const ways: Array<[args: string[], env?: Record<string, string>]> = [
    [[https]],
    ...(host === "github.com" ? [[["-c", "credential.https://github.com.helper=!gh auth git-credential", https]] as [string[]]] : []),
    [[`git@${host}:${rest.join("/")}.git`], process.env.GIT_SSH_COMMAND || process.env.GIT_SSH ? {} : { GIT_SSH_COMMAND: "ssh -oBatchMode=yes" }]
  ];
  for (const [args, env] of ways) {
    const link = args.pop()!;
    if ((await run("git", ["clone", ...args, "--", link, folder], { timeout: 5 * 60_000, env })).ok) {
      await addToT3(title, folder, baseDir);
      return { title, path: folder };
    }
  }
  throw new NoCopyError(
    `Couldn't get ${name}. Check that you accepted the invitation to it, and that git on this computer is signed in${host === "github.com" ? " (gh auth login)" : ""}. Then try again.`
  );
}

/** Only the ways people normally share a repository; git itself also accepts ones that run commands. */
const GIT_LINK = /^(?:https:\/\/|ssh:\/\/|git@)[^\s]+$/i;

/** Makes a folder where T3 Code puts its own new projects, and adds it there. Takes a name or a git link. */
export async function createProject(nameOrLink: string, baseDir?: string): Promise<LocalProject> {
  const input = nameOrLink.trim();
  const link = GIT_LINK.test(input) || /^(?:github|gitlab)\.com\/\S+$/i.test(input);
  const title = link ? input.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).pop()! : input;
  const folder = freeFolder(title, baseDir, link);
  if (link) {
    const source = /^(?:github|gitlab)\.com/i.test(input) ? `https://${input}` : input;
    const cloned = await run("git", ["clone", "--", source, folder], { timeout: 5 * 60_000 });
    if (!cloned.ok) {
      throw new ProjectError("Couldn't copy that repository. Check the link, and that you can open it with git on this computer.");
    }
  } else {
    fs.mkdirSync(folder, { recursive: true });
    await run("git", ["init", "--quiet"], { cwd: folder });
  }
  await addToT3(title, folder, baseDir);
  return { title, path: folder };
}

/** A place for a project where T3 Code makes its own. */
function freeFolder(title: string, baseDir?: string, onlyOne = false): string {
  const slug = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  if (!slug) throw new ProjectError("Give the project a name.");
  const root = path.join(t3Home(baseDir), "projects");
  let folder = path.join(root, slug);
  if (onlyOne && isFolder(folder)) throw new ProjectError(`You already have a project called ${slug}. Pick it from the list.`);
  for (let n = 2; fs.existsSync(folder); n++) folder = path.join(root, `${slug}-${n}`);
  fs.mkdirSync(root, { recursive: true });
  return folder;
}

/** If this doesn't work now, the first message to the AI adds it. */
export async function addToT3(title: string, folder: string, baseDir?: string): Promise<void> {
  const t3 = t3Command();
  await run(t3.file, [...t3.args, "project", "add", ...(baseDir ? ["--base-dir", baseDir] : []), "--title", title, folder], { env: t3.env });
}
