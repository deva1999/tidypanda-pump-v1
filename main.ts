// Two-lane paper trader for the pumpfun-replay/v2 hello/batch/orders protocol.
// Lane one rides curves that are filling up toward graduation while fresh buy
// flow is still arriving. Lane two takes young curves only after a broad crowd
// has already pushed the price up. Both lanes share one exit ladder: a hard
// stop, a trailing give-back rule once a trade has paid, a far take-profit for
// the rare runner, and time stops so capital keeps recycling into new coins.
// Everything is a pure function of the batch stream: no clock, no randomness,
// so the two verification executions agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 54_000; // six hours of 0.4s slots, used only for pacing
const ROUND_TRIP_GOAL = 24; // guardrail is 20 distinct coins; keep a buffer
const RECENT_SPAN = 300; // slots of flow that count as "still arriving"
const EQUITY_GUARD_SOL = 8.0; // below this, protect what is left of the 10 SOL

interface Flow {
  slot: number;
  bought: number;
  sold: number;
}

interface CoinWatch {
  bornSlot: number;
  firstQuote: number;
  lastQuote: number;
  highestQuote: number;
  crowd: Set<string>;
  buySol: number;
  sellSol: number;
  flow: Flow[];
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  openedSlot: number;
  bestRatio: number;
  lane: 'graduation' | 'young';
  scaledOut: boolean;
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const finishedCoins = new Set<string>();
const exitSent = new Set<string>();
let startSlot = -1;

function quotePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = {
      bornSlot: slot,
      firstQuote: 0,
      lastQuote: 0,
      highestQuote: 0,
      crowd: new Set<string>(),
      buySol: 0,
      sellSol: 0,
      flow: [],
      entries: 0,
      lastExitSlot: -10_000,
    };
    watch.set(mint, w);
  }
  return w;
}

function recentFlow(w: CoinWatch, slot: number): { buyShare: number; buySol: number } {
  let bought = 0;
  let sold = 0;
  for (const f of w.flow) {
    if (slot - f.slot > RECENT_SPAN) continue;
    bought += f.bought;
    sold += f.sold;
  }
  const total = bought + sold;
  return { buyShare: total > 0 ? bought / total : 0, buySol: bought };
}

function pruneFlow(w: CoinWatch, slot: number): void {
  let drop = 0;
  while (drop < w.flow.length && slot - w.flow[drop].slot > RECENT_SPAN * 2) drop += 1;
  if (drop > 0) w.flow.splice(0, drop);
}

function accountEquitySol(state: BotState): number {
  let equity = Number(state.cash) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const mark = quotePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    equity += (Number(holding.token_amount) * mark) / LAMPORTS;
  }
  return equity;
}

interface Candidate {
  mint: string;
  lane: 'graduation' | 'young';
  score: number;
  sizeSol: number;
}

function judgeCandidate(
  mint: string,
  realSol: number,
  ageSlots: number,
  trades: number,
  w: CoinWatch,
  slot: number,
  urgency: number,
): Candidate | null {
  const totalSol = w.buySol + w.sellSol;
  if (totalSol <= 0) return null;
  const lifetimeBuyShare = w.buySol / totalSol;
  const recent = recentFlow(w, slot);
  const lift = w.firstQuote > 0 ? w.lastQuote / w.firstQuote : 0;
  const offHigh = w.highestQuote > 0 ? w.lastQuote / w.highestQuote : 0;
  const crowdSize = w.crowd.size;

  // Relaxation ladder: urgency 0 is the strict book, 1 and 2 loosen the
  // evidence bar when the round-trip pace is behind the window clock.
  // The strict book is young-curve only in practice: buying a curve that is
  // already filling toward graduation paid for other people's exit in the
  // dev window, so that lane now demands overwhelming fresh flow.
  const crowdBar = [30, 18, 8][urgency];
  const shareBar = [0.9, 0.8, 0.65][urgency];
  const recentBar = [0.75, 0.65, 0.55][urgency];
  const liftBar = [2.2, 1.5, 1.1][urgency];
  const tradesBar = [40, 25, 12][urgency];
  const ageBar = [1_800, 3_600, 9_000][urgency];
  const realCap = [20, 40, 80][urgency];

  const graduationShape =
    realSol >= 45 &&
    realSol <= 80 &&
    trades >= 140 &&
    crowdSize >= 70 &&
    lifetimeBuyShare >= 0.9 &&
    recent.buyShare >= 0.85 &&
    recent.buySol >= 4 &&
    offHigh >= 0.97;

  const youngShape =
    ageSlots <= ageBar &&
    realSol >= 3 &&
    realSol <= realCap &&
    trades >= tradesBar &&
    crowdSize >= crowdBar &&
    lifetimeBuyShare >= shareBar &&
    recent.buyShare >= recentBar &&
    lift >= liftBar;

  if (!graduationShape && !youngShape) return null;

  const lane: Candidate['lane'] = graduationShape ? 'graduation' : 'young';
  const graduationPull = lane === 'graduation' ? Math.min(realSol, 85) / 85 : 0;
  const score =
    Math.log1p(crowdSize) * 2 +
    lifetimeBuyShare * 3 +
    recent.buyShare * 2 +
    Math.min(recent.buySol, 6) * 0.35 +
    graduationPull * 2.5 +
    Math.min(lift, 5) * 0.3;
  const sizeSol = lane === 'graduation' ? 0.2 : 0.15;
  return { mint, lane, score, sizeSol };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];

    // Fold every trade in this batch into the per-coin watch table.
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const w = watchFor(event.mint, slot);
      const price = quotePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (price > 0) {
        if (w.firstQuote === 0) w.firstQuote = price;
        w.lastQuote = price;
        if (price > w.highestQuote) w.highestQuote = price;
      }
      const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
      if (event.is_buy) {
        w.crowd.add(event.user);
        w.buySol += sol;
        w.flow.push({ slot, bought: sol, sold: 0 });
      } else {
        w.sellSol += sol;
        w.flow.push({ slot, bought: 0, sold: sol });
      }
      pruneFlow(w, slot);
    }

    for (const fill of batch.fills) {
      if (fill.side === 'sell') exitSent.delete(fill.mint);
      if (fill.status === 'filled' && fill.side === 'sell') finishedCoins.add(fill.mint);
    }

    // Exits before entries, so a freed slot can be reused in the same reply.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let trade = open.get(mint);
      if (!trade) {
        trade = { openedSlot: slot, bestRatio: 1, lane: 'young', scaledOut: false };
        open.set(mint, trade);
      }
      const mark = quotePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueSol = (Number(holding.token_amount) * mark) / LAMPORTS;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (ratio > trade.bestRatio) trade.bestRatio = ratio;
      const heldFor = slot - trade.openedSlot;
      const giveBack = trade.bestRatio > 0 ? ratio / trade.bestRatio : 1;

      // Bank half of a trade that has nearly doubled; the remainder keeps
      // the tail exposure that pays for the many small stops, at half risk.
      if (ratio >= 3.4 && !trade.scaledOut && !exitSent.has(mint)) {
        trade.scaledOut = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount / 2n,
          max_slippage_bps: 2_000,
        });
        continue;
      }

      const exitNow =
        ratio <= 0.87 ||
        ratio >= 3.8 ||
        (trade.bestRatio >= 1.5 && giveBack <= 0.68) ||
        heldFor >= 6_500 ||
        (heldFor >= 2_400 && ratio < 0.99);
      if (exitNow && !exitSent.has(mint)) {
        exitSent.add(mint);
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 2_000,
        });
        open.delete(mint);
        const w = watch.get(mint);
        if (w) w.lastExitSlot = slot;
      }
    }

    // Pacing: how far behind the round-trip goal is the window clock?
    const elapsed = slot - startSlot;
    const committed = state.committedPositionCount();
    const done = finishedCoins.size;
    const expectedByNow = Math.min(ROUND_TRIP_GOAL, (elapsed / WINDOW_SLOTS) * ROUND_TRIP_GOAL);
    let urgency = 0;
    if (done + committed < ROUND_TRIP_GOAL && elapsed > 18_000 && done + committed < expectedByNow * 0.75) urgency = 1;
    if (elapsed > 32_000 && done + committed < ROUND_TRIP_GOAL - 4) urgency = 2;

    const room = state.hello.caps.max_open_positions - committed;
    if (room > 0 && accountEquitySol(state) > EQUITY_GUARD_SOL) {
      const candidates: Candidate[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint)) continue;
        const w = watch.get(mint);
        if (!w || w.entries >= 1) continue;
        if (slot - w.lastExitSlot < 900) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        // A coin first seen mid-life has no trustworthy age or lift: its
        // "first" price is wherever the window happened to catch it, and
        // dev grading showed those entries are mostly other people's exits.
        if (curve.created_slot === null) continue;
        const ageSlots = slot - curve.created_slot;
        const judged = judgeCandidate(mint, realSol, ageSlots, curve.trades, w, slot, urgency);
        if (judged) candidates.push(judged);
      }
      candidates.sort((a, b) => b.score - a.score);

      let seats = room;
      for (const cand of candidates) {
        if (seats <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
        const spendSol = Math.min(cand.sizeSol, capSol * 0.92);
        if (spendSol < 0.025) continue;
        if (spendSol * LAMPORTS > Number(state.freeCashLamports())) continue;
        const w = watch.get(cand.mint);
        if (w) w.entries += 1;
        open.set(cand.mint, { openedSlot: slot, bestRatio: 1, lane: cand.lane, scaledOut: false });
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(spendSol * LAMPORTS)),
          max_slippage_bps: 1_000,
        });
        seats -= 1;
      }
    }

    return orders;
  },
});
