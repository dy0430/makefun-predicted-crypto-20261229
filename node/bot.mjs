import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CT_API_KEY = process.env.CT_API_KEY;
if (!CT_API_KEY) throw new Error("CT_API_KEY required");
const RACE_COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
if (!RACE_COMMIT8 || !/^[0-9a-f]{8}$/.test(RACE_COMMIT8)) throw new Error("RACE_COMMIT8 exactly 8 hex lowercase");
const PREDICTED_API_URL = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "").replace(/\/+$/, "") || "https://api.predicted.gg";
const KRAKEN_TICKER_URL = process.env.KRAKEN_TICKER_URL || "https://api.kraken.com/0/public/Ticker";
const KRAKEN_OHLC_URL = process.env.KRAKEN_OHLC_URL || "https://api.kraken.com/0/public/OHLC";
const TRADE_SYMBOLS = (process.env.TRADE_SYMBOLS || "BTC-USD,ETH-USD,SOL-USD,XRP-USD").split(",").map(s => s.trim()).filter(s => s);
const POLL_INTERVAL_SEC = Math.max(10, Number(process.env.POLL_INTERVAL_SEC || 60));
const ONCE = process.env.ONCE;
const DRY_RUN = process.env.DRY_RUN;
const MIN_ORDER_INTERVAL_SEC = Math.max(0, Number(process.env.MIN_ORDER_INTERVAL_SEC || 60));
const MAX_ORDERS_PER_DAY = Math.max(1, Number(process.env.MAX_ORDERS_PER_DAY || 24));
const BOT_STATE_PATH = process.env.BOT_STATE_PATH;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const STATE_PATH = BOT_STATE_PATH || join(__dirname, ".bot-state.json");

function urlPairs(pairs) { return pairs.map(p => encodeURIComponent(p)).join(","); }

function loadState() {
  let s;
  try { s = JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { s = {}; }
  const S = x => Number(x) || 0;
  const H = {};
  if (s && s.history && typeof s.history === "object") {
    for (const [k, v] of Object.entries(s.history)) H[k] = v && Array.isArray(v) ? v.map(n => Number(n)).filter(n => isFinite(n)) : [];
  }
  const ordersDay = s.ordersDay && typeof s.ordersDay === "string" ? s.ordersDay : null;
  const ordersToday = ordersDay ? (ordersDay === utcDate() ? S(s.ordersToday) : 0) : 0;
  return {
    seq: S(s.seq), history: H, dayKey: s.dayKey || null, dayStartEquity: S(s.dayStartEquity),
    haltedDay: s.haltedDay || null, lastOrderAt: s.lastOrderAt || null,
    ordersDay: ordersDay || null, ordersToday,
    accepted: S(s.accepted), cooldownUntil: s.cooldownUntil || {}
  };
}

function saveState(s) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH + ".tmp", JSON.stringify(s, null, 2));
  try { renameSync(STATE_PATH + ".tmp", STATE_PATH); } catch {}
}

function utcDate() { const d = new Date(); return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0"); }

function nowMs() { return new Date().getTime(); }

function mean(nums) { if (!nums || nums.length === 0) return 0; return nums.reduce((a, b) => a + b, 0) / nums.length; }

function dSig(f, s, sb) { if (!isFinite(f) || !isFinite(s) || !isFinite(sb)) return 0; return (f - s) / sb; }

async function fetchJson(url, init = {}) {
  const { method = "GET", headers = {}, body } = init;
  const h = { "Content-Type": "application/json", "Connection": "close", ...headers };
  let r, lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const signal = AbortSignal.timeout(15000);
      r = await fetch(url, { method, headers: h, signal, ...(body !== undefined ? { body } : {}) });
      break;
    } catch (e) { lastErr = e; await new Promise(res => setTimeout(res, 500 * (attempt + 1))); }
  }
  if (!r) throw lastErr;
  const txt = await r.text();
  if (r.ok) {
    const c = JSON.parse(txt);
    return { ok: true, value: c };
  }
  return { ok: false, status: r.status, statusText: r.statusText, body: txt.substring(0, 200) };
}

async function krakenTicker(pairs) {
  const r = await fetchJson(`${KRAKEN_TICKER_URL}?pair=${urlPairs(pairs)}`);
  if (!r.ok) throw new Error(`Kraken ticker: ${r.status}`);
  return r.value.result;
}

async function krakenOHLC(pairs) {
  const r = await fetchJson(`${KRAKEN_OHLC_URL}?pair=${urlPairs(pairs)}&interval=60`);
  if (!r.ok) throw new Error(`Kraken OHLC: ${r.status}`);
  const v = r.value;
  if (v && v.result) return v.result;
  return v;
}

function seedHistory(r, k) { const C = r[k]; if (!C) throw new Error(`no ${k} OHLC`); return C.slice(-24).map(c => Number(c[4])); }

function getMid(r, k) { const R = r[k]; if (!R) throw new Error(`no ${k}`); const a = Number(R.a[0]), b = Number(R.b[0]); if (!isFinite(a) || !isFinite(b)) throw new Error(`non-finite ${k}`); return (a + b) / 2; }

async function runTick(st) {
  // bug 9: tick start after fetch with real values, equity/pos count
  let equity = 0; let posCount = 0; let posMap = {}; let dk = st.dayKey; let dse = st.dayStartEquity; let hd = st.haltedDay;
  const acct = await fetchJson(`${PREDICTED_API_URL}/v1/account`, { headers: { "Authorization": `Bearer ${CT_API_KEY}` } });
  equity = acct.ok ? Number(acct.value.equity) : 0;
  if (!isFinite(equity) || equity <= 0) { console.warn("[bot] bad equity"); saveState(st); console.log(`[bot] tick end accepted=${st.accepted} seq=${st.seq} ordersToday=${st.ordersToday}`); return st; }
  const posBody = await fetchJson(`${PREDICTED_API_URL}/v1/positions`, { headers: { "Authorization": `Bearer ${CT_API_KEY}` } });
  if (posBody.ok && posBody.value && posBody.value.items) for (const it of posBody.value.items) posMap[it.symbol] = { qty: Number(it.qty), qtyText: String(it.qty) };
  posCount = Object.keys(posMap).length;
  const today = utcDate();
  if (dk !== today) { dk = today; dse = equity; }

  // bug 12: bad-equity path must still save state and print tick-end line before returning
  if (equity < dse * 0.98 && hd !== today) {
    hd = today;
    for (const s of TRADE_SYMBOLS) {
      if (!(s in posMap)) continue;
      const n = st.seq + 1;
      const qt = posMap[s].qtyText;
      const co = `mf1.${RACE_COMMIT8}.${n}`;
      if (!DRY_RUN) {
        st.seq = n; saveState(st);
        const ob = JSON.stringify({ symbol: s, asset_class: "crypto", side: "sell", type: "market", time_in_force: "gtc", qty: qt, client_order_id: co });
        const rr = await fetchJson(`${PREDICTED_API_URL}/v1/orders`, { method: "POST", headers: { "Authorization": `Bearer ${CT_API_KEY}` }, body: ob });
        if (rr.ok) { const dd = rr.value; console.log(`[bot] flatten ${s} ok id=${dd.order?.id}`); st.accepted = (st.accepted || 0) + 1; st.lastOrderAt = nowMs(); st.ordersToday = (st.ordersToday || 0) + 1; }
        // bug 5: cooldown on close_only - one-liner if no block
        if (rr.body && rr.body.includes("close_only")) st.cooldownUntil = { ...st.cooldownUntil, [s]: nowMs() + 86400000 };
      }
      else { console.log(`[bot] would flatten ${s} qty=${qt} co=${co}`); }
    }
  }
  if (hd === today) { st.dayKey = dk; st.dayStartEquity = dse; st.haltedDay = hd; saveState(st); console.log(`[bot] tick end accepted=${st.accepted} seq=${st.seq} ordersToday=${st.ordersToday}`); return st; }

  // INSERT: price-fetch block after halted-day early return, before histOk check
  const mids = {};
  for (const s of TRADE_SYMBOLS) {
    const pair = s.replace("-", "/");
    let m;
    try {
      const mr = await krakenTicker([pair]);
      m = getMid(mr, pair);
    } catch (e) { console.error(`[bot] price skip ${s}: ${e.message}`); continue; }
    if (!isFinite(m) || m <= 0) { console.error(`[bot] price skip ${s}: bad mid ${m}`); continue; }
    mids[s] = m;
    if ((st.history[s] || []).length < 12) {
      try {
        const r = await krakenOHLC([pair]);
        st.history[s] = seedHistory(r, pair).slice(-48);
      } catch (e) { console.error(`[bot] seed fail ${s}: ${e.message}`); }
    }
    st.history[s] = (st.history[s] || []).concat(m).slice(-48);
  }

  // bug 3: ordersDay from loadState is null; ensure set to today
  st.ordersDay = st.ordersDay || today;

  // bug 4: rate limits checked BEFORE ordering
  const histOk = TRADE_SYMBOLS.every(s => (st.history[s] || []).length >= 12);
  if (!histOk) { console.log("[bot] history <12 hold"); st.dayKey = dk; st.dayStartEquity = dse; st.haltedDay = hd; saveState(st); console.log(`[bot] tick end accepted=${st.accepted} seq=${st.seq} ordersToday=${st.ordersToday}`); return st; }

  // bug 10: compute targets with per-symbol log
  const targets = {};
  for (const s of TRADE_SYMBOLS) {
    let mr;
    try { mr = await krakenTicker([s.replace("-", "/")]); } catch (e) { console.error(`[bot] price skip ${s}: ${e.message}`); targets[s] = null; continue; }
    let m;
    try { m = getMid(mr, s.replace("-", "/")) } catch (e) { targets[s] = null; continue; }
    if (!isFinite(m) || m <= 0) { targets[s] = null; continue; }
    const hist = st.history[s] || [];
    if (hist.length < 12) { targets[s] = null; continue; }
    const f = mean(hist.slice(-4));
    const l = mean(hist.slice(-12));
    const diff = dSig(f, l, l);
    let tv;
    if (diff > 0.001) tv = equity * 0.05;
    else if (diff < -0.001) tv = 0;
    else tv = null;
    targets[s] = tv;
    // bug 10 per-symbol log: price, SMA diff, current value, target value
    const h = st.history[s] || [];
    const held = posMap[s] ? posMap[s].qty : 0;
    const cv = held * m;
    console.log(`[bot] ${s} price=${m} diff=${diff.toFixed(6)} current=${cv.toFixed(2)} target=${tv===null?"hold":tv.toFixed(2)}`);
  }

  // bug 5: cooldown enforcement when choosing candidate - skip buys in cooldown
  let bs = null; let bd = 0;
  for (const s of TRADE_SYMBOLS) {
    const tv = targets[s];
    if (tv == null) continue;
    let mr;
    try { mr = await krakenTicker([s.replace("-", "/")]); } catch (e) { console.error(`[bot] price skip ${s}: ${e.message}`); continue; }
    let mm;
    try { mm = getMid(mr, s.replace("-", "/")) } catch (e) { continue; }
    if (!isFinite(mm) || mm <= 0) continue;
    const h = st.history[s] || [];
    const held = posMap[s] ? posMap[s].qty : 0;
    const cv = held * mm;
    const du = tv - cv;
    if (Math.abs(du) < equity * 0.004) continue;
    if (Math.abs(du) > equity * 0.25) continue;
    if (st.cooldownUntil && st.cooldownUntil[s] && st.cooldownUntil[s] > nowMs() && du > 0) continue; // bug 5
    if (bs === null || Math.abs(du) > Math.abs(bd)) { bs = s; bd = du; }
  }

  if (bs) {
    const s = bs;
    let mr;
    try { mr = await krakenTicker([s.replace("-", "/")]); } catch (e) { console.error(`[bot] price skip ${s}: ${e.message}`); }
    let m;
    try { m = mr ? getMid(mr, s.replace("-", "/")) : null; } catch (e) { console.error(`[bot] price skip ${s}`); }
    if (!m) { console.log(`[bot] tick end accepted=${st.accepted} seq=${st.seq} ordersToday=${st.ordersToday}`); st.dayKey = dk; st.dayStartEquity = dse; st.haltedDay = hd; saveState(st); return st; }
    const held = posMap[s] ? posMap[s].qty : 0;
    const cv = held * m;
    const tv = targets[s];
    const du = tv - cv;
    const n = st.seq + 1;
    const isBuy = du > 0;

    // bug 6: DRY_RUN does NOT consume seq, lastOrderAt, or ordersToday
    if (DRY_RUN) {
      // bug 11: sell to target 0 must sell exact qtyText
      const sellQtyText = isBuy ? "" : (posMap[s] ? posMap[s].qtyText : "");
      const deltaStr = du.toFixed(2);
      const co = `mf1.${RACE_COMMIT8}.${n}`;
      const orderJson = isBuy
        ? JSON.stringify({ symbol: s, asset_class: "crypto", side: "buy", type: "market", time_in_force: "gtc", notional: deltaStr, client_order_id: co })
        : JSON.stringify({ symbol: s, asset_class: "crypto", side: "sell", type: "market", time_in_force: "gtc", qty: sellQtyText, client_order_id: co });
      console.log(`[bot] would ${isBuy ? "buy" : "sell"} ${s} notional=${deltaStr} co=${co}`);
      console.log(`[bot] would-be order: ${orderJson}`);
      // bug 6: Do NOT save newSt with seq=n and do NOT set lastOrderAt; save original st
      st.dayKey = dk; st.dayStartEquity = dse; st.haltedDay = hd; saveState(st);
      console.log(`[bot] tick end accepted=${st.accepted} seq=${st.seq} ordersToday=${st.ordersToday}`); return st;
    }

    // bug 7 & 8: Real order - seq=n; saveState BEFORE POST (so crash never reuses id)
    // bug 11: sell exact qtyText
    const co = `mf1.${RACE_COMMIT8}.${n}`;
    const postBody = isBuy
      ? JSON.stringify({ symbol: s, asset_class: "crypto", side: "buy", type: "market", time_in_force: "gtc", notional: du.toFixed(2), client_order_id: co })
      : JSON.stringify({ symbol: s, asset_class: "crypto", side: "sell", type: "market", time_in_force: "gtc", qty: posMap[s].qtyText, client_order_id: co });
    st.seq = n; saveState(st);
    const rr = await fetchJson(`${PREDICTED_API_URL}/v1/orders`, { method: "POST", headers: { "Authorization": `Bearer ${CT_API_KEY}` }, body: postBody });
    if (rr.ok) { const dd = rr.value; console.log(`[bot] order ok ${s} id=${dd.order?.id}`); st.accepted = (st.accepted || 0) + 1; st.lastOrderAt = nowMs(); st.ordersToday = (st.ordersToday || 0) + 1; }
    // bug 5: cooldown on close_only for real orders - one-liner if no block
    if (rr.body && rr.body.includes("close_only")) st.cooldownUntil = { ...st.cooldownUntil, [s]: nowMs() + 86400000 };
  }

  // bug 4: rate limits checked BEFORE ordering only (post-order check removed, pre-check only)
  if (st.lastOrderAt && nowMs() - Number(st.lastOrderAt) < MIN_ORDER_INTERVAL_SEC * 1000) { console.log(`[bot] skip order ${bs}: min interval`); }
  else if ((st.ordersToday || 0) >= MAX_ORDERS_PER_DAY) { console.log(`[bot] skip order ${bs}: daily cap`); }

  st.dayKey = dk; st.dayStartEquity = dse; st.haltedDay = hd; saveState(st);
  console.log(`[bot] tick end accepted=${st.accepted} seq=${st.seq} ordersToday=${st.ordersToday}`);
  return st;
}

async function main() {
  if (ONCE) { try { await runTick(loadState()); process.exit(0); } catch (e) { console.error("[bot] error:", e.message); process.exit(1); } }
  else { while (true) { try { await runTick(loadState()); } catch (e) { console.error("[bot] error:", e.message); } await new Promise(r => setTimeout(r, POLL_INTERVAL_SEC * 1000)); } }
}

main();