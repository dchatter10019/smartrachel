// Dec 11, DC's email "Last Minute Request": $15 a person x 150, service 8%, delivery free, sized at the default fees.
const assert = require('assert');
const B = require('../../budget-fees.js');
assert.strictEqual(B.productBudget(2250), 1780);                                       // Bevvi's defaults, as before
assert.strictEqual(B.productBudget(2250, { service_rate: 0.08, delivery_fee: 0 }), 1829.27);
assert.strictEqual(B.grandTotal(2402.53, { service_rate: 0.08, delivery_fee: 0 }), 2955.11);   // the PDF DC got
assert.strictEqual(B.grandTotal(100), 150);
assert.strictEqual(B.productBudget(1000, { tax_exempt: true, tip_amount: 50, delivery_fee: 0 }), 863.64);
assert.strictEqual(B.productBudget(20, {}), 0);
console.log('budget-fees ok');
