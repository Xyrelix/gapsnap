// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {MockToken} from "./MockToken.sol";

/// @notice Shared constant-product math so the watcher's quotes match the pool exactly.
library CPMath {
    /// @dev Uniswap V2 formula, 0.3% fee.
    function amountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) internal pure returns (uint256) {
        uint256 inWithFee = amountIn * 997;
        return (inWithFee * reserveOut) / (reserveIn * 1000 + inWithFee);
    }
}

/// @notice Bare constant-product pool for one pair. Emits Reserves (with timestamp) after every change.
/// ponytail: no LP shares, owner-only liquidity. Enough for a testnet arb demo, not a real AMM.
contract MiniPool {
    MockToken public immutable token0;
    MockToken public immutable token1;
    address public immutable owner;
    uint112 public reserve0;
    uint112 public reserve1;

    /// @dev `ts` lets the executor measure origin-to-callback latency on-chain (LogRecord has no timestamp).
    event Reserves(uint112 reserve0, uint112 reserve1, uint256 ts);

    error OnlyOwner();
    error Slippage(uint256 out, uint256 minOut);

    constructor(MockToken token0_, MockToken token1_) {
        token0 = token0_;
        token1 = token1_;
        owner = msg.sender;
    }

    function addLiquidity(uint256 amount0, uint256 amount1) external {
        if (msg.sender != owner) revert OnlyOwner();
        token0.transferFrom(msg.sender, address(this), amount0);
        token1.transferFrom(msg.sender, address(this), amount1);
        _sync();
    }

    /// @param zeroForOne true = sell token0 for token1.
    function swap(bool zeroForOne, uint256 amountIn, uint256 minOut, address to) external returns (uint256 out) {
        (MockToken tin, MockToken tout, uint256 rin, uint256 rout) =
            zeroForOne ? (token0, token1, reserve0, reserve1) : (token1, token0, reserve1, reserve0);
        out = CPMath.amountOut(amountIn, rin, rout);
        if (out < minOut) revert Slippage(out, minOut);
        tin.transferFrom(msg.sender, address(this), amountIn);
        tout.transfer(to, out);
        _sync();
    }

    function _sync() internal {
        reserve0 = uint112(token0.balanceOf(address(this)));
        reserve1 = uint112(token1.balanceOf(address(this)));
        emit Reserves(reserve0, reserve1, block.timestamp);
    }
}
