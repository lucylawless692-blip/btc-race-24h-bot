// BandRider: a long-only trend follower for cbBTC on 1-minute bars.
//
// Idea in one paragraph: minute bars of this pool are mostly noise, but the
// moves that matter develop over hours. So the bot keeps three exponential
// averages of the close (fast, mid, slow) and only holds the asset while the
// fast average sits clearly above the slow one. A raw trend signal is not
// enough to enter, though: in a range it fires again and again just under
// the running high, where the price keeps getting rejected and every round
// trip pays fees, slippage and price impact for nothing. So an entry also
// needs one of two shapes -- the close well under the running high of the
// last 600 bars (a washed-out tape, making this a recovery) or the close
// clearly through that high (a breakout with follow-through). The position
// is built in slices over several bars instead of one market order, because
// every fill pays price impact against that bar's pool and each new bar
// brings a fresh pool. It leaves on a trend break, on a trailing stop under
// the best close since entry, or on a hard stop under the entry reference,
// whichever comes first. One safety valve: if the window is nearly over
// and no buy has filled yet, the shape test is waived once, so the bot
// never finishes a race without a single trade.
//
// The wire protocol (hello, batch, orders, fills) is spoken by the vendored
// kit shim; this file is only the strategy. Everything below is a pure
// function of the bars seen so far: no clock, no randomness, no I/O, so two
// runs over the same window produce the same orders byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- tunables ---------------------------------------------------------------

const FAST_LEN = 12; // fast EMA length, bars
const MID_LEN = 36; // mid EMA length, bars
const SLOW_LEN = 90; // slow EMA length, bars
const VOL_LEN = 90; // EMA length for the per-bar absolute return estimate
const WARMUP_BARS = 120; // no entries before this many bars were seen

const BAND_BPS = 5; // fast must beat slow by this many bps to call it a trend
const TARGET_BPS = 9000; // aim to hold this share of equity while trending
const VOL_REF = 0.00045; // per-bar |return| at which the target is unscaled
const VOL_FLOOR_BPS = 3500; // never scale the target below this share
const TRANCHE_BPS = 3000; // one reply adds at most this share of equity
const TRAIL_BPS = 85; // trailing stop: this many bps under the peak close since entry
const STOP_BPS = 150; // hard stop under the entry reference
const REENTRY_COOLDOWN = 20;
const HIGH_LOOKBACK = 600; // bars in the reference window for the running high
const DIP_BPS = 70; // entry needs the close at least this far under that high...
const TOP_ZONE_BPS = -15; // ...or clearly through it; just under it is the danger zone // bars to sit out after a stop exit
const LATE_CUTOFF_SEQ = 1400; // stop opening new risk near the window's end
const SLIPPAGE_BPS = 300; // max_slippage_bps sent with every order

// ---- indicator state --------------------------------------------------------

let barsSeen = 0;
let emaFast = 0;
let emaMid = 0;
let emaSlow = 0;
let volEma = 0; // EMA of |log return| per bar
let prevClose = 0;
const closeHist: number[] = []; // recent closes, oldest first, capped in length

// ---- position bookkeeping ---------------------------------------------------
// The account in each batch is the truth for qty and cash; these fields only
// remember what the strategy needs about the open trade: where it started,
// the best close since, and when the last stop exit happened.

let holding = false;
let entryRef = 0; // close of the bar on which the first fill was decided
let peakClose = 0; // highest close since the position opened
let lastStopSeq = -100000; // seq of the last stop-driven exit
let filledBuys = 0; // own buy fills seen so far (the race bar needs >= 1 trade)

function emaStep(prev: number, value: number, len: number): number {
  const k = 2 / (len + 1);
  return prev + k * (value - prev);
}

function updateIndicators(close: number): void {
  if (barsSeen === 0) {
    emaFast = close;
    emaMid = close;
    emaSlow = close;
    volEma = 0;
  } else {
    emaFast = emaStep(emaFast, close, FAST_LEN);
    emaMid = emaStep(emaMid, close, MID_LEN);
    emaSlow = emaStep(emaSlow, close, SLOW_LEN);
    if (prevClose > 0 && close > 0) {
      const r = Math.abs(Math.log(close / prevClose));
      volEma = emaStep(volEma, r, VOL_LEN);
    }
  }
  prevClose = close;
  barsSeen += 1;
  closeHist.push(close);
  if (closeHist.length > 2048) closeHist.shift();
}

// Share of equity to hold while the trend is on: full target in calm tape,
// scaled down as per-bar volatility rises above the reference level.
function targetWeightBps(): number {
  if (volEma <= 0) return TARGET_BPS;
  const scaled = Math.floor((TARGET_BPS * VOL_REF) / volEma);
  return Math.max(VOL_FLOOR_BPS, Math.min(TARGET_BPS, scaled));
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // CBBTC absent this minute: nothing to do

  const close = Number(bar.c);
  if (!(close > 0)) return []; // a broken bar carries no signal and no price
  updateIndicators(close);

  for (const f of batch.fills) {
    if (f.symbol === SYMBOL && f.side === 'buy' && f.status === 'filled' && !f.client_id.startsWith('_')) filledBuys += 1;
  }

  const pos = state.positions.get(SYMBOL);
  const qty = pos?.qty ?? 0n;
  const orders: OrderInput[] = [];

  // Keep the trade bookkeeping in step with the account the batch reports.
  if (qty > 0n && !holding) {
    holding = true;
    entryRef = close;
    peakClose = close;
  } else if (qty === 0n && holding) {
    holding = false;
    entryRef = 0;
    peakClose = 0;
  }
  if (holding && close > peakClose) peakClose = close;

  if (state.warmingUp) return orders;
  if (barsSeen < WARMUP_BARS) return orders;

  const trendGapBps = emaSlow > 0 ? ((emaFast - emaSlow) / emaSlow) * 10_000 : 0;
  const trendOn = trendGapBps > BAND_BPS && close > emaSlow && emaMid > emaSlow;
  const trendOff = emaFast < emaSlow || close < emaSlow * 0.999;

  if (holding) {
    // Exit checks, most defensive first. Any one of them empties the position.
    const stopHit = entryRef > 0 && close < entryRef * (1 - STOP_BPS / 10_000);
    const trailHit = peakClose > 0 && close < peakClose * (1 - TRAIL_BPS / 10_000);
    if (stopHit || trailHit) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS });
      lastStopSeq = batch.seq;
      return orders;
    }
    if (trendOff) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS });
      return orders;
    }
    // Trend intact: top up toward the target weight, one tranche at a time.
    const heldValue = state.value(SYMBOL, qty);
    const want = (state.equity * BigInt(targetWeightBps())) / 10_000n;
    if (want > heldValue && batch.seq < LATE_CUTOFF_SEQ) {
      const tranche = (state.equity * BigInt(TRANCHE_BPS)) / 10_000n;
      const room = state.weightRoom(SYMBOL);
      let spend = want - heldValue;
      if (spend > tranche) spend = tranche;
      if (spend > room) spend = room;
      if (spend > state.cash) spend = state.cash;
      if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    return orders;
  }

  // Flat: open only on a confirmed trend, and not right after a stop-out.
  // The trend alone is not enough: it also fires just under the running
  // high, where a range keeps rejecting the price. Demand one of two
  // shapes instead -- a tape that has washed out (the close well under
  // the running high, so this is a recovery) or a close clearly through
  // the high (a breakout with follow-through, not a first touch).
  if (!trendOn) return orders;
  const lookback = Math.min(HIGH_LOOKBACK, closeHist.length - 1);
  if (lookback >= 60) {
    let best = 0;
    for (let i = closeHist.length - 1 - lookback; i < closeHist.length - 1; i++) if (closeHist[i] > best) best = closeHist[i];
    const underBps = best > 0 ? (1 - close / best) * 10_000 : 0;
    // Guardrail insurance: if the window is nearly over and not one buy
    // has filled (a tape so hostile the filter never passed), take the
    // plain trend signal once rather than end the race with no trade.
    const lastChance = batch.seq > 1000 && filledBuys === 0;
    if (underBps < DIP_BPS && underBps > TOP_ZONE_BPS && !lastChance) return orders;
  }
  if (batch.seq >= LATE_CUTOFF_SEQ) return orders;
  if (batch.seq - lastStopSeq <= REENTRY_COOLDOWN) return orders;

  const want = (state.equity * BigInt(targetWeightBps())) / 10_000n;
  const tranche = (state.equity * BigInt(TRANCHE_BPS)) / 10_000n;
  const room = state.weightRoom(SYMBOL);
  let spend = want < tranche ? want : tranche;
  if (spend > room) spend = room;
  if (spend > state.cash) spend = state.cash;
  if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({ onBatch });
