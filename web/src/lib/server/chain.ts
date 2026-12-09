import "server-only";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  hashDomain,
  http,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
  type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { vaultAbi } from "../vaultAbi";
import type { NetworkInfo } from "../types";
import { env } from "./env";
import { AppError } from "./errors";

export { vaultAbi };

export const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function name() view returns (string)",
  "function version() view returns (string)",
]);

/** One deployed vault and the keys the server uses with it. */
export interface Vault {
  name: "main" | "demo" | "research";
  address: Address;
  agent: PrivateKeyAccount;
  customer: PrivateKeyAccount;
  modelSeller: PrivateKeyAccount;
  dataSeller?: PrivateKeyAccount; // the research desk buys only from the model seller
  researchSeller?: PrivateKeyAccount; // only the main vault sells on to the research desk
}

export const APP_NAMES = { main: "Earmark", demo: "Earmark (break-test vault)", research: "Earmark research desk" } as const;

type Clients = {
  chain: Chain;
  main: Vault;
  pub: PublicClient;
  relayer: WalletClient<Transport, Chain, Account>;
  accounts: {
    relayer: PrivateKeyAccount;
    agent: PrivateKeyAccount;
    customer: PrivateKeyAccount;
    modelSeller: PrivateKeyAccount;
    dataSeller: PrivateKeyAccount;
  };
};

const g = globalThis as unknown as {
  __earmarkClients?: { rpc: string; vault: string; c: Clients };
  __earmarkDemoVault?: { rpc: string; vault: string; v: Vault };
  __earmarkResearchVault?: { rpc: string; vault: string; v: Vault };
};

export function clients(): Clients {
  const rpc = env.rpcUrl();
  const vault = env.vault();
  if (g.__earmarkClients && g.__earmarkClients.rpc === rpc && g.__earmarkClients.vault === vault) {
    return g.__earmarkClients.c;
  }
  const chain = defineChain({
    id: env.chainId(),
    name: env.networkLabel(),
    nativeCurrency: { name: "Q", symbol: "Q", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const transport = http(rpc, { timeout: 30_000 });
  const pub = createPublicClient({ chain, transport }) as PublicClient;
  const relayerAccount = privateKeyToAccount(env.relayerKey());
  const main: Vault = {
    name: "main",
    address: vault,
    agent: privateKeyToAccount(env.agentKey()),
    customer: privateKeyToAccount(env.customerKey()),
    modelSeller: privateKeyToAccount(env.modelSellerKey()),
    dataSeller: privateKeyToAccount(env.dataSellerKey()),
    researchSeller: privateKeyToAccount(env.researchSellerKey()),
  };
  const c: Clients = {
    chain,
    pub,
    main,
    relayer: createWalletClient({ account: relayerAccount, chain, transport }),
    accounts: {
      relayer: relayerAccount,
      agent: main.agent,
      customer: main.customer,
      modelSeller: main.modelSeller,
      dataSeller: main.dataSeller!,
    },
  };
  g.__earmarkClients = { rpc, vault, c };
  return c;
}

/**
 * The separate vault for the public leaked-key break test. Its agent key is published on /attack,
 * so it has its own agent, its own listed sellers and its own customer funds. The main agent key
 * is never used here.
 */
export function demoVault(): Vault {
  const rpc = env.rpcUrl();
  const address = env.demoVault();
  if (g.__earmarkDemoVault && g.__earmarkDemoVault.rpc === rpc && g.__earmarkDemoVault.vault === address) {
    return g.__earmarkDemoVault.v;
  }
  const main = clients().main;
  const v: Vault = {
    name: "demo",
    address,
    agent: privateKeyToAccount(env.demoAgentKey()),
    customer: privateKeyToAccount(env.demoCustomerKey()),
    modelSeller: privateKeyToAccount(env.demoModelSellerKey()),
    dataSeller: privateKeyToAccount(env.demoDataSellerKey()),
  };
  if (v.address.toLowerCase() === main.address.toLowerCase()) throw new AppError("config", "DEMO_VAULT must be a different vault from VAULT_ADDRESS");
  for (const k of ["agent", "customer", "modelSeller", "dataSeller"] as const) {
    const mainAddrs = [main.agent, main.customer, main.modelSeller, main.dataSeller!].map((a) => a.address);
    if (mainAddrs.includes(v[k]!.address)) throw new AppError("config", `The demo vault's ${k} key must not be one of the main vault's keys`);
  }
  g.__earmarkDemoVault = { rpc, vault: address, v };
  return v;
}

/**
 * The research desk's own vault. Its customer is the desk's seller address on the main vault:
 * what the main app pays the desk funds the desk's request here. It buys only from the model seller.
 */
export function researchVault(): Vault {
  const rpc = env.rpcUrl();
  const address = env.researchVault();
  if (g.__earmarkResearchVault && g.__earmarkResearchVault.rpc === rpc && g.__earmarkResearchVault.vault === address) {
    return g.__earmarkResearchVault.v;
  }
  const main = clients().main;
  const v: Vault = {
    name: "research",
    address,
    agent: privateKeyToAccount(env.researchAgentKey()),
    customer: main.researchSeller!,
    modelSeller: main.modelSeller,
  };
  if (v.address.toLowerCase() === main.address.toLowerCase()) throw new AppError("config", "RESEARCH_VAULT must be a different vault from VAULT_ADDRESS");
  if (v.agent.address === main.agent.address) throw new AppError("config", "The research desk's agent must not be the main agent");
  g.__earmarkResearchVault = { rpc, vault: address, v };
  return v;
}

/** The vault at this address, if it is one of ours that sellers serve (main or research desk). */
export function servedVault(address?: string): Vault {
  const main = clients().main;
  if (!address || address.toLowerCase() === main.address.toLowerCase()) return main;
  const r = researchVault();
  if (address.toLowerCase() === r.address.toLowerCase()) return r;
  throw new AppError("bad-input", "Sellers only serve the main vault and the research desk's vault", 400);
}

/** True when this deployment runs on a local fork, not the public testnet. */
export function isForkNetwork(): boolean {
  return /fork/i.test(env.networkLabel()) || /127\.0\.0\.1|localhost/.test(env.rpcUrl());
}

export function network(vault: Address = env.vault()): NetworkInfo {
  return {
    label: env.networkLabel(),
    chainId: env.chainId(),
    explorer: env.explorer(),
    isFork: isForkNetwork(),
    vault,
    token: env.token(),
  };
}

// ---------------------------------------------------------------- EIP-712

export function vaultDomain(vault: Address = env.vault()) {
  return { name: "RequestVault", version: "2", chainId: env.chainId(), verifyingContract: vault } as const;
}

export function tokenDomain() {
  return { name: "tUSD8", version: "2", chainId: env.chainId(), verifyingContract: env.token() } as const;
}

export const chargeTypes = {
  Charge: [
    { name: "requestId", type: "bytes32" },
    { name: "seller", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "responseHash", type: "bytes32" },
    { name: "chargeNonce", type: "uint256" },
  ],
} as const;

export const receiptTypes = {
  Receipt: [
    { name: "requestId", type: "bytes32" },
    { name: "amount", type: "uint256" },
    { name: "responseHash", type: "bytes32" },
    { name: "chargeNonce", type: "uint256" },
  ],
} as const;

export const closeTypes = { Close: [{ name: "requestId", type: "bytes32" }] } as const;
export const refundTypes = { Refund: [{ name: "requestId", type: "bytes32" }] } as const;

export const receiveWithAuthorizationTypes = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

let tokenDomainChecked = false;
/** Fails loudly if tUSD8's on-chain domain differs from the one we sign with. */
export async function assertTokenDomain() {
  if (tokenDomainChecked) return;
  const onchain = await clients().pub.readContract({ address: env.token(), abi: tokenAbi, functionName: "DOMAIN_SEPARATOR" });
  const local = hashDomain({
    domain: { ...tokenDomain(), chainId: BigInt(env.chainId()) },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
    },
  });
  if (onchain !== local) throw new AppError("config", "tUSD8 EIP-712 domain on chain differs from the one the server signs with");
  tokenDomainChecked = true;
}

// ---------------------------------------------------------------- request id, same as the contract

export function sortAddresses(a: Address[]): Address[] {
  return [...a].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : BigInt(x) > BigInt(y) ? 1 : 0));
}

export function sellerSetHash(sorted: Address[]): Hex {
  return keccak256(encodeAbiParameters([{ type: "address[]" }], [sorted]));
}

export function computeRequestId(p: {
  customer: Address;
  promptHash: Hex;
  sellers: Address[];
  price: bigint;
  maxUpstream: bigint;
  expiry: bigint;
  salt: Hex;
}, vault: Address = env.vault()): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        vault,
        BigInt(env.chainId()),
        p.customer,
        p.promptHash,
        sellerSetHash(p.sellers),
        p.price,
        p.maxUpstream,
        p.expiry,
        p.salt,
      ],
    ),
  );
}

// ---------------------------------------------------------------- reads

export async function tokenBalance(who: Address): Promise<bigint> {
  return clients().pub.readContract({ address: env.token(), abi: tokenAbi, functionName: "balanceOf", args: [who] });
}

export async function effectivePrice(seller: Address, vault: Address = env.vault()): Promise<bigint> {
  return clients().pub.readContract({ address: vault, abi: vaultAbi, functionName: "effectivePrice", args: [seller] });
}

export async function remainingBudget(requestId: Hex, vault: Address = env.vault()): Promise<bigint> {
  return clients().pub.readContract({ address: vault, abi: vaultAbi, functionName: "remainingBudget", args: [requestId] });
}

export async function getRequest(requestId: Hex, vault: Address = env.vault()) {
  return clients().pub.readContract({ address: vault, abi: vaultAbi, functionName: "getRequest", args: [requestId] });
}

export async function latestTimestamp(): Promise<bigint> {
  const b = await clients().pub.getBlock({ blockTag: "latest" });
  return b.timestamp;
}

export const STATUS = ["None", "Open", "Closed", "Refunded"] as const;
