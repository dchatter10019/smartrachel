// The customer's original request vs the basket, line by line, computed in code (rule 6). Real case (Oct 2, DC's
// Goody thread): "take my original request and this proposal and see if they are the same" was answered by the LLM
// from memory — it recommended three changes, applied one, and later called its own pending list "a system error".
// The LLM now gets this table as fact and narrates it.
//
// parseRequest(text, onHand) -> [{ text, qty, units, ml, names: [..] }]  item lines (bullets / "N x ..."), on-hand lines skipped
// compare(text, items, onHand) -> { rows: [{ asked, status: ok|short|over|missing, have, line }], extra: [names] }
// render(result) -> the table text
const DT = require('./drink-type.js');
const OH = require('./on-hand.js');

const norm = s => String(s || '').toLowerCase().replace(/[‘’]/g, "'").replace(/é/g, 'e');
const GENERIC = new Set(['the', 'and', 'or', 'of', 'a', 'x', 'pack', 'packs', 'case', 'cases', 'bottle', 'bottles', 'btl', 'btls', 'can', 'cans', 'ml', 'l', 'oz', 'liter', 'litre', 'unsweetened', 'if', 'you', 'carry', 'them', 'per', 'include', 'only']);
const words = s => norm(s).replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|liter|litre)\b/g, ' ').split(/[^a-z0-9/']+/).map(w => w.replace(/^n\/a$/, 'na')).filter(w => w && !GENERIC.has(w) && !/^\d+$/.test(w) && w.length >= 2);

function sizeMl(s) {
  const m = norm(s).match(/(\d+(?:\.\d+)?)\s*(ml|l|oz|liter|litre)\b/);
  if (!m) return null;
  const v = +m[1], u = m[2];
  return u === 'ml' ? v : u === 'oz' ? v * 29.5735 : v * 1000;
}
function packOf(s) {
  const t = norm(s);
  const m = t.match(/(\d+)\s*x\s*\d+(?:\.\d+)?\s*oz/) || t.match(/(\d+)\s*-?\s*(?:pk|pack|ct)\b/) || t.match(/\b(\d+)pkc?\b/);
  return m ? +m[1] : 1;
}

// A brief's "Label: value" line is a fact, never a product (Nov 19, DC on Slack, Compass Group: "• *Customer:* Compass Group",
// "• *Headcount:* 1000 ppl.", "• *Menu:*" — Slack's bold stars hid the label from every reader, [list-reconcile] added the
// 7 field lines as mixers and the reply said "Customer:* Compass Group isn't available at this store"). A drink-type
// label keeps its value as the line ("Wine: Josh Chardonnay"); a bare drink heading ("Wine:") is skipped too.
const DRINK_LABEL = /^(?:wines?|reds?|whites?|ros[eé]s?|sparkling|bubbles|champagnes?|prosecco|beers?|ciders?|seltzers?|spirits?|liquors?|cocktails?|mixers?|non[- ]?alcoholic|na|n\/a|soft drinks?|sodas?|water|red wines?|white wines?|ros[eé] wines?|sparkling wines?|hard seltzers?|tequilas?|vodkas?|gins?|rums?|whiske?ys?|bourbons?|scotch|liqueurs?)$/i;
const BRIEF_FIELD = /^(?:customer|client|company|account|organi[sz]ation|host|event(?: name| date| time| type| length| duration)?|date|day|time|delivery(?: date| time| window| address| contact| instructions| fee| charge)?|address|location|venue|occasion|theme|head ?count|guests?(?: count)?|guest count|number of (?:guests|people)|people|attendees|pax|length(?: of (?:the )?event)?|duration|hours|drinks? per (?:person|guest|head)|budget(?: per person)?|price|per person|menu|notes?|special (?:notes|requests|instructions)|instructions|contact|on-?site contact|poc|name|phone(?: number)?|e-?mail|po(?: number)?|window|tax|tip|service(?: charge| fee)?|bartenders?|staff)$/i;
function fieldLine(part) {
  const t = String(part || '').replace(/[*_~`]/g, '').trim();
  const m = t.match(/^([A-Za-z][A-Za-z '&\/().-]{0,30}?)\s*:\s*(.*)$/);
  if (!m || /^\d/.test(m[1])) return null;
  if (DRINK_LABEL.test(m[1].trim())) return m[2].trim() ? { keep: m[2].trim() } : { skip: true };
  if (!m[2].trim() || BRIEF_FIELD.test(m[1].trim())) return { skip: true };
  return null;   // "Tito's: 3 bottles" stays a product line
}

// "*Ketel One:* 3 × 1L bottles" / "Prosecco: 5 × 750 mL bottles" / "Tito's: 3 bottles" — a product label, a colon, then the
// count (and size). Dec 3, DC on Slack: read as ONE litre of "Ketel One:* 3 × 1L bottles" (-> 2 x 750 mL for 3 L asked) and the
// Prosecco line as a product named "bottles 750mL". -> "3 x Ketel One 1L".
function labelCount(t) {
  const s = String(t || '').replace(/^[*_~`\s]+/, '');
  const m = s.match(/^([^:\d][^:]{0,60}?)\s*[*_~`]*\s*:\s*[*_~`]*\s*(\d{1,4})\s*(?:[x×]\s*)?(?:(\d+(?:\.\d+)?)\s*(ml|l|lt|ltr|liters?|litres?|oz)\b\.?\s*)?(?:btls?|bottles?|bts?|cans?)?\.?\s*[*_~`]*\s*$/i);
  if (!m || !/[a-z]/i.test(m[1])) return t;
  const fl = fieldLine(s); if (fl && fl.skip) return t;   // "Guests: 40" is a brief field, not 40 x Guests
  const size = m[3] ? m[3] + (/^l/i.test(m[4]) ? 'L' : m[4].toLowerCase() === 'oz' ? ' oz' : 'ml') : '';
  return m[2] + ' x ' + m[1].replace(/[*_~`]+/g, '').trim() + (size ? ' ' + size : '');
}

function parseRequest(text, onHand) {
  const out = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    // a bulleted line, or a quantity-led one ("5 x The Prisoner Red Blend 750 mL"). Until Oct 3 only bullets counted, so an
    // unbulleted list parsed as empty: the LLM's left-out lines were never re-added (full suite: Tito's, Lillet, Hendrick's
    // vanished from a "just beer and wine" event list without the "Left out" note naming them).
    // Slack's nested bullets are ◦ and ▪︎ (Nov 19).
    const m = raw.match(/^\s*(?:[-•*·◦▪▫‣○■□►]\ufe0e?|\d+[.)])\s+(.+?)\s*$/) || (/^\s*\d{1,3}\s*[x×]\s*[A-Za-z]/i.test(raw) ? [raw, raw.trim()] : null);
    if (!m) continue;
    const fl = fieldLine(m[1]);
    if (fl && fl.skip) continue;
    // "*Prosecco:* 5 × 750 mL bottles" = 5 x Prosecco 750ml (a drink label otherwise keeps only its value: "Wine: Josh Chardonnay")
    const lc = labelCount(m[1]);
    if (lc !== m[1]) m[1] = lc;
    else if (fl && fl.keep) m[1] = fl.keep;
    m[1] = m[1].replace(/^[*_~`]+|[*_~`]+$/g, '').trim();   // Slack bold / italics around the whole line (Nov 25)
    if (!m[1]) continue;
    for (let part of m[1].split(/\s\+\s/)) {
      if (onHand && OH.isOnHand(part, onHand)) continue;
      const alt = (part.match(/\((?:or\s+)?([^)]*)\)/i) || [])[1] || '';
      const orAlt = /^\s*or\b/i.test(((part.match(/\(([^)]*)\)/) || [])[1]) || '') ? alt.replace(/^\s*\d+\s*[x×]\s*/i, '') : '';
      part = part.replace(NOTE_PARENS, ' ');
      part = part.replace(/\([^)]*\)/g, m0 => /^\(\s*or\b/i.test(m0) ? '' : ' ' + m0.slice(1, -1) + ' ').trim();
      // "Robert Mondavi Cab Sav is good to go" = that product (Nov 11: the approval words kept it from matching its line).
      part = part.replace(/\s+(?:is|are|'s)\s+(?:good|fine|ok(?:ay)?|great|perfect)(?:\s+to\s+go)?\s*[.!]*\s*$/i, '').trim();
      // "2 btls of Woodford Reserve" / "3 bottles of Prosecco" / "6 cans of ..." are counts too (Nov 10, DC's iCapital menu
      // on Claude Code: read as 1 of "1 btl of Frangelico", which no longer matched the LLM's "Frangelico" line, so it was
      // re-added as a mixer -> Bloody Mary Mix, and "3 btls of Prosecco" added a 2nd prosecco).
      // "3 1L btls of Bourbon" = 3 one-litre bottles (Nov 25, DC on Slack: the size between the count and "btls" hid the count —
      // read as 1 L of bourbon -> 2 x 750 mL). The size is kept on the name.
      const qmS = part.match(/^\s*(\d{1,4})\s+(\d+(?:\.\d+)?\s*(?:ml|l|lt|oz))\s+(?:btls?|bts?|bottles?|cans?)\.?\s+(?:of\s+)?(?=[A-Za-z])/i);
      if (qmS) part = qmS[1] + ' x ' + part.slice(qmS[0].length) + ' ' + qmS[2].replace(/\s+/g, '');
      // "Ketel One 1 x 1L btl" / "Lalo 2 x 1L btls" = 1 / 2 one-litre bottles: a count x a bottle size AFTER the name (Dec 10, DC on
      // Slack: read as 1 L of Ketel One -> 2 x 750 mL, and "I asked for 1 L bottles" then gave 2 x 1 L). Mechanical: count + size
      // format only. ml / L only — "Modelo 24 x 12 oz" stays a pack.
      const qmA = part.match(/^(.*[A-Za-z].*?)\s+(\d{1,4})\s*[x×]\s*(\d+(?:\.\d+)?\s*(?:ml|l|lt|ltr|liters?|litres?))\b\.?\s*(?:btls?|bts?|bottles?)?\.?\s*$/i);
      if (qmA) part = qmA[2] + ' x ' + qmA[1].trim() + ' ' + qmA[3].replace(/\s+/g, '');
      const qm = part.match(/^\s*(\d+)\s*[x×]\s*/i) || part.match(/^\s*(\d{1,4})\s+(?:btls?|bts?|bottles?|cans?|units?)\.?\s+(?:of\s+)?(?=[A-Za-z])/i);
      // A trailing count too: "Tito's 750ml x 2" (Oct 15 nightly: read as 750 mL of Tito's -> 1 bottle).
      // "Whispering Angel 750ml — qty 2" / "qty: 2" / "quantity 2" too (F-0098, Oct 28 claude.ai: the count stayed in the
      // name, the 750ml was read as an amount -> 1x the 1.5 L).
      const qt = qm ? null : part.match(/(?<!\d)\s[x×]\s*(\d{1,4})\s*$/i)   // never a pack "12 x 12"
        || part.match(/(?:\s*[-–—,:]\s*|\s+)\b(?:qty|quantity)\b\.?\s*[:=]?\s*(\d{1,4})\s*$/i);
      let qty = qm ? +qm[1] : qt ? +qt[1] : null;
      let rest = qm ? part.slice(qm[0].length) : qt ? part.slice(0, qt.index).trim() : part;
      if (qt && /qty|quantity/i.test(qt[0])) console.log('[list-qty] "' + part.trim() + '" -> ' + qty + ' x ' + rest);
      const isCase = /\bcase\b/i.test(rest);
      if (qty == null) qty = 1;
      const pack = /\b(\d+)\s*-?\s*packs?\b/i.test(rest) ? +rest.match(/\b(\d+)\s*-?\s*packs?\b/i)[1] : (isCase ? 24 : 1);
      const ml = sizeMl(rest);
      out.push({ text: part.replace(/\s+/g, ' ').trim(), qty, counted: !!(qm || qt), pack, units: qty * pack, ml: ml ? ml * qty * (pack > 1 ? pack : 1) : null, names: [rest].concat(orAlt ? [orAlt] : []) });
    }
  }
  return out;
}

// a and b differ by at most one inserted, deleted or changed letter
function editDist1(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
function matchScore(name, li) {
  const w = words(name);
  if (!w.length) return 0;
  const t = ' ' + norm((li.label || '') + ' ' + (li.name || '')).replace(/[^a-z0-9/']+/g, ' ') + ' ';
  const tw = t.trim().split(' '), squashed = tw.join('');
  // The customer's spelling vs the catalog's (nightly Oct 3, Sean's list): "Budlight" = Bud Light (words run
  // together), "Michelop"/"Pumkin" = one letter off, "Ice tea" = Iced Tea. Before, those lines read as "missing",
  // were re-added as junk rows (Budlight as a mixer) and their searches pushed the reply past the QA timeout.
  const near = x => x.length >= 5 && (squashed.indexOf(x) >= 0 || tw.some(y => y.length >= 5 && editDist1(x, y))) ||
    x.length >= 3 && tw.some(y => y === x + 's' || y === x + 'd' || x === y + 's' || x === y + 'd');
  const exact = x => t.indexOf(' ' + x + ' ') >= 0 || (x === 'na' && /\bn\/a\b|\bnon[- ]?alc/.test(t));
  const hits = w.filter(x => exact(x) || near(x)).length;
  const fuzzy = w.filter(x => !exact(x) && near(x)).length;   // a near-spelling ranks below the exact word ("simple" syrup: Simply Squeeze)
  const tAsk = DT.typeOf({ name }), tLi = DT.typeOf({ name: li.name });
  if (tAsk && tLi && tAsk === tLi && hits === 0) return 0.5;          // "vodka" -> Ketel One
  return hits === w.length ? 1 + hits / 10 - fuzzy * 0.05 : hits / w.length >= 0.5 ? hits / w.length : 0;
}

function compare(text, items, onHand) {
  const req = parseRequest(text, onHand);
  // One-to-one: every (request row, basket line) score, strongest first; a line answers ONE row (Oct 2 replay:
  // "sparkling water" and "bottled water" both took the FIJI line and got two conflicting fixes). A row may take
  // several lines that tie on its best score ("1L lime juice + ..." split rows never share).
  const pairs = [];
  req.forEach((r, ri) => (items || []).forEach((li, i) => { const sc = Math.max(...r.names.map(n => matchScore(n, li))); if (sc > 0) pairs.push({ ri, i, sc }); }));
  pairs.sort((a, b) => b.sc - a.sc);
  const used = new Set(), bestOf = {}, rowsLines = req.map(() => []);
  for (const pr of pairs) {
    if (used.has(pr.i)) continue;
    if (bestOf[pr.ri] != null && pr.sc < bestOf[pr.ri] - 1e-9) continue;
    if (bestOf[pr.ri] == null) bestOf[pr.ri] = pr.sc;
    used.add(pr.i); rowsLines[pr.ri].push(pr.i);
  }
  const rows = req.map((r, ri) => {
    const best = rowsLines[ri];
    if (!best.length) return { asked: r.text, status: 'missing', have: '', line: null };
    const lis = best.map(i => items[i]);
    const have = lis.map(li => (li.qty || li.quantity || 1) + 'x ' + li.name).join(' + ');
    let hu = 0, hml = 0, mlKnown = true;
    for (const li of lis) {
      const q = li.qty || li.quantity || 1, p = packOf(li.name), s = sizeMl(li.name);
      hu += q * p; if (s) hml += q * p * s; else mlKnown = false;
    }
    // Units can only be counted when each line's pack is in its name ("4pk", "12x12 OZ") or it says it is a single
    // ("Btl", "Can"). "Nixie Sparkling Water - 12 OZ" at $7.34 is probably an 8-pack — never guessed (Oct 2).
    const packKnown = lis.every(li => packOf(li.name) > 1 || /\b(?:btl|bottle|single|can|each|ea)\b/i.test(li.name));
    let status = 'ok';
    if (!(r.ml && mlKnown && hml) && r.units > 1 && !packKnown) status = 'unclear';
    else if (r.ml && mlKnown && hml) status = hml < r.ml * 0.97 ? 'short' : hml > r.ml * 1.6 ? 'over' : 'ok';
    else status = hu < r.units ? 'short' : hu > r.units * 1.6 ? 'over' : 'ok';
    // One line, short: the quantity that covers the ask (same product, its pack/size) — a fix code can apply.
    let fix = null;
    if (status === 'short' && lis.length === 1) {
      const li = lis[0], q = li.qty || li.quantity || 1, per = (r.ml && mlKnown && hml) ? hml / q : hu / q;
      const need = r.ml && mlKnown && hml ? r.ml : r.units;
      const to = Math.ceil(need / per - 1e-9);
      if (per > 0 && to > q && to <= q * 50) fix = { name: li.name, from: q, to };
    }
    const amt = status === 'unclear' ? '' : (r.ml && mlKnown && hml) ? ' (' + (Math.round(hml / 10) / 100) + ' L vs ' + (Math.round(r.ml / 10) / 100) + ' L asked)' : ' (' + hu + ' unit(s) vs ' + r.units + ' asked)';
    return { asked: r.text, status, have: have + amt, line: lis.map(l => l.name), fix };
  });
  const extra = (items || []).filter((li, i) => !used.has(i)).map(li => (li.qty || li.quantity || 1) + 'x ' + li.name);
  return { rows, extra };
}

function render(c) {
  const tag = { ok: 'MATCHES', short: 'SHORT', over: 'MORE THAN ASKED', missing: 'NOT IN BASKET', unclear: 'PACK SIZE UNKNOWN' };
  return c.rows.map(r => '- ' + r.asked + ' -> ' + tag[r.status] + (r.have ? ': ' + r.have : '')).join('\n')
    + (c.extra.length ? '\n- In the basket but not in the original request: ' + c.extra.join(', ') : '');
}

// The customer's reply, written in code (Oct 2: the LLM, given the table as fact, still said the dropped wine was in
// the basket and San Pellegrino was 1x). -> { text, fixes }
function reply(c, onHand) {
  const tag = { ok: '✓', short: 'SHORT', over: 'more than asked', missing: 'NOT IN THE QUOTE', unclear: 'CHECK (the catalog name doesn\'t give the pack size)' };
  const fixes = c.rows.filter(r => r.fix).map(r => r.fix);
  const lines = c.rows.map(r => '- ' + r.asked + ' — ' + tag[r.status] + (r.have ? ': ' + r.have : '') + (r.fix ? ' → change to ' + r.fix.to + 'x' : ''));
  const bad = c.rows.filter(r => r.status !== 'ok');
  let t = 'Your original request vs the current quote:\n\n' + lines.join('\n');
  if (onHand && onHand.length) t += '\n\nNot ordered — you already have: ' + onHand.map(o => (o.qty ? o.qty + 'x ' : '') + o.name).join(', ') + '.';
  if (c.extra.length) t += '\n\nIn the quote but not in your original request: ' + c.extra.join(', ') + ' — keep or remove?';
  if (!bad.length && !c.extra.length) t += '\n\nEverything in your original request is covered.';
  if (fixes.length) t += '\n\nTo match your request I\'d change: ' + fixes.map(f => f.name + ' ' + f.from + 'x → ' + f.to + 'x').join('; ') + '. Reply "make the changes" and I\'ll update the quote.';
  const missing = c.rows.filter(r => r.status === 'missing');
  if (missing.length) t += '\n\nNot in the quote yet: ' + missing.map(r => r.asked).join(', ') + ' — want me to find options?';
  return { text: t, fixes };
}
const isCompareAsk = m => /\b(?:original|initial|first|earlier)\s+(?:request|order|list|ask|email)\b|\bwhat i (?:asked|requested)\b|\b(?:my|the)\s+request\b/i.test(m)
  && /\b(?:compare|same|match(?:es)?|check|differen\w*|missing|changes?|verify|line up|cover(?:s|ed)?)\b/i.test(m)
  && !/\b(?:add|remove|swap|replace)\b/i.test(m);
const isApplyAsk = m => String(m || '').trim().split(/\s+/).length <= 14
  && /\b(?:make|apply|do)\s+(?:the|these|those|both|all|all the|your)?\s*(?:changes|updates|fixes|recommendations)\b|^\s*(?:yes|yep|yeah|ok|okay|sure|please do|go ahead|do it|sounds good)\b/i.test(m)
  && !/\b(?:but|except|not|instead)\b/i.test(m);

// Notes on the customer's OWN request lines: "• <line of the original request> -> <verdict>". Real case (Oct 2, DC):
//   • 4 × 4-packs Bundaberg ginger beer (or 1 × 12-pack Fever-Tree) -> Bundaberg ginger beer or Fever-Tree not both
//   • 2 × 24-packs sparkling water -> Nixie Wtrmln Mint Sparkling Water - 12 OZ doesn;t look rith
//   • 1 case bottled water -> San Pellegrino Plastic (PET) - 500 ML doesn't look right
// -> [{ quote, answer, kind: 'not_both' | 'wrong' | 'other', rows: [request rows it quotes] }]
const NB = /\bnot both\b|\bonly one\b|\bone or the other\b|\beither\b/i;
function requestNotes(message, originalRequest, onHand) {
  const IN = require('./instructions.js');
  const req = parseRequest(originalRequest, onHand);
  const n = x => norm(x).replace(/[^a-z0-9]+/g, ' ').trim();
  const out = [];
  for (const raw of IN.joinArrowWraps(message).split('\n')) {
    const l = raw.replace(/^\s*(?:[-•*·–]|\d+[.)])\s*/, '').replace(/\*/g, '').trim();
    const a = l.indexOf('->');
    if (a < 0) continue;
    const quote = l.slice(0, a).trim(), answer = l.slice(a + 2).trim();
    const nq = n(quote);
    if (nq.length < 5 || n(originalRequest).indexOf(nq) < 0) continue;            // not a line of THEIR request
    const rows = req.filter(r => nq.indexOf(n(r.text)) >= 0 || n(r.text).indexOf(nq) >= 0);
    if (!rows.length) continue;
    const kind = NB.test(answer) ? 'not_both' : IN.VERDICT.test(answer) ? 'wrong' : 'other';
    out.push({ quote, answer, kind, rows });
  }
  return out;
}
// "A (or B) -> not both": keep A (the customer's first choice), remove the basket lines that are B and not A.
function applyNotBoth(items, note) {
  const removed = [];
  const r = note.rows.find(x => x.names.length > 1);
  if (!r) return { items, removed, why: 'the line has no "(or ...)" alternative' };
  const keep = (items || []).filter(li => {
    const isAlt = matchScore(r.names[1], li) >= 1, isMain = matchScore(r.names[0], li) >= 1;
    if (isAlt && !isMain) { removed.push((li.qty || li.quantity || 1) + 'x ' + li.name); return false; }
    return true;
  });
  return { items: keep, removed, main: r.names[0].replace(/^\s*\d+\s*[x×]\s*/i, '').replace(/^\d+-?packs?\s+/i, '').trim(), alt: r.names[1].trim() };
}

// The LLM's named_products checked against the customer's own lines, in code (rule 6). Real bugs (Oct 2, DC's Goody
// list, first build): "3L mango purée" -> {name: "Mango Puree", qty: 3} (3 bottles, 1.5 L); "1L lemon juice" ->
// "Lemon Juice 1L" -> UNAVAILABLE (size mismatch) with 375 mL on the shelf. A line with an amount and no count is an
// amount of liquid (np.volume_ml: any bottle size, buildPackage sizes the qty); a counted line keeps its count.
// -> [log lines]; namedProducts edited in place.
// A request row that is an instruction or a question, not a product line. Real (Oct 2, DC's Goody change email):
// "can we swap the ketel one for titos?", "remove the water case", "can we add back some wine?" were added as
// products — Owen's Transfusion, Dr Pepper, San Pellegrino, and "remove the water case isn't available".
const NOT_A_PRODUCT_LINE = /\?\s*$|^\s*(?:can|could|would|will|should|please|pls|remove|delete|drop|take|swap|switch|replace|change|add|include|make|keep|update|send|we|i|it|this|that|these|those|they|there|so|also|and|but|because|since|if|let'?s|ok|okay|thanks?)\b|\b(?:remove|swap|switch|replace|instead of|on hand|left\s*over|leftover|from last time)\b/i;
// Slack's italics / bold hid the instruction word (Nov 25, DC on Slack, Compass Group): "_Remove Josh Cellars Chardonnay from
// proposal_", "_Add 25 bottles of “Banshee” Cabernet_" and two prose paragraphs ("_PROSECCO — They decided to pre-pour a welcome
// drink ..._") were re-added as products at 1 each (Josh x2, Technique Cab, White Claw, Mionetto) and each searched (~130s turns).
// The test reads the line without markdown, and a sentence (16+ words, or "they / we ... have / need / decided ...") is prose.
const PROSE_LINE = /\b(?:they|we|our|their|i|you|he|she)\b[^.]*\b(?:have|has|had|need|needs|want|wants|decided|confirmed|assume|will|would|should|already)\b/i;
function notAProductLine(text) {
  const t = String(text || '').replace(/[*_~`]/g, '').replace(/^[\s"'“”]+/, '').trim();
  if (NOT_A_PRODUCT_LINE.test(t)) return true;
  if (t.split(/\s+/).filter(Boolean).length >= 16) return true;
  return PROSE_LINE.test(t);
}
// One line of the customer's own list as a named_products item for buildPackage (the customer's count, a volume as
// volume_ml, the size and pack kept in the name). Used for a list line the LLM left out and by the connector's
// rachel_proposal_from_list.
function namedFromRow(r) {
  const isVol = !r.counted && r.ml && r.pack === 1;
  let base = r.names[0].replace(/^\s*\d+\s*[x×]\s*/i, '').replace(/^\s*(?:\d+|a|one)\s+(cases?)\s+(.+)$/i, '$2 $1');   // "1 case bottled water" -> "bottled water case"
  const packM = base.match(/\b(\d+)\s*-?\s*packs?\b/i);
  base = base.replace(/\b\d+\s*-?\s*packs?\b/ig, '');
  if (isVol) base = base.replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|liters?|litres?|oz)\b/ig, '');
  base = base.replace(/\s+/g, ' ').trim();
  if (!base) return null;
  const sizeM = isVol ? null : base.match(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/i);
  let name = sizeM ? (base.replace(sizeM[0], '').replace(/\s+/g, ' ').trim() + ' ' + sizeM[0].replace(/\s+/g, '')) : base;
  if (packM) name += ' ' + packM[1] + '-pack';
  let t = DT.typeOf({ name: base });
  // A spirit word beats a colour / wine-cask word ("Bacardi Superior White Rum" read as a white wine, "Angel's Envy Bourbon
  // (Port Wine Barrel Finish)" as a port) — unless a grape is named (1000 Stories Zinfandel Bourbon barrel-aged is a wine).
  if (['red', 'white', 'rose', 'fortified'].includes(t) && /\b(?:bourbon|whiske?y|scotch|rye|vodka|tequila|mezcal|rum|gin|cognac|brandy)\b/i.test(base)
    && !/\b(?:cabernet|merlot|zinfandel|pinot|syrah|shiraz|malbec|chardonnay|sauvignon|riesling|red blend|grenache|tempranillo)\b/i.test(base)) t = 'spirit';
  // A known beer brand, or a pack of 12 oz bottles/cans that is no soda, is beer (Nov 11, DC on Claude Code: "Modelo Beer"
  // was fine but "Modelo Especial 24 x 12 OZ" / "Stella Artois 24 x 12 OZ Bottles" pasted from Rachel's own list read as
  // mixers, so the list was left to the model). Athletic / Buckler etc. are NA beers: still the beer category.
  const BEER_BRAND = /\b(?:modelo|stella|corona|heineken|pacifico|peroni|guinness|michelob|coors|miller|budweiser|bud light|blue moon|brooklyn|sam adams|samuel adams|lagunitas|sierra nevada|dos equis|tecate|asahi|sapporo|kirin|amstel|athletic|buckler|white claw|truly|high noon|allagash|goose island|yuengling|pbr|narragansett|founders|kona|kronenbourg|estrella|tsingtao)\b/i;
  const category = /\b(?:water|juice|syrup|pur[eé]e|soda|tonic|ginger beer|ginger ale|club soda|seltzer water|bitters|mixer|cola|coke|sprite)\b/i.test(base) ? 'mixer'
    : /\b(?:n\/?a|non[- ]?alc\w*)\b/i.test(base) && !BEER_BRAND.test(base) && !/\b(?:beer|lager|ipa|ale)\b/i.test(base) ? 'mixer'
    : /\b(?:liqueur|triple sec|vermouth|cointreau|amaretto|schnapps)\b/i.test(base) ? 'spirits'
    : /\b(?:beer|lager|ipa|ale|stout|seltzer|cider)\b/i.test(base) || BEER_BRAND.test(base) || (packM && /\b\d+(?:\.\d+)?\s*oz\b/i.test(base)) ? 'beer'
    : ['red', 'white', 'rose', 'sparkling', 'fortified', 'aperitif'].indexOf(t) >= 0 ? 'wine' : t ? 'spirits' : 'mixer';
  const np = { name, category, qty: r.counted ? r.qty : 1, qty_from_customer: true };
  if (isVol) np.volume_ml = Math.round(r.ml);
  return np;
}

// One entry of a product list the caller typed ("3 x Tito's 750ml", "2 cases of Stella", "Whispering Angel x 6", "4 Casamigos
// Blanco") -> a named_products item (connector rachel_proposal_from_list). No count = 1. A case of wine / spirits = 12
// bottles (case_bottles set); buildPackage's "case" rule (24 units) is for beer / water / mixers.
// A line copied from Rachel's own list / search results (Nov 11, DC on Claude Code): "2x Woodford Reserve ... - 750 ML —
// $48.94 ea = $97.88", "Bacardi Gold Rum 750 mL — $19.79", "Modelo Especial 24 x 12 OZ — $62.99/case". The prices, the
// " - " before the size and the "24 x 12 OZ" pack are read as a pack, never as words of the name or a count of 24.
// A comment / preference in brackets is not part of a product name (Dec 1, DC on Slack: "Prosecco x 24 (anything decent and
// cheap works!)" was read as 1 x "Prosecco x 24 anything decent and cheap works!" (-> 1 x a 6 x 187 mL pack) and "Four Roses
// Bourbon (standard) x 36" as a product named "... standard" ("no standard in stock" -> split into Bulleit + Jefferson's)).
// A style or size in brackets ("(Reposado)", "(1.75L)") stays.
const NOTE_PARENS = /\s*\((?=[^)]*(?:!|\b(?:this|is|are|in addition|already|also|please|instead|keep|same|as well|for|standard|regular|normal|basic|classic|usual|any|anything|whatever|cheap|cheaper|cheapest|inexpensive|affordable|budget|decent|works?|fine|ok|okay|good|nice|preferred|prefer|preferably|ideally|if possible|or similar|similar)\b))[^)]*\)/gi;
function cleanPastedLine(line0) {
  return String(line0 || '')
    .replace(/\s*[—–]\s*\$\s*[\d,]+(?:\.\d+)?(?:\s*\/\s*(?:case|pack|btl|bottle|ea|each|can))?(?:\s*(?:ea|each)\b)?(?:\s*=\s*\$\s*[\d,]+(?:\.\d+)?)?/gi, ' ')
    .replace(/\s+-\s+(?=\d+(?:\.\d+)?\s*(?:ml|l|oz|liters?)\b)/i, ' ')
    .replace(/\b(\d{1,2})\s*[x×]\s*(\d+(?:\.\d+)?)\s*(oz|ml)\b/i, '$1-pack $2 $3')
    // a note in brackets is not part of the name: "(This is in addition to the beers already there)"
    .replace(NOTE_PARENS, ' ')
    .replace(/\s+/g, ' ').trim();
}

function namedFromListLine(line0) {
  let line = cleanPastedLine(labelCount(String(line0 || '').trim().replace(/^\s*[-•·◦▪]\ufe0e?\s*/, ''))), m;
  // a count in brackets at the end: "Josh Cabernet (2 cases)" = 2 cases (was 1 case of "Josh Cabernet 2")
  line = line.replace(/^(.*[a-z].*?)\s*\((\d{1,4})\s*(cases?|btls?|bottles?|bts?|cans?)\)\s*$/i, '$1 $2 $3');
  // "24 pack of Stella" = ONE 24-pack (was 24 x "pack of Stella")
  if ((m = line.match(/^(\d{1,3})\s*-?\s*(?:pack|pk)\s+(?:of\s+)?(.+)$/i))) line = '1 x ' + m[2] + ' ' + m[1] + '-pack';
  else if ((m = line.match(/^(\d{1,4})\s+(\d+(?:\.\d+)?\s*(?:ml|l|lt|oz))\s+(?:btls?|bts?|bottles?|cans?)\.?\s+(?:of\s+)?(.+)$/i))) line = m[1] + ' x ' + m[3] + ' ' + m[2].replace(/\s+/g, '');   // "3 1L btls of Bourbon"
  else if ((m = line.match(/^(\d{1,4}|a|an|one)\s+(cases?)\s+(?:of\s+)?(.+)$/i))) line = (/^\d/.test(m[1]) ? m[1] : 1) + ' x ' + m[3] + ' case';
  else if ((m = line.match(/^(\d{1,4})\s*(?:[x×]\s*)?(?!\d|ml\b|l\b|oz\b|pk\b|pack)(.+)$/i)) && !/^\s*(?:ml|l|oz|liters?|litres?)\b/i.test(m[2])) line = m[1] + ' x ' + m[2].replace(/^\s*(?:bottles?|btls?|bts?|cans?)\.?\s+of\s+/i, '');
  else if ((m = line.match(/^(.+?)\s*[x×]\s*(\d{1,4})\s*$/i))) line = m[2] + ' x ' + m[1];
  // a trailing count (Nov 11, DC's iCapital brief): "Sancerre 5 btls" = 5 x Sancerre, "Stella 1 case" = 1 x Stella case
  else if ((m = line.match(/^(.*[a-z].*?)\s+(\d{1,4})\s*(btls?|bottles?|bts?|cans?|cases?)\.?\s*$/i))) line = m[2] + ' x ' + m[1] + (/^case/i.test(m[3]) ? ' case' : '');
  const row = parseRequest('- ' + line)[0];
  const np = row && namedFromRow(row);
  if (!np) return null;
  // An uncounted wine / spirit line with a bottle size ("Bacardi Gold Rum 750 mL") is that bottle, not an amount to cover
  // (the amount reading is for "3L mango purée" / "1L lemon juice").
  if (np.volume_ml && (np.category === 'wine' || np.category === 'spirits') && [187, 200, 375, 500, 700, 750, 1000, 1500, 1750, 3000].includes(np.volume_ml)) {
    np.name = np.name + ' ' + (np.volume_ml >= 1000 ? (np.volume_ml / 1000) + 'L' : np.volume_ml + 'ml');
    delete np.volume_ml;
  }
  if (/\bcases?\b/i.test(np.name) && (np.category === 'wine' || np.category === 'spirits' || DT.typeOf({ name: np.name }))) {
    np.name = np.name.replace(/\s*\bcases?\b/ig, '').trim(); np.qty = (np.qty || 1) * 12; np.case_bottles = true;
  }
  return np;
}

function reconcileNamed(namedProducts, text) {
  const all = parseRequest(text, OH.parseOnHand(text));
  const rows = all.filter(r => !notAProductLine(r.text));
  if (rows.length < all.length) console.log('[list-reconcile] not product lines (instructions / questions), ignored: ' + JSON.stringify(all.filter(r => !rows.includes(r)).map(r => r.text)));
  const log = [];
  if (rows.length < 3 || !Array.isArray(namedProducts)) return log;
  const covered = new Set(), claimed = new Set();   // claimed: LLM items that already answer a list line
  for (const np of namedProducts) {
    if (!np || !np.name) continue;
    let best = null, bs = 0;
    for (const r of rows) { const sc = Math.max(...r.names.map(n => matchScore(n, { name: np.name }))); if (sc > bs) { bs = sc; best = r; } }
    if (!best || bs < 1) continue;
    covered.add(best); claimed.add(np);
    if (!best.counted && best.ml && best.pack === 1) {
      const was = JSON.stringify({ name: np.name, qty: np.qty });
      np.volume_ml = Math.round(best.ml);
      np.name = String(np.name).replace(/\s*\b\d+(?:\.\d+)?\s*(?:ml|l|liters?|litres?|oz)\b/ig, '').trim();
      np.qty = 1; np.qty_from_customer = true;
      log.push(JSON.stringify(best.text) + ' is an amount (' + np.volume_ml + ' mL), not a count: ' + was + ' -> ' + JSON.stringify({ name: np.name, volume_ml: np.volume_ml }));
    } else if (best.counted && np.qty != null && +np.qty !== best.qty) {
      log.push(JSON.stringify(best.text) + ' asks for ' + best.qty + ': ' + np.name + ' qty ' + np.qty + ' -> ' + best.qty);
      np.qty = best.qty; np.qty_from_customer = true;
    }
  }
  // A line of the customer's list the LLM left out is added here — never a silent drop (Oct 2: "3L mango purée"
  // was missing from the LLM's list on one run, and nothing said so).
  const llmItems = namedProducts.slice();   // only the LLM's own items say a line is covered — never one added here
  for (const r of rows) {
    if (covered.has(r)) continue;
    // never an item that already answers another line (Oct 3: "Sun Cruiser Lemonade" was taken as the Iced Tea line)
    const part = llmItems.find(np => np && !claimed.has(np) && Math.max(...r.names.map(n => matchScore(n, { name: np.name }))) > 0.5);
    if (part) { claimed.add(part); log.push(JSON.stringify(r.text) + ' partly matches ' + JSON.stringify(part.name) + ' — taken as that line'); continue; }
    const np = namedFromRow(r);
    if (!np) continue;
    namedProducts.push(np);
    log.push(JSON.stringify(r.text) + ' was missing from the list — added ' + JSON.stringify(np));
  }
  return log;
}

module.exports = { labelCount, notAProductLine, cleanPastedLine, reconcileNamed, namedFromRow, namedFromListLine, parseRequest, matchScore, compare, render, reply, isCompareAsk, isApplyAsk, requestNotes, applyNotBoth };
