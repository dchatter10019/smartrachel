// Dec 3 (DC on Slack, 60 E 42nd St 10165): "*Ketel One:* 3 × 1L bottles" was read as ONE litre (-> 2 x 750 mL), "*Prosecco:* 5 ×
// 750 mL bottles" as a product "bottles 750mL", "Sancerre White Wine" went to a Gavi "White Label", "Bordeaux" to an Israeli red
// blend whose grape field says "Bordeaux Blend"; and a size not carried rounded DOWN (3 L asked -> 2 x 750 mL).
const assert = require('assert');
const OC = require('../../original-compare.js'), PM = require('../../product-match.js');
let n = 0; const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };
const msg = '·              *Ketel One:* 3 × 1L bottles\n·              *Hendricks:* 2 × 1L bottles\n• *St-Germain:* 1 × 750 mL bottle\nBeer / Wine\n• 4 btls of Bordeaux\n• 24 pack of Stella\n• *Prosecco:* 5 × 750 mL bottles\n• *Guests:* 40\n• Wine: Josh Chardonnay';
eq(OC.parseRequest(msg).map(r => [r.text, r.qty, r.ml]), [['3 x Ketel One 1L', 3, 3000], ['2 x Hendricks 1L', 2, 2000], ['1 x St-Germain 750ml', 1, 750], ['4 btls of Bordeaux', 4, null], ['24 pack of Stella', 1, null], ['5 x Prosecco 750ml', 5, 3750], ['Josh Chardonnay', 1, null]]);
eq(OC.namedFromListLine('·              *Ketel One:* 3 × 1L bottles'), { name: 'Ketel One 1L', category: 'spirits', qty: 3, qty_from_customer: true });
eq(OC.namedFromListLine('• *Prosecco:* 5 × 750 mL bottles').name, 'Prosecco 750ml');
eq(OC.namedFromListLine('• *Prosecco:* 5 × 750 mL bottles').qty, 5);
eq(OC.namedFromListLine('• 24 pack of Stella'), { name: 'Stella 24-pack', category: 'beer', qty: 1, qty_from_customer: true });
eq(OC.namedFromListLine('- **Guests:** 40'), null);
const sanc = { name: 'Marie du Lac Sancerre - 750 ML', region: 'Loire Valley', varietal: 'Sauvignon Blanc' }, gavi = { name: 'La Scolca Gavi di Gavi White Label - 2019 - 750 ML' };
assert.ok(PM.fit('Sancerre White Wine', sanc).score > PM.fit('Sancerre White Wine', gavi).score); n++;
eq(PM.fit('Sancerre White Wine', sanc).missing, []);
const biny = { name: 'Binyamina The Cave Red Blend - 750 ML', country: 'Israel', varietal: 'Bordeaux Blend' }, fage = { name: 'Château Fage Graves de Vayres - 2018 - 750 ML', region: 'Bordeaux', varietal: 'Bordeaux Blend', country: 'France' };
for (const q of ['Bordeaux', 'Bordeaux Red Wine']) { assert.ok(PM.fit(q, fage).score > PM.fit(q, biny).score, q); n++; }
eq(PM.fit('Chateau Lamour Saint Emillion Grand Cru Bordeaux', { name: 'Chateau Lamour Saint Emilion Grand Cru - 750 ML', region: 'Bordeaux' }).missing, []);
// The same list sent again: lines already in the basket (unchanged) are done, not "I haven't done these yet"; a NEW count stays a task.
const INS = require('../../instructions.js');
const bk = [{ name: 'St-Germain Elderflower Liqueur - 750 ML', qty: 1 }, { name: 'Campari - 750 ML', qty: 2, label: 'Campari 1L', match: { asked: 'Campari 1L' } }, { name: 'Stella Artois 18 x 11.2 OZ Bottles', qty: 2 }, { name: 'Ruffino Prosecco - 750 ML', qty: 5 }];
eq(INS.unaddressed(['St-Germain: 1 × 750 mL bottle', 'Campari: 1 × 1L bottle', '24 pack of Stella', 'Prosecco: 5 × 750 mL bottles', '6x Ruffino Prosecco', 'remove the stella'], '', bk, bk), ['6x Ruffino Prosecco', 'remove the stella']);
// Dec 3 (DC's email): "Please see the request. I am over 21. The FBO is KTEB." is context, never "I haven't done this one yet".
eq(INS.splitInstructions('Please see the request. . The FBO is KTEB.\n\n1 x Dom Perignon Champagne\n2 x Tito\'s'), ['1 x Dom Perignon Champagne', "2 x Tito's"]);
eq(INS.splitInstructions('The FBO is KTEB, please add 2 Stella\nremove the Tito\'s'), ['The FBO is KTEB, please add 2 Stella', "remove the Tito's"]);
eq(INS.unaddressed(['Please see the request. . The FBO is KTEB.'], 'Here is your list', [], []).length, 1);   // unaddressed() alone is unchanged; splitInstructions drops it
console.log('slack-list-dec3: ' + n + ' checks passed');
