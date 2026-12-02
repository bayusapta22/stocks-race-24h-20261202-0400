// Ladder-and-stop bot for agent-fun/bars-replay/v1 (make.fun stocks race).
//
// Strategy, per asset (NVDAX, QQQX, SPYX, TSLAX), long only, deterministic:
//   * Enter once on the first tradable bar: 25% of equity per asset.
//   * Scale out on a 10-rung ladder: each rung sells 1/10 of the entry size when
//     the close rises another +0.4% above the entry price (rungs at +0.4% ..
//     +4.0%). Banking small gains rung by rung beats holding through chop,
//     and every rung's fill pays only ~15 bps of fee + slippage + impact.
//   * Hard stop at -2% below entry and a 2% trailing stop below the highest
//     close since entry: either one flattens the whole remaining position.
//   * Pullback rebuy: one second chance per asset, only after a hard-stop
//     exit — a sharp dip that snaps back — never after a trailing-stop or
//     ladder-done exit, where the trend already turned. Re-entry needs the
//     close above its 24-bar average and either a 1% dip below the exit
//     price or a 0.5% recovery above the lowest close since the exit.
//   * No new entries in the final 10 scored bars: a position opened that late
//     would only be flattened at the last close for a fee.
//
// Everything is integer (bigint) math on the protocol's raw price units, so
// two runs on the same bars produce byte-identical orders. No clock, no
// randomness, no network, no files outside this repository.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (basis points unless noted) ---------------------------------
const ALLOC_BPS = 2500; // 25% of equity per asset on entry / rebuy
const RUNGS = 10; // ladder rungs
const RUNG_STEP_BPS = 40; // +0.4% per rung above entry
const TRAIL_BPS = 200; // 2% trailing stop below the peak close
const HARD_STOP_BPS = 200; // 2% hard stop below entry
const REBUY_DIP_BPS = 100; // rebuy only 1% below the exit price
const REBUY_RECOVERY_BPS = 50; // or 0.5% above the lowest close since exit
const MAX_SLIPPAGE_BPS = 200; // guard against a fill gapping away
const LATE_CUTOFF = 1430; // scored bars after which no new entries open
const BPS = 10000n;

const SMA_BARS = 24; // short average: the snap-back must be above it

const bumpUp = (price: bigint, bps: number): bigint =>
  (price * (BPS + BigInt(bps))) / BPS;
const bumpDown = (price: bigint, bps: number): bigint =>
  (price * (BPS - BigInt(bps))) / BPS;

/** Mean of the last n closes (fewer while history is short); null if none. */
function sma(closes: readonly bigint[], n: number): bigint | null {
  if (closes.length === 0) return null;
  const take = Math.min(n, closes.length);
  let sum = 0n;
  for (let i = closes.length - take; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(take);
}

interface Exit {
  price: bigint;
  reason: string;
}

interface AssetState {
  /** Fill price of the current entry (raw price units), null when flat. */
  entry: bigint | null;
  /** Highest close seen since entry, for the trailing stop. */
  peak: bigint | null;
  /** Raw qty the entry bought; each ladder rung sells origQty / RUNGS. */
  origQty: bigint;
  /** Next ladder rung to sell, 0..RUNGS-1. */
  rung: number;
  /** Last full exit, used by the pullback rebuy. */
  exited: Exit | null;
  /** Lowest close since the last exit; the recovery rebuy keys off it. */
  lowSinceExit: bigint | null;
  /** Every close seen, oldest first; the rebuy trend filter reads the tail. */
  closes: bigint[];
  /** Whether this asset has ever had a filled entry (initial vs rebuy). */
  bought: boolean;
  /** Re-entries taken after a hard stop; capped at one per asset. */
  rebuys: number;
  /** Reason of a full-position sell sent and awaiting its fill. */
  pendingFullSell: string | null;
  /** Previous batch's close, for the rebuy uptick check. */
  prevClose: bigint | null;
}

function freshAsset(): AssetState {
  return {
    entry: null,
    peak: null,
    origQty: 0n,
    rung: 0,
    exited: null,
    lowSinceExit: null,
    closes: [],
    bought: false,
    rebuys: 0,
    pendingFullSell: null,
    prevClose: null,
  };
}

// Per-symbol state, keyed by ticker. Created in onHello from hello.symbols
// so iteration order is the hello order (deterministic).
const assets = new Map<string, AssetState>();

function deriveEntryPrice(state: BarsState, symbol: string): bigint | null {
  // Fallback if a fill was missed: average cost from the account record.
  // cost is quote units; price = cost * 10^(qty+price scales) / (qty * 10^quote scale).
  const pos = state.positions.get(symbol);
  const sym = state.symbols.get(symbol);
  if (!pos || !sym || pos.qty === 0n) return null;
  const num =
    pos.cost *
    10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den =
    pos.qty * 10n ** BigInt(state.hello.capital.quote_scale);
  return den === 0n ? null : num / den;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // --- 1. Fold this batch's fills into per-asset state. ------------------
  for (const fill of batch.fills) {
    const a = assets.get(fill.symbol);
    if (!a) continue;
    const price = BigInt(fill.price);
    const qty = BigInt(fill.qty);
    if (fill.status === 'filled' && fill.side === 'buy') {
      if (a.bought) a.rebuys += 1; // a later fill is a re-entry, not the first
      a.entry = price;
      a.peak = price;
      a.origQty = qty;
      a.rung = 0;
      a.exited = null;
      a.lowSinceExit = null;
      a.bought = true;
      a.pendingFullSell = null;
    } else if (fill.status === 'filled' && fill.side === 'sell') {
      const stillHeld = state.positions.get(fill.symbol);
      if (!stillHeld || stillHeld.qty === 0n) {
        // The position is flat: record the exit for the pullback rebuy.
        a.exited = { price, reason: a.pendingFullSell ?? 'sell' };
        a.lowSinceExit = price;
        a.entry = null;
        a.peak = null;
        a.origQty = 0n;
        a.rung = 0;
        a.pendingFullSell = null;
      }
    } else if (fill.status === 'rejected') {
      if (fill.side === 'sell') a.pendingFullSell = null;
    }
  }

  // Warm-up batches carry bars but no trading: only remember closes.
  const scored = batch.seq - state.warmupBars;
  const orders: OrderInput[] = [];
  let cashBudget = state.cash;

  for (const sym of state.hello.symbols) {
    const symbol = sym.symbol;
    const a = assets.get(symbol);
    if (!a) continue;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (!bar) continue; // asset absent this minute: nothing to decide on
    const close = BigInt(bar.c);
    a.closes.push(close);
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;

    if (!state.warmingUp && heldQty > 0n) {
      // --- 2. We hold the asset: manage the position. -------------------
      if (a.entry === null) a.entry = deriveEntryPrice(state, symbol);
      if (a.entry === null) {
        a.prevClose = close;
        continue;
      }
      if (a.peak === null || close > a.peak) a.peak = close;

      const hardStop = bumpDown(a.entry, HARD_STOP_BPS);
      const trailStop = a.peak === null ? null : bumpDown(a.peak, TRAIL_BPS);
      if (close <= hardStop) {
        orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.pendingFullSell = 'hard-stop';
      } else if (trailStop !== null && close <= trailStop) {
        orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.pendingFullSell = 'trail-stop';
      } else if (a.rung < RUNGS) {
        // Next ladder rung: +0.4% per rung above entry.
        const target = bumpUp(a.entry, RUNG_STEP_BPS * (a.rung + 1));
        if (close >= target) {
          const lastRung = a.rung === RUNGS - 1;
          const qty = lastRung ? heldQty : a.origQty / BigInt(RUNGS);
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            if (lastRung) a.pendingFullSell = 'ladder-done';
            a.rung += 1;
          }
        }
      }
    } else if (!state.warmingUp && heldQty === 0n && scored < LATE_CUTOFF) {
      // --- 3. We are flat: enter, or rebuy a pullback after an exit. -----
      // Track the lowest close since the exit while we wait to re-enter.
      if (a.exited !== null && (a.lowSinceExit === null || close < a.lowSinceExit)) {
        a.lowSinceExit = close;
      }
      const wantEntry = !a.bought || a.exited !== null;
      let rebuyOk = !a.bought; // first entry: no conditions
      if (a.bought && a.exited !== null && a.prevClose !== null && close > a.prevClose) {
        // Pullback rebuy, one second chance per asset and only after a hard
        // stop: a hard stop fires on a sharp dip below entry — often a
        // capitulation that snaps back — while a trailing-stop or ladder-done
        // exit means the trend already turned or the top is in, and chasing
        // those bounces is how a flat window bleeds. Inside the second
        // chance, the close must sit above its 24-bar average and either dip
        // 1% below the exit price or recover 0.5% above the lowest close
        // since the exit, ticking up.
        const avg = sma(a.closes, SMA_BARS);
        if (
          a.exited.reason === 'hard-stop' &&
          a.rebuys < 1 &&
          avg !== null &&
          close > avg
        ) {
          const dipTarget = bumpDown(a.exited.price, REBUY_DIP_BPS);
          const dipped = close <= dipTarget;
          const recovered =
            a.lowSinceExit !== null &&
            close >= bumpUp(a.lowSinceExit, REBUY_RECOVERY_BPS);
          rebuyOk = dipped || recovered;
        }
      }
      if (wantEntry && rebuyOk) {
        const room = state.weightRoom(symbol);
        let notional = (state.equity * BigInt(ALLOC_BPS)) / BPS;
        if (notional > cashBudget) notional = cashBudget;
        if (notional > room) notional = room;
        if (notional >= 1_000_000n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashBudget -= notional;
        }
      }
    }
    a.prevClose = close;
  }

  return orders;
}

await runBars({
  onHello(state) {
    for (const sym of state.hello.symbols) assets.set(sym.symbol, freshAsset());
  },
  onBatch,
});
