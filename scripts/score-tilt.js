#!/usr/bin/env node
/**
 * Server-side tilt scorer — the durable half of the forward log.
 *
 * Reads data/tilt-log.json and fills t+5/10/20 scores from the committed
 * silver OHLC (data/SI_F.json -> historical.ohlc) at EXACT trading-day
 * offsets. Never touches a live quote: a horizon is only scored once its
 * bar is FINAL, i.e. a later-dated bar exists (the newest bar is still trading). Idempotent — safe to run on every
 * Actions pass; already-scored horizons are left alone.
 *
 * Also computes the momentum baseline per entry (sign of the trailing
 * 20-trading-day return at entry) — the reigning champion any tilt must beat.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const TILT_FILE = path.join(DATA_DIR, 'tilt-log.json');
const SI_FILE = path.join(DATA_DIR, 'SI_F.json');

function loadJSON(f, fallback) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return fallback; }
}

const log = loadJSON(TILT_FILE, null);
if (!Array.isArray(log)) { console.log('no data/tilt-log.json (or not an array) — nothing to score'); process.exit(0); }
if (!log.length) { console.log('tilt-log.json is empty — nothing to score'); process.exit(0); }

const si = loadJSON(SI_FILE, {});
// COMEX settles Mon-Fri only; Yahoo occasionally emits a thin Sunday pseudo-bar
// (Globex evening open). Counting one as a "trading day" would shrink every
// horizon window that crosses it and shift the momentum lookback.
const isWeekend = d => { const w = new Date(d + 'T12:00:00Z').getUTCDay(); return w === 0 || w === 6; };
const ohlc = ((si.historical || {}).ohlc || []).filter(b => !isWeekend(b.date)).slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
if (ohlc.length < 30) { console.log('SI_F.json historical.ohlc missing/short — cannot score'); process.exit(0); }

const HORIZONS = [[5, 'p5', 'pct5', 'hit5'], [10, 'p10', 'pct10', 'hit10'], [20, 'p20', 'pct20', 'hit20']];
let filled = 0;

// Anchor an entry to its t+0 bar.
//   - entry on a trading day        -> that bar
//   - entry after the last committed bar -> -1 (not scoreable YET; wait for the bar,
//     which is also the correct answer for a verdict logged intraday today)
//   - entry on a non-trading day inside the series (weekend/holiday) -> the LAST
//     COMPLETED session. Anchoring forward to the next session instead made "t+5"
//     span six sessions of price action from the price the logger actually saw.
function entryIndex(ohlc, d) {
  const exact = ohlc.findIndex(b => b.date === d);
  if (exact >= 0) return exact;
  if (!ohlc.length || d > ohlc[ohlc.length - 1].date) return -1;
  let i = -1;
  for (let k = 0; k < ohlc.length; k++) { if (ohlc[k].date < d) i = k; else break; }
  return i;
}
// Bumping this marker forces one clean re-score of every row whenever the
// scoring rule itself changes (v2 = corrected non-trading-day anchor).
const SCORE_VERSION = 'ohlc-v4'; // v3 = weekend pseudo-bars excluded; v4 = final bars only, clean re-score
// A daily bar is FINAL only once a later-dated bar exists. The newest bar is still
// trading for most of its session; scoring from it froze a mid-session price into
// the log (203 of 364 horizon scores, 16 hit flags — 2026-11-10 forward-log audit).
const isFinal = (series, i) => i >= 0 && i < series.length - 1;
// On a rule change every score is cleared before re-scoring, so a horizon whose
// bar is not final yet goes back to unscored instead of keeping its old value.
const clearScores = r => { for (const k of ['p5', 'pct5', 'hit5', 'p10', 'pct10', 'hit10', 'p20', 'pct20', 'hit20', 'momoHit5', 'momoHit10', 'momoHit20']) if (k in r) r[k] = null; };

// ONE OBSERVATION PER DAY: the FIRST entry of each calendar day is the scored
// commitment; later same-day entries are revisions made after seeing more tape,
// so they stay in the log (nothing is ever deleted) and get scored for
// reference, but are flagged dup and excluded from every aggregate. Recomputed
// deterministically each run so out-of-order arrivals settle correctly.
// SUPERSEDED rows (a v1 auto entry whose date was re-recorded by recorder v2
// from as-of-date inputs) are kept, scored, and excluded exactly like dups —
// they never claim the day.
log.sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : (a.superseded ? 1 : 0) - (b.superseded ? 1 : 0));
{
  const seenDay = new Set();
  for (const r of log) {
    const day = String(r.t).slice(0, 10);
    if (r.superseded) { r.dup = true; continue; }
    r.dup = seenDay.has(day);
    seenDay.add(day);
  }
}

for (const r of log) {
  if (!r || !r.t || r.spot == null || !r.tilt) continue;
  const entryDate = String(r.t).slice(0, 10);
  const idx = entryIndex(ohlc, entryDate);
  // == null (not === undefined): an entry logged before its t+0 bar commits
  // scores with idx -1 and momoDir lands null. It must stay eligible for
  // recomputation once the bar arrives, or that entry is silently dropped
  // from the momentum baseline.
  if (r.scoredFrom !== SCORE_VERSION) clearScores(r);
  // Recomputed every run: an entry logged intraday first sees its own day's bar while it
  // is still forming. The value settles once that bar is final and never moves again.
  r.momoDir = (idx >= 20) ? (ohlc[idx].c >= ohlc[idx - 20].c ? 'bullish' : 'bearish') : null;
  for (const [n, pk, pctk, hitk] of HORIZONS) {
    if (r[pk] != null && r.scoredFrom === SCORE_VERSION) continue;
    const target = idx < 0 ? -1 : idx + n;
    const c = isFinal(ohlc, target) ? ohlc[target].c : null;
    if (c == null) continue; // no committed close that far out yet
    r[pk] = +c.toFixed(3);
    r[pctk] = +(((c - r.spot) / r.spot) * 100).toFixed(2);
    r[hitk] = (r.tilt === 'bullish' && r[pctk] > 0) || (r.tilt === 'bearish' && r[pctk] < 0) || (r.tilt === 'balanced' && Math.abs(r[pctk]) < 2);
    filled++;
  }
  if (r.momoDir) {
    for (const [hk, pk2, mk] of [['hit5', 'pct5', 'momoHit5'], ['hit10', 'pct10', 'momoHit10'], ['hit20', 'pct20', 'momoHit20']]) {
      if (r[hk] != null && r[mk] == null) r[mk] = (r.momoDir === 'bullish') ? r[pk2] > 0 : r[pk2] < 0;
    }
  }
  r.scoredFrom = SCORE_VERSION;
}

fs.writeFileSync(TILT_FILE, JSON.stringify(log, null, 1));

// summary — directional calls only (balanced = abstain, no probability to
// calibrate), and only the primary entry per day (dup entries excluded)
const calls = [], momo = [];
let upSame = 0, fadeSame = 0;
for (const r of log) {
  if (r.dup) continue;
  for (const h of ['5', '10', '20']) {
    if (r['hit' + h] != null && (r.tilt === 'bullish' || r.tilt === 'bearish') && r.confidence != null) {
      calls.push({ p: r.confidence / 100, hit: r['hit' + h] ? 1 : 0 });
      // two more baselines on the SAME directional horizon-calls: silver's
      // drift (always bullish) and fading the engine (the opposite call).
      // Fading only "wins" by being long in a rising market, so it has to
      // beat always-bullish too before it means anything.
      const pct = r['pct' + h];
      if (pct > 0) upSame++;
      if ((r.tilt === 'bullish' && pct < 0) || (r.tilt === 'bearish' && pct > 0)) fadeSame++;
    }
    if (r['momoHit' + h] != null) momo.push(r['momoHit' + h] ? 1 : 0);
  }
}
const dups = log.filter(r => r.dup).length;
console.log('✓ tilt-log: ' + log.length + ' entries (' + (log.length - dups) + ' primary, ' + dups + ' same-day dup' + (dups === 1 ? '' : 's') + ' excluded from aggregates), +' + filled + ' horizon-scores filled this run');
if (calls.length) {
  const stated = calls.reduce((a, c) => a + c.p, 0) / calls.length * 100;
  const realized = calls.reduce((a, c) => a + c.hit, 0) / calls.length * 100;
  const brier = calls.reduce((a, c) => a + Math.pow(c.p - c.hit, 2), 0) / calls.length;
  console.log('  calibration: ' + calls.length + ' directional horizon-calls · stated ' + stated.toFixed(0) + '% vs realized ' + realized.toFixed(0) + '% · Brier ' + brier.toFixed(3) + ' (always-50% = 0.25)');
  console.log('  same calls, other forecasters: always-bullish ' + Math.round(upSame / calls.length * 100) + '% · fading the engine ' + Math.round(fadeSame / calls.length * 100) + '%');
}
if (momo.length) console.log('  momentum baseline: ' + (momo.reduce((a, b) => a + b, 0) / momo.length * 100).toFixed(0) + '% hit on ' + momo.length + ' scored');
// CLEAN SAMPLE: recorder-v2 auto entries only (as-of-date inputs, true closes).
{
  // Per-source sample: every recorder-v2 row (one per date by construction). The
  // global first-entry-per-day rule lets a manual entry from Jul 20-Aug 4 claim
  // the date, which would silently drop 7 clean rows from THIS line only.
  const v2 = log.filter(r => r.source === 'auto' && r.recorder === 'v2');
  const c2 = [], m2 = []; let dir = 0, u2 = 0;
  for (const r of v2) {
    if (r.tilt === 'bullish' || r.tilt === 'bearish') dir++;
    for (const h of ['5', '10', '20']) {
      if (r['hit' + h] != null && (r.tilt === 'bullish' || r.tilt === 'bearish')) { c2.push(r['hit' + h] ? 1 : 0); if (r['pct' + h] > 0) u2++; }
      if (r['momoHit' + h] != null && (r.tilt === 'bullish' || r.tilt === 'bearish')) m2.push(r['momoHit' + h] ? 1 : 0);
    }
  }
  if (v2.length) console.log('  recorder-v2 clean sample: ' + v2.length + ' entries (' + dir + ' directional, ' + (v2.length - dir) + ' abstain)' +
    (c2.length ? ' · directional hit ' + Math.round(c2.reduce((a, b) => a + b, 0) / c2.length * 100) + '% on ' + c2.length + ' horizon-calls' + (m2.length ? ' · momentum on the same calls ' + Math.round(m2.reduce((a, b) => a + b, 0) / m2.length * 100) + '%' : '') + ' · always-bullish ' + Math.round(u2 / c2.length * 100) + '%' : ' · nothing scored yet'));
  // the untainted clean sample: recorder-v2 rows dated on/after the rule's own date
  const live = v2.filter(r => String(r.t).slice(0, 10) >= '2026-09-25');
  const lc = []; for (const r of live) for (const h of ['5', '10', '20']) if (r['hit' + h] != null && (r.tilt === 'bullish' || r.tilt === 'bearish')) lc.push(r['hit' + h] ? 1 : 0);
  console.log('  LIVE sample (recorder v2, from 2026-09-25 — the only untainted record): ' + live.length + ' entries' + (lc.length ? ' · directional hit ' + Math.round(lc.reduce((a, b) => a + b, 0) / lc.length * 100) + '% on ' + lc.length + ' horizon-calls' : ' · nothing scored yet'));
}

// EFFECTIVE SAMPLE SIZE. Consecutive daily entries produce horizon windows that
// overlap almost entirely — six t+20 calls logged on six consecutive days share
// 19 of 20 days of price path, so they are ONE observation wearing six hats.
// Report the greedy count of NON-OVERLAPPING windows alongside the raw count so
// the headline hit rate can never overstate how much evidence stands behind it.
{
  const parts = [];
  for (const [n] of HORIZONS) {
    const spans = [];
    for (const r of log) {
      if (r.dup || r['hit' + n] == null) continue;
      const i = entryIndex(ohlc, String(r.t).slice(0, 10));
      if (i >= 0) spans.push([i, i + n]);
    }
    if (!spans.length) continue;
    spans.sort((a, b) => a[1] - b[1]);
    let last = -1, indep = 0;
    for (const [a, b] of spans) if (a >= last) { indep++; last = b; }
    parts.push('t+' + n + ': ' + spans.length + ' scored / ' + indep + ' independent');
  }
  if (parts.length) console.log('  effective sample (non-overlapping windows) — ' + parts.join(' · '));
}

// CHALLENGER SHADOW SCORING: same rules, own file. Comparison uses only dates
// where BOTH engines have a scored call, so neither side cherry-picks days.
for (const [VARIANT, SHADOW_NAME, COUNT_FROM] of [['v14', 'shadow-v14.json', null], ['v15', 'shadow-v15.json', '2026-09-25']]) {
  // COUNT_FROM: rows dated before a challenger's spec date are in-sample for its
  // derivation (v15 came out of the pre-registered study) and never count.
  const SHADOW_FILE = path.join(DATA_DIR, SHADOW_NAME);
  const shadow = loadJSON(SHADOW_FILE, null);
  if (Array.isArray(shadow) && shadow.length) {
    for (const r of shadow) {
      if (!r || !r.t || r.spot == null || !r.tilt) continue;
      const idx = entryIndex(ohlc, String(r.t).slice(0, 10));
      if (r.scoredFrom !== SCORE_VERSION) clearScores(r);
      for (const [n, pk, pctk, hitk] of HORIZONS) {
        if (r[pk] != null && r.scoredFrom === SCORE_VERSION) continue;
        const target = idx < 0 ? -1 : idx + n;
        const c = isFinal(ohlc, target) ? ohlc[target].c : null;
        if (c == null) continue;
        r[pk] = +c.toFixed(3); r[pctk] = +(((c - r.spot) / r.spot) * 100).toFixed(2);
        r[hitk] = (r.tilt === 'bullish' && r[pctk] > 0) || (r.tilt === 'bearish' && r[pctk] < 0) || (r.tilt === 'balanced' && Math.abs(r[pctk]) < 2);
      }
      r.scoredFrom = SCORE_VERSION;
    }
    fs.writeFileSync(SHADOW_FILE, JSON.stringify(shadow, null, 1));
    const champByDate = {};
    for (const r of log) if (r.source === 'auto' && !r.dup) champByDate[String(r.t).slice(0, 10)] = r;
    let both = 0, cHit = 0, sHit = 0, mHit = 0;
    const spans = [];
    for (const r of shadow) {
      if (r.superseded || r.inSample) continue;
      const d = String(r.t).slice(0, 10), c = champByDate[d];
      if (!c || (COUNT_FROM && d < COUNT_FROM)) continue;
      for (const h of ['5', '10']) {
        const sv = r['hit' + h], cv = c['hit' + h];
        if (sv == null || cv == null) continue;
        if (r.tilt === 'balanced' && c.tilt === 'balanced') continue;
        both++; if (cv) cHit++; if (sv) sHit++; if (c['momoHit' + h]) mHit++;
        if (h === '5') { const i = entryIndex(ohlc, d); if (i >= 0) spans.push([i, i + 5]); }
      }
    }
    spans.sort((a, b) => a[1] - b[1]); let last = -1, indep = 0; for (const [a, b] of spans) if (a >= last) { indep++; last = b; }
    if (both) console.log('  v13 vs ' + VARIANT + ' shadow (shared scored t+5/t+10' + (COUNT_FROM ? ', from ' + COUNT_FROM : '') + '): v13 ' + Math.round(cHit / both * 100) + '% · ' + VARIANT + ' ' + Math.round(sHit / both * 100) + '% · momentum ' + Math.round(mHit / both * 100) + '% on ' + both + ' calls · ' + indep + '/15 independent t+5 windows toward the promotion gate');
    else console.log('  ' + VARIANT + ' shadow: ' + shadow.length + ' logged, none scored on shared dates yet' + (COUNT_FROM ? ' (counting from ' + COUNT_FROM + ')' : ''));
    // PROMOTION RULE (pre-committed in engine.js): decided ONCE, the first run the
    // shadow reaches 15 independent t+5 windows — promote only if the challenger's
    // pooled t+5/t+10 hit beats BOTH v13 and momentum by >=10pp on the same calls,
    // else retire. The decision is frozen in data/challenger-status.json.
    if (both) {
      const STATUS_FILE = path.join(DATA_DIR, 'challenger-status.json');
      const status = loadJSON(STATUS_FILE, {}) || {};
      const pct = x => Math.round(x / both * 1000) / 10;
      if (!status[VARIANT] && indep >= 15) {
        const promote = sHit / both * 100 >= cHit / both * 100 + 10 && sHit / both * 100 >= mHit / both * 100 + 10;
        status[VARIANT] = { verdict: promote ? 'PROMOTE' : 'RETIRED', decidedOn: new Date().toISOString().slice(0, 10),
          independentT5Windows: indep, sharedCalls: both, challengerHitPct: pct(sHit), v13HitPct: pct(cHit), momentumHitPct: pct(mHit) };
        fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 1));
      }
      if (status[VARIANT]) {
        const v = status[VARIANT];
        console.log('  ' + VARIANT + ' PROMOTION RULE: ' + v.verdict + ' (decided ' + v.decidedOn + ' at ' + v.independentT5Windows + ' independent windows: ' + VARIANT + ' ' + v.challengerHitPct + '% vs v13 ' + v.v13HitPct + '% vs momentum ' + v.momentumHitPct + '%; needed +10pp over both)');
      }
    }
  }
}

// VERDICT PERSISTENCE (auto era): a forecaster claiming 5-20 day horizons that
// flips direction day-to-day is incoherent regardless of hit rate — surface it.
{
  const autos = log.filter(r => r.source === 'auto' && !r.dup).sort((a, b) => a.t < b.t ? -1 : 1);
  if (autos.length >= 3) {
    let flips = 0;
    for (let i = 1; i < autos.length; i++) if (autos[i].tilt !== autos[i - 1].tilt) flips++;
    console.log('  auto verdict persistence: ' + flips + ' flip' + (flips === 1 ? '' : 's') + ' in ' + (autos.length - 1) + ' transitions (' + Math.round(flips / (autos.length - 1) * 100) + '% flip rate)');
  }
}
