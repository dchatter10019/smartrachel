// Event serving mix: which drink types an event request names, and the customer's answer to "what will your guests
// drink most?" as category shares. Shared by server.js (Slack / email / WhatsApp / web chat) and rachel-mcp.js
// (rachel_build_package) so every client asks the same question and reads the answer the same way (DC, Oct 3).
const MIX_SYN = {
  wine: /\b(wines?|vino|reds?|whites?|ros[eé]|champagne|prosecco|bubbly|sparkling)\b/i,
  beer: /\b(beers?|brews?|lagers?|ipas?|seltzers?|hard seltzers?|ciders?)\b/i,
  spirits: /\b(cocktails?|mixed drinks?|liquor|spirits|hard liquor|booze|vodka|tequila|whiske?y|bourbon|rum|gin|shots?|full bar)\b/i
};
function eventDrinkCats(msg) {
  const m = String(msg || '');
  if (!/\b(\d+\s*(people|guests|persons|ppl|attendees|folks|pax)|party|event|wedding|reception|happy hour|gathering|celebration|offsite|off-site|mixer|bar package|open bar)\b/i.test(m)) return null;
  const cats = Object.keys(MIX_SYN).filter(k => MIX_SYN[k].test(m));
  if (/\bfull bar\b/i.test(m)) { for (const k of ['wine', 'beer', 'spirits']) if (!cats.includes(k)) cats.push(k); }
  return cats.length >= 2 ? cats : null;
}
// requireCue: in the ORIGINAL request the categories are just listed, so only a preference
// word ("mostly wine") counts; in the ANSWER to our question, naming a category is enough.
// "just / only beer + wine" and "no liquor" leave the other categories OUT (0%). Real case (Sep 30, DC):
// "the guests just want beer + wine, more beer than wine" was read as wine 30 / beer 50 / liquor 20.
const MIX_SRC = k => MIX_SYN[k].source.replace(/^\\b|\\b$/g, '');
function parseServingMix(msg, cats, requireCue) {
  const r = parseServingMix0(msg, cats, requireCue);
  if (!r) return r;
  const m = String(msg || '').toLowerCase();
  const none = cats.filter(k => new RegExp('\\b(?:no|without|skip(?:ping)?|minus|not any|none of the)\\s+(?:\\w+\\s+)?' + MIX_SRC(k)).test(m));
  const excl = /\b(?:just|only|nothing but|stick(?:ing)? (?:to|with)|strictly|exclusively)\b/.exec(m);
  const named = excl ? cats.filter(k => !none.includes(k) && MIX_SYN[k].test(m.slice(excl.index))) : [];
  const out = cats.filter(k => none.includes(k) || (named.length && !named.includes(k)));
  if (!out.length || out.length === cats.length) return r;
  out.forEach(k => { r.mix[k] = 0; });
  const tot = cats.reduce((a, k) => a + r.mix[k], 0);
  if (!tot) cats.filter(k => !out.includes(k)).forEach(k => { r.mix[k] = 1 / (cats.length - out.length); });
  else cats.forEach(k => { r.mix[k] = r.mix[k] / tot; });
  return { mix: r.mix, why: r.why + '; left out: ' + out.join('/'), excluded: out };
}
function parseServingMix0(msg, cats, requireCue) {
  // "60 pct wine", "60 percent wine" = "60% wine"; "60/40 wine/beer", "60-40 wine to beer" = 60% wine, 40% beer.
  // Real (Oct 4, claude.ai connector): serving_mix "60 pct wine, 40 pct beer" was read as 50/50.
  let m = String(msg || '').toLowerCase().replace(/(\d)\s*(?:pct|percent|per cent)\b/g, '$1%');
  const sp = m.match(/\b(\d{1,2})\s*[\/-]\s*(\d{1,2})\b(?:\s*split)?\s*(?:of\s+|between\s+)?([a-z]+)\s*(?:\/|-|,|and|to|vs\.?)\s*([a-z]+)/);
  if (sp && +sp[1] + +sp[2] === 100) {
    const kA = cats.find(k => MIX_SYN[k].test(sp[3])), kB = cats.find(k => MIX_SYN[k].test(sp[4]));
    if (kA && kB && kA !== kB) m = m + ' ' + sp[1] + '% ' + sp[3] + ' ' + sp[2] + '% ' + sp[4];
  }
  const out = {}; cats.forEach(k => { out[k] = 0; });
  // explicit percentages: "50% wine", "wine 50%"
  let pctFound = 0;
  for (const k of cats) {
    const src = MIX_SYN[k].source.replace(/^\\b|\\b$/g, '');
    const a = m.match(new RegExp('(\\d{1,3})\\s*%\\s*(?:of\\s+)?(?:\\w+\\s+)?' + src)) || m.match(new RegExp(src + '\\s*(?:at\\s+|:)?\\s*(\\d{1,3})\\s*%'));
    if (a) { out[k] = Number(a.slice(1).find(x => /^\d+$/.test(x || ''))); pctFound++; }   // the number group, not the drink word ("wine 70%" was NaN)
  }
  if (pctFound >= 1) { const sum = Object.values(out).reduce((x, y) => x + y, 0); const rest = cats.filter(k => !out[k]); const left = Math.max(0, 100 - sum); rest.forEach(k => { out[k] = left / rest.length; }); const tot = Object.values(out).reduce((x, y) => x + y, 0) || 1; cats.forEach(k => { out[k] = out[k] / tot; }); return { mix: out, why: 'percentages' }; }
  const cue = /\b(most|mostly|mainly|primarily|majority|more|heavier|heavy on|lean(?:ing)?|bigger preference|prefer|preference|favorite|love|big on)\b/.test(m);
  if (/\b(even|evenly|equal|equally|balanced|no preference|doesn'?t matter|don'?t care|all the same|a bit of everything|mix of everything|split it)\b/.test(m)) { cats.forEach(k => { out[k] = 1 / cats.length; }); return { mix: out, why: 'even' }; }
  if (requireCue && !cue) return null;
  // "less beer", "not much beer", "no beer" pull a category down
  const low = cats.filter(k => new RegExp('\\b(no|not much|not a lot of|less|light on|little|hardly any|few|minimal)\\s+(?:\\w+\\s+)?' + MIX_SYN[k].source.replace(/^\\b|\\b$/g, '')).test(m));
  // With a preference word, the category right after it ranks first ("some wine, but mostly
  // beer" -> beer > wine); otherwise the order they were named in.
  const cueIdx = cue ? m.search(/\b(most|mostly|mainly|primarily|majority|more|heavier|heavy on|lean(?:ing)?|bigger preference|prefer|preference|favorite|love|big on)\b/) : -1;
  const rank = k => { const i = m.search(MIX_SYN[k]); return cueIdx >= 0 ? (i >= cueIdx ? i - cueIdx : 10000 + i) : i; };
  const named = cats.filter(k => !low.includes(k) && MIX_SYN[k].test(m)).sort((a, b) => rank(a) - rank(b));
  if (!named.length && !low.length) return null;
  if (!named.length) { const others = cats.filter(k => !low.includes(k)); low.forEach(k => { out[k] = 0.1; }); others.forEach(k => { out[k] = (1 - 0.1 * low.length) / others.length; }); return { mix: out, why: 'less ' + low.join('/') }; }
  const ranked = cue || /\b(then|followed by|than|after that|next)\b|>/.test(m);
  const W3 = { 1: [0.5], 2: ranked ? [0.5, 0.3] : [0.4, 0.4], 3: ranked ? [0.5, 0.3, 0.2] : null };
  const W2 = { 1: [0.65], 2: ranked ? [0.65, 0.35] : null };
  const w = (cats.length >= 3 ? W3 : W2)[Math.min(named.length, cats.length)];
  if (!w) { cats.forEach(k => { out[k] = 1 / cats.length; }); return { mix: out, why: 'all named, no order: even' }; }
  named.forEach((k, i) => { out[k] = w[i]; });
  const restK = cats.filter(k => !named.includes(k)); const left = 1 - w.reduce((x, y) => x + y, 0);
  restK.forEach(k => { out[k] = low.includes(k) ? Math.min(0.1, left) : left / restK.length; });
  const tot = Object.values(out).reduce((x, y) => x + y, 0) || 1; cats.forEach(k => { out[k] = out[k] / tot; });
  return { mix: out, why: 'most: ' + named.join(' > ') };
}
const mixText = mx => Object.entries(mx).map(([k, v]) => (k === 'spirits' ? 'liquor/cocktails' : k) + ' ' + Math.round(v * 100) + '%').join(' / ');

// Rachel's COCKTAIL NAMES gate (prompt.md), decided in code (Oct 7): cocktails asked for with no names ("wine, beer and
// cocktails", "2 signature cocktails") are asked before any build. The LLM sometimes built a full 5-spirit bar instead,
// and the cocktails named next replaced the whole package with their ingredients (event-serving-mix, staging Oct 7).
// Names come from prompt.md 8.3, read live (one copy); a name after "cocktails:" / "like" / "such as" counts as named.
const COCKTAIL_ASK = 'Great — which cocktails would you like? Popular picks:\n1. Margarita (tequila, triple sec, lime)\n2. Moscow Mule (vodka, ginger beer, lime)\n3. Old Fashioned (bourbon, bitters)\n4. Aperol Spritz (prosecco, Aperol, soda)\n5. Espresso Martini (vodka, Kahlua, espresso)\n6. Paloma (tequila, grapefruit soda, lime)\nOr name any others you have in mind.';
function knownCocktails() {
  try {
    const p = require('fs').readFileSync(require('path').join(__dirname, 'prompt.md'), 'utf8');
    const t = p.indexOf('### 8.3'), u = p.indexOf('### 8.4');
    return p.slice(t, u).split('\n').map(l => (l.match(/^\|\s*([^|]+?)\s*\|/) || [])[1]).filter(n => n && !/^(cocktail|-+)$/i.test(n));
  } catch (e) { return []; }
}
function cocktailsUnnamed(text) {
  // The customer's own words only: an item line ("3 x Jack Daniel's & Coca-Cola Cocktail 4-Pack") is a product, not a request
  const t = String(text || '').split('\n').filter(l => !/^\s*[-•*]?\s*\d+\s*(?:x|×)\s*\S/i.test(l)).join('\n');
  // "Mixed drinks" is spirits + mixers (highballs; mixers.js), not a cocktail menu — only the word "cocktails" asks which
  // (Nov 9, DC: "Open bar to include mixed drinks, beer, & wine" got "which cocktails would you like?").
  if (!/\bcocktails?\b/i.test(t)) return false;
  if (/\b(cocktails?|mixed drinks?)\s*(?::|—|\(|-\s|like\b|such as\b|e\.g\.|including\b|namely\b)/i.test(t)) return false;
  return !knownCocktails().some(n => new RegExp('\\b' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s*&\s*/g, '\\s*(?:&|and)\\s*') + 's?\\b', 'i').test(t));
}

// How long the event is, in the customer's words (the same test rachel.js uses before an event build: never an assumed
// duration). Nov 9 (DC, Claude Code): the serving-mix question went out, then a second turn asked "How long is the event?" —
// now both are asked in one message, and an answer that carries both ("about even, 2 hours") is used as both.
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:-|to)?\s*(?:\d+(?:\.\d+)?\s*)?(?:hours?|hrs?|hr)\b|\b(?:an?|one|two|three|four|five|six|seven|eight|half)[\s-]+(?:an?\s+)?(?:hours?|hrs?|day)\b|\ball[- ](?:day|night|evening)\b|\b\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*(?:-|to|until|till|–)\s*\d{1,2}(?::\d\d)?\s*(?:am|pm)\b|\bdrinks?\s+(?:per|a|each)\s+(?:person|head|guest)/i;
// A DELIVERY window is not the event's length ("*Delivery Time:* 2-4pm" — Dec 3, DC's email: the mix question skipped
// "how long is the event?", the build had no hours and the model asked it in a second email).
const DELIVERY_RANGE = /\bdeliver(?:y|ed|ing|ies)?\b(?:(?!event|party|reception|dinner|lunch|gathering|celebration|[,;.]\s)[^\n]){0,40}?\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*(?:-|to|until|till|–)\s*\d{1,2}(?::\d\d)?\s*(?:am|pm)\b/gi;
function durationIn(text) { const m = String(text || '').replace(DELIVERY_RANGE, ' ').match(DURATION_RE); return m ? m[0] : ''; }

// A request whose drinks are already COUNTED ("2 btls of Woodford", "Sancerre 5 btls", "Stella 1 case", "Athletic 12pack",
// "3 x Tito's") is a list to price, not an event to size: never "what will your guests drink most?" (Nov 11, DC on
// Claude Code: the iCapital brief — head count + an 11-line counted menu — was asked the mix twice; "I am giving the
// quantities.. she should not be asking this question"). 3+ counted drink lines = a counted list.
const COUNT_UNIT = '(?:btls?|bottles?|bts?|cases?|cans?|packs?|\\d+\\s*-?\\s*(?:packs?|pk)|kegs?|magnums?)';
const LEAD_COUNT = new RegExp('^\\s*(?:[-•*·]\\s*)?(?:\\d{1,4}|a|an|one|two|three|four|five|six)\\s*(?:[x×]\\s*)?(?:' + COUNT_UNIT + '\\s+(?:of\\s+)?)?[a-z]', 'i');
const TRAIL_COUNT = new RegExp('[a-z].*?(?:\\s(?:\\d{1,4})\\s*' + COUNT_UNIT + '|\\s[x×]\\s*\\d{1,4}|\\s\\d{1,2}\\s*-?\\s*(?:packs?|pk))\\.?\\s*$', 'i');
const NOT_DRINK_LINE = /\b(?:people|guests|persons|ppl|attendees|pax|hours?|hrs?|minutes|budget|delivery|deliver|contact|cell|phone|address|date|time|floor|street|ave|pm|am)\b|\$|:\s*\S/i;
// A line pasted from Rachel's own list ("2x Woodford Reserve ... - 750 ML — $48.94 ea = $97.88") counts too: its prices
// are cut first (Nov 11, DC: "I meant with these" + the pasted proposal lines was asked the mix + "how long is the event?").
function countedLines(msg) {
  const clean = l => require('./original-compare.js').cleanPastedLine(l);
  // An inline list ("exactly these items: 2 x Veuve Clicquot 750 ML; 2 x Joseph Phelps ...; and 1 case of Blue Moon") counts
  // like lines (Nov 13, connector KPMG: the exact list got "what will your guests drink most?").
  const parts = [];
  for (const l of String(msg || '').split(/\n/)) {
    const semi = l.split(/;\s*/);
    if (semi.length >= 3) semi.forEach((p, i) => parts.push((i === 0 ? p.replace(/^.*:\s*(?=\d)/, '') : p).replace(/^\s*(?:and|&|plus)\s+/i, '')));
    else parts.push(l);
  }
  return parts.map(l => l.trim()).filter(l => { const c = l && clean(l); return c && !NOT_DRINK_LINE.test(c) && (LEAD_COUNT.test(c) || TRAIL_COUNT.test(c)); });
}
function isCountedList(msg) { return countedLines(msg).length >= 3; }
module.exports = { MIX_SYN, eventDrinkCats, countedLines, isCountedList, parseServingMix, mixText, cocktailsUnnamed, knownCocktails, COCKTAIL_ASK, DURATION_RE, durationIn };
