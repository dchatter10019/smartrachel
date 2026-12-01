// Dec 1 (DC on Slack, Liquid Labs 10001): bracketed notes in list lines, stock notes for searches.
const OC = require('../../original-compare.js');
const STOCK = require('../../stock.js');
let failed = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (ok ? '' : '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)));
}
const n = l => { const r = OC.namedFromListLine(l); return r && [r.name, r.qty]; };
eq('a note in brackets after the count', n('Prosecco x 24 (anything decent and cheap works!)'), ['Prosecco', 24]);
eq('"(standard)" is not a product word', n('Four Roses Bourbon (standard) x 36'), ['Four Roses Bourbon', 36]);
eq('a style in brackets is kept', n('Mi Campo (Reposado) x 6'), ['Mi Campo Reposado', 6]);
eq('a size in brackets is kept', n('Grey Goose (1.75L) x 2'), ['Grey Goose 1.75L', 2]);
eq('a count in brackets: 2 cases', n('Josh Cabernet (2 cases)'), ['Josh Cabernet', 24]);
eq('plain line unchanged', n('Tito’s Vodka x 36'), ['Tito’s Vodka', 36]);
const s = [{ name: 'Evan Williams Black Label - 750 ML', asked: 36, available: 2, need: 34, similar: [] }];
eq('a search never says it was put in the cart', /in your cart/.test(STOCK.noteFor(s, { search: true })), false);
eq('a search says what the store has', /only 2 in stock \(you asked for 36\)/.test(STOCK.noteFor(s, { search: true })), true);
eq('a cart add still says so', /so I put 2 in your cart/.test(STOCK.noteFor(s)), true);
if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('liquor-list-dec1: all passed');
