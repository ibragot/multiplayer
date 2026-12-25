import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { t3Home } from "./projects.js";
import type { T3ThemeInfo, T3ThemeSlot } from "./protocol.js";

export interface ReadT3ThemeDeps {
  fs: Pick<typeof fs, "readdirSync" | "readFileSync" | "openSync" | "readSync" | "closeSync" | "fstatSync">;
  path: Pick<typeof path, "join">;
  /** Candidate Electron `Local Storage/leveldb` folders, first readable one wins. */
  dirs: string[];
  /** What was found in each table before. T3 Code never changes a table once it is written. */
  seen?: Map<string, Array<[key: Buffer, seq: number, value: Buffer | null]>>;
  /** Filled with the choices as T3 Code stored them, null for ones it has none for. Stays on this computer. */
  stored?: Record<string, string | null>;
}

/** Where the T3 Code desktop app keeps its browser storage on each platform. */
export function t3LocalStorageDirs(
  platform: string,
  home: string,
  env: Record<string, string | undefined>,
  join: (...parts: string[]) => string
): string[] {
  if (env.MULTIPLAYER_T3_STORAGE) return [env.MULTIPLAYER_T3_STORAGE];
  const base =
    platform === "darwin"
      ? join(home, "Library", "Application Support")
      : platform === "win32"
        ? env.APPDATA || join(home, "AppData", "Roaming")
        : env.XDG_CONFIG_HOME || join(home, ".config");
  return ["t3code-v2", "T3 Code (Alpha)"].map((name) => join(base, name, "Local Storage", "leveldb"));
}

/**
 * Reads which colour theme the T3 Code desktop app on this machine is using.
 *
 * T3 Code has no public API for this: the choice lives in the app's own
 * localStorage (a LevelDB folder). This opens those files read-only, looks up
 * the theme keys and nothing else, and returns null whenever anything is
 * missing or unexpected, so callers fall back to the stock theme.
 *
 * Must stay fully self-contained (deps are injected, no module-level
 * references): join-script.ts embeds this function's source, via toString(),
 * in the script teammates run.
 */
export function readT3Theme(deps: ReadT3ThemeDeps): T3ThemeInfo | null {
  const { fs, path } = deps;
  const PREFIX = "_t3code://app\u0000\u0001t3code:";
  const NAMES = [
    "theme",
    "theme-appearance-mode",
    "theme-follow-system",
    "theme-halves:v1",
    "themes:v1",
    "environment-themes:v1"
  ];
  const wanted = NAMES.map((n) => Buffer.from(PREFIX + n, "latin1"));
  const found = new Map<string, { seq: number; value: Buffer | null }>();

  const varint = (buf: Buffer, pos: number): [number, number] => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (pos >= buf.length) throw new Error("truncated varint");
      const byte = buf[pos++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return [value, pos];
      scale *= 128;
    }
  };

  // Keep only the newest write for each key; a null value is a deletion.
  const record = (key: Buffer, seq: number, value: Buffer | null) => {
    const idx = wanted.findIndex((w) => w.equals(key));
    if (idx < 0) return;
    const prev = found.get(NAMES[idx]!);
    if (!prev || seq >= prev.seq) found.set(NAMES[idx]!, { seq, value: value && Buffer.from(value) });
  };

  const unsnappy = (src: Buffer): Buffer => {
    let [size, pos] = varint(src, 0);
    const out = Buffer.alloc(size);
    let at = 0;
    while (pos < src.length) {
      const tag = src[pos++]!;
      const kind = tag & 3;
      let len: number;
      if (kind === 0) {
        len = (tag >> 2) + 1;
        if (len > 60) {
          const extra = len - 60;
          len = src.readUIntLE(pos, extra) + 1;
          pos += extra;
        }
        src.copy(out, at, pos, pos + len);
        pos += len;
        at += len;
        continue;
      }
      let offset: number;
      if (kind === 1) {
        len = ((tag >> 2) & 7) + 4;
        offset = ((tag >> 5) << 8) | src[pos++]!;
      } else {
        len = (tag >> 2) + 1;
        const width = kind === 2 ? 2 : 4;
        offset = src.readUIntLE(pos, width);
        pos += width;
      }
      if (offset === 0 || offset > at) throw new Error("bad snappy offset");
      for (let i = 0; i < len; i++, at++) out[at] = out[at - offset]!;
    }
    return out;
  };

  const entries = (block: Buffer): Array<{ key: Buffer; value: Buffer }> => {
    const end = block.length - 4 - block.readUInt32LE(block.length - 4) * 4;
    const list: Array<{ key: Buffer; value: Buffer }> = [];
    let pos = 0;
    let last: Buffer = Buffer.alloc(0);
    while (pos < end) {
      let shared: number;
      let fresh: number;
      let size: number;
      [shared, pos] = varint(block, pos);
      [fresh, pos] = varint(block, pos);
      [size, pos] = varint(block, pos);
      last = Buffer.concat([last.subarray(0, shared), block.subarray(pos, pos + fresh)]);
      pos += fresh;
      list.push({ key: last, value: block.subarray(pos, pos + size) });
      pos += size;
    }
    return list;
  };

  // Sorted table: follow the index to just the blocks that can hold our keys.
  const readTable = (file: string, writes: Array<[Buffer, number, Buffer | null]>) => {
    const fd = fs.openSync(file, "r");
    try {
      const read = (offset: number, size: number) => {
        const buf = Buffer.alloc(size);
        if (fs.readSync(fd, buf, 0, size, offset) !== size) throw new Error("short read");
        return buf;
      };
      const block = (offset: number, size: number) => {
        const raw = read(offset, size + 1);
        if (raw[size] === 0) return raw.subarray(0, size);
        if (raw[size] === 1) return unsnappy(raw.subarray(0, size));
        throw new Error("unsupported block compression");
      };
      const footer = read(fs.fstatSync(fd).size - 48, 48);
      let pos = 0;
      [, pos] = varint(footer, pos);
      [, pos] = varint(footer, pos);
      let offset: number;
      let size: number;
      [offset, pos] = varint(footer, pos);
      [size, pos] = varint(footer, pos);
      const index = entries(block(offset, size));
      const hits = new Set<number>();
      for (const key of wanted) {
        // Each index key is >= every key in its block. One extra block covers
        // versions of a key that straddle a block boundary.
        const i = index.findIndex((e) => Buffer.compare(e.key.subarray(0, -8), key) >= 0);
        if (i >= 0) hits.add(i).add(i + 1);
      }
      for (const i of hits) {
        const handle = index[i]?.value;
        if (!handle) continue;
        const [at, next] = varint(handle, 0);
        for (const e of entries(block(at, varint(handle, next)[0]))) {
          const trailer = e.key.readBigUInt64LE(e.key.length - 8);
          const live = (trailer & 255n) === 1n;
          const key = e.key.subarray(0, -8);
          if (wanted.some((w) => w.equals(key))) writes.push([Buffer.from(key), Number(trailer >> 8n), live ? Buffer.from(e.value) : null]);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  };

  // Write-ahead log: the most recent changes, not yet in a table.
  const readLog = (file: string) => {
    const buf = fs.readFileSync(file);
    let parts: Buffer[] = [];
    let pos = 0;
    while (pos + 7 <= buf.length) {
      const room = 32768 - (pos % 32768);
      if (room < 7) {
        pos += room;
        continue;
      }
      const len = buf.readUInt16LE(pos + 4);
      const type = buf[pos + 6]!;
      if (type === 0 || pos + 7 + len > buf.length) break;
      if (type === 1 || type === 2) parts = [];
      parts.push(buf.subarray(pos + 7, pos + 7 + len));
      pos += 7 + len;
      if (type !== 1 && type !== 4) continue;
      const batch = Buffer.concat(parts);
      let seq = Number(batch.readBigUInt64LE(0));
      let at = 12;
      while (at < batch.length) {
        const op = batch[at++]!;
        let size: number;
        [size, at] = varint(batch, at);
        const key = batch.subarray(at, at + size);
        at += size;
        let value: Buffer | null = null;
        if (op === 1) {
          [size, at] = varint(batch, at);
          value = batch.subarray(at, at + size);
          at += size;
        }
        record(key, seq++, value);
      }
    }
  };

  const text = (name: string): string | null => {
    const value = found.get(name)?.value;
    if (!value || value.length === 0) return null;
    return value.subarray(1).toString(value[0] === 0 ? "utf16le" : "latin1");
  };
  const json = (name: string): unknown => {
    try {
      return JSON.parse(text(name) ?? "null");
    } catch {
      return null;
    }
  };

  let opened = false;
  for (const dir of deps.dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const isLog = name.endsWith(".log");
      if (!isLog && !name.endsWith(".ldb")) continue;
      // T3 Code is running and may compact files away while we read.
      try {
        const file = path.join(dir, name);
        if (isLog) readLog(file);
        else {
          let writes = deps.seen?.get(file);
          if (!writes) {
            writes = [];
            readTable(file, writes);
            deps.seen?.set(file, writes);
          }
          for (const write of writes) record(...write);
        }
        opened = true;
      } catch {}
    }
    if (opened) break;
  }
  if (!opened) return null;
  if (deps.stored) for (const name of NAMES) deps.stored[`t3code:${name}`] = text(name);

  // From here on, mirror how T3 Code itself resolves these settings.
  type Mode = "light" | "dark";
  type Custom = { id: string; label?: string; appearance: Mode; colors: object; variants?: Record<string, object> };
  const LEGACY: Record<string, string> = {
    "t3-chat-dark": "t3-chat",
    "t3-grove": "grove",
    "t3-ocean": "ocean",
    "t3-ember": "ember",
    "t3-iris": "iris"
  };
  const BUILT_IN = ["t3-chat", "grove", "ocean", "ember", "iris"];
  const customs = [json("themes:v1"), json("environment-themes:v1")]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter(
      (t): t is Custom =>
        Boolean(t) &&
        typeof t.id === "string" &&
        (t.appearance === "light" || t.appearance === "dark") &&
        Boolean(t.colors) &&
        typeof t.colors === "object"
    );

  const slotFor = (rawId: string, mode: Mode, strict: boolean): T3ThemeSlot | null => {
    const id = LEGACY[rawId] ?? rawId;
    if (BUILT_IN.includes(id)) return { id, appearance: mode };
    const custom = customs.find((t) => t.id === id);
    if (!custom) return null;
    const label = typeof custom.label === "string" ? custom.label : id;
    const variant = mode === custom.appearance ? custom.colors : custom.variants?.[mode];
    if (variant) return { id, label, appearance: mode, colors: variant as Record<string, string> };
    if (strict) return null;
    return { id, label, appearance: custom.appearance, colors: custom.colors as Record<string, string> };
  };

  const stored = text("theme");
  const halves = json("theme-halves:v1") as Record<string, unknown> | null;
  const pick = (mode: Mode): T3ThemeSlot => {
    const half = halves && typeof halves === "object" ? halves[mode] : null;
    return (
      (typeof half === "string" ? slotFor(half, mode, true) : null) ??
      (stored ? slotFor(stored, mode, false) : null) ?? { id: "t3-code", appearance: mode }
    );
  };

  const savedMode = text("theme-appearance-mode");
  const follow = text("theme-follow-system");
  const known = stored !== null && slotFor(stored, "light", false) !== null;
  const base: Mode =
    stored === "dark" || stored === "t3-chat-dark"
      ? "dark"
      : (known && customs.find((t) => t.id === stored)?.appearance) || "light";
  const mode =
    savedMode === "light" || savedMode === "dark" || savedMode === "system"
      ? savedMode
      : follow === "true" || (follow !== "false" && !known && stored !== "light" && stored !== "dark")
        ? "system"
        : base;

  return { mode, light: pick("light"), dark: pick("dark") };
}

const seen: NonNullable<ReadT3ThemeDeps["seen"]> = new Map();

/** Theme of the T3 Code app on this machine, or null if it can't be read. */
export function detectT3Theme(stored?: Record<string, string | null>): T3ThemeInfo | null {
  try {
    return readT3Theme({
      fs,
      path,
      dirs: t3LocalStorageDirs(process.platform, os.homedir(), process.env, path.join),
      seen,
      stored
    });
  } catch {
    return null;
  }
}

/** How this person set up their T3 Code app, by the name its page stores each part under, so its page here looks the same. */
export function readT3Look(baseDir?: string): Record<string, string | null> {
  const look: Record<string, string | null> = {};
  detectT3Theme(look);
  try {
    const settings: unknown = JSON.parse(fs.readFileSync(path.join(t3Home(baseDir), "userdata", "client-settings.json"), "utf8"));
    if (settings && typeof settings === "object" && !Array.isArray(settings)) look["t3code:client-settings:v1"] = JSON.stringify(settings);
  } catch {
    // Nothing was changed there yet.
  }
  return look;
}
