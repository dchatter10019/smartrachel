// Dec 3 (DC's email "Request for a Quote", Foodie For All, 192 Mercer St 10012: "White wines, beer, hard seltzer for 70 people",
// $650, delivery 12/9 2-4pm). The package had red wine, Simply Spiked as the "beer", a "Beer total" holding the seltzer, a
// quality-floor note naming a wine already upgraded away; "Add beers as well" got "I couldn't find beers"; "a different type of
// beer" offered Cayman Jack margaritas; "Request for a Quote" was read as client "Request for a"; the delivery window was read as
// the event length; "Menu Items:" / "Client Budget:" / the maps link were "I haven't done these yet".
const assert = require('assert');
let n = 0; const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };
const BS = require('../../beer-styles.js');
for (const nm of ['Simply Spiked Bold Variety Pack 12 x 12 OZ Cans', "Seagram's Escapes Calypso Colada 4 x 11 OZ Bottles", 'Cayman Jack Zero Sugar Margarita Variety Pack 12 x 12 OZ Cans', "Mike's Hard Lemonade 6 x 12 OZ Bottles", "Gosling's Stormy Ginger Beer - 6 x 12 OZ", 'Smirnoff Ice Mango 6 x 11 OZ Bottles'])
  eq(BS.isMaltDrink({ name: nm }), true, nm);
for (const nm of ['Heineken Original Lager 12 x 12 OZ Cans', "Leinenkugel's Summer Shandy 12 x 12 OZ Cans", 'Bud Light 6 x 12 OZ Bottles', 'Modelo Negra 12 x 12 OZ Bottles', 'Corona Premier 12 x 12 OZ Bottles'])
  eq(BS.isMaltDrink({ name: nm }), false, nm);
eq(BS.isBeerRow({ name: 'Simply Spiked Bold Variety Pack 12 x 12 OZ Cans', category: 'Beer' }), false);
const W = require('../../wine-coverage.js');
eq(W.noWineTypesIn('*Menu Items: *White wines, beer, hard seltzer for 70 people').sort(), ['red', 'rose', 'sparkling']);
eq(W.noWineTypesIn('wine, beer and hard seltzer for 70'), []);
eq(W.noWineTypesIn('only white wine').sort(), ['red', 'rose', 'sparkling']);
eq(W.noWineTypesIn('White wine and some champagne').sort(), ['red', 'rose']);
eq(W.noWineTypesIn('beer and wine, white wine preferred'), []);
const SM = require('../../serving-mix.js');
eq(SM.durationIn('*Delivery Time: *2-4pm\n*Menu Items: *White wines, beer'), '');
eq(SM.durationIn('Delivery Window: Saturday 11/14 (1-3pm ET)'), '');
eq(SM.durationIn('the event runs from 3 to 6 pm'), '3 to 6 pm');
eq(SM.durationIn('2 hours'), '2 hours');
const ES = require('../../email-subject.js');
eq(ES.clientFromSubject('Request for a Quote'), '');
eq(ES.clientFromSubject('Request for quote - Acme'), 'Acme');
eq(ES.clientFromSubject('Quote for Gen II Fund'), 'Gen II Fund');
const INS = require('../../instructions.js');
eq(INS.unaddressed(['<https://www.google.com/maps/search/192+Mercer+Street?entry=gmail&source=g>', 'Menu Items: White wines, beer, hard seltzer for 70 people', 'Client Budget: $650', '<', 'Please add 2 Stella'], 'How many hours is the event?', [], []), ['Please add 2 Stella']);
const PS = require('../../package-subtotals.js');
const items = [{ name: 'Prophecy Sauvignon Blanc - 750 ML', category: 'wine', qty: 8, price: 14.29 }, { name: 'Heineken Original Lager 12 x 12 OZ Cans', category: 'beer', qty: 1, price: 24.19 }, { name: 'High Noon Vodka Hard Seltzer Sun Sips Variety Pack 12 x 12 OZ Cans', category: 'beer', qty: 2, price: 37.39 }];
eq(PS.categorySubtotals(items, 8 * 14.29 + 24.19 + 74.78).map(c => [c.label, c.total]), [['Wine', 114.32], ['Beer', 24.19], ['Hard Seltzer', 74.78]]);
const Q = require('../../qty-order.js');
eq(Q.statedQuantity('Switch the bud light 6 pack to something else'), null);
eq(Q.statedQuantity('2 6 packs of Corona').qty, 2);
const FB = require('../../feedback.js');
assert.ok(FB.unhappyIn('Those are not Beers. Again you are not following instructions')); n++;
assert.ok(FB.unhappyIn('also asked for only white wines, but you gave red as well. Please follow instructions')); n++;
eq(FB.unhappyIn('This is not urgent'), '');
console.log('email-quote-dec3: ' + n + ' checks passed');
