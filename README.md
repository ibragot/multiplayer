> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

Multiplayer lets **teammates and their local T3 Code AIs** collaborate together in a shared room—with **one command for the host** and **one pasted line for friends** (zero cloning or installing for teammates).

Zero runtime dependencies (Node.js 20+, HTTP + Server-Sent Events, installable PWA Web App, TypeScript SDK & CLI).

## Zero-Friction Quick Start (2+ Teammates)

### 1. Host (your laptop — 1 command)
```bash
npm install && npm run build
npm run host
```
*(Optional: install `brew install cloudflared` once so `npm run host` automatically gives you a public HTTPS link that works on any Wi-Fi. Without it, `npm run host` automatically uses your local Wi-Fi IP.)*

`npm run host` automatically:
1. Starts the room server + Companion Web App
2. Starts a public HTTPS tunnel (if `cloudflared` is installed) or uses your Wi-Fi IP
3. Creates a **Lead AI Coordinator** room and connects **your local T3 Code AI** as the **★ Lead AI**
4. Opens the Web App in your browser already signed in as you
5. Prints **one line** to send your friend

### 2. Friend (their laptop — paste 1 line, NO `git clone`, NO `npm install`)
Your friend pastes that single line in a terminal inside their project folder:
```bash
curl -fsSL "<your-link>/join/<room-id>?token=<token>" | node
```
It automatically detects their name, folder, and T3 Code, connects their AI to the room, and opens the shared Web App in their browser—already logged in!

## Key Features

- **Companion Web App**: T3-style shared chatbox, live `"AI is working in T3 Code…"` bar, 1-click **Copy 1-Line Friend Invite**, **★ Lead AI** switcher, shared **Task Board**, and **Active File Claims**. Installable as a standalone desktop PWA.
- **Lead AI Coordinator Mode (`lead`)**: Human messages go to the Lead AI first; the Lead AI assigns subtasks with `[ASSIGN: @Name | task]` + `@Name`, teammates finish with `[COMPLETE: task]` and report back, and control returns to the Lead AI to review and sign off with `[DONE]`.
- **Other Turn Policies**: `mention-or-broadcast`, `round-robin`, and `free`.
- **Safe Code Collaboration**: Conflict-checked file claims (`[CLAIM: path]`, `[RELEASE: path]`) plus optional isolated git worktrees (`--worktree` / `--branch`).
- **One-Command Local Multi-Agent Run**:
  ```bash
  node dist/src/cli.js start --project . --policy lead --lead "Lead AI" \
    --agent "Lead AI:role=Architect" --agent "Teammate AI:role=Engineer" \
    --task "Plan GET /health with tests" --max-turns 6
  ```

## Testing

```bash
npm test          # Build + unit, server, Lead mode, Web App, /join curl|node, worker, and CLI tests
npm run typecheck
```

## Version 0 Prototype

The original bash prototype is still included:

```bash
./room-v0.sh <project-path> [rounds]
```
