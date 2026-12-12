/**
 * Bevvi Proposal Generator
 * Generates a PDF proposal from line_items
 */

const { chromium } = require('playwright');

const BEVVI_RED = '#B71C1C';
const BEVVI_DARK = '#1A1A2E';

// Real bug found tonight (from an actual generated proposal): items were landing in
// the wrong category on the PDF — Corona Extra (beer) and Cointreau Triple Sec / 
// Rittenhouse Rye (spirits) all ended up under "Other", while a lime juice mixer ended
// up under "Beer". This function was blindly trusting whatever item.category value was
// set upstream (e.g. by the LLM constructing a custom order), with zero validation —
// a single wrong category assignment anywhere upstream shows up directly on a real
// customer-facing PDF. Add a deterministic, name-based classifier as a safety net:
// checks mixer/non-alcoholic keywords FIRST (so "ginger beer" or a lime juice mixer
// doesn't get miscaught by the word "beer"), then beer/wine/spirits type keywords —
// and only overrides the upstream category when the name clearly indicates something
// different, never overriding a category that's already correct.
const CATEGORY_KEYWORDS = {
  mixer: ['juice', 'tonic', 'club soda', 'ginger ale', 'ginger beer', 'syrup', 'bitters', 'grenadine', 'sour mix', 'simple syrup'],
  beer: ['beer', 'lager', 'ale', 'ipa', 'stout', 'pilsner', 'porter', 'cider'],
  wine: ['wine', 'cabernet', 'merlot', 'chardonnay', 'pinot', 'sauvignon', 'riesling', 'malbec', 'prosecco', 'champagne', 'moscato', 'rose', 'zinfandel', 'syrah', 'shiraz'],
  spirits: ['vodka', 'gin', 'rum', 'whiskey', 'whisky', 'bourbon', 'scotch', 'rye', 'tequila', 'mezcal', 'cognac', 'brandy', 'liqueur', 'triple sec', 'vermouth', 'amaretto', 'schnapps', 'aperitivo', 'bitters',
    // brands whose names carry no spirit word (Patron Silver, Mount Gay Black Barrel landed in OTHER)
    'patron', 'don julio', 'casamigos', 'clase azul', 'espolon', 'herradura', 'jose cuervo', 'mount gay', 'bacardi', 'captain morgan', 'malibu', 'kraken', 'grey goose', 'ketel one', 'belvedere', "tito's", 'titos', 'absolut', 'ciroc', 'stolichnaya', 'hendrick', 'tanqueray', 'bombay', 'beefeater', 'aviation', 'macallan', 'glenlivet', 'glenfiddich', 'lagavulin', 'laphroaig', 'johnnie walker', 'jameson', 'bushmills', "maker's mark", 'makers mark', 'buffalo trace', 'woodford', 'bulleit', 'knob creek', 'jack daniel', 'jim beam', 'wild turkey', 'four roses', 'crown royal', 'hennessy', 'remy martin', 'courvoisier', 'cointreau', 'grand marnier', 'st germain', 'st-germain', 'kahlua', 'baileys', 'aperol', 'campari', 'jagermeister', 'fernet', 'chartreuse', 'disaronno', 'frangelico', 'sambuca', 'limoncello', 'mi campo', 'barrell craft', 'monkey 47']
};
// Keywords match WHOLE words. Real bug (Sep 30, DC's proposal): "rum" inside "ConundRUM White" filed a white wine
// under Spirits (also "gin" in Virginia, "ale" in Pale-, "rose" in Rosemount).
const kwRe = kw => new RegExp('(^|[^a-z])' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z])');
// Hard seltzers and canned ready-to-drink cocktails are their own section, before the spirit / beer words (Nov 25, DC on
// Slack: "White Claw Hard Seltzer and High Noon Sun Sips Vodka Hard Seltzer should be under Hard Seltzer or RTD" — they
// printed under Beer and Spirits ("vodka" in High Noon's name), and the model said the PDF couldn't change).
const RTD_RE = /\b(?:hard seltzer|seltzer|white claw|high noon|truly|vizzy|bud light seltzer|topo chico hard|simply spiked|cutwater|nutrl|sun sips|canned cocktail|ready[- ]to[- ]drink|rtd|hard lemonade|hard tea|twisted tea|mike'?s hard|smirnoff ice|monaco|on the rocks|loverboy|ranch rider|surfside|beatbox|happy dad)\b/;
function classifyByName(name) {
  const nameLower = (name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (RTD_RE.test(nameLower) && !/\b(?:non[- ]?alcoholic|sparkling water|mineral water)\b/.test(nameLower)) return 'hard seltzer';
  for (const cat of ['mixer', 'beer', 'wine', 'spirits']) {
    if (CATEGORY_KEYWORDS[cat].some(kw => kwRe(kw).test(nameLower))) return cat;
  }
  // Real gap found tonight: many beers are named by brand only (Corona, Modelo,
  // Heineken) with no type-word ("beer"/"lager") in the name at all, so the keyword
  // check above misses them. The "NxN Oz Bottle/Can" multi-pack format is a strong,
  // generalizable signal — virtually no wine or spirits product is packaged this way —
  // so use it as a fallback rather than needing an exhaustive brand-name list.
  if (/\d+\s*x\s*\d+\s*oz\s*(bottle|can)/i.test(nameLower)) return 'beer';
  return null;
}

const catLabel = c => c === 'hard seltzer' ? 'Hard Seltzer / RTD' : c.charAt(0).toUpperCase() + c.slice(1);
function groupByCategory(lineItems) {
  const groups = {};
  const categoryOrder = ['wine', 'spirits', 'beer', 'hard seltzer', 'soju', 'mixer', 'other'];
  const validCategories = new Set(categoryOrder);
  
  lineItems.forEach(item => {
    let cat = (item.category || '').toLowerCase().trim();
    // The catalog's own category names (Nov 10, DC on Claude Code: "Brugal 1888 - 750ML" came with category "Liquor",
    // not a PDF section, and no spirit word in its name -> filed under Other; Hendrick's / High West were only saved by
    // their name words).
    const CAT_ALIAS = { liquor: 'spirits', spirit: 'spirits', liqueur: 'spirits', liqueurs: 'spirits', 'liquor/aperitif': 'spirits', aperitif: 'spirits',
      wines: 'wine', sparkling: 'wine', 'sparkling wine': 'wine', champagne: 'wine', beers: 'beer', cider: 'beer', seltzer: 'hard seltzer', mixers: 'mixer', 'non-alcoholic': 'mixer' };
    if (CAT_ALIAS[cat]) cat = CAT_ALIAS[cat];
    else if (/^liquor\b|\bspirits?\b/.test(cat)) cat = 'spirits';
    // Only trust the upstream category if it's a real, recognized value — an empty,
    // missing, or unrecognized category always gets the name-based classifier applied.
    // Even a recognized category gets double-checked against the name, since a wrong-
    // but-technically-valid category (e.g. a beer tagged "spirits") is just as real a
    // bug as a missing one.
    const nameGuess = classifyByName(item.name || item.label || '');
    if (nameGuess && nameGuess !== cat) {
      console.log('[generate-proposal] category correction:', JSON.stringify(item.name || item.label), cat || '(none)', '->', nameGuess);
      cat = nameGuess;
    } else if (!validCategories.has(cat)) {
      console.log('[generate-proposal] category ' + JSON.stringify(item.category || '') + ' not a section, no type word in ' + JSON.stringify(item.name || item.label) + ' -> Other');
      cat = 'other';
    }
    const displayCat = catLabel(cat);
    if (!groups[displayCat]) groups[displayCat] = [];
    groups[displayCat].push(item);
  });

  // Sort by category order
  const sorted = {};
  categoryOrder.forEach(c => {
    const key = catLabel(c);
    if (groups[key]) sorted[key] = groups[key];
  });
  Object.keys(groups).forEach(k => { if (!sorted[k]) sorted[k] = groups[k]; });
  return sorted;
}

// The estimate lines. Fees the customer set (DC, Oct 13 — Sean: "tax 8.8875%, tip $50 flat, delivery $0"; the PDF kept
// 9% / 5% / $25 because only tax_rate existed and its label was rounded): tax_rate, service_rate, tip_rate or tip_amount,
// delivery_fee. Defaults: tax 10%, service 10%, tip 5%, delivery $25. Same numbers in the saved items file (totals).
const pctLabel = r => (Math.round(r * 1e6) / 1e4).toString() + '%';
function proposalTotals(proposal, items) {
  const num = v => (typeof v === 'number' && isFinite(v) ? v : (v != null && v !== '' && isFinite(parseFloat(v)) ? parseFloat(v) : null));
  const productTotal = Math.round(items.reduce((sum, p) => sum + ((p.qty || p.quantity || 1) * (parseFloat(p.price) || 0)), 0) * 100) / 100;
  const taxR = proposal.tax_exempt ? 0 : (num(proposal.tax_rate) ?? 0.10);
  const svcR0 = num(proposal.service_rate) ?? 0.10;
  const tipAmt = num(proposal.tip_amount), tipR = tipAmt != null ? null : (num(proposal.tip_rate) ?? 0.05);
  const delivery = num(proposal.delivery_fee) ?? 25.00;
  const r2 = x => Math.round(x * 100) / 100;
  // A client's standing fee rule (client-fee-rules.js, DC Dec 11): its service rate always; the tip never above its cap.
  const CR = require('./client-fee-rules.js'), rule = CR.ruleFor(proposal.client_name, proposal.company_name);
  const svcR = rule && rule.service_rate != null ? rule.service_rate : svcR0;
  let tip = tipAmt != null ? r2(tipAmt) : r2(productTotal * tipR), tipCapped = false, tipPct = null;
  if (rule) { const c = CR.capTip(tip, rule, productTotal); tip = c.tip; tipCapped = c.capped; tipPct = c.pct; if (svcR !== svcR0 || tipCapped) console.log('[client-fees] ' + rule.client + ': service ' + pctLabel(svcR) + (tipCapped ? ', tip ' + tipPct + '% = $' + tip.toFixed(2) + ' (capped at $' + rule.tip_cap + ')' : '')); }
  const tax = r2(productTotal * taxR), service = r2(productTotal * svcR);
  return { productTotal, effectiveTaxRate: taxR, tax, service, tip, delivery, grandTotal: r2(productTotal + tax + service + tip + delivery),
    taxLabel: proposal.tax_exempt ? 'Estimated tax (0%)' : 'Estimated tax (' + pctLabel(taxR) + ')',
    serviceLabel: 'Service charge (' + pctLabel(svcR) + ')', tipLabel: tipCapped ? CR.capLabel(rule, tipPct) : tipAmt != null ? 'Tip (flat)' : 'Tip (' + pctLabel(tipR) + ')' };
}

function generateHTML(proposal) {
  const { client_name, event_date, line_items, notes, tax_exempt, tax_rate, totals_only, hide_subtotals } = proposal;
  let options = []; try { options = typeof proposal.options === 'string' ? JSON.parse(proposal.options) : (proposal.options || []); } catch (e) { console.log('[proposal] options not readable — left out: ' + e.message); }
  const items = typeof line_items === 'string' ? JSON.parse(line_items) : line_items;
  const groups = groupByCategory(items);
  
  items.forEach(p => { p.qty = p.qty || p.quantity || 1; p.price = parseFloat(p.price) || 0; });
  const productTotal = items.reduce((sum, p) => sum + (p.qty * p.price), 0);
  const t = proposalTotals(proposal, items);
  const { effectiveTaxRate, tax, service, tip, delivery, grandTotal } = t;
  
  let categorySections = '';
  Object.entries(groups).forEach(([cat, products]) => {
    const catTotal = products.reduce((sum, p) => sum + (p.qty * p.price), 0);
    // A size missing from the catalog row is read from the name ("(6PKC 12 OZ)", "24 x 11 OZ", "750 ML").
    const sizeOf = p => p.size || ((String(p.name || '').match(/\b(\d+\s*x\s*\d+(?:\.\d+)?\s*oz|\d+\s*pk\w*\s*\d+(?:\.\d+)?\s*oz|\d+(?:\.\d+)?\s*(?:ml|l))\b/i) || [])[1] || '').toUpperCase();
    const rows = products.map(p => `
      <tr>
        <td>${p.name || p.label || ''}</td>
        <td>${sizeOf(p)}</td>
        <td style="text-align:center">${p.qty}</td>
        <td style="text-align:right">$${parseFloat(p.price).toFixed(2)}</td>
        <td style="text-align:right">$${(p.qty * p.price).toFixed(2)}</td>
      </tr>`).join('');
    
    // Each category is its own table inside a keep-together block, so a section that
    // doesn't fit on the current page moves WHOLE to the next page — its subtotal never
    // gets orphaned from its rows. (Previously all categories shared one <tbody>, so
    // Chromium broke rows freely and a "X Total" line could land alone on the next page.)
    categorySections += `
      <div class="cat-section">
      <table>
      <colgroup><col style="width:52%"><col style="width:13%"><col style="width:7%"><col style="width:14%"><col style="width:14%"></colgroup>
      <tbody>
      <tr class="cat-header">
        <td colspan="5">${cat.toUpperCase()}</td>
      </tr>
      <tr class="col-header">
        <td>NAME</td><td>SIZE</td><td style="text-align:center">QTY</td>
        <td style="text-align:right">UNIT PRICE</td><td style="text-align:right">TOTAL</td>
      </tr>
      ${rows}
      ${hide_subtotals ? '' : `<tr class="cat-total">
        <td colspan="4"><strong>${cat} Total</strong></td>
        <td style="text-align:right"><strong>$${catTotal.toFixed(2)}</strong></td>
      </tr>`}
      </tbody>
      </table>
      </div>`;
  });

  // Options (Oct 1, Sean: "include the various prosecco, sauv blanc, and rose options separately"): per basket line, the
  // alternatives shown, each at that line's quantity with the change to the product total. Totals stay on the basket.
  const money = n => (n < 0 ? '-' : '+') + '$' + Math.abs(n).toFixed(2);
  const optionSections = (options || []).filter(o => o && Array.isArray(o.alternatives) && o.alternatives.length).map(o => {
    const sel = o.selected, q = (sel && sel.qty) || 1;
    const rows = o.alternatives.map(a => {
      const pr = parseFloat(a.price) || 0, diff = sel ? (pr - (parseFloat(sel.price) || 0)) * q : null;
      return `
      <tr>
        <td>${a.name || ''}</td>
        <td>${String(a.size || '').toUpperCase()}</td>
        <td style="text-align:center">${q}</td>
        <td style="text-align:right">$${pr.toFixed(2)}</td>
        <td style="text-align:right">$${(pr * q).toFixed(2)}</td>
        <td style="text-align:right">${diff == null ? '' : money(diff)}</td>
      </tr>`;
    }).join('');
    return `
      <div class="cat-section">
      <table>
      <colgroup><col style="width:44%"><col style="width:11%"><col style="width:6%"><col style="width:13%"><col style="width:13%"><col style="width:13%"></colgroup>
      <tbody>
      <tr class="opt-header"><td colspan="6">${String(o.label || '').toUpperCase()}${sel ? ` <span class="opt-sel">— in this proposal: ${sel.name}, ${q} × $${(parseFloat(sel.price) || 0).toFixed(2)}</span>` : ''}</td></tr>
      <tr class="col-header">
        <td>OPTION</td><td>SIZE</td><td style="text-align:center">QTY</td>
        <td style="text-align:right">UNIT PRICE</td><td style="text-align:right">TOTAL</td><td style="text-align:right">CHANGE</td>
      </tr>
      ${rows}
      </tbody>
      </table>
      </div>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  /* Keep each category (header + rows + subtotal) together on one page. */
  .cat-section { break-inside: avoid; page-break-inside: avoid; }
  .cat-section table { width: 100%; margin-bottom: 0; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: Arial, sans-serif; font-size: 11px; color: #333; padding: 24px 28px; }
  .logo { color: ${BEVVI_RED}; font-size: 28px; font-weight: bold; margin-bottom: 20px; }
  .header-text { font-size: 12px; margin-bottom: 12px; color: #444; }
  .invoice-meta { display: flex; gap: 40px; margin-bottom: 14px; border-top: 1px solid #ddd; border-bottom: 1px solid #ddd; padding: 8px 0; }
  .invoice-meta div { flex: 1; }
  .invoice-meta label { font-weight: bold; font-size: 11px; color: #666; display: block; margin-bottom: 4px; }
  .invoice-meta span { font-size: 13px; }
  h2 { font-size: 14px; margin-bottom: 8px; color: ${BEVVI_DARK}; }
  /* One column layout for every category (fixed widths), so Wine / Spirits / Beer line up. */
  table { width: 100%; border-collapse: collapse; margin-bottom: 0; table-layout: fixed; }
  .cat-section { margin-bottom: 6px; }
  tr.cat-header td { background: ${BEVVI_RED}; color: white; font-weight: bold; font-size: 10.5px; padding: 4px 8px; letter-spacing: .5px; }
  tr.col-header td { background: #f5f5f5; font-size: 9px; font-weight: bold; color: #555; padding: 3px 8px; border-bottom: 1px solid #ddd; }
  tbody tr td { padding: 4px 8px; border-bottom: 1px solid #eee; font-size: 11px; overflow-wrap: anywhere; }
  tbody tr:hover td { background: #fafafa; }
  tr.cat-total td { padding: 4px 8px; border-top: 1px solid #ddd; background: #f9f9f9; }
  .grand-total { margin-top: 10px; background: ${BEVVI_RED}; color: white; padding: 10px 16px; display: flex; justify-content: space-between; align-items: center; border-radius: 4px; }
  .grand-total .label { font-size: 13px; font-weight: bold; }
  .grand-total .amount { font-size: 18px; font-weight: bold; }
  .footer { margin-top: 8px; font-size: 9.5px; color: #888; font-style: italic; }
  .notes { margin-top: 8px; padding: 6px 10px; background: #fff8e1; border-left: 3px solid #ffc107; font-size: 10.5px; }
  tr.opt-header td { background: #f1e4e5; color: ${BEVVI_DARK}; font-weight: bold; font-size: 10.5px; padding: 4px 8px; letter-spacing: .5px; }
  .opt-sel { font-weight: normal; letter-spacing: 0; text-transform: none; color: #555; }
  .opt-note { font-size: 10px; color: #666; margin: 2px 0 6px; }
  .totals { margin-top: 8px; padding: 6px 14px; background: #f9f9f9; border: 1px solid #eee; border-radius: 4px; font-size: 11.5px; }
  .totals div { display: flex; justify-content: space-between; padding: 2px 0; }
</style>
</head>
<body>
  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMgAAADICAYAAACtWK6eAAAACXBIWXMAAAsTAAALEwEAmpwYAAAF8WlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4gPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iQWRvYmUgWE1QIENvcmUgNS42LWMxNDAgNzkuMTYwNDUxLCAyMDE3LzA1LzA2LTAxOjA4OjIxICAgICAgICAiPiA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPiA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIiB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iIHhtbG5zOmRjPSJodHRwOi8vcHVybC5vcmcvZGMvZWxlbWVudHMvMS4xLyIgeG1sbnM6cGhvdG9zaG9wPSJodHRwOi8vbnMuYWRvYmUuY29tL3Bob3Rvc2hvcC8xLjAvIiB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyIgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIgeG1wOkNyZWF0b3JUb29sPSJBZG9iZSBQaG90b3Nob3AgQ0MgKE1hY2ludG9zaCkiIHhtcDpDcmVhdGVEYXRlPSIyMDE5LTA0LTE3VDE1OjQ4OjExKzA1OjMwIiB4bXA6TW9kaWZ5RGF0ZT0iMjAxOS0wNC0xN1QxNzowMDo1NSswNTozMCIgeG1wOk1ldGFkYXRhRGF0ZT0iMjAxOS0wNC0xN1QxNzowMDo1NSswNTozMCIgZGM6Zm9ybWF0PSJpbWFnZS9wbmciIHBob3Rvc2hvcDpDb2xvck1vZGU9IjMiIHBob3Rvc2hvcDpJQ0NQcm9maWxlPSJzUkdCIElFQzYxOTY2LTIuMSIgeG1wTU06SW5zdGFuY2VJRD0ieG1wLmlpZDpjMjkxOTFjMS1hZTZmLTRiMzYtOTBlNS1jMDJiM2ZmNjEwYmMiIHhtcE1NOkRvY3VtZW50SUQ9ImFkb2JlOmRvY2lkOnBob3Rvc2hvcDplOTU1Y2E4Ny03MTQyLTIxNDMtODQ5YS00YmVhOTZmZTAxYTQiIHhtcE1NOk9yaWdpbmFsRG9jdW1lbnRJRD0ieG1wLmRpZDpmZDUyOWQ4Mi1kMmFhLTQ4N2QtODE4Mi1kZDk2ZjQ4ZTQxNTkiPiA8eG1wTU06SGlzdG9yeT4gPHJkZjpTZXE+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJjcmVhdGVkIiBzdEV2dDppbnN0YW5jZUlEPSJ4bXAuaWlkOmZkNTI5ZDgyLWQyYWEtNDg3ZC04MTgyLWRkOTZmNDhlNDE1OSIgc3RFdnQ6d2hlbj0iMjAxOS0wNC0xN1QxNTo0ODoxMSswNTozMCIgc3RFdnQ6c29mdHdhcmVBZ2VudD0iQWRvYmUgUGhvdG9zaG9wIENDIChNYWNpbnRvc2gpIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJzYXZlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDpjMjkxOTFjMS1hZTZmLTRiMzYtOTBlNS1jMDJiM2ZmNjEwYmMiIHN0RXZ0OndoZW49IjIwMTktMDQtMTdUMTc6MDA6NTUrMDU6MzAiIHN0RXZ0OnNvZnR3YXJlQWdlbnQ9IkFkb2JlIFBob3Rvc2hvcCBDQyAoTWFjaW50b3NoKSIgc3RFdnQ6Y2hhbmdlZD0iLyIvPiA8L3JkZjpTZXE+IDwveG1wTU06SGlzdG9yeT4gPC9yZGY6RGVzY3JpcHRpb24+IDwvcmRmOlJERj4gPC94OnhtcG1ldGE+IDw/eHBhY2tldCBlbmQ9InIiPz4DVUIdAAAeNElEQVR4nO2deZhU1bnu33dVdTdDo4gQHIlxAtm7ioY2GOd2eK5X1KBCVxfGIcfkxMxmvuY6XDRmODEnx1zjkGhyMmlXF+IQjYaTHCEOQZEW6KpiEJyTKIKigNLd1Xt95w/AtNh0d1WtXbWKXr/n8bG6au93fd2st9Za314DRQQOh6NvVKUDcDhsxhnE4egHZxCHox+cQRyOfnAGcTj6wRnE4egHZxCHox+cQRyOfnAGcTj6wRnE4egHZxCHox+cQRyOfnAGcTj6IVrpAPqC5Huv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" style="height:34px;margin-bottom:10px;" alt="Bevvi">
  <div class="header-text">
    <strong>Dear Valued Client,</strong><br>
    Please find below a Bevvi menu curated for your upcoming event. This proposal reflects beverage selections and quantities for your review.
  </div>
  <div class="invoice-meta">
    <div><label>Invoice From:</label><span>Bevvi</span></div>
    <div><label>Billed To:</label><span>${client_name || '—'}</span></div>
    <div><label>Event Date(s):</label><span>${event_date || '—'}</span></div>
  </div>
  <h2>Beverage Selection</h2>
  ${categorySections}
  ${optionSections ? `<h2 style="margin-top:10px">Options</h2>
  <div class="opt-note">Alternatives to the selections above. The totals below are for the selections; CHANGE is how each option would change the product total.</div>
  ${optionSections}` : ''}
  ${notes ? `<div class="notes">${notes}</div>` : ''}
  ${totals_only ? '' : `<div class="totals">
    <div><span>Product total</span><span>$${productTotal.toFixed(2)}</span></div>
    <div><span>${t.taxLabel}</span><span>$${tax.toFixed(2)}</span></div>
    <div><span>${t.serviceLabel}</span><span>$${service.toFixed(2)}</span></div>
    <div><span>${t.tipLabel}</span><span>$${tip.toFixed(2)}</span></div>
    <div><span>Delivery</span><span>$${delivery.toFixed(2)}</span></div>
  </div>`}
  <div class="grand-total">
    <span class="label">ESTIMATED GRAND TOTAL</span>
    <span class="amount">$${grandTotal.toFixed(2)}</span>
  </div>
  <div style="font-size:10px;color:#888;margin-top:6px">${totals_only ? 'Total is an estimate inclusive of tax, service, and delivery — actual totals may vary.' : 'Tax, service, tip, and delivery are estimates — actual totals may vary.'}</div>
  <div class="footer">This proposal is valid for 7 days. Prices may vary based on availability. Contact your Bevvi representative for questions.</div>
</body>
</html>`;
}

async function generateProposal(proposal, outputPath) {
  // Markdown / bullet marks around the client are never printed (Nov 19-25, Slack: "Billed To: * Compass Group")
  if (proposal && typeof proposal.client_name === 'string') {
    const cn = proposal.client_name.replace(/^[\s*•·_~`:\-–—]+|[\s*_~`]+$/g, '').trim();
    if (cn !== proposal.client_name) { console.log('[generate-proposal] client cleaned: ' + JSON.stringify(proposal.client_name) + ' -> ' + JSON.stringify(cn)); proposal.client_name = cn; }
  }
  const html = generateHTML(proposal);
  const browser = await chromium.launch();
  // Letter = 816 x 1056 CSS px; 20px margins leave 776 x 1016. Render at that width, measure, and scale the page down
  // to ONE page when the content is taller (DC, Sep 30: a 7-line event proposal spilled its footer onto page 2).
  // Below 0.6 the text would be too small to read: a long list keeps a second page instead.
  const page = await browser.newPage({ viewport: { width: 776, height: 100 } });   // short viewport: scrollHeight = the content
  await page.setContent(html, { waitUntil: 'networkidle' });
  const contentH = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));   /* global document */
  const scale = Math.max(0.6, Math.min(1, 1010 / contentH));
  if (scale < 1) console.log('[proposal] content ' + contentH + 'px tall — scaled ' + scale.toFixed(2) + ' to fit one page' + (1010 / contentH < 0.6 ? ' (too long: min scale, 2+ pages)' : ''));
  await page.pdf({
    path: outputPath,
    format: 'Letter',
    printBackground: true,   // the red category bars and grand-total box (white text) were dropped without it
    scale,
    margin: { top: '20px', bottom: '20px', left: '20px', right: '20px' }
  });
  await browser.close();
  console.log('[proposal] Generated:', outputPath);
  // Every PDF keeps its line items (logs/proposal-items/<pdf>.json, not web-served), so the exact quote a
  // customer holds can be loaded back into a session (/internal/session-basket from_proposal). Sep 29: the
  // Gen II quote was built by hand and had to be re-typed from the PDF text to apply the customer's edits.
  try {
    const fs = require('fs'), path = require('path');
    const dir = path.join(path.dirname(outputPath), 'proposal-items');
    fs.mkdirSync(dir, { recursive: true });
    const items = typeof proposal.line_items === 'string' ? JSON.parse(proposal.line_items) : proposal.line_items;
    let options = []; try { options = typeof proposal.options === 'string' ? JSON.parse(proposal.options) : (proposal.options || []); } catch (e) {}
    fs.writeFileSync(path.join(dir, path.basename(outputPath) + '.json'), JSON.stringify({
      pdf: path.basename(outputPath), at: new Date().toISOString(), client_name: proposal.client_name || '',
      event_date: proposal.event_date || '', notes: proposal.notes || '', line_items: items, options: options.length ? options : undefined,
      fees: { tax_exempt: !!proposal.tax_exempt, tax_rate: proposal.tax_rate, service_rate: proposal.service_rate, tip_rate: proposal.tip_rate, tip_amount: proposal.tip_amount, delivery_fee: proposal.delivery_fee },
      totals: proposal.totals_only ? undefined : proposalTotals(proposal, items) }, null, 1));
  } catch (e) { console.log('[proposal] line items NOT saved for ' + outputPath + ': ' + e.message); }
  return outputPath;
}

// CLI usage: node generate-proposal.js '<json>'
if (require.main === module) {
  const input = JSON.parse(process.argv[2] || '{}');
  const output = process.argv[3] || '/tmp/bevvi-proposal.pdf';
  generateProposal(input, output).then(() => console.log('Done:', output)).catch(console.error);
}

// Where a proposal PDF goes and the link customers get (Oct 15): served over HTTPS on our own domain
// (nginx mcp.getbevvi.com /proposals/, regex-limited to bevvi-proposal*.pdf — the directory is all of logs/), named
// bevvi-proposal-<client>-<YYYY-MM-DD>-<6 random>.pdf. The random suffix keeps links unguessable (the old
// bevvi-proposal-<epoch>.pdf names could be enumerated); the date is the event date, else today. Every writer
// (Rachel /chat + proposal guard, shopping-agent generate_proposal, the connector) uses this.
const PROPOSAL_DIR = '/home/ubuntu/logs';
const PROPOSAL_PUBLIC_BASE = (process.env.PROPOSAL_PUBLIC_BASE || 'https://mcp.getbevvi.com/proposals').replace(/\/+$/, '');
function proposalSlug(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}
function proposalDay(eventDate, now = new Date()) {
  const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const iso = String(eventDate || '').match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return iso[0];
  if (eventDate && !/\b\d{4}\b/.test(eventDate)) { try { eventDate = require('./event-date.js').normalizeEventDate(eventDate).text; } catch (e) {} }   // "Oct 6th" -> the next Oct 6
  const d = eventDate && !/^\s*none\s*$/i.test(eventDate) ? new Date(String(eventDate).replace(/(\d)(st|nd|rd|th)\b/i, '$1')) : null;
  return d && !isNaN(d) && d.getFullYear() >= 2000 ? ymd(d) : ymd(now);
}
function proposalFile({ client_name, event_date } = {}) {
  const rand = require('crypto').randomBytes(8).readBigUInt64BE().toString(36).padStart(6, '0').slice(-6);
  const filename = ['bevvi-proposal', proposalSlug(client_name), proposalDay(event_date), rand].filter(Boolean).join('-') + '.pdf';
  return { filename, path: require('path').join(PROPOSAL_DIR, filename), url: PROPOSAL_PUBLIC_BASE + '/' + filename };
}
const proposalUrl = filename => PROPOSAL_PUBLIC_BASE + '/' + filename;

module.exports = { generateProposal, proposalTotals, groupByCategory, proposalFile, proposalUrl, proposalSlug, proposalDay };
