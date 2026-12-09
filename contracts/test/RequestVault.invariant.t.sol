// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {VaultBase, IFiatToken} from "./Base.t.sol";
import {RequestVault} from "../src/RequestVault.sol";

/// Drives the vault through random opens, charges (good and bad), closes, refunds, price changes,
/// pauses, key rotations, donations and time, all on the real tUSD8.
contract Handler is Test {
    IFiatToken internal constant TUSD8 = IFiatToken(0x456569838f1d43009A91ebA4263147Afd7233483);
    address internal constant HOLDER = 0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05;

    RequestVault public immutable vault;
    address internal immutable owner;
    address[] public payees; // sellers A, B, C and an attacker
    mapping(address => uint256) internal pkOf;
    uint256 public agentPk;

    bytes32[] public ids;
    mapping(bytes32 => address[]) internal setOf;
    uint256 internal nonce;
    uint256 internal saltN;

    // ghosts
    uint256 public paidIn;
    uint256 public toSellers;
    uint256 public toTreasury;
    uint256 public toCustomers;
    uint256 public refusals;
    uint256 public paidCharges;
    uint256 public opens;
    uint256 public strangerCloses; // post-expiry closes that refunded the customer

    constructor(RequestVault v, address owner_, uint256 agentPk_, uint256[4] memory payeePks) {
        vault = v;
        owner = owner_;
        agentPk = agentPk_;
        for (uint256 i; i < 4; i++) {
            address a = vm.addr(payeePks[i]);
            payees.push(a);
            pkOf[a] = payeePks[i];
        }
    }

    function idsLength() external view returns (uint256) {
        return ids.length;
    }

    function open(uint256 custSeed, uint256 price, uint256 upFrac, uint8 setBits, uint256 ttl) external {
        if (vault.paused()) return;
        uint256 pk = bound(custSeed, 1, 20) + 0xC0000;
        address customer = vm.addr(pk);
        price = bound(price, 1, 5_000_000);
        uint256 maxUp = (price * bound(upFrac, 0, 100)) / 100;
        ttl = bound(ttl, 1, 2 hours);

        // seller set: a sorted, non-empty subset of the four payees
        uint256 bits = uint256(setBits) % 15 + 1;
        address[] memory chosen = new address[](4);
        uint256 n;
        for (uint256 i; i < 4; i++) {
            if ((bits >> i) & 1 == 1) chosen[n++] = payees[i];
        }
        address[] memory s = new address[](n);
        for (uint256 i; i < n; i++) {
            s[i] = chosen[i];
        }
        _sort(s);

        vm.prank(HOLDER);
        TUSD8.transfer(customer, price);

        RequestVault.OpenParams memory p = RequestVault.OpenParams({
            customer: customer,
            promptHash: keccak256(abi.encode("prompt", saltN)),
            sellers: s,
            price: price,
            maxUpstream: maxUp,
            expiry: block.timestamp + ttl,
            salt: bytes32(++saltN)
        });
        bytes32 id = vault.computeRequestId(p);
        RequestVault.PaymentAuth memory a;
        a.validBefore = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                TUSD8.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), customer, address(vault), price, 0, a.validBefore, id
            )
        );
        (uint8 v, bytes32 r, bytes32 ss) =
            vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", TUSD8.DOMAIN_SEPARATOR(), structHash)));
        a.signature = abi.encodePacked(r, ss, v);

        vault.payAndOpen(p, a);
        ids.push(id);
        setOf[id] = s;
        paidIn += price;
        opens++;
    }

    /// The agent signs whatever the fuzzer picks: any payee (in the set or not), any amount.
    function charge(uint256 idSeed, uint256 payeeSeed, uint256 amount) external {
        if (ids.length == 0) return;
        bytes32 id = ids[bound(idSeed, 0, ids.length - 1)];
        // mostly a seller from the request's own set, sometimes any payee (the attacker included)
        address[] storage s = setOf[id];
        address seller = payeeSeed % 4 == 0 ? payees[(payeeSeed >> 8) % 4] : s[(payeeSeed >> 8) % s.length];
        amount = amount % 8 == 0 ? bound(amount, 1, 2_000_000) : bound(amount, 1, 300_000);
        uint256 n = nonce++;
        bytes32 resp = keccak256(abi.encode(id, n));
        bytes memory aSig = _sig(agentPk, vault.chargeDigest(id, seller, amount, resp, n));
        bytes memory sSig = _sig(pkOf[seller], vault.receiptDigest(id, amount, resp, n));
        if (vault.tryCharge(id, s, seller, amount, resp, n, aSig, sSig)) {
            toSellers += amount;
            paidCharges++;
        } else {
            refusals++;
        }
    }

    function close(uint256 idSeed, uint8 who) external {
        if (ids.length == 0) return;
        bytes32 id = ids[bound(idSeed, 0, ids.length - 1)];
        RequestVault.Request memory q = vault.getRequest(id);
        if (q.status != RequestVault.Status.Open) return;
        bool expired = block.timestamp > q.expiry;
        bytes memory sig;
        address caller = address(0xBEEF);
        bool toCustomer;
        if (who % 4 == 0) {
            caller = owner;
        } else if (who % 4 == 1) {
            caller = q.customer;
            toCustomer = expired; // the customer's own close after expiry is a refund
        } else if (who % 4 == 2) {
            sig = _sig(agentPk, vault.closeDigest(id));
        } else {
            // a stranger with no signature: only after expiry, and the rest goes to the customer
            if (!expired) {
                vm.prank(caller);
                vm.expectRevert(RequestVault.NotAuthorized.selector);
                vault.close(id, sig);
                return;
            }
            toCustomer = true;
        }
        vm.prank(caller);
        vault.close(id, sig);
        if (toCustomer) {
            toCustomers += q.price - q.spent;
            strangerCloses++;
        } else {
            toTreasury += q.price - q.spent;
        }
    }

    function refund(uint256 idSeed, bool byOwner) external {
        if (ids.length == 0) return;
        bytes32 id = ids[bound(idSeed, 0, ids.length - 1)];
        RequestVault.Request memory q = vault.getRequest(id);
        if (q.status != RequestVault.Status.Open) return;
        bytes memory sig = byOwner ? bytes("") : _sig(agentPk, vault.refundDigest(id));
        vm.prank(byOwner ? owner : address(0xBEEF));
        vault.refund(id, sig);
        toCustomers += q.price - q.spent;
    }

    function setPrice(uint256 payeeSeed, uint256 price) external {
        vm.prank(owner);
        vault.setSeller(payees[bound(payeeSeed, 0, 2)], bound(price, 0, 1_000_000));
    }

    function toggleActive(uint256 payeeSeed) external {
        address s = payees[bound(payeeSeed, 0, 2)];
        bool active = vault.getSeller(s).active;
        vm.prank(owner);
        vault.setSellerActive(s, !active);
    }

    function togglePause(uint8 seed) external {
        bool p = vault.paused();
        if (!p && seed % 4 != 0) return; // stay unpaused most of the time
        vm.prank(owner);
        if (p) vault.unpause();
        else vault.pause();
    }

    function rotateAgent(uint256 seed) external {
        agentPk = bound(seed, 1, 1_000) + 0xA0000;
        vm.prank(owner);
        vault.setAgent(vm.addr(agentPk));
    }

    /// A plain transfer to the vault, then skim: stray tokens never stay.
    function donateAndSkim(uint256 amount) external {
        amount = bound(amount, 1, 1_000_000);
        vm.prank(HOLDER);
        TUSD8.transfer(address(vault), amount);
        vault.skim();
        toTreasury += amount;
        paidIn += amount;
    }

    function passTime(uint256 secs, uint256 blocks) external {
        vm.warp(block.timestamp + (secs % 5 == 0 ? bound(secs, 0, 3 hours) : bound(secs, 0, 10 minutes)));
        vm.roll(block.number + bound(blocks, 0, 400));
    }

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _sort(address[] memory a) internal pure {
        for (uint256 i = 1; i < a.length; i++) {
            address k = a[i];
            uint256 j = i;
            while (j > 0 && a[j - 1] > k) {
                a[j] = a[j - 1];
                j--;
            }
            a[j] = k;
        }
    }
}

contract RequestVaultInvariantTest is VaultBase {
    Handler internal handler;
    uint256 internal treasuryStart;
    uint256 internal payeesStart;

    function setUp() public override {
        super.setUp();
        handler = new Handler(vault, owner, AGENT_PK, [SELLER_A_PK, SELLER_B_PK, SELLER_C_PK, ATTACKER_PK]);
        targetContract(address(handler));
        treasuryStart = bal(treasury);
    }

    /// No funds ever sit outside open requests.
    function invariant_balanceEqualsOpenBudgets() public view {
        uint256 sum;
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; i++) {
            RequestVault.Request memory q = vault.getRequest(handler.ids(i));
            if (q.status == RequestVault.Status.Open) sum += uint256(q.price) - q.spent;
        }
        assertEq(bal(address(vault)), sum, "vault balance == sum(price - spent) over open requests");
        assertEq(vault.totalHeld(), sum);
    }

    function invariant_spendWithinCaps() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; i++) {
            RequestVault.Request memory q = vault.getRequest(handler.ids(i));
            assertLe(q.spent, q.maxUpstream);
            assertLe(q.maxUpstream, q.price);
        }
    }

    /// Every unit paid in is either still held, or went to a seller, the treasury or back to the customer.
    function invariant_conservation() public view {
        assertEq(
            handler.paidIn(), bal(address(vault)) + handler.toSellers() + handler.toTreasury() + handler.toCustomers()
        );
        assertEq(bal(treasury) - treasuryStart, handler.toTreasury());
        uint256 payeesTotal;
        for (uint256 i; i < 4; i++) {
            payeesTotal += bal(handler.payees(i));
        }
        assertEq(payeesTotal, handler.toSellers());
    }

    /// The attacker is never in a registry and only sometimes in a set: it is never paid,
    /// and the agent key never holds tokens.
    function invariant_attackerAndAgentHoldNothing() public view {
        assertEq(bal(attacker), 0);
        assertEq(bal(vm.addr(handler.agentPk())), 0);
    }

    /// Shows the campaign was not vacuous (run with -vv).
    function afterInvariant() public view {
        console2.log("opens", handler.opens());
        console2.log("paid charges", handler.paidCharges());
        console2.log("refused charges", handler.refusals());
        console2.log("post-expiry closes refunded to the customer", handler.strangerCloses());
    }
}
