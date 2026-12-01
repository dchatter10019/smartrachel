// replace-with.js addsIn (F-0336, Nov 30, DC on Slack): "add 3 of them" read the pronoun "them" as the product to add,
// searched the catalog for it and recorded a false "code MISSED adds" reader gap. A pronoun is never a product name.
const RW = require('../../replace-with.js');
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? '  ✓ ' : '  ✗ ') + label); };
for (const m of ['add 3 of them', 'add 2 more of those', 'add 3 of that one', 'Add 4 of these please', 'add 2 more bottles of them'])
  ok('"' + m + '" -> no add read (a pronoun)', RW.addsIn(m).length === 0);
const b = RW.addsIn('Add 25 bottles of “Banshee” Cabernet');
ok('"Add 25 bottles of Banshee Cabernet" -> 25 x Banshee Cabernet', b.length === 1 && b[0].qty === 25 && b[0].want === 'Banshee Cabernet');
const t = RW.addsIn('add 3 of the Ruffino Prosecco');
ok('"add 3 of the Ruffino Prosecco" -> 3 x Ruffino Prosecco', t.length === 1 && t[0].qty === 3 && /Ruffino Prosecco/.test(t[0].want));
if (failed) { console.log(failed + ' failed'); process.exit(1); }
