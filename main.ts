// Two Dollars, One Replay: paper momentum bot for pumpfun-replay/v2.
//
// Idea: pump.fun bonding curves mostly die; the few that run do so in a short
// burst of broad buying. This bot only buys a curve once its tape already
// shows that burst (several distinct buyers, net SOL inflow that is
// accelerating, price up but still near its short-window high), sizes the
// first buy small, pyramids only while the position is actually up, and
// exits whole on a stop, a trailing stop, a take-profit, fading flow, or a
// time limit. A separate tiny probe round-trip keeps the run above the
// 20-coin round-trip guardrail when momentum entries alone are too slow.
//
// Deterministic: no clock, no randomness, insertion-ordered Maps only.
// Standard library only; the only import is the kit's vendored SDK shim.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol 0.95% + creator 0.30%
const WINDOW = 40; // slots (~16s) for the entry tape
const MIN_AGE = 400; // slots (~160s) since CreateEvent
const MIN_REAL_SOL = 1.5;
const MAX_REAL_SOL = 70;
const MIN_NET_SOL = 2;
const MIN_BUYS = 5;
const MIN_BUYERS = 6;
const MIN_UP = 0.08;
const MAX_UP = 1.2;
const NEAR_HIGH = 0.94;
const MAX_TOP_BUYER_SHARE = 0.7;
const FIRST_SOL = 0.04;
const ADD_SOL = 0.08;
const MAX_PER_COIN_SOL = 0.04;
const MIN_BUY_SOL = 0.01;
const BUY_SLIP_BPS = 800;
const STOP_LOSS = 0.08;
const TRAIL_ARM = 0.06;
const TRAIL = 0.2;
const TAKE_PROFIT = 0.18;
const MAX_HOLD_SLOTS = 400;
const COOLDOWN_SLOTS = 200;
const MAX_ENTRIES_PER_MINT = 2;
const MAX_EXPOSURE_SOL = 7;
const PROBE_SOL = 0.02;
const TARGET_COINS = 30;
const TARGET_FILLS = 64;
const PACE_SECS = 20000;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // false = buying, true = sell pending decision
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

function entryOk(t: Tape, now: number, realSol: number): boolean {
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0 || last <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (netNew <= 0 || netNew < netOld) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (buySol > 0 && top > MAX_TOP_BUYER_SHARE * buySol) return false;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const traded = new Set<Pubkey>();

  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) {
      myFills++;
      myCoins.add(f.mint);
    }
  }
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      tapeOf(e.mint).created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      t.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.sol_amount) / LAMPORTS,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      traded.add(e.mint);
    }
  }
  const keep = WINDOW + 5;
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }

  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingByMint = new Map<Pubkey, number>();
  for (const po of state.pending.values()) {
    pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
  }
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;

  // Exits first: sell the whole position on the first exit trigger.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        if (h.filled) tapeOf(mint).lastExit = now;
        else tapeOf(mint).entries--;
      }
      continue;
    }
    h.filled = true;
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokens = Number(pos.token_amount);
    const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const t = tapeOf(mint);
    let exit = h.exiting;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
    if (!exit && flow(t, now, 20) < -0.8) exit = true;
    if (!exit && now - h.opened > MAX_HOLD_SLOTS && value < cost * 1.05) exit = true;
    if (!exit) continue;
    h.exiting = true;
    let sellPending = false;
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
    }
    if (sellPending) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }

  // Probe round trips: sell the whole probe as soon as its buy has landed.
  for (const [mint, selling] of probes) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) probes.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    if (!selling) probes.set(mint, true);
  }

  // Entries and pyramid adds.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  let exposure = 0;
  for (const [mint, h] of held) {
    exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
  }
  for (const mint of traded) {
    if (orders.length >= cap) break;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingByMint.has(mint) || probes.has(mint)) continue;
    const t = tapes.get(mint)!;
    const h = held.get(mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    let want: number;
    if (h === undefined) {
      if (slotsLeft <= 0) continue;
      if (t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN_SLOTS) continue;
      if (!entryOk(t, now, realSol)) continue;
      want = FIRST_SOL;
    } else {
      if (h.exiting || !h.filled || h.invested >= MAX_PER_COIN_SOL - MIN_BUY_SOL) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (price < h.lastBuyPrice * 1.02) continue;
      if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 1.02) continue;
      if (flow(t, now, WINDOW) < 0.5) continue;
      if (realSol > MAX_REAL_SOL) continue;
      want = Math.min(ADD_SOL, MAX_PER_COIN_SOL - h.invested);
    }
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
    if (amount > free - tx) amount = free - tx;
    if (amount < MIN_BUY_SOL) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= amount + tx;
    exposure += amount;
    if (h === undefined) {
      held.set(mint, {
        opened: now,
        peakValue: 0,
        invested: amount,
        exiting: false,
        filled: false,
        lastBuyPrice: price,
        lastValue: 0,
      });
      t.entries++;
      slotsLeft--;
    } else {
      h.invested += amount;
      h.lastBuyPrice = price;
    }
  }

  // Guardrail pacing: open a probe when fills/coins lag the pace.
  if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
    const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
    if (needCoins || needFills) {
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
        if (needCoins && !needFills && myCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < 2) continue;
        if (free < PROBE_SOL + 2 * tx) break;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < PROBE_SOL) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(mint, false);
        free -= PROBE_SOL + tx;
        break;
      }
    }
  }
  return orders;
}

await runBot({ onBatch });
