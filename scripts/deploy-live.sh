#!/usr/bin/env bash
# Deploys Earmark (the main, demo and research RequestVaults) to Aevum testnet and gets it ready to
# serve: role keys, funding, explorer verification, the deployment record and the web app's env.
#
#   ./scripts/deploy-live.sh keys             make every key that's missing (deployer, roles,
#                                             treasuries, client, app secrets) and print only the
#                                             deployer's address and what to ask the faucet for
#   ./scripts/deploy-live.sh deploy [--yes]   check the deployer's balance on Aevum testnet, print
#                                             the plan, then deploy, fund, verify on the explorer and
#                                             write the record and the web env. --yes: no question
#                                             (for a non-interactive shell)
#   ./scripts/deploy-live.sh --dry-run        keys + deploy on a fresh local anvil fork (port 8631)
#                                             with throwaway keys, then a few requests and
#                                             evidence/verify.mjs against the fork
#
# Options: --skip-verify (no explorer verification), --allow-dirty (deploy with uncommitted contract
#          changes; the record says so), --keep-fork (dry run: leave anvil running), --resume (dry
#          run: rerun against the kept fork and its keys, to check a rerun keeps keys, skips the
#          deploy and sends nothing new)
# Budget overrides (decimal amounts): EARMARK_NATIVE_RESERVE (tQDAY left on the deployer, default
# the larger of 0.1 and 10%), EARMARK_TUSD8_RESERVE (tUSD8 left on the deployer, default the larger
# of 0.5 and 20%).
#
# Keys are fresh testnet-only keys made with `cast wallet new` and written straight into
# deployments/.secrets/aevum-testnet.env (mode 600, git-ignored). A rerun reuses that file. No key
# is ever printed or passed as a command-line argument. Writes:
#   deployments/aevum-testnet.json     addresses, deploy block, commit, explorer links (commit it)
#   web/.env.production.local          the web app's env, mode 600, git-ignored (never print it)
set -euo pipefail
{ set +x; } 2>/dev/null

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

LIVE_RPC="https://rpc-test.qday.info"
EXPLORER="https://explorer-test.qday.info"
VERIFIER_URL="https://explorer-test.qday.info/api/"
CHAIN_ID=44005
TOKEN="0x456569838f1d43009A91ebA4263147Afd7233483"
FORK_PORT=8631
PRICE_DELAY_BLOCKS=1800
NODE_HELPER="web/scripts/deploy-live.mjs"

CMD=""; DRY=0; YES=0; SKIP_VERIFY=0; KEEP_FORK=0; ALLOW_DIRTY=0; RESUME=0
for a in "$@"; do
  case "$a" in
    keys|deploy) [ -z "$CMD" ] || { echo "deploy-live: one command at a time" >&2; exit 2; }; CMD="$a" ;;
    --dry-run) DRY=1 ;;
    --yes) YES=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --keep-fork) KEEP_FORK=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --resume) RESUME=1 ;;
    -h|--help) sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "deploy-live: unknown argument $a (see --help)" >&2; exit 2 ;;
  esac
done
if [ "$DRY" = 1 ]; then
  [ -z "$CMD" ] || { echo "deploy-live: --dry-run runs keys and deploy itself; give no command" >&2; exit 2; }
else
  [ -n "$CMD" ] || { echo "usage: ./scripts/deploy-live.sh keys | deploy [--yes] | --dry-run (see --help)" >&2; exit 2; }
  [ "$RESUME" = 0 ] || { echo "deploy-live: --resume is for --dry-run only (a live rerun resumes on its own)" >&2; exit 2; }
fi

say() { printf '\n== %s\n' "$*"; }
die() { echo "deploy-live: $*" >&2; exit 1; }

# ------------------------------------------------------------------ roles
# name in the secrets file, and the role's name in the roles file the node helper reads
ROLE_KEYS=(RELAYER AGENT DEMO_CUSTOMER MODEL_SELLER DATA_SELLER DEMO_AGENT DEMO_VAULT_CUSTOMER
  DEMO_VAULT_MODEL_SELLER DEMO_VAULT_DATA_SELLER RESEARCH_AGENT RESEARCH_SELLER TREASURY
  RESEARCH_TREASURY CLIENT)
ROLE_IDS=(relayer agent demoCustomer modelSeller dataSeller demoAgent demoVaultCustomer
  demoVaultModelSeller demoVaultDataSeller researchAgent researchSeller treasury
  researchTreasury client)
SECRETS=(SELLER_AUTH_SECRET QUOTE_SECRET)
# what the web app gets (the deployer, client and treasury keys stay in the secrets file)
WEB_SECRETS=(RELAYER_KEY AGENT_KEY DEMO_CUSTOMER_KEY MODEL_SELLER_KEY DATA_SELLER_KEY DEMO_AGENT_KEY
  DEMO_VAULT_CUSTOMER_KEY DEMO_VAULT_MODEL_SELLER_KEY DEMO_VAULT_DATA_SELLER_KEY RESEARCH_AGENT_KEY
  RESEARCH_SELLER_KEY SELLER_AUTH_SECRET QUOTE_SECRET)

# ------------------------------------------------------------------ mode
if [ "$DRY" = 1 ]; then
  RPC="http://127.0.0.1:$FORK_PORT"
  OUT_DIR="deployments/.dry-run"
  OUT_JSON="$OUT_DIR/aevum-testnet.json"
  ENV_OUT="$OUT_DIR/env.production.local"
  SECRETS_FILE="$OUT_DIR/.secrets/aevum-testnet.env"
  if [ "$RESUME" = 0 ]; then rm -rf "$OUT_DIR"; fi
else
  RPC="$LIVE_RPC"
  OUT_DIR="deployments"
  OUT_JSON="deployments/aevum-testnet.json"
  ENV_OUT="web/.env.production.local"
  SECRETS_FILE="deployments/.secrets/aevum-testnet.env"
fi
mkdir -p "$OUT_DIR"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/earmark-deploy.XXXXXX")"
chmod 700 "$WORK"
LOG="$WORK/deploy.log"
[ "$DRY" = 0 ] || LOG="$OUT_DIR/deploy-live.log"
ANVIL_PID=""
cleanup() {
  rm -rf "$WORK"
  if [ -n "$ANVIL_PID" ] && [ "$KEEP_FORK" = 0 ]; then kill "$ANVIL_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT

# a value from the secrets file onto stdout, for a pipe only (never a variable, argument or screen)
secret() {
  [ ! -t 1 ] || die "secret $1 would go to the screen"
  grep -E "^$1=" "$SECRETS_FILE" | head -n 1 | cut -d= -f2- | tr -d '\n'
}
has_secret() { [ -f "$SECRETS_FILE" ] && grep -qE "^$1=.+" "$SECRETS_FILE"; }
addr_of() { secret "$1" | node "$NODE_HELPER" address; }

# ------------------------------------------------------------------ keys
make_keys() {
  for tool in cast jq node openssl git; do command -v "$tool" >/dev/null || die "$tool is not installed"; done
  [ -d web/node_modules/viem ] || die "web/node_modules is missing: run (cd web && npm ci)"
  mkdir -p "$(dirname "$SECRETS_FILE")"
  chmod 700 "$(dirname "$SECRETS_FILE")"
  if [ ! -f "$SECRETS_FILE" ]; then
    (umask 077 && printf '# Testnet-only keys made by scripts/deploy-live.sh. Never commit, never print.\n' > "$SECRETS_FILE")
  fi
  chmod 600 "$SECRETS_FILE"
  git check-ignore -q "$SECRETS_FILE" || die "$SECRETS_FILE is not git-ignored; fix deployments/.gitignore before making keys"

  local made=0 kept=0 name
  for name in DEPLOYER_KEY $(printf '%s_KEY ' "${ROLE_KEYS[@]}"); do
    if has_secret "$name"; then kept=$((kept + 1)); continue; fi
    # straight from cast into the file: the key is never in a variable, an argument or on screen
    { printf '%s=' "$name"
      cast wallet new --json | jq -er 'if type == "object" and has("data") then .data[0].private_key else .[0].private_key end'
    } >> "$SECRETS_FILE"
    made=$((made + 1))
  done
  for name in "${SECRETS[@]}"; do
    if has_secret "$name"; then kept=$((kept + 1)); continue; fi
    { printf '%s=' "$name"; openssl rand -hex 32; } >> "$SECRETS_FILE"
    made=$((made + 1))
  done
  for name in DEPLOYER_KEY $(printf '%s_KEY ' "${ROLE_KEYS[@]}"); do
    [ "$(addr_of "$name" | wc -c)" -ge 42 ] || die "$name in $SECRETS_FILE is not a valid key"
  done
  echo "keys: $made made, $kept reused, in $SECRETS_FILE (mode 600, git-ignored; values not shown)"
}

# ------------------------------------------------------------------ keys command (live)
if [ "$CMD" = keys ]; then
  say "Keys"
  make_keys
  DEPLOYER="$(addr_of DEPLOYER_KEY)"
  say "Deployer"
  echo "  $DEPLOYER"
  echo "  explorer: $EXPLORER/address/$DEPLOYER"
  echo
  echo "Ask the QDay faucet (Discord) to send this address about 1 tQDAY and 5 tUSD8."
  echo "Minimum the plan accepts: about 0.25 tQDAY and 1.3 tUSD8 (fewer demo requests)."
  echo "Then run: ./scripts/deploy-live.sh deploy --yes"
  exit 0
fi

# ------------------------------------------------------------------ preflight
say "Preflight ($([ "$DRY" = 1 ] && echo "dry run on a local fork, port $FORK_PORT" || echo "LIVE: $RPC"))"
for tool in forge cast node jq git; do command -v "$tool" >/dev/null || die "$tool is not installed"; done
[ "$DRY" = 0 ] || command -v anvil >/dev/null || die "anvil is not installed"
[ -d web/node_modules/viem ] || die "web/node_modules is missing: run (cd web && npm ci)"

COMMIT="$(git rev-parse HEAD)"
DIRTY=0
if [ -n "$(git status --porcelain -- contracts/src contracts/script contracts/foundry.toml)" ]; then DIRTY=1; fi
if [ "$DRY" = 0 ] && [ "$DIRTY" = 1 ] && [ "$ALLOW_DIRTY" = 0 ]; then
  die "contracts/ has uncommitted changes, so the verified source wouldn't match commit $COMMIT. Commit first, or pass --allow-dirty"
fi
echo "commit $COMMIT$([ "$DIRTY" = 1 ] && echo " (contracts have uncommitted changes)")"

if [ "$DRY" = 0 ]; then
  [ -f "$SECRETS_FILE" ] && has_secret DEPLOYER_KEY || die "no keys yet: run ./scripts/deploy-live.sh keys, fund the deployer, then deploy"
  git check-ignore -q "$SECRETS_FILE" || die "$SECRETS_FILE is not git-ignored"
fi

# ------------------------------------------------------------------ the dry run's fork
if [ "$DRY" = 1 ] && [ "$RESUME" = 1 ]; then
  [ "$(cast rpc web3_clientVersion --rpc-url "$RPC" 2>/dev/null | grep -ci anvil)" -ge 1 ] ||
    die "--resume needs the fork a previous --dry-run --keep-fork left on :$FORK_PORT"
  echo "reusing the anvil fork on :$FORK_PORT and the keys in $SECRETS_FILE"
elif [ "$DRY" = 1 ]; then
  if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 || lsof -nP -iTCP:"$FORK_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    die "port $FORK_PORT is already in use; stop that node first (this script won't reuse or kill it)"
  fi
  anvil --fork-url "${AEVUM_FORK_URL:-$LIVE_RPC}" --port "$FORK_PORT" --chain-id "$CHAIN_ID" --hardfork shanghai \
    > "$OUT_DIR/anvil.log" 2>&1 &
  ANVIL_PID=$!
  for _ in $(seq 120); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.5; done
  echo "anvil pid $ANVIL_PID forking $LIVE_RPC on :$FORK_PORT"
fi

[ "$(cast chain-id --rpc-url "$RPC")" = "$CHAIN_ID" ] || die "$RPC is not chain $CHAIN_ID"
[ "$(cast code "$TOKEN" --rpc-url "$RPC" | wc -c)" -gt 10 ] || die "tUSD8 ($TOKEN) has no code on $RPC"
GAS_PRICE="$(cast gas-price --rpc-url "$RPC")"
echo "chain $CHAIN_ID, block $(cast block-number --rpc-url "$RPC"), gas price $GAS_PRICE wei"

if [ "$DRY" = 1 ]; then
  say "Keys (throwaway, $SECRETS_FILE)"
  make_keys
fi

say "Build the contracts"
if [ -x ./heavy.sh ]; then (cd contracts && ../heavy.sh forge build >/dev/null); else (cd contracts && forge build >/dev/null); fi
echo "forge build ok"

say "Addresses"
DEPLOYER="$(addr_of DEPLOYER_KEY)"
ROLES_JSON="$WORK/roles.json"
{
  printf '{\n  "deployer": "%s"' "$DEPLOYER"
  i=0
  for r in "${ROLE_KEYS[@]}"; do
    printf ',\n  "%s": "%s"' "${ROLE_IDS[$i]}" "$(addr_of "${r}_KEY")"
    i=$((i + 1))
  done
  printf '\n}\n'
} > "$ROLES_JSON"
jq -r 'to_entries[] | "  \(.key): \(.value)"' "$ROLES_JSON"
[ "$(jq '[.[]] | length' "$ROLES_JSON")" = "$(jq '[.[]] | unique | length' "$ROLES_JSON")" ] || die "two roles share an address"

# the dry run's faucet: what the live deployer will hold, about 1 tQDAY and 5 tUSD8
if [ "$DRY" = 1 ] && [ "$RESUME" = 0 ]; then
  say "Fork faucet: 1 tQDAY (anvil_setBalance) and 5 tUSD8 (impersonated holder) to the deployer"
  node "$NODE_HELPER" fork-fund --rpc "$RPC" --to "$DEPLOYER" --native 1000000000000000000 --tusd8 5000000
fi

# ------------------------------------------------------------------ the deployer's balance
say "Deployer balance on $([ "$DRY" = 1 ] && echo "the fork" || echo "Aevum testnet")"
D_NATIVE="$(cast balance "$DEPLOYER" --rpc-url "$RPC")"
D_TUSD8="$(cast call "$TOKEN" "balanceOf(address)(uint256)" "$DEPLOYER" --rpc-url "$RPC" | awk '{print $1}')"
echo "  $DEPLOYER: $(cast from-wei "$D_NATIVE") tQDAY, $D_TUSD8 tUSD8 units"

# ------------------------------------------------------------------ already deployed?
PREVIOUS=""
if { [ "$DRY" = 0 ] || [ "$RESUME" = 1 ]; } && [ -f "$OUT_JSON" ]; then
  MAIN_ADDR="$(jq -r '.contracts.main.address // empty' "$OUT_JSON")"
  if [ -n "$MAIN_ADDR" ] && [ "$(cast code "$MAIN_ADDR" --rpc-url "$RPC" | wc -c)" -gt 10 ]; then
    cp "$OUT_JSON" "$WORK/previous.json"
    PREVIOUS="$WORK/previous.json"
    echo "already deployed: $OUT_JSON points at live contracts (main $MAIN_ADDR); deploy is skipped, funding only tops up"
  fi
fi
if [ -z "$PREVIOUS" ] && [ "$D_NATIVE" = 0 ]; then
  die "the deployer $DEPLOYER holds no tQDAY yet. Ask the faucet for about 1 tQDAY and 5 tUSD8, then rerun"
fi

# ------------------------------------------------------------------ the plan
say "Budget"
PLAN="$WORK/plan.json"
node "$NODE_HELPER" plan --rpc "$RPC" --roles "$ROLES_JSON" --out "$PLAN" ${PREVIOUS:+--deployed "$PREVIOUS"}

if [ "$DRY" = 0 ] && [ "$YES" = 0 ]; then
  [ -t 0 ] || die "no terminal to ask in: rerun with --yes to go ahead with the plan above"
  printf '\nSend these transactions to Aevum testnet? Type yes: '
  read -r answer
  [ "$answer" = yes ] || die "stopped before sending anything"
fi

# ------------------------------------------------------------------ deploy
if [ -z "$PREVIOUS" ]; then
  say "Deploy the three vaults (forge script, legacy txs, --slow)"
  # forge signs from a throwaway encrypted keystore, so the raw key never sits in its arguments,
  # environment or traces; the folder is deleted on exit
  KS="$(secret DEPLOYER_KEY | node "$NODE_HELPER" keystore "$WORK")"
  jqa() { jq -r ".$1" "$ROLES_JSON"; }
  STARTED="$(date +%s)"
  set +e
  (
    cd contracts
    OWNER="$DEPLOYER" AGENT="$(jqa agent)" TREASURY="$(jqa treasury)" PRICE_DELAY_BLOCKS="$PRICE_DELAY_BLOCKS" \
    SELLERS="$(jqa modelSeller),$(jqa dataSeller),$(jqa researchSeller)" SELLER_PRICES="5000,1000,4000" \
    CUSTOMER_FUNDING=0 \
    DEMO_AGENT="$(jqa demoAgent)" DEMO_SELLERS="$(jqa demoVaultModelSeller),$(jqa demoVaultDataSeller)" DEMO_SELLER_PRICES="5000,1000" \
    DEMO_CUSTOMER_FUNDING=0 \
    RESEARCH_AGENT="$(jqa researchAgent)" RESEARCH_SELLERS="$(jqa modelSeller)" RESEARCH_SELLER_PRICES="3000" \
    RESEARCH_TREASURY="$(jqa researchTreasury)" RESEARCH_SELLER="$(jqa researchSeller)" \
    forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast --legacy --slow --with-gas-price "$GAS_PRICE" \
      --keystore "$KS" --password-file "$WORK/password" --sender "$DEPLOYER"
  ) > "$LOG" 2>&1
  rc=$?
  set -e
  rm -f "$KS" "$WORK/password"
  grep -E "RequestVault|DemoVault|ResearchVault|ONCHAIN EXECUTION|Total Paid|Error|error" "$LOG" | sed 's/^/  /' || true
  if [ "$rc" != 0 ]; then
    FAILED_LOG="$(dirname "$SECRETS_FILE")/deploy-failed.log"
    cp "$LOG" "$FAILED_LOG"
    die "forge script failed (exit $rc); log: $FAILED_LOG"
  fi
  BROADCAST="contracts/broadcast/Deploy.s.sol/$CHAIN_ID/run-latest.json"
  [ -f "$BROADCAST" ] || die "no broadcast record at $BROADCAST"
  [ "$(jq -r '.timestamp' "$BROADCAST" | cut -c1-10)" -ge "$STARTED" ] || die "$BROADCAST is older than this run"
  cp "$BROADCAST" "$WORK/broadcast.json"
fi

# ------------------------------------------------------------------ fund
say "Fund (top up to the plan)"
secret DEPLOYER_KEY | node "$NODE_HELPER" fund --rpc "$RPC" --plan "$PLAN"

# ------------------------------------------------------------------ record
say "Deployment record"
if [ -n "$PREVIOUS" ]; then SOURCE=(--previous "$PREVIOUS"); else SOURCE=(--broadcast "$WORK/broadcast.json"); fi
DEPLOY_COMMIT="$COMMIT" DEPLOY_COMMIT_DIRTY="$DIRTY" EXPLORER_URL="$EXPLORER" PUBLIC_RPC="$RPC" \
  node "$NODE_HELPER" record --rpc "$RPC" --roles "$ROLES_JSON" --plan "$PLAN" --out "$OUT_JSON" "${SOURCE[@]}"

# ------------------------------------------------------------------ explorer verification
say "Explorer verification (blockscout at $VERIFIER_URL)"
ctor_args() {   # name -> ABI-encoded constructor arguments, from what the vault holds
  local n="$1" sellers prices
  sellers="$(jq -r ".contracts.$n.sellers | [.[].address] | join(\",\")" "$OUT_JSON")"
  prices="$(jq -r ".contracts.$n.sellers | [.[].maxPricePerCall] | join(\",\")" "$OUT_JSON")"
  cast abi-encode "constructor(address,address,address,address,uint256,address[],uint256[])" \
    "$TOKEN" "$(jq -r ".contracts.$n.owner" "$OUT_JSON")" "$(jq -r ".contracts.$n.agent" "$OUT_JSON")" \
    "$(jq -r ".contracts.$n.treasury" "$OUT_JSON")" "$PRICE_DELAY_BLOCKS" "[$sellers]" "[$prices]"
}
VERIFY_FAILED=0
for n in main demo research; do
  addr="$(jq -r ".contracts.$n.address" "$OUT_JSON")"
  [ "$(jq -r ".contracts.$n.verified" "$OUT_JSON")" = verified ] && { echo "  $n $addr: already verified"; continue; }
  args="$(ctor_args "$n")"
  cmd="cd contracts && forge verify-contract $addr src/RequestVault.sol:RequestVault --chain $CHAIN_ID --verifier blockscout --verifier-url $VERIFIER_URL --compiler-version 0.8.24 --constructor-args $args --watch --retries 10 --delay 6"
  if [ "$DRY" = 1 ]; then
    # the fork's addresses don't exist on the explorer: check the verification input builds
    if (cd contracts && forge verify-contract "$addr" src/RequestVault.sol:RequestVault --chain "$CHAIN_ID" --verifier blockscout \
          --verifier-url "$VERIFIER_URL" --compiler-version 0.8.24 --constructor-args "$args" --show-standard-json-input >/dev/null 2>&1); then
      echo "  $n $addr: verification input builds (dry run: not submitted)"
      node "$NODE_HELPER" set-verified --out "$OUT_JSON" --name "$n" --status "dry-run: not submitted" --command "$cmd"
    else
      echo "  $n $addr: forge couldn't build the verification input"; VERIFY_FAILED=1
    fi
    continue
  fi
  if [ "$SKIP_VERIFY" = 1 ]; then
    node "$NODE_HELPER" set-verified --out "$OUT_JSON" --name "$n" --status "skipped" --command "$cmd"
    echo "  $n $addr: skipped; to verify: ($cmd)"
    continue
  fi
  if (cd contracts && forge verify-contract "$addr" src/RequestVault.sol:RequestVault --chain "$CHAIN_ID" --verifier blockscout \
        --verifier-url "$VERIFIER_URL" --compiler-version 0.8.24 --constructor-args "$args" --watch --retries 10 --delay 6) \
        > "$WORK/verify-$n.log" 2>&1; then
    node "$NODE_HELPER" set-verified --out "$OUT_JSON" --name "$n" --status verified
    echo "  $n $addr: verified ($EXPLORER/address/$addr?tab=contract)"
  else
    VERIFY_FAILED=1
    node "$NODE_HELPER" set-verified --out "$OUT_JSON" --name "$n" --status failed --command "$cmd"
    echo "  $n $addr: verification FAILED (carrying on). Last lines:"
    tail -n 5 "$WORK/verify-$n.log" | sed 's/^/      /'
    echo "    retry: ($cmd)"
  fi
done

# ------------------------------------------------------------------ the web app's env
say "Web env: $ENV_OUT (mode 600, values not shown)"
ENV_DIR="$(dirname "$ENV_OUT")"
TMP_ENV="$(umask 077 && mktemp "$ENV_DIR/.env.deploy-live.XXXXXX")"
node "$NODE_HELPER" env-lines --deployment "$OUT_JSON" > "$TMP_ENV"
for s in "${WEB_SECRETS[@]}"; do
  has_secret "$s" || die "$s is missing from $SECRETS_FILE"
  grep -E "^$s=" "$SECRETS_FILE" | head -n 1 >> "$TMP_ENV"
done
HAVE_AI=0
if [ "$DRY" = 0 ] && ./keys.sh missing ANTHROPIC_API_KEY_BACKUP >/dev/null 2>&1; then
  ./keys.sh env "$TMP_ENV" ANTHROPIC_API_KEY_BACKUP >/dev/null
  HAVE_AI=1
fi
chmod 600 "$TMP_ENV"
mv -f "$TMP_ENV" "$ENV_OUT"
git check-ignore -q "$ENV_OUT" || die "$ENV_OUT is not git-ignored; delete it and fix .gitignore"
echo "  wrote $(grep -c '=' "$ENV_OUT") names: the addresses, ${#WEB_SECRETS[@]} keys and secrets from $SECRETS_FILE$([ "$HAVE_AI" = 1 ] && echo ", and ANTHROPIC_API_KEY_BACKUP from the keychain")"
[ "$DRY" = 1 ] || [ "$HAVE_AI" = 1 ] || echo "  note: ANTHROPIC_API_KEY_BACKUP isn't in the keychain, so the model seller has no key yet"
[ "$DRY" = 0 ] || echo "  note: the dry run leaves out ANTHROPIC_API_KEY_BACKUP (no model calls on the fork)"

# ------------------------------------------------------------------ dry run: requests, then verify
if [ "$DRY" = 1 ]; then
  say "Dry run: a few requests through the fork"
  node web/scripts/onchain-smoke.mjs --rpc "$RPC" --deployment "$OUT_JSON" --keys "$SECRETS_FILE"

  say "Dry run: evidence/verify.mjs against the fork"
  node evidence/verify.mjs --rpc "$RPC" --deployments "$OUT_JSON" --out "$OUT_DIR/verify" > "$OUT_DIR/verify.md" ||
    { tail -n 40 "$OUT_DIR/verify.md"; die "verify.mjs did not pass on the fork"; }
  sed -n '1,60p' "$OUT_DIR/verify.md"
fi

# ------------------------------------------------------------------ what to do next
say "Vercel env (not run; paste when ready)"
node "$NODE_HELPER" vercel --deployment "$OUT_JSON" --secrets "$SECRETS_FILE"

say "Done"
echo "  record:   $OUT_JSON"
echo "  web env:  $ENV_OUT"
echo "  main vault: $(jq -r .contracts.main.explorer "$OUT_JSON")"
echo "  re-check from the public RPC: node evidence/verify.mjs --rpc $LIVE_RPC --deployments deployments/aevum-testnet.json"
[ "$VERIFY_FAILED" = 0 ] || echo "  explorer verification failed for at least one vault: the retry commands are above and in $OUT_JSON"
if [ "$DRY" = 1 ] && [ "$KEEP_FORK" = 1 ]; then echo "  the fork is still running on :$FORK_PORT (pid $ANVIL_PID)"; fi
exit 0
