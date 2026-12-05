/**
 * IMPLIED LEASE v2 — carry between two futures with KNOWN expiries.
 *
 * Cost of carry: F_b / F_a = exp((r + storage - lease) * (T_b - T_a)), so
 *   lease ≈ r - ln(F_b / F_a) / (T_b - T_a)       (storage unobservable: a bias)
 * The v1 code divided by T_b alone, as if F_a were spot. SI=F is itself a
 * future months out, so v1 under-annualized the carry by T_b/(T_b - T_a):
 * a sawtooth that is small near expiry and large right after each front roll
 * (2026-11-25: a fake 2.1-3.1% "lease" and a month-long STRESS panel).
 *
 * Shared by scripts/fetch-odds.js (live rows), scripts/auto-tilt.js (flags),
 * and the one-time backfill, so every consumer computes the same number.
 * Pure: no I/O. Loads in Node (require) and in the dashboard (<script src> ->
 * window.Lease), like scripts/engine.js, so the page cannot drift from the logger.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Lease = factory();
})(typeof self !== 'undefined' ? self : this, function () {
const MONTH = { F: 0, G: 1, H: 2, J: 3, K: 4, M: 5, N: 6, Q: 7, U: 8, V: 9, X: 10, Z: 11 };
const ACTIVE = ['H', 'K', 'N', 'U', 'Z']; // COMEX silver's liquid months — the ones SI=F rolls through
const DAY = 86400000, YEAR = 365.25 * DAY;
const FRONT_TOL_PCT = 0.05;   // a leg within 0.05% of SI=F IS the front
const MIN_ANCHOR_DAYS = 20;   // never anchor on a contract inside its delivery run-up
const MIN_GAP_DAYS = 45;      // shorter pairs amplify quote noise when annualized

function parse(sym) {
  const m = String(sym).match(/^SI([FGHJKMNQUVXZ])(\d{2})\b/);
  return m ? { code: m[1], year: 2000 + +m[2] } : null;
}
// COMEX silver last trading day: third-to-last business day of the delivery
// month (exchange holidays ignored: at most a day, ~1% of a two-month gap).
function expiry(sym) {
  const p = parse(sym); if (!p) return null;
  const d = new Date(Date.UTC(p.year, MONTH[p.code] + 1, 0)); // last calendar day
  let n = 0;
  for (;;) { const w = d.getUTCDay(); if (w !== 0 && w !== 6 && ++n === 3) return d; d.setUTCDate(d.getUTCDate() - 1); }
}
// The active contract immediately before `sym` in the H,K,N,U,Z cycle.
function previousActive(sym) {
  const p = parse(sym); if (!p) return null;
  let i = ACTIVE.indexOf(p.code), y = p.year;
  if (i < 0) { i = ACTIVE.findIndex(c => MONTH[c] > MONTH[p.code]); if (i < 0) { i = 0; y++; } }
  i -= 1; if (i < 0) { i = ACTIVE.length - 1; y -= 1; }
  return 'SI' + ACTIVE[i] + String(y % 100).padStart(2, '0') + '.CMX';
}

/**
 * row: { front, shortRatePct, curve: [{ sym, price, spreadPct? }] }, asOf: Date or ISO.
 * Returns { anchor, anchorInferred, legs: [{ sym, annualizedV2, leaseV2 }] } or null.
 */
function leaseV2(row, asOf) {
  const t0 = new Date(asOf).getTime();
  const r = row && row.shortRatePct;
  const legs = ((row && row.curve) || []).filter(c => c && c.price != null && parse(c.sym))
    .map(c => ({ sym: c.sym, price: c.price, exp: expiry(c.sym).getTime(),
      spread: c.spreadPct != null ? c.spreadPct : (row.front ? (c.price / row.front - 1) * 100 : null) }))
    .sort((a, b) => a.exp - b.exp);
  if (!legs.length || r == null) return null;
  // anchor: the listed leg trading AT the front; else the active month before the first leg, priced at SI=F
  let anchor = legs.find(l => l.spread != null && Math.abs(l.spread) < FRONT_TOL_PCT), inferred = false;
  if (!anchor) {
    if (!row.front) return null;
    const sym = previousActive(legs[0].sym);
    anchor = { sym, price: row.front, exp: expiry(sym).getTime() }; inferred = true;
  }
  if ((anchor.exp - t0) / DAY < MIN_ANCHOR_DAYS) return null;
  const out = [];
  for (const b of legs) {
    const gap = (b.exp - anchor.exp) / DAY;
    if (gap < MIN_GAP_DAYS) continue;
    const ann = Math.log(b.price / anchor.price) / (gap * DAY / YEAR) * 100;
    out.push({ sym: b.sym, annualizedV2: +ann.toFixed(2), leaseV2: +(r - ann).toFixed(2) });
  }
  return { anchor: anchor.sym, anchorInferred: inferred, legs: out };
}

// Stress under the pre-committed thresholds, on lease v2 only. The 10-day spike
// counts only when both rows have the same anchor and the same legs.
function stressV2(rows) {
  const v = rows.filter(r => r && r.leaseV2);
  if (!v.length) return null;
  const last = v[v.length - 1].leaseV2, legs = last.legs.map(l => l.leaseV2);
  const maxLease = legs.length ? Math.max(...legs) : null;
  let d10 = null;
  if (maxLease != null && v.length >= 11) {
    const prev = v[v.length - 11].leaseV2;
    const sig = x => x.anchor + '|' + x.legs.map(l => l.sym).join(',');
    if (sig(prev) === sig(last) && prev.legs.length) d10 = +(maxLease - Math.max(...prev.legs.map(l => l.leaseV2))).toFixed(2);
  }
  return { maxLease, d10, stress: maxLease != null && (maxLease > 2.0 || (d10 != null && d10 >= 1.0)) };
}

return { expiry, previousActive, leaseV2, stressV2 };
});
