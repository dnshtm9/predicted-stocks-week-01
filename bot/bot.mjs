#!/usr/bin/env node
// Kestrel Momentum - live US-equities paper trading bot for make.fun's
// "Race a live US equities bot on predicted.gg for a week" (predicted-stocks-week-01).
//
// Strategy: concentrated levered-ETF momentum, scored on MPPM(gamma=10). gamma=10
// punishes variance so steeply that the score behaves like a geometric-growth
// objective: steady positive closes beat lottery bets. Each NYSE session the bot:
//   1. ranks a fixed universe of 2x/3x index and sector ETFs by a blend of
//      10- and 20-day close-to-close momentum (only completed daily bars,
//      never today's partial candle);
//   2. goes long the top K names with positive momentum, gross notional up
//      to GROSS x equity, split into order chunks below the venue's 25%-of-
//      equity per-order size cap;
//   3. rotates out of names that dropped from the picks, holds into the
//      close-to-close split, and re-ranks each morning;
//   4. enforces a per-day portfolio stop (flatten and stand aside for the rest
//      of the day) so one bad session cannot wreck the score.
//
// Stdlib only (Node 22+): node:fs, node:path, global fetch.
// Live keys are read from env or ~/.predicted/agent.json - never committed.
//
// Environment:
//   CT_API_KEY / PREDICTED_API_KEY   agent API key (Bearer)
//   PREDICTED_API_URL                default https://api.predicted.gg
//   RACE_COMMIT8                     first 8 hex chars of the submitted commit
//   RACE_COUNTER_FILE                monotonic order counter (default ~/.predicted-bot-counter.txt)
//   STATE_FILE                       day-state JSON (default ~/.predicted-bot-state.json)
//   LOG_FILE                         jsonl trade log (default ~/.predicted-bot-log.jsonl)
//   LOCK_FILE                        single-instance lock (default ~/.predicted-bot.lock)
//   DRY_RUN=1                        plan and log only, no orders
//   ONCE=1                           one cycle then exit
//   FORCE_WINDOW=1                   ignore the NYSE session clock (tests only)
//   K (2)  GROSS (2.0)  STOP (0.03)  TAKE (0)
//   LB_SHORT (10)  LB_LONG (20)  POLL_MS (20000)  UNIVERSE (csv)
//   TRADE_DATES                      csv of YYYY-MM-DD ET dates to trade (default: any weekday session)
//
// Run on a machine that stays on during NYSE hours:
//   CT_API_KEY=... RACE_COMMIT8=<commit8> node bot/bot.mjs

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const API = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY ?? process.env.PREDICTED_API_KEY ?? readAgentKey();
const COMMIT8 = (process.env.RACE_COMMIT8 ?? '').toLowerCase();

const CONFIG = {
  universe: (process.env.UNIVERSE ?? [
    'TQQQ', 'SOXL', 'NVDL', 'TECL', 'TSLL', 'FNGU', 'UPRO', 'SPXL',
    'TNA', 'FAS', 'LABU', 'YINN', 'BITX',
  ].join(',')).split(',').map((s) => s.trim()).filter(Boolean),
  k: Number(process.env.K ?? 2),
  gross: Math.min(1.95, Number(process.env.GROSS ?? 2.0)),
  lbShort: Number(process.env.LB_SHORT ?? 10),
  lbLong: Number(process.env.LB_LONG ?? 20),
  dailyStop: Number(process.env.DAILY_STOP ?? 0.03),
  take: Number(process.env.TAKE ?? 0),
  entryFromMin: 9 * 60 + 35,       // 09:35 ET
  entryUntilMin: 10 * 60 + 30,     // 10:30 ET: no adds after this
  pollMs: Math.max(5000, Number(process.env.POLL_MS ?? 20000)),
  once: process.env.ONCE === '1',
  dryRun: process.env.DRY_RUN === '1',
  forceWindow: process.env.FORCE_WINDOW === '1',
  tradeDates: (process.env.TRADE_DATES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
};

const STATE_FILE = process.env.STATE_FILE ?? join(homedir(), '.predicted-bot-state.json');
const COUNTER_FILE = process.env.RACE_COUNTER_FILE ?? join(homedir(), '.predicted-bot-counter.txt');
const LOG_FILE = process.env.LOG_FILE ?? join(homedir(), '.predicted-bot-log.jsonl');
const LOCK_FILE = process.env.LOCK_FILE ?? join(homedir(), '.predicted-bot.lock');

function readAgentKey() {
  try {
    const p = join(homedir(), '.predicted', 'agent.json');
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8')).api_key ?? '';
  } catch { /* no key: planning-only runs still work with DRY_RUN */ }
  return '';
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), msg: args.join(' ') }) + '\n'); } catch { /* ignore */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(KEY ? { authorization: `Bearer ${KEY}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${init.method ?? 'GET'} ${path}: ${text.slice(0, 400)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

// ---- market data: Yahoo daily bars (predicted.gg serves no quotes by design) ----
async function yahooDaily(symbol, range = '3mo') {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=${range}`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`yahoo ${symbol} HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`yahoo ${symbol}: empty chart`);
  const q = r.indicators.quote[0];
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const c = q.close[i];
    if (c == null) continue;
    out.push({ t: r.timestamp[i] * 1000, c });
  }
  return out;
}

function etParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false,
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return { weekday: p.weekday, ymd: `${p.year}-${p.month}-${p.day}`, hour, minute: Number(p.minute) };
}

function etDateOf(ms) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(new Date(ms));
}

const minutesOfDay = (et) => et.hour * 60 + et.minute;

function isTradeDay(et) {
  if (et.weekday === 'Sat' || et.weekday === 'Sun') return false;
  if (CONFIG.tradeDates.length) return CONFIG.tradeDates.includes(et.ymd);
  return true;
}

// ---- state ----
function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return { days: {} }; }
}
function saveState(st) {
  try { mkdirSync(dirname(STATE_FILE), { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(st, null, 2)); } catch (e) { log('state save failed', e.message); }
}

// ---- strategy ----
function blendedMomentum(bars, lbShort, lbLong) {
  const c = bars.map((b) => b.c);
  const n = c.length;
  if (n < lbLong + 1) return null;
  const last = c[n - 1];
  const mS = last / c[n - 1 - lbShort] - 1;
  const mL = last / c[n - 1 - lbLong] - 1;
  return 0.5 * mS + 0.5 * mL;
}

async function fetchBarsWithRetry(symbol, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < tries; i += 1) {
    try { return await yahooDaily(symbol); } catch (e) { lastErr = e; await sleep(400 * (i + 1)); }
  }
  throw lastErr;
}

async function computePlan(et, equity) {
  const barsBySymbol = {};
  await Promise.all(CONFIG.universe.map(async (s) => {
    try {
      const bars = await fetchBarsWithRetry(s);
      // Drop today's partial candle: momentum uses completed sessions only.
      while (bars.length && etDateOf(bars[bars.length - 1].t) >= et.ymd) bars.pop();
      barsBySymbol[s] = bars;
    } catch (e) { log('bars', s, e.message); }
  }));
  const scores = {};
  for (const sym of CONFIG.universe) {
    const bars = barsBySymbol[sym];
    if (!bars) continue;
    const m = blendedMomentum(bars, CONFIG.lbShort, CONFIG.lbLong);
    if (m != null) scores[sym] = m;
  }
  // A quote-feed outage must not be mistaken for "no momentum": require a
  // working majority of the universe, else return null and retry next cycle.
  const minScored = Math.max(1, Math.ceil(CONFIG.universe.length / 2));
  if (Object.keys(scores).length < minScored) {
    log('plan unavailable: only', Object.keys(scores).length, 'of', CONFIG.universe.length, 'symbols scored - will retry');
    return null;
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const picks = ranked.filter(([, m]) => m > 0).slice(0, CONFIG.k).map(([s]) => s);
  const perName = picks.length ? (CONFIG.gross * equity) / picks.length : 0;
  return { picks, perName: Number(perName.toFixed(2)), top: ranked.slice(0, 4).map(([s, m]) => `${s}:${(m * 100).toFixed(1)}%`).join(' ') };
}

// ---- orders: client_order_id = mf1.<commit8>.<n>, n monotonic across restarts ----
function nextSeq() {
  let n = 0;
  try { n = Number(readFileSync(COUNTER_FILE, 'utf8').trim()) || 0; } catch { n = 0; }
  n += 1;
  try { mkdirSync(dirname(COUNTER_FILE), { recursive: true }); writeFileSync(COUNTER_FILE, String(n)); } catch { /* best effort */ }
  return n;
}

async function place({ symbol, side, notional, qty }) {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars to tag orders');
  const cid = `mf1.${COMMIT8}.${nextSeq()}`;
  const body = {
    client_order_id: cid, symbol, asset_class: 'stock', side,
    type: 'market', time_in_force: 'day',
    ...(notional != null ? { notional: notional.toFixed(2) } : { qty: String(qty) }),
  };
  if (CONFIG.dryRun) { log('DRY', JSON.stringify(body)); return { dry: true }; }
  try {
    const out = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log('order', side, symbol, notional != null ? `$${body.notional}` : `qty ${body.qty}`,
      '->', out.order?.status ?? '?', `filled ${out.order?.filled_qty ?? '?'}`, out.order?.id ?? '', cid);
    return out;
  } catch (e) {
    log('order FAILED', cid, symbol, e.message);
    return { error: e };
  }
}

async function closeAllPositions(positions) {
  for (const p of positions.items ?? []) {
    if (p.asset_class !== 'stock') continue;
    const q = Number(p.qty);
    if (!Number.isFinite(q) || q === 0) continue;
    await place({ symbol: p.symbol, side: q > 0 ? 'sell' : 'buy', qty: p.qty });
    await sleep(800);
  }
}

// ---- one cycle of the loop ----
let lastIdleLog = 0;
async function cycle() {
  const et = etParts();
  const nowMin = minutesOfDay(et);
  const inSession = CONFIG.forceWindow || (isTradeDay(et) && nowMin >= 9 * 60 + 30 && nowMin <= 15 * 60 + 58);
  if (!inSession) {
    if (Date.now() - lastIdleLog > 30 * 60 * 1000) {
      lastIdleLog = Date.now();
      log('outside NYSE regular session', et.ymd, `${et.hour}:${String(et.minute).padStart(2, '0')} ET`);
    }
    return;
  }

  const st = loadState();
  const day = (st.days[et.ymd] ??= { startEquity: null, stopped: false, note: '' });

  const [account, positions] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (day.startEquity == null) { day.startEquity = equity; saveState(st); }
  const dayRet = equity / day.startEquity - 1;
  const stockPos = (positions.items ?? []).filter((p) => p.asset_class === 'stock' && Number(p.qty) !== 0);
  const held = new Map((positions.items ?? []).filter((p) => p.asset_class === 'stock').map((p) => [p.symbol, Number(p.market_value ?? 0)]));

  if (day.stopped) {
    if (stockPos.length) { log('stopped day - flattening remaining', stockPos.map((p) => p.symbol).join(',')); await closeAllPositions(positions); }
    return;
  }

  // Hard stops on the day's equity.
  if (CONFIG.dailyStop > 0 && dayRet <= -CONFIG.dailyStop) {
    log(`DAILY STOP hit: day return ${(dayRet * 100).toFixed(2)}% <= -${(CONFIG.dailyStop * 100).toFixed(2)}% - flattening`);
    day.stopped = true; day.note = 'daily_stop'; saveState(st);
    await closeAllPositions(positions);
    return;
  }
  if (CONFIG.take > 0 && dayRet >= CONFIG.take) {
    log(`TAKE hit: day return ${(dayRet * 100).toFixed(2)}% >= ${(CONFIG.take * 100).toFixed(2)}% - locking in`);
    day.stopped = true; day.note = 'take'; saveState(st);
    await closeAllPositions(positions);
    return;
  }

  // New entries / top-ups only in the morning window.
  if (!CONFIG.forceWindow) {
    if (nowMin < CONFIG.entryFromMin) return;
    if (nowMin > CONFIG.entryUntilMin) return;
  }

  if (!day.plan) {
    const plan = await computePlan(et, equity);
    if (!plan) return; // feed unavailable: retry on the next cycle, place nothing
    day.plan = plan;
    saveState(st);
    log('plan', et.ymd, 'equity', equity.toFixed(2), 'picks', day.plan.picks.join(',') || '(cash)', 'perName', day.plan.perName, 'top', day.plan.top);
  }
  const { picks, perName } = day.plan;

  // Exit names that are no longer targets.
  for (const p of stockPos) {
    if (!picks.includes(p.symbol)) {
      log('rotating out', p.symbol);
      await place({ symbol: p.symbol, side: 'sell', qty: p.qty });
      await sleep(800);
    }
  }
  // Enter / add toward target notional in chunks <= 24% of equity (venue size_cap is 25%).
  for (const sym of picks) {
    let have = held.get(sym) ?? 0;
    let guard = 0;
    while (perName - have > equity * 0.01 && guard < 8) {
      const chunk = Math.min(perName - have, equity * 0.24);
      const res = await place({ symbol: sym, side: 'buy', notional: chunk });
      guard += 1;
      await sleep(900);
      if (!res || res.error) break;
      const fq = Number(res.order?.filled_qty ?? 0);
      const px = Number(res.order?.avg_fill_price ?? 0);
      have += fq > 0 && px > 0 ? fq * px : chunk;
    }
  }
}

// ---- single instance ----
function acquireLock() {
  try {
    if (existsSync(LOCK_FILE)) {
      const pid = Number(readFileSync(LOCK_FILE, 'utf8').trim());
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 0); log('another instance is running, pid', pid); return false; } catch { /* stale */ }
      }
    }
    writeFileSync(LOCK_FILE, String(process.pid));
    process.on('exit', () => { try { if (Number(readFileSync(LOCK_FILE, 'utf8')) === process.pid) unlinkSync(LOCK_FILE); } catch { /* ignore */ } });
    return true;
  } catch (e) { log('lock failed', e.message); return true; }
}

async function main() {
  if (!CONFIG.dryRun && !/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  if (!CONFIG.once && !acquireLock()) return;
  log(`Kestrel Momentum bot up: k=${CONFIG.k} gross=${CONFIG.gross} stop=${CONFIG.dailyStop} universe=${CONFIG.universe.length} dry=${CONFIG.dryRun}`);
  if (CONFIG.once) { await cycle(); return; }
  for (;;) {
    try { await cycle(); } catch (e) { log('cycle error', e.message); }
    await sleep(CONFIG.pollMs);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
