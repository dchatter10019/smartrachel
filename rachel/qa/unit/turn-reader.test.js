// turn-reader.js (shadow, Dec 4): the code's check of a reading and its comparison with what the code did. No model call.
const TR = require('../../turn-reader.js');
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? '  ✓ ' : '  ✗ ') + label); };

const KJ = { name: "Kendall-Jackson Vintner's Reserve Chardonnay - 750 ML", qty: 10, price: 16.38, product_id: 'kj' };
const MEZ = { name: 'Mezzacorona Pinot Grigio - 1.5 L', qty: 6, price: 14.99, product_id: 'mez', label: 'Jermann Pinot Grigio' };
const SM = { name: 'Santa Margherita Pinot Grigio - 750 ML', price: 24.99, product_id: 'sm' };
const basket = [KJ, MEZ];
const shown = [{ name: 'Mezzacorona Pinot Grigio - 750 ML', price: 9.99, product_id: 'mez750' }, SM];
const ctx = { basket, shown, step: 'ready' };

// check()
ok('check: a line that does not exist fails', !TR.check({ intents: ['edit_basket'], ops: [{ op: 'remove', line: 3 }] }, 'remove it', ctx).ok);
ok('check: a product not shown fails', !TR.check({ intents: ['pick_option'], ops: [{ op: 'add', product: 5, qty: 1 }] }, '5', ctx).ok);
ok('check: a quote that is not in the message fails', !TR.check({ intents: ['confirm_yes'], quote: 'go ahead please' }, 'yes', ctx).ok);
ok('check: an unknown intent alone fails', !TR.check({ intents: ['dance'] }, 'hi', ctx).ok);
ok('check: a good reading passes', TR.check({ intents: ['pick_option'], ops: [{ op: 'replace', line: 2, product: 2 }], quote: 'santa margherita', pick_words: 'Santa Margherita' }, 'the Santa Margherita', ctx).ok);
ok('check: a pick among several listed with no words saying which fails ("Put it in the cart" guessed #1)', !TR.check({ intents: ['pick_option'], ops: [{ op: 'add', product: 1, qty: 1 }] }, 'Put it in the cart', ctx).ok);
{ // Dec 16 (DC, Liquid Lab email): no pick_words, but the message names the picked product in full -> the reading stands
  const shP = [{ name: 'Cupcake Vineyards Prosecco - 750 ML' }, { name: 'Mionetto Valdobbiadene Prosecco Superiore Brut - 750 ML' }, { name: 'Mionetto Prosecco - 750 ML' }];
  const mP = 'can you send me a proposal for\n\n36 bottles of Mionetto Prosecco — 750 mL — $17.04 ea\n\nmake the delivery charge as free';
  ok('check: no pick_words, the message names the picked product -> passes', TR.check({ intents: ['proposal', 'edit_basket'], quote: 'send me a proposal for 36 bottles of Mionetto Prosecco', ops: [{ op: 'add', product: 3, qty: 36 }] }, mP, { basket: [], shown: shP }).ok);
  ok('check: no pick_words, a product the message does not name in full -> fails', !TR.check({ intents: ['proposal'], ops: [{ op: 'add', product: 2, qty: 36 }] }, mP, { basket: [], shown: shP }).ok);
}

const run = (reading, msg, after, out = {}) => TR.compare(TR.check(reading, msg, ctx), ctx, Object.assign({ basketAfter: after, stateIn: 'ready', stateOut: 'ready', action: 'updated_basket' }, out));

// Dec 4 #5: the pick offered "for the Jermann Pinot Grigio replacement" was ADDED beside the stand-in.
{ const d = run({ intents: ['pick_option'], ops: [{ op: 'replace', line: 2, product: 2 }], pick_words: 'Santa Margherita' }, 'Santa Margherita', [KJ, MEZ, Object.assign({ qty: 6 }, SM)]);
  ok('replace done as an add beside the old line = disagreement', d.some(x => x.kind === 'replace_added_beside')); }
{ const d = run({ intents: ['pick_option'], ops: [{ op: 'replace', line: 2, product: 2 }], pick_words: 'Santa Margherita' }, 'Santa Margherita', [KJ, Object.assign({ qty: 6 }, SM)]);
  ok('replace done as a replace = agree', d.length === 0); }
// Dec 4 #8: "i meant add the 2 bottles" added 1.
{ const d = run({ intents: ['pick_option'], ops: [{ op: 'add', product: 1, qty: 2 }], pick_words: 'Mezzacorona' }, 'i meant add the 2 bottles of Mezzacorona', [KJ, MEZ, Object.assign({ qty: 1 }, shown[0])]);
  ok('add 2, code added 1 = add_qty_differs', d.some(x => x.kind === 'add_qty_differs')); }
// Dec 4 #1: "place the order" at the summary re-showed the summary.
{ const d = run({ intents: ['place_order', 'confirm_yes'] }, 'place the order', basket, { stateIn: 'order:confirm', stateOut: 'order:confirm', action: 'answered' });
  ok('place at the summary, not placed = disagreement', d.some(x => x.kind === 'yes_at_summary_not_placed')); }
{ const d = run({ intents: ['place_order', 'confirm_yes'] }, 'place the order', [], { stateIn: 'order:confirm', stateOut: 'ready', action: 'placed_order' });
  ok('place at the summary, placed = agree', d.length === 0); }
// Nov 18: a question rebuilt the basket.
{ const d = run({ intents: ['question'] }, 'is this enough for 140 guests?', [Object.assign({}, KJ, { qty: 20 })]);
  ok('a question that changed the basket = disagreement', d.some(x => x.kind === 'question_changed_basket')); }
// Changes the reading does not account for.
{ const d = run({ intents: ['edit_basket'], ops: [{ op: 'set_qty', line: 1, qty: 12 }] }, 'make the KJ 12', [Object.assign({}, KJ, { qty: 12 })]);
  ok('set_qty + an unexplained removal = unexpected_remove', d.length === 1 && d[0].kind === 'unexpected_remove'); }
{ const d = run({ intents: ['product_list'] }, '3 x Tito\'s\n2 x Stella', [{ name: "Tito's Handmade Vodka - 750 ML", qty: 3, product_id: 't' }]);
  ok('a new list replacing the basket is not "unexpected"', d.length === 0); }
// add_new: a product not shown yet — a search instead of an add is fine.
{ const d = run({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: 'Jameson', qty: 2 }] }, 'add 2 Jameson', basket, { action: 'listed_options' });
  ok('add_new not added (options shown) = agree', d.length === 0); }
{ const d = run({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: 'Jameson', qty: 2 }] }, 'add 2 Jameson', basket.concat([{ name: 'Jameson Irish Whiskey - 750 ML', qty: 2, product_id: 'j' }]));
  ok('add_new added = agree (no unexpected_add)', d.length === 0); }
{ const reply = "1. *Tito's* — 750 mL — $24.19\n2. *Tito's* — 1 L — $31.89\n3. *Tito's* — 1.75 L — $43.99";
  const o = TR.orderByReply([{ name: "Tito's Handmade Vodka - 1 L", price: 31.89 }, { name: "Tito's Handmade Vodka - 1.75 L", price: 43.99 }, { name: "Tito's Handmade Vodka - 750 ML", price: 24.19 }], reply);
  ok('P numbers follow Rachel\'s numbered list (3 = the 1.75 L)', o[2].name.endsWith('1.75 L') && o[0].name.endsWith('750 ML')); }
{ const d = TR.compare(TR.check({ intents: ['pick_option'] }, 'Margarita and Moscow Mule', { basket: [], shown }), { basket: [], shown }, { basketAfter: [KJ], stateIn: 'ready', action: 'built_basket' });
  ok('a build from an empty cart is never "unexpected"', d.length === 0); }
// Dec 5 handover: add vs replace, saved basket, placed order, asks.
{ const c = TR.check({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: "Tito's", qty: 2, replaces: 1 }] }, "2 Tito's instead of the Kendall-Jackson", ctx);
  ok('addIntent: replaces L1 = replace_named that line', c.ok && TR.addIntent(c, basket).kind === 'replace_named' && TR.addIntent(c, basket).line === KJ.name); }
{ const c = TR.check({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: "Tito's", qty: 0, replaces: 0 }] }, "add Tito's too", ctx);
  ok('addIntent: replaces 0 = new_line', TR.addIntent(c, basket).kind === 'new_line'); }
{ const c = TR.check({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: "Tito's", replaces: -1 }] }, "switch to Tito's", ctx);
  ok('addIntent: replaces -1 = unclear (add-replace.js decides)', TR.addIntent(c, basket).kind === 'unclear'); }
ok('check: add_new replacing a line that does not exist fails', !TR.check({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: "Tito's", replaces: 7 }] }, "Tito's instead", ctx).ok);
ok('check: add_new naming a product not in the message fails', !TR.check({ intents: ['edit_basket'], ops: [{ op: 'add_new', name: 'Grey Goose' }] }, "add some Tito's", ctx).ok);
{ const c = TR.check({ intents: ['saved_basket'], saved_basket: { action: 'save', name: 'Friday Party' } }, 'stash this cart as Friday Party', ctx);
  ok('check: saved_basket kept', c.ok && c.saved_basket.action === 'save' && c.saved_basket.name === 'Friday Party'); }
{ const c = TR.check({ intents: ['edit_basket'], placed_order: { refers: true, change: 'items', paid: false } }, 'add a Tito\'s to my order', Object.assign({ placed: { id: 'X1', lines: [] } }, ctx));
  ok('check: placed_order read only when a placed order is in the context', c.placed_order && c.placed_order.change === 'items'
    && TR.check({ intents: ['edit_basket'], placed_order: { refers: true } }, 'add', ctx).placed_order === null); }
{ const c = TR.check({ intents: ['search'], asks: { search_again: true } }, 'check again', ctx);
  ok('check: asks kept as booleans', c.asks.search_again === true && c.asks.drinks_enough === false); }
ok('enabled: QA skipped by default', !TR.enabled(true) || TR.mode() !== 'customers');

console.log(failed ? '\n' + failed + ' FAILED' : '\nall passed');
process.exit(failed ? 1 : 0);
