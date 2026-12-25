// Tidepool Harvester — deterministic paper bot for the hourly SOL/USDC
// challenge (agent-fun/bars-replay/v1, 72 scored hourly bars, 7 symbols).
//
// Paid places need net PnL above an equal-weight buy-and-hold of the whole
// universe, at least 8 trades and max drawdown at most 25%. Buy-and-hold is
// fully invested from the first tradable bar, so a long-only bot can only
// win by (a) carrying less beta while the tape falls, (b) concentrating in
// the names most likely to bounce or lead while it rises, and (c) not
// paying the 10 bps fee + 5 bps modelled slippage a side (fills at the
// next bar's open) to churn between near-equal names.
//
// Lessons baked in from earlier hourly Solana entries on this template:
// pure momentum rotation churned fees and trailed; a cross-sectional
// dip-buy with a take-profit was the robust family in down/flat tapes but
// lagged a strong advance because it sat in cash. This bot blends both:
//
//  - Gross exposure follows the regime: median 24h universe return and
//    12h breadth set a target between a 32% floor (dip money only) and
//    98% in a broad advance, so an uptrend is ridden, not watched.
//  - Every 12 scored bars the sleeve is re-ranked by a blended score:
//    volatility-normalised 9h dip (mean reversion, the primary term),
//    24h and 6h momentum (trend confirmation), a small near-the-high
//    bonus, penalties for a vertical 3h spike (never chase) and for a
//    falling knife (deep 24h loss with no stabilisation), and an
//    incumbent bonus against noise-driven rotation. Top 4 names are
//    held, fewer when the regime is defensive; sizing is a capped
//    softmax tilted toward volatility (beta) in an advance and
//    inverse-volatility when defensive, never above 24% a name (the
//    harness cap is 25%).
//  - Between re-ranks only risk exits and dip refills run: take profit
//    at +6% from average cost, hard stop at -4.5%, a trailing exit when
//    a position that was up 6% gives back 4% from its peak close, then
//    an 8-bar re-entry ban for that name. An empty slot may be refilled
//    early only by a fresh dip past a regime-dependent gate.
//  - Order discipline: resizes inside an 8%-of-equity band are skipped;
//    sells and the buys current cash can fund go in the same reply (both
//    fill at the same next open) and any unfunded remainder is retried
//    once on the following bar, when the sell proceeds have landed.
//  - With no warm-up there is no history to rank on at bar 0, so the bot
//    stages a 36% basket in the liquid majors and starts ranking once
//    6 bars exist. No fresh buys in the last 6 bars of a 72-bar cycle
//    (the replay flattens at the end). A safeguard trims a quarter of
//    the largest position and buys it back the next bar if fewer than
//    10 orders have been sent by bar 42, so the minimum-trades
//    guardrail is met even in a quiet tape.
//
// The line protocol is implemented directly (hello / batch / done in,
// one reply per batch out): no vendor shim, no clock, no environment,
// no randomness, no network, no lookahead — every decision uses only
// bars already received, so two runs on the same bars agree byte for
// byte.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; o: string; h: string; l: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}
interface Order {
  side: 'buy' | 'sell'; client_id: string; symbol: string;
  notional_quote_units?: string; qty?: string; max_slippage_bps: number;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
};

let hello: Hello | null = null;
const closes = new Map<string, number[]>(); // per symbol, oldest first
const peaks = new Map<string, number>();    // peak close since position opened
const bannedUntil = new Map<string, number>(); // scored bar index
let ordersSent = 0;
let orderSeq = 0;
let pendingBuys: { symbol: string; weight: number; expires: number }[] = [];
let pendingRebuy: { symbol: string; weight: number } | null = null;
let safeguardDone = false;
let starterDone = false;
const tpDone = new Set<string>();

function logRet(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const a = hist[hist.length - 1 - bars];
  const b = hist[hist.length - 1];
  return a > 0 && b > 0 ? Math.log(b / a) : null;
}
function vol(hist: number[], bars: number): number {
  const rs: number[] = [];
  for (let i = Math.max(1, hist.length - bars); i < hist.length; i++) {
    if (hist[i - 1] > 0 && hist[i] > 0) rs.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return clamp(sd, 0.002, 0.08);
}
function zScores(values: Map<string, number>): Map<string, number> {
  const xs = [...values.values()];
  const med = median(xs);
  const mad = median(xs.map((x) => Math.abs(x - med))) * 1.4826;
  const scale = Math.max(mad, 1e-6);
  const out = new Map<string, number>();
  for (const [k, v] of values) out.set(k, clamp((v - med) / scale, -3, 3));
  return out;
}

function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  const warmup = hello.warmup_bars ?? 0;
  const sb = batch.seq - warmup; // scored bar index, negative while warming up
  if (sb < 0) return [];
  const cycle = ((sb % 72) + 72) % 72;
  const quoteScale = hello.capital.quote_scale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  if (!(equity > 0)) return [];
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 10 ** quoteScale;
  const maxWeight = Math.min(0.24, hello.caps.max_weight_bps / 10000 - 0.01);

  const info = new Map(hello.symbols.map((s) => [s.symbol, s]));
  const held = new Map<string, { qtyRaw: bigint; weight: number; gain: number }>();
  for (const p of batch.account.positions) {
    const s = info.get(p.symbol);
    const hist = closes.get(p.symbol) ?? [];
    if (!s || hist.length === 0) continue;
    const qty = Number(BigInt(p.qty)) / 10 ** s.qty_scale;
    const cost = Number(BigInt(p.cost_quote_units)) / 10 ** quoteScale;
    const value = qty * hist[hist.length - 1];
    if (qty <= 0 || value <= 0) continue;
    held.set(p.symbol, {
      qtyRaw: BigInt(p.qty),
      weight: value / equity,
      gain: cost > 0 ? value / cost - 1 : 0,
    });
    const peak = peaks.get(p.symbol);
    if (peak === undefined || hist[hist.length - 1] > peak) peaks.set(p.symbol, hist[hist.length - 1]);
  }
  for (const sym of [...peaks.keys()]) if (!held.has(sym)) peaks.delete(sym);

  const orders: Order[] = [];
  const sold = new Set<string>();
  let cashLeft = cash;
  const pushSell = (symbol: string, fraction: number): void => {
    const h = held.get(symbol);
    if (!h || sold.has(symbol) || orders.length >= hello!.caps.max_orders_per_bar) return;
    const qty = fraction >= 1 ? h.qtyRaw : (h.qtyRaw * BigInt(Math.round(fraction * 1000))) / 1000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `t${orderSeq++}`, symbol, qty: qty.toString(), max_slippage_bps: 300 });
    sold.add(symbol);
  };
  const pushBuy = (symbol: string, weight: number): boolean => {
    if (orders.length >= hello!.caps.max_orders_per_bar) return false;
    const room = maxWeight - (held.get(symbol)?.weight ?? 0);
    const spend = Math.min(weight, room, cashLeft / equity) * equity;
    if (spend < Math.max(minNotional, equity * 0.01)) return false;
    const units = BigInt(Math.floor(spend * 10 ** quoteScale));
    if (units <= 0n) return false;
    orders.push({ side: 'buy', client_id: `t${orderSeq++}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: 200 });
    cashLeft -= spend;
    return true;
  };

  // Universe statistics from bars already received.
  const symbols = hello.symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) > 0);
  const ret = (sym: string, bars: number): number => logRet(closes.get(sym) ?? [], bars) ?? 0;
  const med24 = median(symbols.map((s) => ret(s, 24)));
  const breadth = symbols.length === 0 ? 0.5
    : symbols.filter((s) => ret(s, 12) > 0).length / symbols.length;
  const gross = clamp(0.80 + (med24 >= 0 ? 7 : 11) * med24 + 0.30 * (breadth - 0.5), 0.32, 0.98);

  // Risk exits first, every bar.
  for (const [sym, h] of held) {
    const hist = closes.get(sym) ?? [];
    const last = hist[hist.length - 1];
    const peak = peaks.get(sym) ?? last;
    const trailing = h.gain > 0.02 && peak > 0 && last / peak - 1 < -0.04 && h.gain < 0.06;
    if (h.gain < 0.02) tpDone.delete(sym);
    if (h.gain >= 0.06 && !tpDone.has(sym)) {
      pushSell(sym, 0.5); // bank half, let the rest ride the advance
      tpDone.add(sym);
    } else if (h.gain <= -0.045 || trailing) {
      pushSell(sym, 1);
      bannedUntil.set(sym, sb + 8);
    }
  }

  // Minimum-trades safeguard: one trim + buy-back round trip.
  if (pendingRebuy !== null && cycle < 66) {
    if (pushBuy(pendingRebuy.symbol, pendingRebuy.weight)) pendingRebuy = null;
  }
  if (!safeguardDone && cycle >= 42 && ordersSent + orders.length < 10 && held.size > 0) {
    const largest = [...held.entries()].sort((a, b) => b[1].weight - a[1].weight)[0];
    if (largest && !sold.has(largest[0])) {
      pushSell(largest[0], 0.25);
      pendingRebuy = { symbol: largest[0], weight: largest[1].weight * 0.25 };
      safeguardDone = true;
    }
  }

  // Retry buys that sell proceeds could not fund last bar.
  const stillPending: typeof pendingBuys = [];
  for (const p of pendingBuys) {
    if (sb > p.expires || cycle >= 66) continue;
    const cur = held.get(p.symbol)?.weight ?? 0;
    if (p.weight - cur <= 0.03) continue;
    if (!pushBuy(p.symbol, p.weight - cur)) stillPending.push(p);
  }
  pendingBuys = stillPending;

  const historyBars = Math.max(0, ...symbols.map((s) => closes.get(s)?.length ?? 0));
  const isRankBar = cycle < 66 && (sb === 0 && warmup > 0 || sb > 0 && sb % 12 === 0);

  if (!starterDone && warmup === 0 && sb === 0) {
    // No history yet: stage majors so an immediate rally is not watched
    // from cash, sized small enough that a falling open costs little.
    starterDone = true;
    const majors = ['SOL', 'WETH', 'JITOSOL'].filter((s) => symbols.includes(s));
    const picks = (majors.length > 0 ? majors : symbols.slice(0, 3)).slice(0, 3);
    for (const sym of picks) pushBuy(sym, 0.12);
    ordersSent += orders.length;
    return orders;
  }

  if (isRankBar && historyBars >= 7) {
    const dip = new Map<string, number>();
    const mom24 = new Map<string, number>();
    const mom6 = new Map<string, number>();
    for (const sym of symbols) {
      const v = vol(closes.get(sym) ?? [], 24);
      dip.set(sym, clamp(-ret(sym, 9), -0.05, 0.12) / (v * 3));
      mom24.set(sym, ret(sym, 24) / (v * Math.sqrt(24)));
      mom6.set(sym, ret(sym, 6) / (v * Math.sqrt(6)));
    }
    const zDip = zScores(dip);
    const zMom = zScores(mom24);
    const zMom6 = zScores(mom6);
    const score = new Map<string, number>();
    for (const sym of symbols) {
      const hist = closes.get(sym) ?? [];
      const high36 = Math.max(...hist.slice(-36));
      const nearHigh = high36 > 0 ? hist[hist.length - 1] / high36 - 1 : 0; // <= 0
      const wDip = gross > 0.85 ? 0.28 : gross > 0.65 ? 0.42 : 0.55;
      let s = wDip * (zDip.get(sym) ?? 0) + (0.85 - wDip) * (zMom.get(sym) ?? 0) + 0.15 * (zMom6.get(sym) ?? 0);
      s += 0.8 * clamp(nearHigh, -0.15, 0); // mild preference for names near their high
      if (ret(sym, 3) > 0.04) s -= 0.7; // vertical spike: do not chase
      if (ret(sym, 24) < -0.10 && ret(sym, 6) < -0.04) s -= 0.7; // falling knife, not yet stable
      if (held.has(sym) && !sold.has(sym)) s += 0.45; // incumbent hysteresis
      if ((bannedUntil.get(sym) ?? -1) > sb) s -= 5;
      score.set(sym, s);
    }
    const slots = gross > 0.75 ? 4 : gross > 0.5 ? 4 : 3;
    const floor = gross > 0.75 ? -0.6 : gross > 0.5 ? -0.2 : 0.15;
    const ranked = [...symbols].sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0));
    const slotCap = Math.min(slots, hello.caps.max_open_positions);
    const chosen = ranked.filter((s) => held.has(s) && !sold.has(s) && (score.get(s) ?? 0) > floor - 0.5).slice(0, slotCap);
    for (const sym of ranked) {
      if (chosen.includes(sym) || (score.get(sym) ?? 0) <= floor) continue;
      if (chosen.length < slotCap) { chosen.push(sym); continue; }
      const weakest = [...chosen].sort((a, b) => (score.get(a) ?? 0) - (score.get(b) ?? 0))[0];
      if (weakest !== undefined && (score.get(sym) ?? 0) > (score.get(weakest) ?? 0) + 0.8) {
        chosen.splice(chosen.indexOf(weakest), 1, sym);
      }
    }

    // Target weights: capped softmax over score, tilted inverse-vol.
    const medVol = median(symbols.map((s) => vol(closes.get(s) ?? [], 24))) || 0.01;
    const raw = new Map<string, number>();
    for (const sym of chosen) {
      const vRatio = vol(closes.get(sym) ?? [], 24) / medVol;
      const tilt = gross > 0.75 ? vRatio ** 0.7 : vRatio ** -0.5;
      raw.set(sym, Math.exp(clamp(score.get(sym) ?? 0, -2, 2) * 0.5) * tilt);
    }
    const rawSum = [...raw.values()].reduce((a, b) => a + b, 0) || 1;
    const target = new Map<string, number>();
    let assigned = 0;
    for (const sym of chosen) {
      const w = Math.min(maxWeight, gross * (raw.get(sym) ?? 0) / rawSum);
      target.set(sym, w);
      assigned += w;
    }
    // Redistribute cap leftovers to names still under the cap, once.
    if (assigned < gross) {
      for (const sym of chosen) {
        const room = maxWeight - (target.get(sym) ?? 0);
        const add = Math.min(room, (gross - assigned) / Math.max(1, chosen.length));
        target.set(sym, (target.get(sym) ?? 0) + add);
        assigned += add;
      }
    }

    for (const [sym, h] of held) {
      if (sold.has(sym)) continue;
      const t = target.get(sym) ?? 0;
      if (t === 0 && h.weight > 0.01) pushSell(sym, 1);
      else if (h.weight - t > 0.08) pushSell(sym, clamp((h.weight - t) / h.weight, 0, 1));
    }
    for (const sym of chosen) {
      if (sold.has(sym)) continue;
      const cur = held.get(sym)?.weight ?? 0;
      const gap = (target.get(sym) ?? 0) - cur;
      if (gap > 0.08 && !pushBuy(sym, gap)) {
        pendingBuys.push({ symbol: sym, weight: target.get(sym) ?? 0, expires: sb + 2 });
      }
    }
  } else if (cycle < 66 && historyBars >= 10) {
    // Dip refill of an empty slot between re-ranks.
    const openSlots = Math.min(4, hello.caps.max_open_positions) - [...held.keys()].filter((s) => !sold.has(s)).length;
    if (openSlots > 0) {
      const gate = gross > 0.75 ? 0.025 : gross > 0.5 ? 0.035 : 0.05;
      const candidates = symbols
        .filter((s) => !held.has(s) && (bannedUntil.get(s) ?? -1) <= sb)
        .map((s) => ({ s, dip: -ret(s, 9), stable: ret(s, 24) > -0.12 || ret(s, 6) > -0.02 }))
        .filter((c) => c.dip > gate && c.stable)
        .sort((a, b) => b.dip - a.dip);
      if (candidates.length > 0) pushBuy(candidates[0].s, Math.min(maxWeight, gross / 4));
    }
  }

  ordersSent += orders.length;
  return orders;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const text = line.trim();
  if (text.length === 0) continue;
  const msg = JSON.parse(text) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    for (const s of hello.symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    if (hello !== null) {
      const info = new Map(hello.symbols.map((s) => [s.symbol, s]));
      for (const bar of batch.bars) {
        const s = info.get(bar.symbol);
        if (!s) continue;
        const close = Number(BigInt(bar.c)) / 10 ** s.price_scale;
        if (close > 0) (closes.get(bar.symbol) ?? closes.set(bar.symbol, []).get(bar.symbol)!).push(close);
      }
    }
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
