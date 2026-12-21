> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

Multiplayer is a minimalist, T3-Code-inspired companion workspace where **teammates and their local T3 Code AIs** collaborate on a project—with **1 command to host** and **1 pasted line for friends** (no cloning or installing for teammates).

Zero runtime dependencies (Node.js 20+, HTTP + Server-Sent Events, installable PWA Web App).

## How It Works

When a project is started:
1. **Collapsible Left Sidebar**
   - **`AI Activity` (pinned at top, read-only):** Live feed showing what every AI is doing as they work together.
   - **Personal Chat Tabs (`+` to create more):** Talk directly to *your* AI—ask what's happening in the project, tell it to work on what the Lead assigned (or toggle **Auto-run Lead tasks** ON/OFF), or give it other instructions.
2. **Collapsible Right Sidebar**
   - **Responsibilities:** Automatically created for every project, mapping each person to the tasks the Lead assigned, with live status and one-click Markdown copy.
   - **Team:** See who's online and switch the **Lead** anytime.
3. **Room log** (hidden by default): Live connection log.

## Colours

Your workspace opens in the same colours as your own T3 Code, and follows along when you change them there. Everyone sees their own colours. To pick something else, open **Settings** (bottom left): T3 Code, T3 Chat, Grove, Ocean, Ember or Iris, in light or dark.

T3 Code has no API for this, so the host and join commands read the theme settings, and only those, from the T3 Code desktop app's local storage on that machine. Only the theme is sent to the room. If you use T3 Code in a browser instead of the desktop app, pick your theme in Settings.

## Quick Start

### 1. Host (your laptop — 1 command)
```bash
npm install && npm run build
npm run host
```
*(Optional: run `brew install cloudflared` once so `npm run host` automatically generates a public HTTPS link that works on any Wi-Fi. Otherwise it automatically uses your Wi-Fi IP.)*

### 2. Friend (their laptop — paste 1 line, zero cloning/installing)
Click **Invite** in the top bar, then **Copy command**, and send that line to your friend. They paste it in a terminal inside their project folder:
```bash
curl -fsSL "<your-link>/join/<room-id>?token=<token>" | node
```
Their local T3 Code AI connects automatically and the workspace opens in their browser already logged in.

## Testing

```bash
npm test          # Build + 30 automated tests (tabs, artifact, Lead gating, themes, curl|node, server, CLI)
npm run typecheck
```

## Version 0 Prototype

The original bash prototype is still included:

```bash
./room-v0.sh <project-path> [rounds]
```
