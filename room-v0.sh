#!/usr/bin/env bash
# room-v0.sh: two T3 Code agents talk to each other on ONE machine.
#
# Needs: T3 Code running on this machine, and the `t3` command on your PATH.
# Usage:   ./room-v0.sh <project-path> [rounds]
# Example: ./room-v0.sh ~/code/my-app 3
#
# Optional: put Agent B on a different provider (e.g. Codex while A uses Claude).
# Find the exact model slug with `t3 thread configure <thread-id>` on any thread.
#   PROVIDER_B=codex MODEL_B=<model-slug> ./room-v0.sh ~/code/my-app

set -euo pipefail

PROJECT="${1:-.}"
ROUNDS="${2:-3}"

B_FLAGS=()
if [[ -n "${PROVIDER_B:-}" ]]; then
  B_FLAGS=(--provider "$PROVIDER_B" --model "${MODEL_B:?Set MODEL_B together with PROVIDER_B}")
fi

RULES="You are in a shared room with another coding agent. Keep every reply under 120 words. Do not edit any files; only plan. End each reply with a question or a proposal for the other agent."
TASK="Team task: plan how to add a /health endpoint with a test to this project, and agree who does which part."

ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT

# 1. Agent A opens the discussion.
#    `start --wait` prints the reply on stdout and "Thread <id>" on stderr.
MSG="$(t3 thread start "$PROJECT" "$RULES You are Agent A. $TASK Open the discussion." \
  --title "Room: Agent A" --wait 2>"$ERR")"
A="$(grep -m1 '^Thread ' "$ERR" | awk '{print $2}')"
echo "[Agent A] $MSG"
echo

# 2. Agent B joins and answers A's first message.
MSG="$(t3 thread start "$PROJECT" "$RULES You are Agent B. $TASK Agent A says: $MSG" \
  --title "Room: Agent B" --wait ${B_FLAGS[@]+"${B_FLAGS[@]}"} 2>"$ERR")"
B="$(grep -m1 '^Thread ' "$ERR" | awk '{print $2}')"
echo "[Agent B] $MSG"
echo

# 3. The relay: carry each reply to the other agent, labelled with who said it.
for ((i = 1; i <= ROUNDS; i++)); do
  MSG="$(t3 thread send "$A" "Agent B says: $MSG" --wait)"
  echo "[Agent A] $MSG"
  echo
  MSG="$(t3 thread send "$B" "Agent A says: $MSG" --wait)"
  echo "[Agent B] $MSG"
  echo
done

echo "Done. Open the 'Room: Agent A' and 'Room: Agent B' threads in T3 Code to see both sides."
