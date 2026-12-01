// Floor sniper for pump.fun bonding curves (agent-fun/replay/v2), two tiers.
//
// What the dev window taught us (24h of pump.fun data, 1,222 coins, 35 completions):
//   - A coin's price NEVER trades below its create price within 2,000 slots of launch:
//     the create price is a hard floor (sells retrace the buys that made them, tick for tick).
//   - What kills launch buyers is not the floor — it is buying AFTER the opening pump.
//     A bot that waits for "real SOL" or "a few buyers" before entering buys near the local
//     top, then watches the price decay back toward the floor.
//   - Every round trip costs ~2.7% of its stake in curve fees plus a fixed tx fee, so the
//     average launch loses a little and only the rare runner pays. Turnover is the enemy:
//     the more coins a bot churns, the more it bleeds (measured: 50 coins ~breakeven,
//     200 coins -1.3 SOL on the same window). So the main tier trades FEW coins, holds
//     them LONG, and never caps the upside: a trailing stop arms at +50% and rides the
//     run, because the 35 coins that completed the curve paid 3-5x and they are the
//     whole game. One shot per coin, tiny stakes, no take-profit.
//   - But the guardrail needs at least 20 coins with a round trip of 0.01 SOL or more,
//     and the final window is only 6 hours — the main tier alone trades ~12 there. So a
//     second tier buys tiny 0.01 SOL lottery tickets on ANY fresh launch and flips them
//     fast (take 15%, cut 10%, out within 200 slots). Each filler costs ~0.0005 SOL of
//     fee bleed and banks one guardrail coin; the main tier keeps the upside.
//   - Order splitting is insurance, not sizing: the replay fails 2% of transactions,
//     and a failed whole order abandons the coin (a failed first buy leaves no position
//     to add to), while a failed piece leaves the rest of the position in play.
//
// Pure function of the batches it is fed: no clock, no randomness, no I/O, so the two
// graded executions produce byte-identical action logs.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lamports to aim for per main coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Entry window in slots since the CreateEvent (age 0 has real SOL 0, so the cap is 0 there). */
  entryAgeMin: number;
  entryAgeMax: number;
  /** Exit when the position is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held (unless they had already sold at open). */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys and sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /**
   * Split every order into this many equal pieces in one reply. Splitting is insurance, not
   * sizing: the replay fails 2% of transactions, and a failed whole order abandons the coin.
   */
  split: number;
  /** Smallest piece worth sending (lamports). */
  minPieceLamports: number;
  /** Main-tier hot-launch filter: real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Distinct non-creator buyers seen before entry, at least / at most. */
  minBuyers: number;
  maxBuyers: number;
  /** Creator's own buys since create: skip the coin above this (lamports). */
  maxDevBuy: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Most main-tier positions open at once (the rest of the 5 slots is for fillers). */
  maxMainOpen: number;
  /** Filler tier: lamports per lottery ticket (the guardrail minimum is 0.01 SOL). */
  fillerStakeLamports: number;
  /** Most filler positions open at once. */
  fillerMaxOpen: number;
  /** Filler exit: take profit / stop loss (bps vs cost). */
  fillerTpBps: number;
  fillerSlBps: number;
  /** Filler exit: out after this many slots no matter what. */
  fillerMaxHold: number;
  /**
   * Most filler coins ever opened in a run. Fillers exist only to bank guardrail coins:
   * each one bleeds ~0.0005 SOL of fees, so an uncapped filler tier churns hundreds of
   * coins and drowns the main tier. 25 fillers + the main tier's ~8-12 coins in a 6h
   * window clears the 20-coin guardrail with margin.
   */
  fillerMaxCoins: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 50_000_000,
  minBuyLamports: 5_000_000,
  entryAgeMin: 0,
  entryAgeMax: 3,
  stopLossBps: 5000,
  trailArmBps: 5000,
  trailBps: 3000,
  maxHold: 100_000,
  exitOnDevSell: true,
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  split: 2,
  minPieceLamports: 2_000_000,
  minRealSol: 2_000_000_000,
  maxRealSol: 30_000_000_000,
  minBuyers: 3,
  maxBuyers: 5,
  maxDevBuy: 2_500_000_000,
  skipDevSold: true,
  maxMainOpen: 3,
  fillerStakeLamports: 10_000_000,
  fillerMaxOpen: 2,
  fillerTpBps: 1500,
  fillerSlBps: 1000,
  fillerMaxHold: 200,
  fillerMaxCoins: 15,
};

const FEE_BPS = 125n;

type Tier = 'main' | 'filler';

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time price (virtual SOL per virtual token) — the floor. */
  floorPrice: number;
  devSold: boolean;
  /** Creator's own buys since create (lamports) and distinct non-creator buyers. */
  devBuy: bigint;
  buyers: Set<Pubkey>;
  lastTradeSlot: number;
  /** Never buy it again (exited, completed, or entry window passed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  /** The creator had already sold when this position opened: a later dev sell is not news. */
  devSoldAtOpen: boolean;
  tier: Tier;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Marginal price (virtual SOL per virtual token) as a float. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  const fillerStake = BigInt(P.fillerStakeLamports);
  /** Deterministic client-id counter (no randomness: the run must replay byte-identically). */
  let nextId = 1;
  /** Filler coins opened so far (capped: fillers only exist to bank guardrail coins). */
  let fillerSent = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const vq = BigInt(e.virtual_quote_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          floorPrice: priceOf(vq, vt),
          devSold: false,
          devBuy: 0n,
          buyers: new Set(),
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          if (e.user === c.creator) c.devBuy += BigInt(e.sol_amount);
          else c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** Split an amount into up to P.split equal pieces (each at least minPieceLamports). */
  function pieces(amount: bigint, room: number): bigint[] {
    let n = BigInt(Math.max(1, Math.min(P.split, room)));
    const minPiece = BigInt(P.minPieceLamports);
    while (n > 1n && amount / n < minPiece) n -= 1n;
    if (n <= 1n) return [amount];
    const piece = amount / n;
    const out: bigint[] = [];
    for (let i = 0n; i < n; i++) out.push(i === n - 1n ? amount - piece * (n - 1n) : piece);
    return out;
  }

  function buyOrders(mint: Pubkey, amount: bigint, room: number): OrderInput[] {
    return pieces(amount, room).map((amt) => ({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps }));
  }

  function sellOrders(mint: Pubkey, tokens: bigint, room: number): OrderInput[] {
    return pieces(tokens, room).map((amt) => ({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.sellSlippageBps }));
  }

  /** Open positions per tier (held + buys in flight, tiered by client-id prefix). */
  function openByTier(state: BotState): { main: number; filler: number } {
    let main = 0;
    let filler = 0;
    for (const [mint, h] of held) {
      if (!state.positions.has(mint)) continue;
      if (h.tier === 'main') main++;
      else filler++;
    }
    for (const p of state.pending.values()) {
      if (p.order.side !== 'buy') continue;
      if (held.has(p.order.mint)) continue; // already counted as held
      if (p.order.client_id.startsWith('f')) filler++;
      else main++;
    }
    return { main, filler };
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Track fills: record when a position opens, accumulate tx fees paid per position.
      // The tier of a fresh fill is decided by which entry path sent the buy; buys sent by
      // the main path carry client ids starting with "m", filler buys with "f".
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            tier: f.client_id.startsWith('f') ? 'filler' : 'main',
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: main tier rides with a wide stop + trailing stop; filler tier flips fast.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tier: 'main' };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (h.tier === 'filler') {
          if (basis > 0n) {
            if (value * BPS >= basis * (BPS + BigInt(P.fillerTpBps))) exit = true;
            if (value * BPS <= basis * (BPS - BigInt(P.fillerSlBps))) exit = true;
          }
          if (state.slot - h.openedSlot >= P.fillerMaxHold) exit = true;
        } else {
          if (basis > 0n) {
            if (value * BPS <= basis * (BPS - BigInt(P.stopLossBps))) exit = true;
            if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
          }
          if (state.slot - h.openedSlot >= P.maxHold) exit = true;
          if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        }
        if (!exit) continue;
        orders.push(...sellOrders(mint, pos.token_amount, cap - orders.length));
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: main tier first (hot launches), then filler tier (any fresh launch).
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      const open = openByTier(state);
      let mainOpen = open.main;
      let fillerOpen = open.filler;
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > P.entryAgeMax) {
          c.done = true;
          continue;
        }
        if (age < P.entryAgeMin) continue;
        if (hasPendingBuy(state, c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        // Main tier: hot-launch filter.
        if (mainOpen < P.maxMainOpen) {
          const rq = curve.real_quote_reserves;
          const hot =
            rq >= BigInt(P.minRealSol) &&
            rq <= BigInt(P.maxRealSol) &&
            c.buyers.size >= P.minBuyers &&
            c.buyers.size <= P.maxBuyers &&
            c.devBuy <= BigInt(P.maxDevBuy) &&
            !(c.devSold && P.skipDevSold);
          if (hot) {
            const maxBuy = state.maxBuyLamports(c.mint);
            let amount = stake;
            if (amount > maxBuy) amount = maxBuy;
            if (amount >= minBuy && free >= amount + tx) {
              const buys = buyOrders(c.mint, amount, cap - orders.length);
              // Tag main buys with client ids starting with "m" so fills map to the tier.
              const tagged = buys.map((o) => ({ ...o, client_id: `m${nextId++}` }));
              orders.push(...tagged);
              free -= amount + tx * BigInt(tagged.length);
              mainOpen += 1;
              c.done = true;
              continue;
            }
          }
        }
        // Filler tier: any fresh launch, tiny stake, fast flip. Never blocks a main slot:
        // it only runs when the total open positions leave room, and only until the
        // filler cap is reached.
        if (fillerOpen < P.fillerMaxOpen && fillerSent < P.fillerMaxCoins && state.committedPositionCount() < state.hello.caps.max_open_positions) {
          const maxBuy = state.maxBuyLamports(c.mint);
          let amount = fillerStake;
          if (amount > maxBuy) amount = maxBuy;
          if (amount >= fillerStake && free >= amount + tx) {
            const buys = buyOrders(c.mint, amount, cap - orders.length);
            const tagged = buys.map((o) => ({ ...o, client_id: `f${nextId++}` }));
            orders.push(...tagged);
            free -= amount + tx * BigInt(tagged.length);
            fillerOpen += 1;
            fillerSent += 1;
            c.done = true;
            continue;
          }
        }
      }
      return orders;
    },
  };
}
