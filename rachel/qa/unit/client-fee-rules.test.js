// Foodie For All (DC, Dec 11): service always 8%, tip never above $50 — PDF math, budget math, matching.
const assert = require('assert');
const CR = require('../../client-fee-rules.js'), PT = require('../../generate-proposal.js').proposalTotals, BF = require('../../budget-fees.js');
const items = [{ qty: 10, price: 179.75 }];   // $1,797.50 of product: 5% tip = $89.88
assert(CR.ruleFor('Foodie For All') && CR.ruleFor('FOODIE FOR ALL, Inc.') && CR.ruleFor('', 'foodie-for-all llc'));
assert(!CR.ruleFor('Foodie') && !CR.ruleFor('Last Minute') && !CR.ruleFor(''));
let t = PT({ client_name: 'Foodie For All', service_rate: 0.10 }, items);
// the capped tip is the largest WHOLE percent at or under $50 (Bevvi's checkout charges a whole percent; DC, Dec 12): 2% = $35.95
assert.strictEqual(t.service, 143.8); assert.strictEqual(t.tip, 35.95); assert.strictEqual(t.serviceLabel, 'Service charge (8%)'); assert.strictEqual(t.tipLabel, 'Tip (2%, capped at $50)');
t = PT({ client_name: 'Foodie For All', tip_amount: 20 }, items); assert.strictEqual(t.tip, 20);   // a lower tip stays
t = PT({ client_name: 'Last Minute' }, items); assert.strictEqual(t.service, 179.75); assert.strictEqual(t.tip, 89.88);
// budget math: the product budget at 8% + a $50 tip lands the grand total on the budget
const fees = { client_name: 'Foodie For All', delivery_fee: 0 };
const pb = BF.productBudget(2250, fees);
assert(BF.grandTotal(pb, fees) <= 2250 && BF.grandTotal(pb, fees) > 2200, pb + ' -> ' + BF.grandTotal(pb, fees));   // the whole-percent tip is under the cap
assert.strictEqual(PT({ client_name: 'Foodie For All', delivery_fee: 0 }, [{ qty: 1, price: pb }]).grandTotal, BF.grandTotal(pb, fees));
assert(BF.productBudget(2250, { delivery_fee: 0 }) < pb);   // the 10% / 5% defaults leave less for drinks
// Dec 12, BEVVI-AI-INFO-20261212-160652: $1,940.90 -> $50 was charged as 3% = $58.23; now 2% = $38.82
const R = CR.ruleFor('Foodie for All');
assert.deepStrictEqual(CR.capTip(97.05, R, 1940.90), { tip: 38.82, capped: true, pct: 2 });
assert.deepStrictEqual(CR.capTip(50, R, 1940.90), { tip: 38.82, capped: true, pct: 2 });
assert.deepStrictEqual(CR.capTip(49, R, 1300), { tip: 39, capped: true, pct: 3 });      // 4% would charge $52
assert.deepStrictEqual(CR.capTip(38.82, R, 1940.90), { tip: 38.82, capped: false, pct: 2 });   // already capped: stays
assert.deepStrictEqual(CR.capTip(50, R, 1000), { tip: 50, capped: false, pct: 5 });     // exactly 5%: the full $50
assert.strictEqual(CR.capTip(50, R, 6000).tip, 0);                                     // 1% is $60: no whole percent fits
assert.strictEqual(CR.capTip(97.05, null, 1940.90).tip, 97.05);                         // no rule: untouched
console.log('client-fee-rules ok');
