// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Script, console} from "forge-std/Script.sol";
import {IPayable} from "reactive-lib/interfaces/IPayable.sol";
import {MockToken} from "../src/MockToken.sol";
import {MiniPool} from "../src/MiniPool.sol";
import {ArbExecutor} from "../src/ArbExecutor.sol";
import {GapWatcher} from "../src/GapWatcher.sol";

/// Step 1, run on Unichain Sepolia and on Base Sepolia: tokens + pool at a 1:1 price.
contract DeployVenue is Script {
    function run() external {
        vm.startBroadcast();
        MockToken t0 = new MockToken("Gap", "GAP");
        MockToken t1 = new MockToken("Test USD", "tUSD");
        MiniPool pool = new MiniPool(t0, t1);
        t0.mint(msg.sender, 10_000e18);
        t1.mint(msg.sender, 10_000e18);
        t0.approve(address(pool), 10_000e18);
        t1.approve(address(pool), 10_000e18);
        pool.addLiquidity(10_000e18, 10_000e18);
        vm.stopBroadcast();
        console.log("POOL", address(pool));
    }
}

/// Step 2, run on Lasna. Needs POOL_A (Unichain Sepolia) and POOL_B (Base Sepolia).
contract DeployWatcher is Script {
    function run() external {
        vm.startBroadcast();
        GapWatcher w = new GapWatcher{value: vm.envOr("WATCHER_FUNDING", uint256(1 ether))}(
            1301, vm.envAddress("POOL_A"),
            84532, vm.envAddress("POOL_B"),
            vm.envOr("ARB_SIZE", uint256(50e18)),
            vm.envOr("MIN_PROFIT", uint256(0.5e18)),
            vm.envOr("SLIPPAGE_BPS", uint256(100))
        );
        vm.stopBroadcast();
        console.log("WATCHER", address(w));
    }
}

/// Step 3, run on each origin chain. Needs WATCHER, POOL, CALLBACK_PROXY.
contract DeployExecutor is Script {
    function run() external {
        MiniPool pool = MiniPool(vm.envAddress("POOL"));
        vm.startBroadcast();
        ArbExecutor e = new ArbExecutor{value: vm.envOr("EXECUTOR_FUNDING", uint256(0.02 ether))}(
            IPayable(payable(vm.envAddress("CALLBACK_PROXY"))), vm.envAddress("WATCHER"), pool
        );
        pool.token0().mint(address(e), 1_000e18);
        pool.token1().mint(address(e), 1_000e18);
        vm.stopBroadcast();
        console.log("EXECUTOR", address(e));
    }
}
