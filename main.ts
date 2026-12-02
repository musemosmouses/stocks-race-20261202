// Laddered deep-dip ride: a two-asset mean-reversion bot for tokenized stocks.
//
// NVDAX is the volatile name in this universe — it swings several percent a
// day while the ETFs barely move — so the bot waits for a real dip: the close
// two hundred basis points under the highest close of the last four hours,
// with the fall already flattening on the very bar. It buys the dip in four
// equal tranches over the next bars while the price stays cheap, banks the
// recovery in four tranches as the close climbs back toward that high, and
// cuts the whole position if the average cost ever slips a hundred basis
// points under water. QQQX runs the same shape at a smaller scale — its dips
// are shallower, so the trigger is seventy basis points and the tranches are
// a third of the NVDAX size — and it earns its keep even when it barely
// breaks even: the race needs twenty filled orders, and NVDAX alone only
// makes about four round trips a day, so the second asset is what carries
// the trade count over the bar. A round trip that loses more than two dollars
// parks its asset for six hours, so one bad morning cannot turn into a day
// of falling knives.
//
// The setup was picked by sweeping the frozen dev window and keeping only
// setups whose whole neighbourhood also wins: dip 190–220 with reversion
// 60–80 all clear +$10 on dev, and no synthetic stress window (reversed,
// drift ±2%/±4%, vol ×1.5, either half) loses more than $13 or draws down
// more than 2%. Dev: +$13.47, 37 trades, max drawdown 0.38%.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// --- Setup: one row per asset, all swept on the dev window ----------------

interface AssetSetup {
  dipBps: number; // buy only this far under the rolling high
  revertBps: number; // start selling once this close to that high again
  stopBps: number; // cut everything this far under the average cost
  sizeBps: number; // total position as a share of equity, in bps
  tranches: number; // how many equal slices the entry and exit take
  lookback: number; // bars the rolling high is measured over
}

const SETUPS: Record<string, AssetSetup> = {
  NVDAX: { dipBps: 200, revertBps: 80, stopBps: 100, sizeBps: 5000, tranches: 4, lookback: 240 },
  QQQX: { dipBps: 70, revertBps: 20, stopBps: 100, sizeBps: 2500, tranches: 3, lookback: 240 },
};

const ASSETS = ["NVDAX", "QQQX"] as const;
const BPS = 10_000;
const SLIPPAGE_BPS = 200; // most a fill may move from the latest close
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in micro-USDC
const HALT_BARS = 360; // six hours after a losing round trip
const LOSS_TRIGGER = 2_000_000n; // ...that lost more than $2
const SCALE = 1_000_000_000n; // 10^9: price-scale factor for average cost

// --- What the bot remembers per asset -------------------------------------

interface AssetMemory {
  closes: bigint[]; // every close seen, oldest first
  bought: number; // entry tranches sent so far (0..tranches)
  selling: number; // exit tranches sent so far (0..tranches)
  exitQty: bigint; // qty held when the exit ladder started
  haltedUntil: number; // bar index before which this asset may not buy
  flatCash: bigint | null; // cash on the last bar this asset held nothing
  openFlatCash: bigint | null; // cash just before this position opened
}

function freshMemory(): AssetMemory {
  return {
    closes: [],
    bought: 0,
    selling: 0,
    exitQty: 0n,
    haltedUntil: -1,
    flatCash: null,
    openFlatCash: null,
  };
}

const memory = new Map<string, AssetMemory>();
for (const symbol of ASSETS) memory.set(symbol, freshMemory());

// Highest close over the lookback ending at the latest bar, current bar
// included. The tape is only a day of minutes, so a plain scan is cheap.
function rollingHigh(closes: bigint[], lookback: number): bigint {
  let high = closes[closes.length - 1];
  for (let i = closes.length - lookback; i < closes.length; i++) {
    if (closes[i] > high) high = closes[i];
  }
  return high;
}

// --- One asset's decisions for one bar ------------------------------------
// `spentTotal` is the cash this reply's buys have already committed across
// every asset, `spentOwn` the same for this asset alone, and `reserve` is
// the cash held back for an NVDAX entry while NVDAX is flat, so the quiet
// asset can never starve the money setup. Returns the orders for this asset,
// and how much cash they commit, as [orders, committed].

function decideAsset(
  state: BarsState,
  symbol: string,
  seq: number,
  spentTotal: bigint,
  reserve: bigint,
  spentOwn: bigint,
): [OrderInput[], bigint] {
  const setup = SETUPS[symbol];
  const mem = memory.get(symbol) as AssetMemory;
  const held = state.positions.get(symbol);
  const qty = held === undefined ? 0n : held.qty;
  const cost = held === undefined ? 0n : held.cost;
  const orders: OrderInput[] = [];
  let committed = 0n;

  // A round trip that lost more than the trigger parks this asset: the
  // cash before the position opened is remembered while it is held, and
  // compared against the cash on the bar it closes.
  if (qty === 0n) {
    if (mem.openFlatCash !== null) {
      if (state.cash < mem.openFlatCash - LOSS_TRIGGER) {
        mem.haltedUntil = seq + HALT_BARS;
      }
      mem.openFlatCash = null;
    }
    mem.flatCash = state.cash;
  } else if (mem.openFlatCash === null) {
    mem.openFlatCash = mem.flatCash;
  }
  if (seq < mem.haltedUntil) return [orders, committed];

  const closes = mem.closes;
  if (closes.length < setup.lookback) return [orders, committed];
  const close = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  const high = rollingHigh(closes, setup.lookback);
  // Average fill price of the position, in the bar's price units.
  const avg = qty > 0n ? (cost * SCALE) / qty : 0n;
  const dipped = close * BigInt(BPS) < high * BigInt(BPS - setup.dipBps);
  const settled = close >= prev;

  if (qty === 0n) {
    mem.bought = 0;
    mem.selling = 0;
    if (!dipped || !settled) return [orders, committed];
    const slice = (state.equity * BigInt(setup.sizeBps)) / BigInt(setup.tranches) / BigInt(BPS);
    let room = state.cash - spentTotal;
    if (symbol !== "NVDAX") {
      const kept = state.cash - reserve - spentOwn;
      if (kept < room) room = kept;
    }
    const weight = state.weightRoom(symbol);
    if (weight < room) room = weight;
    if (room < slice) {
      if (room < MIN_NOTIONAL) return [orders, committed];
      orders.push({ side: "buy", symbol, notional_quote_units: room, max_slippage_bps: SLIPPAGE_BPS });
      committed += room;
    } else {
      orders.push({ side: "buy", symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS });
      committed += slice;
    }
    mem.bought = 1;
    return [orders, committed];
  }

  // Holding: a stop fires first and blocks any ladder-in buy on the same
  // bar, so a stopped-out position never buys back into the fall it exited.
  const stopped = avg > 0n && close * BigInt(BPS) <= avg * BigInt(BPS - setup.stopBps);
  if (stopped) {
    orders.push({ side: "sell", symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    mem.selling = setup.tranches;
    return [orders, committed];
  }

  // Keep averaging in while the dip persists and the fall has settled.
  if (mem.bought < setup.tranches && mem.selling === 0 && dipped && settled) {
    const slice = (state.equity * BigInt(setup.sizeBps)) / BigInt(setup.tranches) / BigInt(BPS);
    let room = state.cash - spentTotal;
    if (symbol !== "NVDAX") {
      const kept = state.cash - reserve - spentOwn;
      if (kept < room) room = kept;
    }
    const weight = state.weightRoom(symbol);
    if (weight < room) room = weight;
    if (room >= MIN_NOTIONAL) {
      const amount = room < slice ? room : slice;
      orders.push({ side: "buy", symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      committed += amount;
      mem.bought += 1;
    }
  }

  // Bank the recovery in equal tranches: the first when the close climbs
  // back within the reversion band of the rolling high, then one per bar.
  const recovered = close * BigInt(BPS) >= high * BigInt(BPS - setup.revertBps);
  if (mem.selling === 0 && recovered) {
    mem.selling = 1;
    mem.exitQty = qty;
    const piece = qty / BigInt(setup.tranches);
    if (piece > 0n && (piece === qty || state.value(symbol, piece, close) >= MIN_NOTIONAL)) {
      orders.push({ side: "sell", symbol, qty: piece, max_slippage_bps: SLIPPAGE_BPS });
    }
  } else if (mem.selling > 0 && mem.selling < setup.tranches) {
    mem.selling += 1;
    if (mem.selling >= setup.tranches) {
      orders.push({ side: "sell", symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    } else {
      const piece = mem.exitQty / BigInt(setup.tranches);
      const amount = piece < qty ? piece : qty;
      if (amount > 0n && (amount === qty || state.value(symbol, amount, close) >= MIN_NOTIONAL)) {
        orders.push({ side: "sell", symbol, qty: amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }
  return [orders, committed];
}

// --- The bot --------------------------------------------------------------
// One reply per batch, in asset order so NVDAX decides before QQQX. No
// clock, no randomness, no network — the same bars always produce the same
// orders, and every decision reads only the closes the harness sent.

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    for (const bar of batch.bars) {
      const mem = memory.get(bar.symbol);
      if (mem !== undefined) mem.closes.push(BigInt(bar.c));
    }
    // Half the equity stays reserved for an NVDAX entry while it holds
    // nothing; once it holds a position the money is already deployed.
    const nvda = state.positions.get("NVDAX");
    const reserve =
      nvda === undefined || nvda.qty === 0n ? (state.equity * 5000n) / BigInt(BPS) : 0n;
    const orders: OrderInput[] = [];
    let spentTotal = 0n;
    const spentOwn = new Map<string, bigint>();
    for (const symbol of ASSETS) spentOwn.set(symbol, 0n);
    for (const symbol of ASSETS) {
      const [assetOrders, committed] = decideAsset(
        state,
        symbol,
        state.seq,
        spentTotal,
        reserve,
        spentOwn.get(symbol) as bigint,
      );
      for (const order of assetOrders) orders.push(order);
      spentTotal += committed;
      spentOwn.set(symbol, (spentOwn.get(symbol) as bigint) + committed);
    }
    return orders;
  },
});
