// Standing fee rules for a client (DC, Dec 11: "if the Company Name is Foodie For All, always set the Service Charge as 8% and
// cap the tip to $50"). Applied in code wherever a fee is computed, on every channel: the PDF / estimates (generate-proposal.js
// proposalTotals by client_name), the budget math (budget-fees.js), the chat / email order summaries and the order itself
// (server.js orderFeesFor / tipFor, shopping-agent place_order by company_name / client_name). The rule beats a fee the
// customer typed: service is always the rule's rate; the tip is never above the cap (a lower tip stays).
// Matching is on the stored client / company name (case, punctuation, "&"/"and", Inc / LLC ignored) — not on wording.
const RULES = [
  { client: 'Foodie For All', service_rate: 0.08, tip_cap: 50 },
];
const norm = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
  .replace(/\b(?:inc|llc|ltd|co|corp|corporation|company)\b/g, ' ').replace(/\s+/g, ' ').trim();
function ruleFor(...names) {
  for (const n of names.flat()) { const k = norm(n); if (!k) continue; const r = RULES.find(x => norm(x.client) === k); if (r) return r; }
  return null;
}
// The tip after the cap, and whether the cap took it down. Bevvi's checkout charges a WHOLE percent of the product total
// (createCorpOrder tipPct, rounded by the backend; tipAmt is ignored — verified Dec 12, BEVVI-AI-INFO-20261212-162619 showed
// $58.23 for a $50 tip). So with the product total (base), a tip that would go over the cap is the largest whole percent at or
// under the cap (DC, Dec 12: "calculate a number that doesn't exceed $50") — $1,940.90 -> 2% = $38.82. pct = the percent to send.
function capTip(tip, rule, base) {
  const r2 = x => Math.round(x * 100) / 100;
  const t = r2(Number(tip) || 0), b = Number(base) || 0;
  if (!rule || !(rule.tip_cap >= 0)) return { tip: t, capped: false, pct: b > 0 ? Math.round(t / b * 100) : null };
  if (!(b > 0)) return t <= rule.tip_cap ? { tip: t, capped: false, pct: null } : { tip: rule.tip_cap, capped: true, pct: null };
  const whole = Math.round(t / b * 100);   // what the checkout will charge for this tip
  if (t <= rule.tip_cap && r2(b * whole / 100) <= rule.tip_cap) return { tip: t, capped: false, pct: whole };
  let pct = Math.floor(rule.tip_cap * 100 / b);
  while (pct > 0 && r2(b * pct / 100) > rule.tip_cap) pct--;
  return { tip: r2(b * pct / 100), capped: true, pct };
}
const capLabel = (rule, pct) => 'Tip (' + (pct != null ? pct + '%, ' : '') + 'capped at $' + Number(rule.tip_cap).toFixed(0) + ')';
module.exports = { RULES, ruleFor, capTip, capLabel, norm };
