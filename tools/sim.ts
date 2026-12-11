// Local replay of the kit dev tape against the Tidepool strategy.
//
// Approximates the harness: orders decided on slot s fill against the
// reserves as of slot s+2 (latency), curve fees 125 bps a side (250 for
// the 2x-fee sensitivity), tx fee 0.000105 SOL an order, 2% seeded tx
// failure, per-reply buy cap 1% of real reserves, at most 5 open
// positions, flatten at the end. Usage:
//   node tools/sim.ts <kit-dir> [feeMultiplier] [seed] [startSlot] [endSlot]

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Tidepool, P } from '../strategy.ts';
if (process.env.PARAMS) Object.assign(P, JSON.parse(process.env.PARAMS));

const kit = process.argv[2];
const feeMult = Number(process.argv[3] ?? 1);
const seed = Number(process.argv[4] ?? 1);
const startSlot = Number(process.argv[5] ?? 0);
const endSlot = Number(process.argv[6] ?? Number.MAX_SAFE_INTEGER);
const FEE = 0.0125 * feeMult;
const TX = 0.000105;
const LATENCY = 2;

let rngState = seed >>> 0 || 1;
const rand = () => {
  rngState ^= rngState << 13; rngState ^= rngState >>> 17; rngState ^= rngState << 5;
  return ((rngState >>> 0) % 10000) / 10000;
};

interface Curve { vq: number; vt: number; rq: number; complete: boolean; created: number | null }
const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; cost: number }>();
let cash = 10;
let peakEquity = 10;
let maxDD = 0;
let fills = 0;
let failed = 0;
let rejected = 0;
const bought = new Set<string>();
const soldMints = new Set<string>();
let roundTrips = 0;
const perMintPnl = new Map<string, number>();
const pending: { fillSlot: number; order: any; decidedSlot: number }[] = [];
const bot = new Tidepool();
let firstSlot: number | null = null;
let lastSlot = 0;
const equityBySlot: [number, number][] = [];

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const gross = c.vq - (c.vq * c.vt) / (c.vt + pos.tokens);
    eq += gross * (1 - FEE);
  }
  return eq;
}

function applyFill(order: any, slot: number): any {
  const c = curves.get(order.mint);
  const base = { client_id: order.client_id ?? 'x', mint: order.mint, side: order.side,
    decided_slot: slot, slot, fee_lamports: '0', tx_fee_lamports: String(Math.round(TX * 1e9)),
    fee_fallback: false, reason: null };
  cash -= TX;
  if (rand() < 0.02) { failed++; return { ...base, status: 'failed', quote_lamports: '0', token_amount: '0' }; }
  if (!c || c.complete) { rejected++; return { ...base, status: 'rejected', reason: 'token_complete', quote_lamports: '0', token_amount: '0' }; }
  if (order.side === 'buy') {
    const spend = Number(order.quote_lamports) / 1e9;
    if (spend > cash) { rejected++; return { ...base, status: 'rejected', reason: 'insufficient_cash', quote_lamports: '0', token_amount: '0' }; }
    if (!positions.has(order.mint) && positions.size >= 5) { rejected++; return { ...base, status: 'rejected', reason: 'max_open_positions', quote_lamports: '0', token_amount: '0' }; }
    const net = spend * (1 - FEE);
    const tokens = c.vt - (c.vq * c.vt) / (c.vq + net);
    c.vq += net; c.vt -= tokens; c.rq += net;
    cash -= spend;
    const pos = positions.get(order.mint) ?? { tokens: 0, cost: 0 };
    pos.tokens += tokens; pos.cost += spend;
    positions.set(order.mint, pos);
    if (spend >= 0.01) bought.add(order.mint);
    fills++;
    return { ...base, status: 'filled', quote_lamports: String(Math.round(spend * 1e9)), token_amount: String(Math.round(tokens)) };
  }
  const pos = positions.get(order.mint);
  if (!pos) { rejected++; return { ...base, status: 'rejected', reason: 'insufficient_tokens', quote_lamports: '0', token_amount: '0' }; }
  const tokens = Math.min(Number(order.token_amount), pos.tokens);
  const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
  const net = gross * (1 - FEE);
  c.vq -= gross; c.vt += tokens; c.rq -= gross;
  const costShare = pos.cost * (tokens / pos.tokens);
  perMintPnl.set(order.mint, (perMintPnl.get(order.mint) ?? 0) + net - costShare);
  pos.tokens -= tokens; pos.cost -= costShare;
  cash += net;
  if (pos.tokens <= 1) { positions.delete(order.mint); soldMints.add(order.mint); roundTrips++; }
  fills++;
  return { ...base, status: 'filled', quote_lamports: String(Math.round(net * 1e9)), token_amount: String(Math.round(tokens)) };
}

// fake BotState surface the strategy touches
function fakeState(slot: number): any {
  return {
    slot,
    hello: { caps: { max_orders_per_batch: 16, max_open_positions: 5 } },
    positions: new Map([...positions].map(([m, p]) => [m, {
      token_amount: BigInt(Math.round(p.tokens)), cost_lamports: BigInt(Math.round(p.cost * 1e9)) }])),
    curves: new Map([...positions.keys()].map((m) => [m, curves.get(m)!]).filter(([, c]) => c).map(([m, c]: any) => [m, {
      mint: m, created_slot: c.created, complete: c.complete,
      virtual_quote_reserves: BigInt(Math.round(c.vq * 1e9)),
      virtual_token_reserves: BigInt(Math.round(c.vt)),
      real_quote_reserves: BigInt(Math.round(c.rq * 1e9)),
      real_token_reserves: 0n, reserves_slot: slot, trades: 0 }])),
    pending: new Map(pending.map((p, i) => [String(i), { order: p.order, seq: 0, decided_slot: p.decidedSlot }])),
    cash: BigInt(Math.round(cash * 1e9)),
    committedPositionCount: () => {
      const s = new Set(positions.keys());
      for (const p of pending) if (p.order.side === 'buy') s.add(p.order.mint);
      return s.size;
    },
    freeCashLamports: () => BigInt(Math.round((cash - pending.filter(p => p.order.side === 'buy')
      .reduce((a, p) => a + Number(p.order.quote_lamports) / 1e9, 0)) * 1e9)),
    maxBuyLamports: (mint: string) => {
      const c = curves.get(mint);
      if (!c || c.complete) return 0n;
      return BigInt(Math.round(c.rq * 0.01 * 1e9));
    },
  };
}

async function main() {
  let batchSlot: number | null = null;
  let batchEvents: any[] = [];
  let seq = 0;
  const flush = () => {
    if (batchSlot === null) return;
    const slot = batchSlot;
    if (firstSlot === null) firstSlot = slot;
    lastSlot = slot;
    // resolve pending fills due by now, against current reserves
    const fillReports: any[] = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].fillSlot <= slot) {
        fillReports.unshift(applyFill(pending[i].order, pending[i].decidedSlot));
        pending.splice(i, 1);
      }
    }
    const orders = bot.onBatch(fakeState(slot), {
      type: 'batch', seq: seq++, slot, events: batchEvents, marks: [], fills: fillReports,
      account: { cash_lamports: String(Math.round(cash * 1e9)), positions: [] },
    } as any);
    let n = 0;
    for (const o of orders) {
      pending.push({ fillSlot: slot + LATENCY, decidedSlot: slot,
        order: { ...o, client_id: `o${seq}_${n++}` } });
    }
    const eq = equity();
    if (eq > peakEquity) peakEquity = eq;
    const dd = (peakEquity - eq) / peakEquity;
    if (dd > maxDD) maxDD = dd;
    if (slot % 2000 < 3) equityBySlot.push([slot, eq]);
    batchEvents = [];
  };

  for (let part = 0; part < 3; part++) {
    const path = `${kit}/dataset/events/part-0000${part}.ndjson.gz`;
    const rl = createInterface({ input: createReadStream(path).pipe(createGunzip()) });
    for await (const line of rl) {
      const ev = JSON.parse(line);
      if (ev.slot < startSlot || ev.slot > endSlot) continue;
      if (batchSlot !== null && ev.slot !== batchSlot) flush();
      batchSlot = ev.slot;
      // update curve book before the strategy sees the batch (post-trade reserves)
      if (ev.event === 'CreateEvent') {
        curves.set(ev.mint, { vq: Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves) / 1e9,
          vt: Number(ev.virtual_token_reserves), rq: 0, complete: false, created: ev.slot });
      } else if (ev.event === 'TradeEvent') {
        const c = curves.get(ev.mint) ?? { vq: 30, vt: 1.073e15, rq: 0, complete: false, created: null };
        c.vq = Number(ev.virtual_quote_reserves) / 1e9;
        c.vt = Number(ev.virtual_token_reserves);
        c.rq = Number(ev.real_quote_reserves) / 1e9;
        curves.set(ev.mint, c);
      } else if (ev.event === 'CompleteEvent') {
        const c = curves.get(ev.mint);
        if (c) c.complete = true;
        const pos = positions.get(ev.mint);
        if (pos && c) { // harness closes at curve value
          const gross = c.vq - (c.vq * c.vt) / (c.vt + pos.tokens);
          cash += gross * (1 - FEE) - TX;
          perMintPnl.set(ev.mint, (perMintPnl.get(ev.mint) ?? 0) + gross * (1 - FEE) - pos.cost);
          positions.delete(ev.mint); soldMints.add(ev.mint); roundTrips++;
        }
      }
      batchEvents.push(ev);
    }
  }
  flush();
  // resolve remaining pending, then flatten
  for (const p of pending.splice(0)) applyFill(p.order, p.decidedSlot);
  for (const [mint, pos] of [...positions]) {
    const c = curves.get(mint);
    if (c && !c.complete) {
      const gross = c.vq - (c.vq * c.vt) / (c.vt + pos.tokens);
      cash += gross * (1 - FEE) - TX;
      perMintPnl.set(mint, (perMintPnl.get(mint) ?? 0) + gross * (1 - FEE) - pos.cost);
      soldMints.add(mint); roundTrips++;
    }
    positions.delete(mint);
  }
  const pnls = [...perMintPnl.values()].sort((a, b) => b - a);
  console.log(JSON.stringify({
    feeMult, seed, slots: [firstSlot, lastSlot],
    netPnlSol: +(cash - 10).toFixed(4), finalCash: +cash.toFixed(4),
    fills, failed, rejected, roundTrips,
    distinctBought: bought.size, distinctSold: soldMints.size,
    maxDrawdown: +maxDD.toFixed(4),
    wins: pnls.filter(x => x > 0).length, coins: pnls.length,
    top3: pnls.slice(0, 3).map(x => +x.toFixed(3)),
    worst3: pnls.slice(-3).map(x => +x.toFixed(3)),
  }, null, 1));
}
main();
