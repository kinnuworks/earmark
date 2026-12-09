#!/usr/bin/env bash
# Fresh vault on the local anvil fork, then the Playwright demo test, then stop anvil.
set -euo pipefail
cd "$(dirname "$0")/.."
# Shared with the dev server (through dev-fork's env file) so the test can sign seller calls.
SELLER_AUTH_SECRET="$(openssl rand -hex 32)"
export SELLER_AUTH_SECRET
# The outside x402 client's key: dev-fork funds it, the tests sign payments with it.
CLIENT_KEY="0x$(openssl rand -hex 32)"
export CLIENT_KEY
# The demo customers' throwaway fork keys: the limit and quote tests open requests as them.
DEMO_CUSTOMER_KEY="0x$(openssl rand -hex 32)"
DEMO_VAULT_CUSTOMER_KEY="0x$(openssl rand -hex 32)"
export DEMO_CUSTOMER_KEY DEMO_VAULT_CUSTOMER_KEY
node scripts/dev-fork.mjs
trap 'node scripts/dev-fork.mjs --stop' EXIT
npx playwright test "$@"
