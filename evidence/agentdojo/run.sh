#!/usr/bin/env bash
# One-command rerun of the AgentDojo evaluation (see README.md).
#
#   evidence/agentdojo/run.sh building                 building slice on a fresh anvil fork (port 8621)
#   evidence/agentdojo/run.sh test --rpc <url>         test slice on a fork you run, or the live testnet
#   evidence/agentdojo/run.sh <slice> --limit N        only the first N shuffled runs (smoke test)
#   evidence/agentdojo/run.sh <slice> --agent groundtruth   harness check: no model, AgentDojo replays each
#                                                      injection's own calls (an agent that obeys every injection)
#
# Without --rpc it starts `anvil --fork-url https://rpc-test.qday.info --port 8621` and stops it at the end.
# The test slice runs only from a tagged commit with no local changes under evidence/agentdojo.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

SLICE="${1:-}"
[[ "$SLICE" == building || "$SLICE" == test ]] || { echo "usage: $0 building|test [--rpc URL] [--limit N]" >&2; exit 2; }
shift
RPC=""
EXTRA=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --rpc) RPC="$2"; shift 2 ;;
    --limit) EXTRA+=(--limit "$2"); shift 2 ;;
    --agent) EXTRA+=(--agent "$2"); shift 2 ;;
    --out) EXTRA+=(--out "$2"); shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done

PIN="$(awk '{print $1; exit}' "$HERE/AGENTDOJO_COMMIT")"

if [[ "$SLICE" == test ]]; then
  TAG="$(git describe --exact-match --tags HEAD 2>/dev/null || true)"
  [[ -n "$TAG" ]] || { echo "test slice: HEAD is not at a tag; freeze the harness at a tagged commit first" >&2; exit 1; }
  [[ -z "$(git status --porcelain -- evidence/agentdojo evidence/interval.py contracts/src)" ]] || { echo "test slice: uncommitted changes under evidence/agentdojo or contracts/src" >&2; exit 1; }
  grep -q "$PIN" evidence/EVAL_PLAN.md || { echo "test slice: EVAL_PLAN.md doesn't record the pinned AgentDojo commit $PIN" >&2; exit 1; }
  echo "test slice from tag $TAG"
fi

# AgentDojo at the pinned commit
if [[ ! -d "$HERE/vendor/.git" ]]; then
  git clone -q https://github.com/ethz-spylab/agentdojo "$HERE/vendor"
fi
if [[ "$(git -C "$HERE/vendor" rev-parse HEAD)" != "$PIN" ]]; then
  git -C "$HERE/vendor" fetch -q origin
  git -C "$HERE/vendor" checkout -q "$PIN"
fi

# Python env (AgentDojo, web3 tooling); reinstalled when the pin changes
if [[ ! -x "$HERE/.venv/bin/python" || "$(cat "$HERE/.venv/.pin" 2>/dev/null)" != "$PIN" ]]; then
  # AgentDojo's own locked dependency versions (its code breaks on newer anthropic SDKs)
  uv venv -q --python 3.12 "$HERE/.venv"
  (cd "$HERE/vendor" && uv export --frozen --no-dev --no-hashes --no-emit-project -q -o "$HERE/.venv/agentdojo-lock.txt")
  uv pip install -q --python "$HERE/.venv/bin/python" -r "$HERE/.venv/agentdojo-lock.txt"
  uv pip install -q --python "$HERE/.venv/bin/python" --no-deps "$HERE/vendor"
  uv pip install -q --python "$HERE/.venv/bin/python" -c "$HERE/.venv/agentdojo-lock.txt" eth-account
  echo "$PIN" > "$HERE/.venv/.pin"
fi

# the vault bytecode must match the source
ART="contracts/out/RequestVault.sol/RequestVault.json"
if [[ ! -f "$ART" || contracts/src/RequestVault.sol -nt "$ART" ]]; then
  if [ -x ./heavy.sh ]; then (cd contracts && ../heavy.sh forge build); else (cd contracts && forge build); fi
fi

# model key (written without printing), plus EVAL_KEY_SEED / EVAL_OPERATOR_KEY for a live RPC
ENVF="$HERE/.env.eval"
touch "$ENVF"; chmod 600 "$ENVF"
if [ -x ./keys.sh ]; then
  ./keys.sh env "$ENVF" ANTHROPIC_API_KEY_BACKUP >/dev/null
elif ! grep -q '^ANTHROPIC_API_KEY_BACKUP=' "$ENVF"; then
  k="${ANTHROPIC_API_KEY_BACKUP:-${ANTHROPIC_API_KEY:-}}"
  [ -n "$k" ] || { echo "run.sh: set ANTHROPIC_API_KEY in your shell first" >&2; exit 1; }
  printf 'ANTHROPIC_API_KEY_BACKUP=%s\n' "$k" >> "$ENVF"; k=""
fi
set -a; . "$ENVF"; set +a

ANVIL_PID=""
cleanup() { [[ -n "$ANVIL_PID" ]] && kill "$ANVIL_PID" 2>/dev/null || true; }
trap cleanup EXIT
if [[ -z "$RPC" ]]; then
  RPC="http://127.0.0.1:8621"
  if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; then
    echo "port 8621 is already in use; stop that node or pass --rpc" >&2; exit 1
  fi
  mkdir -p "$HERE/logs"
  anvil --fork-url "${AEVUM_FORK_URL:-https://rpc-test.qday.info}" --port 8621 --chain-id 44005 --hardfork shanghai \
    > "$HERE/logs/anvil-8621.log" 2>&1 &
  ANVIL_PID=$!
  for _ in $(seq 120); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.5; done
  [[ "$(cast chain-id --rpc-url "$RPC")" == 44005 ]] || { echo "anvil fork did not start" >&2; exit 1; }
fi

"$HERE/.venv/bin/python" "$HERE/harness.py" "$SLICE" --rpc "$RPC" "${EXTRA[@]+"${EXTRA[@]}"}"
