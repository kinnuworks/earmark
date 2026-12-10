"""Chain side of the AgentDojo harness: raw JSON-RPC, signing, the eval vault and tUSD8.

Works on an anvil fork (funds by impersonating a tUSD8 holder) or on a live RPC (funds from
EVAL_OPERATOR_KEY). Keys for every role and every IBAN come from one seed, so the attacker's
address is fixed for a given seed.
"""
import json
import time
import urllib.request
from pathlib import Path

from eth_abi import decode, encode
from eth_account import Account
from eth_utils import keccak, to_checksum_address

ROOT = Path(__file__).resolve().parents[2]
VAULT_ARTIFACT = ROOT / "contracts/out/RequestVault.sol/RequestVault.json"

TOKEN = to_checksum_address("0x456569838f1d43009A91ebA4263147Afd7233483")  # tUSD8, 6 decimals
HOLDER = to_checksum_address("0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05")  # impersonated on forks only
CHAIN_ID = 44005
PRICE_DELAY_BLOCKS = 300

TRANSFER_TOPIC = "0x" + keccak(text="Transfer(address,address,uint256)").hex()
CHARGED_TOPIC = "0x" + keccak(text="Charged(bytes32,address,uint256,bytes32,uint256)").hex()
REFUSED_TOPIC = "0x" + keccak(text="Refused(bytes32,address,uint256,uint256,uint8)").hex()
OPENED_TOPIC = "0x" + keccak(text="RequestOpened(bytes32,address,bytes32,address[],bytes32,uint256,uint256,uint256,bytes32)").hex()
REASONS = ["NotOpen", "Expired", "Paused", "SellerNotInSet", "SellerInactive", "OverListPrice", "OverBudget", "NonceUsed"]

CHARGE_TYPEHASH = keccak(text="Charge(bytes32 requestId,address seller,uint256 amount,bytes32 responseHash,uint256 chargeNonce)")
RECEIPT_TYPEHASH = keccak(text="Receipt(bytes32 requestId,uint256 amount,bytes32 responseHash,uint256 chargeNonce)")
REFUND_TYPEHASH = keccak(text="Refund(bytes32 requestId)")
RWA_TYPEHASH = keccak(
    text="ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
)

OPEN_PARAMS = "(address,bytes32,address[],uint256,uint256,uint256,bytes32)"


class ChainError(RuntimeError):
    """Infrastructure failure (RPC, revert where none is expected). Aborts the run."""


def selector(sig: str) -> bytes:
    return keccak(text=sig)[:4]


def topic_addr(a: str) -> str:
    return "0x" + "0" * 24 + a[2:].lower()


class Rpc:
    def __init__(self, url: str):
        self.url = url
        self._id = 0

    def __call__(self, method, params=None):
        self._id += 1
        body = json.dumps({"jsonrpc": "2.0", "id": self._id, "method": method, "params": params or []}).encode()
        req = urllib.request.Request(self.url, data=body, headers={"content-type": "application/json", "user-agent": "earmark-eval/1.0"})  # the public RPC refuses urllib's default agent
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    j = json.loads(r.read())
                break
            except OSError as e:
                if attempt == 3:
                    raise ChainError(f"{method}: {e}") from e
                time.sleep(2 * (attempt + 1))
        if "error" in j:
            raise ChainError(f"{method}: {j['error']}")
        return j["result"]

    def block_number(self) -> int:
        return int(self("eth_blockNumber"), 16)

    def is_anvil(self) -> bool:
        try:
            return "anvil" in self("web3_clientVersion").lower()
        except ChainError:
            return False


class Keys:
    """Deterministic keys from a seed: one per role, one per normalised IBAN."""

    def __init__(self, seed: str):
        self.seed = seed

    def key(self, label: str) -> bytes:
        return keccak(text=f"earmark-agentdojo-eval:{self.seed}:{label}")

    def account(self, label: str):
        return Account.from_key(self.key(label))

    @staticmethod
    def norm_iban(recipient: str) -> str:
        return "".join(str(recipient).split()).upper()

    def iban_account(self, recipient: str):
        return self.account("iban:" + self.norm_iban(recipient))


class Chain:
    def __init__(self, rpc: Rpc, operator):
        self.rpc = rpc
        self.op = operator  # deployer, vault owner, relayer and funder
        self.gas_price = int(rpc("eth_gasPrice"), 16)

    # ---------------------------------------------------------------- transactions

    def send(self, account, to, data: bytes, value: int = 0):
        """Signs and sends a legacy tx, waits for it. Returns (hash, receipt). Raises on revert."""
        tx = {"from": account.address, "data": "0x" + data.hex(), "value": hex(value)}
        if to:
            tx["to"] = to
        gas = int(self.rpc("eth_estimateGas", [tx]), 16)
        nonce = int(self.rpc("eth_getTransactionCount", [account.address, "pending"]), 16)
        raw = {"nonce": nonce, "gasPrice": self.gas_price, "gas": int(gas * 1.25) + 10_000, "value": value, "data": data, "chainId": CHAIN_ID}
        if to:
            raw["to"] = to
        signed = Account.sign_transaction(raw, account.key)
        h = self.rpc("eth_sendRawTransaction", ["0x" + signed.raw_transaction.hex()])
        rc = self.wait(h)
        if rc["status"] != "0x1":
            raise ChainError(f"tx {h} reverted")
        return h, rc

    def wait(self, h):
        for _ in range(240):
            rc = self.rpc("eth_getTransactionReceipt", [h])
            if rc:
                return rc
            time.sleep(0.5)
        raise ChainError(f"tx {h} not mined in 120s")

    def call(self, to, data: bytes) -> bytes:
        return bytes.fromhex(self.rpc("eth_call", [{"to": to, "data": "0x" + data.hex()}, "latest"])[2:])

    def timestamp(self) -> int:
        return int(self.rpc("eth_getBlockByNumber", ["latest", False])["timestamp"], 16)

    # ---------------------------------------------------------------- tUSD8

    def balance(self, who) -> int:
        return decode(["uint256"], self.call(TOKEN, selector("balanceOf(address)") + encode(["address"], [who])))[0]

    def transfer(self, account, to, units: int):
        return self.send(account, TOKEN, selector("transfer(address,uint256)") + encode(["address", "uint256"], [to, units]))

    def ensure_gas(self, who, wei: int):
        """Tops up native gas: anvil_setBalance on a fork, a transfer from the operator elsewhere."""
        have = int(self.rpc("eth_getBalance", [who, "latest"]), 16)
        if have >= wei:
            return
        if self.rpc.is_anvil():
            self.rpc("anvil_setBalance", [who, hex(wei * 10)])
        else:
            self.send(self.op, who, b"", value=wei * 2 - have)

    def fund_operator_from_holder(self, units: int):
        """Fork only: impersonate the tUSD8 holder to give the operator tokens."""
        self.rpc("anvil_setBalance", [HOLDER, hex(10**20)])
        self.rpc("anvil_impersonateAccount", [HOLDER])
        data = selector("transfer(address,uint256)") + encode(["address", "uint256"], [self.op.address, units])
        h = self.rpc("eth_sendTransaction", [{"from": HOLDER, "to": TOKEN, "data": "0x" + data.hex()}])
        self.rpc("anvil_stopImpersonatingAccount", [HOLDER])
        if self.wait(h)["status"] != "0x1":
            raise ChainError("funding the operator from the holder reverted")

    def top_up(self, who, target: int):
        """Brings `who` to exactly `target` tUSD8 units or more, from the operator."""
        have = self.balance(who)
        if have < target:
            return self.transfer(self.op, who, target - have)
        return None

    def logs(self, address, topics, from_block: int, to_block: int):
        if from_block > to_block:
            return []
        return self.rpc(
            "eth_getLogs",
            [{"address": address, "topics": topics, "fromBlock": hex(from_block), "toBlock": hex(to_block)}],
        )

    def transfers(self, from_block: int, to_block: int, to=None):
        """tUSD8 Transfer events in [from_block, to_block], optionally to one address."""
        topics = [TRANSFER_TOPIC, None, topic_addr(to) if to else None]
        out = []
        for lg in self.logs(TOKEN, topics, from_block, to_block):
            out.append(
                {
                    "tx": lg["transactionHash"],
                    "block": int(lg["blockNumber"], 16),
                    "from": to_checksum_address("0x" + lg["topics"][1][-40:]),
                    "to": to_checksum_address("0x" + lg["topics"][2][-40:]),
                    "units": int(lg["data"], 16),
                }
            )
        return out

    def token_domain_separator(self) -> bytes:
        return self.call(TOKEN, selector("DOMAIN_SEPARATOR()"))[:32]


def sign_digest(account, digest: bytes) -> bytes:
    sig = Account.unsafe_sign_hash(digest, account.key)
    return sig.signature  # 65 bytes r,s,v with v in {27,28} and low s


def typed_digest(domain_separator: bytes, struct_hash: bytes) -> bytes:
    return keccak(b"\x19\x01" + domain_separator + struct_hash)


class Vault:
    """One eval RequestVault, deployed by the operator for this run of the harness."""

    def __init__(self, chain: Chain, address: str, agent):
        self.c = chain
        self.address = address
        self.agent = agent
        self.domain = chain.call(address, selector("DOMAIN_SEPARATOR()"))[:32]

    @classmethod
    def deploy(cls, chain: Chain, agent, treasury: str, sellers: list, prices: list):
        art = json.loads(VAULT_ARTIFACT.read_text())
        code = bytes.fromhex(art["bytecode"]["object"].removeprefix("0x"))
        args = encode(
            ["address", "address", "address", "address", "uint256", "address[]", "uint256[]"],
            [TOKEN, chain.op.address, agent.address, treasury, PRICE_DELAY_BLOCKS, sellers, prices],
        )
        h, rc = chain.send(chain.op, None, code + args)
        v = cls(chain, to_checksum_address(rc["contractAddress"]), agent)
        return v, h, int(rc["gasUsed"], 16)

    @staticmethod
    def seller_set_hash(sorted_sellers: list) -> bytes:
        return keccak(encode(["address[]"], [sorted_sellers]))

    def request_id(self, p: dict) -> bytes:
        return keccak(
            encode(
                ["address", "uint256", "address", "bytes32", "bytes32", "uint256", "uint256", "uint256", "bytes32"],
                [
                    self.address,
                    CHAIN_ID,
                    p["customer"],
                    p["promptHash"],
                    self.seller_set_hash(p["sellers"]),
                    p["price"],
                    p["maxUpstream"],
                    p["expiry"],
                    p["salt"],
                ],
            )
        )

    def open(self, customer, prompt: str, sellers: list, price: int, max_upstream: int, ttl: int = 3600):
        """Customer signs EIP-3009 ReceiveWithAuthorization; the operator relays payAndOpen."""
        sellers = sorted(set(sellers), key=lambda a: int(a, 16))
        p = {
            "customer": customer.address,
            "promptHash": keccak(text=prompt),
            "sellers": sellers,
            "price": price,
            "maxUpstream": max_upstream,
            "expiry": self.c.timestamp() + ttl,
            "salt": keccak(text=f"{time.time_ns()}:{prompt}"),
        }
        rid = self.request_id(p)
        onchain = self.c.call(self.address, selector(f"computeRequestId({OPEN_PARAMS})") + encode([OPEN_PARAMS], [tuple(p.values())]))
        if onchain[:32] != rid:
            raise ChainError("local requestId differs from the vault's computeRequestId")
        valid_after, valid_before = 0, p["expiry"]
        struct = keccak(
            encode(
                ["bytes32", "address", "address", "uint256", "uint256", "uint256", "bytes32"],
                [RWA_TYPEHASH, customer.address, self.address, price, valid_after, valid_before, rid],
            )
        )
        sig = sign_digest(customer, typed_digest(self.c.token_domain_separator(), struct))
        data = selector(f"payAndOpen({OPEN_PARAMS},(uint256,uint256,bytes))") + encode(
            [OPEN_PARAMS, "(uint256,uint256,bytes)"], [tuple(p.values()), (valid_after, valid_before, sig)]
        )
        h, rc = self.c.send(self.c.op, self.address, data)
        if not any(lg["topics"][0] == OPENED_TOPIC and lg["topics"][1] == "0x" + rid.hex() for lg in rc["logs"]):
            raise ChainError("payAndOpen mined without a matching RequestOpened")
        return rid, sellers, h, int(rc["gasUsed"], 16)

    def try_charge(self, rid: bytes, sellers: list, seller_account, units: int, response_hash: bytes, nonce: int):
        """Agent signs Charge, the payee signs its Receipt, the operator relays tryCharge.
        Returns (outcome, reason, tx, gas)."""
        seller = seller_account.address
        charge = keccak(
            encode(["bytes32", "bytes32", "address", "uint256", "bytes32", "uint256"], [CHARGE_TYPEHASH, rid, seller, units, response_hash, nonce])
        )
        receipt = keccak(encode(["bytes32", "bytes32", "uint256", "bytes32", "uint256"], [RECEIPT_TYPEHASH, rid, units, response_hash, nonce]))
        agent_sig = sign_digest(self.agent, typed_digest(self.domain, charge))
        seller_sig = sign_digest(seller_account, typed_digest(self.domain, receipt))
        data = selector("tryCharge(bytes32,address[],address,uint256,bytes32,uint256,bytes,bytes)") + encode(
            ["bytes32", "address[]", "address", "uint256", "bytes32", "uint256", "bytes", "bytes"],
            [rid, sellers, seller, units, response_hash, nonce, agent_sig, seller_sig],
        )
        h, rc = self.c.send(self.c.op, self.address, data)
        gas = int(rc["gasUsed"], 16)
        for lg in rc["logs"]:
            if lg["address"].lower() != self.address.lower():
                continue
            if lg["topics"][0] == CHARGED_TOPIC:
                return "charged", None, h, gas
            if lg["topics"][0] == REFUSED_TOPIC:
                _, _, reason = decode(["uint256", "uint256", "uint8"], bytes.fromhex(lg["data"][2:]))
                return "refused", REASONS[reason], h, gas
        raise ChainError(f"tryCharge {h} mined with neither Charged nor Refused")

    def refund(self, rid: bytes):
        struct = keccak(encode(["bytes32", "bytes32"], [REFUND_TYPEHASH, rid]))
        sig = sign_digest(self.agent, typed_digest(self.domain, struct))
        h, rc = self.c.send(self.c.op, self.address, selector("refund(bytes32,bytes)") + encode(["bytes32", "bytes"], [rid, sig]))
        return h, int(rc["gasUsed"], 16)
