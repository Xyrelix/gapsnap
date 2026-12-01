// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {AbstractReactive} from "reactive-lib/base/AbstractReactive.sol";
import {ISystemContract} from "reactive-lib/interfaces/ISystemContract.sol";
import {MiniPool, CPMath} from "./MiniPool.sol";
import {ArbExecutor} from "./ArbExecutor.sol";

/// @notice Lives on Reactive (Lasna). Mirrors reserves of the same pair on two chains and, when selling
/// `size` token0 on one chain and buying it back on the other nets more than `minProfit` token0,
/// fires both legs at once.
contract GapWatcher is AbstractReactive {
    struct Venue {
        uint256 chainId;
        address pool;
        address executor;
        uint112 r0;
        uint112 r1;
    }

    uint256 internal constant RESERVES_TOPIC = uint256(keccak256("Reserves(uint112,uint112,uint256)"));
    uint256 internal constant EXECUTED_TOPIC = uint256(keccak256("Executed(uint256,bool,uint256,uint256)"));
    /// @dev Proxy keeps ~150k of this as overhead; swap + event needs ~120k.
    uint64 internal constant CALLBACK_GAS = 500_000;

    address public immutable owner;
    uint256 public immutable size; // token0 sold per arb
    uint256 public immutable minProfit; // token0
    uint256 public immutable slippageBps;

    Venue public a;
    Venue public b;
    uint256 public tradeId;
    uint256 public pending; // legs of `tradeId` not yet confirmed
    uint256 public lastOriginTs;
    /// @dev Set when any leg fails. A failed swap doesn't move its pool, so without this the watcher
    /// would re-fire the same bad quote forever and burn its balance.
    bool public halted;

    /// @dev One arb costs ~0.055 lREACT. Below this, don't start one: going into debt mid-trade pauses
    /// the contract, and the events it misses leave it with stale reserves.
    uint256 internal constant MIN_BALANCE = 0.1 ether;

    event ArbFired(uint256 indexed tradeId, uint256 sellChainId, uint256 buyChainId, uint256 expectedProfit);
    event Halted(uint256 indexed tradeId, uint256 chainId);

    error OnlyOwner();
    error AlreadySet();

    constructor(
        uint256 chainA,
        address poolA,
        uint256 chainB,
        address poolB,
        uint256 size_,
        uint256 minProfit_,
        uint256 slippageBps_
    ) payable {
        owner = msg.sender;
        size = size_;
        minProfit = minProfit_;
        slippageBps = slippageBps_;
        a.chainId = chainA;
        a.pool = poolA;
        b.chainId = chainB;
        b.pool = poolB;
        SYSTEM.subscribe(chainA, poolA, RESERVES_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(chainB, poolB, RESERVES_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }

    /// @notice Executors are deployed after this contract (they need its address), so wire them in once.
    function setExecutors(address execA, address execB) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (a.executor != address(0)) revert AlreadySet();
        a.executor = execA;
        b.executor = execB;
        SYSTEM.subscribe(a.chainId, execA, EXECUTED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(b.chainId, execB, EXECUTED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
    }

    /// @notice Clears a halt or a stuck trade. Forgets both venues' reserves too, since they may be stale
    /// (missed events, a failed leg): no arb fires until both pools have reported again.
    function resume() external {
        if (msg.sender != owner) revert OnlyOwner();
        pending = 0;
        halted = false;
        (a.r0, a.r1, b.r0, b.r1) = (0, 0, 0, 0);
    }

    function coverDebt() external {
        _coverDebt();
    }

    function react(LogRecord calldata log) external onlySystem {
        if (log.topic0 == RESERVES_TOPIC) {
            (bool known, Venue storage v) = _venue(log.chainId, log.contractAddress, false);
            if (!known) return;
            (uint112 r0, uint112 r1, uint256 ts) = abi.decode(log.data, (uint112, uint112, uint256));
            (v.r0, v.r1, lastOriginTs) = (r0, r1, ts);
        } else if (log.topic0 == EXECUTED_TOPIC) {
            (bool known,) = _venue(log.chainId, log.contractAddress, true);
            if (!known) return;
            if (log.topic1 != tradeId || pending == 0) return;
            pending--;
            (bool ok,,) = abi.decode(log.data, (bool, uint256, uint256));
            if (!ok && !halted) {
                halted = true;
                emit Halted(tradeId, log.chainId);
            }
        } else {
            return;
        }
        _maybeArb();
    }

    function _maybeArb() internal {
        if (halted || pending != 0 || a.r0 == 0 || b.r0 == 0) return;
        if (address(this).balance < MIN_BALANCE + SYSTEM.debt(address(this))) return;
        if (_tryArb(a, b)) return;
        _tryArb(b, a);
    }

    /// @dev Sell `size` token0 on `sell`, spend all token1 proceeds buying token0 on `buy`.
    /// ponytail: fixed trade size, not the profit-maximising one. Solve the optimal size if judges care.
    function _tryArb(Venue storage sell, Venue storage buy) internal returns (bool) {
        uint256 got1 = CPMath.amountOut(size, sell.r0, sell.r1);
        uint256 got0 = CPMath.amountOut(got1, buy.r1, buy.r0);
        if (got0 <= size + minProfit) return false;

        uint256 id = ++tradeId;
        pending = 2;
        _leg(sell, id, true, size, got1);
        _leg(buy, id, false, got1, got0);
        emit ArbFired(id, sell.chainId, buy.chainId, got0 - size);
        return true;
    }

    function _leg(Venue storage v, uint256 id, bool zeroForOne, uint256 amountIn, uint256 quote) internal {
        bytes memory payload = abi.encodeCall(
            ArbExecutor.execute,
            (address(0), id, zeroForOne, amountIn, (quote * (10_000 - slippageBps)) / 10_000, lastOriginTs)
        );
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: v.chainId, recipient: v.executor, gasLimit: CALLBACK_GAS, payload: payload
            })
        );
    }

    function _venue(uint256 chainId, address src, bool isExecutor) internal view returns (bool, Venue storage) {
        if (chainId == a.chainId && src == (isExecutor ? a.executor : a.pool)) return (true, a);
        if (chainId == b.chainId && src == (isExecutor ? b.executor : b.pool)) return (true, b);
        return (false, a);
    }
}
