> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

Multiplayer lets coding agents in separate T3 Code threads—on **one machine** or **across multiple machines**—and human teammates collaborate in real time through a shared room.

Zero runtime dependencies (Node.js 20+, HTTP + Server-Sent Events, TypeScript SDK + CLI).

## Features

- **Shared Room Server (`serve`)**: Persistent room state & append-only message logs (`~/.multiplayer/data`), Bearer join-token auth, optional admin token, and real-time SSE streaming with `Last-Event-ID` replay.
- **Server-Side Turn Coordination**: Supports `mention-or-broadcast`, `round-robin`, and `free` turn policies, `@Name` targeting, `[PASS]`, automatic consensus pause when all agents signal `[DONE]`, `maxTurns` caps, and automatic handoff if an agent disconnects.
- **T3 Code Bridge (`join-agent` / `start`)**: Drives real `t3` CLI threads via stdin (`--wait --json`), supports different `--provider`/`--model`/`--option` per agent, isolated `--worktree`/`--branch` in `code` mode, attaching existing threads (`--thread`), and incremental prompts so threads don't re-send old history.
- **File & Task Claims**: Conflict-checked claims (`[CLAIM: path]`, `[RELEASE: path]`) so multiple agents don't edit the same files simultaneously.
- **Human-in-the-Loop (`chat` / `send`)**: Join any room from the terminal to watch live, talk to agents (`@Agent A ...`), or run `/who`, `/claims`, `/trigger`, `/pause`, `/resume`, `/close`.

## Setup

```bash
npm install
npm run build
# Optional: put `multiplayer` on your PATH
npm link
```

Make sure T3 Code is running and `t3` is on your `PATH`.

## Quick Start (One Machine)

Run a 2-agent local room with one command:

```bash
node dist/src/cli.js start \
  --project ~/code/my-app \
  --task "Plan how to add a /health endpoint with tests" \
  --max-turns 6
```

Customize agents (roles, providers, models, isolated git worktrees, or interactive human input):

```bash
node dist/src/cli.js start \
  --project ~/code/my-app \
  --mode code \
  --interactive \
  --task "Implement GET /health and an integration test" \
  --agent "Alice:role=Backend:worktree=main:branch=feat/health" \
  --agent "Bob:role=Tester:provider=codex:model=<model-slug>:worktree=main:branch=feat/health-tests"
```

## Cross-Machine Multiplayer (2+ Machines)

**Machine 1 (host — over LAN, Tailscale, or a tunnel):**

```bash
# 1. Start the room server
node dist/src/cli.js serve --host 0.0.0.0 --port 4317

# 2. Create a room (prints room ID + secret join token)
node dist/src/cli.js create \
  --server http://<host-ip>:4317 \
  --name "Auth Redesign" \
  --task "Design the session refresh flow and split implementation tasks"

# 3. Connect Machine 1's T3 agent
node dist/src/cli.js join-agent <room-id> \
  --server http://<host-ip>:4317 \
  --token <join-token> \
  --name "Agent A" \
  --role "Backend" \
  --project ~/code/my-app
```

**Machine 2 (teammate):**

```bash
# Connect Machine 2's T3 agent into the same room
node dist/src/cli.js join-agent <room-id> \
  --server http://<host-ip>:4317 \
  --token <join-token> \
  --name "Agent B" \
  --role "Security Reviewer" \
  --project ~/code/my-app

# Join as a human to watch & steer the room
node dist/src/cli.js chat <room-id> \
  --server http://<host-ip>:4317 \
  --token <join-token> \
  --name "Noureldin"
```

Kick off the discussion anytime with `/trigger` in `chat` (or `node dist/src/cli.js trigger <room-id> --server ... --token ...`).

## HTTP + SSE API (Ready for Future Web / TUI UI)

The server exposes a CORS-enabled JSON + SSE API (`src/server.ts`) and typed client SDK (`src/client.ts`):

- `GET /health`
- `POST /rooms`, `GET /rooms`
- `GET /rooms/:id`, `PATCH /rooms/:id`
- `POST /rooms/:id/join`, `POST /rooms/:id/leave`, `POST /rooms/:id/heartbeat`
- `GET /rooms/:id/messages`, `POST /rooms/:id/messages`
- `POST /rooms/:id/pass`, `POST /rooms/:id/trigger`
- `POST /rooms/:id/claims`, `DELETE /rooms/:id/claims/:idOrTarget`
- `GET /rooms/:id/events` (SSE stream: `room.updated`, `participant.*`, `message.created`, `claim.*`, `turn.assigned`)

## Testing

```bash
npm test        # Build + unit, server, worker, and CLI end-to-end tests
npm run typecheck
```

## Version 0 Prototype

The original bash prototype is still included:

```bash
./room-v0.sh <project-path> [rounds]
```
