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
  early = new Map(); // legs seen before their ArbFired: RPCs lag differently per chain
  maxId = 0n;
  lastTrigger = null; // most recent event that could have (re-)armed the watcher
  lastEventAt = 0;

  on(chain, topic, id, t, extra = {}) {
    this.lastEventAt = t;
    if (topic === TOPIC.arbFired) {
      const origin = this.lastTrigger ?? { chain: "?", t };
      const tr = { id, origin, fired: t, legs: {}, onchain: {}, ...extra };
      this.trades.set(id, tr);
      if (id > this.maxId) this.maxId = id;
      for (const leg of this.early.get(id) ?? []) this.#leg(tr, leg.chain, leg.t, leg.extra);
      this.early.delete(id);
      return { kind: "fired", trade: tr, ms: t - origin.t };
    }
    let out = { kind: "reserves", chain };
    if (topic === TOPIC.executed) {
      if (this.trades.has(id)) out = { kind: "leg", ...this.#leg(this.trades.get(id), chain, t, extra) };
      else if (id > this.maxId) {
        this.early.set(id, [...(this.early.get(id) ?? []), { chain, t, extra }]);
        return { kind: "early", chain }; // a leg of trade N can't be what triggered trade N
      } else out = { kind: "ignored" };
    }
    this.lastTrigger = { chain, t };
    return out;
  }

  #leg(tr, chain, t, extra) {
    tr.legs[chain] = t;
    tr.onchain[chain] = extra.latency;
    if (!extra.ok) tr.failed = true;
    return { trade: tr, chain, ms: t - tr.origin.t, done: Object.keys(tr.legs).length === 2 && !tr.failed };
  }

  summary() {
    return [...this.trades.values()].map((tr) => {
      // A leg seen before its trigger (RPC lag) has no meaningful wall-clock latency.
      const since = (x) => (x == null || x < tr.origin.t ? null : x - tr.origin.t);
      const base = since(tr.legs.base), uni = since(tr.legs.unichain);
      return {
        trade: Number(tr.id),
        origin: tr.origin.chain,
        toArbFiredMs: tr.fired - tr.origin.t,
        baseLegMs: base,
        unichainLegMs: uni,
        endToEndMs: base != null && uni != null && !tr.failed ? Math.max(base, uni) : null,
        baseOnchainSec: tr.onchain.base ?? null,
        unichainOnchainSec: tr.onchain.unichain ?? null,
        failed: !!tr.failed,
        profit: tr.profit,
      };
    });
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
  let failures = 0;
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
      failures = 0;
    } catch (e) {
      // Public RPCs fail transiently (lagging nodes, "range beyond head"). The next poll retries the
      // same range, so only say something if it keeps failing.
      if (++failures === 5) console.error(`  [${name}] rpc failing repeatedly: ${e.message}`);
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

const fmt = (ms) => (ms == null ? "      -" : `${ms}`.padStart(5) + " ms");
const sec = (s) => (s == null ? "-" : `${s}s`);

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
    const clock = `+${((t - start) / 1000).toFixed(2)}s`.padStart(8);
    if (topic === TOPIC.halted) {
      console.log(`${clock} lasna    HALTED after #${id}: a leg failed. Fix it, then resume()`);
      return;
    }
    // Lines stay under 80 columns so they read well in a default console window.
    const extra = topic === TOPIC.arbFired ? { profit: Number(words[2]) / 1e18 } : { ok: words[0] === 1n, latency: Number(words[2]) };
    const r = tr.on(chain, topic, id, t, extra);
    const status = words[0] === 1n ? "ok" : "FAILED";
    if (r.kind === "reserves") console.log(`${clock} ${chain.padEnd(8)} price moved`);
    if (r.kind === "fired")
      console.log(`${clock} lasna    ARB #${id}: sell ${CHAIN_NAME[words[0]]}, buy ${CHAIN_NAME[words[1]]}  +${extra.profit.toFixed(2)} GAP  (+${r.ms} ms)`);
    if (r.kind === "leg")
      console.log(`${clock} ${chain.padEnd(8)} leg #${id} ${status}  on-chain ${sec(extra.latency)}  (+${r.ms} ms)${r.done ? "  <- round trip done" : ""}`);
    if (r.kind === "early")
      console.log(`${clock} ${chain.padEnd(8)} leg #${id} ${status}  on-chain ${sec(extra.latency)}  (seen before its ARB: RPC lag)`);
  };

  console.log(`watching base, unichain, lasna every ${POLL_MS} ms\n`);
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
  console.log("\n trade   ->ARB     base leg  unichain leg  both done  on-chain base/uni");
  for (const r of rows)
    console.log(`  #${String(r.trade).padEnd(4)} ${fmt(r.toArbFiredMs)}  ${fmt(r.baseLegMs)}   ${fmt(r.unichainLegMs)}   ${fmt(r.endToEndMs)}   ${sec(r.baseOnchainSec)} / ${sec(r.unichainOnchainSec)}${r.failed ? "  FAILED" : ""}`);
  const e2e = rows.map((r) => r.endToEndMs).filter((x) => x != null).sort((a, b) => a - b);
  if (e2e.length) console.log(`\n both legs done: median ${e2e[Math.floor(e2e.length / 2)]} ms (min ${e2e[0]}, max ${e2e.at(-1)}) over ${e2e.length} trades`);
  const ok = rows.filter((r) => !r.failed).length;
  const profit = rows.reduce((s, r) => s + (r.failed ? 0 : r.profit ?? 0), 0);
  console.log(` ${ok}/${rows.length} trades ok, +${profit.toFixed(2)} GAP`);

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
  const ok = { ok: true, latency: 1 };
  assert(!t.on("base", TOPIC.executed, 1n, 2100, ok).done, "one leg is not a round trip");
  assert(t.on("unichain", TOPIC.executed, 1n, 2900, ok).done, "second leg completes it");
  t.on("lasna", TOPIC.arbFired, 2n, 3300); // re-armed by the last Executed
  assert(t.trades.get(2n).origin.t === 2900, "re-arm is timed from the last leg");
  t.on("base", TOPIC.executed, 99n, 4000, ok); // unknown trade: ignored, no crash
  t.on("base", TOPIC.executed, 2n, 4100, ok);
  assert(!t.on("unichain", TOPIC.executed, 2n, 4200, { ok: false }).done, "a failed leg is not a completed round trip");
  const [s, s2] = t.summary();
  assert(s.endToEndMs === 1900 && s.baseLegMs === 1100 && s.unichainLegMs === 1900 && !s.failed, "summary maths");
  assert(s.baseOnchainSec === 1, "on-chain latency carried through");
  assert(s2.failed && s2.endToEndMs === null, "failed trade has no end-to-end latency");

  // The live bug: Base's RPC lagged, so trade 3's Base leg showed up before Lasna's ArbFired #3.
  const u = new Tracker();
  u.on("base", TOPIC.reserves, null, 1000);
  assert(u.on("base", TOPIC.executed, 3n, 1100, ok).kind === "early", "leg before its ArbFired is held");
  u.on("lasna", TOPIC.arbFired, 3n, 1200);
  assert(u.on("unichain", TOPIC.executed, 3n, 2000, ok).done, "held leg counts once ArbFired arrives");
  assert(u.summary()[0].baseLegMs === 100 && u.summary()[0].baseOnchainSec === 1, "held leg timed from the real trigger");
  assert(u.on("base", TOPIC.executed, 2n, 2100, ok).kind === "ignored", "legs of older unknown trades are ignored");
  console.log("selftest ok");
}

if (process.argv.includes("--selftest")) selftest();
else main().catch((e) => { console.error(e.message); process.exit(1); });
