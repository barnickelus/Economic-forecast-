#!/usr/bin/env node
/**
 * REFEREE: search-attention volatility test. Spec pre-registered 2026-12-09 in
 * CLAUDE.md work-queue item 16, committed before this file and before the
 * first row was recorded. Do not edit after rows start counting.
 *
 * Hypothesis: after a search SPIKE (ratio >= 1.5, same-pull, 20-weekday median
 * baseline) an asset's next five sessions are more volatile than after
 * comparable days without one. Comparable = same term, the day's own move
 * within a caliper (|ln M| difference <= 0.25) and the same past-week state
 * (already turbulent or not), so volatility clustering alone cannot pass.
 * AMENDED 2026-12-09 before any row was recorded: the first control rule
 * passed a synthetic world with no effect; see CLAUDE.md item 16.
 *
 * Score per spike row = V - mean V of its controls (>= 3 needed). Gate: >= 30
 * INDEPENDENT scored events (per term, >= 5 sessions apart) from >= 4 terms.
 * Decided ONCE at the first run the gate is met and frozen in
 * data/trends-verdict.json. PASS = mean score over all scored spike rows >=
 * +0.15 AND score > 0 in >= 60% of them; anything else FAIL. Before the gate
 * this prints counts only — never the running score.
 */
const fs = require('fs');
const path = require('path');
const DATA_DIR = path.join(__dirname, '..', 'data');
const load = (f, fb) => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')); } catch (e) { return fb; } };
const SPIKE = 1.5, H = 5, T = 20, MIN_EVENTS = 30, MIN_TERMS = 4, MIN_CONTROLS = 3, CALIPER = 0.25, PASS_MEAN = 0.15, PASS_SHARE = 0.60;
const isWeekend = d => { const w = new Date(d + 'T12:00:00Z').getUTCDay(); return w === 0 || w === 6; };
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

const cfg = load('trends-terms.json', null), log = load('trends-log.json', []);
if (!cfg || !Array.isArray(log)) { console.log('referee-trends: no term list or log yet'); process.exit(0); }
const frozen = load('trends-verdict.json', null);

const scores = [];           // one per scored spike row
let independent = 0;         // scored spike rows at least H sessions apart, per term (the gate)
const counts = { eligibleRows: 0, spikeRows: 0, awaitingOutcome: 0, unmatched: 0 };
const termsWithEvents = new Set();
for (const t of cfg.terms.filter(x => x.role === 'test' && x.file)) {
  // FINAL weekday bars only: a bar is final once a later-dated bar exists
  const bars = (((load(t.file, {}) || {}).historical || {}).ohlc || []).filter(b => b && b.c != null && !isWeekend(b.date))
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0).slice(0, -1);
  if (bars.length < T + 2) continue;
  const idx = new Map(bars.map((b, i) => [b.date, i]));
  const a = bars.map((b, i) => i ? Math.abs(Math.log(b.c / bars[i - 1].c)) : null);
  const rows = log.filter(r => r.term === t.term && !r.backfill && !r.thin && r.ratio != null && idx.has(r.date) && idx.get(r.date) >= T)
    .map(r => {
      const i = idx.get(r.date), Tm = mean(a.slice(i - T + 1, i + 1));
      if (!(Tm > 0)) return null;
      return { i, spike: r.ratio >= SPIKE,
        lnM: Math.log(Math.max(a[i] / Tm, 0.05)),                 // today's move vs normal
        hot: mean(a.slice(i - H + 1, i + 1)) / Tm >= 1,           // was the last week already turbulent?
        V: i + H < bars.length ? mean(a.slice(i + 1, i + H + 1)) / Tm : null };
    }).filter(Boolean).sort((x, y) => x.i - y.i);
  counts.eligibleRows += rows.length;
  // CONTROLS: every counted non-spike row of the same term, matched to the event
  // on (1) the size of the day's own move, within a caliper, and (2) whether the
  // past week was already turbulent. No control is dropped for sitting near a
  // spike: that exclusion selected calm stretches and made pure volatility
  // clustering look like an effect (synthetic test, 2026-12-09).
  const pool = rows.filter(r => !r.spike && r.V != null);
  let last = -Infinity;
  for (const e of rows.filter(r => r.spike)) {
    counts.spikeRows++;
    if (e.V == null) { counts.awaitingOutcome++; continue; }
    const c = pool.filter(r => r.hot === e.hot && Math.abs(r.lnM - e.lnM) <= CALIPER);
    if (c.length < MIN_CONTROLS) { counts.unmatched++; continue; }
    scores.push(e.V - mean(c.map(r => r.V)));
    termsWithEvents.add(t.term);
    if (e.i >= last + H) { independent++; last = e.i; }
  }
}
const countedDays = new Set(log.filter(r => !r.backfill).map(r => r.date)).size;
const status = { countedDays, ...counts, scoredSpikeRows: scores.length, independentEvents: independent, termsWithScoredEvents: termsWithEvents.size,
  gate: { events: MIN_EVENTS, terms: MIN_TERMS }, state: frozen ? 'DECIDED: ' + frozen.verdict : 'NOT READY' };

console.log('referee-trends: ' + countedDays + ' counted days · ' + counts.eligibleRows + ' eligible rows · ' + counts.spikeRows + ' spike rows · ' +
  '(' + counts.awaitingOutcome + ' awaiting their 5 sessions, ' + counts.unmatched + ' with no comparable day) · ' + scores.length + ' scored · ' +
  independent + '/' + MIN_EVENTS + ' independent events from ' + termsWithEvents.size + '/' + MIN_TERMS + ' terms');

if (frozen) {
  console.log('  VERDICT (frozen ' + frozen.decidedOn + '): ' + frozen.verdict + ' — mean score ' + frozen.meanScore + ', positive in ' + frozen.positiveSharePct + '% of ' + frozen.events + ' events');
} else if (independent >= MIN_EVENTS && termsWithEvents.size >= MIN_TERMS) {
  const m = mean(scores), share = scores.filter(x => x > 0).length / scores.length;
  const verdict = (m >= PASS_MEAN && share >= PASS_SHARE) ? 'PASS' : 'FAIL';
  const out = { verdict, decidedOn: new Date().toISOString().slice(0, 10), events: scores.length, independentEvents: independent, terms: termsWithEvents.size,
    meanScore: +m.toFixed(3), positiveSharePct: Math.round(share * 100), needed: { meanScore: PASS_MEAN, positiveSharePct: PASS_SHARE * 100 } };
  fs.writeFileSync(path.join(DATA_DIR, 'trends-verdict.json'), JSON.stringify(out, null, 1));
  status.state = 'DECIDED: ' + verdict;
  console.log('  VERDICT: ' + verdict + ' — mean score ' + out.meanScore + ' (needed >= ' + PASS_MEAN + '), positive in ' + out.positiveSharePct + '% (needed >= ' + PASS_SHARE * 100 + '%). ' +
    (verdict === 'PASS' ? 'A volatility note is licensed; never a direction call, never wired into the tilt.' : 'Search spikes add nothing beyond the day\'s own move; the panel stays descriptive.'));
} else {
  console.log('  NOT READY — needs >= ' + MIN_EVENTS + ' independent scored events from >= ' + MIN_TERMS + ' terms (pre-committed). Counts only; no score is shown before the gate.');
}
// counts only, no timestamp: the file changes only when a count does
const sf = path.join(DATA_DIR, 'trends-status.json'), next = JSON.stringify(status, null, 1);
if (!fs.existsSync(sf) || fs.readFileSync(sf, 'utf8') !== next) fs.writeFileSync(sf, next);
