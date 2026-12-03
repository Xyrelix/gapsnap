![GapSnap](assets/banner.png)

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
| `GapWatcher` | Lasna | Subscribes to both pools and both executors. Quotes the round trip and fires two callbacks. Never more than one arb in flight. Halts if any leg fails. |

### Safety rails

The first live deployment (v1, below) showed what goes wrong in practice, so `GapWatcher` now has three guards:

- **Circuit breaker.** If any leg reports `ok = false`, the watcher halts and emits `Halted`. A failed swap doesn't move its pool, so without this the watcher would re-fire the same bad quote forever. v1 did exactly that and burned 0.69 lREACT.
- **Fresh prices after recovery.** `resume()` (owner only) clears the halt and forgets both venues' reserves, so nothing fires until both pools have reported again. That covers events missed while the contract was paused.
- **Balance guard.** No arb starts unless the watcher holds at least 0.1 lREACT plus any outstanding debt. A contract in debt is paused by Reactive and misses events, which is how v1's reserves went stale in the first place.

## Live deployment (testnet, v2)

| Contract | Chain | Address |
|---|---|---|
| `GapWatcher` | Reactive Lasna (5318007) | `0xb8D38D43CBcb3F901B04b9E7481f52c41A8bc4A3` |
| `MiniPool` A | Unichain Sepolia (1301) | `0xDa9187C446f0579045179B46C19969C116Af5505` |
| `MiniPool` B | Base Sepolia (84532) | `0x14ce2789c5D8B15d19FF2bE26028D29e2e685A94` |
| `ArbExecutor` A | Unichain Sepolia | `0x82722217F12595CFc420357cB61A6269faCb4caA` |
| `ArbExecutor` B | Base Sepolia | `0x19Ca25e2632ee2e30CA27Bea71d9bea5A331A1a3` |

### v2 run: 500 tUSD whale, four arbs, timed in milliseconds

Both pools started at 1:1, so the watcher held fire. Then `latency.mjs --whale 500` bought GAP on Base Sepolia. The watcher fired four arbs back to back and **all 8 legs succeeded, for +10.13 GAP**. It stopped by itself once the next round trip would have earned less than `MIN_PROFIT`, and ended idle (not halted, no debt). Again, every quoted profit matched what executed on-chain to the wei.

| # | `ArbFired` (Lasna) | Sell 50 GAP (Base Sepolia) | Buy back GAP (Unichain Sepolia) | Profit (GAP) | Lasna reacts | Base leg | Unichain leg |
|---|---|---|---|---|---|---|---|
| 1 | [`0x43ad…df9e`](https://lasna.reactscan.net/tx/0x43ad0d3fa7b3897ec7af180ad5ff6be5f302f91afd4998c2bc3a2119cf20df9e) | [`0x10ab…fe7b`](https://sepolia.basescan.org/tx/0x10abfc4c01449d3070c52f33165ce48bf59cf5b99f1b6852e8e06f5ff84bfe7b) | [`0xf414…71cf`](https://sepolia.uniscan.xyz/tx/0xf414c4a7bf8ac788093690d0888f5a0754e6bd430ffcfb11eae46886a35c71cf) | 4.21 | 315 ms | 654 ms | 2068 ms |
| 2 | [`0x69cb…02cb`](https://lasna.reactscan.net/tx/0x69cb89a8d0d394edc7262777ea37d73f6eec96efca7c210d434b86609caf02cb) | [`0x4602…21b4`](https://sepolia.basescan.org/tx/0x46025bc842abf3ea13ee0c011a8d5723faa84faa5a51748218df02bde2d421b4) | [`0xaff4…f6f6`](https://sepolia.uniscan.xyz/tx/0xaff41fc5adba35e72c59e654cfb00cea280d5a04e824ad524079bf7eb667f6f6) | 3.07 | 86 ms | 514 ms | 1869 ms |
| 3 | [`0x8fb4…ea3d`](https://lasna.reactscan.net/tx/0x8fb40d41d4ef4b3176599cd73c0028fb995d4f0668488ceb26a4201d8d2aea3d) | [`0x91fe…fcef`](https://sepolia.basescan.org/tx/0x91fea2b6874c76393ef376d0c68c3fda79600c95223320ff4eb5afa61df9fcef) | [`0x48a5…2e28`](https://sepolia.uniscan.xyz/tx/0x48a53f4ddf61967e53aa4b5ccd1e211a7230afaa9c59fd9e49291019163e2e28) | 1.96 | 145 ms | 634 ms | 2352 ms |
| 4 | [`0xe404…5f30`](https://lasna.reactscan.net/tx/0xe404acfd3a2fbf4d53c80760498a6b5ed6d184b22ffaa05bbcafd392bd995f30) | [`0xe8e7…b27a`](https://sepolia.basescan.org/tx/0xe8e7e05738b3a53846eb8b07b3162c64b5a0cef9ee11c4da589cb8c510cbb27a) | [`0x020e…e811`](https://sepolia.uniscan.xyz/tx/0x020e0188fb1c75a1b8185e5d25d2a44c7b3a1228b07cff48762ca5c65dbce811) | 0.89 | 750 ms | 1252 ms | 3675 ms |

All times are measured from the price move that triggered the trade, as seen by the [latency logger](#latency-logger). **Median from price move to both legs done: 2.35 s.** Lasna reacts within a few hundred milliseconds and the Base leg lands in under a second. The Unichain times are inflated by its public RPC: during this run the watcher had already fired #4 before the logger saw #3's Unichain leg.

## Earlier run (v1): one whale swap, nine arbs

v1 contracts: watcher `0xaCd69B64BCa3dfca0d1F22Dd838D1AB4D1F51f6e` on Lasna; pool `0x97B660f2cA94d8C5F4DB59c4FCeAdb8Af2505a38` and executor `0xcd94F15446bAef80CCeeE8f92A3C10EcE71beE6a` on both origin chains. They're retired: v1 has no safety rails.

A single 2,000 tUSD buy on Base Sepolia pushed GAP to about 1.44 tUSD there, against 1.00 on Unichain. The watcher fired, re-armed after each confirmed round trip, and closed the gap in **9 back-to-back arbs**. All 18 legs succeeded, for a total of **+125.6 GAP** in profit. Every trade's quoted profit on Lasna matched what executed on-chain to the wei.

| # | `ArbFired` (Lasna) | Sell 50 GAP (Base Sepolia) | Buy back GAP (Unichain Sepolia) | Profit (GAP) | Latency (Base / Unichain) |
|---|---|---|---|---|---|
| 1 | [`0xbf42…cec1`](https://lasna.reactscan.net/tx/0xbf42cbb2c863bfe7f84b77dc50dbeac13334c2763be269d75a7624f2e3f2cec1) | [`0xe6cb…1eac`](https://sepolia.basescan.org/tx/0xe6cbc4dfe23d67e1350b8aa02bd6e6330ef88113213e2a85db6aca122aab1eac) | [`0xd772…5612`](https://sepolia.uniscan.xyz/tx/0xd772384c643ffd31071c62d5bcad4ac4e5f422ca693a4df7e2fec9dec9605612) | 20.59 | 1 s / 2 s |
| 2 | [`0x0a31…bd86`](https://lasna.reactscan.net/tx/0x0a31b3575090fb3e300a808dedc9e8e1cb0d15ff2bde7415332c488b4740bd86) | [`0x60d8…3a5a`](https://sepolia.basescan.org/tx/0x60d82518e8ae847e9d82466e6d74f570bc63f46cdb50f580114ec74019c93a5a) | [`0x9e31…ec26`](https://sepolia.uniscan.xyz/tx/0x9e319746990da4ee14853d259e505880e8aa175481c70609d6fa9886f8edec26) | 18.78 | 1 s / 2 s |
| 3 | [`0xcab8…829f`](https://lasna.reactscan.net/tx/0xcab8cfba16dd6094c17a9df837a914148f83507ec8dc7f51aa37f5374d70829f) | [`0xbbd7…9c99`](https://sepolia.basescan.org/tx/0xbbd7bc62546dbafaf976bfae500dc7be3eca1acf7245893e8c14c01966599c99) | [`0xc277…55f2`](https://sepolia.uniscan.xyz/tx/0xc2773802b11707df7ce0fee2d6c4a299ecfb2a84ab8885a868dac711338b55f2) | 17.04 | 1 s / 2 s |
| 4 | [`0xe910…9593`](https://lasna.reactscan.net/tx/0xe91098541a9a3c87674998d1f25ce60a72ca961bf9df3eb2e83305bd99b29593) | [`0x8c98…61e2`](https://sepolia.basescan.org/tx/0x8c987a34274c4af79965b8f9bc24d2fb654fbabe7e1ff7b1afc8f57d5d2261e2) | [`0x07ee…e96e`](https://sepolia.uniscan.xyz/tx/0x07eea2bf5e9fabb883f556efd736c1f4ce91ee89089d208a9ceae4d8a772e96e) | 15.37 | 1 s / 2 s |
| 5 | [`0x7973…2da5`](https://lasna.reactscan.net/tx/0x79731e06f83030dcf0e0f14b271024656cf029397eee904952dfc75b807e2da5) | [`0x5b0c…d14f`](https://sepolia.basescan.org/tx/0x5b0c26982e38e00c021dc6e98f52be59cb5a60614701d34091e9e2b134e5d14f) | [`0xa1e8…c90f`](https://sepolia.uniscan.xyz/tx/0xa1e80f46ab8a9ce742ac874d30ae8c7735d96cb2c5630fa2a715457ba9d0c90f) | 13.75 | 1 s / 2 s |
| 6 | [`0x56d5…4329`](https://lasna.reactscan.net/tx/0x56d5671b977b64073d6d50bea1406ce37354dc87fd052963d23b15df02b34329) | [`0x3152…dd86`](https://sepolia.basescan.org/tx/0x3152e918bebe7a6db2ceed934a2ee4336abddaeeb09fc3239d8cb281b474dd86) | [`0x6abd…063c`](https://sepolia.uniscan.xyz/tx/0x6abd69a55d2aba081016a39c1df9aba89b1e0c3580cf25636abc6a5b39bd063c) | 12.20 | 1 s / 2 s |
| 7 | [`0x097f…65bf`](https://lasna.reactscan.net/tx/0x097f918b165e36efd0632e185a5f340a16475b2fbf4c6b20391b4b47f4cb65bf) | [`0x6051…52f3`](https://sepolia.basescan.org/tx/0x60512c31f7e92dab20c2866459a06c58e02e15cf22eb26dfe07b83a5c0b152f3) | [`0x4533…f1a3`](https://sepolia.uniscan.xyz/tx/0x45338f9debabff41ed6ddac27600fff64e32f7fca4dff7c4ef5cfdb27cbef1a3) | 10.70 | 1 s / 2 s |
| 8 | [`0xb2af…bcd2`](https://lasna.reactscan.net/tx/0xb2af3fdc882b8841a09db08856f1fac610028a0154fc30f5ec9aae92dc8ebcd2) | [`0xff08…2148`](https://sepolia.basescan.org/tx/0xff08961de1a88175db0323ea835fc091c1146af7e9b84cf1e5f3b9b7ad382148) | [`0x0948…94df`](https://sepolia.uniscan.xyz/tx/0x0948876e220dd9708a0b451d7b632d89372f75720d5ffd06cfd87ca7d6ca94df) | 9.26 | 1 s / 2 s |
| 9 | [`0x58b2…c212`](https://lasna.reactscan.net/tx/0x58b24b2465a287d7526ad04c6998a2ead1c600fe89ceeb6e0b421d39d3d8c212) | [`0xf4a8…b7b4`](https://sepolia.basescan.org/tx/0xf4a8618d601ba6000f455cba678b49a28aeb0226e82b620fc68042ab1324b7b4) | [`0x3762…9f96`](https://sepolia.uniscan.xyz/tx/0x3762af91227d0c1c4d507d174a9b6b7c7f3a5189f4b8bd66743273a4f1929f96) | 7.86 | 1 s / 2 s |

Latency here is `block.timestamp` of the callback minus the timestamp of the `Reserves` event that triggered it, measured on-chain by `ArbExecutor`. Block timestamps have 1-second resolution, so these are upper bounds.

The v1 watcher ran out of lREACT on trade 9 and missed one event while paused, which left its copy of the Unichain prices a trade behind. On the next run, every Unichain leg failed its slippage check and the Base executor ran out of GAP, but v1 kept re-firing. That's what the [safety rails](#safety-rails) fix.

## Latency logger

`scripts/latency.mjs` polls all three chains every 250 ms and prints a millisecond timeline per trade: trigger, then `ArbFired` on Lasna, then each leg. It has no dependencies beyond Node 20.6 or later.

```sh
node --env-file=.env scripts/latency.mjs --whale 500   # open a gap on Base and time the arbs it causes
node --env-file=.env scripts/latency.mjs               # just watch
node scripts/latency.mjs --selftest
```

Each leg line also shows its **on-chain latency**, taken from block timestamps by `ArbExecutor`, which RPC lag can't distort. Legs that a lagging RPC delivers before their `ArbFired` are held and matched later. Each run is saved to `latency/run-<timestamp>.json`. Times are when the logger first *saw* each event, so they include up to 250 ms of polling jitter plus any lag from the RPC. Unichain Sepolia's public RPC lags noticeably, so its numbers are pessimistic.

## Test

```sh
forge test                              # 10 tests
node scripts/latency.mjs --selftest
```

The full loop runs in one EVM against a mocked system contract: reserves, then two callbacks, then the proxy delivers them, then a net token0 profit, then `Executed`, which clears the in-flight flag. Separate tests cover the circuit breaker, `resume()`, the balance guard, spoofed and stale events, and executor authorization.

## Deploy runbook

```sh
cp .env.example .env   # fill PRIVATE_KEY, RPCs
source .env
```

0. **Fund the deployer.** About 0.05 Sepolia ETH is enough for the whole thing. Most faucets want a mainnet balance; the Google Cloud Web3 faucet doesn't. Then get lREACT (1 ETH = 100 lREACT, max 5 ETH per tx) and bridge ETH to both L2s through their official L1StandardBridges:
   ```sh
   ME=$(cast wallet address $PRIVATE_KEY)
   cast send 0x9b9BB25f1A81078C544C829c5EB7822d747Cf434 "request(address)" $ME --value 0.015ether --rpc-url $SEPOLIA_RPC --private-key $PRIVATE_KEY
   cast send 0xfd0Bf71F60660E2f608ed56e1659C450eB113120 "depositETH(uint32,bytes)" 200000 0x --value 0.015ether --rpc-url $SEPOLIA_RPC --private-key $PRIVATE_KEY  # -> Base Sepolia
   cast send 0xea58fcA6849d79EAd1f26608855c2D6407d54Ce2 "depositETH(uint32,bytes)" 200000 0x --value 0.015ether --rpc-url $SEPOLIA_RPC --private-key $PRIVATE_KEY  # -> Unichain Sepolia
   ```
   Deposits land in about 1–5 minutes.
1. **Pools.** Run once per origin chain, then put the logged `POOL` into `POOL_A` (Unichain) and `POOL_B` (Base):
   ```sh
   forge script script/Deploy.s.sol:DeployVenue --rpc-url unichain_sepolia --private-key $PRIVATE_KEY --broadcast
   forge script script/Deploy.s.sol:DeployVenue --rpc-url base_sepolia --private-key $PRIVATE_KEY --broadcast
   ```
2. **Watcher** (Lasna) → `WATCHER`. Each arb costs about 0.06 lREACT and the balance guard keeps 0.1 in reserve, so 1.5 lREACT covers about 23 arbs (see [Costs](#costs)):
   ```sh
   WATCHER_FUNDING=1500000000000000000 forge script script/Deploy.s.sol:DeployWatcher --rpc-url lasna --private-key $PRIVATE_KEY --broadcast
   ```
3. **Executors** → `EXEC_A`, `EXEC_B`. 0.005 ETH each is plenty, since callbacks cost fractions of a cent in gas:
   ```sh
   export EXECUTOR_FUNDING=5000000000000000
   POOL=$POOL_A CALLBACK_PROXY=$UNICHAIN_SEPOLIA_PROXY forge script script/Deploy.s.sol:DeployExecutor --rpc-url unichain_sepolia --private-key $PRIVATE_KEY --broadcast
   POOL=$POOL_B CALLBACK_PROXY=$BASE_SEPOLIA_PROXY    forge script script/Deploy.s.sol:DeployExecutor --rpc-url base_sepolia --private-key $PRIVATE_KEY --broadcast
   ```
4. **Wire the executors in:**
   ```sh
   cast send $WATCHER "setExecutors(address,address)" $EXEC_A $EXEC_B --rpc-url $LASNA_RPC --private-key $PRIVATE_KEY
   ```
5. **Seed, then open a gap.** The pools' first `Reserves` events fire before the watcher subscribes, so the watcher starts with no prices. A tiny swap on each pool fixes that. Then a whale buys token0 on Base:
   ```sh
   ME=$(cast wallet address $PRIVATE_KEY)
   buy() { # rpc pool amount: mint tUSD, approve, buy token0
     T1=$(cast call $2 "token1()(address)" --rpc-url $1)
     cast send $T1 "mint(address,uint256)" $ME $3 --rpc-url $1 --private-key $PRIVATE_KEY
     cast send $T1 "approve(address,uint256)" $2 $3 --rpc-url $1 --private-key $PRIVATE_KEY
     cast send $2 "swap(bool,uint256,uint256,address)" false $3 0 $ME --rpc-url $1 --private-key $PRIVATE_KEY
   }
   buy $UNICHAIN_SEPOLIA_RPC $POOL_A 1ether     # seed A
   buy $BASE_SEPOLIA_RPC $POOL_B 1ether         # seed B
   ```
   Then open a gap and time it with the [latency logger](#latency-logger) (`--whale 500`), or by hand with `buy $BASE_SEPOLIA_RPC $POOL_B 500ether`. The watcher keeps re-arming until the gap is too small to be worth closing.

**Troubleshooting**
- A forge script fails while simulating on Lasna: retry with `--skip-simulation`.
- `halted()` is true: a leg failed. Common causes are an executor out of inventory, or out of ETH for callback fees. Fix the cause, then call `resume()` and seed both pools again.
- `pending` is stuck at 1 or 2: check `debt(address)` for the watcher on the system contract `0x8888…8888`. A watcher that's in debt is paused and misses events. Send it lREACT, then call `coverDebt()` and `resume()`. Do the same for an executor on its callback proxy.
- Unichain Sepolia's public RPC rejects large log ranges and can lag on nonces. Query logs in chunks of 500 blocks, and retry a `nonce too low` error.

## Costs

Measured on the live runs:

| Item | Cost |
|---|---|
| One arb on Lasna (2 `Reserves` + 2 `Executed` reactive txs, 2 callback requests) | about **0.055–0.06 lREACT** |
| One callback leg | about 0.0000009 ETH on Base Sepolia, about 0.0000002 ETH on Unichain Sepolia |
| Deploy gas per L2 (tokens, pool, executor, seed swaps) | about 0.000016 ETH on Base Sepolia, about 0.000002 ETH on Unichain Sepolia |

So the expensive part is the reactive side, not the callbacks. Budget lREACT by the number of arbs you expect.

## Known limits
- Fixed trade size (`ARB_SIZE`), not the profit-maximising size.
- No inventory rebalancing between chains. Executors drift one-sided after many arbs.
- If one leg fails, that trade is one-sided. The watcher halts instead of retrying, and an operator has to call `resume()`.
- On-chain latency has 1-second resolution (block timestamps). The logger gives milliseconds but includes polling and RPC lag.
