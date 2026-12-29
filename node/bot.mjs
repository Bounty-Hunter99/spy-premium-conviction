// SPY Premium Conviction — one-position ATM call bot, premium 95% of equity.
//
// Strategy (fixed, no discretion):
//   - Hold at most ONE position: an at-the-money SPY call, expiry 5-12 days.
//   - Size by premium: build toward 95% of equity in premium, in slices of
//     at most 24.5% of equity per order (venue single-order cap is 25%).
//     Initial fills can be volume-capped, so top the same contract up on
//     later cycles until premium held reaches 90% of equity.
//   - Exit the whole position at +14% premium (take profit) or -7% premium
//     (stop). No ratchet, no day lock, no day stop, no halt: after any exit
//     the next cycle opens a fresh ATM call again (auto reopen).
//   - Flatten everything 30 minutes before the race deadline so the final
//     split is cash, not expiring premium.
//   - Long premium only: worst case per position is the premium paid.
//
// Orders carry client_order_id "mf1.<commit8>.<n>"; the counter is written
// to the state file before each order is sent so ids never repeat.
// Env: CT_API_KEY, RACE_COMMIT8 required; PREDICTED_API_URL,
// POLL_INTERVAL_SEC (default 30), BOT_STATE, BOT_LOG optional.

import fs from 'node:fs';

const PREMIUM_TARGET = 0.95;
const PREMIUM_DONE = 0.90;
const SLICE_MAX = 0.245;
const TP_PREMIUM = 0.14;
const STOP_PREMIUM = -0.07;
const FLATTEN_AT_MS = Date.parse('2027-01-04T21:00:00Z');
const NYSE_HOLIDAYS = new Set(['2027-01-01']);

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}
const apiBase = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = need('CT_API_KEY');
const commit8 = need('RACE_COMMIT8').toLowerCase();
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '30'));
const stateFile = process.env.BOT_STATE?.trim() || '';
const logFile = process.env.BOT_LOG?.trim() || '';

let state = { seq: 0, contractCache: null };
if (stateFile && fs.existsSync(stateFile)) {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { /* fresh */ }
}
function saveState() {
  if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}
function log(event, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  console.log(line);
  if (logFile) fs.appendFileSync(logFile, line + '\n');
}

async function api(path, init = {}) {
  const res = await fetch(apiBase + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
async function publicJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'spy-premium-conviction/1.0' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

// NYSE regular session clock, America/New_York 09:30-16:00 weekdays.
function nyNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
    weekday: get('weekday'),
  };
}
function marketOpen() {
  const ny = nyNow();
  if (ny.weekday === 'Sat' || ny.weekday === 'Sun' || NYSE_HOLIDAYS.has(ny.date)) return false;
  return ny.minutes >= 570 && ny.minutes < 960;
}

async function spySpot() {
  const doc = await publicJson('https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=5d&interval=1d');
  const result = doc?.chart?.result?.[0];
  const spot = Number(result?.meta?.regularMarketPrice);
  if (!(spot > 0)) throw new Error('SPY spot unavailable');
  return spot;
}

// Pick the ATM SPY call expiring 5-12 days out (target ~8 days). The
// instrument list pages by cursor; stop once expiries pass the window.
async function pickContract(spot) {
  const today = nyNow().date;
  const cacheKey = `${today}:${Math.round(spot / 5) * 5}`;
  if (state.contractCache?.key === cacheKey) return state.contractCache.contract;
  const dayMs = 86400_000;
  const minExp = new Date(Date.parse(today + 'T00:00:00Z') + 5 * dayMs).toISOString().slice(0, 10);
  const maxExp = new Date(Date.parse(today + 'T00:00:00Z') + 12 * dayMs).toISOString().slice(0, 10);
  const targetExp = Date.parse(today + 'T00:00:00Z') + 8 * dayMs;
  const found = [];
  let cursor = '';
  for (let page = 0; page < 40; page++) {
    const q = `underlying=SPY&asset_class=option&limit=500${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
    const doc = await api('/v1/instruments?' + q);
    const items = doc.items ?? [];
    if (!items.length) break;
    for (const x of items) {
      if (x.option_type === 'call' && x.expiration >= minExp && x.expiration <= maxExp && x.tradable !== false) {
        found.push(x);
      }
    }
    if (items.at(-1).expiration > maxExp || !doc.has_more) break;
    cursor = doc.next_cursor;
  }
  if (!found.length) return null;
  found.sort((a, b) =>
    (Math.abs(Number(a.strike) - spot) / spot + Math.abs(Date.parse(a.expiration) - targetExp) / dayMs * 0.002)
    - (Math.abs(Number(b.strike) - spot) / spot + Math.abs(Date.parse(b.expiration) - targetExp) / dayMs * 0.002));
  const pick = found[0];
  // Rough ATM premium for sizing only (0.4 * S * sigma * sqrt(T), sigma 16%);
  // fills happen at the venue ask and later top-ups use the real mark.
  const years = Math.max(1, (Date.parse(pick.expiration) - Date.now()) / dayMs) / 365;
  const premiumEst = 0.4 * spot * 0.16 * Math.sqrt(years);
  const contract = { symbol: pick.symbol, strike: Number(pick.strike), expiration: pick.expiration, premiumEst };
  state.contractCache = { key: cacheKey, contract };
  saveState();
  return contract;
}

async function sendOrder(side, symbol, qty, reason) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  saveState();
  const body = {
    client_order_id: clientOrderId, symbol, asset_class: 'option',
    side, type: 'market', qty: String(qty), time_in_force: 'day',
  };
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const order = accepted.order ?? {};
  log('order', {
    ...body, reason,
    status: order.status ?? 'accepted',
    filled_qty: order.filled_qty ?? null,
    avg_fill_price: order.avg_fill_price ?? order.average_price ?? order.fill_price ?? null,
  });
  return order;
}

async function cycle() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = (posDoc.items ?? []).filter((p) => Number(p.qty) !== 0);
  const open = marketOpen();
  log('cycle', {
    equity, market_open: open,
    positions: positions.map((p) => ({ symbol: p.symbol, qty: p.qty, mark: p.mark_price ?? null, avg_cost: p.avg_cost ?? null })),
  });
  if (!open) return;

  const flattenAll = Date.now() >= FLATTEN_AT_MS;

  // Exit check on the held position: TP +14% / stop -7% of entry premium.
  if (positions.length) {
    const p = positions[0];
    const qty = Number(p.qty);
    const mark = p.mark_price != null ? Number(p.mark_price) : null;
    const entryPremium = p.avg_cost != null ? Number(p.avg_cost) : null;
    let reason = '';
    if (qty < 0) reason = 'cover_short';
    else if (flattenAll) reason = 'deadline_flatten';
    else if (mark != null && entryPremium > 0) {
      const ret = mark / entryPremium - 1;
      if (ret >= TP_PREMIUM) reason = 'pos_tp';
      else if (ret <= STOP_PREMIUM) reason = 'pos_stop';
    }
    if (reason) {
      try {
        await sendOrder(qty < 0 ? 'buy' : 'sell', p.symbol, Math.abs(qty), reason);
        log('exit', { symbol: p.symbol, qty: Math.abs(qty), reason, mark, entry_premium: entryPremium });
      } catch (err) {
        log('exit_refused', { symbol: p.symbol, reason, error: err.message });
      }
      return; // auto reopen happens next cycle once flat
    }
    // Top the same contract up toward 95% premium (fills can be capped).
    if (mark > 0) {
      const heldPremium = Math.abs(qty) * mark * 100;
      if (heldPremium < PREMIUM_DONE * equity) {
        const sliceUsd = Math.min(PREMIUM_TARGET * equity - heldPremium, SLICE_MAX * equity);
        const sliceQty = Math.floor(sliceUsd / (mark * 100));
        if (sliceQty >= 1) {
          try {
            await sendOrder('buy', p.symbol, sliceQty, 'premium_topup');
            log('topup', { symbol: p.symbol, qty: sliceQty, held_premium: Math.round(heldPremium), equity: Math.round(equity) });
          } catch (err) {
            log('topup_refused', { symbol: p.symbol, error: err.message });
          }
        }
      }
    }
    return;
  }

  if (flattenAll) return;

  // Flat: open a fresh ATM call, sliced under the 24.5% per-order cap.
  const spot = await spySpot();
  const contract = await pickContract(spot);
  if (!contract) { log('no_contract', { spot }); return; }
  let remainingQty = Math.floor((PREMIUM_TARGET * equity) / (contract.premiumEst * 100));
  let filledTotal = 0;
  while (remainingQty >= 1) {
    const sliceQty = Math.min(remainingQty, Math.floor((SLICE_MAX * equity) / (contract.premiumEst * 100)));
    if (sliceQty < 1) break;
    let order;
    try {
      order = await sendOrder('buy', contract.symbol, sliceQty, 'atm_call_entry');
    } catch (err) {
      log('entry_refused', { symbol: contract.symbol, error: err.message });
      break;
    }
    const filled = Number(order?.filled_qty ?? 0);
    filledTotal += filled;
    remainingQty -= sliceQty;
    if (filled < sliceQty * 0.5) break; // volume/feed cap: top up next cycles
  }
  log('entry', {
    symbol: contract.symbol, strike: contract.strike, expiration: contract.expiration,
    spot, premium_est: +contract.premiumEst.toFixed(2), filled_qty: filledTotal,
    target_premium_usd: Math.round(PREMIUM_TARGET * equity), equity: Math.round(equity),
  });
}

log('start', { commit8, poll_sec: pollSec, premium_target: PREMIUM_TARGET, tp: TP_PREMIUM, stop: STOP_PREMIUM });
while (true) {
  try { await cycle(); } catch (err) { log('cycle_error', { error: err.message }); }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, pollSec * 1000));
}
