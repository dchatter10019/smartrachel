// The reply to a shopping list (ShoppingAgent custom_list), composed in code. Real flakiness (Sep 29,
// smoke runs): the LLM wrote the whole reply, so the basket layout ("3x" vs "× 3"), whether a product
// total appeared, and what it asked about an unavailable item changed run to run — cta-sub-named got a
// size list instead of the named substitute, shopping-list lost its line items. The basket is known in
// code (state.lastLineItems), so it is rendered here; the only LLM text kept is a numbered option list
// it searched for a GENERIC item it couldn't match ("dry rosé"), which code can't write.
// A NAMED product that isn't available ("Grey Goose Vodka 3.5 L") gets a plain line, and the CTA table
// then offers the in-stock substitute (sub.offer_named) — its size list from the LLM is dropped.

// Descriptors, varietals and categories: a name made only of these is generic, not a product.
const GENERIC = new Set(('the and of de du la le a an wine wines red white rose rosé sparkling still dry sweet off light organic ' +
  'natural vineyard vineyards valley estate reserve bottle bottles pack case chardonnay cabernet sauvignon blanc pinot noir grigio ' +
  'gris merlot malbec zinfandel syrah shiraz riesling champagne prosecco cava brut vodka gin rum tequila whiskey whisky bourbon ' +
  'scotch rye mezcal liqueur beer lager ipa seltzer blanco reposado anejo añejo premium nice good cheap budget classic any some ' +
  'french italian spanish californian napa sonoma provence').split(' '));
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const brandWords = name => norm(name).replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|cl)\b/g, ' ').split(/[^a-z0-9']+/)
  .filter(w => w.length >= 3 && !/^\d+$/.test(w) && !GENERIC.has(w));
const isNamed = name => brandWords(name).length > 0;
const money = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Numbered, priced option runs in the LLM's text, each with the line that introduces it.
function pickBlocks(text) {
  const L = String(text || '').split('\n'), blocks = [];
  for (let i = 0; i < L.length; i++) {
    if (!/^\s*1[.)]\s/.test(L[i])) continue;
    let j = i; const run = [];
    while (j < L.length && /^\s*\d{1,2}[.)]\s/.test(L[j])) run.push(L[j++]);
    // A numbered list of QUESTIONS is not an options list (Oct 2 QA, email-goody-age-gate-quote: "1. Ginger beer — keep
    // the Bundaberg Diet, or swap to Fever-Tree? 2. Athletic N/A beer — keep the 24-pack at $12.59, or skip it?" was
    // kept as options, and the email quote went out without its PDF). Options are products; most lines don't ask.
    const asks = run.filter(l => /\?\s*[*_)]*\s*$/.test(l) || /\b(?:keep|skip|swap|stick with|want|would you|should i|or)\b[^$]*\?/i.test(l)).length;
    if (run.filter(l => /\$\s?\d/.test(l)).length >= 2 && asks * 2 < run.length) {
      let k = i - 1; while (k >= 0 && !L[k].trim()) k--;
      const intro = k >= 0 && !/^\s*(?:-{3,}|\d+[.)]\s)/.test(L[k]) && !/\$\s?\d/.test(L[k]) ? L[k].trim() : '';
      blocks.push({ intro, lines: run });
    }
    i = j;
  }
  return blocks;
}

// items: basket lines; unmatched: names the list couldn't match (events.unmatched); llmText: the LLM's reply.
// Returns { text, named: [...], generic: [...], blocks, log } — named unavailable first (the CTA offers for [0]).
function compose({ items, unmatched, llmText, codeNote }) {
  const q = li => li.qty || li.quantity || 1, pr = li => parseFloat(li.price) || 0;
  const lines = items.map(li => q(li) + 'x ' + li.name + ' — ' + money(pr(li)) + ' ea = ' + money(q(li) * pr(li)));
  const total = items.reduce((a, li) => a + q(li) * pr(li), 0);
  const clean = n => String(n || '').replace(/^\s*\d{1,3}\s*(?:x\s*|bottles?\s+(?:of\s+)?)?/i, '').trim();
  const un = [...new Set((unmatched || []).map(clean).filter(Boolean))];
  const named = un.filter(isNamed), generic = un.filter(n => !isNamed(n));
  // Option lists about a NAMED unavailable product (its other sizes) are dropped: the CTA names one substitute.
  // A numbered list that only repeats the basket's own lines is not options (Dec 10, DC's 1 L list on Slack: the model
  // re-listed the 6 basket bottles as "*SPIRITS* 1. ... 6." and the reply ended "Which one would you like?").
  const nmB = x => norm(String(x || '').replace(/\*/g, '')).replace(/[^a-z0-9]+/g, ' ').trim();
  const basketNames = items.map(li => nmB(String(li.name || '').replace(/\s+-\s+[\d.]+\s*(?:ml|l|oz)\b.*$/i, ''))).filter(n => n.length >= 4);
  const restates = b => b.lines.length >= 2 && b.lines.every(l => basketNames.some(n => nmB(l).includes(n)));
  const allBlocks = pickBlocks(llmText), restated = allBlocks.filter(restates);
  if (restated.length) console.log('[list-reply] dropped ' + restated.length + ' numbered list(s) that only repeat the basket lines');
  const blocks = allBlocks.filter(b => !restates(b)).filter(b => !named.some(n => { const bw = brandWords(n).slice(0, 2); const bt = ' ' + norm(b.intro + ' ' + b.lines.join(' ')).replace(/[^a-z0-9']+/g, ' ') + ' '; return bw.every(w => bt.includes(' ' + w + ' ')); }));
  let text = (lines.length ? 'Here\'s your list:\n\n' + lines.join('\n') + '\n\nProduct total: ' + money(total) : '');
  // Never a silent substitution (Sep 29, Sean's quote): every line that isn't exactly what was asked says so,
  // with the reason the builder recorded (functions.js buildPackage -> line.match).
  const inexact = items.filter(li => li.match && li.match.kind && li.match.kind !== 'exact');
  if (inexact.length) {
    text += '\n\nNot an exact match — here\'s what I\'d recommend instead:\n' + inexact.map(li =>
      '• ' + displayAsked(li.match.asked || li.label) + ' → ' + q(li) + 'x ' + li.name + (li.match.note ? ' (' + li.match.note + ')' : '')).join('\n');
  }
  for (const n of named) text += '\n\n' + n + ' isn\'t available at this store.';
  const coveredGeneric = generic.filter(g => blocks.some(b => brandWordsLoose(g).some(w => norm(b.intro + ' ' + b.lines.join(' ')).includes(w))));
  for (const g of generic.filter(x => !coveredGeneric.includes(x))) text += '\n\nI couldn\'t find a match for ' + g + ' at this store.';
  for (const b of blocks) text += '\n\n' + (b.intro ? b.intro + '\n' : '') + b.lines.join('\n');
  // The model's own question about something ELSE in the message ("To calculate how many beer cases ... could you share the
  // headcount?") is kept — the list reply dropped it (Nov 25, DC on Slack: the Beer / Seltzers bullet got no answer at all).
  const priceLine = /\$\s*\d|^\s*\d+\s*x\s/im;
  const modelQs = String(llmText || '').split(/\n{2,}/).map(x => x.trim())
    .filter(pg => /\?\s*[*_]*\s*$/.test(pg) && !priceLine.test(pg) && pg.length <= 600 && !/^I haven't done/i.test(pg)
      && !/\b(?:place the order|pdf proposal|keep these|swap any|anything else|which one would you like|which would you like from|swap|sizes?|options?|alternatives?|instead|one of (?:these|those|the)|above|substitute)\b/i.test(pg)
      && !named.concat(generic).some(n => { const bw = brandWords(n).slice(0, 2); return bw.length && bw.every(w => norm(pg).includes(w)); }))
    .slice(-2);
  // A question about a line the code's own note already covers (stock: "Hibiki ...: the store has only 2 in stock" + the
  // model's "Heads-up on the Hibiki: Only 2 bottles are in stock ... want me to find a similar ...?") is said once — the code's
  // (Dec 9, DC on Slack). Text matching of two replies, not the customer's wording.
  const noteN = norm(codeNote || '');
  if (noteN) for (let qi = modelQs.length - 1; qi >= 0; qi--) {
    const pg = norm(modelQs[qi]);
    const hit = (items || []).find(li => { const bw = brandWords(li.name).slice(0, 2); return bw.length && bw.every(w => pg.includes(w) && noteN.includes(w)); });
    if (hit) { console.log('[list-reply] the model\'s question about ' + JSON.stringify(hit.name) + ' dropped — the code\'s note already says it'); modelQs.splice(qi, 1); }
  }
  if (modelQs.length) console.log('[list-reply] the model\'s own question(s) kept: ' + JSON.stringify(modelQs.map(x => x.slice(0, 80))));
  if (blocks.length) text += '\n\n' + (blocks.length === 1 ? 'Which one would you like?' : 'Which would you like from each list?');
  else if (modelQs.length) text += '\n\n' + modelQs.join('\n\n');
  else if (inexact.length && !named.length) text += '\n\nWant me to keep these, or swap any of them?';

  // The "I haven't done this one yet" block (instructions.js, added to the model's text) is kept — the list reply replaced it
  // (Nov 25, DC on Slack: the Beer / Seltzers bullet was flagged in the log and never reached the customer).
  const notDone = (String(llmText || '').match(/\n*I haven't done (?:this one|these) yet:[\s\S]*$/) || [''])[0].trim();
  if (notDone) text += '\n\n' + notDone;
  const log = '[list-reply] composed in code: ' + items.length + ' line(s), total ' + money(total) +
    (named.length ? ', unavailable named: ' + JSON.stringify(named) : '') + (generic.length ? ', unmatched generic: ' + JSON.stringify(generic) : '') +
    (inexact.length ? ', ' + inexact.length + ' not-exact line(s) shown with reasons' : '') +
    ', ' + blocks.length + ' LLM option list(s) kept' + (allBlocks.length - restated.length > blocks.length ? ', ' + (allBlocks.length - restated.length - blocks.length) + ' dropped (sizes of a named unavailable product)' : '');
  return { text: text.trim(), named, generic, blocks, inexact, log };
}
const displayAsked = a => require('./product-match.js').displayName(a) || String(a || '');
// Words that tie a generic request to an option list ("dry rosé" -> rose); descriptors like "dry" alone don't.
function brandWordsLoose(name) {
  return norm(name).replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|cl)\b/g, ' ').split(/[^a-z0-9']+/).filter(w => w.length >= 3 && !/^(dry|sweet|off|the|and|bottle|bottles|wine|wines)$/.test(w));
}

module.exports = { compose, pickBlocks, isNamed };
