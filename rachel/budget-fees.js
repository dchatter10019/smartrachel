// The product budget behind an all-in budget, at THIS conversation's fees (Dec 11, DC's email "Last Minute Request": "change the
// budget to 15 a person and change the service charge to 8% and delivery is free"). The builder always took Bevvi's defaults
// off (10% tax, 10% service, 5% tip, $25 delivery), whatever the customer had set.
//
// productBudget(total, fees) -> dollars for the drinks      grandTotal(productTotal, fees) -> the PDF's grand total
// fees = { tax_exempt, tax_rate, service_rate, tip_rate, tip_amount, delivery_fee } (state.proposalOpts), any of them, or nothing
const num = v => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null);
const r2 = x => Math.round(x * 100) / 100;
function parts(fees) {
  const f = fees || {}, tipAmt = num(f.tip_amount);
  return { rate: 1 + (f.tax_exempt ? 0 : (num(f.tax_rate) ?? 0.10)) + (num(f.service_rate) ?? 0.10) + (tipAmt != null ? 0 : (num(f.tip_rate) ?? 0.05)),
    flat: (num(f.delivery_fee) ?? 25) + (tipAmt || 0) };
}
function productBudget(total, fees) { const p = parts(fees); return Math.max(0, r2((total - p.flat) / p.rate)); }
function grandTotal(productTotal, fees) { const p = parts(fees); return r2(productTotal * p.rate + p.flat); }
module.exports = { productBudget, grandTotal };
