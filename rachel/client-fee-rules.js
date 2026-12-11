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
// The tip after the cap, and whether the cap took it down.
function capTip(tip, rule) {
  const t = Math.round((Number(tip) || 0) * 100) / 100;
  if (!rule || !(rule.tip_cap >= 0) || t <= rule.tip_cap) return { tip: t, capped: false };
  return { tip: rule.tip_cap, capped: true };
}
const capLabel = rule => 'Tip (capped at $' + Number(rule.tip_cap).toFixed(0) + ')';
module.exports = { RULES, ruleFor, capTip, capLabel, norm };
