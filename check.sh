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
anvil --fork-url https://rpc-test.qday.info --port 8611 --chain-id 44005 --hardfork shanghai --silent &
anvil_pid=$!
trap 'kill $anvil_pid 2>/dev/null || true' EXIT
for i in $(seq 30); do cast chain-id --rpc-url http://127.0.0.1:8611 >/dev/null 2>&1 && break; sleep 1; done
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
