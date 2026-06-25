/* ============================================================================
 * valuation-model.test.js — plain Node assertions (no framework).
 *   node valuation-model.test.js
 * Asserts: (1) all 4 cases' no-override headline numbers within tolerance,
 *          (2) dubaiAI +20% powerCost shock lands near EV 5.2B / projIRR 11.2%.
 * ==========================================================================*/
'use strict';
var assert = require('assert');
var VM = require('./valuation-model.js');

var pass = 0, fail = 0;
function check(name, ok, got, want, tol) {
  if (ok) { pass++; console.log('  PASS  ' + name + '  (got ' + got + ', want ' + want + ' ±' + tol + ')'); }
  else { fail++; console.log('  FAIL  ' + name + '  (got ' + got + ', want ' + want + ' ±' + tol + ')'); }
}
function near(name, got, want, tol) { check(name, Math.abs(got - want) <= tol + 1e-9, got, want, tol); }

var TARGETS = {
  dubaiAI:   { capacityMW: 500, evMid: 6.4, evLo: 6.1, evHi: 6.8, projIRR: 15.8, equityIRR: 18.6, npv: 920, moic: 2.1, paybackYrs: 6.8 },
  dubaiDC01: { capacityMW: 250, evMid: 3.8, evLo: 3.6, evHi: 4.0, projIRR: 16.2, equityIRR: 19.4, npv: 640, moic: 2.4, paybackYrs: 5.9 },
  riyadh:    { capacityMW: 400, evMid: 5.4, evLo: 5.1, evHi: 5.7, projIRR: 14.4, equityIRR: 17.2, npv: 520, moic: 2.0, paybackYrs: 7.1 },
  jeddah:    { capacityMW: 120, evMid: 1.4, evLo: 1.3, evHi: 1.5, projIRR: 11.8, equityIRR: 12.4, npv: -60, moic: 1.6, paybackYrs: 8.4 }
};

console.log('\n=== (1) Base-case headline calibration (no overrides) ===');
Object.keys(TARGETS).forEach(function (id) {
  var t = TARGETS[id];
  var r = VM.computeValuation(id, {});
  console.log('\n[' + id + ']');
  near(id + '.evMid', r.evMid, t.evMid, 0.15);          // ±0.15 $B
  near(id + '.evLo', r.evLo, t.evLo, 0.2);
  near(id + '.evHi', r.evHi, t.evHi, 0.2);
  near(id + '.projIRR', r.projIRR, t.projIRR, 0.5);     // ±0.5 pp
  near(id + '.equityIRR', r.equityIRR, t.equityIRR, 0.5);
  near(id + '.npv', r.npv, t.npv, 60);                  // ±60 $M
  near(id + '.moic', r.moic, t.moic, 0.15);
  near(id + '.paybackYrs', r.paybackYrs, t.paybackYrs, 0.6);
  // baseAssumptions exposes capacityMW + lever keys
  var a = VM.baseAssumptions(id);
  assert(a.capacityMW === t.capacityMW, id + ' capacityMW');
  ['utilizationRamp','terminalUtil','revenuePerMW','escalation','pue','powerCost','powerEscalation',
   'constructionPerMW','fixedOpex','variableOpexPct','debtRatio','costOfDebt','costOfEquity','wacc',
   'terminalGrowth','exitMultiple','hurdleRate'].forEach(function (k) {
    assert(a[k] !== undefined, id + ' missing lever ' + k);
  });
});

console.log('\n=== (2) dubaiAI +20% powerCost shock ===');
var base = VM.computeValuation('dubaiAI', {});
var basePower = VM.baseAssumptions('dubaiAI').powerCost;
var shocked = VM.computeValuation('dubaiAI', { powerCost: basePower * 1.20 });
console.log('  base   EV=' + base.evMid + 'B  projIRR=' + base.projIRR + '%');
console.log('  shock  EV=' + shocked.evMid + 'B  projIRR=' + shocked.projIRR + '%');
near('shock.evMid', shocked.evMid, 5.2, 0.2);           // 6.4 -> ~5.2 ±0.2
near('shock.projIRR', shocked.projIRR, 11.2, 0.6);      // 15.8 -> ~11.2 ±0.6

console.log('\n=== (3) describeDelta sanity ===');
var dd = VM.describeDelta(base, shocked, 10.0);
assert(dd.type === 'assumption_update', 'describeDelta type');
assert(dd.narrative && dd.narrative.headline, 'describeDelta headline');
assert(Array.isArray(dd.changed) && dd.changed.length > 0, 'describeDelta changed[]');
assert(dd.hurdle && typeof dd.hurdle.pass === 'boolean', 'describeDelta hurdle');
assert(Array.isArray(dd.suggestedFollowUps), 'describeDelta followUps');
console.log('  PASS  describeDelta shape OK');
console.log('        headline: ' + dd.narrative.headline);
pass += 1;

console.log('\n=== SUMMARY ===');
console.log('  ' + pass + ' passed, ' + fail + ' failed');
if (fail > 0) { console.log('\nRESULT: FAIL\n'); process.exit(1); }
else { console.log('\nRESULT: PASS\n'); process.exit(0); }
