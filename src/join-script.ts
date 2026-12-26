import fs from "node:fs";
import type { JoinScriptConfig } from "./join-main.js";

export type { JoinScriptConfig } from "./join-main.js";

/** Everything `runJoin` needs, each after the modules it imports. */
const MODULES = [
  "protocol",
  "client",
  "command",
  "changes",
  "projects",
  "t3-run",
  "t3-server",
  "t3-stop",
  "t3-driver",
  "t3-theme",
  "tunnel",
  "board-command",
  "board",
  "agent-worker",
  "save",
  "join-main"
];

/**
 * Turns the compiled modules into one CommonJS script, so a teammate's machine runs
 * exactly the same code as the host without cloning or installing anything.
 */
function bundle(): string {
  const parts = MODULES.map((name) => {
    const exported: string[] = [];
    const body = fs
      .readFileSync(new URL(`./${name}.js`, import.meta.url), "utf8")
      .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
      .replace(/^import\s+([\s\S]+?)\s+from\s+"([^"]+)";$/gm, (_m, what: string, from: string) => {
        const names = what.replace(/\s+as\s+/g, ": ");
        const local = from.match(/^\.\/(.+)\.js$/)?.[1];
        if (!local) return `const ${names} = require("${from}");`;
        if (!MODULES.includes(local)) throw new Error(`${name} imports ${local}, which the join script doesn't include.`);
        return `const ${names} = modules["${local}"];`;
      })
      .replace(/^export (async function|function|class|const|let) (\w+)/gm, (_m, kind: string, id: string) => {
        exported.push(id);
        return `${kind} ${id}`;
      })
      .replace(/^export \{\};$/gm, "");
    return `modules["${name}"] = (() => {\n${body}\nreturn { ${exported.join(", ")} };\n})();`;
  });
  return parts.join("\n");
}

let cached: string | undefined;

/**
 * The script behind `curl -fsSL "<server>/join/<roomId>?token=<token>" | node`. It
 * connects a teammate's local T3 Code to the room and opens their page.
 */
export function renderJoinScript(config: JoinScriptConfig): string {
  cached ??= bundle();
  return `#!/usr/bin/env node
"use strict";
// Multiplayer for T3 Code
const modules = {};
${cached}
modules["join-main"].runJoin(${JSON.stringify(config)}).catch((err) => {
  console.error("  " + err.message);
  process.exit(1);
});
`;
}
