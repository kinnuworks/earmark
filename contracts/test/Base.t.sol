// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {RequestVault, IERC3009Token} from "../src/RequestVault.sol";

/// The real tUSD8 (Circle FiatTokenV2.2 behind a proxy) on Aevum testnet.
interface IFiatToken {
    function name() external view returns (string memory);
    function version() external view returns (string memory);
    function decimals() external view returns (uint8);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function RECEIVE_WITH_AUTHORIZATION_TYPEHASH() external view returns (bytes32);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function balanceOf(address who) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

/// ERC-1271 wallet controlled by one EOA (stands in for a smart account).
contract MockWallet {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes memory sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        return ecrecover(hash, v, r, s) == signer ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// Shared fork setup and signing helpers.
/// Run with anvil forking Aevum (chain 44005); setUp selects http://127.0.0.1:8611 (or AEVUM_FORK_URL) if needed.
abstract contract VaultBase is Test {
    IFiatToken internal constant TUSD8 = IFiatToken(0x456569838f1d43009A91ebA4263147Afd7233483);
    // Real tUSD8 holder on Aevum testnet, impersonated to fund test accounts.
    address internal constant HOLDER = 0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05;

    uint256 internal constant PRICE = 1_000_000; // 1.000000 tUSD8 per request
    uint256 internal constant MAX_UP = 600_000; // upstream cap per request
    uint256 internal constant PRICE_A = 300_000; // seller A list price per call
    uint256 internal constant PRICE_B = 200_000; // seller B list price per call
    uint256 internal constant DELAY = 300; // blocks before a price increase applies
    uint256 internal constant TTL = 1 hours;

    uint256 internal constant AGENT_PK = 0xA6E17;
    uint256 internal constant CUSTOMER_PK = 0xC0FFEE;
    uint256 internal constant SELLER_A_PK = 0x5E11E4A;
    uint256 internal constant SELLER_B_PK = 0x5E11E4B;
    uint256 internal constant SELLER_C_PK = 0x5E11E4C; // listed, but not in the default request set
    uint256 internal constant ATTACKER_PK = 0xBAD;

    RequestVault internal vault;
    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");
    address internal relayer = makeAddr("relayer");
    address internal stranger = makeAddr("stranger");
    address internal agent;
    address internal customer;
    address internal sellerA;
    address internal sellerB;
    address internal sellerC;
    address internal attacker;
    address[] internal set; // sorted [A, B]

    mapping(address => uint256) internal pkOf;

    struct Call {
        bytes32 id;
        address[] set;
        address seller;
        uint256 amount;
        bytes32 resp;
        uint256 nonce;
        bytes agentSig;
        bytes sellerSig;
    }

    function setUp() public virtual {
        if (block.chainid != 44005) {
            vm.createSelectFork(vm.envOr("AEVUM_FORK_URL", string("http://127.0.0.1:8611")));
        }
        require(block.chainid == 44005, "needs a fork of Aevum testnet (chain 44005)");

        agent = vm.addr(AGENT_PK);
        customer = vm.addr(CUSTOMER_PK);
        sellerA = _key("sellerA", SELLER_A_PK);
        sellerB = _key("sellerB", SELLER_B_PK);
        sellerC = _key("sellerC", SELLER_C_PK);
        attacker = _key("attacker", ATTACKER_PK);
        vm.label(agent, "agent");
        vm.label(customer, "customer");
        set = _sorted(sellerA, sellerB);

        address[] memory s = new address[](3);
        uint256[] memory p = new uint256[](3);
        (s[0], s[1], s[2]) = (sellerA, sellerB, sellerC);
        (p[0], p[1], p[2]) = (PRICE_A, PRICE_B, PRICE_A);
        vault = _deploy(s, p);

        _fund(customer, 100 * PRICE);
    }

    // ------------------------------------------------------------ setup helpers

    function _deploy(address[] memory s, uint256[] memory p) internal returns (RequestVault v) {
        v = new RequestVault(IERC3009Token(address(TUSD8)), owner, agent, treasury, DELAY, s, p);
    }

    function _key(string memory label, uint256 pk) internal returns (address a) {
        a = vm.addr(pk);
        pkOf[a] = pk;
        vm.label(a, label);
    }

    function _fund(address to, uint256 amount) internal {
        vm.prank(HOLDER);
        require(TUSD8.transfer(to, amount), "fund");
    }

    function _sorted(address a, address b) internal pure returns (address[] memory s) {
        s = new address[](2);
        (s[0], s[1]) = a < b ? (a, b) : (b, a);
    }

    function _one(address a) internal pure returns (address[] memory s) {
        s = new address[](1);
        s[0] = a;
    }

    function bal(address who) internal view returns (uint256) {
        return TUSD8.balanceOf(who);
    }

    // ------------------------------------------------------------ signing

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _params(bytes32 salt) internal view returns (RequestVault.OpenParams memory p) {
        p = RequestVault.OpenParams({
            customer: customer,
            promptHash: keccak256("What is the capital of Australia?"),
            sellers: set,
            price: PRICE,
            maxUpstream: MAX_UP,
            expiry: block.timestamp + TTL,
            salt: salt
        });
    }

    /// The customer's EIP-3009 ReceiveWithAuthorization to the vault, nonce = requestId.
    function _auth(RequestVault v, RequestVault.OpenParams memory p, uint256 pk)
        internal
        view
        returns (RequestVault.PaymentAuth memory a)
    {
        bytes32 id = v.computeRequestId(p);
        a.validAfter = 0;
        a.validBefore = block.timestamp + TTL;
        bytes32 structHash = keccak256(
            abi.encode(
                TUSD8.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                p.customer,
                address(v),
                p.price,
                a.validAfter,
                a.validBefore,
                id
            )
        );
        a.signature = _sig(pk, keccak256(abi.encodePacked("\x19\x01", TUSD8.DOMAIN_SEPARATOR(), structHash)));
    }

    function _open(RequestVault.OpenParams memory p) internal returns (bytes32 id) {
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        vm.prank(relayer);
        id = vault.payAndOpen(p, a);
    }

    function _open() internal returns (bytes32) {
        return _open(_params(keccak256("salt-1")));
    }

    function _call(bytes32 id, address seller, uint256 amount, uint256 nonce) internal view returns (Call memory c) {
        return _callBy(AGENT_PK, id, set, seller, amount, nonce);
    }

    function _callBy(uint256 agentPk, bytes32 id, address[] memory s, address seller, uint256 amount, uint256 nonce)
        internal
        view
        returns (Call memory c)
    {
        c.id = id;
        c.set = s;
        c.seller = seller;
        c.amount = amount;
        c.resp = keccak256(abi.encode("response", id, nonce));
        c.nonce = nonce;
        c.agentSig = _sig(agentPk, vault.chargeDigest(id, seller, amount, c.resp, nonce));
        c.sellerSig = _sig(pkOf[seller], vault.receiptDigest(id, amount, c.resp, nonce));
    }

    function _charge(Call memory c) internal {
        vm.prank(relayer);
        vault.charge(c.id, c.set, c.seller, c.amount, c.resp, c.nonce, c.agentSig, c.sellerSig);
    }

    function _tryCharge(Call memory c) internal returns (bool ok) {
        vm.prank(relayer);
        ok = vault.tryCharge(c.id, c.set, c.seller, c.amount, c.resp, c.nonce, c.agentSig, c.sellerSig);
    }
}
