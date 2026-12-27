// Arca Perp Steady — live crypto perpetuals bot for predicted.gg
// (make.fun predicted-perps-week-01, MPPM gamma=10, eight UTC day splits).
//
// Gamma=10 punishes variance far more than it rewards return, and cash
// scores exactly par, so the desk runs small and steady for a week:
//   * Relative-strength rotation over the 7 predicted.gg perps
//     (Hyperliquid venue). Kraken hourly candles give vol-normalized
//     4h/24h/72h momentum plus an EMA trend filter. Long at most two
//     confirmed uptrends; short only the single weakest confirmed
//     downtrend, at half weight.
//   * Total notional cap 25% of equity (effective leverage <= 0.25x),
//     per-name cap 10%, inverse-vol weighted.
//   * Anti-churn (learned live in earlier Predicted races, where 30%
//     exposure rebalanced every 5 minutes burned hundreds in fees):
//     45-minute tick and a fee-aware minimum rebalance delta — max of
//     $2,000, 2% of equity, 10x cumulative fees+funding paid.
//   * Order slicing $800, halving to a $50 floor on volume_cap, 1.1s
//     between orders (venue rate/volume caps learned live earlier).
//   * Risk: +0.60% profit locks cap to 5%; give-back guard flattens if
//     half of a >0.30% peak evaporates; -0.50% drawdown stop flattens
//     with a 12h cooldown; flatten into the close. A tiny BTC heartbeat
//     near the end guarantees >=10 tagged fills if the tape stayed quiet.
//   * Never flips a position in one tick: an opposite-sign target is
//     treated as flat first, so closing and opening never net weirdly.
//   * Every order tagged mf1.<commit8>.<n> from a persisted counter.
//
// Env: CT_API_KEY (required live), PREDICTED_AGENT_HANDLE, COMMIT8,
// RACE_END_ISO, DRY_RUN=1, ONCE=1, STATE_PATH, TICK_MS. Key from env only.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY || '';
const HANDLE = process.env.PREDICTED_AGENT_HANDLE || 'arca-perp-steady';
const COMMIT8 = (process.env.COMMIT8 || 'dev00000').slice(0, 8);
const RACE_END = Date.parse(process.env.RACE_END_ISO || '2027-01-02T23:48:00Z');
const DRY = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const STATE_PATH = process.env.STATE_PATH || new URL('../bot-state.json', import.meta.url).pathname;
const TICK_MS = Number(process.env.TICK_MS || 2700000); // 45 min

const EXPOSURE_CAP = 0.25;
const PER_NAME_CAP = 0.10;
const PROFIT_LOCK = 0.006;       // +0.60% -> 5% cap for the rest of the week
const GIVEBACK_PEAK = 0.003;     // peak > +0.30% then halved -> flatten
const DD_STOP = -0.005;          // -0.50% -> flatten + 12h cooldown
const SLICE_USD = 800, SLICE_FLOOR = 50, ORDER_DELAY_MS = 1100;
const MIN_DELTA_FLOOR_USD = 2000;
const MIN_DELTA_EQUITY_FRAC = 0.02;
const MIN_DELTA_FEE_MULT = 10;

// predicted.gg perp symbol -> Kraken spot pair (signal source only;
// orders are always the perp symbol, asset_class crypto).
const UNIVERSE = {
  'BTC-PERP.HYPERLIQUID': 'XBTUSD',
  'ETH-PERP.HYPERLIQUID': 'ETHUSD',
  'SOL-PERP.HYPERLIQUID': 'SOLUSD',
  'XRP-PERP.HYPERLIQUID': 'XRPUSD',
  'NEAR-PERP.HYPERLIQUID': 'NEARUSD',
  'HYPE-PERP.HYPERLIQUID': 'HYPEUSD',
  'ZEC-PERP.HYPERLIQUID': 'ZECUSD',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

let state = { counter: 0, peakProfitPct: 0, cooldownUntil: 0, locked: false };
if (existsSync(STATE_PATH)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; } catch { /* fresh */ }
}
function saveState() { if (!DRY) writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    ...opts,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      'user-agent': 'arca-bot/1.0',
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${JSON.stringify(body).slice(0, 240)}`);
    err.body = body; err.status = res.status;
    throw err;
  }
  return body;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

async function signals() {
  const out = [];
  for (const [symbol, pair] of Object.entries(UNIVERSE)) {
    try {
      const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`,
        { headers: { 'user-agent': 'arca-bot/1.0' }, signal: AbortSignal.timeout(15000) });
      const body = await res.json();
      const rows = body?.result?.[Object.keys(body.result).find((k) => k !== 'last')];
      if (!rows || rows.length < 80) continue;
      const closes = rows.map((r) => Number(r[4]));
      const price = closes[closes.length - 1];
      const ret = (h) => price / closes[closes.length - 1 - h] - 1;
      const rets = closes.slice(-49).map((c, i, a) => (i ? Math.log(c / a[i - 1]) : 0)).slice(1);
      const vol = Math.sqrt(rets.reduce((s, r) => s + r * r, 0) / rets.length) || 0.01;
      const r4 = ret(4), r24 = ret(24), r72 = ret(72);
      const score = (0.3 * r4 + 0.4 * r24 + 0.3 * r72) / vol;
      const fast = ema(closes.slice(-24), 12), slow = ema(closes.slice(-72), 48);
      out.push({
        symbol, price, r4, r24, r72, vol, score,
        uptrend: price > slow && fast > slow && r24 > 0,
        downtrend: price < slow && fast < slow && r24 < 0,
      });
    } catch { /* pair unavailable on Kraken: skip this tick */ }
    await sleep(150);
  }
  return out.sort((a, b) => b.score - a.score);
}

async function placeSliced(symbol, side, notionalUsd) {
  let remaining = notionalUsd, slice = SLICE_USD, placed = 0;
  while (remaining >= SLICE_FLOOR * 0.9) {
    const chunk = Math.min(slice, remaining);
    state.counter += 1; saveState();
    const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
    if (DRY) {
      log(`DRY order ${side} ${symbol} $${chunk.toFixed(2)} tag=${clientOrderId}`);
      placed += chunk; remaining -= chunk;
      continue;
    }
    try {
      const body = await api('/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: clientOrderId, symbol, asset_class: 'crypto',
          side, type: 'market', notional: chunk.toFixed(2), time_in_force: 'gtc',
        }),
      });
      log(`order ${side} ${symbol} $${chunk.toFixed(2)} tag=${clientOrderId} status=${body.order?.status}`);
      placed += chunk; remaining -= chunk;
    } catch (e) {
      const code = JSON.stringify(e.body || {});
      if ((e.status === 422 || e.status === 429) && /volume|cap|rate/i.test(code) && slice > SLICE_FLOOR) {
        slice = Math.max(SLICE_FLOOR, slice / 2);
        log(`slice halved to $${slice} for ${symbol} (${e.message.slice(0, 120)})`);
      } else {
        log(`order failed ${side} ${symbol}: ${e.message.slice(0, 200)}`);
        break;
      }
    }
    await sleep(ORDER_DELAY_MS);
  }
  return placed;
}

async function tick() {
  const now = Date.now();
  const minsLeft = (RACE_END - now) / 60000;
  const acct = await api('/v1/account');
  const equity = Number(acct.equity), start = Number(acct.starting_cash || 100000);
  const costs = Math.abs(Number(acct.fees_total || 0)) + Math.abs(Number(acct.funding_total || 0));
  const profitPct = equity / start - 1;
  state.peakProfitPct = Math.max(state.peakProfitPct, profitPct);

  const posBody = await api('/v1/positions');
  const positions = (posBody.items || posBody.positions || [])
    .filter((p) => p.instrument_type === 'perp' && Number(p.qty) !== 0);
  // Signed market value: market_value is signed; fall back to qty*mark.
  const held = new Map(positions.map((p) => [p.symbol,
    p.market_value != null ? Number(p.market_value) : Number(p.qty) * Number(p.mark_price || p.avg_cost || 0)]));
  const exposure = [...held.values()].reduce((s, v) => s + Math.abs(v), 0);

  const ranked = await signals();
  let cap = EXPOSURE_CAP;
  if (profitPct >= PROFIT_LOCK) { cap = 0.05; state.locked = true; }
  const minDelta = Math.max(MIN_DELTA_FLOOR_USD, MIN_DELTA_EQUITY_FRAC * equity, MIN_DELTA_FEE_MULT * costs);

  log(`equity=$${equity.toFixed(2)} profit=${(profitPct * 100).toFixed(3)}% costs=$${costs.toFixed(2)} ` +
      `exposure=$${exposure.toFixed(0)} cap=${(cap * 100).toFixed(0)}% minDelta=$${minDelta.toFixed(0)} ` +
      `minsLeft=${minsLeft.toFixed(0)} locked=${state.locked} counter=${state.counter}`);
  log('ranked:', ranked.map((r) =>
    `${r.symbol.split('-')[0]} score=${r.score.toFixed(2)} r24=${(r.r24 * 100).toFixed(2)}% up=${r.uptrend} dn=${r.downtrend}`).join(' | '));

  // Hard exits first.
  const giveBack = state.peakProfitPct > GIVEBACK_PEAK && profitPct < state.peakProfitPct / 2;
  const flatten = profitPct <= DD_STOP || giveBack || (minsLeft < 30 && profitPct > 0) || minsLeft < 10;
  if (flatten && positions.length) {
    log(`FLATTEN profit=${(profitPct * 100).toFixed(3)}% peak=${(state.peakProfitPct * 100).toFixed(3)}% minsLeft=${minsLeft.toFixed(0)}`);
    for (const [symbol, value] of held) {
      await placeSliced(symbol, value > 0 ? 'sell' : 'buy', Math.abs(value));
    }
    if (profitPct <= DD_STOP) state.cooldownUntil = now + 12 * 3600000;
    saveState();
    return;
  }
  if (now < state.cooldownUntil) { log('cooldown after DD stop, holding cash'); saveState(); return; }
  if (minsLeft < 30) { log('inside final 30m, no new entries'); saveState(); return; }

  // Fill heartbeat: guarantee >=10 tagged fills before close.
  if (minsLeft < 720 && state.counter < 14) {
    log(`heartbeat: counter=${state.counter}, tiny BTC perp round trip`);
    await placeSliced('BTC-PERP.HYPERLIQUID', 'buy', 100);
    await placeSliced('BTC-PERP.HYPERLIQUID', 'sell', 100);
  }

  // Targets: long top-2 uptrends, short weakest downtrend at half weight.
  const longs = ranked.filter((r) => r.uptrend && r.score > 0).slice(0, 2);
  const shorts = ranked.filter((r) => r.downtrend && r.score < 0).slice(-1);
  const picks = [
    ...longs.map((r) => ({ ...r, sign: 1, w: 1 / r.vol })),
    ...shorts.map((r) => ({ ...r, sign: -1, w: 0.5 / r.vol })),
  ];
  const wSum = picks.reduce((s, r) => s + r.w, 0) || 1;
  const targets = new Map(picks.map((r) => [r.symbol,
    r.sign * Math.min((r.sign < 0 ? 0.05 : PER_NAME_CAP) * equity, (cap * equity * r.w) / wSum)]));
  log('targets:', [...targets].map(([s, v]) => `${s}->$${v.toFixed(0)}`).join(' ') || '(cash)');

  // Reduce/close first (including sign flips -> flat), then open/add.
  for (const [symbol, value] of held) {
    let target = targets.get(symbol) || 0;
    if (Math.sign(target) !== Math.sign(value)) target = 0; // no same-tick flip
    const delta = target - value;
    if (Math.abs(delta) > minDelta && Math.sign(delta) !== Math.sign(value)) {
      await placeSliced(symbol, delta > 0 ? 'buy' : 'sell', Math.abs(delta));
    }
  }
  if (exposure > cap * equity) {
    log(`exposure guard: held $${exposure.toFixed(0)} > cap $${(cap * equity).toFixed(0)}, reduce-only tick`);
  } else {
    for (const [symbol, target] of targets) {
      const value = held.get(symbol) || 0;
      if (value !== 0 && Math.sign(target) !== Math.sign(value)) continue; // flip next tick
      const delta = target - value;
      if (Math.abs(delta) > minDelta && Math.sign(delta) === Math.sign(target)) {
        await placeSliced(symbol, delta > 0 ? 'buy' : 'sell', Math.abs(delta));
      }
    }
  }
  saveState();
}

async function main() {
  if (!KEY && !DRY) throw new Error('CT_API_KEY required (or DRY_RUN=1)');
  log(`Arca Perp Steady live: handle=${HANDLE} commit8=${COMMIT8} dry=${DRY} raceEnd=${new Date(RACE_END).toISOString()}`);
  for (;;) {
    try { await tick(); } catch (e) { log('tick error:', e.message.slice(0, 300)); }
    if (ONCE || Date.now() > RACE_END) break;
    await sleep(TICK_MS);
  }
  log('done');
}
main().catch((e) => { console.error(e.message); process.exit(1); });
