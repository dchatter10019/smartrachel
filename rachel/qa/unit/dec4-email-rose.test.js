// Dec 4, DC's Foodie For All email: a fraction is never a date; a product's price is never a bottle limit; the edit reader lets the
// lines a pick comes out of go down when an earlier message asked to move part of them.
const ED = require('../../event-date.js'), FR = require('../../fact-reader.js'), ER = require('../../edit-reader.js');
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? '  ✓ ' : '  ✗ ') + label); };
const now = new Date('2026-12-04T20:00:00Z');
ok('"adjust 1/3 of the white wines for rose" has no date', ED.findEventDateIn('And also adjust 1/3 of the white wines for rose?', now) === '');
ok('"swap 1/2 the reds" has no date', ED.findEventDateIn('swap 1/2 the reds', now) === '');
ok('"Delivery Date: 12/9" is December 9', ED.findEventDateIn('Delivery Date: 12/9', now) === 'December 9, 2026');
ok('"I see you have Dark Horse at $10.77 and La Vieille Ferme at $10.99" is not a limit', FR.bottleShape({ category: 'wine', max: 10.99, min: 10.77 }, 'I see you have\n\nDark Horse at $10.77 and La Vieille Ferme at $10.99') === null);
ok('"the wines should not be more than $15" is a limit', !!FR.bottleShape({ category: 'wine', max: 15 }, 'The wines should not be more than $15'));
const b = [{ name: 'Dark Horse Sauvignon Blanc - 750 ML', qty: 11, price: 10.66 }, { name: 'Casal Garcia Vinho Verde White - 2020 - 750 ML', qty: 10, price: 12.09 }];
const shown = [{ name: 'Gérard Bertrand Côte des Roses Rosé - 750 ML', price: 20.89 }];
const r = { ops: [{ op: 'add', product: 1, qty: 7 }, { op: 'set_qty', line: 1, qty: 7 }, { op: 'set_qty', line: 2, qty: 7 }], shown };
const v = ER.validate(r, b, 'go with Gérard Bertrand and create a proposal', { lastReply: 'Which rosé for the 7 bottles?', earlier: ['And also adjust 1/3 of the white wines for rose?'] });
ok('part move: add 7 rosé + whites 11 -> 7, 10 -> 7', v.ok && v.ops.filter(o => o.op === 'set_qty').map(o => o.qty).join(',') === '7,7' && v.ops.some(o => o.op === 'add'));
const v2 = ER.validate({ ops: [{ op: 'set_qty', line: 1, qty: 3 }], shown }, b, 'go with that', { earlier: ['hello'] });
ok('no part-move request: a count the customer never gave is not applied', v2.ok && v2.ops.length === 0);
const v3 = ER.validate({ ops: [{ op: 'add', product: 1, qty: 7 }, { op: 'set_qty', line: 1, qty: 1 }], shown }, b, 'go with Gérard Bertrand', { earlier: ['adjust 1/3 of the white wines for rose'] });
ok('part move: the lines never drop more than the count added', v3.ok && !v3.ops.some(o => o.op === 'set_qty'));
console.log(failed ? '\n' + failed + ' FAILED' : '\nall passed');
process.exit(failed ? 1 : 0);
