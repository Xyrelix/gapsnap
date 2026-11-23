// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {AbstractCallback} from "reactive-lib/base/AbstractCallback.sol";
import {IPayable} from "reactive-lib/interfaces/IPayable.sol";
import {MiniPool} from "./MiniPool.sol";

/// @notice Destination-side leg. Holds inventory of both tokens and swaps when GapWatcher says so.
/// Fund it with native ETH: the callback proxy pulls fees from this balance via pay().
contract ArbExecutor is AbstractCallback {
    MiniPool public immutable pool;
    address public immutable owner;

    /// @dev GapWatcher subscribes to this to clear its in-flight flag. Emitted on success AND failure,
    /// otherwise a failed leg would leave the watcher stuck.
    event Executed(uint256 indexed tradeId, bool ok, uint256 amountOut, uint256 latencySec);

    constructor(IPayable callbackProxy, address watcher, MiniPool pool_) payable AbstractCallback(callbackProxy, watcher) {
        pool = pool_;
        owner = msg.sender;
        pool_.token0().approve(address(pool_), type(uint256).max);
        pool_.token1().approve(address(pool_), type(uint256).max);
    }

    /// @param rvm Overwritten by Reactive with the watcher's address; checked by onlyCallbackSender.
    /// @param originTs Timestamp from the origin pool's Reserves event.
    function execute(address rvm, uint256 tradeId, bool zeroForOne, uint256 amountIn, uint256 minOut, uint256 originTs)
        external
        onlyServiceProvider
        onlyCallbackSender(rvm)
    {
        uint256 latency = block.timestamp > originTs ? block.timestamp - originTs : 0;
        try pool.swap(zeroForOne, amountIn, minOut, address(this)) returns (uint256 out) {
            emit Executed(tradeId, true, out, latency);
        } catch {
            emit Executed(tradeId, false, 0, latency);
        }
    }

    /// @notice Pays any outstanding callback debt from this contract's balance.
    function coverDebt() external {
        _coverDebt();
    }
}
