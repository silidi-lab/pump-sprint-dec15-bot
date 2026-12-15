// Strategy for the Pump.fun 6H paper sprint.
//
// Dev-window lesson: most fresh curves die, and buying early strength loses
// to fees, the 2-slot latency and dumps. The least-bad pocket was curves
// that had already pulled in a lot of real SOL quickly: still young, many
// distinct recent buyers, net flow strongly positive, price near its recent
// high, creator not dumping. The main lane waits for that proof, buys in
// tranches under the per-batch size cap (1% of real reserve), banks a fast
// take-profit, trails winners, and cuts losers and stale positions.
//
// A tiny probe lane buys 0.012 SOL of liquid young curves and sells as soon
// as the buy lands, keeping the run above the guardrail of a >=0.01 SOL
// round trip on at least 20 coins even in a quiet final window.
//
// Deterministic: no clock, no randomness, no network, no environment.
// Decisions are a pure function of the hello / batch / orders / slot stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minRealSol: number;
  maxRealSol: number;
  maxAgeSlots: number;
  flowWindow: number;
  minFlowSol: number;
  minRecentBuyers: number;
  maxSellRatio: number;
  nearHigh: number;
  targetSol: number;
  firstSol: number;
  addSol: number;
  maxMain: number;
  maxExposureSol: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  buySlippageBps: number;
  probeTargetCoins: number;
}

// Re-tuned on the Dec 15 kit dev window from our own Dec 14 bot, preferring
// settings whose neighbours also did well over the single best cell: a curve
// must already hold 25 SOL of real reserve with 10 SOL of net inflow from at
// least 20 distinct buyers in the last 80 slots and price at its recent
// high; then bank +16% fast, cut at -25% (the -20%..-30% plateau all beat
// the old -35%), size a little larger, and never hold past 400 slots. On
// this dev window that ran about +0.98 SOL over 70 coins, ~9% drawdown.
export const DEFAULT_PARAMS: Params = {
  minRealSol: 25,
  maxRealSol: 75,
  maxAgeSlots: 3000,
  flowWindow: 80,
  minFlowSol: 10,
  minRecentBuyers: 20,
  maxSellRatio: 0.8,
  nearHigh: 0.97,
  targetSol: 0.85,
  firstSol: 0.72,
  addSol: 0.18,
  maxMain: 4,
  maxExposureSol: 3.2,
  takeProfit: 0.16,
  stopLoss: 0.25,
  trailArm: 0.18,
  trailDrop: 0.18,
  maxHoldSlots: 400,
  buySlippageBps: 900,
  probeTargetCoins: 28,
};

const SOL = 1e9;
const CURVE_FEE = 0.0125;
const MIN_BUY_SOL = 0.02;
const PROBE_SOL = 0.012;
const PROBE_MIN_REAL_SOL = 2;
const PROBE_MAX_AGE_SLOTS = 4000;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  creator: string | null;
  trades: TapeTrade[];
  buySol: number;
  sellSol: number;
  devSold: boolean;
  lastTradeSlot: number;
}

interface Held {
  kind: 'main' | 'probe';
  firstSlot: number;
  invested: number;
  peakValue: number;
}

export function createStrategy(p: Params): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  const probeCoins = new Set<Pubkey>();
  const everMain = new Set<Pubkey>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = {
        createdSlot: null,
        creator: null,
        trades: [],
        buySol: 0,
        sellSol: 0,
        devSold: false,
        lastTradeSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch) {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;

      for (const e of batch.events) {
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const sol = Number(e.sol_amount) / SOL;
          const price =
            Number(e.virtual_quote_reserves) /
            Math.max(1, Number(e.virtual_token_reserves));
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
          if (e.is_buy) c.buySol += sol;
          else c.sellSol += sol;
          if (c.creator !== null && e.user === c.creator && !e.is_buy) c.devSold = true;
          c.lastTradeSlot = e.slot;
        }
      }

      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        tradedCoins.add(f.mint);
        if (f.side === 'buy' && !held.has(f.mint)) {
          held.set(f.mint, {
            kind: probeCoins.has(f.mint) && !everMain.has(f.mint) ? 'probe' : 'main',
            firstSlot: now,
            invested: Number(f.quote_lamports) / SOL,
            peakValue: 0,
          });
        } else if (f.side === 'buy') {
          held.get(f.mint)!.invested += Number(f.quote_lamports) / SOL;
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          const pendingBuy = [...state.pending.values()].some(
            (x) => x.order.mint === mint && x.order.side === 'buy',
          );
          if (!pendingBuy) held.delete(mint);
        }
      }

      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const x of state.pending.values()) {
        if (x.order.side === 'sell') pendingSell.add(x.order.mint);
        else pendingBuy.add(x.order.mint);
      }

      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve) return 0;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        return ((tokens * vq) / (vt + tokens) / SOL) * (1 - CURVE_FEE) - txSol;
      };

      const flowOf = (c: Coin, window: number) => {
        let net = 0;
        const buyers = new Set<string>();
        let high = 0;
        let last = 0;
        for (const t of c.trades) {
          if (t.slot <= now - window) continue;
          net += t.buy ? t.sol : -t.sol;
          if (t.buy) buyers.add(t.user);
          if (t.price > high) high = t.price;
          last = t.price;
        }
        return { net, buyers: buyers.size, high, last };
      };

      // Exits first, so a decision to leave is never crowded out by entries.
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        const pos = state.positions.get(mint);
        if (!pos || pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const value = valueOf(mint);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Number(pos.cost_lamports) / SOL;
        const c = coins.get(mint);
        let exit = false;
        if (h.kind === 'probe') exit = true;
        else if (value >= cost * (1 + p.takeProfit)) exit = true;
        else if (value <= cost * (1 - p.stopLoss)) exit = true;
        else if (
          h.peakValue >= cost * (1 + p.trailArm) &&
          value <= h.peakValue * (1 - p.trailDrop)
        )
          exit = true;
        else if (now - h.firstSlot >= p.maxHoldSlots) exit = true;
        else if (c && c.devSold && value < cost) exit = true;
        else if (c && flowOf(c, 60).net < -3) exit = true;
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10_000,
          });
          pendingSell.add(mint);
        }
      }

      let freeSol = Number(state.freeCashLamports()) / SOL;
      let exposure = 0;
      let mainOpen = 0;
      for (const h of held.values()) {
        exposure += h.invested;
        if (h.kind === 'main') mainOpen += 1;
      }
      let slotsFree =
        state.hello.caps.max_open_positions - state.committedPositionCount();

      const sendBuy = (mint: Pubkey, wantSol: number, needsSlot: boolean): boolean => {
        if (orders.length >= orderCap) return false;
        if (needsSlot && slotsFree <= 0) return false;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(wantSol, capSol, freeSol - txSol);
        if (amount < MIN_BUY_SOL) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlippageBps,
        });
        freeSol -= amount + txSol;
        exposure += amount;
        if (needsSlot) slotsFree -= 1;
        pendingBuy.add(mint);
        return true;
      };

      // Add to main positions that are working and still have flow.
      for (const [mint, h] of held) {
        if (h.kind !== 'main' || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (h.invested >= p.targetSol || exposure >= p.maxExposureSol) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        if (valueOf(mint) < (Number(pos.cost_lamports) / SOL) * 0.97) continue;
        const c = coins.get(mint);
        if (!c || flowOf(c, p.flowWindow).net < 0) continue;
        sendBuy(mint, Math.min(p.addSol, p.targetSol - h.invested), false);
      }

      // New main entries, strongest recent flow first. Only mints that
      // traded in this batch can newly qualify, so only those are scanned.
      const touched = [...new Set(batch.events.map((e) => e.mint))];
      if (mainOpen < p.maxMain && exposure < p.maxExposureSol) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        for (const mint of touched) {
          const curve = state.curves.get(mint);
          if (!curve) continue;
          if (curve.complete || held.has(mint) || pendingBuy.has(mint)) continue;
          if (everMain.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
          const c = coins.get(mint);
          if (!c || c.createdSlot === null) continue;
          if (now - c.createdSlot > p.maxAgeSlots) continue;
          if (c.devSold) continue;
          if (c.buySol <= 0 || c.sellSol / c.buySol > p.maxSellRatio) continue;
          const flow = flowOf(c, p.flowWindow);
          if (flow.net < p.minFlowSol || flow.buyers < p.minRecentBuyers) continue;
          if (flow.high <= 0 || flow.last < flow.high * p.nearHigh) continue;
          candidates.push({ mint, score: flow.net + flow.buyers * 0.1 });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (mainOpen >= p.maxMain || exposure >= p.maxExposureSol) break;
          if (sendBuy(cand.mint, p.firstSol, true)) {
            everMain.add(cand.mint);
            mainOpen += 1;
          }
        }
      }

      // Probe lane: one tiny round trip at a time for the coin guardrail.
      const probeDone = [...probeCoins].filter((m) => tradedCoins.has(m)).length;
      const probeOpen = [...held.values()].some((h) => h.kind === 'probe');
      if (probeDone < p.probeTargetCoins && !probeOpen && slotsFree > 0) {
        for (const mint of touched) {
          const curve = state.curves.get(mint);
          if (!curve) continue;
          if (curve.complete || held.has(mint) || pendingBuy.has(mint)) continue;
          if (probeCoins.has(mint) || everMain.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < PROBE_MIN_REAL_SOL) continue;
          const c = coins.get(mint);
          if (!c || c.createdSlot === null) continue;
          if (now - c.createdSlot > PROBE_MAX_AGE_SLOTS) continue;
          if (c.lastTradeSlot < now - 30) continue;
          if (Number(state.maxBuyLamports(mint)) / SOL < PROBE_SOL) continue;
          if (orders.length >= orderCap || freeSol < PROBE_SOL + txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
            max_slippage_bps: p.buySlippageBps,
          });
          probeCoins.add(mint);
          freeSol -= PROBE_SOL + txSol;
          slotsFree -= 1;
          break;
        }
      }

      return orders;
    },
  };
}
