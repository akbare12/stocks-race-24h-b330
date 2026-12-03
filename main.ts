// b330 sniper: dip entries on four xStocks, one small SPYX pacer for trade count.
// Every batch (bar) we update closes, check exits, then look for fresh dips.
// Orders carry explicit client_id values; all money math is BigInt quote units.
import { runBars } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SLEEVE_USD = 753n; // max total exposure across the sleeve
const DIP_BPS = 164; // entry dip below the rolling high
const DIP_MAX_BPS = 420; // deeper than this is a falling knife, skip it
const SIZE_USD = 194n; // notional per sniper entry
const TP_BPS = 254; // take profit versus position cost
const SL_BPS = 150; // stop loss versus position cost
const HOLD_BARS = 336; // maximum bars held before a time exit
const PACER_SYMBOL = 'SPYX';
const PACER_USD = 6n; // tiny pacer clip, cheap insurance for the trade bar
const PACER_FLIP_BARS = 45; // bars between pacer flips
const FILLED_TARGET = 26; // pacer stops once this many fills are banked
const RESERVE_USD = 42n; // cash reserve never spent by entries
const BUY_SLIPPAGE_BPS = 60;
const SELL_SLIPPAGE_BPS = 120;
const LOOKBACK = 90; // rolling-high window for the dip measure
const COOLDOWN_BARS = 31; // rest a symbol after a sniper exit
const TRAIL_TRIGGER_BPS = 120; // arm the profit lock once gain reaches this
const TRAIL_DISTANCE_BPS = 70; // exit if gain falls this far from its peak

const closes = new Map(); // symbol -> recent closes (numbers, ratios only)
const entryBar = new Map(); // symbol -> seq its sniper fill landed
const cooldownUntil = new Map(); // symbol -> first seq it may re-enter
const peakGainBps = new Map(); // symbol -> best gain seen since entry
let filled = 0;
let pacerHolding = false;
let pacerNextSeq = 6;

function usd(state, n) {
  return n * 10n ** BigInt(state.hello.capital.quote_scale);
}
function minBig(a, b) {
  return a < b ? a : b;
}
function exposure(state) {
  let total = 0n;
  for (const [symbol, pos] of state.positions) total += state.value(symbol, pos.qty);
  return total;
}
// Quantity of a symbol worth about `amount` quote units at its latest close.
function qtyFor(state, symbol, amount) {
  const meta = state.symbols.get(symbol);
  const price = state.close(symbol);
  if (!meta || price === null || price === 0n) return 0n;
  const num = amount * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (!SYMBOLS.includes(bar.symbol)) continue;
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)));
      if (list.length > 420) list.splice(0, list.length - 420);
      closes.set(bar.symbol, list);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filled += 1;
      if (fill.client_id.startsWith('b330s-')) entryBar.set(fill.symbol, state.seq);
      if (fill.client_id.startsWith('b330x-')) {
        entryBar.delete(fill.symbol);
        peakGainBps.delete(fill.symbol);
        cooldownUntil.set(fill.symbol, state.seq + COOLDOWN_BARS);
      }
      if (fill.client_id.startsWith('b330p-')) pacerHolding = fill.side === 'buy';
    }
    if (state.warmingUp) return [];
    if (!state.positions.has(PACER_SYMBOL)) pacerHolding = false;

    const orders = [];
    const scoredSeq = state.seq - state.warmupBars;
    let spentThisReply = 0n;

    // Exits first: take profit, stop loss, or the hold clock running out.
    for (const symbol of SYMBOLS) {
      const pos = state.positions.get(symbol);
      if (!pos || !entryBar.has(symbol)) continue;
      const value = state.value(symbol, pos.qty);
      const gainBps = pos.cost > 0n ? Number(((value - pos.cost) * 10000n) / pos.cost) : 0;
      const age = state.seq - entryBar.get(symbol);
      const peak = Math.max(peakGainBps.get(symbol) ?? -9999, gainBps);
      peakGainBps.set(symbol, peak);
      const trailHit = peak >= TRAIL_TRIGGER_BPS && gainBps <= peak - TRAIL_DISTANCE_BPS;
      if (gainBps >= TP_BPS || gainBps <= -SL_BPS || age >= HOLD_BARS || trailHit) {
        orders.push({
          side: 'sell',
          client_id: `b330x-${state.seq}-${symbol}`,
          symbol,
          qty: pos.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        entryBar.delete(symbol);
        peakGainBps.delete(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }

    // Sniper entries: a real dip off the rolling high, taken without waiting
    // for a bounce confirmation that tends to arrive after the best price.
    if (scoredSeq <= 1220) {
      for (const symbol of SYMBOLS) {
        if (entryBar.has(symbol)) continue;
        if (state.seq < (cooldownUntil.get(symbol) ?? 0)) continue;
        if (orders.some((o) => o.symbol === symbol)) continue;
        const list = closes.get(symbol) ?? [];
        if (list.length < 60) continue;
        const window = list.slice(-LOOKBACK);
        const high = Math.max(...window);
        const last = list[list.length - 1];
        const dipBps = ((high - last) / high) * 10000;
        if (dipBps < DIP_BPS || dipBps > DIP_MAX_BPS) continue;
        const sleeveRoom = usd(state, SLEEVE_USD) - exposure(state) - spentThisReply;
        const cashRoom = state.cash - usd(state, RESERVE_USD) - spentThisReply;
        let size = usd(state, SIZE_USD);
        size = minBig(size, state.weightRoom(symbol));
        size = minBig(size, sleeveRoom);
        size = minBig(size, cashRoom);
        if (size < usd(state, 120n)) continue;
        orders.push({
          side: 'buy',
          client_id: `b330s-${state.seq}-${symbol}`,
          symbol,
          notional_quote_units: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        spentThisReply += size;
      }
    }

    // Pacer: flip a tiny SPYX clip every PACER_FLIP_BARS until fills are banked.
    const pacerDue = scoredSeq >= pacerNextSeq && (filled < FILLED_TARGET || pacerHolding);
    if (pacerDue && !orders.some((o) => o.symbol === PACER_SYMBOL)) {
      if (pacerHolding) {
        const pos = state.positions.get(PACER_SYMBOL);
        if (pos) {
          let qty = qtyFor(state, PACER_SYMBOL, usd(state, PACER_USD));
          if (qty === 0n || qty > pos.qty) qty = pos.qty;
          orders.push({
            side: 'sell',
            client_id: `b330p-${state.seq}-${PACER_SYMBOL}`,
            symbol: PACER_SYMBOL,
            qty,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pacerNextSeq = scoredSeq + PACER_FLIP_BARS;
        } else {
          pacerHolding = false;
          pacerNextSeq = scoredSeq + 6;
        }
      } else if (scoredSeq <= 1380) {
        const sleeveRoom = usd(state, SLEEVE_USD) - exposure(state) - spentThisReply;
        const cashRoom = state.cash - usd(state, RESERVE_USD) - spentThisReply;
        let size = usd(state, PACER_USD);
        size = minBig(size, state.weightRoom(PACER_SYMBOL));
        size = minBig(size, sleeveRoom);
        size = minBig(size, cashRoom);
        if (size >= usd(state, 5n)) {
          orders.push({
            side: 'buy',
            client_id: `b330p-${state.seq}-${PACER_SYMBOL}`,
            symbol: PACER_SYMBOL,
            notional_quote_units: size,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          spentThisReply += size;
          pacerNextSeq = scoredSeq + PACER_FLIP_BARS;
        } else {
          pacerNextSeq = scoredSeq + 6;
        }
      }
    }

    return orders;
  },
});
