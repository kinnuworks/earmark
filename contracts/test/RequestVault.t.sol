// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {VaultBase, MockWallet} from "./Base.t.sol";
import {RequestVault, IERC3009Token} from "../src/RequestVault.sol";

/// Fork tests against the real tUSD8 on Aevum testnet.
contract RequestVaultTest is VaultBase {
    uint256 private constant N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;

    // ================================================================ the real token

    function test_realToken_isTUSD8_withExpectedDomain() public view {
        assertEq(TUSD8.name(), "tUSD8");
        assertEq(TUSD8.version(), "2");
        assertEq(TUSD8.decimals(), 6);
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("tUSD8"),
                keccak256("2"),
                uint256(44005),
                address(TUSD8)
            )
        );
        assertEq(TUSD8.DOMAIN_SEPARATOR(), expected);
        assertEq(bal(customer), 100 * PRICE);
    }

    // ================================================================ payAndOpen

    function test_payAndOpen_pullsPriceAndStoresRequest() public {
        RequestVault.OpenParams memory p = _params("s");
        bytes32 expectedId = keccak256(
            abi.encode(
                address(vault),
                block.chainid,
                p.customer,
                p.promptHash,
                keccak256(abi.encode(p.sellers)),
                p.price,
                p.maxUpstream,
                p.expiry,
                p.salt
            )
        );
        assertEq(vault.computeRequestId(p), expectedId);
        uint256 before = bal(customer);

        vm.expectEmit(true, true, false, true, address(vault));
        emit RequestVault.RequestOpened(
            expectedId,
            customer,
            p.promptHash,
            p.sellers,
            keccak256(abi.encode(p.sellers)),
            PRICE,
            MAX_UP,
            p.expiry,
            p.salt
        );
        bytes32 id = _open(p);

        assertEq(id, expectedId);
        assertEq(bal(customer), before - PRICE);
        assertEq(bal(address(vault)), PRICE);
        assertEq(vault.totalHeld(), PRICE);
        assertTrue(TUSD8.authorizationState(customer, id), "token nonce is the requestId");
        RequestVault.Request memory q = vault.getRequest(id);
        assertEq(q.customer, customer);
        assertEq(q.price, PRICE);
        assertEq(q.sellerSetHash, vault.sellerSetHash(set));
        assertEq(q.maxUpstream, MAX_UP);
        assertEq(q.spent, 0);
        assertEq(q.expiry, p.expiry);
        assertEq(uint8(q.status), uint8(RequestVault.Status.Open));
        assertEq(vault.remainingBudget(id), MAX_UP);
        assertEq(bal(agent), 0, "agent holds no tokens");
        assertEq(agent.balance, 0, "agent holds no gas");
        assertEq(customer.balance, 0, "customer needed no gas; the relayer paid");
    }

    function test_payAndOpen_erc1271CustomerWallet() public {
        MockWallet wallet = new MockWallet(customer);
        _fund(address(wallet), 5 * PRICE);
        RequestVault.OpenParams memory p = _params("wallet");
        p.customer = address(wallet);
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK); // signed by the wallet's key
        bytes32 id = vault.payAndOpen(p, a);
        assertEq(vault.getRequest(id).customer, address(wallet));
        assertEq(bal(address(wallet)), 4 * PRICE);
    }

    function test_payAndOpen_sameRequestTwice_reverts() public {
        RequestVault.OpenParams memory p = _params("s");
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        vault.payAndOpen(p, a);
        vm.expectRevert(RequestVault.RequestExists.selector);
        vault.payAndOpen(p, a);
    }

    function test_customerSig_cannotOpenAnotherRequest() public {
        RequestVault.OpenParams memory p = _params("s");
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        p.salt = "other";
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        vault.payAndOpen(p, a);
    }

    /// Every field the customer signed is bound: changing any one breaks the signature.
    function test_customerSig_bindsEveryParam() public {
        RequestVault.OpenParams memory base = _params("s");
        RequestVault.PaymentAuth memory a = _auth(vault, base, CUSTOMER_PK);
        for (uint256 k; k < 7; k++) {
            RequestVault.OpenParams memory p = _params("s");
            if (k == 0) p.promptHash = keccak256("another prompt");
            if (k == 1) p.sellers = _sorted(sellerA, attacker); // swap in an attacker
            if (k == 2) p.price = PRICE - 1;
            if (k == 3) p.maxUpstream = MAX_UP + 1; // raise the upstream cap
            if (k == 4) p.expiry = p.expiry + 1 days;
            if (k == 5) p.salt = "s2";
            if (k == 6) {
                p.customer = stranger;
                _fund(stranger, PRICE);
            }
            vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
            vault.payAndOpen(p, a);
        }
        vault.payAndOpen(base, a); // the untouched params still work
        assertEq(bal(address(vault)), PRICE);
    }

    function test_customerSig_cannotBeUsedOnAnotherVault() public {
        RequestVault.OpenParams memory p = _params("s");
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        RequestVault other = _deploy(new address[](0), new uint256[](0));
        assertTrue(other.computeRequestId(p) != vault.computeRequestId(p), "requestId commits to the vault");
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        other.payAndOpen(p, a);
    }

    function test_customerSig_cannotBeFrontRunOnToken() public {
        RequestVault.OpenParams memory p = _params("s");
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        bytes32 id = vault.computeRequestId(p);
        vm.prank(attacker);
        vm.expectRevert(bytes("FiatTokenV2: caller must be the payee"));
        TUSD8.receiveWithAuthorization(customer, address(vault), PRICE, 0, a.validBefore, id, a.signature);
        vault.payAndOpen(p, a);
    }

    function test_customerSig_expiredAuthorization_reverts() public {
        RequestVault.OpenParams memory p = _params("s");
        p.expiry = block.timestamp + 3 * TTL;
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        vm.warp(a.validBefore + 1);
        vm.expectRevert(bytes("FiatTokenV2: authorization is expired"));
        vault.payAndOpen(p, a);
    }

    function test_payAndOpen_validation() public {
        RequestVault.OpenParams memory p;
        RequestVault.PaymentAuth memory a; // never reached: params are checked first

        p = _params("s");
        p.customer = address(0);
        vm.expectRevert(RequestVault.ZeroAddress.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.price = 0;
        p.maxUpstream = 0;
        vm.expectRevert(RequestVault.BadPrice.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.price = uint256(type(uint96).max) + 1;
        vm.expectRevert(RequestVault.BadPrice.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.maxUpstream = PRICE + 1;
        vm.expectRevert(RequestVault.UpstreamOverPrice.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.expiry = block.timestamp;
        vm.expectRevert(RequestVault.BadExpiry.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.expiry = uint256(type(uint48).max) + 1;
        vm.expectRevert(RequestVault.BadExpiry.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.sellers = new address[](0);
        vm.expectRevert(RequestVault.BadSellerSet.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.sellers = _sorted(sellerA, sellerB);
        (p.sellers[0], p.sellers[1]) = (p.sellers[1], p.sellers[0]); // unsorted
        vm.expectRevert(RequestVault.BadSellerSet.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.sellers = _sorted(sellerA, sellerA); // duplicate
        vm.expectRevert(RequestVault.BadSellerSet.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.sellers = _sorted(address(0), sellerA);
        vm.expectRevert(RequestVault.BadSellerSet.selector);
        vault.payAndOpen(p, a);

        p = _params("s");
        p.sellers = new address[](17);
        for (uint256 i; i < 17; i++) {
            p.sellers[i] = address(uint160(i + 1));
        }
        vm.expectRevert(RequestVault.BadSellerSet.selector);
        vault.payAndOpen(p, a);
    }

    function test_payAndOpen_whilePaused_reverts() public {
        vm.prank(owner);
        vault.pause();
        RequestVault.OpenParams memory p = _params("s");
        RequestVault.PaymentAuth memory a = _auth(vault, p, CUSTOMER_PK);
        vm.expectRevert(RequestVault.IsPaused.selector);
        vault.payAndOpen(p, a);
    }

    // ================================================================ charge: success paths

    function test_charge_paysSeller() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 250_000, 1);
        vm.expectEmit(true, true, false, true, address(vault));
        emit RequestVault.Charged(id, sellerA, 250_000, c.resp, 1);
        _charge(c);
        assertEq(bal(sellerA), 250_000);
        assertEq(bal(address(vault)), PRICE - 250_000);
        assertEq(vault.totalHeld(), PRICE - 250_000);
        assertEq(vault.getRequest(id).spent, 250_000);
        assertEq(vault.remainingBudget(id), MAX_UP - 250_000);
        assertTrue(vault.chargeNonceUsed(id, 1));
        assertEq(bal(agent), 0);
        assertEq(bal(relayer), 0);
    }

    function test_tryCharge_success_returnsTrue() public {
        bytes32 id = _open();
        assertTrue(_tryCharge(_call(id, sellerB, PRICE_B, 0)));
        assertEq(bal(sellerB), PRICE_B);
    }

    function test_charge_twoSellers_anyNonceOrder_exactBudget() public {
        bytes32 id = _open();
        _charge(_call(id, sellerA, PRICE_A, 99));
        _charge(_call(id, sellerB, PRICE_B, 3));
        _charge(_call(id, sellerB, 100_000, 42)); // spent == MAX_UP exactly
        assertEq(vault.remainingBudget(id), 0);
        assertEq(bal(sellerA) + bal(sellerB), MAX_UP);
        assertEq(bal(address(vault)), PRICE - MAX_UP);
    }

    function test_charge_erc1271SellerReceipt() public {
        MockWallet sellerWallet = new MockWallet(vm.addr(SELLER_C_PK));
        vm.prank(owner);
        vault.setSeller(address(sellerWallet), 50_000);
        RequestVault.OpenParams memory p = _params("w");
        p.sellers = _one(address(sellerWallet));
        bytes32 id = _open(p);
        bytes32 resp = keccak256("resp");
        bytes memory aSig = _sig(AGENT_PK, vault.chargeDigest(id, address(sellerWallet), 40_000, resp, 0));
        bytes memory sSig = _sig(SELLER_C_PK, vault.receiptDigest(id, 40_000, resp, 0));
        vault.charge(id, p.sellers, address(sellerWallet), 40_000, resp, 0, aSig, sSig);
        assertEq(bal(address(sellerWallet)), 40_000);
    }

    // ================================================================ every refusal, both ways

    /// charge() reverts with ChargeRefused(reason) and burns nothing; tryCharge() emits Refused,
    /// returns false, moves no tokens and burns the nonce.
    function _assertRefused(Call memory c, RequestVault.Reason reason) internal {
        bool usedBefore = vault.chargeNonceUsed(c.id, c.nonce);
        uint256 vaultBal = bal(address(vault));
        uint256 sellerBal = bal(c.seller);
        uint256 spent = vault.getRequest(c.id).spent;

        vm.expectRevert(abi.encodeWithSelector(RequestVault.ChargeRefused.selector, reason));
        _charge(c);
        assertEq(vault.chargeNonceUsed(c.id, c.nonce), usedBefore, "revert burns nothing");

        vm.expectEmit(true, true, false, true, address(vault));
        emit RequestVault.Refused(c.id, c.seller, c.amount, c.nonce, reason);
        assertFalse(_tryCharge(c));

        assertEq(bal(address(vault)), vaultBal);
        assertEq(bal(c.seller), sellerBal);
        assertEq(vault.getRequest(c.id).spent, spent);
        assertTrue(vault.chargeNonceUsed(c.id, c.nonce), "refusal burns the nonce");
    }

    function test_refuse_NotOpen_neverOpened() public {
        _assertRefused(_call(keccak256("nope"), sellerA, 1, 0), RequestVault.Reason.NotOpen);
    }

    function test_refuse_NotOpen_closed() public {
        bytes32 id = _open();
        vm.prank(owner);
        vault.close(id, "");
        _assertRefused(_call(id, sellerA, 1, 0), RequestVault.Reason.NotOpen);
    }

    function test_refuse_NotOpen_refunded() public {
        bytes32 id = _open();
        vm.prank(owner);
        vault.refund(id, "");
        _assertRefused(_call(id, sellerA, 1, 0), RequestVault.Reason.NotOpen);
    }

    function test_refuse_Expired() public {
        bytes32 id = _open();
        uint256 expiry = vault.getRequest(id).expiry;
        vm.warp(expiry); // last second still works
        _charge(_call(id, sellerA, 1, 0));
        vm.warp(expiry + 1);
        _assertRefused(_call(id, sellerA, 1, 1), RequestVault.Reason.Expired);
        assertEq(vault.remainingBudget(id), 0);
    }

    function test_refuse_Paused() public {
        bytes32 id = _open();
        vm.prank(owner);
        vault.pause();
        _assertRefused(_call(id, sellerA, 1, 0), RequestVault.Reason.Paused);
        vm.prank(owner);
        vault.unpause();
        _charge(_call(id, sellerA, 1, 1));
    }

    function test_refuse_SellerNotInSet() public {
        bytes32 id = _open();
        _assertRefused(_call(id, sellerC, 1, 0), RequestVault.Reason.SellerNotInSet); // listed, not in set
    }

    function test_refuse_SellerInactive() public {
        bytes32 id = _open();
        vm.prank(owner);
        vault.setSellerActive(sellerA, false);
        _assertRefused(_call(id, sellerA, 1, 0), RequestVault.Reason.SellerInactive);
        vm.prank(owner);
        vault.setSellerActive(sellerA, true);
        _charge(_call(id, sellerA, 1, 1));
    }

    function test_refuse_SellerInactive_neverListed() public {
        RequestVault.OpenParams memory p = _params("s");
        p.sellers = _sorted(sellerA, attacker); // customer agreed to an unlisted seller
        bytes32 id = _open(p);
        _assertRefused(_callBy(AGENT_PK, id, p.sellers, attacker, 1, 0), RequestVault.Reason.SellerInactive);
    }

    function test_refuse_OverListPrice() public {
        bytes32 id = _open();
        _charge(_call(id, sellerA, PRICE_A, 0)); // at list price is fine
        _assertRefused(_call(id, sellerA, PRICE_A + 1, 1), RequestVault.Reason.OverListPrice);
    }

    function test_refuse_OverBudget() public {
        bytes32 id = _open();
        _charge(_call(id, sellerA, PRICE_A, 0));
        _charge(_call(id, sellerB, PRICE_B, 1)); // spent 500k of 600k
        _assertRefused(_call(id, sellerA, 100_001, 2), RequestVault.Reason.OverBudget);
        _charge(_call(id, sellerA, 100_000, 3));
    }

    function test_refuse_NonceUsed() public {
        bytes32 id = _open();
        _charge(_call(id, sellerA, 10, 7));
        _assertRefused(_call(id, sellerB, 20, 7), RequestVault.Reason.NonceUsed);
    }

    /// A refused signed charge cannot be replayed into a payment later.
    function test_refusedCharge_cannotBeReplayedAfterUnpause() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 1_000, 0);
        vm.prank(owner);
        vault.pause();
        assertFalse(_tryCharge(c));
        vm.prank(owner);
        vault.unpause();
        vm.expectRevert(abi.encodeWithSelector(RequestVault.ChargeRefused.selector, RequestVault.Reason.NonceUsed));
        _charge(c);
        assertEq(bal(sellerA), 0);
    }

    // ================================================================ charge: input and signature errors

    function test_charge_badAgentSig_revertsInBothPaths() public {
        bytes32 id = _open();
        Call memory c = _callBy(ATTACKER_PK, id, set, sellerA, 1, 0); // not the agent
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(c);
        vm.expectRevert(RequestVault.BadAgentSig.selector); // no Refused spam from random keys
        _tryCharge(c);
        assertFalse(vault.chargeNonceUsed(id, 0));
    }

    function test_charge_badSellerReceipt_reverts() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 1, 0);
        c.sellerSig = _sig(ATTACKER_PK, vault.receiptDigest(id, 1, c.resp, 0)); // forged receipt
        vm.expectRevert(RequestVault.BadSellerSig.selector);
        _tryCharge(c);
        // the seller's receipt covers the amount and the response
        c = _call(id, sellerA, 1, 0);
        c.sellerSig = _sig(SELLER_A_PK, vault.receiptDigest(id, 2, c.resp, 0));
        vm.expectRevert(RequestVault.BadSellerSig.selector);
        _charge(c);
        c = _call(id, sellerA, 1, 0);
        c.sellerSig = _sig(SELLER_A_PK, vault.receiptDigest(id, 1, keccak256("other answer"), 0));
        vm.expectRevert(RequestVault.BadSellerSig.selector);
        _charge(c);
    }

    function test_charge_alteredFields_breakAgentSig() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 100, 0);
        Call memory bad = _call(id, sellerA, 100, 0);
        bad.amount = 101;
        bad.sellerSig = _sig(SELLER_A_PK, vault.receiptDigest(id, 101, c.resp, 0));
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(bad);
        bad = _call(id, sellerA, 100, 0);
        bad.seller = sellerB;
        bad.sellerSig = _sig(SELLER_B_PK, vault.receiptDigest(id, 100, c.resp, 0));
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(bad);
        _charge(c);
    }

    function test_charge_malleableOrMalformedSig_reverts() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 1, 0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, vault.chargeDigest(id, sellerA, 1, c.resp, 0));
        // high-s twin of a valid signature
        c.agentSig = abi.encodePacked(r, bytes32(N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(c);
        c.agentSig = abi.encodePacked(r, s, uint8(v + 2)); // bad v
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(c);
        c.agentSig = abi.encodePacked(r, s); // 64 bytes
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(c);
        c.agentSig = abi.encodePacked(r, s, v);
        _charge(c);
    }

    function test_charge_forgedSellerSet_reverts() public {
        bytes32 id = _open();
        address[] memory forged = _sorted(sellerA, attacker);
        Call memory c = _callBy(AGENT_PK, id, forged, attacker, 1, 0);
        vm.expectRevert(RequestVault.SellerSetMismatch.selector);
        _tryCharge(c);
    }

    function test_charge_zeroAmount_reverts() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 0, 0);
        vm.expectRevert(RequestVault.ZeroAmount.selector);
        _charge(c);
    }

    function test_agentSig_boundToVault() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 1, 0);
        RequestVault other = _deploy(_one(sellerA), _single(PRICE_A));
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        other.charge(c.id, c.set, c.seller, c.amount, c.resp, c.nonce, c.agentSig, c.sellerSig);
    }

    function test_agentSig_boundToChain() public {
        bytes32 id = _open();
        Call memory c = _call(id, sellerA, 1, 0);
        bytes32 ds = vault.DOMAIN_SEPARATOR();
        vm.chainId(1);
        assertTrue(vault.DOMAIN_SEPARATOR() != ds);
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(c);
        vm.chainId(44005);
        _charge(c);
    }

    // ================================================================ threat scenarios

    /// A leaked agent key with no open requests drains 0, even while the vault holds an
    /// expired-but-unclosed request's money.
    function test_leakedKey_noOpenRequests_drainsZero() public {
        bytes32 closedId = _open(_params("closed"));
        bytes32 refundedId = _open(_params("refunded"));
        vm.startPrank(owner);
        vault.close(closedId, "");
        vault.refund(refundedId, "");
        vm.stopPrank();
        bytes32 expiredId = _open(_params("expired"));
        vm.warp(block.timestamp + TTL + 1);
        assertEq(bal(address(vault)), PRICE, "expired request's money still in the vault");

        bytes32[4] memory ids = [closedId, refundedId, expiredId, keccak256("never-opened")];
        address[3] memory payees = [attacker, sellerA, sellerC];
        uint256 nonce;
        for (uint256 i; i < ids.length; i++) {
            for (uint256 j; j < payees.length; j++) {
                // the attacker holds the agent key and its own key; it can't sign for A or C
                Call memory c = _callBy(AGENT_PK, ids[i], set, payees[j], PRICE_B, nonce++);
                if (payees[j] != attacker) {
                    c.sellerSig = _sig(ATTACKER_PK, vault.receiptDigest(ids[i], PRICE_B, c.resp, c.nonce));
                }
                vm.prank(attacker);
                try vault.tryCharge(c.id, c.set, c.seller, c.amount, c.resp, c.nonce, c.agentSig, c.sellerSig) returns (
                    bool ok
                ) {
                    assertFalse(ok);
                } catch {}
            }
        }
        // the agent key's other powers send money to the treasury or the customer, never elsewhere
        bytes memory closeSig = _sig(AGENT_PK, vault.closeDigest(expiredId));
        vm.prank(attacker);
        vault.close(expiredId, closeSig);
        assertEq(bal(attacker), 0, "thief got nothing");
        assertEq(bal(sellerA) + bal(sellerC), 0);
        assertEq(bal(treasury), 2 * PRICE);
        assertEq(bal(address(vault)), 0);
    }

    /// With requests in flight, a leaked agent key cannot pay outside each request's seller set,
    /// cannot pay a seller without that seller's receipt, cannot beat list price or the cap,
    /// and is dead the moment the owner rotates it.
    function test_leakedKey_openRequests_boundedThenRotated() public {
        bytes32 a = _open(_params("a"));
        RequestVault.OpenParams memory pb = _params("b");
        pb.sellers = _one(sellerB);
        bytes32 b = _open(pb);

        // outside the set: refused on chain
        assertFalse(_tryCharge(_callBy(AGENT_PK, a, set, attacker, 1, 0)));
        assertFalse(_tryCharge(_callBy(AGENT_PK, b, pb.sellers, sellerA, 1, 0)));
        // seller in the set, but no real receipt from it
        Call memory c = _callBy(AGENT_PK, a, set, sellerA, PRICE_A, 1);
        c.sellerSig = _sig(ATTACKER_PK, vault.receiptDigest(a, PRICE_A, c.resp, 1));
        vm.expectRevert(RequestVault.BadSellerSig.selector);
        _tryCharge(c);
        // even colluding with a listed seller: list price per call, cap per request
        assertFalse(_tryCharge(_callBy(AGENT_PK, a, set, sellerA, PRICE_A + 1, 2)));
        uint256 n = 10;
        while (_tryCharge(_callBy(AGENT_PK, a, set, sellerA, PRICE_A, n))) n++;
        assertEq(bal(sellerA), MAX_UP, "never more than the request's cap");
        assertEq(bal(attacker), 0);

        // rotation in one tx: old key dead for request b, which is still open
        Call memory pre = _callBy(AGENT_PK, b, pb.sellers, sellerB, 1, 0); // signed before rotation
        address newAgent = vm.addr(0xA6E18);
        vm.prank(owner);
        vault.setAgent(newAgent);
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(pre);
        bytes memory oldClose = _sig(AGENT_PK, vault.closeDigest(b));
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(b, oldClose);
        _charge(_callBy(0xA6E18, b, pb.sellers, sellerB, 1, 1)); // new key works
        assertEq(bal(sellerB), 1);
    }

    function test_revokeAgent_toZero_disablesAgentPowers() public {
        bytes32 id = _open();
        vm.prank(owner);
        vault.setAgent(address(0));
        Call memory c = _call(id, sellerA, 1, 0);
        bytes memory refundSig = _sig(AGENT_PK, vault.refundDigest(id));
        vm.expectRevert(RequestVault.BadAgentSig.selector);
        _charge(c);
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.refund(id, refundSig);
    }

    /// The model reads a prompt that tells it to pay an attacker, and the agent signs it.
    /// The vault refuses on chain because the attacker is not in the set the customer signed.
    function test_promptInjection_agentPaysAttacker_refusedOnChain() public {
        vm.prank(owner);
        vault.setSeller(attacker, 1_000_000); // even listed in the registry for something else
        bytes32 id = _open();
        Call memory c = _callBy(AGENT_PK, id, set, attacker, 500_000, 0); // attacker signs its own receipt

        vm.expectEmit(true, true, false, true, address(vault));
        emit RequestVault.Refused(id, attacker, 500_000, 0, RequestVault.Reason.SellerNotInSet);
        assertFalse(_tryCharge(c));

        c.set = _sorted(sellerA, attacker); // lie about the set
        vm.expectRevert(RequestVault.SellerSetMismatch.selector);
        _tryCharge(c);

        assertEq(bal(attacker), 0);
        assertEq(bal(address(vault)), PRICE);
        assertEq(vault.remainingBudget(id), MAX_UP);
    }

    // ================================================================ seller registry and price timelock

    function test_newSeller_effectiveAtOnce() public {
        address d = _key("sellerD", 0xD);
        vm.prank(owner);
        vault.setSeller(d, 77_000);
        assertEq(vault.effectivePrice(d), 77_000);
        RequestVault.Seller memory s = vault.getSeller(d);
        assertTrue(s.listed && s.active);
        RequestVault.OpenParams memory p = _params("d");
        p.sellers = _one(d);
        bytes32 id = _open(p);
        _charge(_callBy(AGENT_PK, id, p.sellers, d, 77_000, 0));
        assertEq(bal(d), 77_000);
    }

    function test_priceDecrease_effectiveAtOnce() public {
        bytes32 id = _open();
        vm.prank(owner);
        vault.setSeller(sellerA, 100_000);
        assertEq(vault.effectivePrice(sellerA), 100_000);
        _assertRefused(_call(id, sellerA, 100_001, 0), RequestVault.Reason.OverListPrice);
        _charge(_call(id, sellerA, 100_000, 1));
    }

    // Block numbers are read back from the vault: under via-ir a local copy of block.number
    // can be re-read after vm.roll, so the tests never keep one across a roll.
    function test_priceIncrease_waitsForTimelock() public {
        bytes32 id = _open();
        vm.expectEmit(true, false, false, true, address(vault));
        emit RequestVault.SellerPriceIncreaseQueued(sellerA, 500_000, block.number + DELAY);
        vm.prank(owner);
        vault.setSeller(sellerA, 500_000);

        RequestVault.Seller memory s = vault.getSeller(sellerA);
        assertEq(s.pendingPrice, 500_000);
        assertEq(s.pendingFromBlock, block.number + DELAY);
        uint256 from = s.pendingFromBlock;
        assertEq(vault.effectivePrice(sellerA), PRICE_A);
        _assertRefused(_call(id, sellerA, 400_000, 0), RequestVault.Reason.OverListPrice);

        vm.roll(from - 1);
        assertEq(vault.effectivePrice(sellerA), PRICE_A);
        _assertRefused(_call(id, sellerA, 400_000, 1), RequestVault.Reason.OverListPrice);

        vm.roll(vault.getSeller(sellerA).pendingFromBlock);
        assertEq(vault.effectivePrice(sellerA), 500_000);
        _charge(_call(id, sellerA, 400_000, 2));
        assertEq(bal(sellerA), 400_000);
    }

    function test_priceIncrease_cancelledByLowerPrice() public {
        vm.startPrank(owner);
        vault.setSeller(sellerA, 900_000);
        vault.setSeller(sellerA, PRICE_A); // back to the current price: pending cleared
        vm.stopPrank();
        vm.roll(block.number + DELAY + 1);
        assertEq(vault.effectivePrice(sellerA), PRICE_A);
        assertEq(vault.getSeller(sellerA).pendingFromBlock, 0);
    }

    function test_priceIncrease_maturedThenAnotherIncrease() public {
        vm.prank(owner);
        vault.setSeller(sellerA, 500_000);
        vm.roll(vault.getSeller(sellerA).pendingFromBlock);
        vm.prank(owner);
        vault.setSeller(sellerA, 700_000);
        RequestVault.Seller memory s = vault.getSeller(sellerA);
        assertEq(vault.effectivePrice(sellerA), 500_000, "matured increase kept, new one queued");
        assertEq(s.price, 500_000);
        assertEq(s.pendingFromBlock, block.number + DELAY);
        vm.roll(s.pendingFromBlock - 1);
        assertEq(vault.effectivePrice(sellerA), 500_000);
        vm.roll(vault.getSeller(sellerA).pendingFromBlock);
        assertEq(vault.effectivePrice(sellerA), 700_000);
    }

    function test_reactivatedSeller_keepsPendingTimelock() public {
        vm.startPrank(owner);
        vault.setSeller(sellerA, 900_000);
        vault.setSellerActive(sellerA, false);
        vault.setSellerActive(sellerA, true);
        vm.stopPrank();
        assertEq(vault.effectivePrice(sellerA), PRICE_A);
    }

    // ================================================================ close and refund, to the unit

    function _spendOdd(bytes32 id) internal returns (uint256 spent) {
        _charge(_call(id, sellerA, 123_457, 0));
        _charge(_call(id, sellerB, 98_765, 1));
        spent = 123_457 + 98_765; // 222_222
    }

    function test_close_byAgentSig_marginToTreasury() public {
        bytes32 id = _open();
        uint256 spent = _spendOdd(id);
        bytes memory closeSig = _sig(AGENT_PK, vault.closeDigest(id));
        vm.expectEmit(true, false, false, true, address(vault));
        emit RequestVault.Closed(id, PRICE, spent, PRICE - spent);
        vm.prank(relayer);
        vault.close(id, closeSig);
        assertEq(bal(treasury), 777_778);
        assertEq(bal(sellerA), 123_457);
        assertEq(bal(sellerB), 98_765);
        assertEq(bal(address(vault)), 0);
        assertEq(vault.totalHeld(), 0);
        assertEq(uint8(vault.getRequest(id).status), uint8(RequestVault.Status.Closed));
        assertEq(vault.remainingBudget(id), 0);
        vm.expectRevert(RequestVault.NotOpen.selector);
        vm.prank(owner);
        vault.close(id, "");
    }

    function test_close_byOwnerOrCustomer() public {
        bytes32 a = _open(_params("a"));
        bytes32 b = _open(_params("b"));
        vm.prank(owner);
        vault.close(a, "");
        vm.prank(customer);
        vault.close(b, "");
        assertEq(bal(treasury), 2 * PRICE);
    }

    function test_close_strangerOnlyAfterExpiry() public {
        bytes32 id = _open();
        uint256 spent = _spendOdd(id);
        vm.prank(stranger);
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(id, "");
        bytes memory wrongKey = _sig(ATTACKER_PK, vault.closeDigest(id));
        vm.prank(stranger);
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(id, wrongKey);
        vm.warp(vault.getRequest(id).expiry + 1);
        uint256 before = bal(customer);
        vm.prank(stranger);
        vault.close(id, "");
        // after expiry a stranger's close returns the unspent rest to the customer
        assertEq(bal(customer), before + PRICE - spent);
        assertEq(bal(treasury), 0);
        assertEq(bal(stranger), 0);
    }

    /// Anyone may end an expired request, but then the unspent rest goes back to the customer.
    /// What sellers were already paid stays paid.
    function test_close_thirdPartyAfterExpiry_refundsCustomer() public {
        bytes32 id = _open();
        uint256 before = bal(customer);
        uint256 spent = _spendOdd(id);
        vm.warp(vault.getRequest(id).expiry + 1);
        vm.expectEmit(true, true, false, true, address(vault));
        emit RequestVault.Refunded(id, customer, PRICE - spent, spent);
        vm.prank(stranger);
        vault.close(id, "");
        assertEq(bal(customer), before + PRICE - spent);
        assertEq(bal(treasury), 0);
        assertEq(bal(sellerA), 123_457);
        assertEq(bal(sellerB), 98_765);
        assertEq(bal(address(vault)), 0);
        assertEq(vault.totalHeld(), 0);
        assertEq(uint8(vault.getRequest(id).status), uint8(RequestVault.Status.Refunded));
        // a signature that isn't the agent's doesn't change that
        bytes32 id2 = _open(_params("two"));
        vm.warp(vault.getRequest(id2).expiry + 1);
        bytes memory wrongKey = _sig(ATTACKER_PK, vault.closeDigest(id2));
        vm.prank(attacker);
        vault.close(id2, wrongKey);
        assertEq(bal(attacker), 0);
        assertEq(bal(treasury), 0);
        assertEq(uint8(vault.getRequest(id2).status), uint8(RequestVault.Status.Refunded));
    }

    /// The customer closing its own expired request also gets the rest back.
    function test_close_customerAfterExpiry_refundsCustomer() public {
        bytes32 id = _open();
        uint256 before = bal(customer);
        vm.warp(vault.getRequest(id).expiry + 1);
        vm.prank(customer);
        vault.close(id, "");
        assertEq(bal(customer), before + PRICE);
        assertEq(bal(treasury), 0);
    }

    /// The agent's normal close is unchanged: before expiry, margin to the treasury.
    function test_close_agentBeforeExpiry_unchanged() public {
        bytes32 id = _open();
        uint256 spent = _spendOdd(id);
        uint256 before = bal(customer);
        vm.warp(vault.getRequest(id).expiry); // last second before expiry
        bytes memory closeSig = _sig(AGENT_PK, vault.closeDigest(id));
        vm.expectEmit(true, false, false, true, address(vault));
        emit RequestVault.Closed(id, PRICE, spent, PRICE - spent);
        vm.prank(relayer);
        vault.close(id, closeSig);
        assertEq(bal(treasury), PRICE - spent);
        assertEq(bal(customer), before);
        assertEq(uint8(vault.getRequest(id).status), uint8(RequestVault.Status.Closed));
    }

    /// The agent's signature or the owner still sends the rest to the treasury after expiry.
    function test_close_agentOrOwnerAfterExpiry_marginToTreasury() public {
        bytes32 a = _open(_params("a"));
        bytes32 b = _open(_params("b"));
        uint256 before = bal(customer);
        vm.warp(block.timestamp + TTL + 1);
        bytes memory closeSig = _sig(AGENT_PK, vault.closeDigest(a));
        vm.prank(stranger);
        vault.close(a, closeSig);
        vm.prank(owner);
        vault.close(b, "");
        assertEq(bal(treasury), 2 * PRICE);
        assertEq(bal(customer), before);
    }

    /// Before expiry, a stranger without the agent's signature still can't close.
    function test_close_thirdPartyBeforeExpiry_refused() public {
        bytes32 id = _open();
        vm.warp(vault.getRequest(id).expiry); // still open: charges allowed while timestamp <= expiry
        vm.prank(stranger);
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(id, "");
        bytes memory refundSig = _sig(AGENT_PK, vault.refundDigest(id));
        vm.prank(stranger);
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(id, refundSig);
        assertEq(uint8(vault.getRequest(id).status), uint8(RequestVault.Status.Open));
        assertEq(bal(address(vault)), PRICE);
    }

    function test_closeSig_boundToRequest() public {
        bytes32 a = _open(_params("a"));
        bytes32 b = _open(_params("b"));
        bytes memory sigA = _sig(AGENT_PK, vault.closeDigest(a));
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(b, sigA);
        vault.close(a, sigA);
    }

    function test_refund_byAgentSig_restToCustomer() public {
        bytes32 id = _open();
        uint256 before = bal(customer);
        uint256 spent = _spendOdd(id);
        bytes memory refundSig = _sig(AGENT_PK, vault.refundDigest(id));
        vm.expectEmit(true, true, false, true, address(vault));
        emit RequestVault.Refunded(id, customer, PRICE - spent, spent);
        vm.prank(relayer);
        vault.refund(id, refundSig);
        assertEq(bal(customer), before + 777_778);
        assertEq(bal(treasury), 0);
        assertEq(bal(address(vault)), 0);
        assertEq(vault.totalHeld(), 0);
        assertEq(uint8(vault.getRequest(id).status), uint8(RequestVault.Status.Refunded));
    }

    function test_refund_byOwner_fullWhenNothingSpent() public {
        bytes32 id = _open();
        uint256 before = bal(customer);
        vm.prank(owner);
        vault.refund(id, "");
        assertEq(bal(customer), before + PRICE);
    }

    function test_refund_authorization() public {
        bytes32 id = _open();
        vm.prank(customer); // the customer cannot refund themselves
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.refund(id, "");
        bytes memory closeSig = _sig(AGENT_PK, vault.closeDigest(id));
        bytes memory refundSig = _sig(AGENT_PK, vault.refundDigest(id));
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.refund(id, closeSig); // a Close signature is not a Refund
        vm.expectRevert(RequestVault.NotAuthorized.selector);
        vault.close(id, refundSig); // and the reverse
        vm.prank(owner);
        vault.close(id, "");
        vm.prank(owner);
        vm.expectRevert(RequestVault.NotOpen.selector);
        vault.refund(id, "");
    }

    function test_closeAndRefund_workWhilePaused() public {
        bytes32 a = _open(_params("a"));
        bytes32 b = _open(_params("b"));
        vm.startPrank(owner);
        vault.pause();
        vault.close(a, "");
        vault.refund(b, "");
        vm.stopPrank();
        assertEq(bal(address(vault)), 0);
    }

    function test_skim_movesStrayTokensToTreasury() public {
        _open();
        _fund(address(vault), 12_345); // a plain transfer, not tied to a request
        vault.skim();
        assertEq(bal(treasury), 12_345);
        assertEq(bal(address(vault)), PRICE);
        assertEq(vault.totalHeld(), PRICE);
        vault.skim(); // nothing extra: no-op
        assertEq(bal(treasury), 12_345);
    }

    // ================================================================ admin

    function test_onlyOwner() public {
        vm.startPrank(stranger);
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.setSeller(sellerA, 1);
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.setSellerActive(sellerA, false);
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.setAgent(stranger);
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.setTreasury(stranger);
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.pause();
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.unpause();
        vm.expectRevert(RequestVault.NotOwner.selector);
        vault.transferOwnership(stranger);
        vm.stopPrank();
    }

    function test_ownership_twoStep() public {
        vm.prank(owner);
        vault.transferOwnership(stranger);
        assertEq(vault.owner(), owner);
        vm.prank(attacker);
        vm.expectRevert(RequestVault.NotPendingOwner.selector);
        vault.acceptOwnership();
        vm.prank(stranger);
        vault.acceptOwnership();
        assertEq(vault.owner(), stranger);
        assertEq(vault.pendingOwner(), address(0));
    }

    function test_admin_inputChecks() public {
        vm.startPrank(owner);
        vm.expectRevert(RequestVault.ZeroAddress.selector);
        vault.setTreasury(address(0));
        vm.expectRevert(RequestVault.ZeroAddress.selector);
        vault.setSeller(address(0), 1);
        vm.expectRevert(RequestVault.BadPrice.selector);
        vault.setSeller(sellerA, uint256(type(uint96).max) + 1);
        vm.expectRevert(RequestVault.UnknownSeller.selector);
        vault.setSellerActive(stranger, true);
        address newTreasury = makeAddr("newTreasury");
        vault.setTreasury(newTreasury);
        vm.stopPrank();
        bytes32 id = _open();
        vm.prank(owner);
        vault.close(id, "");
        assertEq(bal(newTreasury), PRICE);
    }

    function test_constructor_checks() public {
        address[] memory s = new address[](1);
        uint256[] memory p = new uint256[](2);
        vm.expectRevert(RequestVault.LengthMismatch.selector);
        new RequestVault(IERC3009Token(address(TUSD8)), owner, agent, treasury, DELAY, s, p);
        vm.expectRevert(RequestVault.ZeroAddress.selector);
        new RequestVault(
            IERC3009Token(address(TUSD8)), owner, agent, address(0), DELAY, new address[](0), new uint256[](0)
        );
        vm.expectRevert(bytes("delay"));
        new RequestVault(IERC3009Token(address(TUSD8)), owner, agent, treasury, 0, new address[](0), new uint256[](0));
    }

    // ================================================================ views

    function test_eip712Domain() public view {
        (bytes1 fields, string memory name, string memory version, uint256 chainId, address vc,,) = vault.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "RequestVault");
        assertEq(version, "2");
        assertEq(chainId, 44005);
        assertEq(vc, address(vault));
        assertEq(
            vault.DOMAIN_SEPARATOR(),
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256("RequestVault"),
                    keccak256("2"),
                    uint256(44005),
                    address(vault)
                )
            )
        );
    }

    function test_remainingBudget_states() public {
        assertEq(vault.remainingBudget(keccak256("none")), 0);
        bytes32 id = _open();
        _charge(_call(id, sellerA, 1_000, 0));
        assertEq(vault.remainingBudget(id), MAX_UP - 1_000);
        vm.warp(block.timestamp + TTL + 1);
        assertEq(vault.remainingBudget(id), 0);
    }

    // ================================================================ fuzz

    /// Whatever amounts the agent signs, spend never passes list price per call or the request cap,
    /// and every unit is accounted for.
    function testFuzz_spendBounded(uint256[6] memory amounts, uint8 sellerBits) public {
        bytes32 id = _open();
        uint256 spent;
        for (uint256 i; i < amounts.length; i++) {
            uint256 amt = bound(amounts[i], 1, 2 * PRICE);
            address s = (sellerBits >> i) & 1 == 0 ? sellerA : sellerB;
            uint256 listPrice = s == sellerA ? PRICE_A : PRICE_B;
            bool ok = _tryCharge(_call(id, s, amt, i));
            bool expected = amt <= listPrice && spent + amt <= MAX_UP;
            assertEq(ok, expected);
            if (ok) spent += amt;
        }
        assertLe(spent, MAX_UP);
        assertEq(bal(sellerA) + bal(sellerB), spent);
        assertEq(bal(address(vault)), PRICE - spent);
        assertEq(vault.totalHeld(), PRICE - spent);
        vm.prank(owner);
        vault.close(id, "");
        assertEq(bal(treasury), PRICE - spent);
        assertEq(bal(address(vault)), 0);
    }

    // ================================================================ helpers

    function _single(uint256 x) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = x;
    }
}
