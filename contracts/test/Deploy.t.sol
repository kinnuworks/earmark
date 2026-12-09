// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {RequestVault, IERC3009Token} from "../src/RequestVault.sol";

/// Runs the deploy script's logic on the fork (no broadcast to any live chain).
contract DeployScriptTest is Test {
    function setUp() public {
        if (block.chainid != 44005) {
            vm.createSelectFork(vm.envOr("AEVUM_FORK_URL", string("http://127.0.0.1:8611")));
        }
    }

    function test_deployScript_readsEnvAndListsSellers() public {
        address owner = makeAddr("owner");
        address agent = makeAddr("agent");
        address treasury = makeAddr("treasury");
        address s1 = makeAddr("s1");
        address s2 = makeAddr("s2");
        vm.setEnv("OWNER", vm.toString(owner));
        vm.setEnv("AGENT", vm.toString(agent));
        vm.setEnv("TREASURY", vm.toString(treasury));
        vm.setEnv("SELLERS", string.concat(vm.toString(s1), ",", vm.toString(s2)));
        vm.setEnv("SELLER_PRICES", "5000,1200");
        vm.setEnv("PRICE_DELAY_BLOCKS", "300");

        RequestVault v = new Deploy().run();

        assertEq(address(v.token()), 0x456569838f1d43009A91ebA4263147Afd7233483);
        assertEq(v.owner(), owner);
        assertEq(v.agent(), agent);
        assertEq(v.treasury(), treasury);
        assertEq(v.priceDelayBlocks(), 300);
        assertEq(v.effectivePrice(s1), 5000);
        assertEq(v.effectivePrice(s2), 1200);
        assertTrue(v.getSeller(s1).active);
    }

    /// A price increase queued after a request opens must not apply before that request expires.
    /// The longest request lives 600 s; at about 1 s per block the default delay is 3x that.
    function test_deploy_defaultPriceDelay_outlastsTheLongestRequest() public {
        Deploy d = new Deploy();
        assertEq(d.LONGEST_REQUEST_SECONDS(), 600);
        assertEq(d.DEFAULT_PRICE_DELAY_BLOCKS(), 1800);
        assertGt(d.DEFAULT_PRICE_DELAY_BLOCKS(), d.LONGEST_REQUEST_SECONDS());
    }

    /// Both vaults, each with its own agent, sellers and funded customer (no env, so tests can run in parallel).
    function test_deploy_mainAndDemoVaults_separateAgentsSellersAndFunds() public {
        address holder = 0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05;
        IERC3009Token token = IERC3009Token(0x456569838f1d43009A91ebA4263147Afd7233483);
        address funder = tx.origin; // the broadcaster in a test
        vm.prank(holder);
        token.transfer(funder, 3_000_000);

        Deploy.VaultConfig memory main;
        main.agent = makeAddr("agent");
        main.sellers = new address[](2);
        main.sellers[0] = makeAddr("m1");
        main.sellers[1] = makeAddr("m2");
        main.prices = new uint256[](2);
        main.prices[0] = 5000;
        main.prices[1] = 1000;
        main.customer = makeAddr("customer");
        main.funding = 2_000_000;

        Deploy.VaultConfig memory demo;
        demo.agent = makeAddr("demoAgent");
        demo.sellers = new address[](2);
        demo.sellers[0] = makeAddr("d1");
        demo.sellers[1] = makeAddr("d2");
        demo.prices = main.prices;
        demo.customer = makeAddr("demoCustomer");
        demo.funding = 1_000_000;

        uint256 mainBefore = token.balanceOf(main.customer);
        uint256 demoBefore = token.balanceOf(demo.customer);
        (RequestVault v, RequestVault d) = new Deploy().deploy(address(token), makeAddr("owner"), makeAddr("treasury"), 300, main, demo);

        assertTrue(address(d) != address(0) && address(d) != address(v));
        assertEq(v.agent(), main.agent);
        assertEq(d.agent(), demo.agent);
        assertEq(v.effectivePrice(main.sellers[0]), 5000);
        assertEq(d.effectivePrice(demo.sellers[0]), 5000);
        // a demo seller is not listed on the main vault, and the other way round
        assertEq(v.effectivePrice(demo.sellers[0]), 0);
        assertEq(d.effectivePrice(main.sellers[0]), 0);
        assertEq(token.balanceOf(main.customer) - mainBefore, 2_000_000);
        assertEq(token.balanceOf(demo.customer) - demoBefore, 1_000_000);
    }

    function test_deploy_refusesDemoVaultSharingTheMainAgent() public {
        Deploy.VaultConfig memory main;
        main.agent = makeAddr("agent");
        Deploy.VaultConfig memory demo;
        demo.agent = main.agent;
        Deploy d = new Deploy();
        vm.expectRevert(bytes("DEMO_AGENT must differ from AGENT"));
        d.deploy(0x456569838f1d43009A91ebA4263147Afd7233483, makeAddr("owner"), makeAddr("treasury"), 300, main, demo);
    }

    // ---------------------------------------------------------------- the chained research desk vault

    function _researchSetup()
        internal
        returns (Deploy.VaultConfig memory main, Deploy.VaultConfig memory demo, Deploy.ResearchConfig memory research)
    {
        address model = makeAddr("model");
        address desk = makeAddr("deskSeller");
        main.agent = makeAddr("agent");
        main.sellers = new address[](2);
        main.sellers[0] = model;
        main.sellers[1] = desk;
        main.prices = new uint256[](2);
        main.prices[0] = 5000;
        main.prices[1] = 4000;
        research.vault.agent = makeAddr("deskAgent");
        research.vault.sellers = new address[](1);
        research.vault.sellers[0] = model;
        research.vault.prices = new uint256[](1);
        research.vault.prices[0] = 3000;
        research.treasury = makeAddr("deskTreasury");
        research.seller = desk;
    }

    /// The research desk is a seller on the main vault and runs its own vault with its own agent,
    /// treasury and seller set (here the same model seller, at its own price).
    function test_deploy_researchVault_ownAgentTreasuryAndSellers() public {
        (Deploy.VaultConfig memory main, Deploy.VaultConfig memory demo, Deploy.ResearchConfig memory research) = _researchSetup();
        address treasury = makeAddr("treasury");
        (RequestVault v,, RequestVault r) = new Deploy().deploy(
            0x456569838f1d43009A91ebA4263147Afd7233483, makeAddr("owner"), treasury, 300, main, demo, research
        );
        assertTrue(address(r) != address(0) && address(r) != address(v));
        assertEq(r.agent(), research.vault.agent);
        assertEq(r.treasury(), research.treasury);
        assertEq(v.treasury(), treasury);
        assertEq(r.effectivePrice(main.sellers[0]), 3000); // the model seller, at the desk's own price
        assertEq(v.effectivePrice(research.seller), 4000); // the desk sells to the main vault
        assertEq(r.effectivePrice(research.seller), 0); // and can't pay itself from its own vault
    }

    function test_deploy_refusesResearchVaultSharingTheMainAgent() public {
        (Deploy.VaultConfig memory main, Deploy.VaultConfig memory demo, Deploy.ResearchConfig memory research) = _researchSetup();
        research.vault.agent = main.agent;
        Deploy d = new Deploy();
        vm.expectRevert(bytes("RESEARCH_AGENT must differ from AGENT and DEMO_AGENT"));
        d.deploy(0x456569838f1d43009A91ebA4263147Afd7233483, makeAddr("owner"), makeAddr("treasury"), 300, main, demo, research);
    }

    function test_deploy_refusesResearchSellerNotListedOnTheMainVault() public {
        (Deploy.VaultConfig memory main, Deploy.VaultConfig memory demo, Deploy.ResearchConfig memory research) = _researchSetup();
        research.seller = makeAddr("someoneElse");
        Deploy d = new Deploy();
        vm.expectRevert(bytes("RESEARCH_SELLER must be one of SELLERS"));
        d.deploy(0x456569838f1d43009A91ebA4263147Afd7233483, makeAddr("owner"), makeAddr("treasury"), 300, main, demo, research);
    }

    function test_deploy_refusesResearchVaultListingItsOwnSeller() public {
        (Deploy.VaultConfig memory main, Deploy.VaultConfig memory demo, Deploy.ResearchConfig memory research) = _researchSetup();
        research.vault.sellers[0] = research.seller;
        Deploy d = new Deploy();
        vm.expectRevert(bytes("RESEARCH_SELLERS must not include RESEARCH_SELLER"));
        d.deploy(0x456569838f1d43009A91ebA4263147Afd7233483, makeAddr("owner"), makeAddr("treasury"), 300, main, demo, research);
    }
}
