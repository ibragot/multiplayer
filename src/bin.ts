#!/usr/bin/env node
import { runCli } from "./cli.js";
import { ClientError } from "./client.js";

runCli(process.argv.slice(2)).catch((err: unknown) => {
  const why = err instanceof Error ? err.message : String(err);
  console.error(`\n  ${err instanceof ClientError ? `The server said: ${why}` : why}\n`);
  process.exit(1);
});
