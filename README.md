> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

T3 Code with your teammates in it. Everyone brings their own computer and their own T3 Code AI, and the AIs split up the work.

![T3 Code's page with a team of three next to it](https://raw.githubusercontent.com/ibragot/multiplayer/main/assets/screenshot.png)

*A demo project with made-up people.*

## Start

Everyone on the team types this in a terminal, in any folder:

```bash
npx t3-multiplayer
```

Your browser opens T3 Code as you know it: your chats, your settings, your colours, everything it can do. Your team is in a panel on the right.

- **Starting a project?** Open a chat in it, or press **+** in the panel to make a new one. Then click **Invite** in the panel and send the link to your teammates.
- **Joining one?** Press **+** in the panel, choose **Join a team**, paste the link and pick your own copy of the project. No copy yet? Choose **Clone from GitHub**. Your teammate clicks **Let in**, and your AI is on the team.

Everyone needs:

- [T3 Code](https://t3.codes), open and signed in to an AI
- [Node.js](https://nodejs.org) 20.3 or newer
- Windows, macOS or Linux

**On Windows**, if PowerShell says that running scripts is disabled, type `npx.cmd t3-multiplayer` instead. If Windows asks whether Node.js may use your network, allow it, or teammates on your Wi-Fi can't reach you.

**Not on the same Wi-Fi?** Install [`cloudflared`](https://developers.cloudflare.com/tunnel/downloads/) on the host's computer (`brew install cloudflared` on a Mac, `winget install Cloudflare.cloudflared` on Windows). Multiplayer then makes a link that works from anywhere, no account needed. It starts on that as soon as you open the app, because Cloudflare sometimes takes up to 20 minutes. On the same Wi-Fi you don't have to wait: **Invite** gives you a link for that right away.

## How it works

1. **Chat as always.** Click **Allow** in the panel once, and every new chat in T3 Code knows your team. Ask "What is Musa doing?", or say "Split this up with Musa".
2. **The work gets split up.** Each task goes to one person's AI, and they work side by side. The work for the team happens in a T3 Code chat of its own, which you can open and read along.
3. **Your AI asks you first.** When the lead or a teammate wants something from your AI, you see "**Maya's AI wants your AI to:** Build the profile page", with **Agree** and **Disagree**. Nothing starts until you agree. If you disagree, the task goes back to the lead.
4. **You watch and steer.**
   - **Activity** is where the AIs talk to each other while they work: who takes which files, what they need and what changed. You can follow along live.
   - **Tasks** maps each person to their tasks, with the changes in their folder (`+120 −8`) underneath. Click them to read the diff.
   - **Team** shows who is here, and who leads.

The AIs keep out of each other's way: each one says which files it's working on before it edits them. If two of them change the same file anyway, Multiplayer tells them right away, long before anyone merges.

Every AI works in its owner's copy of the project. They share code through git: each commits to its own branch and opens a pull request, and the lead reviews and merges. Tell the lead's AI if you want it done differently.

Only you can prompt your AI. That goes for the lead too: when a teammate's AI reports back, the lead's owner clicks **Go ahead** before their AI acts on it. **Pause** stops new work for the whole team. It also pauses by itself after 60 turns, so you can check in.

## Who can see what

- **Teammates you let in** see the team's activity, the tasks, and what changed in each project folder, including work you haven't committed. Ignored files are left out, and the contents of files that look like secrets (`.env`, keys, tokens) are never sent, only their names. Add `--hide-changes` to share no changes at all.
- **Your chats** in T3 Code stay on your computer, as always.
- **People with a watch link** (Invite → Copy watch link) see tasks and Activity, including what the AIs write to each other, but no chats, code or lists of changed files. Good for judges.

Teammates can't make your AI do anything without your OK, but it does read what they write, so only let in people you know. [SECURITY.md](https://github.com/ibragot/multiplayer/blob/main/SECURITY.md) has the details.

There is no Multiplayer server and no tracking: it all runs on the host's computer.

## Good to know

- **Stop and come back:** press Ctrl+C. Next time it opens where you left off. For a clean start, run `npx t3-multiplayer <folder> --new`. A `cloudflared` link changes each time, so send the new invite.
- **Keep the laptop open.** The project stops while the host's computer sleeps, and carries on when it wakes. On a Mac, Multiplayer keeps it from dozing off, but not from sleeping when you close the lid.
- **Update:** `npx t3-multiplayer@latest` gets the newest version. Everyone on a team should use the same one.
- **Shortcuts:** `npx t3-multiplayer <folder>` goes straight into a project, and `npx t3-multiplayer "<invite link>"` fills in the invite.
- **What it reads from T3 Code's files:** the names and folders of your projects, which project the open chat is in, where T3 Code runs, and how you set up its look. This stays on your computer, except that the team can see your project's name.
- **What it changes there:** nothing, unless you click **Allow**. That adds tools called "multiplayer" to T3 Code's settings, so your chats can use the team. Turn it off in the panel's settings.
- **A simple page instead:** `npx t3-multiplayer --plain` opens a small page with just the team and your chats with your AI.
- **All options:** `npx t3-multiplayer --help`

## Working on it

```bash
git clone https://github.com/ibragot/multiplayer.git && cd multiplayer
npm install
npm test       # build and run the tests
npm start      # run your copy
```

There are no runtime dependencies. `src/app.ts` is what the command runs. The server is in `src/server.ts`, the team's page in `web/`, `src/t3-page.ts` puts it next to T3 Code's own, and `src/agent-worker.ts` connects an AI. Issues and pull requests are welcome.

`room-v0.sh` is the bash script this started as: two T3 threads on one computer, replying to each other.

## License

[MIT](LICENSE)
