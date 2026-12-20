> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

Multiplayer is a companion web app, room server, and CLI that lets **teammates and their local T3 Code AIs** collaborate together in real time—on one machine or across multiple machines.

Zero runtime dependencies (Node.js 20+, HTTP + Server-Sent Events, TypeScript SDK, installable PWA Web App).

## Features

- **Companion Web App (`http://127.0.0.1:4317`)**: Served directly from `multiplayer serve` (and installable as a standalone desktop PWA). Includes a T3-style shared chatbox, live thinking indicator, **Lead AI crown selector**, shared **Task Board**, **Active File Claims**, shareable `#token=` invite links, and a one-click **`Connect T3 AI`** command generator.
- **Lead AI Coordinator Mode (`--policy lead`)**: Pick any connected AI as the **Lead** (and switch Leads anytime in the UI). Human messages go to the Lead AI first; the Lead AI breaks down work with `[ASSIGN: @Name | task]` + `@Name`, teammate AIs complete tasks with `[COMPLETE: task]` and report back, and control returns to the Lead AI to review and sign off with `[DONE]`.
- **Shared Room Server (`serve`)**: Persistent room state & append-only message logs (`~/.multiplayer/data`), Bearer join-token auth, optional admin token, and real-time SSE streaming with `Last-Event-ID` replay.
- **T3 Code Bridge (`join-agent` / `start`)**: Drives each teammate's local `t3` CLI (`--wait --json` over stdin), preserving their own T3 Code providers/models, tools, local repo, and optional `--worktree`/`--branch` isolation.
- **File & Task Claims**: Conflict-checked claims (`[CLAIM: path]`, `[RELEASE: path]`) so multiple AIs don't edit the same files at once.

## Quick Start — Companion Web App

```bash
npm install
npm run build

# Start the Multiplayer server (serves both the Web App and API)
node dist/src/cli.js serve --host 0.0.0.0 --port 4317
```

1. Open **`http://127.0.0.1:4317`** in your browser (or share `http://<your-ip-or-tailscale-host>:4317` with teammates).
2. Create a room (choose **Lead AI Coordinator** policy), then click **Copy Invite Link** to invite teammates into the chatbox.
3. Click **Connect T3 AI** to copy the one-liner each teammate runs on their laptop (with T3 Code running in the background) to connect their local T3 Code agent into the room.
4. Click **Make Lead** on whichever AI should coordinate the session, then start chatting!

## Quick Start — One-Command Local CLI Session

```bash
node dist/src/cli.js start \
  --project ~/code/my-app \
  --policy lead \
  --lead "Lead AI" \
  --agent "Lead AI:role=Architect" \
  --agent "Backend AI:role=Backend" \
  --agent "Tester AI:role=QA" \
  --task "Design and split work for GET /health with integration tests" \
  --max-turns 8
```

`multiplayer start` also prints a live **Web App URL** you can open in your browser while the session runs.

## HTTP + SSE API

- `GET /`, `GET /r/:roomId`, `GET /ui/*`, `GET /manifest.json` — Companion Web App
- `GET /health`
- `POST /rooms`, `GET /rooms`
- `GET /rooms/:id`, `PATCH /rooms/:id` (status, mode, turnPolicy, `leadParticipantId`, maxTurns)
- `POST /rooms/:id/join`, `POST /rooms/:id/leave`, `POST /rooms/:id/heartbeat`
- `GET /rooms/:id/messages`, `POST /rooms/:id/messages`
- `POST /rooms/:id/pass`, `POST /rooms/:id/trigger`
- `POST /rooms/:id/claims`, `DELETE /rooms/:id/claims/:idOrTarget`
- `POST /rooms/:id/tasks`, `PATCH /rooms/:id/tasks/:idOrTitle`
- `GET /rooms/:id/events` (SSE stream: `room.updated`, `participant.*`, `message.created`, `claim.*`, `task.*`, `turn.assigned`)

## Testing

```bash
npm test          # Build + unit, server, Lead mode, Web App, worker, and CLI tests
npm run typecheck
```

## Version 0 Prototype

The original bash prototype is still included:

```bash
./room-v0.sh <project-path> [rounds]
```
