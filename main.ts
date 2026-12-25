// Clean Pump.fun 6H paper-trading bot (agent-fun/replay/v2).
//
// Strategy: ignition ladder with a trailing guard.
//   hello -> batch (slot, events, marks, fills, account) -> orders per batch.
// A tiny probe buys a newborn curve whose first slots already show heavy,
// one-sided inflow; a second-wave probe buys a slightly older curve that is
// still accelerating through mid reserves. While a position's marked value
// stays at or above its cost and flow stays positive, the bot ladders adds
// sized just under the per-batch order cap (1% of real reserve). Exits:
// harvest into deep reserves, hard stop, a latched trailing stop on the
// peak value/cost ratio, a time stop, and a flow-reversal exit. A small
// pacer keeps the distinct-coin round-trip count on schedule for the
// guardrail (>=20 distinct coins, buy >= 0.01 SOL) without flooding equity.
// Deterministic: no clock, no environment, no randomness; every decision is
// a pure function of the batches seen so far.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry probes -------------------------------------------------------
const PROBE_SOL = 0.015; // newborn ignition probe size
const PROBE_MAX_AGE = 3; // slots since CreateEvent
const PROBE_REAL_MIN = 5; // real SOL reserve window for a newborn
const PROBE_REAL_MAX = 15;
const PROBE_FLOW_MIN = 12; // net inflow (SOL) over the flow window
const WAVE_SOL = 0.015; // second-wave momentum probe size
const WAVE_MAX_AGE = 60;
const WAVE_REAL_MIN = 30; // plateau 28-30 in neighbourhood sweeps
const WAVE_REAL_MAX = 65;
const WAVE_FLOW_MIN = 25;
const BUY_SHARE_MIN = 0.85; // buy volume share of the flow window

// ---- ladder adds --------------------------------------------------------
const ADD_EVERY_SLOTS = 2; // minimum spacing between buys on one mint
const ADD_RATIO_MIN = 1.0; // marked value / cost must be in [1, 8]
const ADD_RATIO_MAX = 8;
const ADD_FLOW_MIN = 2; // net inflow (SOL) over the flow window
const ADD_REAL_MIN = 10;
const ADD_FRACTION_OF_REAL = 0.0095; // just under the 1% order cap
const ADD_CAP_FLOOR_SOL = 9; // per-position cost cap: max(9, 60% equity)
const ADD_CAP_EQUITY_SHARE = 0.6;
const ADD_MIN_SOL = 0.01;

// ---- exits --------------------------------------------------------------
const HARVEST_REAL_MIN = 75; // sell into deep reserves
const STOP_RATIO = 0.8; // value/cost hard stop
const TRAIL_ARM_RATIO = 1.2; // peak ratio that arms the trailing stop
const TRAIL_DROP = 0.4; // exit 40% below the latched peak ratio
const TIME_EXIT_SLOTS = 2500; // max holding time
const REVERSAL_FLOW_MAX = -3; // net outflow (SOL) that, with ratio < 1, exits
const EXIT_RETRY_SLOTS = 10; // wait after a rejected/failed sell

// ---- pacer (distinct-coin guardrail) ------------------------------------
const PACER_SOL = 0.012;
const PACER_TARGET_DISTINCT = 26;
const PACER_WINDOW_SLOTS = 36000;
const PACER_MAX_AGE = 60;
const PACER_REAL_MIN = 5;
const PACER_FLOW_MIN = 5;
const PACER_BUY_SHARE_MIN = 0.7;

// ---- shared -------------------------------------------------------------
const FLOW_WINDOW_SLOTS = 180;
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 1000;
const MAX_ORDERS_PER_BATCH = 16;

interface FlowTick {
  slot: number;
  net: number; // signed SOL: +buy, -sell
  buy: number; // buy SOL
  total: number; // buy + sell SOL
}

interface PositionMemory {
  entrySlot: number;
  lastBuySlot: number;
  peakRatio: number;
  exitRetrySlot: number;
}

const flowByMint = new Map<string, FlowTick[]>();
const memoryByMint = new Map<string, PositionMemory>();
const attempted = new Set<string>(); // mints we already sent an entry buy for
const distinctBought = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot: number | null = null;

function lamportsToSol(value: bigint): number {
  return Number(value) / SOL;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.floor(sol * SOL));
}

/** Net flow, buy volume and total volume (SOL) over the trailing window. */
function flowStats(mint: string, slot: number): { net: number; share: number } {
  const ticks = flowByMint.get(mint);
  if (!ticks) return { net: 0, share: 0 };
  const cutoff = slot - FLOW_WINDOW_SLOTS;
  let drop = 0;
  while (drop < ticks.length && ticks[drop].slot <= cutoff) drop++;
  if (drop > 0) ticks.splice(0, drop);
  let net = 0;
  let buy = 0;
  let total = 0;
  for (const tick of ticks) {
    net += tick.net;
    buy += tick.buy;
    total += tick.total;
  }
  return { net, share: total > 0 ? buy / total : 0 };
}

/** Marked value (SOL) of a holding at the curve's virtual-reserve spot price. */
function markedValueSol(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || curve.virtual_token_reserves === 0n) return 0;
  const price =
    Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  return (Number(holding.token_amount) * price) / SOL;
}

function ratioOf(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding || holding.cost_lamports === 0n) return 0;
  return markedValueSol(state, mint) / lamportsToSol(holding.cost_lamports);
}

function equitySol(state: BotState): number {
  let equity = lamportsToSol(state.cash);
  for (const mint of state.positions.keys()) equity += markedValueSol(state, mint);
  return equity;
}

function pendingFor(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint) return true;
  }
  return false;
}

function memoryFor(mint: string, slot: number): PositionMemory {
  let memory = memoryByMint.get(mint);
  if (!memory) {
    memory = { entrySlot: slot, lastBuySlot: slot, peakRatio: 0, exitRetrySlot: 0 };
    memoryByMint.set(mint, memory);
  }
  return memory;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const orderedMints = new Set<string>();

    // Fills first: bookkeeping for entries, distinct count, sell retries.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        if (BigInt(fill.quote_lamports) >= solToLamports(0.01)) {
          distinctBought.add(fill.mint);
        }
        const memory = memoryFor(fill.mint, fill.slot);
        if (memory.peakRatio === 0 && memory.entrySlot > fill.slot) {
          memory.entrySlot = fill.slot;
        }
      } else if (fill.side === 'sell') {
        if (fill.status === 'filled') {
          memoryByMint.delete(fill.mint);
        } else {
          memoryFor(fill.mint, slot).exitRetrySlot = slot + EXIT_RETRY_SLOTS;
        }
      }
    }

    // Fold this slot's trades into the trailing flow window; remember the
    // mints that traded, in first-seen order, as entry candidates.
    const candidateMints: string[] = [];
    const seenCandidate = new Set<string>();
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const amount = Number(BigInt(event.quote_amount)) / SOL;
      const ticks = flowByMint.get(event.mint) ?? [];
      ticks.push({
        slot: event.slot,
        net: event.is_buy ? amount : -amount,
        buy: event.is_buy ? amount : 0,
        total: amount,
      });
      flowByMint.set(event.mint, ticks);
      if (!seenCandidate.has(event.mint)) {
        seenCandidate.add(event.mint);
        candidateMints.push(event.mint);
      }
    }

    const freeCashSol = lamportsToSol(state.freeCashLamports());
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;

    // ---- exits ----------------------------------------------------------
    for (const mint of state.positions.keys()) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      const curve = state.curves.get(mint);
      const holding = state.positions.get(mint);
      if (!curve || !holding || curve.complete || pendingFor(state, mint)) continue;
      const memory = memoryFor(mint, slot);
      if (slot < memory.exitRetrySlot) continue;
      const ratio = ratioOf(state, mint);
      if (ratio > memory.peakRatio) memory.peakRatio = ratio;
      const real = lamportsToSol(curve.real_quote_reserves);
      const flow = flowStats(mint, slot);
      const harvest = real >= HARVEST_REAL_MIN;
      const stopped = ratio < STOP_RATIO;
      const trailed =
        memory.peakRatio >= TRAIL_ARM_RATIO &&
        ratio <= memory.peakRatio * (1 - TRAIL_DROP);
      const timedOut = slot - memory.entrySlot >= TIME_EXIT_SLOTS;
      const reversed = flow.net < REVERSAL_FLOW_MAX && ratio < 1;
      if (harvest || stopped || trailed || timedOut || reversed) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        orderedMints.add(mint);
      }
    }

    // ---- ladder adds ------------------------------------------------------
    const equity = equitySol(state);
    const positionCapSol = Math.max(ADD_CAP_FLOOR_SOL, ADD_CAP_EQUITY_SHARE * equity);
    let cashLeft = freeCashSol;
    for (const mint of state.positions.keys()) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (orderedMints.has(mint) || pendingFor(state, mint)) continue;
      const curve = state.curves.get(mint);
      const holding = state.positions.get(mint);
      if (!curve || !holding || curve.complete) continue;
      const memory = memoryFor(mint, slot);
      if (slot - memory.lastBuySlot < ADD_EVERY_SLOTS) continue;
      const real = lamportsToSol(curve.real_quote_reserves);
      if (real < ADD_REAL_MIN) continue;
      const ratio = ratioOf(state, mint);
      if (ratio < ADD_RATIO_MIN || ratio > ADD_RATIO_MAX) continue;
      if (flowStats(mint, slot).net < ADD_FLOW_MIN) continue;
      const valueSol = markedValueSol(state, mint);
      const size = Math.min(
        ADD_FRACTION_OF_REAL * real,
        positionCapSol - valueSol,
        cashLeft,
      );
      if (size < ADD_MIN_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: solToLamports(size),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      orderedMints.add(mint);
      memory.lastBuySlot = slot;
      cashLeft -= size;
    }

    // ---- entry probes (newborn ignition + second wave) --------------------
    for (const mint of candidateMints) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (committed >= maxPositions) break;
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      if (pendingFor(state, mint) || orderedMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.created_slot === null) continue;
      const age = slot - curve.created_slot;
      const real = lamportsToSol(curve.real_quote_reserves);
      const flow = flowStats(mint, slot);
      if (flow.share < BUY_SHARE_MIN) continue;
      const newborn =
        age <= PROBE_MAX_AGE &&
        real >= PROBE_REAL_MIN &&
        real <= PROBE_REAL_MAX &&
        flow.net >= PROBE_FLOW_MIN;
      const wave =
        age <= WAVE_MAX_AGE &&
        real >= WAVE_REAL_MIN &&
        real <= WAVE_REAL_MAX &&
        flow.net >= WAVE_FLOW_MIN;
      if (!newborn && !wave) continue;
      const size = newborn ? PROBE_SOL : WAVE_SOL;
      if (cashLeft < size) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: solToLamports(size),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      orderedMints.add(mint);
      attempted.add(mint);
      const memory = memoryFor(mint, slot);
      memory.entrySlot = slot;
      memory.lastBuySlot = slot;
      committed++;
      cashLeft -= size;
    }

    // ---- pacer: keep distinct round trips on schedule ---------------------
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(
      PACER_TARGET_DISTINCT,
      Math.floor((PACER_TARGET_DISTINCT * elapsed) / PACER_WINDOW_SLOTS) + 1,
    );
    let distinctSoon = distinctBought.size;
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && !distinctBought.has(pending.order.mint)) {
        distinctSoon++;
      }
    }
    if (
      distinctSoon < paceTarget &&
      committed < maxPositions &&
      orders.length < MAX_ORDERS_PER_BATCH &&
      cashLeft >= PACER_SOL
    ) {
      let bestMint: string | null = null;
      let bestFlow = -Infinity;
      for (const mint of candidateMints) {
        if (attempted.has(mint) || state.positions.has(mint)) continue;
        if (pendingFor(state, mint) || orderedMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        if (slot - curve.created_slot > PACER_MAX_AGE) continue;
        const real = lamportsToSol(curve.real_quote_reserves);
        if (real < PACER_REAL_MIN) continue;
        const flow = flowStats(mint, slot);
        if (flow.net < PACER_FLOW_MIN || flow.share < PACER_BUY_SHARE_MIN) continue;
        if (flow.net > bestFlow) {
          bestFlow = flow.net;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: solToLamports(PACER_SOL),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        attempted.add(bestMint);
        const memory = memoryFor(bestMint, slot);
        memory.entrySlot = slot;
        memory.lastBuySlot = slot;
      }
    }

    return orders;
  },
});
