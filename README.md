# GapSnap

Cross-chain price-gap arbitrage that runs itself. Built for the Reactive Omni Buildathon, **Every Second Counts** track.

The same pair trades on Unichain Sepolia and Base Sepolia. A Reactive contract on Lasna mirrors both pools' reserves. When selling on the pricier chain and buying back on the cheaper one nets a profit, it fires **both legs in the same reactive transaction**. Each leg records its own origin-to-callback latency on-chain.

```
Unichain Sepolia  MiniPool ──Reserves──┐                         ┌──► ArbExecutor (A)  buy/sell leg
                                       ├──► GapWatcher (Lasna) ──┤
Base Sepolia      MiniPool ──Reserves──┘     quote both ways,    └──► ArbExecutor (B)  buy/sell leg
                                             fire if profit > min          │
                  ArbExecutor ──Executed──────► clears in-flight ◄──────────┘
```

| Contract | Chain | Role |
|---|---|---|
| `MiniPool` | origin ×2 | Constant-product pool (Uniswap V2 math, 0.3% fee). Emits `Reserves(r0, r1, ts)`. |
| `ArbExecutor` | origin ×2 | Callback target. Holds inventory, swaps, emits `Executed(tradeId, ok, out, latencySec)` even on failure. |
| `GapWatcher` | Lasna | Subscribes to both pools and both executors. Quotes the round trip and fires two callbacks. Never more than one arb in flight. |

## Test

```sh
forge test
```

The full loop runs in one EVM against a mocked system contract: reserves, then two callbacks, then the proxy delivers them, then a net token0 profit, then `Executed`, which clears the in-flight flag.

## Deploy runbook

```sh
cp .env.example .env   # fill PRIVATE_KEY, RPCs
source .env
```

0. **Get lREACT.** Send Sepolia ETH to the faucet (1 ETH = 100 lREACT, max 5 ETH per tx):
   ```sh
   cast send 0x9b9BB25f1A81078C544C829c5EB7822d747Cf434 "request(address)" $(cast wallet address $PRIVATE_KEY) \
     --value 0.1ether --rpc-url $SEPOLIA_RPC --private-key $PRIVATE_KEY
   ```
1. **Pools.** Run once per origin chain, then put the logged `POOL` into `POOL_A` (Unichain) and `POOL_B` (Base):
   ```sh
   forge script script/Deploy.s.sol:DeployVenue --rpc-url unichain_sepolia --private-key $PRIVATE_KEY --broadcast
   forge script script/Deploy.s.sol:DeployVenue --rpc-url base_sepolia --private-key $PRIVATE_KEY --broadcast
   ```
2. **Watcher** (Lasna) → `WATCHER`:
   ```sh
   forge script script/Deploy.s.sol:DeployWatcher --rpc-url lasna --private-key $PRIVATE_KEY --broadcast
   ```
3. **Executors** → `EXEC_A`, `EXEC_B`:
   ```sh
   POOL=$POOL_A CALLBACK_PROXY=$UNICHAIN_SEPOLIA_PROXY forge script script/Deploy.s.sol:DeployExecutor --rpc-url unichain_sepolia --private-key $PRIVATE_KEY --broadcast
   POOL=$POOL_B CALLBACK_PROXY=$BASE_SEPOLIA_PROXY    forge script script/Deploy.s.sol:DeployExecutor --rpc-url base_sepolia --private-key $PRIVATE_KEY --broadcast
   ```
4. **Wire the executors in:**
   ```sh
   cast send $WATCHER "setExecutors(address,address)" $EXEC_A $EXEC_B --rpc-url $LASNA_RPC --private-key $PRIVATE_KEY
   ```
5. **Open a gap** (a whale buys token0 on Base):
   ```sh
   T1=$(cast call $POOL_B "token1()(address)" --rpc-url $BASE_SEPOLIA_RPC)
   ME=$(cast wallet address $PRIVATE_KEY)
   cast send $T1 "mint(address,uint256)" $ME 2000ether --rpc-url $BASE_SEPOLIA_RPC --private-key $PRIVATE_KEY
   cast send $T1 "approve(address,uint256)" $POOL_B 2000ether --rpc-url $BASE_SEPOLIA_RPC --private-key $PRIVATE_KEY
   cast send $POOL_B "swap(bool,uint256,uint256,address)" false 2000ether 0 $ME --rpc-url $BASE_SEPOLIA_RPC --private-key $PRIVATE_KEY
   ```
   Then watch for `ArbFired` on https://lasna.reactscan.net and `Executed` on both origin chains.

If a forge script fails while simulating on Lasna, retry with `--skip-simulation`. If a leg never lands, check the executor's ETH balance, top it up, call `coverDebt()`, then call `reset()` on the watcher.

## Known limits
- Fixed trade size (`ARB_SIZE`), not the profit-maximising size.
- No inventory rebalancing between chains. Executors drift one-sided after many arbs.
- If one leg fails, that trade is one-sided. Both legs still report back, so the watcher never gets stuck.
- On-chain latency has 1-second resolution (block timestamps).
