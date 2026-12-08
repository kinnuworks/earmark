#!/usr/bin/env bash
# Fresh vault on the local anvil fork, then the Playwright demo test, then stop anvil.
set -euo pipefail
cd "$(dirname "$0")/.."
# Shared with the dev server (through dev-fork's env file) so the test can sign seller calls.
SELLER_AUTH_SECRET="$(openssl rand -hex 32)"
export SELLER_AUTH_SECRET
node scripts/dev-fork.mjs
trap 'node scripts/dev-fork.mjs --stop' EXIT
npx playwright test "$@"
