// Nov 30 evening (DC on Slack: Equinix basket, Bellevue 98004; Kin Euphorics; Compass proposal).
const RC = require('../../recheck.js');
const ER = require('../../edit-reader.js');
const SB = require('../../saved-baskets.js');
let failed = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want), ok = g === w; if (!ok) failed++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (ok ? '' : '  got ' + g + ', want ' + w));
}
// "check again" after a not-found search re-runs it
eq('check again', RC.isRecheck('check again'), true);
eq('its in stock .. check again', RC.isRecheck('its in stock .. check again'), true);
eq('it just got added', RC.isRecheck('it just got added'), true);
eq('please search again', RC.isRecheck('please search again'), true);
eq('not: check out', RC.isRecheck('I want to check out'), false);
eq('not: added to the cart?', RC.isRecheck('it is added to the cart?'), false);
eq('not: a new request', RC.isRecheck('do you have Kin Euphorics'), false);
// "add 3 of them" answering "How many bottles of X would you like?" = 3, not 1 + 3
const basket = [{ name: 'Oyster Bay Sauvignon Blanc - 750 ML', qty: 3 }, { name: "Kendall-Jackson Vintner's Reserve Chardonnay 2024 750ML", qty: 1 }];
const ask = "Product total: $536.71\n\nHow many bottles of Kendall-Jackson Vintner's Reserve Chardonnay 2024 750ML would you like?";
eq('asked line', ER.askedQtyLine(ask, basket), 1);
eq('packs asked line', ER.askedQtyLine('How many packs of Oyster Bay Sauvignon Blanc - 750 ML would you like?', basket), 0);
let v = ER.validate({ ops: [{ op: 'set_qty', line: 2, qty: 4 }] }, basket, 'add 3 of them', { lastReply: ask });
eq('answer = total', v.ok && v.ops[0] && v.ops[0].qty, 3);
v = ER.validate({ ops: [{ op: 'set_qty', line: 2, qty: 4 }] }, basket, 'add 3 more', { lastReply: ask });
eq('"3 more" stays on top', v.ok && v.ops[0] && v.ops[0].qty, 4);
v = ER.validate({ ops: [{ op: 'set_qty', line: 2, qty: 4 }] }, basket, 'add 3 of them', { lastReply: 'Anything else?' });
eq('no question = as read', v.ok && v.ops[0] && v.ops[0].qty, 4);
// client marks
eq('* Compass Group', SB.cleanClient('* Compass Group'), 'Compass Group');
eq('Equinix Inc', SB.cleanClient('Equinix Inc'), 'Equinix Inc');
if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('slack-nov30-evening: all passed');
