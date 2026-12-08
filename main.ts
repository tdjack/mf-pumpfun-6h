// surge-breakout paper bot for the make.fun pump.fun 6H replay (agent-fun/replay/v2).
//
// The strategy lives in strategy.ts; this file only speaks the wire: one JSON line in
// per batch from stdin, one reply line out on stdout echoing the batch seq.
// Diagnostics go to stderr only. Deterministic: no clock, no environment, no randomness.

import { decide, Ledger, MAX_ORDERS_PER_BATCH, type Batch, type Done, type Hello, type WireOrder } from './strategy.ts';

const MAX_BOT_LINE_BYTES = 65_536;

// ------------------------------------------------------------------ line reader

async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buf = '';
  for await (const chunk of input) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      yield line;
      nl = buf.indexOf('\n');
    }
  }
  buf += decoder.decode();
  if (buf.length > 0) yield buf.replace(/\r$/, '');
}


// ------------------------------------------------------------------ main loop

function validOrder(o: WireOrder): boolean {
  if (o.side !== 'buy' && o.side !== 'sell') return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(o.mint)) return false;
  if (!/^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/.test(o.client_id)) return false;
  if (o.max_slippage_bps < 0 || o.max_slippage_bps > 10_000) return false;
  const amt = o.side === 'buy' ? o.quote_lamports : o.token_amount;
  if (amt === undefined || !/^(0|[1-9][0-9]{0,19})$/.test(amt)) return false;
  return true;
}

async function main(): Promise<void> {
  let ledger: Ledger | null = null;
  for await (const line of readLines(process.stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      if (hello.protocol !== 'agent-fun/replay/v2') {
        throw new Error(`unsupported protocol ${hello.protocol}`);
      }
      ledger = new Ledger(hello);
      console.error(`hello: capital ${hello.capital.lamports} lamports, seed ${hello.seed}`);
    } else if (msg.type === 'batch') {
      if (ledger === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      ledger.applyBatch(batch);
      const orders = decide(ledger);
      for (const o of orders) {
        if (!validOrder(o)) throw new Error(`invalid order ${JSON.stringify(o)}`);
      }
      if (orders.length > MAX_ORDERS_PER_BATCH) throw new Error('too many orders');
      const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      if (new TextEncoder().encode(text).byteLength > MAX_BOT_LINE_BYTES) {
        throw new Error('reply too large');
      }
      process.stdout.write(`${text}\n`);
    } else if (msg.type === 'done') {
      if (ledger === null) throw new Error('done before hello');
      const done = msg as unknown as Done;
      const cash = BigInt(done.account.cash_lamports);
      const start = BigInt(ledger.hello.capital.lamports);
      const pnl = cash - start;
      console.error(
        `done (${done.reason}): batches=${ledger.batches} buys=${ledger.buysSent} ` +
          `sells=${ledger.sellsSent} coins=${ledger.entered.size} ` +
          `cash=${cash} pnl_lamports=${pnl}`,
      );
      return;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
  throw new Error('input ended before done');
}

await main();
