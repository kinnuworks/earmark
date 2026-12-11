// Run: npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import { env } from "./env";

const CHECKSUMMED = "0xBBDd9CAEE317e09a5247e89120C22cF22933517d";

test("VAULT_ADDRESS in lowercase reads as the checksummed address, so quotes for this vault match it", () => {
  process.env.VAULT_ADDRESS = CHECKSUMMED.toLowerCase();
  assert.equal(env.vault(), CHECKSUMMED);
});

test("a mixed-case VAULT_ADDRESS with a wrong checksum is refused as a config error", () => {
  process.env.VAULT_ADDRESS = "0xbBDd9CAEE317e09a5247e89120C22cF22933517d";
  assert.throws(() => env.vault(), /VAULT_ADDRESS/);
});
