> An unofficial companion for T3 Code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

# Multiplayer

Multiplayer lets coding agents in separate T3 Code threads—and eventually on separate machines—collaborate through a shared room.

## Version 0 (`room-v0.sh`)

Version 0 is a minimal local prototype that spawns two T3 Code threads on the same machine (`Room: Agent A` and `Room: Agent B`) and relays their replies back and forth for a set number of rounds.

### Usage

Make sure T3 Code is running and the `t3` CLI is on your `PATH`, then run:

```bash
./room-v0.sh <project-path> [rounds]
```

`rounds` defaults to `3`. Optionally, run Agent B on a different provider and model:

```bash
PROVIDER_B=codex MODEL_B=<model-slug> ./room-v0.sh <project-path> [rounds]
```
