// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {Test} from "forge-std/Test.sol";
import {IReactive} from "reactive-lib/interfaces/IReactive.sol";
import {ISystemContract} from "reactive-lib/interfaces/ISystemContract.sol";
import {IPayable} from "reactive-lib/interfaces/IPayable.sol";
import {AbstractCallback} from "reactive-lib/base/AbstractCallback.sol";
import {MockToken} from "../src/MockToken.sol";
import {MiniPool} from "../src/MiniPool.sol";
import {ArbExecutor} from "../src/ArbExecutor.sol";
import {GapWatcher} from "../src/GapWatcher.sol";

/// @dev Stands in for the Reactive system contract at 0x8888...; records callback requests.
contract MockSystem {
    ISystemContract.CallbackConfiguration_V_1_0[] public cbs;
    uint256 public subs;

    function subscribe(uint256, address, uint256, uint256, uint256, uint256) external { subs++; }
    function requestCallbackV_1_0(ISystemContract.CallbackConfiguration_V_1_0 memory c) external { cbs.push(c); }
    function count() external view returns (uint256) { return cbs.length; }
    function get(uint256 i) external view returns (ISystemContract.CallbackConfiguration_V_1_0 memory) { return cbs[i]; }
    function debt(address) external pure returns (uint256) { return 0; }
    receive() external payable {}
}

contract GapSnapTest is Test {
    address constant SYSTEM = 0x8888888888888888888888888888888888888888;
    address constant PROXY = address(0xCA11);
    uint256 constant CHAIN_A = 1301; // Unichain Sepolia
    uint256 constant CHAIN_B = 84532; // Base Sepolia

    MockSystem sys;
    MiniPool poolA;
    MiniPool poolB;
    ArbExecutor execA;
    ArbExecutor execB;
    GapWatcher w;

    function setUp() public {
        vm.etch(SYSTEM, address(new MockSystem()).code);
        sys = MockSystem(payable(SYSTEM));

        poolA = _pool(1000e18, 1000e18); // 1 token0 = 1.0 token1
        poolB = _pool(1000e18, 1200e18); // 1 token0 = 1.2 token1

        w = new GapWatcher{value: 1 ether}(CHAIN_A, address(poolA), CHAIN_B, address(poolB), 10e18, 0.1e18, 50);
        execA = _executor(poolA);
        execB = _executor(poolB);
        w.setExecutors(address(execA), address(execB));
        assertEq(sys.subs(), 4);
    }

    function test_fullLoop() public {
        _reserves(CHAIN_A, poolA);
        assertEq(sys.count(), 0, "one venue known: no arb");

        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 2, "gap: both legs fire");
        assertEq(w.pending(), 2);

        // token0 is pricier on B: sell there, buy back on A.
        assertEq(sys.get(0).recipient, address(execB));
        assertEq(sys.get(1).recipient, address(execA));

        uint256 before0 = _bal0(execA) + _bal0(execB);
        _deliver(0);
        _deliver(1);
        assertGt(_bal0(execA) + _bal0(execB), before0 + 0.1e18, "net token0 profit");

        // Same-tx log order: Reserves before Executed, so the watcher sees fresh reserves first.
        _reserves(CHAIN_B, poolB);
        _executed(CHAIN_B, address(execB), 1);
        assertEq(w.pending(), 1);
        _reserves(CHAIN_A, poolA);
        _executed(CHAIN_A, address(execA), 1);
        assertEq(w.pending(), sys.count() > 2 ? 2 : 0, "cleared, or re-armed if gap remains");
    }

    function test_topicHashesMatchEvents() public pure {
        assertEq(keccak256("Reserves(uint112,uint112,uint256)"), MiniPool.Reserves.selector);
        assertEq(keccak256("Executed(uint256,bool,uint256,uint256)"), ArbExecutor.Executed.selector);
    }

    function test_noDoubleFireWhileInFlight() public {
        _reserves(CHAIN_A, poolA);
        _reserves(CHAIN_B, poolB);
        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 2);
    }

    function test_ignoresSpoofedExecuted() public {
        _reserves(CHAIN_A, poolA);
        _reserves(CHAIN_B, poolB);
        _executed(CHAIN_A, address(0xBAD), 1);
        _executed(CHAIN_B, address(execA), 1); // right address, wrong chain
        _executed(CHAIN_A, address(execA), 99); // stale trade id
        assertEq(w.pending(), 2);
    }

    function test_noArbBelowMinProfit() public {
        poolB = _pool(1000e18, 1001e18);
        w = new GapWatcher{value: 1 ether}(CHAIN_A, address(poolA), CHAIN_B, address(poolB), 10e18, 0.1e18, 50);
        _reserves(CHAIN_A, poolA);
        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 0);
    }

    /// The live bug: a failed leg doesn't move its pool, so the old watcher re-fired the same quote forever.
    function test_failedLegHaltsUntilResumeAndFreshReserves() public {
        _reserves(CHAIN_A, poolA);
        _reserves(CHAIN_B, poolB);
        _executed(CHAIN_B, address(execB), 1, true);
        _executed(CHAIN_A, address(execA), 1, false);
        assertTrue(w.halted());
        assertEq(w.pending(), 0);

        _reserves(CHAIN_A, poolA);
        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 2, "halted: no re-fire on the same gap");

        vm.prank(address(0xBAD));
        vm.expectRevert(GapWatcher.OnlyOwner.selector);
        w.resume();

        w.resume();
        assertFalse(w.halted());
        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 2, "resume forgot reserves: waits for both venues");
        _reserves(CHAIN_A, poolA);
        assertEq(sys.count(), 4, "both fresh: fires again");
    }

    function test_noArbWhenBalanceLow() public {
        vm.deal(address(w), 0.09 ether);
        _reserves(CHAIN_A, poolA);
        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 0, "under MIN_BALANCE: don't start a trade it can't finish");

        vm.deal(address(w), 0.1 ether);
        _reserves(CHAIN_B, poolB);
        assertEq(sys.count(), 2);
    }

    function test_executorAuth() public {
        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("NotAuthorized(address,address)")), address(this), PROXY));
        execA.execute(address(w), 1, true, 1e18, 0, 0);

        vm.prank(PROXY);
        vm.expectRevert(abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, address(0xBAD), address(w)));
        execA.execute(address(0xBAD), 1, true, 1e18, 0, 0);
    }

    function test_failedLegStillReports() public {
        vm.prank(PROXY);
        vm.expectEmit(true, false, false, true, address(execA));
        emit ArbExecutor.Executed(7, false, 0, 0);
        execA.execute(address(w), 7, true, 1e18, type(uint256).max, block.timestamp); // impossible minOut
    }

    function test_onlySystemCanReact() public {
        IReactive.LogRecord memory l;
        vm.expectRevert();
        w.react(l);
    }

    // --- helpers ---

    function _pool(uint256 r0, uint256 r1) internal returns (MiniPool p) {
        MockToken t0 = new MockToken("Gap", "GAP");
        MockToken t1 = new MockToken("USD", "USD");
        p = new MiniPool(t0, t1);
        t0.mint(address(this), r0);
        t1.mint(address(this), r1);
        t0.approve(address(p), r0);
        t1.approve(address(p), r1);
        p.addLiquidity(r0, r1);
    }

    function _executor(MiniPool p) internal returns (ArbExecutor e) {
        e = new ArbExecutor(IPayable(payable(PROXY)), address(w), p);
        p.token0().mint(address(e), 100e18);
        p.token1().mint(address(e), 100e18);
    }

    function _bal0(ArbExecutor e) internal view returns (uint256) {
        return e.pool().token0().balanceOf(address(e));
    }

    /// @dev Mimics the proxy: overwrite the first arg with the watcher's address, then call.
    function _deliver(uint256 i) internal {
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.get(i);
        bytes memory p = c.payload;
        address sender = address(w);
        assembly { mstore(add(p, 36), sender) }
        vm.prank(PROXY);
        (bool ok,) = c.recipient.call(p);
        assertTrue(ok);
    }

    function _reserves(uint256 chainId, MiniPool p) internal {
        _react(chainId, address(p), uint256(MiniPool.Reserves.selector), 0,
            abi.encode(p.reserve0(), p.reserve1(), block.timestamp));
    }

    function _executed(uint256 chainId, address src, uint256 id) internal {
        _executed(chainId, src, id, true);
    }

    function _executed(uint256 chainId, address src, uint256 id, bool ok) internal {
        _react(chainId, src, uint256(ArbExecutor.Executed.selector), id, abi.encode(ok, 0, 0));
    }

    function _react(uint256 chainId, address src, uint256 topic0, uint256 topic1, bytes memory data) internal {
        IReactive.LogRecord memory l;
        (l.chainId, l.contractAddress, l.topic0, l.topic1, l.data) = (chainId, src, topic0, topic1, data);
        vm.prank(SYSTEM);
        w.react(l);
    }
}
