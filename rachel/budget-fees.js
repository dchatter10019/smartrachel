// The product budget behind an all-in budget, at THIS conversation's fees (Dec 11, DC's email "Last Minute Request": "change the
// budget to 15 a person and change the service charge to 8% and delivery is free"). The builder always took Bevvi's defaults
// off (10% tax, 10% service, 5% tip, $25 delivery), whatever the customer had set.
//
// productBudget(total, fees) -> dollars for the drinks      grandTotal(productTotal, fees) -> the PDF's grand total
// fees = { tax_exempt, tax_rate, service_rate, tip_rate, tip_amount, delivery_fee } (state.proposalOpts), any of them, or nothing
const num = v => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null);
const r2 = x => Math.round(x * 100) / 100;
// A client's standing rule (client-fee-rules.js; fees.client_name): its service rate, and the tip capped.
function withRule(fees) {
  const f = Object.assign({}, fees || {}), rule = require('./client-fee-rules.js').ruleFor(f.client_name);
  if (rule) { if (rule.service_rate != null) f.service_rate = rule.service_rate; if (rule.tip_cap != null) f.tip_cap = rule.tip_cap; }
  return f;
}
function parts(fees, capped) {
  const f = fees || {}, tipAmt = capped ? Math.min(num(f.tip_amount) ?? Infinity, f.tip_cap) : num(f.tip_amount);
  return { rate: 1 + (f.tax_exempt ? 0 : (num(f.tax_rate) ?? 0.10)) + (num(f.service_rate) ?? 0.10) + (tipAmt != null ? 0 : (num(f.tip_rate) ?? 0.05)),
    flat: (num(f.delivery_fee) ?? 25) + (tipAmt || 0) };
}
const tipOf = (pt, f) => num(f.tip_amount) ?? pt * (num(f.tip_rate) ?? 0.05);
function productBudget(total, fees) {
  const f = withRule(fees); let pt = Math.max(0, r2((total - parts(f).flat) / parts(f).rate));
  if (num(f.tip_cap) != null && tipOf(pt, f) > f.tip_cap) { const p = parts(f, true); pt = Math.max(0, r2((total - p.flat) / p.rate)); }
  return pt;   // with a capped tip the whole-percent tip is at or under the cap: the grand total stays within the budget
}
function grandTotal(productTotal, fees) {
  const f = withRule(fees), capped = num(f.tip_cap) != null && tipOf(productTotal, f) > f.tip_cap, p = parts(f, capped);
  // The capped tip is a whole percent at or under the cap (client-fee-rules.js capTip), as the PDF and the order charge it.
  if (capped) return r2(productTotal * p.rate + (num(f.delivery_fee) ?? 25) + require('./client-fee-rules.js').capTip(tipOf(productTotal, f), { tip_cap: f.tip_cap }, productTotal).tip);
  return r2(productTotal * p.rate + p.flat);
}
module.exports = { productBudget, grandTotal };
