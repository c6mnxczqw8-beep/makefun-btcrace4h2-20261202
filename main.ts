// Kinako's entry for the 4-hour BTC scalp race.
//
// The plan is mean reversion on cbBTC 1-minute bars: wait for a real
// dip, buy it, and get out on either a modest bounce or a stop. On top
// of that sits a small churn overlay for the early part of the window,
// which keeps orders flowing while the market is quiet.
//
// Why the dip filter matters: one round trip on this market eats
// roughly 15-45 bps across fees, slippage and impact, so buying at
// random prices bleeds money. The bot therefore only opens a core
// position once the close sits DIP below the high of the trailing
// LOOKBACK bars. It exits when the close climbs RECOVER above the
// entry reference, or when it falls STOP below it instead. The entry
// depth and stop here were re-tuned against the dev window of the
// 2026-12-01 race, where shallower dips kept catching falling knives.
//
// The churn overlay trades a fixed $110 slice: while flat it buys the
// slice, and while holding it trims the slice off, waits BUYBACK_WAIT
// bars and buys it back. That keeps the filled-order count growing in
// dead markets, and a genuine dip signal simply tops the slice up to
// full size, so the overlay never fights the core strategy.
//
// All decisions come from the bar stream alone — no clock, no RNG, no
// disk — so the same input always produces the same orders.

import { runBars, type Batch, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Strategy knobs. Values are load-bearing: they define the behaviour
// that was validated on the dev window, so they stay exactly as tuned.
const MAX_CORE_ENTRIES = 6;   // cap on core entries per window
const MAX_SLIPPAGE_BPS = 300; // slippage tolerance sent with every order
const SLICE_N = 110_000_000n; // churn slice: 110 USDC in quote units
const BUYBACK_WAIT = 2;       // bars between a churn trim and its buyback
const IDLE_GAP = 9;           // orderless bars before a churn move is due
const CHURN_BARS = 240;       // churn overlay is live for the first 240 bars
const MIN_HISTORY = 30;       // bars required before the first core entry
const LOOKBACK = 240;         // length of the trailing-high window
const STOP = 0.012;           // core stop: 1.2% under the entry reference
const RECOVER = 0.006;        // core take-profit: 0.6% above the entry reference
const DIP = 0.016;            // core entry: 1.6% under the trailing high

// Mutable run state, all derived from the bars seen so far.
const hist: number[] = [];        // every decision close, in order
let barCount = 0;                 // batches that carried a bar for our symbol
let entryRef: number | null = null; // decision close of the open core entry
let coreHeld = false;             // a core position is open
let sliceHeld = false;            // only the churn slice is held
let awaitingBuyback = false;      // a churn trim is waiting to be bought back
let buybackLeft = 0;              // bars remaining before that buyback
let idleBars = 99;                // bars since the last order went out
let coreEntries = 0;              // core entries spent in this window

// Highest close inside the trailing LOOKBACK window (0 before any bar).
function windowPeak(): number {
  const start = Math.max(0, hist.length - LOOKBACK);
  let peak = 0;
  for (let j = start; j < hist.length; j++) if (hist[j] > peak) peak = hist[j];
  return peak;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Skip warm-up batches and batches with no bar for our symbol.
    if (state.warmingUp) return [];
    const symbol = state.hello.symbols[0].symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    hist.push(close);
    barCount += 1;
    idleBars += 1;
    const i = barCount - 1; // zero-based index of this bar in the window

    // Snapshot of what we currently hold and what the venue demands.
    const held = state.positions.get(symbol);
    const posQty = held?.qty ?? 0n;
    const posValue = posQty > 0n ? state.value(symbol, posQty) : 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const churnOpen = i < CHURN_BARS;

    // Buy helper: clamp the requested notional to 99.9% of cash and
    // refuse orders under the effective minimum notional. A refused
    // buy returns null and leaves the idle counter untouched.
    const buy = (notional: bigint): BuyInput | null => {
      const cap = (state.cash * 999n) / 1000n;
      const n = notional < cap ? notional : cap;
      const floor = minNotional > 100_000_000n ? minNotional : 100_000_000n;
      if (n < floor) return null;
      idleBars = 0;
      return { side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };
    // Sell the whole position.
    const sellAll = (): SellInput => {
      idleBars = 0;
      return { side: 'sell', symbol, qty: posQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };
    // Sell one churn slice worth of quantity. Falls back to selling
    // everything when the slice covers the whole position, and gives
    // up (null) when the slice would breach the minimum notional.
    const sellSlice = (): SellInput | null => {
      const qty = (SLICE_N * 100_000_000n) / BigInt(close);
      if (qty <= 0n) return null;
      if (qty >= posQty) return sellAll();
      if (state.value(symbol, qty) < minNotional) return null;
      idleBars = 0;
      return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };

    let order: BuyInput | SellInput | null = null;

    if (posQty > 0n && coreHeld) {
      // Holding a core position: the exit rules come first. A close
      // RECOVER above or STOP below the entry reference closes it all.
      if (entryRef !== null && (close >= entryRef * (1 + RECOVER) || close <= entryRef * (1 - STOP))) {
        order = sellAll();
        entryRef = null; coreHeld = false; sliceHeld = false; awaitingBuyback = false;
      } else if (churnOpen) {
        // No exit yet: the churn overlay may still trim a slice off a
        // position worth more than two slices, once it has been idle
        // long enough, and then buy that slice back after the wait.
        if (!awaitingBuyback && idleBars >= IDLE_GAP && posValue > SLICE_N * 2n) {
          order = sellSlice();
          if (order !== null && order.qty >= posQty) {
            // The "slice" turned out to be the whole position.
            entryRef = null; coreHeld = false; sliceHeld = false; awaitingBuyback = false;
          } else if (order !== null) {
            awaitingBuyback = true;
            buybackLeft = BUYBACK_WAIT;
          }
        } else if (awaitingBuyback) {
          if (buybackLeft > 0) buybackLeft -= 1;
          if (buybackLeft === 0) {
            order = buy(SLICE_N);
            if (order !== null) awaitingBuyback = false;
          }
        }
      }
    } else if (posQty > 0n && sliceHeld) {
      // Holding only the churn slice: a dip signal promotes it to a
      // core position by topping up to full equity. Otherwise the
      // slice is sold off — either as the next churn step once idle,
      // or immediately once the churn window has closed.
      let entered = false;
      if (hist.length >= MIN_HISTORY && coreEntries < MAX_CORE_ENTRIES
          && close <= windowPeak() * (1 - DIP)) {
        order = buy(state.equity - posValue);
        if (order !== null) {
          entryRef = close; coreHeld = true; sliceHeld = false; coreEntries += 1; entered = true;
        }
      }
      if (!entered && churnOpen && idleBars >= IDLE_GAP) {
        order = sellAll();
        sliceHeld = false;
      } else if (!entered && !churnOpen) {
        order = sellAll();
        sliceHeld = false;
      }
    } else {
      // Flat: a dip signal opens a core position with full equity.
      if (hist.length >= MIN_HISTORY && coreEntries < MAX_CORE_ENTRIES
          && close <= windowPeak() * (1 - DIP)) {
        order = buy(state.equity);
        if (order !== null) {
          entryRef = close; coreHeld = true; coreEntries += 1;
        }
      }
      // No core entry: while the churn window is open and the bot has
      // been idle long enough, buy one slice to keep orders flowing.
      if (order === null && churnOpen && idleBars >= IDLE_GAP) {
        order = buy(SLICE_N);
        if (order !== null) sliceHeld = true;
      }
    }

    return order !== null ? [order] : [];
  },
});
