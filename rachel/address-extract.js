// The delivery address inside a longer message (email body, first message held through the age gate).
// Real bug (Sep 29, Sean's email): "The delivery address is 100 Federal Street, Floor 6\r\nBoston, MA 02110"
// was read as "6\r\nBoston, MA 02110" — the pattern allowed no line break or unit ("Floor 6") inside an
// address, so it matched from the unit number, and Rachel replied "delivering to 6, Boston".
//
// findAddress(text) -> "100 Federal Street, Floor 6, Boston, MA 02110" | null
//   - line breaks inside the address become ", "
//   - unit parts (Floor 6, Suite 200, Apt 4B, #12) are kept
//   - never spans a sentence break ("I am 21 years old. The delivery address is 100 ...")
//   - a match right after "address is" / "deliver to" wins over an earlier one

const CUE = /\b(?:delivery address|address|deliver(?:ed|y)?\s+(?:to|at)|ship(?:ped)?\s+to|send (?:it )?to)\b(?:\s+is)?\s*:?\s*$/i;

// A mail client's hard wrap inside the street: "Deliver to 100\nFederal Street" / "100 Federal\nStreet". Joined
// with a space, not ", ". Real bug (Oct 1, nightly QA email): Gmail wrapped the line after "100", the address
// became "100, Federal Street, ..." and wasn't found — Rachel asked for an address the email already gave.
// A unit number at a line end ("Floor 6\nBoston", "#6\nBoston") is a real break and stays ", ".
const UNIT_WORD = /\b(?:floor|fl|suite|ste|apartment|apt|unit|room|rm|building|bldg|no|kitchen|level|lvl|space|tower|wing|hall|dock|door|gate|bay|studio|office|penthouse|ph)\.?\s*$/i;
const STREET_SUFFIX = /^(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|place|pl|court|ct|way|square|sq|parkway|pkwy|terrace|highway|hwy)\b/i;
function unwrap(t) {
  const lines = t.split('\n');
  let out = lines[0];
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1].trimEnd(), next = lines[i].trimStart();
    const streetNo = /(?:^|[^\w#])\d{1,6}$/.test(prev) && !UNIT_WORD.test(prev.replace(/\d+$/, '')) && /^[A-Z][a-z]/.test(next);
    const suffix = /\b\d{1,6}\s+[A-Za-z][A-Za-z' ]*$/.test(prev) && STREET_SUFFIX.test(next);
    out = (streetNo || suffix) ? out.trimEnd() + ' ' + next : out + '\n' + lines[i];
  }
  return out;
}

// Slack formatting read as plain text (Dec 1, DC on Slack): Slack links an address it recognises ("<https://www.google.com/maps/
// search/700+NW+1...|700 NW 1>st ave, suite 1400, Miami, FL, 33136") — cleanTyped removed the whole link, the street was lost and
// Rachel asked for it; an italic address ("_380 W 33rd St, New York, NY_") was never geocoded (the underscore is a word
// character, so the house number didn't start a word) and Rachel asked again twice. A labelled link = its label; italic / bold /
// strike markers around words go; &amp; &lt; &gt; are decoded. Underscores inside a word (john_doe@x.com) are kept.
function slackPlain(text) {
  return String(text || '')
    .replace(/<((?:https?|mailto|tel):[^|>\s]*)\|([^>]*)>/gi, '$2')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/(^|[\s(\[])[_*~]+(?=[^\s_*~])/gm, '$1')
    .replace(/([^\s_*~])[_*~]+(?=$|[\s,.;:!?)\]])/gm, '$1');
}

// An email's address block as Gmail / Outlook send it (Nov 13, DC forwarding Eterra Kitchen):
//   "*Delivery Address:*\nHI USA NYC Hostel – Penthouse\n891 Amsterdam Ave\n<https://www.google.com/maps/...>\nNew York, NY"
//   -> stored as "*Delivery Address:891 Amsterdam Ave, New York, NY 10025";
//   "1580 Park Avenue\n<https://www.google.com/maps/...>\nKitchen 3\nNew York, NY 10029" -> "3 New York, NY 10029" (the link
//   broke the street off). Links, bold markers and a "Delivery Address:" label are removed first; at the address step the
//   lines before the street line (a venue name) are dropped too (cleanTyped(text, {fromStreet: true})).
function cleanTyped(text, opts) {
  let t = slackPlain(text).replace(/\r/g, '')
    .replace(/^[ \t]*<\s*(?:https?:\/\/|mailto:)[^>]*>[ \t]*(?:\n|$)/gim, '')   // a link alone on its line goes with its line
    .replace(/<\s*(?:https?:\/\/|mailto:)[^>]*>/gi, '').replace(/\[([^\]]*)\]\((?:https?:\/\/|mailto:)[^)]*\)/gi, '$1')
    .replace(/[*_]{1,2}([^*_\n]*?)[*_]{1,2}/g, '$1').replace(/^[ \t]*[*_]+[ \t]*$/gm, '').replace(/[*]/g, '')
    .replace(/^[ \t]*(?:delivery|shipping|venue|event)?\s*address\s*:[ \t]*/gim, '')
    .replace(/^[ \t]+|[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  if (opts && opts.fromStreet) {
    const lines = t.split('\n'), i = lines.findIndex(l => /^\d{1,6}[a-z]?\s+[A-Za-z]/.test(l.trim()));
    if (i > 0 && lines.slice(0, i).every(l => !/\d{5}/.test(l))) t = lines.slice(i).join('\n');
  }
  return t;
}

function findAddress(text) {
  // Lines joined with ", " — but a blank line (paragraph break) stays a hard stop.
  const t = unwrap(cleanTyped(text)).replace(/\n\s*\n/g, ' ¶ ').replace(/\s*\n\s*/g, ', ').replace(/,\s*,/g, ',');
  const RE = /\b(\d{1,6}\s+[A-Za-z0-9'#\- ]{2,60}?(?:\.(?=[A-Za-z,\s])(?![\s][A-Z][a-z]+\s+[a-z]))?(?:,\s*[A-Za-z0-9.'#\- ]{1,40}?){1,4},?\s+\d{5}(?:-\d{4})?)\b/g;
  const found = [];
  let m;
  while ((m = RE.exec(t))) {
    // "Send 2 cases of Stella to 425 W 53rd St, ..." — the street starts after the last "to/at <number>", not at the "2".
    // Also "to address <number>" / "address: <number>" (Oct 15 nightly: "delivery date is 12/5 to address 1460 Broadway"
    // was saved as "5 to address 1460 Broadway, ...").
    let a = m[1].replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim().replace(/^.*\b(?:(?:to|at)(?:\s+(?:the\s+)?(?:delivery\s+)?(?:address|location|venue))?|address(?:\s+is)?)\s*:?\s+(?=\d{1,6}\s+[A-Za-z])/i, '');
    // Order count lines in front of the street are never the address ("Stella 1 case\nCorona 1 case\nDelivery address: 425 W
    // 53rd St ..." read as "1 case, Corona 1 case, 425 W 53rd St, ..." -> the replayed request lost the Corona; Nov 27 nightly,
    // kept-proposal-resumed): leading comma parts are dropped while they are a count or have no street number.
    { const QTYP = /^\d{1,6}\s+(?:x\b|cases?\b|btls?\b|bottles?\b|cans?\b|packs?\b|pk\b|ct\b)/i;
      const parts = a.split(', '); let k = 0;
      while (k < parts.length - 2 && (QTYP.test(parts[k]) || !/^\d{1,6}[a-z]?\s+[A-Za-z]/i.test(parts[k]))) k++;
      if (k && /^\d{1,6}[a-z]?\s+[A-Za-z]/i.test(parts[k])) a = parts.slice(k).join(', '); }
    // A sentence break inside = two sentences, not an address: retry from the next word.
    if (/[.!?]\s+[A-Z]/.test(a) || /¶/.test(a)) { RE.lastIndex = m.index + 1; continue; }
    found.push({ a, cue: CUE.test(t.slice(Math.max(0, m.index - 40), m.index)) });
  }
  if (!found.length) {
    // No commas at all: "375 Revere St Revere MA 02151" — a street that ends in a street word, then the city, the state
    // code and the zip. Real (Oct 5, DC): it went to the LLM, which rebuilt the basket for 02151 but never changed the
    // address — proposals and the order still said 332 Pine St, SF.
    const SFX = '(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Pl|Place|Ct|Court|Pkwy|Parkway|Ter|Terrace|Sq|Square|Hwy|Highway|Cir|Circle|Plaza|Row|Wharf|Pier)';
    // A unit between the street and the city is kept (F-0362, Dec 3, DC's "Request for a Quote" email: "192 Mercer Street
    // Floor 6 New York NY 10012" was found only by the fact reader's model). Never a 5-digit unit (FL 32216 = Florida + zip).
    const UNITC = '(?:[Ff]loor|FLOOR|[Ff]l\\.?|[Ss]uite|SUITE|[Ss]te\\.?|STE|[Aa]pt\\.?|APT|[Aa]partment|[Uu]nit|UNIT|[Rr]oom|[Rr]m\\.?|#)\\s*#?\\s*(?!\\d{5}\\b)[A-Za-z0-9-]{1,6}|\\d{1,3}(?:st|nd|rd|th)\\s+[Ff]loor';
    const m2 = t.match(new RegExp('\\b(\\d{1,6}\\s+(?:[A-Za-z0-9\'.-]+\\s+){0,4}?' + SFX + '\\.?)(?:,?\\s+(' + UNITC + '))?,?\\s+((?:[A-Z][A-Za-z.\'-]+\\s+){1,3}?)([A-Z]{2})\\s+(\\d{5})(?:-\\d{4})?\\b'));
    if (m2) {
      if (m2[2]) console.log('[addr] comma-less address with a unit read in code: ' + JSON.stringify(m2[0]));
      return m2[1].trim() + ', ' + (m2[2] ? m2[2].trim() + ', ' : '') + m2[3].trim() + ', ' + m2[4] + ' ' + m2[5];
    }
    return null;
  }
  return (found.find(f => f.cue) || found[0]).a;
}

// An address with no zip, only after a cue ("to address 1460 Broadway, New York, NY") -> "1460 Broadway, New York, NY"
// (street, city, 2-letter state). The caller geocodes it for the zip. Real (Oct 13, Sean's email quote): findAddress
// needs a zip, so the session kept its Boston address and the NYC quote's PDF said "Delivery: 100 Federal Street, Boston".
function findAddressNoZip(text) {
  const t = unwrap(cleanTyped(text)).replace(/\n\s*\n/g, ' ¶ ').replace(/\s*\n\s*/g, ', ');
  const CUE_NZ = /\b(?:delivery address|address|deliver(?:ed|y)?\s+(?:to|at)|ship(?:ped)?\s+to|send (?:it )?to)\b(?:\s+is)?\s*:?\s*/gi;
  let m;
  while ((m = CUE_NZ.exec(t))) {
    const a = t.slice(m.index + m[0].length).match(/^(\d{1,6}\s+[A-Za-z0-9'.#\- ]{2,40}?(?:,\s*[A-Za-z0-9'.#\- ]{1,30}?){0,2},\s*[A-Z][A-Za-z. ]{1,30}?,?\s+[A-Z]{2})(?![A-Za-z])(?!,?\s*\d{5})/);
    if (a) return a[1].replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
  }
  return null;
}

// A message with an address AND a request ("1 Rockefeller Plaza, New York, NY 10019. Add 3 Tito's 750ml and a case of
// Stella.") -> { address, rest }: the address cut out of the original text (its line breaks kept: street start .. zip end)
// and the rest, minus a dangling "deliver to" / "address:". rest is null when nothing substantive is left (<= 8 chars).
// Used for the pre-gate message and for a message at the address step (Oct 9, connector: the whole sentence was saved as
// the address and the order was ignored).
function splitAddress(text) {
  const pi = String(text || ''), addrF = findAddress(pi);
  if (!addrF) return null;
  const st0 = pi.indexOf(addrF.split(',')[0]), zm = addrF.match(/\d{5}(?:-\d{4})?$/);
  const en0 = zm && st0 >= 0 ? pi.indexOf(zm[0], st0) : -1;
  const cut = st0 >= 0 && en0 > st0 ? pi.slice(0, st0) + pi.slice(en0 + zm[0].length) : pi.replace(addrF, '');
  const rest = cut.replace(/^[\s.,;:!-]+/, '').replace(/\b(deliver(?:ed|y)?\s+(?:to|at)|ship(?:ped)?\s+to|address(?: is)?:?)\s*(?=,|\.|\s+on\b|\s*$)/i, '').trim();
  // "Send 2 cases of Stella to <address>" -> "Send 2 cases of Stella"; "deliver to <address> please" -> nothing left.
  const r2 = rest.replace(/\b(?:deliver(?:ed|y)?(?:\s+it)?\s+(?:to|at)|ship(?:ped)?\s+to)\s*(?=\s|$)/ig, ' ').replace(/\b(?:please|thanks|thank you|pls)\b[.!]*/ig, ' ')
    .replace(/\s+(?:to|at)\s*[.,]?\s*$/i, '').replace(/\s*\bdelivery(?:\s+address)?\s*:?\s*$/i, '').replace(/^[\s.,;:!-]+|[\s,;:-]+$/g, '').trim();
  return { address: addrF, rest: r2.replace(/\s+/g, ' ').length > 8 ? r2 : null };
}

// The address to echo and store after Google geocodes it, built from the geocoder's components.
// Real bug (Sep 29, Sean's email): formatted_address was "100 Federal Street, 100 Federal St #6, Boston,
// MA 02110" — Google puts a building name (the "premise" component) in front of the street, and turns
// "Floor 6" into "#6", which doesn't tell a driver it's a floor. So: street number + route, then the
// customer's own unit wording if they gave one (else Google's subpremise as "#6"), then city, state zip.
// components: Google address_components; typed: what the customer wrote. Returns null if incomplete.
// "FL 32216" is Florida + its zip, never floor 32216 (Nov 19, DC on Slack: "6426 Bowden Rd, FL 32216, Jacksonville, FL 32216"):
// no unit is a 5-digit number.
const UNIT = /\b(?:(?:floor|fl\.?|suite|ste\.?|apartment|apt\.?|unit|room|rm\.?|building|bldg\.?)\s*#?\s*(?!\d{5}(?:-\d{4})?\b)[A-Za-z0-9-]+|\d+(?:st|nd|rd|th)\s+floor|#\s*[A-Za-z0-9-]+)(?=\s*(?:,|$|\s))/i;
function formatGeocoded(components, typed) {
  const c = {};
  for (const x of (components || [])) for (const ty of (x.types || [])) if (!c[ty]) c[ty] = x.short_name;
  if (!c.street_number || !c.route || !c.postal_code) return null;
  const um = String(typed || '').match(UNIT);
  const unit = um ? um[0].replace(/\s+/g, ' ').trim() : (c.subpremise ? '#' + c.subpremise : '');
  const city = c.locality || c.sublocality || c.postal_town || c.neighborhood || '';
  return [c.street_number + ' ' + c.route, unit, city, ((c.administrative_area_level_1 || '') + ' ' + c.postal_code).trim()]
    .filter(Boolean).join(', ');
}

// A name in front of the street ("Google, 1395 Charleston Rd, Mountain View, CA 94043") never goes on the order address
// (DC, Oct 28: claude.ai put the company there once it was kept out of the delivery instructions). Leading comma parts are
// dropped until one starts with the street number; an address with no numbered part (PO box, rural) is left as it is.
// Returns { address, dropped } — the caller logs what was dropped.
function stripLeadingName(addr) {
  const a = String(addr || '').trim();
  const parts = a.split(/\s*,\s*/);
  const i = parts.findIndex(p => /^\d+[a-z]?(?:-\d+)?\s+\S/i.test(p));
  if (i <= 0) return { address: a, dropped: '' };
  return { address: parts.slice(i).join(', '), dropped: parts.slice(0, i).join(', ') };
}

// The address under a label in an email ("*Delivery Address:*" / "Deliver to:" then a venue line, the street, maps links,
// "Kitchen 3", "New York, NY [10029]") -> "891 Amsterdam Ave, New York, NY" | with the zip, or null. For the whole-thread
// search (server.js threadAddressFor): findAddressNoZip cleans the label away before looking for it. Real (Nov 14, HI USA
// NYC Hostel): the address sat in the email Esthefany's forwarded reply quoted, and Rachel asked for it.
function addressAfterLabel(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map(x => x.replace(/^\s*(?:>\s?)+/, ''));   // quoted ("> ") lines too
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/[*_]/g, '');
    const m = l.match(/\b(?:delivery|shipping|venue|event)?\s*address\s*:\s*(.*)$/i) || l.match(/\bdeliver(?:ed|y)?\s+(?:to|at)\s*:\s*(.*)$/i);
    if (!m) continue;
    const block = cleanTyped([m[1]].concat(lines.slice(i + 1, i + 9)).join('\n'), { fromStreet: true });
    const ls = block.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 5);
    if (!/^\d{1,6}[a-z]?\s+[A-Za-z]/.test(ls[0] || '')) continue;
    const z = findAddress(ls.join(', '));
    if (z) return z;
    const cs = ls.slice(1).find(x => /^[A-Za-z .'-]{2,30},?\s+[A-Z]{2}\b\.?$/.test(x));
    if (cs) return (ls[0] + ', ' + cs).replace(/\s+/g, ' ').trim();
    const one = streetCityState(ls[0]);
    if (one) return one;
  }
  return null;
}

// One line "<number> <street> <St|Blvd|...>[.,] <City>[,] <State code or full name>" with no zip and maybe no commas ->
// "2551 Welaunee Blvd, Tallahassee, FL" (the caller geocodes it). Real (F-0348, Dec 2, DC on Claude Code): "Address: 2551
// Welaunee Blvd. Tallahassee Florida" in an event brief — the code read nothing; only the fact reader's model found it.
const STATE_NAMES = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS',
  kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC' };
function streetCityState(line) {
  const SFX = '(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Pl|Place|Ct|Court|Pkwy|Parkway|Ter|Terrace|Sq|Square|Hwy|Highway|Cir|Circle|Plaza|Row)';
  const ST = '(' + Object.keys(STATE_NAMES).sort((a, b) => b.length - a.length).join('|') + '|[A-Z]{2})';
  const m = String(line || '').replace(/\s+/g, ' ').trim()
    .match(new RegExp('^(\\d{1,6}[A-Za-z]?\\s+(?:[A-Za-z0-9\'.-]+\\s+){0,4}?' + SFX + ')\\.?,?\\s+((?:[A-Z][A-Za-z.\'-]+\\s+){0,2}[A-Z][A-Za-z.\'-]+),?\\s+' + ST + '\\.?$', 'i'));
  if (!m) return null;
  const code = STATE_NAMES[m[3].toLowerCase()] || (Object.values(STATE_NAMES).includes(m[3]) || m[3] === 'PR' ? m[3] : null);
  if (!code) return null;
  return m[1] + ', ' + m[2] + ', ' + code;
}


// The zip of an address — never its house number (Nov 19, DC on Slack: "10900 NE 8TH STE 525 Bellevue, WA 98004" was read
// as zip 10900, the first 5-digit number, and Rachel said "we don't have a store serving the 10900 zip code"). Order:
// a state code + zip ("WA 98004") — the last one; a 5-digit number ending the text; else any 5-digit number that is not a
// house number (one followed by a street: "10900 NE 8th", "12345 Main St"), the last one. Links (<url|label>, maps URLs)
// are removed first. Returns '' when there is none.
const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' '));
function zipOf(text) {
  const t = String(text || '').replace(/<(?:https?:\/\/|mailto:)[^|>]*\|([^>]*)>/gi, '$1').replace(/<?(?:https?:\/\/|mailto:)\S*>?/gi, ' ');
  let m, last = '';
  const RS = /\b([A-Za-z]{2})\.?[,\s]+(\d{5})(?:-\d{4})?\b/g;
  while ((m = RS.exec(t))) if (STATES.has(m[1].toUpperCase())) last = m[2];
  if (last) return last;
  const end = t.match(/\b(\d{5})(?:-\d{4})?\W*$/);
  if (end) return end[1];
  const HOUSE = /^\s+(?:[NSEW]{1,2}\b|(?:[A-Za-z0-9'.-]+\s+){0,4}?(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Pl|Place|Ct|Court|Pkwy|Parkway|Ter|Terrace|Hwy|Highway|Cir|Circle|Plaza)\b)/i;
  const RZ = /\b(\d{5})(?:-\d{4})?\b/g;
  while ((m = RZ.exec(t))) if (!HOUSE.test(t.slice(m.index + m[0].length))) last = m[1];
  return last;
}

module.exports = { slackPlain, zipOf, splitAddress, findAddress, findAddressNoZip, formatGeocoded, stripLeadingName, cleanTyped, addressAfterLabel, streetCityState };
