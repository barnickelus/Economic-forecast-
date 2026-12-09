#!/usr/bin/env node
/**
 * SEARCH-ATTENTION LOGGER — Google Trends, one fixed list of terms, daily.
 *
 * Why it exists: search frequency is a gauge of retail attention. The
 * literature says it carries information about how MUCH a market moves next
 * (volatility), not which way. This logs the raw material for one
 * pre-registered test of that claim (scripts/referee-trends.js, CLAUDE.md
 * work-queue item 16). It feeds nothing else.
 *
 * Two properties of Trends data shape the design:
 *  1. Values are rescaled 0-100 inside every request, so a level means
 *     nothing across pulls. We therefore log a RATIO computed inside one pull:
 *       ratio(D) = value(D) / median(value on the 20 weekdays before D)
 *     which is scale-free. Each term is requested alone (its own 0-100 scale).
 *  2. Values are sampled and revised, so a later pull of the same day differs.
 *     Rows are FIRST-SEEN ONLY: a (term, date) row is written once and never
 *     rewritten. `lagDays` records how late it was first seen; rows first seen
 *     more than MAX_LAG_DAYS late are kept for display but marked `backfill`
 *     and never counted by the referee.
 *
 * Source: the endpoints the Trends website itself calls (no official API is
 * open: Google's is an invitation-only alpha). They rate-limit datacenter
 * addresses, so every failure is an honest gap, never a guess. Always exits 0.
 *
 * TRENDS_PROBE=1 prints what came back and writes nothing.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const TERMS_FILE = path.join(DATA_DIR, 'trends-terms.json');
const LOG_FILE = path.join(DATA_DIR, 'trends-log.json');
const LATEST_FILE = path.join(DATA_DIR, 'trends-latest.json');
const PROBE = process.env.TRENDS_PROBE === '1';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const HOST = 'https://trends.google.com';
const TZ_MIN = 300;          // US Eastern standard: a search "day" is the US calendar day
const BASELINE_N = 20;       // weekdays in the median baseline
const MAX_LAG_DAYS = 4;      // first seen later than this = backfill (never counted)
const THIN_MEDIAN = 5;       // baseline median below this (0-100 scale) = too thin to rate
const TIMEOUT_MS = 20000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const loadJSON = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return fb; } };
const isWeekday = d => { const w = new Date(d + 'T12:00:00Z').getUTCDay(); return w !== 0 && w !== 6; };
const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

let cookie = '';
async function get(url) {
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9', ...(cookie ? { Cookie: cookie } : {}) }, signal: ctl.signal, redirect: 'follow' });
    const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    if (set.length) {
      const jar = Object.fromEntries(cookie.split('; ').filter(Boolean).map(c => [c.split('=')[0], c]));
      for (const c of set) { const kv = c.split(';')[0]; jar[kv.split('=')[0]] = kv; }
      cookie = Object.values(jar).join('; ');
    }
    return { status: r.status, text: await r.text() };
  } finally { clearTimeout(tid); }
}
// Trends prefixes its JSON with an anti-hijacking line: )]}' or )]}',
const parse = t => JSON.parse(t.slice(t.indexOf('{')));

async function withRetry(label, fn) {
  let wait = 10000;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fn();
      if (r.status === 200) return r;
      console.log('  · ' + label + ': HTTP ' + r.status + (attempt < 4 ? ' — retry in ' + wait / 1000 + 's' : ' — giving up'));
    } catch (e) { console.log('  · ' + label + ': ' + e.message + (attempt < 4 ? ' — retry in ' + wait / 1000 + 's' : ' — giving up')); }
    if (attempt < 4) { await sleep(wait + Math.random() * 3000); wait *= 2.7; }
  }
  return null;
}

// One term -> [{ date, v, partial }] daily, oldest first, for `window`.
async function fetchTerm(term, geo, window) {
  const req = { comparisonItem: [{ keyword: term, geo, time: window }], category: 0, property: '' };
  const ex = await withRetry('explore "' + term + '"', () => get(HOST + '/trends/api/explore?hl=en-US&tz=' + TZ_MIN + '&req=' + encodeURIComponent(JSON.stringify(req))));
  if (!ex) return null;
  let widget;
  try { widget = (parse(ex.text).widgets || []).find(w => w.id === 'TIMESERIES'); } catch (e) { console.log('  · explore "' + term + '": unreadable response'); return null; }
  if (!widget) { console.log('  · explore "' + term + '": no timeseries widget'); return null; }
  await sleep(900 + Math.random() * 600);
  const ml = await withRetry('series "' + term + '"', () => get(HOST + '/trends/api/widgetdata/multiline?hl=en-US&tz=' + TZ_MIN + '&req=' + encodeURIComponent(JSON.stringify(widget.request)) + '&token=' + encodeURIComponent(widget.token)));
  if (!ml) return null;
  try {
    // A day Google has too little data for comes back hasData:false. Keep it as a
    // zero: dropping it would make "the 20 weekdays before D" skip dates.
    return (parse(ml.text).default.timelineData || []).map(p => {
      const nodata = !!(p.hasData && p.hasData[0] === false);
      return { date: new Date(+p.time * 1000).toISOString().slice(0, 10), v: nodata ? 0 : p.value[0], nodata, partial: !!p.isPartial };
    });
  } catch (e) { console.log('  · series "' + term + '": unreadable response'); return null; }
}

(async function main() {
  const cfg = loadJSON(TERMS_FILE, null);
  if (!cfg || !Array.isArray(cfg.terms) || !cfg.terms.length) { console.log('no data/trends-terms.json — nothing to do'); return; }
  const log = loadJSON(LOG_FILE, []);
  if (!Array.isArray(log)) { console.log('trends-log.json unreadable — refusing to write'); return; }
  const have = new Set(log.map(r => r.term + '|' + r.date));
  const today = todayET(), pulledAt = new Date().toISOString();

  // a first request to the site sets the cookie the data endpoints expect
  try { const r = await get(HOST + '/trends/explore?geo=' + cfg.geo + '&hl=en-US'); console.log('session: HTTP ' + r.status + (cookie ? ' · cookie set' : ' · no cookie')); }
  catch (e) { console.log('session: ' + e.message); }

  // newest complete US weekday: what a successful pull would add today
  let newestDay = today;
  do { newestDay = new Date(Date.parse(newestDay + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10); } while (!isWeekday(newestDay));

  let added = 0, failed = [], skipped = 0, streak = 0;
  const latest = [];
  const pushLatest = (t, fallback) => {
    // the panel shows the FIRST-SEEN row for the newest logged day, never a re-pull
    const logged = log.filter(r => r.term === t.term).sort((a, b) => a.date < b.date ? -1 : 1);
    const show = logged.length ? logged[logged.length - 1] : fallback;
    if (show) latest.push({ term: t.term, asset: t.asset || null, role: t.role, date: show.date, v: show.v, med20: show.med20, ratio: show.ratio, thin: !!show.thin,
      recent: logged.slice(-20).map(r => r.ratio) });
  };
  for (const t of cfg.terms) {
    // Google rate-limits this runner after roughly ten terms. A later run the same
    // day only fetches what is still missing, so the limit costs time, not data.
    if (!PROBE && have.has(t.term + '|' + newestDay)) { skipped++; pushLatest(t, null); continue; }
    if (streak >= 2) { failed.push(t.term); pushLatest(t, null); continue; }   // rate-limited: leave the rest for the next run
    await sleep(6000 + Math.random() * 3000);
    const series = await fetchTerm(t.term, cfg.geo, cfg.window);
    if (!series || !series.length) { failed.push(t.term); streak++; pushLatest(t, null); continue; }
    streak = 0;
    // complete US weekdays only: not flagged partial, and strictly before today (Eastern)
    const wk = series.filter(p => !p.partial && p.date < today && isWeekday(p.date));
    if (PROBE) {
      const last = series[series.length - 1];
      console.log('PROBE "' + t.term + '": ' + series.length + ' points ' + series[0].date + ' → ' + last.date + (last.partial ? ' (last partial)' : '') +
        ' · complete weekdays ' + wk.length + ' · last complete ' + (wk.length ? wk[wk.length - 1].date + ' (lag ' + daysBetween(wk[wk.length - 1].date, today) + 'd)' : '—') +
        ' · tail ' + series.slice(-8).map(p => p.v + (p.partial ? '*' : '')).join(','));
    }
    let newest = null;
    for (let i = BASELINE_N; i < wk.length; i++) {
      const base = wk.slice(i - BASELINE_N, i).map(p => p.v), D = wk[i].date;
      const med = median(base), thin = med < THIN_MEDIAN;
      const row = { date: D, term: t.term, v: wk[i].v, med20: med, ratio: thin || !med ? null : +(wk[i].v / med).toFixed(3), thin: thin || undefined,
        raw: base.concat(wk[i].v), pulledAt, lagDays: daysBetween(D, today) };
      if (row.lagDays > MAX_LAG_DAYS) row.backfill = true;
      newest = row;
      if (have.has(t.term + '|' + D)) continue;   // FIRST-SEEN ONLY
      if (!PROBE) { log.push(row); have.add(t.term + '|' + D); added++; }
    }
    pushLatest(t, newest);
  }
  console.log((PROBE ? 'PROBE: ' : '✓ trends: ') + (cfg.terms.length - failed.length - skipped) + ' fetched of ' + (cfg.terms.length - skipped) + ' needed (' + cfg.terms.length + ' terms)' + (failed.length ? ' · failed: ' + failed.join(', ') : '') + (skipped ? ' · ' + skipped + ' already logged for ' + newestDay : '') + (PROBE ? '' : ' · +' + added + ' first-seen rows (' + log.length + ' total)'));
  if (PROBE) return;
  if (added) {
    log.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.term < b.term ? -1 : 1);
    fs.writeFileSync(LOG_FILE, '[\n' + log.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');   // one row per line: readable diffs
  }
  if (latest.length) fs.writeFileSync(LATEST_FILE, JSON.stringify({ fetchedAt: pulledAt, geo: cfg.geo, window: cfg.window, failed, rows: latest, logRows: log.length, logDays: new Set(log.map(r => r.date)).size }, null, 1));
  if (failed.length && failed.length === cfg.terms.length - skipped) console.log('⚠ every term failed — Google is refusing this runner (rate limit). An honest gap; nothing was logged.');
})().catch(e => { console.log('trends: unexpected error — ' + e.message + ' (nothing written)'); });
