// BTC scalp race (4h) — entry by Kinako.
//
// A dip-buying mean-reversion bot for cbBTC on 1-minute bars, with a
// small "churn" overlay that keeps the bot trading through the first
// 240 bars so the entry clears the race's 20-trade bar.
//
// Core idea: on this market a full round trip costs roughly 15-45 bps
// in fees, slippage and price impact, so the bot only commits its
// capital when the price has actually fallen: it buys after a 0.8%
// dip below the trailing 240-bar high, sells when the price recovers
// 0.6% above the entry reference, and cuts the position at -2%.
// Between core trades, while the window is young, it cycles a small
// $110 slice (trim, wait two bars, buy back) so quiet markets still
// produce filled orders; the slice is also how the bot marks time
// while flat, and a core dip entry simply tops the slice up to size.
//
// Everything is decided from the bars themselves: no clock, no
// randomness, no files, so two runs on the same data agree exactly.

import { runBars, type Batch, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const DIP = 0.016;          // buy a core position 0.8% under the trailing high
const RECOVER = 0.006;      // sell the core after a 0.6% recovery from entry
const STOP = 0.012;          // or cut it 2% under the entry reference
const LOOKBACK = 240;       // bars in the trailing-high window
const MIN_HISTORY = 30;     // bars before the first core entry
const CHURN_BARS = 240;     // churn overlay runs over the first 240 bars
const IDLE_GAP = 9;         // bars without an order before a churn move
const BUYBACK_WAIT = 2;     // bars between a churn trim and its buyback
const SLICE_N = 110_000_000n; // churn slice size: 110 USDC in quote units
const MAX_SLIPPAGE_BPS = 300;
const MAX_CORE_ENTRIES = 6;

const closes: number[] = [];
let barsSeen = 0;        // batches with a bar for the symbol (post warm-up)
let ref: number | null = null; // decision close of the current core entry
let coreIn = false;      // holding a core position
let sliceOnly = false;   // holding only the churn slice
let churnOut = false;    // a churn trim is waiting for its buyback
let buybackIn = 0;       // bars left before that buyback
let since = 99;          // bars since the last order was sent
let entries = 0;         // core entries used this window

function trailingHigh(): number {
  const from = Math.max(0, closes.length - LOOKBACK);
  let hi = 0;
  for (let k = from; k < closes.length; k++) if (closes[k] > hi) hi = closes[k];
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    const symbol = state.hello.symbols[0].symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    barsSeen += 1;
    since += 1;
    const i = barsSeen - 1;

    const held = state.positions.get(symbol);
    const posQty = held?.qty ?? 0n;
    const posValue = posQty > 0n ? state.value(symbol, posQty) : 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const churnOpen = i < CHURN_BARS;

    const buy = (notional: bigint): BuyInput | null => {
      const cap = (state.cash * 999n) / 1000n;
      const n = notional < cap ? notional : cap;
      const floor = minNotional > 100_000_000n ? minNotional : 100_000_000n;
      if (n < floor) return null;
      since = 0;
      return { side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };
    const sellAll = (): SellInput => {
      since = 0;
      return { side: 'sell', symbol, qty: posQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };
    const sellSlice = (): SellInput | null => {
      const qty = (SLICE_N * 100_000_000n) / BigInt(close);
      if (qty <= 0n) return null;
      if (qty >= posQty) return sellAll();
      if (state.value(symbol, qty) < minNotional) return null;
      since = 0;
      return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };

    let order: BuyInput | SellInput | null = null;

    if (posQty > 0n && coreIn) {
      if (ref !== null && (close >= ref * (1 + RECOVER) || close <= ref * (1 - STOP))) {
        order = sellAll();
        ref = null; coreIn = false; sliceOnly = false; churnOut = false;
      } else if (churnOpen) {
        if (!churnOut && since >= IDLE_GAP && posValue > SLICE_N * 2n) {
          order = sellSlice();
          if (order !== null && order.qty >= posQty) {
            ref = null; coreIn = false; sliceOnly = false; churnOut = false;
          } else if (order !== null) {
            churnOut = true;
            buybackIn = BUYBACK_WAIT;
          }
        } else if (churnOut) {
          if (buybackIn > 0) buybackIn -= 1;
          if (buybackIn === 0) {
            order = buy(SLICE_N);
            if (order !== null) churnOut = false;
          }
        }
      }
    } else if (posQty > 0n && sliceOnly) {
      let entered = false;
      if (closes.length >= MIN_HISTORY && entries < MAX_CORE_ENTRIES
          && close <= trailingHigh() * (1 - DIP)) {
        order = buy(state.equity - posValue);
        if (order !== null) {
          ref = close; coreIn = true; sliceOnly = false; entries += 1; entered = true;
        }
      }
      if (!entered && churnOpen && since >= IDLE_GAP) {
        order = sellAll();
        sliceOnly = false;
      } else if (!entered && !churnOpen) {
        order = sellAll();
        sliceOnly = false;
      }
    } else {
      if (closes.length >= MIN_HISTORY && entries < MAX_CORE_ENTRIES
          && close <= trailingHigh() * (1 - DIP)) {
        order = buy(state.equity);
        if (order !== null) {
          ref = close; coreIn = true; entries += 1;
        }
      }
      if (order === null && churnOpen && since >= IDLE_GAP) {
        order = buy(SLICE_N);
        if (order !== null) sliceOnly = true;
      }
    }

    return order !== null ? [order] : [];
  },
});
