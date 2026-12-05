// model-facts.js (Dec 5, rule 11): the model's reading decides every wording; the old pattern only without a reading. No model call.
const FR = require('../../fact-reader.js');
const MF = require('../../model-facts.js');
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? '  ✓ ' : '  ✗ ') + label); };
let reading = null;
FR.factsFor = async () => reading;
const quiet = console.log; console.log = () => {};
(async () => {
  const r = {};
  // no reading -> the patterns (fallback)
  reading = null;
  r.fbMin = await MF.minBottleMl('only 750 mL or larger bottles');
  r.fbQty = await MF.statedQuantity('44 bottles of prosecco');
  r.fbMix = await MF.servingMix('mostly wine', ['wine', 'beer'], false);
  // a reading -> the model's values, even where the patterns read something else / nothing
  reading = { min_bottle_ml: 750, no_wine_types: ['sparkling'], spirit_types: ['gin', 'vodka'], beer_styles: ['lager', 'ipa'], mixers: ['cola', 'orange'],
    quantity_order: { qty: 44, text: '44 bottles of prosecco' }, budget: { per_person: 35 }, serving_mix: { wine: 50, beer: 50 }, hours: 3, event: true, drink_types: ['wine', 'beer'] };
  r.min = await MF.minBottleMl('no wine or spirits bottles smaller than 750 mL');
  r.nw = await MF.noWineTypes('skip the bubbly');
  r.sp = await MF.spiritTypes('a gin and vodka bar');
  r.bs = await MF.beerStylesRec('some lagers and IPAs');
  r.bs1 = await MF.beerStyle('some lagers and IPAs');
  r.mx = await MF.mixersFor('with coke and oj');
  r.qty = await MF.statedQuantity('44 bottles of prosecco');
  r.pp = await MF.perPerson('$35 a head');
  r.mix = await MF.servingMix('about even', ['wine', 'beer'], false);
  r.dur = await MF.duration('3 hrs');
  r.cats = await MF.eventDrinkCats('wine and beer for 40 people');
  // a reading that states nothing -> nothing, even where a pattern would match
  reading = {};
  r.noneMin = await MF.minBottleMl('750 ml or larger');
  r.noneQty = await MF.statedQuantity('44 bottles of prosecco');
  console.log = quiet;
  ok('no reading: min bottle from the pattern', r.fbMin === 750);
  ok('no reading: stated quantity from the pattern', r.fbQty && r.fbQty.qty === 44);
  ok('no reading: serving mix from the pattern', r.fbMix && r.fbMix.mix.wine > r.fbMix.mix.beer);
  ok('reading: min bottle 750 (the pattern missed "smaller than 750 mL")', r.min === 750);
  ok('reading: wine kinds left out', JSON.stringify(r.nw) === '["sparkling"]');
  ok('reading: spirit types in the builder\'s order', r.sp && r.sp.types.join(',') === 'vodka,gin');
  ok('reading: beer styles as beer-styles.js rows', r.bs.map(s => s.key).join(',') === 'lager,ipa');
  ok('reading: event-prefs beer style', r.bs1 && r.bs1.label === 'lager');
  ok('reading: mixers', r.mx.keys.join(',') === 'cola,orange' && !r.mx.defaulted);
  ok('reading: quantity order (no event) -> null when the reading says it is an event', r.qty === null);
  ok('reading: per-person budget', r.pp === 35);
  ok('reading: even mix = why "even"', r.mix && r.mix.why === 'even' && Math.abs(r.mix.mix.wine - 0.5) < 0.01);
  ok('reading: event length', r.dur === '3 hours');
  ok('reading: event drink kinds', JSON.stringify(r.cats) === '["wine","beer"]');
  ok('reading with nothing stated: no min bottle (the model decides)', r.noneMin === 0);
  ok('reading with nothing stated: no quantity order', r.noneQty === null);
  console.log(failed ? '\n' + failed + ' FAILED' : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
