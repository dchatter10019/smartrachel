// Foodie For All (DC, Dec 11): service always 8%, tip never above $50 — PDF math, budget math, matching.
const assert = require('assert');
const CR = require('../../client-fee-rules.js'), PT = require('../../generate-proposal.js').proposalTotals, BF = require('../../budget-fees.js');
const items = [{ qty: 10, price: 179.75 }];   // $1,797.50 of product: 5% tip = $89.88
assert(CR.ruleFor('Foodie For All') && CR.ruleFor('FOODIE FOR ALL, Inc.') && CR.ruleFor('', 'foodie-for-all llc'));
assert(!CR.ruleFor('Foodie') && !CR.ruleFor('Last Minute') && !CR.ruleFor(''));
let t = PT({ client_name: 'Foodie For All', service_rate: 0.10 }, items);
assert.strictEqual(t.service, 143.8); assert.strictEqual(t.tip, 50); assert.strictEqual(t.serviceLabel, 'Service charge (8%)'); assert.strictEqual(t.tipLabel, 'Tip (capped at $50)');
t = PT({ client_name: 'Foodie For All', tip_amount: 20 }, items); assert.strictEqual(t.tip, 20);   // a lower tip stays
t = PT({ client_name: 'Last Minute' }, items); assert.strictEqual(t.service, 179.75); assert.strictEqual(t.tip, 89.88);
// budget math: the product budget at 8% + a $50 tip lands the grand total on the budget
const fees = { client_name: 'Foodie For All', delivery_fee: 0 };
const pb = BF.productBudget(2250, fees);
assert(Math.abs(BF.grandTotal(pb, fees) - 2250) < 0.05, pb + ' -> ' + BF.grandTotal(pb, fees));
assert(Math.abs(PT({ client_name: 'Foodie For All', delivery_fee: 0 }, [{ qty: 1, price: pb }]).grandTotal - 2250) < 0.05);
assert(BF.productBudget(2250, { delivery_fee: 0 }) < pb);   // the 10% / 5% defaults leave less for drinks
console.log('client-fee-rules ok');
