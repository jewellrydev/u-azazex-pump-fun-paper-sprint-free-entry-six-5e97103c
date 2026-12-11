// Tidepool — a pump.fun paper-sprint bot.
//
// Idea: most new curves die quietly; the ones that pay announce themselves
// with density, not size. Forty buys from twenty-six distinct wallets
// inside thirty slots, net inflow still green in the last fifteen, no
// creator exit on the tape, and real reserves still under 35 SOL — that
// is a crowd arriving while the multiple is still ahead of it. Tidepool
// buys that crowd once, sized by how wide it is, split in two so one
// failed transaction cannot erase the position, adds exactly once if the
// tape keeps proving itself after a +20% mark, and otherwise lets a hard
// stop, a trailing stop and the graduation harvest do the leaving. The
// median trade loses; the tail pays, so exits are tuned to stay out of
// the tail's way — no partial profit-taking, no flow-death panic.
//
// Guardrails shape the rest: the sprint wants round trips on at least
// twenty coins in six hours, so if the distinct-mint pace falls behind
// one coin per ~3400 slots, the scout probes smaller on weaker crowds —
// probes never take the last position slots, exit fast, and upgrade to
// full size if the crowd they sniffed turns real. Every rule is a
// function of slot numbers and reserves only — no clock, no randomness —
// so two executions agree byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30, the fallback the harness quotes

export const P = {
  // scout window / thresholds (normal mode): a dense, wide, young crowd
  window: 30,
  minAge: 3,
  maxAge: 300,
  minRsol: 5, // SOL of real reserves: below this the 1% order cap starves size
  maxRsol: 35, // above this the easy multiple is behind the entry
  minBuys: 40,
  minBuyers: 26,
  minNet: 5, // SOL net inflow inside the window
  minBuySol: 7,
  maxSellShare: 0.45, // sell SOL / buy SOL inside the window
  maxWhaleShare: 0.5, // largest single buy / buy SOL: breadth, not one wallet
  maxAvgBuy: 99, // unused guard, kept for sweep parity
  freshWindow: 15,
  freshNet: 1.0, // the crowd must still be arriving, not remembered
  // sizing: wider crowds earn bigger entries, in two steps
  baseSize: 0.1,
  strongNet: 8,
  strongBuyers: 35,
  sizeStep: 0.08,
  minSize: 0.015,
  maxConcurrent: 4,
  cashFloor: 1.0, // SOL of free cash always kept back
  // pace probes (guardrail: >=20 distinct mints per six hours)
  paceSlotsPerMint: 3400,
  paceStart: 6000,
  probeNet: 2.5,
  probeBuys: 20,
  probeBuyers: 14,
  probeSize: 0.02,
  // the single conditional add: only a proven, still-fed winner earns it
  addRatio: 1.2,
  addFreshNet: 1.5,
  addMinRsol: 20,
  addSize: 0.1,
  // exits: cut losers, never trim the tail that pays for them
  hardStop: 0.85, // value / cost
  trailArm: 1.35,
  trailDrop: 0.78, // sell when value <= peak * this, once armed
  takeHalfRatio: 99, // disabled: partial takes cost more tail than they save
  harvestHalfRsol: 999, // disabled for the same reason
  harvestAllRsol: 72, // near graduation the curve's remaining upside is thin
  flowDeathWindow: 45,
  flowDeathNet: -99, // disabled: tape noise exits runners before they run
  creatorDumpSol: 99, // disabled: the scout already vetoes creator exits
  staleSlots: 700,
  staleRatio: 1.05,
  maxHoldSlots: 4000,
  cooldownSlots: 300,
  maxEntriesPerMint: 2,
  buySlippageBps: 800,
  sellSlippageBps: 1500,
};

interface Tape {
  slot: number;
  net: number; // +SOL bought, -SOL sold
  buySol: number;
  sellSol: number;
  user: string;
  creatorSell: number;
}

interface MintWatch {
  createdSlot: number | null;
  creator: string | null;
  tape: Tape[];
  rsol: number;
  lastSlot: number;
}

interface Bag {
  entrySlot: number;
  probe: boolean;
  peakRatio: number;
  added: boolean;
  tookHalf: boolean;
  harvestedHalf: boolean;
}

const toSol = (lamports: bigint | string): number => Number(BigInt(lamports)) / 1e9;

export class Tidepool {
  private watch = new Map<string, MintWatch>();
  private bags = new Map<string, Bag>();
  private cooldownUntil = new Map<string, number>();
  private entriesPerMint = new Map<string, number>();
  private boughtMints = new Set<string>();
  private firstSlot: number | null = null;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    this.ingest(batch);
    this.noteFills(batch);

    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first: freeing a slot matters more than filling one ----
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const bag = this.bags.get(mint) ?? this.freshBag(slot);
      this.bags.set(mint, bag);
      const value = this.sellValueSol(state, mint, holding.token_amount);
      const cost = toSol(holding.cost_lamports);
      if (value === null || cost <= 0) continue;
      const ratio = value / cost;
      if (ratio > bag.peakRatio) bag.peakRatio = ratio;
      const w = this.watch.get(mint);
      const rsol = w?.rsol ?? 0;
      const held = slot - bag.entrySlot;

      const sellAll =
        ratio <= P.hardStop ||
        (bag.peakRatio >= P.trailArm && ratio <= bag.peakRatio * P.trailDrop) ||
        rsol >= P.harvestAllRsol ||
        held >= P.maxHoldSlots ||
        (held >= (bag.probe ? 300 : P.staleSlots) && ratio < P.staleRatio) ||
        (ratio < 1.1 && this.windowNet(w, slot, P.flowDeathWindow) <= P.flowDeathNet) ||
        (ratio < 1.2 && this.creatorSoldRecently(w, slot, 30) >= P.creatorDumpSol);
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: P.sellSlippageBps });
        this.cooldownUntil.set(mint, slot + (bag.probe ? 50 : P.cooldownSlots));
        continue;
      }
      const sellHalf =
        (!bag.tookHalf && ratio >= P.takeHalfRatio) ||
        (!bag.harvestedHalf && rsol >= P.harvestHalfRsol);
      if (sellHalf) {
        bag.tookHalf = bag.tookHalf || ratio >= P.takeHalfRatio;
        bag.harvestedHalf = bag.harvestedHalf || rsol >= P.harvestHalfRsol;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount / 2n,
          max_slippage_bps: P.sellSlippageBps,
        });
        continue;
      }
      // a probe that turns into a real crowd gets upgraded to full size
      if (bag.probe) {
        const up = this.scoutMode(mint, slot, false);
        if (up) {
          const size = this.cappedSize(state, mint, up.size);
          if (size !== null) {
            bag.probe = false;
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
            continue;
          }
        }
      }
      // the one conditional add: only a proven, still-fed winner earns it
      if (
        !bag.added &&
        ratio >= P.addRatio &&
        rsol >= P.addMinRsol &&
        this.windowNet(w, slot, 30) >= P.addFreshNet
      ) {
        const size = this.cappedSize(state, mint, P.addSize);
        if (size !== null) {
          bag.added = true;
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
        }
      }
    }

    // ---- entries ----
    const elapsed = slot - (this.firstSlot ?? slot);
    const behindPace =
      elapsed > P.paceStart && this.boughtMints.size < elapsed / P.paceSlotsPerMint;
    let committed = state.committedPositionCount();
    // candidates: mints that traded in this batch, strongest net first
    const candidates = new Set<string>();
    for (const ev of batch.events) if (ev.event === 'TradeEvent') candidates.add(ev.mint);
    const scored: { mint: string; net: number; size: number; probe: boolean }[] = [];
    for (const mint of candidates) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if ((this.cooldownUntil.get(mint) ?? 0) > slot) continue;
      if ((this.entriesPerMint.get(mint) ?? 0) >= P.maxEntriesPerMint) continue;
      const verdict = this.scout(mint, slot, behindPace);
      if (verdict) scored.push({ mint, ...verdict });
    }
    scored.sort((a, b) => Number(a.probe) - Number(b.probe) || b.net - a.net || (a.mint < b.mint ? -1 : 1));
    for (const c of scored) {
      if (committed >= P.maxConcurrent) break;
      if (c.probe && committed >= 2) continue; // keep slots free for real crowds
      if (toSol(state.freeCashLamports()) - c.size < P.cashFloor) break;
      const size = this.cappedSize(state, c.mint, c.size);
      if (size === null) continue;
      // split larger entries in two: one failed tx then halves the position
      // instead of erasing a crowd the tape only offers once
      if (size >= 60_000_000n) {
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size / 2n, max_slippage_bps: P.buySlippageBps });
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size - size / 2n, max_slippage_bps: P.buySlippageBps });
      } else {
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
      }
      committed++;
      if (!c.probe) this.entriesPerMint.set(c.mint, (this.entriesPerMint.get(c.mint) ?? 0) + 1);
      const bag = this.freshBag(slot);
      bag.probe = c.probe;
      this.bags.set(c.mint, bag);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  private freshBag(slot: number): Bag {
    return { entrySlot: slot, probe: false, peakRatio: 1, added: false, tookHalf: false, harvestedHalf: false };
  }

  private ingest(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        this.watch.set(ev.mint, {
          createdSlot: ev.slot,
          creator: ev.creator,
          tape: [],
          rsol: 0,
          lastSlot: ev.slot,
        });
      } else if (ev.event === 'TradeEvent') {
        let w = this.watch.get(ev.mint);
        if (!w) {
          w = { createdSlot: null, creator: ev.creator, tape: [], rsol: 0, lastSlot: ev.slot };
          this.watch.set(ev.mint, w);
        }
        const sol = toSol(ev.sol_amount);
        w.rsol = toSol(ev.real_sol_reserves);
        w.lastSlot = ev.slot;
        w.tape.push({
          slot: ev.slot,
          net: ev.is_buy ? sol : -sol,
          buySol: ev.is_buy ? sol : 0,
          sellSol: ev.is_buy ? 0 : sol,
          user: ev.user,
          creatorSell: !ev.is_buy && ev.user === w.creator ? sol : 0,
        });
        // keep a little over two scout windows; older tape cannot fire anything
        while (w.tape.length > 0 && w.tape[0].slot < batch.slot - 160) w.tape.shift();
      } else if (ev.event === 'CompleteEvent') {
        const w = this.watch.get(ev.mint);
        if (w) w.rsol = 0;
        this.cooldownUntil.set(ev.mint, Number.MAX_SAFE_INTEGER);
      }
    }
    // forget curves that have gone quiet and hold nothing of ours
    if (batch.slot % 500 === 0) {
      for (const [mint, w] of this.watch) {
        if (batch.slot - w.lastSlot > 3000 && !this.bags.has(mint)) this.watch.delete(mint);
      }
    }
  }

  private noteFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && toSol(fill.quote_lamports) >= 0.01) {
        this.boughtMints.add(fill.mint);
      }
    }
  }

  private windowNet(w: MintWatch | undefined, slot: number, window: number): number {
    if (!w) return 0;
    let net = 0;
    for (const t of w.tape) if (t.slot > slot - window) net += t.net;
    return net;
  }

  private creatorSoldRecently(w: MintWatch | undefined, slot: number, window: number): number {
    if (!w) return 0;
    let sold = 0;
    for (const t of w.tape) if (t.slot > slot - window) sold += t.creatorSell;
    return sold;
  }

  /** Normal crowd test first; the looser probe test only as a pace fallback. */
  private scout(mint: string, slot: number, behindPace: boolean): { net: number; size: number; probe: boolean } | null {
    return this.scoutMode(mint, slot, false) ?? (behindPace ? this.scoutMode(mint, slot, true) : null);
  }

  private scoutMode(mint: string, slot: number, probe: boolean): { net: number; size: number; probe: boolean } | null {
    const w = this.watch.get(mint);
    if (!w || w.createdSlot === null) return null;
    const age = slot - w.createdSlot;
    if (age < P.minAge || age > P.maxAge) return null;
    if (w.rsol < P.minRsol || w.rsol > P.maxRsol) return null;

    let buys = 0;
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let biggest = 0;
    let creatorSold = 0;
    const buyers = new Set<string>();
    for (const t of w.tape) {
      if (t.slot <= slot - P.window) continue;
      net += t.net;
      buySol += t.buySol;
      sellSol += t.sellSol;
      creatorSold += t.creatorSell;
      if (t.buySol > 0) {
        buys++;
        buyers.add(t.user);
        if (t.buySol > biggest) biggest = t.buySol;
      }
    }
    const minNet = probe ? P.probeNet : P.minNet;
    const minBuys = probe ? P.probeBuys : P.minBuys;
    const minBuyers = probe ? P.probeBuyers : P.minBuyers;
    if (net < minNet || buys < minBuys || buyers.size < minBuyers) return null;
    if (!probe && buySol < P.minBuySol) return null;
    if (buySol > 0 && sellSol > P.maxSellShare * buySol) return null;
    if (buySol > 0 && biggest > P.maxWhaleShare * buySol) return null;
    if (creatorSold > 0) return null;
    if (buys > 0 && buySol / buys > P.maxAvgBuy) return null;
    if (this.windowNet(w, slot, P.freshWindow) < (probe ? P.freshNet / 2 : P.freshNet)) return null;

    let size = probe ? P.probeSize : P.baseSize;
    if (!probe && net >= P.strongNet) size += P.sizeStep;
    if (!probe && buyers.size >= P.strongBuyers) size += P.sizeStep;
    return { net, size, probe };
  }

  /** Size in lamports, clipped to 95% of the harness per-reply cap; null if too small to matter. */
  private cappedSize(state: BotState, mint: string, sizeSol: number): bigint | null {
    const cap = state.maxBuyLamports(mint);
    if (cap === 0n) return null;
    const wanted = BigInt(Math.round(sizeSol * 1e9));
    const clipped = wanted < (cap * 95n) / 100n ? wanted : (cap * 95n) / 100n;
    if (clipped < BigInt(Math.round(P.minSize * 1e9))) return null;
    return clipped;
  }

  /** What selling `tokens` right now would net, by the constant-product curve. */
  private sellValueSol(state: BotState, mint: string, tokens: bigint): number | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) return null;
    const x = curve.virtual_quote_reserves;
    const y = curve.virtual_token_reserves;
    if (x === 0n || y === 0n || tokens === 0n) return null;
    const gross = x - (x * y) / (y + tokens);
    const net = gross - (gross * FEE_BPS) / 10_000n;
    return toSol(net);
  }
}
