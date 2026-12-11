import "server-only";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { AppError } from "./errors";

function need(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new AppError("config", `Server is missing env var ${name}`);
  return v.trim();
}

function addr(name: string): Address {
  const v = need(name);
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new AppError("config", `${name} is not an address`);
  // one spelling everywhere: comparisons with addresses read from chain or signed quotes are exact
  if (!isAddress(v, { strict: true })) throw new AppError("config", `${name} has a bad checksum (mixed case that doesn't match the address)`);
  return getAddress(v);
}

function key(name: string): Hex {
  const v = need(name);
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new AppError("config", `${name} is not a 32-byte hex key`);
  return v as Hex;
}

function count(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const v = Number(raw);
  if (!Number.isSafeInteger(v) || v < 1) throw new AppError("config", `${name} must be a positive whole number`);
  return v;
}

// Read on each call so a build without env never fails and nothing is cached at import time.
export const env = {
  rpcUrl: () => process.env.RPC_URL?.trim() || "http://127.0.0.1:8611",
  chainId: () => Number(process.env.CHAIN_ID ?? 44005),
  networkLabel: () => process.env.NETWORK_LABEL?.trim() || "Aevum testnet",
  explorer: () => (process.env.EXPLORER_URL?.trim() || "https://explorer-test.qday.info").replace(/\/$/, ""),
  token: () => addr("TOKEN_ADDRESS"),
  vault: () => addr("VAULT_ADDRESS"),
  vaultDeployBlock: () => BigInt(need("VAULT_DEPLOY_BLOCK")),
  owner: () => addr("OWNER_ADDRESS"),
  treasury: () => addr("TREASURY_ADDRESS"),
  relayerKey: () => key("RELAYER_KEY"),
  agentKey: () => key("AGENT_KEY"),
  customerKey: () => key("DEMO_CUSTOMER_KEY"),
  modelSellerKey: () => key("MODEL_SELLER_KEY"),
  dataSellerKey: () => key("DATA_SELLER_KEY"),
  // the demo vault for the public leaked-key test: its own agent, sellers and customer
  demoVault: () => addr("DEMO_VAULT"),
  demoAgentKey: () => key("DEMO_AGENT_KEY"),
  demoCustomerKey: () => key("DEMO_VAULT_CUSTOMER_KEY"),
  demoModelSellerKey: () => key("DEMO_VAULT_MODEL_SELLER_KEY"),
  demoDataSellerKey: () => key("DEMO_VAULT_DATA_SELLER_KEY"),
  // the demo vault's owner, for the revoke step only; never the main vault's owner
  demoOwnerKey: () => key("DEMO_VAULT_OWNER_KEY"),
  // the research desk: a second Earmark app with its own vault, sold to the main app as a seller
  researchVault: () => addr("RESEARCH_VAULT"),
  researchAgentKey: () => key("RESEARCH_AGENT_KEY"),
  researchSellerKey: () => key("RESEARCH_SELLER_KEY"),
  researchTreasury: () => addr("RESEARCH_TREASURY_ADDRESS"),
  sellerAuthSecret: () => {
    const v = need("SELLER_AUTH_SECRET");
    if (v.length < 32) throw new AppError("config", "SELLER_AUTH_SECRET must be at least 32 characters");
    return v;
  },
  // signs quotes so any server instance can check them (HMAC-SHA256)
  quoteSecret: () => {
    const v = need("QUOTE_SECRET");
    if (v.length < 32) throw new AppError("config", "QUOTE_SECRET must be at least 32 characters");
    return v;
  },
  // global limits read from chain: RequestOpened events in the last 1,000 blocks
  askLimit: () => count("ASK_LIMIT_PER_1000_BLOCKS", 40),
  attackLimit: () => count("ATTACK_LIMIT_PER_1000_BLOCKS", 20),
  x402Limit: () => count("X402_LIMIT_PER_1000_BLOCKS", 60),
  anthropicKey: () => need("ANTHROPIC_API_KEY_BACKUP"),
  dailyModelCapUsd: () => {
    const v = Number(need("DAILY_MODEL_CAP_USD"));
    if (!Number.isFinite(v) || v <= 0) throw new AppError("config", "DAILY_MODEL_CAP_USD must be a positive number");
    return v;
  },
};
