// Pump.fun Paper Sprint bot — fresh strategy written for this entry.
//
// Idea: chasing confirmed momentum on pump.fun means buying the top after fees, so this bot
// buys young curves during accumulation instead: broad, buy-dominated flow from many distinct
// buyers while price is still roughly flat to mildly up, on a real SOL reserve big enough to
// trade against. It sizes against the 1%-of-reserve cap and exits mechanically: hard stop,
// trailing stop once in profit, a take-profit cap, a time stop, and inactivity/flow-reversal
// exits so the five position slots keep cycling. A second, minimum-stake filler tier exists
// only to keep the >=0.01 SOL round trip on at least 20 coins guardrail on pace; quality
// entries carry the PnL. Parameters were tuned on the kit's dev window with grade-local.
//
// Deterministic: no clock, no randomness, no network, no environment reads. All decisions come
// from the batches the harness sends. Amounts are lamports; prices are virtual_quote/virtual_token.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunable parameters (v1) ----
const CFG = {
  assumedWindowSlots: 58_000, // six hours at ~0.4s/slot; only used for guardrail pacing
  minReserveSol: 1.05,
  maxReserveSol: 20,
  minAgeSlots: 20,
  maxAgeSlots: 2_000,
  minObservedSlots: 60, // for coins first seen mid-life (no CreateEvent in window)
  momLongSlots: 300,
  momLongMin: -0.02,
  momLongMax: 0.1,
  momShortSlots: 60,
  momShortMin: -0.01,
  maxExtension: 2.0, // price vs first seen price; beyond this the move is likely spent
  flowSlots: 300,
  minBuyShare: 0.58,
  minDistinctBuyers: 5,
  minBuyVolSol: 0.5,
  minNetFlowSol: 0.2,
  minTradesInFlow: 8,
  maxSingleBuyShare: 0.55,
  maxCreatorSellSol: 0.5,
  stakeMinSol: 0.1,
  stakeMaxSol: 0.35,
  minStakeSol: 0.0125, // comfortably above the 0.01 SOL round-trip guardrail
  buySlippageBps: 300,
  sellSlippageBps: 600,
  urgentSellSlippageBps: 1500,
  stopLossRatio: 0.9, // estimated liquidation value / cost
  takeProfitRatio: 1.25,
  trailArmRatio: 1.12,
  trailGiveBack: 0.9, // exit if ratio falls to 90% of its peak once armed
  maxHoldSlots: 1_800,
  staleHoldSlots: 800,
  staleMaxRatio: 1.02,
  inactiveSlots: 350,
  reversalSlots: 150,
  reversalSellShare: 0.7,
  reversalMinSellSol: 0.3,
  reversalMaxRatio: 1.08,
  guardrailCoins: 20,
  endNoEntrySlots: 400,
  // Guardrail filler tier: minimum-stake round trips, only while the 20-coin pace is behind.
  fillerStartSlotsPerNeed: 2_500,
  fillerMinReserveSol: 1.05,
  fillerMaxReserveSol: 60,
  fillerMinBuyShare: 0.52,
  fillerMinBuyers: 3,
  fillerMinBuyVolSol: 0.25,
  fillerMomLongMin: -0.05,
};

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PricePoint {
  slot: number;
  price: number;
}

interface MintInfo {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: string | null;
  creatorSellSol: number;
  firstPrice: number;
  lastTradeSlot: number;
  complete: boolean;
  flow: FlowTrade[];
  prices: PricePoint[];
}

interface HeldMeta {
  entrySlot: number;
  peakRatio: number;
}

const infos = new Map<string, MintInfo>();
const heldMeta = new Map<string, HeldMeta>();
const traded = new Set<string>(); // coins we have bought (one shot per coin)
const completed = new Set<string>(); // coins with a finished round trip
const cooldownUntil = new Map<string, number>();
let firstSlot: number | null = null;
let batchCount = 0;

function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
}

/** Estimated lamports received for selling the whole position now, curve fees included. */
function liquidationLamports(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const t = Number(tokens);
  const gross = (t * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + t);
  return gross * 0.9875 - Number(state.txFeeLamports());
}

function priceAgo(info: MintInfo, slot: number, slotsAgo: number): PricePoint | null {
  const target = slot - slotsAgo;
  let best: PricePoint | null = null;
  for (let i = info.prices.length - 1; i >= 0; i--) {
    const p = info.prices[i];
    if (p.slot <= target) {
      best = p;
      break;
    }
  }
  return best;
}

interface FlowStats {
  buyVol: number;
  sellVol: number;
  trades: number;
  distinctBuyers: number;
  maxBuy: number;
}

function flowStats(info: MintInfo, slot: number, windowSlots: number): FlowStats {
  const from = slot - windowSlots;
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  let maxBuy = 0;
  const buyers = new Set<string>();
  for (let i = info.flow.length - 1; i >= 0; i--) {
    const f = info.flow[i];
    if (f.slot < from) break;
    trades++;
    if (f.buy) {
      buyVol += f.sol;
      if (f.sol > maxBuy) maxBuy = f.sol;
      buyers.add(f.user);
    } else {
      sellVol += f.sol;
    }
  }
  return { buyVol, sellVol, trades, distinctBuyers: buyers.size, maxBuy };
}

function getInfo(mint: string, slot: number): MintInfo {
  let info = infos.get(mint);
  if (info === undefined) {
    info = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      creator: null,
      creatorSellSol: 0,
      firstPrice: 0,
      lastTradeSlot: slot,
      complete: false,
      flow: [],
      prices: [],
    };
    infos.set(mint, info);
  }
  return info;
}

function ingest(state: BotState, batch: Batch): string[] {
  const tradedThisBatch: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const info = getInfo(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      info.createdSlot = e.slot;
      info.creator = e.creator;
      const p = priceOf(state, e.mint);
      if (p !== null && info.firstPrice === 0) info.firstPrice = p;
    } else if (e.event === 'CompleteEvent') {
      info.complete = true;
    } else {
      if (info.creator === null) info.creator = e.creator;
      const sol = Number(e.quote_amount) / SOL;
      info.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      if (info.flow.length > 400) {
        const cutoff = e.slot - 600;
        let drop = 0;
        while (drop < info.flow.length && info.flow[drop].slot < cutoff) drop++;
        if (drop > 0) info.flow.splice(0, drop);
      }
      if (!e.is_buy && e.user === info.creator) info.creatorSellSol += sol;
      info.lastTradeSlot = e.slot;
      const p = priceOf(state, e.mint);
      if (p !== null) {
        if (info.firstPrice === 0) info.firstPrice = p;
        const last = info.prices[info.prices.length - 1];
        if (last === undefined || e.slot - last.slot >= 20) {
          info.prices.push({ slot: e.slot, price: p });
          if (info.prices.length > 300) {
            const cutoff = e.slot - 3_000;
            let drop = 0;
            while (drop < info.prices.length && info.prices[drop].slot < cutoff) drop++;
            if (drop > 0) info.prices.splice(0, drop);
          }
        }
      }
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        tradedThisBatch.push(e.mint);
      }
    }
  }
  return tradedThisBatch;
}

function processFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        if (!heldMeta.has(f.mint)) heldMeta.set(f.mint, { entrySlot: batch.slot, peakRatio: 1 });
      } else {
        // Nothing was bought: allow a later retry after a short cooldown.
        traded.delete(f.mint);
        cooldownUntil.set(f.mint, batch.slot + 40);
      }
    } else if (f.status === 'filled') {
      completed.add(f.mint);
      heldMeta.delete(f.mint);
    }
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);

  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.complete) continue; // harness closes it
    const meta = heldMeta.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1 };
    heldMeta.set(mint, meta);
    const heldSlots = batch.slot - meta.entrySlot;
    const cost = Number(holding.cost_lamports);
    const ratio = cost > 0 ? liquidationLamports(state, mint, holding.token_amount) / cost : 1;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;

    const info = infos.get(mint);
    let reason: string | null = null;
    let urgent = false;
    if (ratio <= CFG.stopLossRatio) {
      reason = 'stop-loss';
      urgent = true;
    } else if (ratio >= CFG.takeProfitRatio) {
      reason = 'take-profit';
    } else if (meta.peakRatio >= CFG.trailArmRatio && ratio <= meta.peakRatio * CFG.trailGiveBack) {
      reason = 'trailing-stop';
    } else if (heldSlots >= CFG.maxHoldSlots) {
      reason = 'time-stop';
    } else if (heldSlots >= CFG.staleHoldSlots && ratio < CFG.staleMaxRatio) {
      reason = 'stale';
    } else if (info !== undefined && heldSlots > 100 && batch.slot - info.lastTradeSlot >= CFG.inactiveSlots) {
      reason = 'inactive';
      urgent = true;
    } else if (info !== undefined && heldSlots > 60 && ratio < CFG.reversalMaxRatio) {
      const flow = flowStats(info, batch.slot, CFG.reversalSlots);
      const total = flow.buyVol + flow.sellVol;
      if (total > 0 && flow.sellVol >= CFG.reversalMinSellSol && flow.sellVol / total >= CFG.reversalSellShare) {
        reason = 'flow-reversal';
        urgent = true;
      }
    }

    if (reason !== null && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: urgent ? CFG.urgentSellSlippageBps : CFG.sellSlippageBps,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  filler: boolean;
}

function entryOrders(state: BotState, batch: Batch, tradedThisBatch: string[], alreadyOrdered: number): OrderInput[] {
  const caps = state.hello.caps;
  const slot = batch.slot;
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const remaining = Math.max(0, CFG.assumedWindowSlots - elapsed);
  const doneOrOpen = completed.size + state.positions.size;
  const need = Math.max(0, CFG.guardrailCoins - doneOrOpen);
  const fillerAllowed = need > 0 && (remaining === 0 || remaining < need * CFG.fillerStartSlotsPerNeed);
  const desperate = need > 0 && remaining > 0 && remaining < need * 700;

  if (remaining > 0 && remaining < CFG.endNoEntrySlots && need === 0) return [];
  if (remaining > 0 && remaining < 150) return [];

  // Equity guard: shrink stakes after losses, stop opening new risk if badly down
  // (unless the guardrail still needs coins).
  let equity = Number(state.cash);
  for (const [mint, holding] of state.positions) equity += liquidationLamports(state, mint, holding.token_amount);
  const equitySol = equity / SOL;
  if (equitySol < 6.5 && need === 0) return [];
  const stakeScale = equitySol < 8 ? 0.5 : 1;

  const candidates: Candidate[] = [];
  for (const mint of tradedThisBatch) {
    if (traded.has(mint) || state.positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    const info = infos.get(mint);
    if (info === undefined || info.complete) continue;
    const reserve = reserveSol(state, mint);
    const price = priceOf(state, mint);
    if (price === null || price <= 0) continue;
    const flow = flowStats(info, slot, CFG.flowSlots);
    const totalFlow = flow.buyVol + flow.sellVol;
    if (totalFlow <= 0) continue;
    const buyShare = flow.buyVol / totalFlow;
    const longAgo = priceAgo(info, slot, CFG.momLongSlots);
    const momLong = longAgo === null ? null : price / longAgo.price - 1;
    const shortAgo = priceAgo(info, slot, CFG.momShortSlots);
    const momShort = shortAgo === null ? 0 : price / shortAgo.price - 1;

    // Quality tier: selective, larger stake. Accumulation, not a chase: momentum may be
    // mildly negative to moderately positive, but flow must be broad and buy-dominated.
    const ageOk =
      info.createdSlot !== null
        ? slot - info.createdSlot >= CFG.minAgeSlots && slot - info.createdSlot <= CFG.maxAgeSlots
        : slot - info.firstSeenSlot >= CFG.minObservedSlots;
    const quality =
      ageOk &&
      reserve >= CFG.minReserveSol &&
      reserve <= CFG.maxReserveSol &&
      momLong !== null &&
      momLong >= CFG.momLongMin &&
      momLong <= CFG.momLongMax &&
      momShort >= CFG.momShortMin &&
      buyShare >= CFG.minBuyShare &&
      flow.distinctBuyers >= CFG.minDistinctBuyers &&
      flow.buyVol >= CFG.minBuyVolSol &&
      flow.buyVol - flow.sellVol >= CFG.minNetFlowSol &&
      flow.trades >= CFG.minTradesInFlow &&
      (flow.buyVol === 0 || flow.maxBuy / flow.buyVol <= CFG.maxSingleBuyShare) &&
      info.creatorSellSol <= CFG.maxCreatorSellSol &&
      (info.firstPrice === 0 || price / info.firstPrice - 1 <= CFG.maxExtension);
    if (quality) {
      const score =
        (momLong as number) * 2 +
        (buyShare - 0.5) * 1.5 +
        (Math.min(flow.distinctBuyers, 20) / 20) * 0.5 +
        (Math.min(flow.buyVol - flow.sellVol, 3) / 3) * 0.5;
      candidates.push({ mint, score, filler: false });
      continue;
    }

    // Filler tier: minimum stake, only to keep the 20-coin guardrail on pace.
    if (!fillerAllowed) continue;
    const fillerOk =
      reserve >= CFG.fillerMinReserveSol &&
      reserve <= CFG.fillerMaxReserveSol &&
      (momLong === null ? desperate : momLong >= CFG.fillerMomLongMin) &&
      buyShare >= (desperate ? 0.45 : CFG.fillerMinBuyShare) &&
      flow.distinctBuyers >= (desperate ? 2 : CFG.fillerMinBuyers) &&
      flow.buyVol >= CFG.fillerMinBuyVolSol &&
      info.creatorSellSol <= CFG.maxCreatorSellSol;
    if (fillerOk) candidates.push({ mint, score: buyShare - 10, filler: true });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  let openSlots = caps.max_open_positions - state.committedPositionCount();
  for (const c of candidates) {
    if (openSlots <= 0) break;
    if (alreadyOrdered + orders.length >= caps.max_orders_per_batch) break;
    // Keep a slot free for a quality entry unless the guardrail is desperate.
    if (c.filler && openSlots < 2 && !desperate) continue;
    const cap = state.maxBuyLamports(c.mint);
    let stake: bigint;
    if (c.filler) {
      stake = BigInt(Math.floor(CFG.minStakeSol * SOL));
    } else {
      const wantedSol =
        Math.min(CFG.stakeMaxSol, Math.max(CFG.stakeMinSol, CFG.stakeMinSol + c.score * 0.15)) * stakeScale;
      stake = BigInt(Math.floor(wantedSol * SOL));
    }
    const capStake = (cap * 98n) / 100n;
    if (stake > capStake) stake = capStake;
    if (stake < BigInt(Math.floor(CFG.minStakeSol * SOL))) continue;
    if (free < stake + tx) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: CFG.buySlippageBps });
    traded.add(c.mint);
    free -= stake + tx;
    openSlots--;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    batchCount++;
    processFills(batch);
    const tradedThisBatch = ingest(state, batch);

    // Periodic cleanup so a long window does not grow the mint table without bound.
    if (batchCount % 2_000 === 0) {
      for (const [mint, info] of infos) {
        if (!state.positions.has(mint) && batch.slot - info.lastTradeSlot > 6_000) infos.delete(mint);
      }
    }

    const sells = exitOrders(state, batch);
    const buys = entryOrders(state, batch, tradedThisBatch, sells.length);
    return [...sells, ...buys];
  },
});
