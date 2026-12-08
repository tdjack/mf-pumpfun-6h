// Surge-breakout strategy core: tape, ledger and decisions.
// A pure function of the batches the harness sends: no clock, no environment,
// no randomness. Shared by main.ts (the shipped entrypoint) and local backtests.

// ------------------------------------------------------------------ knobs

export const PARAMS = {
  // Entry: trade-count age window of a coin (trades since its CreateEvent).
  minTrades: 8,
  maxTrades: 250,
  // Entry: trade whose price becomes the coin's base.
  baseTrade: 5,
  // Entry: breakout band over the base price.
  minRunup: 1.3,
  maxRunup: 1.8,
  // Entry: price must sit near its highest since the base trade (no spike-and-fade).
  // 0 disables the check: sweeps on the dev window showed it adds nothing here.
  nearHigh: 0,
  // Entry: real SOL now must be at least this multiple of real SOL at the base trade
  // (1.0 = no requirement).
  minRealGrowth: 1.0,
  // Entry: real SOL reserve band at decision time.
  minRealSol: 0.5,
  maxRealSol: 200,
  // Entry: flow window (last N trades) and its buy dominance.
  flowTrades: 10,
  minFlowBuys: 8,
  // Entry: the most recent trade must be a buy (fresh momentum, not a stale tape).
  lastMustBeBuy: true,
  // Entry: SOL per coin, and caps on the book.
  stakeSol: 0.1,
  maxOpen: 5,
  maxEntriesPerBatch: 4,
  // Entry/exit slippage tolerance (bps).
  buySlipBps: 300,
  sellSlipBps: 10000,
  // Exits: value/cost ratios. The position exits whole at the take-profit; there is
  // no partial take: sweeps showed selling half early forfeits the rest's run.
  takeProfitAt: 1.5,
  stopAt: 0.95,
  trailDrop: 0.15,
  // Exits: sell the rest when the tape turns seller-dominated (at most 2 buys in the
  // last flow window and net SOL flowing out).
  fadeExit: true,
  fadeMaxBuys: 2,
  // Exits: slots after the buy decision before a time stop.
  maxHoldSlots: 500,
} as const;


export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;
export const MAX_ORDERS_PER_BATCH = 16;

// ------------------------------------------------------------------ wire types

export type Pubkey = string;
export type U64 = string;

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}

interface TradeEvent {
  event: 'TradeEvent';
  mint: Pubkey;
  slot: number;
  sol_amount: U64;
  is_buy: boolean;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface CreateEvent {
  event: 'CreateEvent';
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
}

interface CompleteEvent {
  event: 'CompleteEvent';
  mint: Pubkey;
  slot: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
}

interface Account {
  cash_lamports: U64;
  positions: { mint: Pubkey; token_amount: U64; cost_lamports: U64 }[];
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

export interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}


// ------------------------------------------------------------------ per-coin tape

interface Tape {
  mint: Pubkey;
  createdSlot: number | null;
  trades: number;
  basePrice: number | null; // price (quote per token) at the base trade
  baseRealSol: bigint | null; // real SOL reserves at the base trade
  highSinceBase: number; // highest price seen since the base trade
  price: number; // latest price
  realSol: bigint; // latest real quote reserves
  complete: boolean;
  // Ring of the last PARAMS.flowTrades trades: +sol for a buy, -sol for a sell.
  flow: number[];
  flowBuys: number;
  flowNet: number; // net SOL over the ring, in lamports
  lastIsBuy: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function tapeFlowPush(t: Tape, signedLamports: number, isBuy: boolean): void {
  t.flow.push(signedLamports);
  if (isBuy) t.flowBuys += 1;
  t.flowNet += signedLamports;
  if (t.flow.length > PARAMS.flowTrades) {
    const old = t.flow.shift()!;
    if (old > 0) t.flowBuys -= 1;
    t.flowNet -= old;
  }
}

// ------------------------------------------------------------------ open position book

interface BookEntry {
  mint: Pubkey;
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  entryPrice: number;
  peakRatio: number;
}

// ------------------------------------------------------------------ ledger

export class Ledger {
  hello: Hello;
  seq = -1;
  slot = -1;
  cash: bigint;
  curves = new Map<Pubkey, Tape>();
  positions = new Map<Pubkey, { tokens: bigint; cost: bigint }>();
  book = new Map<Pubkey, BookEntry>();
  pendingBuys = new Map<Pubkey, { slot: number; price: number; amount: bigint }>();
  filledBuys = new Map<Pubkey, { slot: number; price: number }>();
  pendingSells = new Set<Pubkey>();
  entered = new Set<Pubkey>(); // coins ever bought: no re-entry
  nextId = 1;
  batches = 0;
  buysSent = 0;
  sellsSent = 0;

  constructor(hello: Hello) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  clientId(): string {
    return `o${this.nextId++}`;
  }

  txFee(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  maxBuy(mint: Pubkey): bigint {
    const t = this.curves.get(mint);
    if (t === undefined || t.complete || t.realSol === 0n) return 0n;
    return (t.realSol * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  freeCash(): bigint {
    // Cash minus what pending buys will take if they fill (amount + tx fee each).
    let free = this.cash;
    for (const p of this.pendingBuys.values()) {
      free -= this.txFee() + p.amount;
    }
    return free;
  }

  committedCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const m of this.pendingBuys.keys()) mints.add(m);
    return mints.size;
  }

  curve(mint: Pubkey): Tape {
    let t = this.curves.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createdSlot: null,
        trades: 0,
        basePrice: null,
        baseRealSol: null,
        highSinceBase: 0,
        price: 0,
        realSol: 0n,
        complete: false,
        flow: [],
        flowBuys: 0,
        flowNet: 0,
        lastIsBuy: false,
      };
      this.curves.set(mint, t);
    }
    return t;
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    this.batches += 1;
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const p = this.pendingBuys.get(f.mint);
        if (p !== undefined && f.status === 'filled') {
          this.filledBuys.set(f.mint, { slot: p.slot, price: p.price });
        }
        this.pendingBuys.delete(f.mint);
      } else this.pendingSells.delete(f.mint);
    }
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    }
    // Reconcile the book with the account: drop closed positions, refresh tokens/cost,
    // and adopt a freshly filled position from its pending buy.
    for (const mint of [...this.book.keys()]) {
      const pos = this.positions.get(mint);
      if (pos === undefined) {
        this.book.delete(mint);
      } else {
        const b = this.book.get(mint)!;
        b.tokens = pos.tokens;
        b.cost = pos.cost;
      }
    }
    for (const m of batch.marks) {
      const t = this.curves.get(m.mint);
      if (t === undefined || t.complete) continue;
      t.price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      t.realSol = BigInt(m.real_quote_reserves);
    }
    for (const e of batch.events) {
      const t = this.curve(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.realSol = 0n;
      } else if (e.event === 'TradeEvent') {
        t.trades += 1;
        t.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.realSol = BigInt(e.real_quote_reserves);
        if (t.trades === PARAMS.baseTrade) {
          t.basePrice = t.price;
          t.baseRealSol = t.realSol;
          t.highSinceBase = t.price;
        } else if (t.trades > PARAMS.baseTrade && t.price > t.highSinceBase) {
          t.highSinceBase = t.price;
        }
        const sol = Number(BigInt(e.sol_amount));
        tapeFlowPush(t, e.is_buy ? sol : -sol, e.is_buy);
        t.lastIsBuy = e.is_buy;
      } else {
        t.complete = true;
      }
    }
    // Adopt positions whose buy just filled, using the buy's own decision slot/price.
    for (const [mint, pos] of this.positions) {
      if (this.book.has(mint)) continue;
      const t = this.curves.get(mint);
      const buy = this.filledBuys.get(mint);
      this.filledBuys.delete(mint);
      this.book.set(mint, {
        mint,
        tokens: pos.tokens,
        cost: pos.cost,
        entrySlot: buy !== undefined ? buy.slot : this.slot,
        entryPrice: buy !== undefined ? buy.price : t !== undefined && t.price > 0 ? t.price : 1,
        peakRatio: 1,
      });
    }
  }

  noteBuy(mint: Pubkey, slot: number, price: number, amount: bigint): void {
    this.pendingBuys.set(mint, { slot, price, amount });
    this.entered.add(mint);
    this.buysSent += 1;
  }

  noteSell(mint: Pubkey): void {
    this.pendingSells.add(mint);
    this.sellsSent += 1;
  }
}


// ------------------------------------------------------------------ decisions

function entryOk(l: Ledger, t: Tape): boolean {
  if (t.complete) return false;
  if (l.entered.has(t.mint)) return false;
  if (l.positions.has(t.mint) || l.pendingBuys.has(t.mint)) return false;
  if (t.trades < PARAMS.minTrades || t.trades > PARAMS.maxTrades) return false;
  if (t.basePrice === null || t.basePrice <= 0 || t.price <= 0) return false;
  const runup = t.price / t.basePrice;
  if (runup < PARAMS.minRunup || runup > PARAMS.maxRunup) return false;
  if (t.highSinceBase > 0 && t.price < PARAMS.nearHigh * t.highSinceBase) return false;
  if (
    PARAMS.minRealGrowth > 1 &&
    t.baseRealSol !== null &&
    t.baseRealSol > 0n &&
    t.realSol < BigInt(Math.floor(Number(t.baseRealSol) * PARAMS.minRealGrowth))
  ) {
    return false;
  }
  const realSol = Number(t.realSol) / Number(LAMPORTS_PER_SOL);
  if (realSol < PARAMS.minRealSol || realSol > PARAMS.maxRealSol) return false;
  if (t.flow.length < PARAMS.flowTrades) return false;
  if (t.flowBuys < PARAMS.minFlowBuys) return false;
  if (t.flowNet <= 0) return false;
  if (PARAMS.lastMustBeBuy && !t.lastIsBuy) return false;
  return true;
}

export function decide(l: Ledger): WireOrder[] {
  const orders: WireOrder[] = [];
  const stake = BigInt(Math.round(PARAMS.stakeSol * Number(LAMPORTS_PER_SOL)));

  // Exits first: they free cash and slots for new entries.
  for (const b of [...l.book.values()]) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (l.pendingSells.has(b.mint)) continue;
    const t = l.curves.get(b.mint);
    if (t === undefined || t.complete || t.price <= 0) continue;
    if (b.tokens <= 0n || b.cost <= 0n) continue;
    const value = BigInt(Math.floor(Number(b.tokens) * t.price));
    if (value <= 0n) continue;
    const ratio = Number(value) / Number(b.cost);
    if (ratio > b.peakRatio) b.peakRatio = ratio;
    let sellTokens = 0n;
    if (ratio >= PARAMS.takeProfitAt) {
      sellTokens = b.tokens;
    } else if (ratio <= PARAMS.stopAt) {
      sellTokens = b.tokens;
    } else if (b.peakRatio >= PARAMS.takeProfitAt && ratio <= b.peakRatio - PARAMS.trailDrop) {
      sellTokens = b.tokens;
    } else if (l.slot - b.entrySlot >= PARAMS.maxHoldSlots) {
      sellTokens = b.tokens;
    } else if (
      PARAMS.fadeExit &&
      t.flow.length >= PARAMS.flowTrades &&
      t.flowBuys <= PARAMS.fadeMaxBuys &&
      t.flowNet < 0
    ) {
      sellTokens = b.tokens;
    }
    if (sellTokens > 0n) {
      orders.push({
        side: 'sell',
        client_id: l.clientId(),
        mint: b.mint,
        token_amount: sellTokens.toString(),
        max_slippage_bps: PARAMS.sellSlipBps,
      });
      l.noteSell(b.mint);
    }
  }

  // Entries: one fixed-size buy per qualifying coin, in first-seen order.
  if (l.committedCount() < PARAMS.maxOpen) {
    let added = 0;
    for (const t of l.curves.values()) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (added >= PARAMS.maxEntriesPerBatch) break;
      if (l.committedCount() >= PARAMS.maxOpen) break;
      if (!entryOk(l, t)) continue;
      const cap = l.maxBuy(t.mint);
      let size = stake < cap ? stake : cap;
      const free = l.freeCash() - l.txFee();
      if (size > free) size = free;
      if (size < 10_000_000n) continue; // at least 0.01 SOL: a real round trip
      orders.push({
        side: 'buy',
        client_id: l.clientId(),
        mint: t.mint,
        quote_lamports: size.toString(),
        max_slippage_bps: PARAMS.buySlipBps,
      });
      l.noteBuy(t.mint, l.slot, t.price, size);
      added += 1;
    }
  }
  return orders;
}

