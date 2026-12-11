// Dec 11, DC's "Last Minute Request" basket ($2,402.53) fitted to $15 a person x 150 (service 8%, delivery free = $1,829.27 of drinks).
const assert = require('assert');
const BF = require('../../budget-fit.js');
const L = (label, name, qty, price, category, size, role) => ({ label, name, qty, price, category, size: size || '750ML', role });
const basket = [L('Beer', 'Cusqueña Premium Lager 6 x 12 OZ Bottles', 25, 12.09, 'beer', '6x 12 OZ'), L('Red Wine', 'The Prisoner Wine Company Unshackled Red Blend - 750 ML', 10, 26.39, 'wine'),
  L('White Wine', 'Conundrum White Blend - 750 ML', 10, 16.49, 'wine'), L('Champagne', 'Ruinart Blanc de Blancs Brut Champagne - 750 ML', 10, 126.49, 'wine'),
  L('Tequila Blanco', 'Mi Campo Blanco Tequila - 750 ML', 5, 27.49, 'spirits'), L('Triple Sec Orange Liqueur', 'Cointreau Orange Liqueur - 750 ML', 3, 43.96, 'spirits', '', 'modifier'), L('Vodka', 'Haku Japanese Craft Vodka - 750 ML', 5, 27.45, 'spirits')];
const R = (name, price, in_stock) => ({ name, price, in_stock, size: '750 ML', category: 'wine' });
const rows = [R('Korbel Brut California Champagne - 750 ML', 68), R('Taittinger Brut La Française Champagne - 750 ML', 68.19, 3), R('Moët & Chandon Nectar Impérial Champagne - 750 ML', 65.99), R('Mumm Napa Brut Prestige - 750 ML', 64), R('Moët & Chandon Rosé Impérial Champagne - 750 ML', 68.5), R('Dom Pérignon Champagne - 750 ML', 250)];
const search = async (w, c, min, max) => rows.filter(r => r.price >= min && r.price <= max);
(async () => {
  let r = await BF.fit(basket, 1829.27, search);
  assert.deepStrictEqual(r.swaps.map(s => s.to.name), ['Moët & Chandon Nectar Impérial Champagne - 750 ML']);   // in stock, real champagne, only that line
  assert(r.total <= 1829.27); assert.deepStrictEqual(r.items.map(i => i.qty), basket.map(i => i.qty));
  // the customer's own product is never moved
  const named = [Object.assign({}, basket[3], { label: 'Ruinart Champagne' })];
  r = await BF.fit(named, 700, search); assert.strictEqual(r.swaps.length, 0); assert.strictEqual(r.total, 1264.9);
  // a raise respects the event ceiling ($100 sparkling)
  r = await BF.fit([Object.assign({}, basket[3], { name: 'Moët & Chandon Nectar Impérial Champagne - 750 ML', price: 60 })], 5000, search);
  assert(r.items[0].price <= 100);
  // beer: same pack, a real beer, enough in stock (staging Dec 11: 25 packs of lager became CBD gummies, a 12-pack a 6-pack)
  const B = (name, price, size, in_stock) => ({ name, price, size, in_stock, category: 'Beer' });
  const beers = [B('Green Roads CBD Froggies Gummies 25mg - 6.8 OZ Pouch', 9.9, '6.8OZ'), B('Kona Big Wave Golden Ale 4 x 16 OZ Cans', 9.8, '4x 16 OZ'), B('Coors Light 6 x 12 OZ Bottles', 9.7, '6x 12 OZ', 5),
    B('Budweiser Zero Non-Alcoholic 6 x 12 OZ Bottles', 9.6, '6x 12 OZ'), B('Bud Light 6 x 12 OZ Bottles', 9.5, '6x 12 OZ', 60)];
  r = await BF.fit([basket[0]], 250, async (w, c, min, max) => beers.filter(x => x.price >= min && x.price <= max));
  assert.deepStrictEqual(r.swaps.map(s => s.to.name), ['Bud Light 6 x 12 OZ Bottles']); assert(r.total <= 250);
  console.log('budget-fit ok');
})().catch(e => { console.error(e); process.exit(1); });
