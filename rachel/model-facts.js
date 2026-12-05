// MODEL FACTS — every wording the event builder, searches and checkout read comes from the model (DC, Dec 5: "change all of
// it as I said before"; rule 11). Each function returns the SAME shape the old pattern reader returned, so the code that acts
// is unchanged: the fact reader's checked reading decides; the pattern runs only when there is no reading (no call / timeout /
// error) and that is logged, and every disagreement is logged "the model decides".
//   minBottleMl  exactBottleMl  noWineTypes  wineLean  mixBias  beerStylesRec  beerStyle  spiritTypes  spiritBrands
//   mixersFor  mixedDrinks  statedQuantity  perPerson  paramChange  servingMix  eventDrinkCats  duration
//   cocktailsUnnamed  cocktailNamed  flag (one boolean fact with its pattern fallback)
const FR = require('./fact-reader.js');

async function reading(text, o) {
  const t = String(text || '').trim();
  if (!t) return null;
  try { return await FR.factsFor(t, { qa: !!(o && o.qa), force: !!(o && o.force), context: (o && o.context) || '' }); } catch (e) { return null; }
}
const canon = v => JSON.stringify(Array.isArray(v) ? v.slice().sort() : (v && typeof v === 'object') ? Object.keys(v).sort().reduce((a, k) => (a[k] = v[k], a), {}) : (v == null || v === false || v === 0 || v === '' ? null : v));
const empty = v => v == null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
// The model's value when it read the text; the pattern's only without a reading.
function decide(label, r, modelFn, codeFn, cmp) {
  let code; const getCode = () => { try { return codeFn(); } catch (e) { return null; } };
  if (r) {
    const m = modelFn(r);
    code = getCode();
    const same = cmp ? cmp(m, code) : canon(m) === canon(code);
    if (!same) console.log('[model-facts] ' + label + ': the model read ' + JSON.stringify(m) + ', the patterns ' + JSON.stringify(code) + ' — the model decides');
    return m;
  }
  code = getCode();
  if (!empty(code)) console.log('[model-facts] ' + label + ': no model reading — the patterns\' ' + JSON.stringify(code) + ' (fallback)');
  return code;
}
const inRange = (v, lo, hi) => (+v >= lo && +v <= hi ? Math.round(+v) : 0);

async function minBottleMl(text, o) { const r = await reading(text, o);
  return decide('min bottle', r, x => inRange(x.min_bottle_ml, 100, 3000), () => require('./bottle-size.js').minBottleMlIn(text)); }
async function exactBottleMl(text, o) { const r = await reading(text, o);
  return decide('bottle size only', r, x => inRange(x.exact_bottle_ml, 187, 3000), () => require('./bottle-only.js').exactSizeIn(text)); }
async function noWineTypes(text, o) { const r = await reading(text, o);
  return decide('wine kinds left out', r, x => [...new Set((x.no_wine_types || []).filter(k => ['red', 'white', 'rose', 'sparkling'].includes(k)))], () => require('./wine-coverage.js').noWineTypesIn(text)); }
async function wineLean(text, o) { const r = await reading(text, o);
  return decide('wine lean', r, x => (x.wine_lean === 'white' || x.wine_lean === 'red' ? x.wine_lean : ''), () => require('./event-wishes.js').wineLeanIn(text)); }
async function mixBias(text, o) { const r = await reading(text, o);
  return decide('mix bias', r, x => (x.serving_mix ? '' : String(x.mix_bias || '')), () => require('./event-wishes.js').mixBiasIn(text)); }
// beer-styles.js STYLES rows (recommendation searches), in the order written
async function beerStylesRec(text, o) { const r = await reading(text, o), BS = require('./beer-styles.js');
  return decide('beer styles', r, x => (x.beer_styles || []).map((k, i) => { const s = BS.STYLES.find(y => y.key === k); return s ? Object.assign({ at: i }, s) : null; }).filter(Boolean),
    () => BS.stylesIn(text), (m, c) => canon(m.map(s => s.key)) === canon((c || []).map(s => s.key))); }
// event-prefs.js beer style (menu_build beer_style)
const EP_LABEL = { oktoberfest: 'Oktoberfest', german: 'German', mexican: 'Mexican', light: 'light', ipa: 'IPA', pilsner: 'pilsner', lager: 'lager', stout: 'stout', porter: 'stout', wheat: 'wheat' };
async function beerStyle(text, o) { const r = await reading(text, o), EP = require('./event-prefs.js');
  return decide('beer style', r, x => { for (const k of x.beer_styles || []) { const s = EP_LABEL[k] && EP.STYLES.find(y => y.label === EP_LABEL[k]); if (s) return s; } return null; },
    () => EP.beerStyleIn(text), (m, c) => (m && m.label) === (c && c.label)); }
async function spiritTypes(text, o) { const r = await reading(text, o), EP = require('./event-prefs.js');
  return decide('spirit types', r, x => { const t = EP.ALL_SPIRITS.filter(k => (x.spirit_types || []).includes(k)); return t.length ? { types: t, why: 'the model read: ' + t.join(', ') } : null; },
    () => EP.spiritTypesIn(text), (m, c) => canon(m && m.types) === canon(c && c.types)); }
async function spiritBrands(text, o) { const r = await reading(text, o);
  return decide('spirit brands', r, x => (x.spirit_brands || []).reduce((a, b) => { if (b && b.type && String(b.brand || '').trim()) a[b.type] = String(b.brand).trim().toLowerCase(); return a; }, {}), () => require('./spirit-brands.js').brandsIn(text)); }
async function mixersFor(text, o) { const r = await reading(text, o), MX = require('./mixers.js');
  return decide('mixers', r, x => { const k = (x.mixers || []).filter(m => MX.MIXERS.some(y => y.key === m)); return k.length ? { keys: k, defaulted: false } : (x.mixers_unnamed || (x.drink_types || []).includes('mixers')) ? { keys: MX.DEFAULT_MIXERS.slice(), defaulted: true } : { keys: [], defaulted: false }; },
    () => MX.mixersFor(text), (m, c) => canon(m.keys) === canon(c && c.keys)); }
async function mixedDrinks(text, o) { const r = await reading(text, o);
  return decide('mixed drinks', r, x => !!(x.mixed_drinks || (x.mixers || []).length || x.mixers_unnamed), () => require('./mixers.js').mixedDrinks(text)); }
async function statedQuantity(text, o) { const r = await reading(text, o);
  return decide('quantity order', r, x => { const q = x.quantity_order; if (!q || !(+q.qty > 0) || +q.qty > 10000 || x.event || +x.guests > 0) return null;
      const said = String(q.text || '').trim(); return { qty: +q.qty, text: said && String(text).toLowerCase().includes(said.toLowerCase()) ? said : String(q.qty) }; },
    () => require('./qty-order.js').statedQuantity(text), (m, c) => (m && m.qty) === (c && c.qty)); }
async function perPerson(text, o) { const r = await reading(text, o);
  return decide('per-person budget', r, x => { const v = x.budget && +x.budget.per_person; return v > 0 && v <= 1000 ? v : null; }, () => require('./per-person-budget.js').perPerson(text)); }
// { budget, guests, hours } the message changes (PARAM-CHANGE OVERRIDE); codeFn = the old number patterns
async function paramChange(text, codeFn, o) { const r = await reading(text, o);
  return decide('budget / guests / hours', r, x => ({ budget: (x.budget && +x.budget.total > 0) ? +x.budget.total : null, guests: +x.guests > 0 ? +x.guests : null, hours: +x.hours > 0 ? +x.hours : null }), codeFn); }
// serving-mix.js parseServingMix shape: { mix: {cat: share}, why, excluded? } | null
async function servingMix(text, cats, requireCue, o) { const r = await reading(text, Object.assign({ force: true }, o)), SM = require('./serving-mix.js');
  return decide('serving mix', r, x => {
    let sm = x.serving_mix;
    // "mostly wine" / "more beer than wine" read as a relative wish (mix_bias): the same shares the mix question has always used
    // (mostly one kind: 2 kinds 65/35, 3 kinds 50/25/25; "a over b": 50/30/20)
    if ((!sm || typeof sm !== 'object') && x.mix_bias) {
      const [a, b] = String(x.mix_bias).split('>');
      // the kinds the customer left out (excluded_drink_types) get 0 and the shares go over the kinds still in play
      const KIND = { cocktails: 'spirits', liquor: 'spirits', mixed_drinks: 'spirits', seltzer: 'beer', cider: 'beer' };
      const out = new Set((x.excluded_drink_types || []).map(t => KIND[t] || t));
      const live = cats.filter(k => !out.has(k));
      if (live.includes(a)) { sm = {}; for (const k of cats) sm[k] = !live.includes(k) ? 0 : k === a ? (live.length >= 3 ? 50 : 65) : k === b ? (live.length >= 3 ? 30 : 35) : (live.length >= 3 ? (b && live.includes(b) ? 20 : 25) : 35); }
    }
    if (!sm || typeof sm !== 'object') return null;
    const v = {}; let tot = 0; for (const k of cats) { v[k] = Math.max(0, +sm[k] || 0); tot += v[k]; }
    if (!(tot > 0)) return null;
    const mix = {}; for (const k of cats) mix[k] = v[k] / tot;
    const excluded = cats.filter(k => v[k] === 0), even = cats.every(k => Math.abs(mix[k] - 1 / cats.length) < 0.02);
    const biasW = (!x.serving_mix && x.mix_bias) ? 'most: ' + String(x.mix_bias).split('>').join(', then ') : '';
    const why = even ? 'even' : biasW ? biasW + (excluded.length ? '; left out: ' + excluded.join('/') : '') : 'the model read ' + cats.map(k => k + ' ' + Math.round(mix[k] * 100) + '%').join(' / ') + (excluded.length ? '; left out: ' + excluded.join('/') : '');
    return Object.assign({ mix, why }, excluded.length ? { excluded } : {});
  }, () => SM.parseServingMix(text, cats, requireCue), (m, c) => canon(m && Object.keys(m.mix).map(k => k + Math.round(m.mix[k] * 10))) === canon(c && Object.keys(c.mix).map(k => k + Math.round(c.mix[k] * 10)))); }
// The kinds of drinks an EVENT asks for (2+ of wine / beer / spirits), else null
async function eventDrinkCats(text, o) { const r = await reading(text, o), SM = require('./serving-mix.js');
  return decide('event drink kinds', r, x => {
    if (!(x.event || +x.guests > 0)) return null;
    const m = new Set((x.drink_types || []).map(t => t === 'seltzer' ? 'beer' : t === 'cocktails' ? 'spirits' : t));
    const cats = ['wine', 'beer', 'spirits'].filter(k => m.has(k));
    return cats.length >= 2 ? cats : null;
  }, () => SM.eventDrinkCats(text)); }
// How long the event runs, as words for a note ("3 hours"), '' if not stated
async function duration(text, o) { const r = await reading(text, Object.assign({ force: true }, o));
  return decide('event length', r, x => (+x.hours > 0 ? +x.hours + ' hour' + (+x.hours === 1 ? '' : 's') : ''), () => require('./serving-mix.js').durationIn(text), (m, c) => !m === !c); }
// cocktails wanted (cocktails_unnamed, or cocktails among the drink kinds) and none named
async function cocktailsUnnamed(text, o) { const r = await reading(text, o);
  return decide('cocktails unnamed', r, x => (!!x.cocktails_unnamed || (x.drink_types || []).includes('cocktails')) && !(x.cocktails || []).length, () => require('./serving-mix.js').cocktailsUnnamed(text)); }
async function cocktailNamed(text, o) { const r = await reading(text, o), SM = require('./serving-mix.js');
  return decide('cocktails named', r, x => (x.cocktails || []).length > 0, () => { const t = String(text || '').toLowerCase(); return SM.knownCocktails().some(n => t.indexOf(String(n).toLowerCase()) >= 0); }); }
// One boolean fact (key, or a function of the reading) with its pattern fallback
async function flag(label, text, key, codeFn, o) { const r = await reading(text, o);
  return decide(label, r, x => !!(typeof key === 'function' ? key(x) : x[key]), codeFn); }
async function factsOf(text, o) { return reading(text, o); }

module.exports = { minBottleMl, exactBottleMl, noWineTypes, wineLean, mixBias, beerStylesRec, beerStyle, spiritTypes, spiritBrands, mixersFor, mixedDrinks,
  statedQuantity, perPerson, paramChange, servingMix, eventDrinkCats, duration, cocktailsUnnamed, cocktailNamed, flag, factsOf, decide };
