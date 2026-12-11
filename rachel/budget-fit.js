// A new BUDGET on a basket that is already built: the SAME basket fitted to it, in code (Dec 11, DC's email "Last Minute
// Request", 150 guests: "change the budget to 15 a person"). Counts stay, so the event stays covered; lines the customer named
// or picked, mixers and Mi Campo stay; only Rachel's own picks move to a cheaper / better product of the same kind and size
// that the store has enough of. Rebuilding the package from the request instead was tried on staging: the $126 champagne became
// a $23 sparkling wine and the vodka a $2.19 one, for a budget that only needed a ~$69 champagne.
//
// fit(items, target, search, { mixed }) -> { items, swaps: [{from, to, qty}], total }   target = product dollars (budget-fees.js)
// search(words, category, min, max) -> catalog rows
const DT = require('./drink-type.js'), PS = require('./price-swap.js'), STOCK = require('./stock.js');
const BS = require('./beer-styles.js');
const { eventCeiling } = require('./event-ceiling.js');

const FLOOR = { wine: 12, spirits: 15, beer: 0 };   // never below these to make a budget (the builder's $12 wine floor)
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const qtyOf = li => Number(li.qty || li.quantity) || 1;
const priceOf = li => parseFloat(li.price != null ? li.price : li.salePrice) || 0;
const totalOf = items => Math.round(items.reduce((t, li) => t + qtyOf(li) * priceOf(li), 0) * 100) / 100;
const sizeOf = li => STOCK.sizeKey({ name: li.name, size: li.size || li.sizeStr });   // "750ml", "6x12oz"
const stockRow = r => Object.assign({}, r, { inventory: r.in_stock !== undefined ? r.in_stock : r.inventory });   // product_query's count is in_stock

function catOf(li) {
  const t = DT.typeOf(li), c = fold(li.category);
  if (/mixer|water|soda|juice|non/.test(c)) return '';
  if (/beer|seltzer|cider/.test(c)) return 'beer';
  if (t.startsWith('spirit:') || /spirit|liquor/.test(c)) return 'spirits';
  return t || /wine|champagne/.test(c) ? 'wine' : '';
}
// Why a line is never changed for the budget ('' = Rachel's own pick for a generic ask)
function fixedWhy(li) {
  if (!catOf(li)) return 'mixer / other';
  if (/\bmi[ -]?campo\b/i.test(li.name || '')) return 'Mi Campo';
  if (li.role === 'modifier') return 'cocktail modifier';
  if (!li.label) return 'no generic ask on the line';
  if (require('./search-match.js').keyOf(String(li.label)).length) return 'named by the customer';
  return '';
}
const isChampagne = li => /champagne/.test(fold(li.label) + ' ' + fold(li.name));

const isRose = li => /\brose\b/.test(fold(li.label) + ' ' + fold(li.name));

function candidates(rows, li, min, max, taken = new Set()) {
  const type = DT.typeOf(li), size = sizeOf(li), champ = isChampagne(li), style = fold(PS.queryFor(li)).split(/[^a-z]+/).filter(w => w.length > 2 && !/^(red|white|rose|sparkling|wines?|beers?|champagne|and|the)$/.test(w));
  return (rows || []).filter(r => {
    const p = priceOf(r), n = fold(r.name);
    if (!(p >= min && p <= max) || n === fold(li.name)) return false;
    if (DT.typeOf(r) !== type || DT.isNA(r) !== DT.isNA(li)) return false;
    if (!size || sizeOf(r) !== size) return false;                               // same bottle / same pack, always: the counts stay
    if (catOf(li) === 'beer' && !BS.isBeerRow(r)) return false;
    if (champ && (!/champagne/.test(n) || /california/.test(n))) return false;   // a champagne stays champagne
    if (/\b(?:port|tawny|sherry|sake|madeira|marsala|vermouth)\b/.test(n)) return false;
    if (isRose(r) !== isRose(li)) return false;                                  // "Champagne" never turns into a rosé champagne
    if (taken.has(n)) return false;                                              // two lines never become the same product
    if (!STOCK.enough(stockRow(r), qtyOf(li))) return false;
    return style.every(w => n.includes(w));
  }).sort((a, b) => priceOf(b) - priceOf(a));   // the best one within the price
}

async function fit(items0, target, search, o = {}) {
  const items = items0.map(li => Object.assign({}, li)), changed = new Map();
  const open = items.map((li, i) => { const why = fixedWhy(li); if (why) console.log('[budget-fit] KEPT ' + li.name + ' — ' + why); return why ? -1 : i; }).filter(i => i >= 0);
  const swap = async (i, min, max) => {
    const li = items[i], words = PS.queryFor(li) || li.label;
    let rows = []; try { rows = await search(words, catOf(li), min, max); } catch (e) { console.log('[budget-fit] search for ' + JSON.stringify(words) + ' failed: ' + e.message); }
    const row = candidates(rows, li, min, max, new Set(items.map(x => fold(x.name))))[0];
    if (!row) { console.log('[budget-fit] ' + li.name + ' $' + priceOf(li) + ': nothing of that kind / size in stock at $' + min.toFixed(2) + '-$' + max.toFixed(2) + ' (' + (rows || []).length + ' row(s))'); return false; }
    if (!changed.has(i)) changed.set(i, items0[i]);
    items[i] = Object.assign(PS.swapLine(li, row), { category: li.category, match: { kind: 'budget-fit' } });
    console.log('[budget-fit] ' + qtyOf(li) + 'x ' + li.name + ' $' + priceOf(li) + ' -> ' + row.name + ' $' + priceOf(row));
    return true;
  };
  if (totalOf(items) > target) {
    // The dearest line first: one dear bottle gives way before the rest is touched. A line gives at most half its price, then
    // (second round) down to 35% of it.
    for (const least of [0.5, 0.35]) {
      for (const i of open.slice().sort((a, b) => qtyOf(items[b]) * priceOf(items[b]) - qtyOf(items[a]) * priceOf(items[a]))) {
        const over = totalOf(items) - target; if (over <= 0) break;
        const p = priceOf(items[i]), low = Math.max(FLOOR[catOf(items[i])], priceOf(items0[i]) * least);
        if (p <= low) continue;
        const want = p - over / qtyOf(items[i]);                                     // the price that fits the whole budget
        if (want >= low && await swap(i, low, want)) continue;
        await swap(i, low, Math.min(p - 0.01, Math.max(want, low + (p - low) * 0.4)));   // else as far as this line goes
      }
    }
  } else {
    for (let round = 0; round < 2; round++) {
      for (const i of open) {
        const li = items[i], room = target - totalOf(items), sub = qtyOf(li) * priceOf(li);
        const base = open.filter(k => catOf(items[k]) !== 'beer').reduce((t, k) => t + qtyOf(items[k]) * priceOf(items[k]), 0);
        if (room < 30 || catOf(li) === 'beer' || !base) continue;
        const ceil = eventCeiling(catOf(li), li.label, !!o.mixed) || Infinity;
        const max = Math.min(ceil, priceOf(li) + room * (round ? 1 : sub / base) / qtyOf(li));
        if (max > priceOf(li) * 1.08) await swap(i, priceOf(li) * 1.05, max);
      }
    }
  }
  const swaps = [...changed].map(([i, from]) => ({ from, to: items[i], qty: qtyOf(items[i]) })).filter(s => s.from.name !== s.to.name);
  return { items, swaps, total: totalOf(items) };
}
module.exports = { fit, fixedWhy, candidates, totalOf };
