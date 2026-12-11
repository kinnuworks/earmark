"use client";

// The visitor's own browser wallet pays for one answer over HTTP 402, the same way outside agents do
// (scripts/agent-client.mjs): POST the question, get the 402 terms, sign tUSD8's ReceiveWithAuthorization
// with eth_signTypedData_v4, and send it back in X-PAYMENT. The relayer submits it, so the wallet needs no gas.
import Link from "next/link";
import { useEffect, useState } from "react";
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, toBytes, type Address, type Hex } from "viem";
import { AddrLink, Box, Money, TxLink } from "@/components/bits";
import { Markdown } from "@/components/Markdown";
import type { NetworkInfo } from "@/lib/types";

// Aevum testnet's public RPC, offered to the wallet only when it doesn't know the chain yet
const AEVUM_RPC = "https://rpc-test.qday.info";
const X402_NETWORK = "aevum-testnet";
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, f: (...a: unknown[]) => void): void;
  removeListener?(event: string, f: (...a: unknown[]) => void): void;
}

interface Requirements {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  payTo: string;
  asset: string;
  extra: {
    name: string;
    version: string;
    chainId: number;
    requestId: Hex;
    sellerSet: string[];
    maxUpstream: string;
    expiry: number;
    salt: Hex;
    promptHash: Hex;
    quote: string;
  };
}

interface Result {
  final: string;
  answer: string | null;
  requestId: string;
  ledgerHref: string;
  payAndOpen?: string;
}

type Problem = { code: string; title: string; message: string };

class WalletProblem extends Error {
  constructor(
    public code: string,
    public title: string,
    message: string,
  ) {
    super(message);
  }
}

const problem = (code: string, title: string, message: string) => new WalletProblem(code, title, message);

function walletOf(): Eip1193 {
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  if (!eth || typeof eth.request !== "function") {
    throw problem(
      "no-wallet",
      "No browser wallet found",
      "This browser has no wallet extension (EIP-1193, such as MetaMask). Install one, or use the demo payment above.",
    );
  }
  return eth;
}

const errCode = (e: unknown) => (e && typeof e === "object" && "code" in e ? Number((e as { code: unknown }).code) : undefined);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The same id the vault computes, so the page knows exactly what the signature opens. */
function requestIdOf(r: Requirements, payer: Address): Hex {
  const x = r.extra;
  const setHash = keccak256(encodeAbiParameters([{ type: "address[]" }], [x.sellerSet.map((a) => getAddress(a))]));
  return keccak256(
    encodeAbiParameters(
      ["address", "uint256", "address", "bytes32", "bytes32", "uint256", "uint256", "uint256", "bytes32"].map((type) => ({ type })),
      [getAddress(r.payTo), BigInt(x.chainId), payer, x.promptHash, setHash, BigInt(r.maxAmountRequired), BigInt(x.maxUpstream), BigInt(x.expiry), x.salt],
    ),
  );
}

function b64(v: unknown): string {
  let s = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(v))) s += String.fromCharCode(byte);
  return btoa(s);
}

async function loadNetwork(): Promise<NetworkInfo> {
  let res: Response;
  try {
    res = await fetch("/api/status", { cache: "no-store" });
  } catch (e) {
    throw problem("status", "Couldn't reach the server", errText(e));
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.network) {
    throw problem(body.code ?? "status", "Couldn't read the network settings", body.error ?? `GET /api/status answered ${res.status}`);
  }
  return body.network as NetworkInfo;
}

/** Moves the wallet to the deployment's chain, adding Aevum testnet if the wallet doesn't know it. */
async function ensureChain(eth: Eip1193, net: NetworkInfo) {
  const want = `0x${net.chainId.toString(16)}`;
  const onChain = async () => parseInt(String(await eth.request({ method: "eth_chainId" })), 16);
  if ((await onChain()) === net.chainId) return;
  const wrong = (message: string) => problem("wrong-chain", "Wrong network", message);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] });
  } catch (e) {
    if (errCode(e) === 4001) {
      throw wrong(`You declined to switch the wallet to Aevum testnet (chain ${net.chainId}). The payment is signed for that chain, so the wallet has to be on it.`);
    }
    if (errCode(e) !== 4902) throw wrong(`The wallet could not switch to chain ${net.chainId}: ${errText(e)}`);
    if (net.isFork) {
      throw wrong(`This deployment runs on a local fork of Aevum testnet. Add a network with chain id ${net.chainId} that points at the fork's RPC, then connect again.`);
    }
    try {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: want,
            chainName: "QDay Aevum Testnet",
            rpcUrls: [AEVUM_RPC],
            blockExplorerUrls: [net.explorer],
            nativeCurrency: { name: "QDAY", symbol: "QDAY", decimals: 18 },
          },
        ],
      });
    } catch (e2) {
      throw wrong(errCode(e2) === 4001 ? "You declined to add Aevum testnet to the wallet." : `The wallet could not add Aevum testnet: ${errText(e2)}`);
    }
  }
  const now = await onChain();
  if (now !== net.chainId) throw wrong(`The wallet is on chain ${now}, not Aevum testnet (chain ${net.chainId}).`);
}

/** The wallet's tUSD8 balance, read through the wallet's own RPC. */
async function readBalance(eth: Eip1193, token: string, account: Address): Promise<bigint> {
  try {
    const data = encodeFunctionData({ abi: erc20, functionName: "balanceOf", args: [account] });
    const out = (await eth.request({ method: "eth_call", params: [{ to: getAddress(token), data }, "latest"] })) as Hex;
    return decodeFunctionResult({ abi: erc20, functionName: "balanceOf", data: out });
  } catch (e) {
    throw problem("balance", "Couldn't read your tUSD8 balance", `The wallet's RPC did not answer the balance read: ${errText(e)}`);
  }
}

function tooLittle(balance: bigint, price: bigint, token: string): WalletProblem {
  return problem(
    "insufficient-funds",
    "Too little tUSD8",
    `This wallet holds ${fmt(balance)} and the question costs ${fmt(price)}. Send it tUSD8 (token ${token}) on Aevum testnet first. It needs no QDAY for gas.`,
  );
}

const fmt = (u: bigint) => `${u / 1_000_000n}.${(u % 1_000_000n).toString().padStart(6, "0")} tUSD8`;

/** What a non-200 reply from POST /api/x402/ask means, in plain words. */
function replyProblem(status: number, body: { error?: string; errorDetail?: string; code?: string }): WalletProblem {
  if (status === 402) {
    if (body.error === "insufficient_funds") {
      return problem("insufficient-funds", "Too little tUSD8", `${body.errorDetail ?? "The wallet doesn't hold the price."} Nothing was taken from your wallet. QDay's testnet faucet (faucet.qday.info) gives 1 tUSD8 a claim.`);
    }
    return problem(
      "payment-refused",
      "The server refused the payment",
      `${body.errorDetail ?? body.error ?? "402 Payment Required"} (${body.error ?? "no code"}). Nothing was taken from your wallet. Get a new quote and sign again.`,
    );
  }
  if (status === 503 && body.code === "chain-stalled") {
    return problem("chain-stalled", "Aevum testnet has stopped making blocks", body.error ?? "The chain is not making blocks. Nothing was signed on chain or taken from your wallet.");
  }
  return problem(body.code ?? `http-${status}`, `The request failed (${status})`, body.error ?? "No error message came back.");
}

export function WalletPay({ question, price }: { question: string; price: string }) {
  const [open, setOpen] = useState(false);
  const [account, setAccount] = useState<Address | null>(null);
  const [net, setNet] = useState<NetworkInfo | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [req, setReq] = useState<Requirements | null>(null);
  const [quoted, setQuoted] = useState("");
  const [busy, setBusy] = useState<null | "connecting" | "quoting" | "signing" | "paying">(null);
  const [error, setError] = useState<Problem | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  // another account in the wallet: start over, so nothing is signed for the old one
  useEffect(() => {
    const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
    if (!account || !eth?.on) return;
    const changed = (...a: unknown[]) => {
      const next = (a[0] as string[] | undefined)?.[0];
      if (next && getAddress(next) === account) return;
      setAccount(null);
      setReq(null);
      setBalance(null);
      setError({ code: "account-changed", title: "The wallet changed accounts", message: "Connect again to pay from the new account." });
    };
    eth.on("accountsChanged", changed);
    return () => eth.removeListener?.("accountsChanged", changed);
  }, [account]);

  async function run(step: NonNullable<typeof busy>, work: () => Promise<void>) {
    setBusy(step);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(
        e instanceof WalletProblem ? { code: e.code, title: e.title, message: e.message } : { code: "error", title: "Something failed", message: errText(e) },
      );
    } finally {
      setBusy(null);
    }
  }

  const connect = () =>
    run("connecting", async () => {
      const eth = walletOf();
      let accounts: string[];
      try {
        accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      } catch (e) {
        throw problem("not-connected", "Wallet not connected", errCode(e) === 4001 ? "You declined to connect the wallet." : errText(e));
      }
      if (!accounts?.length) throw problem("not-connected", "Wallet not connected", "The wallet shared no account.");
      const acct = getAddress(accounts[0]);
      const n = await loadNetwork();
      await ensureChain(eth, n);
      setNet(n);
      setAccount(acct);
      setBalance(await readBalance(eth, n.token, acct));
    });

  const getQuote = () =>
    run("quoting", async () => {
      if (!account || !net) return;
      const q = question.trim();
      if (!q) throw problem("bad-input", "No question", "Type your question in the box above first.");
      setReq(null);
      setResult(null);
      const res = await fetch("/api/x402/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: q, payer: account }) });
      const body = await res.json().catch(() => ({}));
      if (res.status !== 402) throw replyProblem(res.status, body);
      const r = (body.accepts as Requirements[] | undefined)?.find((a) => a.scheme === "exact" && a.network === X402_NETWORK);
      if (!r) throw problem("bad-402", "No payment option this page can use", body.errorDetail ?? body.error ?? "The 402 reply listed no exact/aevum-testnet option.");
      // check the terms before anything is signed
      const bad = (why: string) => problem("bad-402", "The quote doesn't check out", `${why} Nothing was signed.`);
      if (keccak256(toBytes(q)) !== r.extra.promptHash) throw bad("The quote is for a different question.");
      if (requestIdOf(r, account) !== r.extra.requestId) throw bad("Its requestId does not match the quoted terms.");
      if (r.extra.chainId !== net.chainId) throw bad(`It is for chain ${r.extra.chainId}, not ${net.chainId}.`);
      if (getAddress(r.asset) !== getAddress(net.token) || getAddress(r.payTo) !== getAddress(net.vault)) throw bad("Its token or vault is not this deployment's.");
      setReq(r);
      setQuoted(q);
      const bal = await readBalance(walletOf(), net.token, account);
      setBalance(bal);
      if (bal < BigInt(r.maxAmountRequired)) throw tooLittle(bal, BigInt(r.maxAmountRequired), net.token);
    });

  const signAndPay = () =>
    run("signing", async () => {
      if (!account || !net || !req) return;
      const eth = walletOf();
      // the wallet may have moved since connecting
      const now = ((await eth.request({ method: "eth_accounts" })) as string[] | undefined)?.[0];
      if (!now || getAddress(now) !== account) throw problem("account-changed", "The wallet changed accounts", "Connect again to pay from the account the wallet has selected.");
      await ensureChain(eth, net);
      const bal = await readBalance(eth, net.token, account);
      setBalance(bal);
      const value = BigInt(req.maxAmountRequired);
      if (bal < value) throw tooLittle(bal, value, net.token);

      // exactly what scripts/agent-client.mjs signs: the nonce is the requestId, so this signature opens only this request
      const authorization = {
        from: account,
        to: getAddress(req.payTo),
        value: req.maxAmountRequired,
        validAfter: "0",
        validBefore: String(req.extra.expiry),
        nonce: req.extra.requestId,
      };
      const typed = {
        types: {
          EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "chainId", type: "uint256" },
            { name: "verifyingContract", type: "address" },
          ],
          ReceiveWithAuthorization: [
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" },
          ],
        },
        primaryType: "ReceiveWithAuthorization",
        domain: { name: req.extra.name, version: req.extra.version, chainId: req.extra.chainId, verifyingContract: getAddress(req.asset) },
        message: authorization,
      };
      let signature: string;
      try {
        signature = String(await eth.request({ method: "eth_signTypedData_v4", params: [account, JSON.stringify(typed)] }));
      } catch (e) {
        if (errCode(e) === 4001) {
          throw problem("rejected", "You rejected the signature", "Nothing was signed or paid. You can sign again while the quote is valid.");
        }
        throw problem("sign-failed", "The wallet could not sign", errText(e));
      }

      setBusy("paying");
      const header = b64({ x402Version: 1, scheme: "exact", network: req.network, payload: { signature, authorization, quote: req.extra.quote } });
      const res = await fetch("/api/x402/ask", {
        method: "POST",
        headers: { "content-type": "application/json", "X-PAYMENT": header },
        body: JSON.stringify({ question: quoted, payer: account }),
      });
      const body = await res.json().catch(() => ({}));
      // 200: answered; 502: paid, but no answer, and the unspent budget went back on chain
      if ((res.status === 200 || res.status === 502) && body.requestId) {
        let ledgerHref = `/request/${body.requestId}`;
        if (body.ledgerUrl) {
          const u = new URL(body.ledgerUrl, window.location.origin);
          ledgerHref = u.pathname + u.search;
        }
        setResult({ final: body.final, answer: body.answer ?? null, requestId: body.requestId, ledgerHref, payAndOpen: body.transactions?.payAndOpen });
        setReq(null);
        setBalance(await readBalance(eth, net.token, account).catch(() => null));
        return;
      }
      throw replyProblem(res.status, body);
    });

  const priceNow = req ? req.maxAmountRequired : price;
  const stale = req !== null && question.trim() !== quoted;
  const short = balance !== null && req !== null && balance < BigInt(req.maxAmountRequired);

  return (
    <section className="space-y-3" data-testid="wallet-pay" data-busy={busy ?? undefined}>
      <button type="button" className="ui-btn ui-btn--ghost" data-testid="wallet-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide wallet payment" : "Pay with your own wallet instead"}
      </button>
      {open && (
        <Box>
          <div className="space-y-3">
            <p className="text-sm" data-testid="wallet-gas-note">
              Your wallet signs one tUSD8 payment for this question, <Money units={priceNow} />. It needs tUSD8 and no gas: our relayer (our server)
              submits the transaction and pays the gas. Agents pay the same way, over HTTP 402. No tUSD8 yet? QDay&apos;s{" "}
              <a href="https://faucet.qday.info" className="underline" target="_blank" rel="noreferrer">testnet faucet</a> gives 1 tUSD8 a claim, enough for 50 questions.
            </p>

            {!account ? (
              <button type="button" className="ui-btn" data-testid="wallet-connect" onClick={connect} disabled={busy !== null}>
                {busy === "connecting" ? "Connecting…" : "Connect wallet"}
              </button>
            ) : (
              <table className="em-ledger">
                <tbody>
                  <tr data-testid="wallet-account" data-account={account}>
                    <td>Wallet</td>
                    <td><AddrLink addr={account} network={net ?? undefined} /></td>
                  </tr>
                  <tr>
                    <td>tUSD8 balance</td>
                    <td data-testid="wallet-balance" data-units={balance?.toString()}>{balance === null ? "unknown" : <Money units={balance} />}</td>
                  </tr>
                  {req && (
                    <>
                      <tr>
                        <td>Price</td>
                        <td data-testid="wallet-price" data-units={req.maxAmountRequired}><Money units={req.maxAmountRequired} /></td>
                      </tr>
                      <tr><td>Most the agent may spend on sellers</td><td><Money units={req.extra.maxUpstream} /></td></tr>
                      <tr><td>Quote expires</td><td>{new Date(req.extra.expiry * 1000).toLocaleTimeString()}</td></tr>
                    </>
                  )}
                </tbody>
              </table>
            )}

            {account && (!req || stale) && (
              <button type="button" className="ui-btn" data-testid="wallet-quote" onClick={getQuote} disabled={busy !== null || !question.trim()}>
                {busy === "quoting" ? "Getting a quote…" : stale ? "The question changed: get a new quote" : "Get a quote for this question"}
              </button>
            )}
            {account && req && !stale && (
              <button type="button" className="ui-btn" data-testid="wallet-sign" onClick={signAndPay} disabled={busy !== null || short}>
                Sign and pay <Money units={req.maxAmountRequired} />
              </button>
            )}

            {busy === "signing" && <p className="text-sm" data-testid="wallet-progress">Waiting for your wallet to sign…</p>}
            {busy === "paying" && (
              <p className="text-sm" data-testid="wallet-progress">
                Paying: the relayer is putting your authorization on chain, then the agent buys what it needs. This takes up to a minute or two.
              </p>
            )}

            {error && (
              <Box tone="bad" testId="wallet-error" attrs={{ "data-code": error.code }}>
                <div className="font-medium">{error.title}</div>
                <div className="text-sm">{error.message}</div>
              </Box>
            )}

            {result && (
              <Box tone={result.final === "answered" ? "good" : "warn"} testId="wallet-result" attrs={{ "data-final": result.final }}>
                {result.answer ? (
                  <div data-testid="wallet-answer"><Markdown text={result.answer} /></div>
                ) : (
                  <div className="text-sm">
                    Paid, but no answer ({result.final}). The unspent budget went back to your wallet on chain; the ledger shows each step.
                  </div>
                )}
                <div className="mt-2 flex gap-4 text-sm">
                  {result.payAndOpen && <span>Paid: <TxLink hash={result.payAndOpen} network={net ?? undefined} /></span>}
                  <Link href={result.ledgerHref} className="underline" data-testid="wallet-ledger-link">Open this request&apos;s ledger</Link>
                </div>
              </Box>
            )}
          </div>
        </Box>
      )}
    </section>
  );
}
