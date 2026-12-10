// Fresh-launch tape reader for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea, in one paragraph: most new pump.fun coins go nowhere — they sit flat and
// bleed the round-trip fees. A few spike hard within seconds of launch. So this bot
// only buys launches whose opening tape already shows real, broad demand (several
// different wallets buying, buys dominating the early volume, a real SOL reserve
// behind the curve, price up a little but not overheated, creator still holding),
// buys a small fixed stake, and gets out fast: take the whole position at +30%,
// cut it at -5%, sell half at +12% and let the rest ride a trailing stop, never
// hold past 10 slots, and leave at once if the creator sells. A circuit breaker
// stops new entries if equity falls under 9.2 SOL. No clock, no randomness, no
// network — a pure function of the batches it is fed, so two runs agree exactly.
//
// Written from scratch for this entry. The parameter table at the bottom is the
// shipped setting; tools can sweep it by passing a different Params object.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin (each buy is still capped at 1% of real SOL). */
  targetLamports: number;
  /** Smallest single buy worth paying the tx fee for (also the guardrail floor). */
  minBuyLamports: number;
  /** Real SOL reserve needed at decision time (lamports). */
  minRealLamports: number;
  /** Distinct non-creator buyers that must have bought before entry. */
  minBuyers: number;
  /** Buys must be at least this share (bps) of all early volume. */
  minBuyShareBps: number;
  /** Price now over the create price, as bps: entry window (10000 = unchanged). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Skip the coin when the creator has already sold. */
  skipCreatorSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Sell half the position once it is worth this much over its cost (bps). */
  partialBps: number;
  /** Sell everything once it is worth this much over its cost (bps). */
  takeProfitBps: number;
  /** Sell everything once it is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Trailing stop: once the value has been this far over cost, exit on a fall of this much from the best value (bps). */
  trailArmBps: number;
  trailDropBps: number;
  /** Sell everything after holding this many slots. */
  maxHoldSlots: number;
  /** Exit at once when the creator sells while held. */
  exitOnCreatorSell: boolean;
  /** Stop opening new positions when equity falls under this (lamports). */
  haltEquityLamports: number;
  /** Keep at least this much cash unspent (lamports). */
  cashReserveLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 90,
  targetLamports: 50_000_000,
  minBuyLamports: 10_000_000,
  minRealLamports: 1_500_000_000,
  minBuyers: 5,
  minBuyShareBps: 7000,
  minRunupBps: 10000,
  maxRunupBps: 12000,
  skipCreatorSold: true,
  buySlippageBps: 500,
  partialBps: 1200,
  takeProfitBps: 3000,
  stopLossBps: 500,
  trailArmBps: 1000,
  trailDropBps: 600,
  maxHoldSlots: 10,
  exitOnCreatorSell: true,
  haltEquityLamports: 9_200_000_000,
  cashReserveLamports: 300_000_000,
};

/** Curve fees on this venue: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

interface Tape {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time virtual reserves: the run-up is measured against these. */
  vq0: bigint;
  vt0: bigint;
  /** SOL bought / sold since creation (creator's own trades excluded from `sold`). */
  boughtSol: bigint;
  soldSol: bigint;
  buyers: Set<Pubkey>;
  creatorSold: boolean;
  /** Bought once already, or ruled out for good (exited, too old, completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this coin's fills so far. */
  txPaid: bigint;
  /** Best net value seen since entry (or since the partial sale). */
  bestValue: bigint;
  creatorSoldAtOpen: boolean;
  tookPartial: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const tape = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const target = BigInt(P.targetLamports);
  const minBuy = BigInt(P.minBuyLamports);

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tape.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          boughtSol: 0n,
          soldSol: 0n,
          buyers: new Set(),
          creatorSold: false,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const t = tape.get(e.mint);
        if (t === undefined) continue;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          t.boughtSol += sol;
          if (e.user !== t.creator) t.buyers.add(e.user);
        } else if (e.user === t.creator) {
          t.creatorSold = true;
        } else {
          t.soldSol += sol;
        }
      } else {
        const t = tape.get(e.mint);
        if (t !== undefined) {
          t.complete = true;
          t.done = true;
        }
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Mark-to-market equity: cash plus what every position would net if sold now. */
  function equity(state: BotState): bigint {
    let e = state.cash;
    const tx = state.txFeeLamports();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const v = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
      if (v > 0n) e += v;
    }
    return e;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // Reconcile held records with fills that landed since the last batch.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          const t = tape.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            bestValue: 0n,
            creatorSoldAtOpen: t?.creatorSold ?? false,
            tookPartial: false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Exits first: every open position is re-priced on the latest reserves.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const t = tape.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, bestValue: 0n, creatorSoldAtOpen: t?.creatorSold ?? false, tookPartial: false };
          held.set(mint, h);
        }
        const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.bestValue) h.bestValue = value;
        if (basis <= 0n) continue;

        // Partial take-profit: bank half, let the rest ride with a fresh peak.
        if (!h.tookPartial && value * BPS >= basis * (BPS + BigInt(P.partialBps))) {
          const half = pos.token_amount / 2n;
          if (half > 0n && half < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookPartial = true;
            h.bestValue = 0n;
            continue;
          }
        }
        let exit = false;
        if (value * BPS >= basis * (BPS + BigInt(P.takeProfitBps))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(P.stopLossBps))) exit = true;
        if (
          h.bestValue * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
          value * BPS <= h.bestValue * (BPS - BigInt(P.trailDropBps))
        ) {
          exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHoldSlots) exit = true;
        if (P.exitOnCreatorSell && t !== undefined && t.creatorSold && !h.creatorSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (t !== undefined) t.done = true;
      }

      // Entries: fresh launches whose opening tape shows broad, real demand.
      if (orders.length < cap && equity(state) >= BigInt(P.haltEquityLamports)) {
        let free = state.freeCashLamports();
        let open = state.committedPositionCount();
        for (const t of tape.values()) {
          if (orders.length >= cap) break;
          if (t.done || t.complete) continue;
          const age = state.slot - t.createSlot;
          if (age > P.maxAge) {
            t.done = true;
            continue;
          }
          if (open >= state.hello.caps.max_open_positions) break;
          const curve = state.curves.get(t.mint);
          if (curve === undefined || curve.complete) continue;
          if (t.creatorSold && P.skipCreatorSold) {
            t.done = true;
            continue;
          }
          if (curve.real_quote_reserves < BigInt(P.minRealLamports)) continue;
          if (t.buyers.size < P.minBuyers) continue;
          const volume = t.boughtSol + t.soldSol;
          if (volume <= 0n) continue;
          if (t.boughtSol * BPS < volume * BigInt(P.minBuyShareBps)) continue;
          const runup = (curve.virtual_quote_reserves * t.vt0 * BPS) / (curve.virtual_token_reserves * t.vq0);
          if (runup < BigInt(P.minRunupBps) || runup > BigInt(P.maxRunupBps)) continue;
          const room = state.maxBuyLamports(t.mint);
          const amount = target < room ? target : room;
          if (amount < minBuy) continue;
          if (free < amount + tx + BigInt(P.cashReserveLamports)) continue;
          orders.push({ side: 'buy', mint: t.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          open += 1;
          t.done = true;
        }
      }
      return orders;
    },
  };
}
