#!/usr/bin/env bash
# The checks that prove this project works: tests, typecheck, and the end-to-end script
# that walks the demo path in a real browser against the real API, recording a screen
# video of it. Exits non-zero when anything fails.
#
# Keep it fast enough to run often (a few minutes at most), stop any server it starts
# before it exits, and never make a check pass by skipping, weakening or special-casing it.
set -euo pipefail
cd "$(dirname "$0")"

# Contracts: unit, fuzz and invariant tests on a fork of Aevum with the real tUSD8 contract.
# Port 8611 is shared by every check and fork on this machine: never reuse or stop another run's anvil.
held=$(lsof -nP -iTCP:8611 -sTCP:LISTEN -t 2>/dev/null || true)
if [ -n "$held" ]; then
  echo "check.sh: port 8611 is already in use (pid $(echo $held)); another check or fork is running. Not touching it: wait for it to finish, then run again." >&2
  exit 1
fi
anvil --fork-url https://rpc-test.qday.info --port 8611 --chain-id 44005 --hardfork shanghai --silent &
anvil_pid=$!
trap 'kill $anvil_pid 2>/dev/null || true' EXIT
up=""
for i in $(seq 60); do
  kill -0 $anvil_pid 2>/dev/null || { echo "check.sh: anvil exited before answering on 8611 (did another run take the port?)" >&2; exit 1; }
  if lsof -nP -iTCP:8611 -sTCP:LISTEN -t 2>/dev/null | grep -qx "$anvil_pid" && cast chain-id --rpc-url http://127.0.0.1:8611 >/dev/null 2>&1; then up=1; break; fi
  sleep 1
done
[ -n "$up" ] || { echo "check.sh: anvil did not answer on 8611 within 60s" >&2; exit 1; }
(cd contracts && forge test --fork-url http://127.0.0.1:8611)
kill $anvil_pid; wait $anvil_pid 2>/dev/null || true; trap - EXIT

# Web: types, then the demo path in a real browser on a fresh fork (real model calls, video on).
(cd web && npm run -s typecheck)
(cd web && npm run -s e2e)
# Keep the latest demo-path recording as the rough cut.
mkdir -p .kit/rough-cut
latest=$(ls -t web/test-results/*/video.webm 2>/dev/null | head -1 || true)
[ -n "$latest" ] && cp "$latest" .kit/rough-cut/demo-path.webm

# Evidence labels: once evidence/EVAL_PLAN.md exists, the public text (README, submission text,
# video script) must label every evidence claim for its kind.
if [ -f evidence/EVAL_PLAN.md ] && [ -f evidence_lint.py ]; then
  python3 -I evidence_lint.py
fi

echo "check.sh: all checks passed"
