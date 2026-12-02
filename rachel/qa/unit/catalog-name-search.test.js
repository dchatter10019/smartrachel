// Saved-basket load said "out of stock" for wines on the shelf (Dec 1, Miami 33136): the catalog search by the full name
// missed them; catalogSearch retries these shorter forms and keeps only the exact name.
'use strict';
const assert = require('assert');
const CS = require('../../catalog-name-search.js');

assert.deepStrictEqual(CS.variants('Catena Malbec - 750 ML'), ['Catena Malbec 750 ML', 'Catena Malbec']);
assert.deepStrictEqual(CS.variants('CVNE Cune Rioja Crianza - 750 ML'), ['CVNE Cune Rioja Crianza 750 ML', 'CVNE Cune Rioja Crianza', 'Cune Rioja Crianza', 'Rioja Crianza']);
assert.ok(CS.variants('Corona Extra Mexican Lager 12 x 12 OZ Bottles').includes('Corona Extra Mexican Lager'));
assert.ok(CS.variants("Kendall-Jackson Vintner's Reserve Chardonnay 2024 750ML").includes("Kendall-Jackson Vintner's Reserve Chardonnay 2024"));
assert.ok(CS.variants('Woodford Reserve Kentucky Straight Bourbon - 1 L').includes('Woodford Reserve Kentucky Straight Bourbon'));
assert.ok(CS.variants('Catena Malbec - 750 ML').length <= 4);
// Only a catalog name (size / pack) is retried — never a customer's words.
assert.ok(CS.looksLikeCatalogName('Catena Malbec - 750 ML'));
assert.ok(CS.looksLikeCatalogName('Modelo Especial 6 x 12 OZ Bottles'));
assert.ok(!CS.looksLikeCatalogName('red wine'));
assert.ok(!CS.looksLikeCatalogName("Tito's"));
// Exact name only: another Catena wine never stands in.
assert.ok(CS.sameName('Catena Malbec - 750 ML', 'catena malbec 750ml'));
assert.ok(!CS.sameName('Catena Zapata Nicolás Catena Zapata Red - 750 ML', 'Catena Malbec - 750 ML'));
assert.ok(CS.sameName('Gaffel Kölsch 4 x 16 OZ Cans', 'Gaffel Kolsch 4 x 16 OZ Cans'));
console.log('catalog-name-search: ok');
