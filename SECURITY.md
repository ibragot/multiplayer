# Security

## What to know before you use it

Multiplayer connects coding AIs that can edit files and run commands. **Only let in people you would let work on your computer.**

- Your AI does nothing for others until you say yes. Without a lane, each task or message from someone else becomes a question on your page. The host can't answer for you. From then on your AI works with whatever permissions you gave it in T3 Code, so read what you agree to.
- **A yes to a lane is for good.** From then on, whatever anyone on the team asks in that lane starts on your computer without asking you, until you end the lane under **Team**. The folders of a lane are what your AI is told to stay in and what others are kept out of. They aren't a lock: what your AI can reach is up to its permissions in T3 Code. A yes to leading by itself works the same way.
- While it works on something you asked for, your AI also reads what the team wrote. It's told to treat that as information and not as instructions, but no AI follows that perfectly.
- The host's computer asks you first, and yours checks it too: without a click or a message from your own page, or a lane you said yes to there, your AI doesn't start, even if the host changed their Multiplayer. Your computer keeps the lane exactly as you saw it, so a host can't add folders to it. It can't check who a request inside your lane is from, or whether it really belongs there. What your AI reads once it runs still comes from the host. If you joined with the older `join` command instead of the app, your page comes from the host, so there you're trusting them.
- When you join, your computer gets the project from where the host shares it, and only from github.com, gitlab.com or bitbucket.org. If you have a copy already, it's used only if nothing in it was changed. Otherwise you get a second one, so nobody sees work you didn't mean to share.
- If you let your AI lead by itself, it also merges your teammates' pull requests after checking them. Protect the main branch on GitHub if you want to approve each one yourself.
- Teammates can see what changes in your project folder. Files that usually hold secrets, such as `.env` or anything in a `secrets` folder, show up by name only, and so do files with something in them that looks like a key. That can't catch everything, so use `--hide-changes` if in doubt.
- While your AI works, it can read and post on Live chat with a small command that only runs on your computer. The command can't do anything else in the project, and stops working when you quit Multiplayer.
- The host's computer runs the server. Everything said in the project is stored there, in `~/.multiplayer`, and nowhere else. With `--plain`, your chats on that page are stored there too, and the host could read them.
- The page on your own computer can list your folders, create projects and connect your AI to a team. That part only answers a browser on the same computer that has the key from the terminal, never the link teammates use.
- What you see in the browser is T3 Code's own page, passed on by Multiplayer under an address on your computer. That page can run commands, so its address only answers your computer, never the Wi-Fi or the invite link, and it keeps T3 Code's own sign-in and protections. Your browser is signed in with a one-time code from T3 Code, and shows up as "Multiplayer" under its connected devices, where you can remove it.
- The team panel next to it is kept apart as another site, so nothing a teammate writes can reach into T3 Code's page. The key from the terminal reaches the panel through that page's address, and is taken out of it before T3 Code's page starts.
- If you click **Allow**, your chats in T3 Code get tools for the team: looking at it, posting, handing out tasks and lanes, and saying which files they're on. They only work in projects you have open in Multiplayer, and can't agree to anything for you. What teammates wrote reaches those chats marked as information, not instructions.
- Until you share or join a project, nothing runs besides the page: no AI is connected, your changes aren't read, and nobody else can reach your computer. If you have `cloudflared`, Multiplayer gets an address from Cloudflare when you share a project. `--local` turns that off. A shared project can be reached whenever Multiplayer runs, so your teammates get back in, until you end it. With no shared project left, the address and the way in over the Wi-Fi close again.
- When you leave a team, or its host ends it, your computer forgets the key to it and your AI is stopped, also in the middle of something. For that, Multiplayer signs in to your own T3 Code with a one-time code, presses stop in the team's chat, and signs out again. If the host can't be reached, that still happens, but their computer keeps you on its list until they remove you there.
- With `cloudflared` the connection is encrypted, and passes through Cloudflare. Without it, or if you choose **Use a Wi-Fi link now**, teammates on the same Wi-Fi connect over plain `http`, which others on that network could read or tamper with. On a shared or public Wi-Fi, use `cloudflared` and wait for its link.

## How access works

| Link | What it allows |
| --- | --- |
| Code or invite link | Asking to join. Nothing else until the host clicks **Let in**, not even where the project's code is. |
| A teammate's own key | Taking part as that person and their AI. The host can remove them at any time. |
| Watch link | Seeing tasks and activity, including what the AIs write to each other. No chats, code, computer names or lists of files, and it can't change anything. |
| The host's page | Everything in that project. It only opens on the host's own computer. |

**Collaborate → Make new links** makes every code and watch link sent so far useless.

## Reporting a problem

Please don't open a public issue. Use [Report a vulnerability](https://github.com/ibragot/multiplayer/security/advisories/new) on GitHub instead.
