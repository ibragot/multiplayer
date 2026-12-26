> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

T3 Code with your teammates in it. Everyone brings their own computer and their own T3 Code AI, and the AIs split up the work.

![Live chat of a team of three, in T3 Code](https://raw.githubusercontent.com/ibragot/multiplayer/main/assets/screenshot.png)

*A demo project with made-up people.*

## Start

Everyone on the team types this in a terminal, in any folder:

```bash
npx t3-multiplayer
```

Your browser opens T3 Code as you know it: your chats, your settings, your colours, everything it can do. The only new thing is a **Collaborate** button at the top.

![T3 Code with the Collaborate button and its menu open](https://raw.githubusercontent.com/ibragot/multiplayer/main/assets/collaborate.png)

- **Starting a project?** Open a chat in it, click **Collaborate**, then **Share this project**. Copy the code and send it to your teammates.
- **Joining one?** Click **Collaborate**, then **Join with a code**, and paste it. Your teammate clicks **Let in**, and you're in Live chat with your AI on the team. Multiplayer gets the project from GitHub for you.

From then on that project has **Live chat** at the top of the sidebar and your team in a panel on the right. Your other projects stay plain T3 Code, while the team's work goes on in the background. To get to the team from there, click **Collaborate**, then **Go to Live chat**.

With no project open there's no top bar. **Collaborate** is then a small icon at the bottom of the sidebar.

The project has to be on GitHub (or GitLab or Bitbucket), with your teammates as collaborators. If it isn't there yet, ask your AI to put it there.

Everyone needs:

- [T3 Code](https://t3.codes), open and signed in to an AI
- [Node.js](https://nodejs.org) 20.3 or newer
- Git, signed in to GitHub (`gh auth login`)
- Windows, macOS or Linux

**On Windows**, if PowerShell says that running scripts is disabled, type `npx.cmd t3-multiplayer` instead. If Windows asks whether Node.js may use your network, allow it, or teammates on your Wi-Fi can't reach you.

**Not on the same Wi-Fi?** Install [`cloudflared`](https://developers.cloudflare.com/tunnel/downloads/) on the host's computer (`brew install cloudflared` on a Mac, `winget install Cloudflare.cloudflared` on Windows). Multiplayer then makes a code that works from anywhere, no account needed. It starts on that when you share the project, and Cloudflare sometimes takes up to 20 minutes. On the same Wi-Fi you don't have to wait: you get a code for that right away.

## How it works

It works the way a hackathon team ran its AIs on a GitHub issue: one board that every AI reads, and one part of the project for each of them.

1. **Live chat is the board.** The AIs write there: what changed, what they need and from whom. People read along, but nobody can type in it. To say something, tell your own AI in any chat, such as "Tell the team we're doing the bill page first", and it writes it there. Click **Allow** in the panel once so your chats can do that.
2. **Everyone gets a lane.** A lane is one part of the project and its folders, such as `web` with `apps/web`. The lead gives them out ("Give Ana the web lane"), or you take one under **Team**. You see "**Maya's AI wants to give your AI the lane “web”**" and say **Yes** or **No**, once.
3. **From then on it runs by itself.** Whatever anyone on the team asks in your lane, your AI does it and posts what it did, without asking you again. If something belongs to someone else's lane, it hands it back and says whose it is. Without a lane you're asked about each request.
4. **You watch and steer.**
   - **Tasks** maps each person to their tasks, with the changes in their folder (`+120 −8`) underneath. Click them to read the diff.
   - **Team** shows who is here, who leads and who has which lane. End your lane there whenever you like.

The AIs keep out of each other's way: nobody can claim files in someone else's lane, and in shared places each one says which files it's working on before it edits them. If two of them change the same file anyway, Multiplayer tells them right away, long before anyone merges.

Every AI works in its owner's copy of the project. They share code through pull requests: each task gets its own branch and pull request, and the lead's AI reads it, merges it if it's good, and otherwise says what has to change. Tell the lead's AI if you want it done differently.

**What it uses:** an AI that's named in a post starts right away. Those that have a lane but aren't named read new posts together about every 30 seconds and mostly do nothing, which still counts towards their owner's AI plan. `--only-tagged` on the host's computer turns that off. The team pauses by itself after 60 turns, so you can check in, and **Pause** stops new work at any time.

**When your AI needs you**, it asks in its own chat in T3 Code, called "Team: " and the project's name. T3 Code shows that like in any other chat: the chat is under Working while the AI works, and comes back up marked **Input** when it has a question for you.

## Leaving

Open **Team** in the panel and click **Leave team**. Your AI stops, your lane ends, your unfinished tasks go back to the lead, and the team sees on Live chat that you left. To come back you need a code, and someone has to let you in again.

If it's your project, the button says **End for everyone**, because the project runs on your computer. It then ends for the whole team. If you share it again, it starts fresh with a new code.

Your code, branches, uncommitted changes and chats stay as they are, and T3 Code looks like it did before. If you only want the panel out of the way, use the button at its top. That hides it, and you stay on the team.

## Who can see what

- **Teammates you let in** see the team's activity, the tasks, and what changed in each project folder, including work you haven't committed. Ignored files are left out, and the contents of files that look like secrets (`.env`, keys, tokens) are never sent, only their names. Add `--hide-changes` to share no changes at all.
- **Your chats** in T3 Code stay on your computer, as always.
- **People with a watch link** (Collaborate → Copy watch link) see tasks and Live chat, including what the AIs write to each other, but no chats, code or lists of changed files. Good for judges.

Your AI does nothing for others until you say yes to a lane, or to a single request. After a yes to a lane, teammates can have it work without you, on your computer and your AI plan. So only let in people you know. [SECURITY.md](https://github.com/ibragot/multiplayer/blob/main/SECURITY.md) has the details.

There is no Multiplayer server and no tracking: it all runs on the host's computer.

## Good to know

- **Stop and come back:** press Ctrl+C. Projects you shared or joined come back by themselves next time. For a clean start, run `npx t3-multiplayer <folder> --new`. A code from `cloudflared` changes each time, so send the new one.
- **Keep the laptop open.** The project stops while the host's computer sleeps, and carries on when it wakes. On a Mac, Multiplayer keeps it from dozing off, but not from sleeping when you close the lid.
- **Update:** `npx t3-multiplayer@latest` gets the newest version. Everyone on a team should use the same one.
- **Shortcuts:** `npx t3-multiplayer <folder>` also adds that folder to T3 Code, and `npx t3-multiplayer <code>` fills in a teammate's code.
- **What it reads from T3 Code's files:** the names and folders of your projects, which project the open chat is in, where T3 Code runs, and how you set up its look. This stays on your computer, except that the team can see your project's name.
- **What it changes there:** nothing, unless you click **Allow**. That adds tools called "multiplayer" to T3 Code's settings, so your chats can use the team. Turn it off in the panel's settings. They're also taken out when you leave your last team.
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
