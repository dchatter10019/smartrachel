// A message that carries several instructions (bullets / lines) must have EVERY one handled.
// Real bug (Sep 29, Slack): "• Instead of Bacardi … higher end whiskey • Change the Rum count to 5
// • For tequila … Don Julio and Casa Migos" — the LLM did the swaps and silently dropped the rum
// count; DC had to say "missed the 5 bottles of rum change". The LLM is told the checklist, and code
// checks the reply: anything not handled is asked about, never dropped (rule 7).
const { spiritType } = require('./spirit-type.js');

const STOP = new Set(('the a an of for to and or with in on at it its is be as by me my our your their they them this that these those ' +
  'please pls instead replace replacing change changed count quantity qty make would like want need also then just can could should ' +
  'two three four five options option one both each all some more less number higher high end top shelf premium better nice good ' +
  'bottle bottles case cases pack packs ml oz liter litre have has get add remove swap keep use go do into from out up').split(' '));

// A sign-off or pleasantry is not an instruction. Real bug (Oct 1, Sean): the reply ended "I haven't done this one
// yet: • Thanks! Want me to go ahead?".
const PLEASANTRY = /^(?:(?:ok(?:ay)?|great|perfect|awesome|sounds good|thanks?(?:\s+(?:you|so much|again|a lot))?|thx|ty|cheers|best(?:\s+regards)?|regards|much appreciated|appreciate it|hi|hello|hey|rachel|rache)[\s,.!-]*)+(?:[a-z]+)?[\s.!]*$/i;
// "<line> -> <answer>" whose answer wraps onto the next line (no bullet, no arrow of its own) is ONE line. Real case
// (Oct 2, DC): "• 2 × 24-packs sparkling water -> Nixie Wtrmln Mint Sparkling Water - 12 OZ\ndoesn;t look rith" —
// the wrapped "doesn;t look rith" came back as "I haven't done this one yet: • doesn;t look rith".
const BULLET = /^\s*(?:[-•*·–]|\d+[.)])\s+/;
function joinArrowWraps(message) {
  const lines = String(message || '').replace(/\r/g, '').replace(/-&gt;/g, '->').split('\n');
  const out = [];
  for (const l of lines) {
    const prev = out.length ? out[out.length - 1] : null;
    if (prev != null && /->|→/.test(prev) && l.trim() && !BULLET.test(l) && !/->|→/.test(l) && !/[?.!]\s*$/.test(prev.replace(/->\s*$/, ''))) out[out.length - 1] = prev.trimEnd() + ' ' + l.trim();
    else out.push(l);
  }
  return out.join('\n');
}
// The right side is a verdict on the line, not a product to swap in ("doesn't look right", "not both", "wrong").
const VERDICT = /\b(?:doesn'?;?t|does not|don'?t|not)\s+(?:look|seem|sound)\b|\bwrong\b|\bnot both\b|\bnot right\b|\bincorrect\b|\bmissing\b/i;

function splitInstructions(message) {
  message = joinArrowWraps(message);
  // An email hard wrap ("send back and\nupdated PDF?") joins back into one line: no sentence end, next line lower-case.
  // Only a long line (>= 60 chars; Gmail wraps near 76) — short list lines ("remove the modelo") stay separate.
  const text = String(message || '').replace(/^([^\n]{59,}[a-z,])[ \t]*\r?\n(?=[ \t]*[a-z])/gm, '$1 ');
  // The line that introduces a list ("actually swap with these brands", "I need the following", "Can you swap this menu
  // with the following items") is the list's heading, not one more task (Nov 11, DC on Claude Code: "I haven't done these
  // yet: • I need the following • Bacardi Rum ..."). The list's own lines are still checked.
  const rawL = text.split(/\n+/);
  const firstB = rawL.findIndex(l => BULLET.test(l) || /^\s*\*\s+/.test(l));
  const heading = firstB > 0 ? rawL.slice(0, firstB).filter(l => l.trim()).slice(-1)[0] : null;
  const isHeading = l => heading != null && l === heading.replace(/\*/g, '').trim() && /\b(?:the following|following items?|these|below|this list|as follows|with these)\b/i.test(l);
  // Rachel's own "I haven't done these yet: • ... Want me to go ahead?" pasted back under the answer is her text, not new
  // tasks; a bare yes ("Yes Do these") is an answer (Nov 13, DC's email: "I haven't done these yet: • Yes Do these").
  const ownAt = text.search(/^\s*I haven'?t done (?:this one|these) yet\b/im);
  const text2 = ownAt > 0 ? text.slice(0, ownAt) : text;
  const lines = text2.split(/\n+/).filter(l => !/^\W*(?:yes|yeah|yep|ok(?:ay)?|sure|please do|go ahead|do (?:it|that|these|those|both))\b[\w ]{0,20}[.!]*\s*$/i.test(l)).map(l => l.replace(/^\s*(?:[-•*·–]|\d+[.)])\s*/, '').replace(/\*/g, '').trim()).filter(l => l.length >= 4 && !PLEASANTRY.test(l));
  // A heading ("Couple of changes / questions:") or a reason ("we have some leftover titos on hand so it may make sense
  // ...") is not an instruction — both came back as "I haven't done these yet" (Oct 2, DC).
  const REQ = /\b(?:add|remove|take out|drop|delete|swap|switch|replace|change|need|want|send|include|increase|reduce|bump|order|update|should be|instead)\b|\b\d+\s*(?:x|bottles?|cases?|packs?|cans?)\b|\?\s*$|^\s*\d/i;
  // A forward's header lines, a sign-off name and a bare date / delivery-window line are never tasks (Nov 27 nightly,
  // email-swap-and-remove: "I haven't done these yet: • ---- Forwarded message ---- • From: ... • Subject: ... • Sean").
  const FWD = /^-{2,}\s*(?:forwarded|original)\s+message|^(?:from|to|cc|bcc|sent|date|subject)\s*:/i;
  const lastI = lines.length - 1;
  // the order's intro sentence ("We would like to submit a new beverage order for delivery on Tuesday, November 17.")
  const INTRO = /^(?:we|i)\s+(?:would like|want|'d like)\s+to\s+(?:submit|place|put in)\b[^0-9]*\border\b/i;
  // A short label line ending in ":" ("_Liquor Order:_", "Wine:", "Beer:") is a section heading, never a task (Dec 1, DC on Slack:
  // "I haven't done this one yet: • _Liquor Order:_").
  const LABEL = /^[\s_*~`]*[A-Za-z][A-Za-z0-9 &'’\/-]{0,40}:[\s_*~`]*$/;
  // A category heading with no colon ("Beer / Wine", "Spirits & Mixers"; Dec 3, DC on Slack: "I haven't done these yet: • Beer / Wine").
  const CW = '(?:beers?|wines?|spirits?|liquors?|liqueurs?|mixers?|cocktails?|seltzers?|hard seltzers?|bubbles|sparkling|champagne|non-alcoholic|na|n/a|ready to drink|rtd)';
  const CAT_HEAD = new RegExp('^[\\s_*~`]*' + CW + '(?:\\s*(?:/|&|\\+|,|and)\\s*' + CW + ')*[\\s_*~`:]*$', 'i');
  // A line of only context sentences is not a task (Dec 3, DC's email: "Please see the request. I am over 21. The FBO is KTEB." ->
  // "I haven't done this one yet: • Please see the request. . The FBO is KTEB."): a pointer to the request ("please see / find
  // the request / below / attached"), a statement of fact ("The FBO is KTEB", "I am over 21", "We are a law firm") with no
  // request word, or an empty fragment left after the age answer was cut.
  const CTX_PTR = /^(?:please\s+)?(?:see|find|refer to|check|review|look at|attached is|below is|here is|here are)\b[^.!?]*\b(?:request|below|attached|attachment|list|order|email|thread|details|above|file|pdf|sheet)\b/i;
  const CTX_FACT = /^(?:the|our|my|i|i'm|we|we're|this|it|it's|that|he|she|they|delivery|fbo|venue|location)\b[^.!?]*\b(?:is|are|am|was|will be|'s|'re|'m)\b/i;
  const allContext = l => { const ss = String(l).split(/(?<=[.!?])\s+|\s*[.]\s*(?=[.])/).map(x => x.replace(/^[\s.!?]+|[\s.!?]+$/g, '')).filter(Boolean);
    return ss.length > 0 && ss.every(x => CTX_PTR.test(x) || (CTX_FACT.test(x) && !REQ.test(x)) || /^(?:i(?:'m| am)\s+(?:over|above)\s+21|thanks?|thank you)\b/i.test(x)); };
  const kept = lines.filter((l, i) => !allContext(l) && !FWD.test(l) && !INTRO.test(l) && !LABEL.test(l) && !CAT_HEAD.test(l) && !(i === lastI && /^[A-Z][a-z]{1,20}[.!]?$/.test(l))
    && !(/^(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)[a-z]*\.?,?\s+\d{1,2}\/\d{1,2}\b/i.test(l)
      && !l.replace(/^\S+\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/, '').toLowerCase().replace(/\d+\s*(?:am|pm)\b|\b(?:am|pm|et|est|edt|pt|pst|pdt|ct|cst|mt|to)\b/g, '').replace(/[^a-z]/g, ''))
    && !/:\s*$/.test(l) && !isHeading(l) && !(/^(?:we|i|it|this|that|because|since|as|so|they|there)\b/i.test(l) && !REQ.test(l.replace(/^(?:we|i)\s+(?:have|had)\b/i, ''))));
  return kept.length >= 2 && kept.length <= 12 ? kept : [];
}

const norm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function keywords(instr) { return [...new Set(norm(instr).split(/[^a-z0-9']+/).filter(w => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)))]; }
// Apostrophes are ignored on both sides: "6 Titos 750 ML" is the "Tito's Handmade Vodka" line it added (Dec 7, DC on Slack:
// all 3 lines in the basket, then "I haven't done this one yet: • 6 Titos 750 ML"; \btitos\b never matched "tito's").
const APOS = /['’‘`]/g;
const has = (text, w) => new RegExp('\\b' + String(w).replace(APOS, '').replace(/[.*+?^${}()|[\]\\]/g, '.?') + '\\b').test(String(text).replace(APOS, ''));

// before/after: basket line arrays. A quantity instruction ("… count to 5") counts as handled only if
// a matching line now has that quantity, or the reply names the item/type AND the number; any other
// instruction is handled when the reply or a changed line mentions one of its keywords.
const SHOW_ASK = /^\s*(?:please\s+|pls\s+|hey\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:show|list|display|read|pull up|give|tell)\s+(?:me\s+|us\s+)?(?:back\s+)?(?:(?:all|each)\s+(?:of\s+)?)?(?:these|those|the|this|them|it|my|what(?:'s|’s| is| are)?\s+(?:in|on))\b(?:\s+(?:items?|products?|lines?|list|basket|cart|order|drinks?|bottles?|file|pdf|proposal|attachment|sheet|ones?|the|this|that|it|my|for me|please))*\s*[.!?]*\s*$|^\s*what(?:'s|’s| is| are)\s+(?:in|on)\s+(?:the|this|that|my)\s+(?:file|pdf|proposal|attachment|sheet|list|basket|cart)\s*[.!?]*\s*$/i;
function unaddressed(instrs, reply, before, after) {
  const r = norm(reply);
  const key = it => norm(it.name || it.label);
  const q = it => Number(it.qty || it.quantity || 1);
  const b = new Map((before || []).map(it => [key(it), q(it)]));
  const changed = (after || []).filter(it => b.get(key(it)) !== q(it));
  // An approval of a line is not a request to do something: "12x Fort Point KSA Kolsch -> good" (Sep 30, DC) got
  // "I haven't done this one yet ... Want me to go ahead?".
  const APPROVAL = /(?:->|→|:|=|-|—|\bis\b|\bare\b)\s*(?:good|ok(?:ay)?|fine|great|perfect|keep(?: it)?|approved|looks good|that'?s (?:good|fine)|yes|👍)\s*[.!]*\s*$/i;
  // A field of an event brief ("Headcount: 15 people", "Budget: $27 per person", "Duration: 2 hours") is a fact the build
  // used, not a task (Nov 9, DC: "I haven't done this one yet: • Headcount: 15 people" under the package).
  // Contact fields too ("*Delivery Contact:* Stephani Alvarez", "*Phone:* 929-278-4626" — Nov 13, DC's email), and a
  // per-bottle price, which is applied in code (bottle-price.js: "Average price of $15").
  // A qualifier before the label ("Client Budget:", "Event Budget:") and an item-list word after it ("Menu Items:", "Drink
  // Selection:") keep it a field (Dec 3, DC's email: "• Menu Items: White wines, beer, hard seltzer for 70 people" and
  // "• Client Budget: $650" listed as "I haven't done these yet" under a question about the event length).
  const FIELD = /^\s*(?:[-•*]\s*)?(?:(?:client|customer|event|total|our|estimated|approx(?:imate)?|max(?:imum)?|overall)\s+)?(?:head ?count|guests?|guest count|number of (?:guests|people)|people|attendees|budget|duration|length|event (?:date|time|length)|date|delivery (?:time|date|address|window|contact)|address|time|location|venue|occasion|event type|client|company|(?:on-?site |delivery )?contact|phone(?: number)?|cell|mobile|tel|e-?mail|name|po(?: number)?|window|requests?|special requests?|notes?|menu|drinks?|beverages?|theme|style|preferences?|crowd|demographics?|comments?|details)(?:\s+(?:items?|selections?|list|requests?|choices?|options?))?\s*:/i;
  return instrs.filter(instr => {
    if (APPROVAL.test(String(instr))) return false;
    // A request to SEE the list ("show me these items", "list them", "what's in the pdf") is answered by the basket the reply
    // lists (Dec 4, DC on Slack: a proposal PDF + "show me these items" got the 11 lines, then "I haven't done this one yet:
    // • show me these items  Want me to go ahead?").
    if ((after || []).length && SHOW_ASK.test(String(instr))) return false;
    // A bare link line (Gmail turns a typed address into "<https://www.google.com/maps/search/...>") is not a task (Dec 3)
    if (/^\s*(?:[-•*]\s*)?<?\s*https?:\/\/\S+\s*>?\s*$/i.test(String(instr)) || /^\s*[<>]\s*$/.test(String(instr))) return false;
    // Order intent alone ("want to order", "I'd like to place the order") — the reply's order offer answers it (Nov 30).
    if (/^\s*(?:i\s+|we\s+)?(?:want|would like|'?d like|need|like|wanna|ready)\s+to\s+(?:order|buy|purchase|place\s+(?:the|an|this|my)?\s*order)(?:\s+(?:this|these|it|them|now|please))*\s*[.!]*\s*$/i.test(String(instr))) return false;
    // Slack sends "&" as "&amp;" ("Event Date &amp; Time: 12/9, 4:00 PM" was a task, Nov 25); "Date & Time" is a date field
    if (FIELD.test(String(instr).replace(/\*/g, '').replace(/&amp;/g, '&').replace(/\b(date|time)\s*(?:&|and|\/)\s*(?:date|time)\b/i, '$1'))) return false;
    // A basket line pasted back as Rachel prints it ("4x New Amsterdam Gluten Free Vodka - 750 ML — $16.67 ea = $66.68"),
    // unchanged, is what the customer is asking ABOUT, not a task (Nov 20, DC on Slack: two pasted lines + "are these the
    // ingredients for vodka lemon drop" got "I haven't done these yet: • 4x New Amsterdam ... Want me to go ahead with both?").
    { const pm = String(instr).match(/^\s*(\d+)\s*x\s+(.+?)\s+[—–-]\s*\$[\d,]+(?:\.\d+)?\s*(?:ea\b|each\b|\/)/i);
      if (pm && (before || []).some(it => key(it) && norm(pm[2]).replace(/\s+/g, ' ').trim() === key(it).replace(/\s+/g, ' ').trim() && q(it) === Number(pm[1]))) return false; }
    try { if (require('./bottle-price.js').read(instr)) return false; } catch (e) {}
    const kw = keywords(instr);
    if (!kw.length) return false;
    // A pick pasted from Rachel's options ("*Steeplejack West Coast Pilsner* — 6x 12 OZ") that is now a NEW basket line is
    // done (Nov 21, DC on Slack: three picks were swapped in and the reply still said "I haven't done these yet" — the
    // "6x" of the pack size was read as "make it 6").
    { const nameP = norm(String(instr).replace(/\s+[—–]\s.*$|\s+-\s+\$.*$/, ''));
      if (nameP.length >= 6 && (after || []).some(it => !b.has(key(it)) && key(it).indexOf(nameP.replace(/\s+/g, ' ').trim()) === 0)) return false; }
    const num = (norm(instr.replace(/\b\d{1,2}\s*x\s*\d+(?:\.\d+)?\s*(?:oz|ml|l|fl ?oz)\b/gi, ' ')).match(/\bto\s+(\d{1,3})\b|\b(\d{1,3})\s*(?:bottles?|x\b)/) || []).slice(1).find(Boolean);
    // A stand-in line answers the request it is labeled with ("15 x Nicolas Idiart Sancerre" -> 15x Cloudy Bay, shown with its
    // reason) — never "I haven't done this one yet" (Nov 30, DC on Slack).
    const asked = it => norm([it.label, it.match && it.match.asked].filter(Boolean).join(' '));
    const matches = it => kw.some(w => has(key(it), w) || (asked(it) && has(asked(it), w)) || spiritType(it.name || it.label) === w || (w === 'whisky' && spiritType(it.name) === 'whiskey'));
    // A plain list line ("Campari: 1 × 1L bottle", "24 pack of Stella") is done when the basket HAS a line for it after the turn —
    // also when that line was already there unchanged (Dec 3, DC on Slack: the same list sent again got "I haven't done these yet"
    // for every line whose basket line didn't change; a size stand-in's count differs from the asked count, 2 x 750 for 1 x 1 L).
    if (!/\b(?:remove|delete|drop|swap|switch|replace|instead|change|make|add|more|less|fewer|increase|reduce|cancel|without|no longer)\b|->|→|-&gt;/i.test(String(instr))) {
      let np = null; try { np = require('./original-compare.js').namedFromListLine(String(instr)); } catch (e) {}
      const kwN = kw.filter(w => !/\d/.test(w));
      const hit = kwN.length && np && np.name ? (after || []).filter(it => kwN.some(w => has(key(it), w) || (asked(it) && has(asked(it), w)))) : [];
      // same count, no count asked, or a stand-in shown with its reason (2 x 750 mL for "1 × 1L") — a NEW count on an unchanged
      // line stays a task ("6x New Amsterdam" with 4x in the basket)
      if (hit.length && (!num || hit.some(it => q(it) === Number(num) || (it.match && it.match.asked) || (it.label && norm(it.label) !== key(it))))) return false;
    }
    if (num) {
      if ((after || []).some(it => matches(it) && q(it) === Number(num) && b.get(key(it)) !== q(it))) return false;
      return !(kw.some(w => has(r, w)) && has(r, num));
    }
    // A swap ("X -> Y") is done when the basket changed, or asked about — a reply that only SAYS "replacing X"
    // is not done. Real bug (Oct 1, DC): "✅ Cointreau — replacing the Remy Martin 1738" with the basket untouched;
    // the mention of "cointreau" counted as handled and the proposal went out with the Remy Martin.
    if (ARROW.test(String(instr)) && !APPROVAL_TO.test((String(instr).match(ARROW) || [])[2] || '')) {
      if (changed.some(matches)) return false;
      // Already the case: B is a basket line and nothing of A is left (Oct 2 QA, arrow-swap-applied: "Remy Cointreau ->
      // Cointreau 750 ML" with Cointreau already in the basket got "I haven't done this one yet"). The Oct 1 case below
      // (basket still has the Remy Martin) is still not done — A's line is still there.
      const mA = String(instr).match(ARROW) || [];
      const kwL = keywords(mA[1] || ''), kwR = keywords(mA[2] || '');
      const bLine = kwR.length ? (after || []).find(it => kwR.every(w => has(key(it), w))) : null;
      if (bLine && !(after || []).some(it => it !== bLine && kwL.some(w => has(key(it), w)))) return false;
      // Sentence by sentence: "Cointreau is swapped in. Just let me know which Whispering Angel size …!" claims the one
      // and asks about the other (a QA reply, Oct 1).
      const sents = String(reply || '').split(/\n+|(?<=[.!?])\s+/).filter(l => kw.some(w => has(norm(l), w)));
      const claimed = sents.some(l => /\b(replac\w*|swapp?\w*|switched|updated|added|in your (?:order|basket))\b|✅|:white_check_mark:/i.test(l));
      const asks = sents.some(l => /\?|\b(which|let me know|would you like|do you want|prefer)\b/i.test(l));
      if (claimed && !asks) return true;   // said it was done, basket untouched: not done
    }
    // "can you adjust the beer menu accordingly?" — a CATEGORY to be adjusted is done only when a line of it changed (or the
    // reply asks about it), never because the reply lists beers (Nov 25, DC on Slack, Compass Group: marked handled, nothing
    // changed, nothing asked; DC had to send it again).
    if (/\b(?:adjust|recalculate|re-?calculate|re-?size|right-?size|scale|reduce|increase|lower|trim|cut back|account for)\b/i.test(String(instr))) {
      const CATW = { beer: /^(?:beers?|lagers?|ales?|ipas?|seltzers?|hard seltzers?|rtds?)$/, wine: /^(?:wines?|reds?|whites?|rose|sparkling|prosecco|champagne)$/, spirits: /^(?:spirits?|liquors?|bar)$/ };
      const catOf = it => { const c = String(it.category || '').toLowerCase(); return /beer|seltzer|rtd/.test(c) ? 'beer' : /wine|sparkling|champagne/.test(c) ? 'wine' : /spirit|liquor/.test(c) ? 'spirits' : ''; };
      const kwC = keywords(String(instr).replace(/\bwhite claw\b|\bred stripe\b|\bblue moon\b|\bwhite rascal\b/gi, ' '));   // brand words are not a category
      const cats = Object.keys(CATW).filter(c => kwC.some(w => CATW[c].test(w)));
      if (cats.length) {
        if (changed.some(it => cats.includes(catOf(it)) || matches(it))) return false;
        const gone = (before || []).filter(it => cats.includes(catOf(it)) && !(after || []).some(a => key(a) === key(it)));
        if (gone.length) return false;
        // asked about: a question in a paragraph (or a "*Beer adjustment:*" section) that names the category
        const asksC = String(reply || '').split(/\n{2,}(?=\S)(?![-•*]\s)/).some(pg => /\?/.test(pg) && kwC.some(w => CATW[cats[0]] && CATW[cats[0]].test(w) && has(norm(pg), w)))
          || /\b(?:beer|wine|spirits?)\s+adjustment\b[\s\S]{0,600}\?/i.test(String(reply || ''))
          || String(reply || '').split(/\n{2,}/).some(pg => kwC.some(w => CATW[cats[0]] && CATW[cats[0]].test(w) && has(norm(pg), w)) && /\b(?:share|send|tell me|let me know|need|what(?:'s| is)|how many|pending)\b[^.!?\n]{0,40}\b(?:guests?|guest count|head ?count|people|hours?|count)\b/i.test(pg));
        return !asksC;
      }
    }
    if (kw.some(w => has(r, w))) return false;
    return !changed.some(matches);
  });
}

// "Change the Rum count to 5": set in code when exactly one basket line fits. The type/brand words pick
// the lines (spirit-type.js); a line that another instruction in the same message replaces ("Instead of
// Bacardi …") is not a target. Real bug (Sep 29): the LLM read "Rum" as the Bacardi being swapped out
// ("stays at 5x, no change needed") while Mount Gay Black Barrel stayed at 4.
// Returns [{ instr, name, from, to }] and mutates items; several fits -> left to the LLM (logged).
function applyCountInstructions(instrs, items, log = console.log) {
  const out = [];
  const replacedWords = instrs.filter(x => /\b(instead of|replace|swap)\b/i.test(x))
    .map(x => (norm(x).match(/\b(?:instead of|replace|swap)\s+(?:the\s+)?([a-z0-9' ]+?)(?:\s+(?:with|for|to|by)\b|[,.–-]|$)/) || [])[1]).filter(Boolean)
    .flatMap(p => keywords(p));
  for (const instr of instrs) {
    const m = norm(instr).match(/\b(?:count|quantity|qty|amount|number|bottles?)?\s*(?:to|=)\s*(\d{1,3})\s*(?:bottles?)?\s*\.?$/);
    if (!m || !/\b(change|make|set|update|increase|decrease|bump|reduce)\b|\bcount\b|\bquantity\b/i.test(instr)) continue;
    const to = Number(m[1]);
    const kw = keywords(instr);
    if (!kw.length || !(to > 0)) continue;
    const fits = items.filter(it => {
      const n = norm(it.name || it.label);
      if (replacedWords.some(w => has(n, w))) return false;
      return kw.some(w => has(n, w) || spiritType(it.name || it.label) === w);
    });
    if (fits.length !== 1) { log('[instructions] count instruction ' + JSON.stringify(instr) + ' fits ' + fits.length + ' basket lines ' + JSON.stringify(fits.map(f => f.name)) + ' — left to the LLM'); continue; }
    const it = fits[0], from = Number(it.qty || it.quantity || 1);
    it.qty = to; it.quantity = to; it.qty_confirmed = true;
    out.push({ instr, name: it.name, from, to });
    log('[instructions] APPLIED in code: ' + JSON.stringify(instr) + ' -> ' + it.name + ' ' + from + ' -> ' + to + (replacedWords.length ? ' (not ' + JSON.stringify(replacedWords) + ': replaced in the same message)' : ''));
  }
  return out;
}

// "Remy Cointreau -> Cointreau 750 ML": one line per swap, the basket item on the left, what the customer wants on
// the right. Slack sends the arrow HTML-escaped ("-&gt;"). An approval ("-> good") is not a swap. -> [{ from, to, line }]
const ARROW = /^\s*(.+?)\s*(?:->|-&gt;|→|=>|=&gt;)\s*(.+?)\s*$/;
const APPROVAL_TO = /^(?:good|ok(?:ay)?|fine|great|perfect|keep(?: it)?|approved|looks good|that'?s (?:good|fine)|yes|👍)\s*[.!]*$/i;
function arrowSwaps(message) {
  return joinArrowWraps(message).split(/\n+/).map(l => l.replace(/^\s*(?:[-•*·–]|\d+[.)])\s*/, '').replace(/\*/g, '').trim())
    .map(l => { const m = l.match(ARROW); return m && !APPROVAL_TO.test(m[2]) && !VERDICT.test(m[2]) && m[1].length >= 3 && m[2].length >= 3 ? { from: m[1], to: m[2], line: l } : null; })
    .filter(Boolean);
}
// The ONE product just shown that is what the right side names: every distinctive word of it on the product
// (product-match fit), and its size when one is stated. Several fit (sizes to choose) or none -> null: the LLM asks.
function uniqueProductFor(want, shown) {
  const PM = require('./product-match.js');
  const sz = x => { const m = String(x || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|oz|liter|litre)\b/); return m ? (+m[1]) + (m[2][0] === 'l' ? 'l' : m[2]) : ''; };
  const wantSize = sz(want), wantName = want.replace(/(\d+(?:\.\d+)?)\s*(ml|l|oz|liter|litre)\b/ig, ' ');
  const seen = new Set();
  const fits = (shown || []).filter(p => {
    const k = p.product_id || p.name; if (seen.has(k)) return false; seen.add(k);
    if (PM.fit(wantName, { name: p.name }).missing.length) return false;
    return !wantSize || sz(p.size || p.sizeStr || p.name) === wantSize || sz(p.name) === wantSize;
  });
  return fits.length === 1 ? fits[0] : null;
}

module.exports = { SHOW_ASK, joinArrowWraps, VERDICT, splitInstructions, unaddressed, keywords, applyCountInstructions, arrowSwaps, uniqueProductFor };
