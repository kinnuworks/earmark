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
///   PRICE_DELAY_BLOCKS           default: 300
///   SELLERS, SELLER_PRICES       optional, comma-separated, same length (prices in tUSD8 units, 6 decimals)
///   CUSTOMER, CUSTOMER_FUNDING   optional: send this many tUSD8 units to the main vault's customer
///   DEMO_AGENT                   optional: deploy the demo vault with this agent (its key gets published)
///   DEMO_SELLERS, DEMO_SELLER_PRICES, DEMO_CUSTOMER, DEMO_CUSTOMER_FUNDING   the same, for the demo vault
///
/// Dry run against a local fork:
///   forge script script/Deploy.s.sol --fork-url http://127.0.0.1:8611
contract Deploy is Script {
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    struct VaultConfig {
        address agent;
        address[] sellers;
        uint256[] prices;
        address customer;
        uint256 funding;
    }

    RequestVault public demoVault;

    function run() external returns (RequestVault vault) {
        address token = vm.envOr("TOKEN", TUSD8);
        address owner = vm.envAddress("OWNER");
        address treasury = vm.envAddress("TREASURY");
        uint256 delay = vm.envOr("PRICE_DELAY_BLOCKS", uint256(300));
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
        (vault, demoVault) = deploy(token, owner, treasury, delay, main, demo);
    }

    /// demo.agent == address(0) skips the demo vault.
    function deploy(address token, address owner, address treasury, uint256 delay, VaultConfig memory main, VaultConfig memory demo)
        public
        returns (RequestVault vault, RequestVault demoV)
    {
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

        vm.startBroadcast();
        vault = new RequestVault(IERC3009Token(token), owner, main.agent, treasury, delay, main.sellers, main.prices);
        if (main.funding > 0) require(IERC3009Token(token).transfer(main.customer, main.funding), "funding failed");
        if (demo.agent != address(0)) {
            demoV = new RequestVault(IERC3009Token(token), owner, demo.agent, treasury, delay, demo.sellers, demo.prices);
            if (demo.funding > 0) require(IERC3009Token(token).transfer(demo.customer, demo.funding), "demo funding failed");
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
    }

    function _checkConfig(VaultConfig memory c) internal pure {
        require(c.agent != address(0), "agent required");
        require(c.sellers.length == c.prices.length, "sellers and prices differ in length");
        require(c.funding == 0 || c.customer != address(0), "funding needs a customer");
    }
}
