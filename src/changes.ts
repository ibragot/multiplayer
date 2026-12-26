import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChangedFile, ChangesSummary } from "./protocol.js";

export interface LocalChanges {
  summary: ChangesSummary;
  /** Unified diff per file. Left out for binary, very large and secret-looking files. */
  patches: Record<string, string>;
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_FILES = 300;
const MAX_PATCH = 30_000;
/** In bytes as they are sent, well under what the host takes. */
const MAX_TOTAL = 600_000;
/** When everything at once is too much, such as with a changed dataset, this many files are read one by one. */
const MAX_ONE_BY_ONE = 40;
/** Downloaded or generated, never someone's work. Without a .gitignore there are thousands, and nothing else would fit. */
const NOT_WORK = ["node_modules", "bower_components", ".venv", "venv", "__pycache__", "site-packages", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".parcel-cache", ".expo", ".gradle", "Pods", "DerivedData"]
  .map((dir) => `:(exclude,glob)**/${dir}/**`)
  .concat(":(exclude,glob)**/.DS_Store");
/** Listed by name only: their contents never leave the machine. */
const PRIVATE_FILE = new RegExp(
  [
    String.raw`(?:^|/)[^/]*(?:secret|credential|password)[^/]*(?:/|$)`, // a folder too
    String.raw`(?:^|/)(?:\.env[^/]*|\.npmrc|\.pypirc|\.netrc|\.htpasswd|\.pgpass|id_[a-z0-9]+|kubeconfig|[^/]*token[^/]*)$`,
    String.raw`(?:^|/)[^/]*(?:service[-_]?account|adminsdk)[^/]*\.json$`,
    String.raw`\.(?:pem|key|p8|p12|pfx|keystore|jks|tfvars|tfstate|ovpn)$`
  ].join("|"),
  "i"
);
/** A key someone pasted into an ordinary file. */
const HAS_KEY = new RegExp(
  [
    "-----BEGIN [A-Z ]*PRIVATE KEY",
    String.raw`\b(?:sk|rk|pk)[-_](?:live|test|ant|proj|or)[-_][\w-]{16,}`,
    String.raw`\bsk-[A-Za-z0-9]{32,}`,
    String.raw`\b(?:gh[pousr]_|github_pat_|glpat-|npm_|hf_|xox[abprs]-)[\w-]{20,}`,
    String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
    String.raw`\bAIza[\w-]{35}`,
    String.raw`\b[a-z]+(?:\+[a-z]+)?://[^\s:/@]+:[^\s:/@]{6,}@` // a password in an address
  ].join("|")
);

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotePath=false", ...args],
      { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 15_000, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (err, stdout) => resolve(err ? null : stdout)
    );
  });
}

/** Where this checkout left the shared history, so committed work counts as a change too. */
async function findBase(cwd: string): Promise<{ commit: string; label: string }> {
  const remote = (await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.trim();
  for (const ref of [remote, "origin/main", "origin/master"]) {
    if (!ref) continue;
    const commit = (await git(cwd, ["merge-base", "HEAD", ref]))?.trim();
    if (commit) return { commit, label: ref };
  }
  const head = (await git(cwd, ["rev-parse", "--verify", "HEAD"]))?.trim();
  return head ? { commit: head, label: "last commit" } : { commit: EMPTY_TREE, label: "" };
}

/** A file git doesn't know yet, as it was when it was last read. */
interface NewFile {
  version: string;
  added: number;
  patch?: string;
}
type Seen = Map<string, NewFile>;

async function readNewFile(full: string, stat: fs.Stats, version: string): Promise<NewFile> {
  if (!stat.isFile() || stat.size > 1_000_000) return { version, added: 0 };
  const text = await fs.promises.readFile(full, "utf8");
  if (!text || text.includes("\0")) return { version, added: 0 };
  let added = text.endsWith("\n") ? 0 : 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) added++;
  if (text.length > MAX_PATCH) return { version, added };
  const lines = text.replace(/\n$/, "").split("\n");
  return { version, added, patch: `@@ -0,0 +1,${added} @@\n${lines.map((l) => `+${l}`).join("\n")}\n` };
}

/** For looking at the same folder again and again: new files that stayed the same aren't read again. */
export function changesIn(project: string): () => Promise<LocalChanges | null> {
  const seen: Seen = new Map();
  return () => readChanges(project, seen);
}

/** What changed in a project folder, like the Changes panel in T3 Code. Null outside a git repo. */
export async function readChanges(project: string, seen: Seen = new Map()): Promise<LocalChanges | null> {
  // Someone who keeps their home folder in git didn't mean to share all of it.
  if (path.resolve(project) === os.homedir()) return null;
  if ((await git(project, ["rev-parse", "--is-inside-work-tree"]))?.trim() !== "true") return null;
  const base = await findBase(project);
  const branch = (await git(project, ["branch", "--show-current"]))?.trim() || undefined;

  const files: ChangedFile[] = [];
  const patches: Record<string, string> = {};
  let total = 0;
  const keep = (file: string, patch: string | undefined) => {
    if (!patch || patch.length > MAX_PATCH || HAS_KEY.test(patch)) return;
    const size = Buffer.byteLength(JSON.stringify(patch));
    if (total + size > MAX_TOTAL) return;
    total += size;
    patches[file] = patch;
  };

  const diff = ["diff", "--no-color", "--no-ext-diff", "--no-renames", "--relative"];
  const numstat = (await git(project, [...diff, "--numstat", "-z", base.commit, "--", ".", ...NOT_WORK])) ?? "";
  const patch = (...what: string[]) => git(project, [...diff, "--src-prefix=a/", "--dst-prefix=b/", base.commit, "--", ...what]);
  const whole = await patch(".", ...NOT_WORK);
  const byFile = new Map<string, string>();
  for (const part of (whole ?? "").split(/^(?=diff --git )/m)) {
    // Without renames both sides name the same file: "diff --git a/x b/x".
    const names = part.slice("diff --git a/".length, part.indexOf("\n"));
    byFile.set(names.slice(0, (names.length - " b/".length) / 2), part);
  }
  let oneByOne = whole === null ? MAX_ONE_BY_ONE : 0;
  for (const row of numstat.split("\0")) {
    const match = row.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
    if (!match || files.length >= MAX_FILES) continue;
    const [, added, removed, file] = match as unknown as [string, string, string, string];
    files.push({ path: file, added: Number(added) || 0, removed: Number(removed) || 0 });
    if (added === "-" || PRIVATE_FILE.test(file)) continue;
    if (Number(added) + Number(removed) > MAX_PATCH) continue;
    keep(file, oneByOne-- > 0 ? ((await patch(`:(literal)${file}`)) ?? undefined) : byFile.get(file));
  }

  const untracked = (await git(project, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...NOT_WORK])) ?? "";
  const newFiles = new Set(untracked.split("\0"));
  for (const file of seen.keys()) if (!newFiles.has(file)) seen.delete(file);
  for (const file of newFiles) {
    if (!file || files.length >= MAX_FILES) continue;
    const entry: ChangedFile = { path: file, added: 0, removed: 0, isNew: true };
    files.push(entry);
    try {
      const full = path.join(project, file);
      const stat = await fs.promises.lstat(full);
      const version = `${stat.size} ${stat.mtimeMs} ${stat.ctimeMs}`;
      const known = seen.get(file);
      const read = known?.version === version ? known : await readNewFile(full, stat, version);
      seen.set(file, read);
      entry.added = read.added;
      if (!PRIVATE_FILE.test(file)) keep(file, read.patch);
    } catch {
      // deleted or unreadable meanwhile
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { summary: { branch, base: base.label || undefined, files }, patches };
}
