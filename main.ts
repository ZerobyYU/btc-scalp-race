// Scalp-and-hold: a long-only cbBTC bot for the make.fun BTC scalp race.
//
// The race is won by whoever ends the 4-hour window with the most money, and
// the rules make that harder than it looks:
//
//   - Every order fills one bar (60 s) after it is decided, at the next open.
//   - A full-size round trip pays about 26-38 bps: 4 bps fee each way, 2 bps
//     modelled slippage each way, and price impact against the pool depth
//     (about 13 bps each way on a $1,000 trade at the median depth of
//     ~$755k). One-minute BTC bars move only ~5 bps on average, so a bot
//     that flips in and out on 1-minute signals loses about its costs on
//     every round trip. (The house EMA-cross baseline loses $74 on the dev
//     window this way; plain buy-and-hold makes $25.)
//   - The guardrails still demand at least 20 trades on the race window,
//     each buy at least $100.
//
// So this bot splits the job in two:
//
//   1. CORE (85% of the cash): buy once, on the first tradable bar, and hold
//      to the end. One full-size round trip captures the window's drift for
//      about 13 bps of costs. No stop-loss: on this data every stop we tried
//      (70-200 bps, trailing or hard) locked in noise losses and missed the
//      recovery, because 4-hour ranges of 1.3-2.2% routinely pull back 1%
//      from a peak. The core is never sold by the bot; the harness flattens
//      it at the last close. The 15% cash reserve ($150) funds the scalps:
//      a scalp buy is sized to the cash on hand, so the reserve survives
//      many losing round trips before it can no longer fund a $100 lot.
//   2. SCALPS ($120 lots): the guardrail trades. A $120 round trip costs
//      only ~15 bps of $120, about $0.18, because price impact is ~1.6 bps
//      at that size. The lot is $120 rather than the $100 minimum because a
//      sell must be worth at least $100 at the latest close unless it empties
//      the position: a $100 lot that has slipped even slightly underwater
//      could not be sold at all, while a $120 lot stays sellable unless the
//      price falls more than a sixth. Scalp buys are paced, not signalled:
//      an unconditional momentum entry was tried and dropped, because it
//      fired about twice as often as the pace needs and each extra round
//      trip loses about $0.13 net. So the bot buys a $120 lot only when it
//      has fallen behind its pace of 24 trades per 240 bars, preferably on
//      a non-negative 3-bar return, and exits the lot when the 3-bar return
//      drops below -6 bps, after 5 bars, or at +12 bps profit. The pace
//      keeper's target of 24 (the bar is 20) leaves 4 trades of buffer.
//
// Everything is deterministic: no clock reads, no randomness, no network,
// no files outside the repository. The only state is the close history, the
// core flag, the open scalp lots, and the filled-trade count. Float math is
// IEEE 754, so the same bars give the same orders on every run.
//
// Backtest (offline replica of the fill model, then the kit's own grader):
// dev window (1,440 bars) net PnL +$12.22, 143 trades, max drawdown 3.21%.
// Per 4-hour block the bot makes about 0.85 x the block's drift minus ~$2.50
// of trading costs, with 22-25 trades per block. See README.md.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- strategy parameters (see the header comment for why each is set so) ----

/** Share of the cash the core buy spends; the rest stays free for scalps. */
const CORE_FRAC_BPS = 8500;
/** One scalp lot, in quote units ($120: see the note below on the sell floor). */
const SCALP_NOTIONAL = 120_000_000n;
/** Scalp signal: 3-bar return, in bps. */
const SCALP_WINDOW_BARS = 3;
const SCALP_ENTER_BPS = 6;
const SCALP_EXIT_BPS = -6;
/** A scalp lot is closed at the latest after this many bars. */
const SCALP_HOLD_MAX_BARS = 5;
/** ... or when it is this far in profit, in bps of its cost. */
const SCALP_TAKE_PROFIT_BPS = 12;
/** Guardrail target: this many trades per 240 scored bars (the bar is 20). */
const PACE_TRADES = 24;
const PACE_WINDOW_BARS = 240;
/** Slippage cap on every order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 500;

// ---- bot state ----

/** Closes seen so far, in USDC (floats; IEEE 754, deterministic). */
const closes: number[] = [];
/** Whether the core buy has filled. */
let coreBought = false;
/** Open scalp lots: quantity, cost (quote units, fees included), fill bar. */
const lots: { qty: bigint; cost: bigint; born: number }[] = [];
/** Filled orders counted from the batches' fills (the final flatten is not one). */
let trades = 0;
/** Counter for scalp client ids. */
let scalpSeq = 0;

/** The 3-bar return ending at the latest close, in bps, or null without history. */
function momentumBps(): number | null {
  const n = closes.length;
  if (n <= SCALP_WINDOW_BARS) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - SCALP_WINDOW_BARS];
  if (then <= 0) return null;
  return ((now / then) - 1) * 10000;
}

/** Quantity of the symbol worth `value` quote units at `price` (both bigints). */
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const quoteScale = state.hello.capital.quote_scale;
  // value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale)
  return (value * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (price * 10n ** BigInt(quoteScale));
}

/**
 * Quantity to sell to close a lot: the lot itself, topped up from the core
 * when the lot alone would be worth less than the minimum notional. A sell
 * must be worth at least $100 at the latest close unless it empties the
 * position, so a lot that slipped underwater could otherwise never be sold.
 * If even the whole position is worth less than $100, sell all of it: an
 * emptying sale is exempt from the floor.
 */
function closeQty(state: BarsState, lot: { qty: bigint }): bigint {
  const close = state.close(SYMBOL);
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (close === null || held === 0n) return 0n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let qty = lot.qty < held ? lot.qty : held;
  let value = state.value(SYMBOL, qty);
  if (value < minNotional && held > qty) {
    const extra = qtyForValue(state, minNotional - value, close);
    qty += extra < held - qty ? extra : held - qty;
    value = state.value(SYMBOL, qty);
  }
  if (value < minNotional) return held;
  return qty;
}

/** Size of a scalp buy: the lot size, or the cash on hand if that is smaller. */
function scalpBuySize(state: BarsState): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const size = state.cash < SCALP_NOTIONAL ? state.cash : SCALP_NOTIONAL;
  return size >= minNotional ? size : 0n;
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // Fold in this batch's fills first: they tell us what actually traded,
    // so a rejected order is simply retried on a later bar.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      trades += 1;
      if (fill.side === 'buy' && fill.client_id === 'core1') {
        coreBought = true;
      } else if (fill.side === 'buy' && fill.client_id.startsWith('scalp')) {
        lots.push({ qty: BigInt(fill.qty), cost: BigInt(fill.notional_quote_units), born: fill.fill_bar });
      } else if (fill.side === 'sell') {
        let left = BigInt(fill.qty);
        while (left > 0n && lots.length > 0) {
          const lot = lots[0];
          const take = lot.qty < left ? lot.qty : left;
          lot.qty -= take;
          lot.cost -= (lot.cost * take) / (lot.qty + take);
          left -= take;
          if (lot.qty === 0n) lots.shift();
        }
      }
    }

    // Record the new close, warm-up bars included (they seed the history).
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c) / 10 ** state.symbols.get(SYMBOL)!.price_scale);
      fresh = true;
    }
    // No fresh bar for the symbol: nothing to decide on.
    if (!fresh || state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const mom = momentumBps();

    // 1. Exit any scalp lot whose reason has fired.
    for (const lot of lots) {
      const value = state.value(SYMBOL, lot.qty);
      const heldBars = state.seq - lot.born;
      const profitBps = lot.cost > 0n ? Number(((value - lot.cost) * 10000n) / lot.cost) : 0;
      const exitSignal = mom !== null && mom < SCALP_EXIT_BPS;
      if (exitSignal || heldBars >= SCALP_HOLD_MAX_BARS || profitBps >= SCALP_TAKE_PROFIT_BPS) {
        const qty = closeQty(state, lot);
        if (qty > 0n) {
          const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [sell];
        }
      }
    }

    // 2. The core buy: once, on the first tradable bar, 85% of the cash.
    if (!coreBought) {
      const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      let spend = (state.cash * BigInt(CORE_FRAC_BPS)) / 10000n;
      if (spend > room) spend = room;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (spend >= minNotional && spend > 0n) {
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, client_id: 'core1', notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      return [];
    }

    // 3. Scalp entry, driven only by the pace keeper below. An unconditional
    // momentum entry was tried and dropped: it fired about twice as often as
    // the pace needs (44 trades per 240 bars instead of 24), and each extra
    // round trip loses about $0.13 net, because the momentum signal's gross
    // edge is only ~+2 bps against ~15 bps of costs. So the only scalp buys
    // are the paced ones, timed to a non-negative 3-bar return when the bot
    // is only slightly behind, and forced whenever it is badly behind.

    // The size follows the cash on hand: after a losing round trip the
    // reserve is a little under $120, and a fixed $120 order would then
    // never fill again.
    const buySize = scalpBuySize(state);

    // 4. Pace keeper: the race window needs 20 trades per 240 bars, so aim
    // for 24 and force a minimum-size trade whenever the bot falls behind.
    // A forced buy late in the window still counts as a trade even if the
    // harness flattens it at the end.
    const scoredBars = state.seq - state.warmupBars + 1;
    const target = Math.ceil((PACE_TRADES * scoredBars) / PACE_WINDOW_BARS);
    if (trades < target) {
      const badlyBehind = trades < target - 3;
      const goodPrint = mom === null || mom > 0;
      if (buySize > 0n && lots.length === 0 && (badlyBehind || goodPrint)) {
        scalpSeq += 1;
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, client_id: `scalp${scalpSeq}`, notional_quote_units: buySize, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      if (lots.length > 0) {
        const qty = closeQty(state, lots[0]);
        if (qty > 0n) {
          const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [sell];
        }
      }
    }

    return [];
  },
});
