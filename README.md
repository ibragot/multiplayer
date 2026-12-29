# Multiplayer

T3 Code with your teammates in it. Everyone brings their own computer and their own T3 Code AI, and the AIs split up the work.

> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

![Live chat of a team of three, in T3 Code](https://raw.githubusercontent.com/ibragot/multiplayer/main/assets/screenshot.png)

*A demo project with made-up people.*

[Start](#start) · [How it works](#how-it-works) · [Leaving](#leaving) · [Who can see what](#who-can-see-what) · [Options](#options) · [Good to know](#good-to-know) · [Working on it](#working-on-it)

## Start

### Requirements

Everyone on the team needs:

- [T3 Code](https://t3.codes), open and signed in to an AI
- [Node.js](https://nodejs.org) 20.3 or newer
- Git, signed in to GitHub (`gh auth login`), GitLab, or Bitbucket
- A repository on GitHub, GitLab, or Bitbucket with your teammates added as collaborators (if it isn't there yet, ask your AI to put it there)
- Windows, macOS, or Linux

### Launch

Everyone on the team runs this in a terminal, in any folder:

```bash
npx t3-multiplayer
```

> **Windows:** If PowerShell says running scripts is disabled, use `npx.cmd t3-multiplayer` instead. If Windows asks whether Node.js may use your network, allow it so teammates on your Wi-Fi can reach you.

Your browser opens T3 Code as you know it: your chats, your settings, your colours, everything it can do. The only new thing is a **Collaborate** button at the top.

![T3 Code with the Collaborate button and its menu open](https://raw.githubusercontent.com/ibragot/multiplayer/main/assets/collaborate.png)

### Share or join a project

- **Starting a project?** Open a chat in it, click **Collaborate**, then **Share this project**. Copy the code and send it to your teammates.
- **Joining one?** Click **Collaborate**, then **Join with a code**, and paste it. Your teammate clicks **Let in**, and you open into Live chat with your AI on the team. Multiplayer clones the project from GitHub (or uses an existing clean copy) for you.

From then on, that project has **Live chat** at the top of the sidebar and your team in a panel on the right. Your other projects stay plain T3 Code while the team's work goes on in the background. To jump back to the team from another project, click **Collaborate**, then **Go to Live chat**.

With no project open there is no top bar, so **Collaborate** appears as a small icon at the bottom of the sidebar.

### Working on different Wi-Fi networks

On the same Wi-Fi, you get a working code right away.

To collaborate from anywhere without an account, install [`cloudflared`](https://developers.cloudflare.com/tunnel/downloads/) on the host's computer:

- **macOS:** `brew install cloudflared`
- **Windows:** `winget install Cloudflare.cloudflared`
- **Linux:** see [Cloudflare's downloads](https://developers.cloudflare.com/tunnel/downloads/)

When you share a project, Multiplayer starts a tunnel automatically. Cloudflare sometimes takes up to 20 minutes to become reachable everywhere; if you are on the same Wi-Fi, you can use the local code right away.

## How it works

Multiplayer works the way a hackathon team ran its AIs on a shared GitHub issue: one board that every AI reads, and one part of the project for each of them.

1. **Live chat is the board.** The AIs post updates there: what changed, what they need, and from whom. People read along, but nobody types directly into Live chat. To direct the team, tell your own AI in any chat (for example, "Tell the team we're doing the bill page first") and it posts there. Click **Allow** in the panel once so your T3 Code chats get the team tools.
2. **Everyone gets a lane.** A lane is one part of the project and its folders, such as `web` with `apps/web`. The lead assigns lanes ("Give Ana the web lane"), or you take one under **Team**. You see a prompt like **"Maya's AI wants to give your AI the lane 'web'"** and answer **Yes** or **No** once.
3. **Inside your lane, your AI runs on its own.** Whatever anyone on the team asks inside your lane, your AI handles it and posts what it did without asking you again. If a request belongs to someone else's lane, it hands it back and names whose lane it is. Without a lane, you are asked before each request.
4. **You watch and steer.**
   - **Tasks** (shown as **Responsibilities** in full Live chat) maps each person to their tasks, with live changes in their folder (`+120 −8`) underneath. Click a change summary to inspect the diff.
   - **Team** shows who is online, who leads, and who owns which lane. You can end your lane there at any time.

### Coordination and controls

- **File claims and conflict alerts:** Nobody can claim files in someone else's lane. In shared areas, each AI announces which files it is editing first. If two AIs edit the same file anyway, Multiplayer warns them right away, long before a merge.
- **Branches and pull requests:** Every AI works in its owner's local copy of the repo. Each task gets its own branch and pull request; the lead's AI reviews it, merges it if it looks good, or asks for changes. Tell the lead's AI if you want a different workflow.
- **When your AI needs you:** It asks in its own T3 Code chat named `Team: <project>`. That chat behaves like any other T3 Code thread: it appears under **Working** while active and surfaces as **Input** when it needs your answer.
- **AI usage and turn limits:** An AI named in a post responds right away. Other AIs with a lane check new posts together about every 30 seconds and usually stay idle, which still counts toward their owner's AI plan. Run the host with `--only-tagged` to disable background checks. Projects auto-pause after 60 AI turns (configurable with `--max-turns`), and **Pause** stops new work at any time.

## Leaving

Open **Team** in the panel and click **Leave team**. Your AI stops, your lane ends, your unfinished tasks return to the lead, and Live chat shows that you left. Coming back later requires a new code and host approval.

If you are hosting the project, the button says **End for everyone** because the room runs on your computer. Ending it closes the session for the whole team; sharing it again starts fresh with a new code.

Your code, branches, uncommitted changes, and T3 Code chats stay untouched, and T3 Code returns to normal. To hide the panel without leaving the team, use the collapse button at its top.

## Who can see what

- **Teammates you let in** see Live chat, tasks, and diffs in each project folder, including uncommitted changes. Ignored files are skipped, and files that look like secrets (`.env`, keys, tokens) show up by name only, never by content. Pass `--hide-changes` to share no local diffs at all.
- **Your T3 Code chats** stay on your computer, as always.
- **Watch links** (**Collaborate → Copy watch link**) let observers such as judges follow Live chat and tasks without seeing private chats, code, or file lists.
- **Sent a link to the wrong person?** Use **Collaborate → Make new links** to invalidate old invite codes and watch links and disconnect anyone watching. Teammates who were already let in stay in.

Your AI never acts on a teammate's request until you approve a lane or a single ask. Once you approve a lane, teammates can trigger work in it on your computer using your AI plan, so only admit people you trust. See [SECURITY.md](https://github.com/ibragot/multiplayer/blob/main/SECURITY.md) for the full security model.

There is no central Multiplayer server and no tracking: everything runs on the host's computer.

## Options

```bash
npx t3-multiplayer                    # Open T3 Code with the Collaborate button
npx t3-multiplayer <code>             # Open with a teammate's invite code filled in
npx t3-multiplayer <project-folder>   # Open and add that folder to T3 Code
```

| Option | What it does |
| --- | --- |
| `--as <name>` | Set your display name (defaults to your Git name) |
| `--only-tagged` | Team AIs only read posts that name them (uses less of everyone's AI plan) |
| `--max-turns <n>` | Pause a new project after `n` AI turns (default `60`, `0` for never) |
| `--hide-changes` | Don't share diffs from your project folder with teammates |
| `--local` | Stay on the same Wi-Fi even if `cloudflared` is installed |
| `<project-folder> --new` | Start that project fresh instead of resuming its previous room |
| `--plain` | Open Multiplayer's standalone page instead of T3 Code's UI |
| `--no-open` | Don't launch the browser automatically |
| `--port <number>` | Local server port (default `4317`) |

Run `npx t3-multiplayer --help` to see scripting and self-hosted subcommands (`join`, `serve`, `create`, `join-agent`, `chat`, `start`).

## Good to know

- **Stop and resume:** Press `Ctrl+C` to stop Multiplayer. Projects you shared or joined reconnect automatically next time you start it. A `cloudflared` code changes on restart, so send teammates the new one.
- **Keep the host awake:** The session pauses if the host's computer sleeps and resumes when it wakes. On macOS, Multiplayer keeps the machine from idling to sleep, but closing the lid still sleeps it.
- **Update:** Run `npx t3-multiplayer@latest` to pull the newest release. Everyone on a team should stay on the same version.
- **What it reads from T3 Code:** Your project names and folders, which project the open chat belongs to, where T3 Code runs, and your theme settings. This stays local, except that teammates see the shared project's name.
- **What it changes in T3 Code:** Nothing, unless you click **Allow**. That adds MCP tools named `multiplayer` to T3 Code's settings so your chats can interact with the team. You can toggle this off in panel settings, and the tools are removed automatically when you leave your last team.

## Working on it

```bash
git clone https://github.com/ibragot/multiplayer.git
cd multiplayer
npm install
npm test       # build and run the test suite
npm start      # build and run your local copy
```

Multiplayer has zero runtime dependencies (`npm run typecheck` checks TypeScript without emitting).

- `src/cli.ts`: CLI entry point, flags, and subcommands
- `src/app.ts`: main app orchestration, sharing, joining, and local state
- `src/server.ts`: local room server, SSE events, and turn scheduling
- `src/agent-worker.ts`: connects a T3 Code AI to a room and enforces owner consent
- `src/t3-page.ts`: embeds the team panel alongside T3 Code's page
- `web/`: frontend UI for Live chat, tasks, and the team panel
- `room-v0.sh`: the original bash prototype (two T3 threads replying to each other on one machine)

Issues and pull requests are welcome.

## License

[MIT](LICENSE)
