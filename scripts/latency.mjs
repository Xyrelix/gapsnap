// GapSnap latency logger: wall-clock (ms) timeline of every arb across all three chains.
//
//   node --env-file=.env scripts/latency.mjs                 # just watch
//   node --env-file=.env scripts/latency.mjs --whale 500     # also buy 500 tUSD of GAP on Base to open a gap
//   node scripts/latency.mjs --selftest
//
// Times are when this script first *saw* each event, polling every POLL_MS on every chain.
// ponytail: polling, not websockets. Adds up to POLL_MS of jitter per event; use WS endpoints if that matters.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const POLL_MS = 250;
const TOPIC = {
  reserves: "0x81e52deb870b1693d52ca29d322ac3250e0474c5ec444dc50d91f46c8fa57b32",
  executed: "0x068b8b0118e8f5bbfd65cc5a00f677031f0e998fa52a199caddef2aba799480a",
  arbFired: "0xe6bc49bb0b71fc386f88d934976204ccbb0f12e6e126c6625d148f7263d69a40",
  halted: "0x6ee7a80c9b76876b78d2eb80b2f424ff294fff0ab616a5491216516c51fc94f8",
};
const CHAIN_NAME = { 84532: "base", 1301: "unichain" };

/** Links raw events into trades. Pure: feed it (chain, topic, tradeId, t) and read .trades. */
export class Tracker {
  trades = new Map();
  lastTrigger = null; // most recent event that could have (re-)armed the watcher
  lastEventAt = 0;

  on(chain, topic, id, t, extra = {}) {
    this.lastEventAt = t;
    if (topic === TOPIC.arbFired) {
      const origin = this.lastTrigger ?? { chain: "?", t };
      this.trades.set(id, { id, origin, fired: t, legs: {}, ...extra });
      return { kind: "fired", trade: this.trades.get(id), ms: t - origin.t };
    }
    const trigger = { chain, t };
    let out = { kind: "reserves", chain };
    if (topic === TOPIC.executed && this.trades.has(id)) {
      const tr = this.trades.get(id);
      tr.legs[chain] = t;
      if (!extra.ok) tr.failed = true;
      out = { kind: "leg", trade: tr, chain, ms: t - tr.origin.t, done: Object.keys(tr.legs).length === 2 && !tr.failed };
    }
    this.lastTrigger = trigger;
    return out;
  }

  summary() {
    return [...this.trades.values()].map((tr) => ({
      trade: Number(tr.id),
      origin: tr.origin.chain,
      toArbFiredMs: tr.fired - tr.origin.t,
      baseLegMs: tr.legs.base != null ? tr.legs.base - tr.origin.t : null,
      unichainLegMs: tr.legs.unichain != null ? tr.legs.unichain - tr.origin.t : null,
      endToEndMs: Object.keys(tr.legs).length === 2 && !tr.failed ? Math.max(...Object.values(tr.legs)) - tr.origin.t : null,
      failed: !!tr.failed,
      profit: tr.profit,
    }));
  }
}

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function watch(name, url, addresses, onLog) {
  let from = BigInt(await rpc(url, "eth_blockNumber", [])) + 1n;
  const seen = new Set();
  for (;;) {
    try {
      const head = BigInt(await rpc(url, "eth_blockNumber", []));
      if (head >= from) {
        const to = head - from > 400n ? from + 400n : head; // public RPCs cap log ranges
        // Re-scan the last few blocks every time: load-balanced RPCs can answer from a lagging node
        // and return an empty range that later fills in. Dedupe by tx + log index.
        const scanFrom = from > 5n ? from - 5n : 0n;
        const logs = await rpc(url, "eth_getLogs", [
          { fromBlock: "0x" + scanFrom.toString(16), toBlock: "0x" + to.toString(16), address: addresses },
        ]);
        const t = Date.now();
        for (const l of logs) {
          const key = l.transactionHash + l.logIndex;
          if (!seen.has(key)) (seen.add(key), onLog(name, l, t));
        }
        from = to + 1n;
      }
    } catch (e) {
      console.error(`  [${name}] rpc error: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

function whale(amountTusd) {
  const { BASE_SEPOLIA_RPC: rpcUrl, POOL_B: pool, PRIVATE_KEY: key } = process.env;
  const cast = (...a) => execFileSync("cast", a, { encoding: "utf8" }).trim();
  const me = cast("wallet", "address", key);
  const t1 = cast("call", pool, "token1()(address)", "--rpc-url", rpcUrl);
  const amt = `${amountTusd}ether`;
  cast("send", t1, "mint(address,uint256)", me, amt, "--rpc-url", rpcUrl, "--private-key", key);
  cast("send", t1, "approve(address,uint256)", pool, amt, "--rpc-url", rpcUrl, "--private-key", key);
  console.log(`whale: buying GAP with ${amountTusd} tUSD on Base Sepolia...`);
  cast("send", pool, "swap(bool,uint256,uint256,address)", "false", amt, "0", me, "--rpc-url", rpcUrl, "--private-key", key);
}

const fmt = (ms) => (ms == null ? "    -" : `${ms}`.padStart(5) + " ms");

async function main() {
  const args = process.argv.slice(2);
  const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const idleSec = Number(opt("--idle", 45));
  const env = process.env;
  for (const k of ["BASE_SEPOLIA_RPC", "UNICHAIN_SEPOLIA_RPC", "LASNA_RPC", "POOL_A", "POOL_B", "EXEC_A", "EXEC_B", "WATCHER"])
    if (!env[k]) throw new Error(`missing ${k}: run with --env-file=.env`);

  const tr = new Tracker();
  const start = Date.now();
  const onLog = (chain, l, t) => {
    const topic = l.topics[0];
    const id = l.topics[1] ? BigInt(l.topics[1]) : null;
    const words = (l.data.slice(2).match(/.{64}/g) ?? []).map((w) => BigInt("0x" + w));
    if (topic === TOPIC.halted) {
      console.log(`  lasna    HALTED after trade #${id}: a leg failed. Fix the cause, then call resume() on the watcher.`);
      return;
    }
    const extra = topic === TOPIC.arbFired ? { profit: Number(words[2]) / 1e18 } : { ok: words[0] === 1n };
    const r = tr.on(chain, topic, id, t, extra);
    const clock = `+${((t - start) / 1000).toFixed(2)}s`.padStart(8);
    if (r.kind === "reserves") console.log(`${clock}  ${chain.padEnd(8)} price moved`);
    if (r.kind === "fired")
      console.log(`${clock}  lasna    ArbFired #${id}  sell ${CHAIN_NAME[words[0]]}, buy ${CHAIN_NAME[words[1]]}, +${extra.profit.toFixed(2)} GAP   ${fmt(r.ms)} after trigger (${r.trade.origin.chain})`);
    if (r.kind === "leg")
      console.log(`${clock}  ${chain.padEnd(8)} leg #${id} ${words[0] ? "ok" : "FAILED"}   ${fmt(r.ms)} after trigger${r.done ? "   <- round trip complete" : ""}`);
  };

  console.log(`watching base, unichain, lasna every ${POLL_MS} ms (stops after ${idleSec}s idle once a trade completes)\n`);
  watch("base", env.BASE_SEPOLIA_RPC, [env.POOL_B, env.EXEC_B], onLog);
  watch("unichain", env.UNICHAIN_SEPOLIA_RPC, [env.POOL_A, env.EXEC_A], onLog);
  watch("lasna", env.LASNA_RPC, [env.WATCHER], onLog);

  if (opt("--whale")) {
    await new Promise((r) => setTimeout(r, 3000)); // let watchers grab their start blocks
    whale(opt("--whale"));
  }

  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    if (tr.trades.size && Date.now() - tr.lastEventAt > idleSec * 1000) break;
  }

  const rows = tr.summary();
  console.log("\n trade  origin    ->ArbFired   base leg   unichain leg   end-to-end");
  for (const r of rows)
    console.log(`   #${String(r.trade).padEnd(3)} ${r.origin.padEnd(9)} ${fmt(r.toArbFiredMs)}   ${fmt(r.baseLegMs)}   ${fmt(r.unichainLegMs)}     ${fmt(r.endToEndMs)}`);
  const e2e = rows.map((r) => r.endToEndMs).filter((x) => x != null).sort((a, b) => a - b);
  if (e2e.length) console.log(`\n end-to-end: median ${e2e[Math.floor(e2e.length / 2)]} ms, min ${e2e[0]} ms, max ${e2e.at(-1)} ms over ${e2e.length} trades`);

  mkdirSync("latency", { recursive: true });
  const file = `latency/run-${new Date(start).toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify({ pollMs: POLL_MS, startedAt: new Date(start).toISOString(), trades: rows }, null, 2));
  console.log(` saved ${file}`);
  process.exit(0);
}

function selftest() {
  const assert = (c, m) => { if (!c) throw new Error("selftest: " + m); };
  const t = new Tracker();
  t.on("base", TOPIC.reserves, null, 1000);
  const f = t.on("lasna", TOPIC.arbFired, 1n, 1600, { profit: 20 });
  assert(f.ms === 600 && f.trade.origin.chain === "base", "ArbFired timed from the triggering event");
  const ok = { ok: true };
  assert(!t.on("base", TOPIC.executed, 1n, 2100, ok).done, "one leg is not a round trip");
  assert(t.on("unichain", TOPIC.executed, 1n, 2900, ok).done, "second leg completes it");
  t.on("lasna", TOPIC.arbFired, 2n, 3300); // re-armed by the last Executed
  assert(t.trades.get(2n).origin.t === 2900, "re-arm is timed from the last leg");
  t.on("base", TOPIC.executed, 99n, 4000, ok); // unknown trade: ignored, no crash
  t.on("base", TOPIC.executed, 2n, 4100, ok);
  assert(!t.on("unichain", TOPIC.executed, 2n, 4200, { ok: false }).done, "a failed leg is not a completed round trip");
  const [s, s2] = t.summary();
  assert(s.endToEndMs === 1900 && s.baseLegMs === 1100 && s.unichainLegMs === 1900 && !s.failed, "summary maths");
  assert(s2.failed && s2.endToEndMs === null, "failed trade has no end-to-end latency");
  console.log("selftest ok");
}

if (process.argv.includes("--selftest")) selftest();
else main().catch((e) => { console.error(e.message); process.exit(1); });
