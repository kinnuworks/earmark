// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {RequestVault, IERC3009Token} from "../src/RequestVault.sol";

/// Deploys the main RequestVault and, optionally, a separate demo vault for the public
/// leaked-key break test, then funds each vault's customer from the broadcaster's tUSD8.
///
/// Env:
///   OWNER, AGENT, TREASURY       required addresses
///   TOKEN                        default: tUSD8 on Aevum testnet
///   PRICE_DELAY_BLOCKS           default: 1800 (3x the longest request life at about 1 s per block)
///   SELLERS, SELLER_PRICES       optional, comma-separated, same length (prices in tUSD8 units, 6 decimals)
///   CUSTOMER, CUSTOMER_FUNDING   optional: send this many tUSD8 units to the main vault's customer
///   DEMO_AGENT                   optional: deploy the demo vault with this agent (its key gets published)
///   DEMO_SELLERS, DEMO_SELLER_PRICES, DEMO_CUSTOMER, DEMO_CUSTOMER_FUNDING   the same, for the demo vault
///   RESEARCH_AGENT               optional: deploy the research desk's own vault with this agent
///   RESEARCH_SELLERS, RESEARCH_SELLER_PRICES   the desk's own seller set (e.g. the model seller)
///   RESEARCH_TREASURY            the desk's margin goes here
///   RESEARCH_SELLER              the desk's seller address on the main vault (must be one of SELLERS).
///                                It is also the customer of every request on the desk's vault.
///
/// Dry run against a local fork:
///   forge script script/Deploy.s.sol --fork-url http://127.0.0.1:8611
contract Deploy is Script {
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    /// The app's longest request (ask, x402, inject) lives this long.
    uint256 public constant LONGEST_REQUEST_SECONDS = 600;
    /// Aevum makes about one block a second, so a price increase queued after a request opens
    /// matures well after that request has expired.
    uint256 public constant DEFAULT_PRICE_DELAY_BLOCKS = 1800;

    struct VaultConfig {
        address agent;
        address[] sellers;
        uint256[] prices;
        address customer;
        uint256 funding;
    }

    /// The research desk: a second app whose seller address sits in the main vault's seller set.
    struct ResearchConfig {
        VaultConfig vault; // customer and funding unused: its requests are paid by what the desk earns
        address treasury;
        address seller;
    }

    RequestVault public demoVault;
    RequestVault public researchVault;

    function run() external returns (RequestVault vault) {
        address token = vm.envOr("TOKEN", TUSD8);
        address owner = vm.envAddress("OWNER");
        address treasury = vm.envAddress("TREASURY");
        uint256 delay = vm.envOr("PRICE_DELAY_BLOCKS", DEFAULT_PRICE_DELAY_BLOCKS);
        VaultConfig memory main = VaultConfig({
            agent: vm.envAddress("AGENT"),
            sellers: vm.envOr("SELLERS", ",", new address[](0)),
            prices: vm.envOr("SELLER_PRICES", ",", new uint256[](0)),
            customer: vm.envOr("CUSTOMER", address(0)),
            funding: vm.envOr("CUSTOMER_FUNDING", uint256(0))
        });
        VaultConfig memory demo = VaultConfig({
            agent: vm.envOr("DEMO_AGENT", address(0)),
            sellers: vm.envOr("DEMO_SELLERS", ",", new address[](0)),
            prices: vm.envOr("DEMO_SELLER_PRICES", ",", new uint256[](0)),
            customer: vm.envOr("DEMO_CUSTOMER", address(0)),
            funding: vm.envOr("DEMO_CUSTOMER_FUNDING", uint256(0))
        });
        ResearchConfig memory research;
        research.vault.agent = vm.envOr("RESEARCH_AGENT", address(0));
        research.vault.sellers = vm.envOr("RESEARCH_SELLERS", ",", new address[](0));
        research.vault.prices = vm.envOr("RESEARCH_SELLER_PRICES", ",", new uint256[](0));
        research.treasury = vm.envOr("RESEARCH_TREASURY", address(0));
        research.seller = vm.envOr("RESEARCH_SELLER", address(0));
        (vault, demoVault, researchVault) = deploy(token, owner, treasury, delay, main, demo, research);
    }

    /// Main and demo vaults only.
    function deploy(address token, address owner, address treasury, uint256 delay, VaultConfig memory main, VaultConfig memory demo)
        public
        returns (RequestVault vault, RequestVault demoV)
    {
        ResearchConfig memory none;
        (vault, demoV,) = deploy(token, owner, treasury, delay, main, demo, none);
    }

    /// demo.agent == address(0) skips the demo vault; research.vault.agent == address(0) skips the research vault.
    function deploy(
        address token,
        address owner,
        address treasury,
        uint256 delay,
        VaultConfig memory main,
        VaultConfig memory demo,
        ResearchConfig memory research
    ) public returns (RequestVault vault, RequestVault demoV, RequestVault researchV) {
        require(token.code.length != 0, "TOKEN has no code on this chain");
        _checkConfig(main);
        if (demo.agent != address(0)) {
            _checkConfig(demo);
            require(demo.agent != main.agent, "DEMO_AGENT must differ from AGENT");
            for (uint256 i; i < demo.sellers.length; i++) {
                for (uint256 j; j < main.sellers.length; j++) {
                    require(demo.sellers[i] != main.sellers[j], "demo sellers must differ from main sellers");
                }
            }
            require(demo.customer == address(0) || demo.customer != main.customer, "DEMO_CUSTOMER must differ from CUSTOMER");
        }

        if (research.vault.agent != address(0)) _checkResearch(main, demo, research);

        vm.startBroadcast();
        vault = new RequestVault(IERC3009Token(token), owner, main.agent, treasury, delay, main.sellers, main.prices);
        if (main.funding > 0) require(IERC3009Token(token).transfer(main.customer, main.funding), "funding failed");
        if (demo.agent != address(0)) {
            demoV = new RequestVault(IERC3009Token(token), owner, demo.agent, treasury, delay, demo.sellers, demo.prices);
            if (demo.funding > 0) require(IERC3009Token(token).transfer(demo.customer, demo.funding), "demo funding failed");
        }
        if (research.vault.agent != address(0)) {
            researchV = new RequestVault(
                IERC3009Token(token), owner, research.vault.agent, research.treasury, delay, research.vault.sellers, research.vault.prices
            );
        }
        vm.stopBroadcast();

        console2.log("RequestVault", address(vault));
        console2.log("chainId", block.chainid);
        console2.log("owner", owner);
        console2.log("agent", main.agent);
        console2.log("treasury", treasury);
        for (uint256 i; i < main.sellers.length; i++) {
            console2.log("seller", main.sellers[i], main.prices[i]);
        }
        if (main.funding > 0) console2.log("customer funded", main.customer, main.funding);
        if (address(demoV) != address(0)) {
            console2.log("DemoVault", address(demoV));
            console2.log("demo agent", demo.agent);
            for (uint256 i; i < demo.sellers.length; i++) {
                console2.log("demo seller", demo.sellers[i], demo.prices[i]);
            }
            if (demo.funding > 0) console2.log("demo customer funded", demo.customer, demo.funding);
        }
        if (address(researchV) != address(0)) {
            console2.log("ResearchVault", address(researchV));
            console2.log("research agent", research.vault.agent);
            console2.log("research treasury", research.treasury);
            console2.log("research seller on the main vault", research.seller);
            for (uint256 i; i < research.vault.sellers.length; i++) {
                console2.log("research vault seller", research.vault.sellers[i], research.vault.prices[i]);
            }
        }
    }

    function _checkResearch(VaultConfig memory main, VaultConfig memory demo, ResearchConfig memory research) internal pure {
        _checkConfig(research.vault);
        require(
            research.vault.agent != main.agent && research.vault.agent != demo.agent,
            "RESEARCH_AGENT must differ from AGENT and DEMO_AGENT"
        );
        require(research.treasury != address(0), "RESEARCH_TREASURY required");
        bool listed;
        for (uint256 j; j < main.sellers.length; j++) {
            if (main.sellers[j] == research.seller) listed = true;
        }
        require(research.seller != address(0) && listed, "RESEARCH_SELLER must be one of SELLERS");
        for (uint256 i; i < research.vault.sellers.length; i++) {
            require(research.vault.sellers[i] != research.seller, "RESEARCH_SELLERS must not include RESEARCH_SELLER");
        }
    }

    function _checkConfig(VaultConfig memory c) internal pure {
        require(c.agent != address(0), "agent required");
        require(c.sellers.length == c.prices.length, "sellers and prices differ in length");
        require(c.funding == 0 || c.customer != address(0), "funding needs a customer");
    }
}
