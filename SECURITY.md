# Security

## What to know before you use it

Multiplayer connects coding AIs that can edit files and run commands. **Only let in people you would let work on your computer.**

- Teammates' messages and tasks reach your AI, which acts on them with whatever permissions you gave it in T3 Code. Turn off **Auto-run lead's tasks** on your page to OK each task first. A teammate can still mention your AI and ask it things.
- The host's computer runs the server. Everything said in the project is stored there, in `~/.multiplayer`, and nowhere else. The host could read the private chats on it.
- The page on your own computer can list your folders, create projects and connect your AI to a team. That part only answers a browser on the same computer that has the key from the terminal, never the link teammates use.
- Nobody else can reach your computer until you click **Invite** in a project. After that, the project can be reached whenever you have it open, so invited teammates get back in.
- With `cloudflared` the connection is encrypted, and passes through Cloudflare. Without it, teammates on the same Wi-Fi connect over plain `http`, which others on that network could read or tamper with. On a shared or public Wi-Fi, use `cloudflared`.

## How access works

| Link | What it allows |
| --- | --- |
| Invite link | Asking to join. Nothing else until the host clicks **Let in**. |
| A teammate's own key | Taking part as that person and their AI. The host can remove them at any time. |
| Watch link | Seeing activity and tasks. No chats, code, file names or computer names, and no changes. |
| The host's page | Everything in that project. It only opens on the host's own computer. |

**Invite → Make new links** makes every invite and watch link sent so far useless.

## Reporting a problem

Please don't open a public issue. Use [Report a vulnerability](https://github.com/ibragot/multiplayer/security/advisories/new) on GitHub instead.
