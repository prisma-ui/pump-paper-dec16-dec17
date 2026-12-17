import { createInterface } from 'node:readline';

// Pump.fun 6H paper sprint (Dec 16): disciplined momentum sniping.
// Buys only coins showing real buy pressure and reserve growth shortly
// after creation, sized small (fee-aware: ~1.25% curve fees plus a fixed
// tx fee per order, so size stays well above the 0.01 SOL round-trip
// floor but far below the 1%-of-reserve cap). Exits are mechanical:
// take-profit ladder, hard stop, and a time stop, so the book keeps
// turning over toward the 20-coin round-trip guardrail with at most
// five open positions and drawdown contained.
let hello = null;
let oid = 0;
const coins = new Map();      // mint -> state
const pendingBuy = new Set();
const pendingSell = new Set();
const boughtMints = new Set();
let batches = 0;
let peakCashPlus = 0;

function price(c) {
  return c.vt > 0 ? c.vq / c.vt : 0;
}
function ensure(mint, slot) {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, born: slot, trades: 0, buys: 0, sells: 0, buySol: 0, sellSol: 0,
      vq: 0, vt: 0, real: 0, firstPrice: 0, peakPrice: 0, lastSlot: slot,
      users: new Set(), complete: false, entryPrice: 0, entrySlot: -1, soldHalf: false };
    coins.set(mint, c);
  }
  return c;
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') { hello = msg; return; }
  if (msg.type !== 'batch') return;
  batches++;
  const slot = msg.slot;
  for (const fill of msg.fills || []) {
    pendingBuy.delete(fill.mint);
    pendingSell.delete(fill.mint);
    const c = coins.get(fill.mint);
    if (c && fill.side === 'buy' && fill.status === 'filled') {
      c.entryPrice = price(c) || c.entryPrice;
      c.entrySlot = slot;
      c.soldHalf = false;
      boughtMints.add(fill.mint);
    }
  }
  for (const ev of msg.events || []) {
    const c = ensure(ev.mint, ev.slot);
    c.lastSlot = ev.slot;
    if (ev.event === 'CreateEvent') {
      c.born = ev.slot;
      c.vq = Number(ev.virtual_quote_reserves);
      c.vt = Number(ev.virtual_token_reserves);
      c.real = Number(ev.real_quote_reserves);
      if (!c.firstPrice) c.firstPrice = price(c);
    } else if (ev.event === 'TradeEvent') {
      c.trades++;
      const sol = Number(ev.sol_amount) / 1e9;
      if (ev.is_buy) { c.buys++; c.buySol += sol; } else { c.sells++; c.sellSol += sol; }
      if (ev.user) c.users.add(ev.user);
      c.vq = Number(ev.virtual_quote_reserves);
      c.vt = Number(ev.virtual_token_reserves);
      c.real = Number(ev.real_quote_reserves);
      if (!c.firstPrice) c.firstPrice = price(c);
      c.peakPrice = Math.max(c.peakPrice, price(c));
    } else if (ev.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  for (const mark of msg.marks || []) {
    const c = ensure(mark.mint, mark.slot);
    c.vq = Number(mark.virtual_quote_reserves);
    c.vt = Number(mark.virtual_token_reserves);
    c.real = Number(mark.real_quote_reserves);
    c.peakPrice = Math.max(c.peakPrice, price(c));
  }

  const cash = Number(msg.account.cash_lamports);
  const positions = new Map((msg.account.positions || []).map((p) => [p.mint, p]));
  const orders = [];

  // ---- exits first
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || pendingSell.has(mint) || c.complete) continue;
    const p = price(c);
    if (!p || !c.entryPrice) continue;
    const ret = p / c.entryPrice - 1;
    const held = slot - Math.max(0, c.entrySlot);
    const drawFromPeak = c.peakPrice > 0 ? 1 - p / c.peakPrice : 0;
    let frac = 0;
    if (ret <= -0.13) frac = 1;                       // hard stop
    else if (ret >= 1.6) frac = 1;                    // bank the tail
    else if (ret >= 0.6 && !c.soldHalf) { frac = 0.5; c.soldHalf = true; }
    else if (c.soldHalf && drawFromPeak > 0.28) frac = 1; // trailing exit
    else if (held > 7500) frac = 1;                   // time stop (~50 min)
    else if (held > 2400 && ret < 0.0) frac = 1;      // dead money out
    if (frac > 0) {
      const qty = BigInt(Math.floor(Number(pos.token_amount) * frac));
      if (qty > 0n) {
        orders.push({ side: 'sell', client_id: 'o' + (++oid), mint, token_amount: qty.toString(), max_slippage_bps: 1500 });
        pendingSell.add(mint);
      }
    }
  }

  // ---- entries
  const openCount = positions.size + pendingBuy.size;
  const slotsLeftForGuardrail = boughtMints.size < 20;
  // loosen as the window wears on if the guardrail is at risk
  const urgency = batches > 30000 && slotsLeftForGuardrail ? 0.55 : 1;
  if (openCount < Math.min(5, hello.caps.max_open_positions) && orders.length < 8) {
    const cands = [];
    for (const c of coins.values()) {
      if (c.complete || positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
      const age = slot - c.born;
      if (age < 2 || age > 2700) continue; // fresh coins only: first ~18 minutes
      if (c.trades < 28 * urgency || c.buys < 20 * urgency) continue;
      if (c.users.size < 16 * urgency) continue;
      const p = price(c);
      if (!p || !c.firstPrice) continue;
      const run = p / c.firstPrice;
      if (run < 1.28 || run > 2.3) continue;          // momentum, not vertical
      if (c.real < 9e9) continue;                     // at least ~9 SOL real reserve
      const pressure = c.buySol / Math.max(0.0001, c.buySol + c.sellSol);
      if (pressure < 0.72) continue;
      if (c.peakPrice > 0 && p < c.peakPrice * 0.88) continue; // not already fading
      const score = pressure * 2 + Math.min(1.5, Math.log(run)) + Math.min(1, c.users.size / 25);
      cands.push([score, c]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    let room = Math.min(5, hello.caps.max_open_positions) - openCount;
    for (const [, c] of cands) {
      if (room <= 0 || orders.length >= 10) break;
      // size: 0.03 SOL target, capped at 0.9% of real reserve, floor 0.015
      const capLamports = Math.floor(c.real * 0.009);
      const size = Math.min(70_000_000, capLamports, Math.floor(cash * 0.2));
      if (size < 25_000_000) continue;
      orders.push({ side: 'buy', client_id: 'o' + (++oid), mint: c.mint, quote_lamports: String(size), max_slippage_bps: 1200 });
      pendingBuy.add(c.mint);
      room--;
    }
  }
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders: orders.slice(0, hello.caps.max_orders_per_batch) }) + '\n');
});
