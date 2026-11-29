// BTC Scalp Race Bot — v5 (H60).
//
// Three sleeves trade CBBTC on 1-minute bars, all decisions from closes only:
//   DIP1 — dip-scalp on EMA6: buy $100 lots into dips, +35 bps take-profit,
//           -60 bps stop, 60-bar max hold (the H60 hold).
//   DIP2 — dip-scalp on EMA12: +20 bps take-profit, -60 bps stop, 90-bar hold.
//   STEP — a regime-blended core position sized from EMA spreads, rebalanced
//           toward its target weight in $100 steps.
//
// One bar of fill latency, long only, $100 minimum lots. Bar counting uses
// batch.seq only; fill/decided_bar are millisecond timestamps, never indices.
// Deterministic: no clock, no randomness, no I/O outside the protocol.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIP_BPS = 150;
const MAX_ORDERS = 16;

interface Lot {
  qty: bigint;
  entry: number; // decide-bar close, in USDC
  entryRaw: bigint; // decide-bar close, raw integer units
  seq: number; // fill-bar seq (bar counter)
}

// EMA state, seeded with the first close seen.
let ema6: number | null = null;
let ema12: number | null = null;
let ema24: number | null = null;
let ema48: number | null = null;
let ema96: number | null = null;

// Close history, keyed both by bar seq and by bar close time, so a fill's
// decided_bar resolves to its decide-bar close either way it is reported.
const closeBySeq = new Map<number, number>();
const closeRawBySeq = new Map<number, bigint>();
const seqByTime = new Map<number, number>();

let dip1Lots: Lot[] = [];
let dip2Lots: Lot[] = [];
let stepQty = 0n;
let idCounter = 1;

function nextId(prefix: string): string {
  return `${prefix}${idCounter++}`;
}

function emaStep(prev: number | null, close: number, span: number): number {
  if (prev === null) return close;
  return prev + ((close - prev) * 2) / (span + 1);
}

function removeFifo(lots: Lot[], qty: bigint): void {
  let rest = qty;
  while (rest > 0n && lots.length > 0) {
    const head = lots[0]!;
    if (head.qty <= rest) {
      rest -= head.qty;
      lots.shift();
    } else {
      head.qty -= rest;
      rest = 0n;
    }
  }
}

function entryOf(decidedBar: number, fallbackPrice: number, fallbackSeq: number): Lot {
  if (closeBySeq.has(decidedBar)) {
    return { qty: 0n, entry: closeBySeq.get(decidedBar)!, entryRaw: closeRawBySeq.get(decidedBar)!, seq: decidedBar };
  }
  if (seqByTime.has(decidedBar)) {
    const s = seqByTime.get(decidedBar)!;
    return { qty: 0n, entry: closeBySeq.get(s)!, entryRaw: closeRawBySeq.get(s)!, seq: s };
  }
  return { qty: 0n, entry: fallbackPrice, entryRaw: 0n, seq: fallbackSeq };
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  const orders: OrderInput[] = [];
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return orders;
  const priceScale = sym.price_scale;
  const quoteScale = state.hello.capital.quote_scale;
  const quoteUnit = 10n ** BigInt(quoteScale);
  const lotQuote = 100n * quoteUnit; // one $100 lot, in quote units
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  const latestRaw = state.close(SYMBOL);
  const latestUsd = latestRaw === null ? 0 : Number(latestRaw) / 10 ** priceScale;

  // Fold this batch's fills into the books before deciding.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    const id = fill.client_id;
    if (id.startsWith('d1b')) {
      const e = entryOf(fill.decided_bar, latestUsd, batch.seq - 1);
      dip1Lots.push({ qty, entry: e.entry, entryRaw: e.entryRaw, seq: batch.seq });
    } else if (id.startsWith('d2b')) {
      const e = entryOf(fill.decided_bar, latestUsd, batch.seq - 1);
      dip2Lots.push({ qty, entry: e.entry, entryRaw: e.entryRaw, seq: batch.seq });
    } else if (id.startsWith('stb')) {
      stepQty += qty;
    } else if (id.startsWith('d1s') || id.startsWith('d1x')) {
      removeFifo(dip1Lots, qty);
    } else if (id.startsWith('d2s') || id.startsWith('d2x')) {
      removeFifo(dip2Lots, qty);
    } else if (id.startsWith('sts')) {
      stepQty -= qty;
      if (stepQty < 0n) stepQty = 0n;
    }
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return orders;
  const closeRaw = BigInt(bar.c);
  const close = Number(closeRaw) / 10 ** priceScale;
  closeBySeq.set(batch.seq, close);
  closeRawBySeq.set(batch.seq, closeRaw);
  seqByTime.set(bar.t, batch.seq);

  ema6 = emaStep(ema6, close, 6);
  ema12 = emaStep(ema12, close, 12);
  ema24 = emaStep(ema24, close, 24);
  ema48 = emaStep(ema48, close, 48);
  ema96 = emaStep(ema96, close, 96);
  if (state.warmingUp) return orders;

  const totalQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  const cashUsd = Number(state.cash) / Number(quoteUnit);
  const equityUsd = Number(state.equity) / Number(quoteUnit);
  let cashLeft = cashUsd;

  const valueUsd = (qty: bigint): number =>
    Number(state.value(SYMBOL, qty, closeRaw)) / Number(quoteUnit);
  const sellable = (qty: bigint): boolean =>
    valueUsd(qty) * Number(quoteUnit) >= Number(minNotional) || qty === totalQty;

  const sl = ((ema24 - ema96) / ema96) * 1e4;
  const fa = ((ema12 - ema48) / ema48) * 1e4;
  const dip6 = ((ema6 - close) / close) * 1e4;
  const dip12 = ((ema12 - close) / close) * 1e4;

  const dip1Value = dip1Lots.reduce((s, l) => s + valueUsd(l.qty), 0);
  const dip2Value = dip2Lots.reduce((s, l) => s + valueUsd(l.qty), 0);
  const stepValue = valueUsd(stepQty);

  // One sleeve's exits: each winning lot sells on its own order; all losing
  // or hold-expired lots of the sleeve batch into a single sell order.
  function sleeveExits(
    lots: Lot[],
    tpBps: number,
    stopBps: number,
    holdBars: number,
    winPrefix: string,
    losePrefix: string,
  ): OrderInput[] {
    const out: OrderInput[] = [];
    let loseQty = 0n;
    for (const lot of lots) {
      const age = batch.seq - lot.seq;
      if (closeRaw >= (lot.entryRaw * BigInt(10000 + tpBps)) / 10000n) {
        if (sellable(lot.qty)) {
          out.push({
            side: 'sell',
            symbol: SYMBOL,
            qty: lot.qty.toString(),
            max_slippage_bps: MAX_SLIP_BPS,
            client_id: nextId(winPrefix),
          });
        }
      } else if (closeRaw <= (lot.entryRaw * BigInt(10000 - stopBps)) / 10000n || age >= holdBars) {
        loseQty += lot.qty;
      }
    }
    if (loseQty > 0n && sellable(loseQty)) {
      out.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: loseQty.toString(),
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: nextId(losePrefix),
      });
    }
    return out;
  }

  // DIP1 (EMA6): scale in $100 lots, threshold rises 5 bps per open lot.
  // No dip1/STEP orders on the first two bars (the sweep's decide returns
  // [] for i < 2); dip2 still runs from bar 0.
  const dip1Orders = batch.seq < 2 ? [] : sleeveExits(dip1Lots, 35, 60, 60, 'd1s', 'd1x');
  if (batch.seq >= 2 && dip6 >= 8 + 5 * dip1Lots.length && dip1Lots.length < 8 && cashLeft >= 100) {
    dip1Orders.push({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: lotQuote.toString(),
      max_slippage_bps: MAX_SLIP_BPS,
      client_id: nextId('d1b'),
    });
    cashLeft -= 100;
  }

  // STEP (regime-blended core): rebalance toward its target weight in $100 steps.
  const stepOrders: OrderInput[] = [];
  const g = Math.min(Math.abs(sl) / 15, 1);
  let w = 0.85 + (g * sl) / 16 + ((1 - g) * -fa) / 10;
  if (w < 0) w = 0;
  if (w > 1) w = 1;
  // STEP targets the TOTAL position weight minus the dip1 sleeve only; the
  // dip2 sleeve is not subtracted (it is added by a separate wrapper).
  const ownTarget = batch.seq < 2 ? stepValue : w * equityUsd - dip1Value;
  const gap = ownTarget - stepValue;
  if (gap >= 100) {
    const amount = Math.min(gap, 100, cashLeft);
    if (amount >= 100) {
      const notional = BigInt(Math.floor(amount * Number(quoteUnit)));
      stepOrders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: nextId('stb'),
      });
      cashLeft -= Number(notional) / Number(quoteUnit);
    }
  } else if (gap <= -100 && stepQty > 0n) {
    const sellUsd = Math.min(-gap, 100);
    const sellQuote = BigInt(Math.round(sellUsd * Number(quoteUnit)));
    const num = sellQuote * 10n ** BigInt(sym.qty_scale + priceScale);
    const den = closeRaw * quoteUnit;
    let qty = (num + den - 1n) / den + 2n;
    if (qty >= stepQty) qty = stepQty;
    if (qty > 0n && sellable(qty)) {
      stepOrders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: nextId('sts'),
      });
    }
  }

  // DIP2 (EMA12): same shape, gentler threshold and take-profit, longer hold.
  const dip2Orders = sleeveExits(dip2Lots, 20, 60, 90, 'd2s', 'd2x');
  if (dip12 >= 5 + 5 * dip2Lots.length && dip2Lots.length < 6 && cashLeft >= 100) {
    dip2Orders.push({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: lotQuote.toString(),
      max_slippage_bps: MAX_SLIP_BPS,
      client_id: nextId('d2b'),
    });
    cashLeft -= 100;
  }

  // Reply order: DIP1, then STEP, then DIP2.
  const all = [...dip1Orders, ...stepOrders, ...dip2Orders];
  return all.slice(0, MAX_ORDERS);
}

await runBars({ onBatch });
