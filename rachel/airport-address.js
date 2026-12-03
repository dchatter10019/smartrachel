// An airport code instead of a street address (DC, Dec 3: "In some cases.. instead of sending address, the input will be Airport
// code, in this case. KJFK, Modern Aviation KJFK, then figure out the address"). Private-jet deliveries go to an FBO (the private
// terminal) at an airport: "KTEB", "The FBO is KTEB", "Modern Aviation KJFK", "Signature at TEB".
//   find(text)   -> { code, fbo } | null      (code = the ICAO / IATA code as written, fbo = the operator's name if given)
//   resolve(hit) -> { one: place } | { many: [place...] } | null   place = { name, address, zip }
//   pick(message, options) -> place | null    (the answer to "which FBO?")
// Google Places Text Search ("<fbo> <code>" / "<code> FBO"), same GOOGLE_MAPS_API_KEY as the geocoder. Every decision is logged
// [airport]. Used by server.js at the address step (every /chat channel) — the address is said back so the customer can correct it.
const FBO_BRANDS = ['signature', 'atlantic', 'modern aviation', 'million air', 'sheltair', 'jet aviation', 'ross aviation', 'meridian', 'wilson air',
  'jet edge', 'clay lacy', 'banyan', 'pentastar', 'tac air', 'cutter aviation', 'world fuel', 'avfuel', 'xjet', 'castle & cooke', 'castle and cooke',
  'landmark', 'jetex', 'skyservice', 'mercury air', 'west star', 'fly exclusive', 'priester', 'national jets', 'saker aviation', 'pinnacle', 'jet linx'];
const CTX = /\b(?:fbo|airport|aviation|private (?:jet|terminal|aviation)|jets?|plane|aircraft|jet ?center|jetport|hangar|tail ?number|tail #|ramp|fixed base|terminal|wheels ?up|netjets|flight)\b/i;

function find(text) {
  const t = String(text || '');
  if (!t.trim()) return null;
  // ICAO: K + 3 letters (contiguous US), P (Alaska / Hawaii), C (Canada) — written in capitals, as pilots and FBOs write them.
  const icao = t.match(/(?:^|[^A-Za-z])((?:K|P[AHG]|C[YZ])[A-Z]{2,3})(?![A-Za-z])/);
  const iata = t.match(/(?:^|[^A-Za-z])([A-Z]{3})(?![A-Za-z])/);
  const words = t.replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const lower = t.toLowerCase();
  const brand = FBO_BRANDS.find(b => lower.includes(b)) || '';
  const ctx = CTX.test(t) || !!brand;
  let code = '';
  if (icao && icao[1].length === 4 && (ctx || words.length <= 4)) code = icao[1];
  else if (iata && ctx && !/^(?:USA|NYC|FYI|ASAP|EST|EDT|PST|PDT|CST|CDT|MST|MDT|AND|THE|FOR|PDF|LLC|INC|CEO|ETA|RSVP|TBD|TBA|ATT)$/.test(iata[1])) code = iata[1];
  if (!code) return null;
  // the operator's name: a known brand, else the words right before the code ("Modern Aviation KJFK", "Signature at TEB")
  let fbo = '';
  if (brand) fbo = brand.replace(/\b\w/g, c => c.toUpperCase());
  else {
    const m = t.match(new RegExp('([A-Z][A-Za-z&\']+(?:\\s+[A-Z][A-Za-z&\']+){0,3})\\s+(?:at\\s+|@\\s*)?' + code + '\\b'));
    if (m && !/^(?:The|FBO|Airport|Is|At|To|Deliver|Delivery|Please|Address)$/i.test(m[1].split(/\s+/)[0])) fbo = m[1].replace(/\s+(?:at|@)$/i, '');
  }
  return { code, fbo };
}

async function places(query, key) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 7000);
  try {
    const r = await fetch('https://maps.googleapis.com/maps/api/place/textsearch/json?region=us&query=' + encodeURIComponent(query) + '&key=' + key, { signal: ctrl.signal });
    const d = await r.json();
    if (d.status !== 'OK') { console.log('[airport] places "' + query + '": ' + d.status); return []; }
    return (d.results || []).map(p => {
      const addr = String(p.formatted_address || '').replace(/,\s*(?:USA|United States)$/i, '');
      const zip = (addr.match(/\b(\d{5})(?:-\d{4})?\s*$/) || addr.match(/\b[A-Z]{2}\s+(\d{5})\b/) || [])[1] || '';
      return { name: p.name, address: addr, zip, types: p.types || [] };
    }).filter(p => p.zip);
  } catch (e) { console.log('[airport] places error: ' + e.message); return []; }
  finally { clearTimeout(t); }
}

const words = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !['the', 'and', 'airport', 'aviation', 'fbo', 'international', 'terminal'].includes(w));
// "<FBO name>, <address>" — the name first so the driver finds the terminal; a name already in the address is not repeated.
const full = p => (p.address.toLowerCase().includes(String(p.name).toLowerCase()) ? p.address : p.name + ', ' + p.address);

async function resolve(hit) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!hit || !key) return null;
  const isFbo = p => !p.types.includes('airport') && /aviation|fbo|jet|air|signature|atlantic|sheltair|terminal|hangar|flight/i.test(p.name);
  if (hit.fbo) {
    const rows = await places(hit.fbo + ' ' + hit.code, key);
    const fw = words(hit.fbo);
    const fit = rows.filter(p => fw.length && fw.every(w => p.name.toLowerCase().includes(w)));
    const out = fit.length ? fit : rows.filter(isFbo);
    console.log('[airport] "' + hit.fbo + ' ' + hit.code + '" -> ' + (out.length ? out.map(p => p.name + ' | ' + p.address).join(' || ') : 'nothing'));
    if (out.length === 1 || (out.length > 1 && fit.length >= 1 && out.every(p => p.address === out[0].address))) return { one: Object.assign({}, out[0], { full: full(out[0]), code: hit.code }) };
    if (out.length > 1) return { many: out.slice(0, 5).map(p => Object.assign({}, p, { full: full(p), code: hit.code })) };
  }
  // No FBO named: never assume one (DC, Dec 3: "if a FBO is not given ... show the general address and ask if thats the address
  // where it should be delivered, do not assume"). The airport's own address is offered for a yes, with its FBOs as choices.
  const ap = (await places(hit.code + ' airport', key)).find(p => p.types.includes('airport'));
  const fbos = (await places(hit.code + ' FBO private aviation', key)).filter(isFbo).slice(0, 5).map(p => Object.assign({}, p, { full: full(p), code: hit.code }));
  console.log('[airport] "' + hit.code + '" (no FBO named): airport ' + (ap ? ap.name + ' | ' + ap.address : 'not found') + '; FBOs: ' + (fbos.length ? fbos.map(p => p.name).join(' | ') : 'none'));
  if (ap) return { confirm: Object.assign({}, ap, { full: full(ap), code: hit.code }), many: fbos };
  if (fbos.length) return { many: fbos };
  return null;
}

// The answer to "which FBO at KTEB?": a number from the list, or the operator's / terminal's words ("Atlantic", "Signature West").
function pick(message, options) {
  const m = String(message || '').trim();
  if (!m || !Array.isArray(options) || !options.length) return null;
  const n = m.match(/^\s*#?(\d)\s*[.)]?\s*$/);
  if (n && options[+n[1] - 1]) return options[+n[1] - 1];
  const mw = words(m);
  if (!mw.length) return null;
  const scored = options.map(o => ({ o, s: mw.filter(w => o.name.toLowerCase().includes(w) || o.address.toLowerCase().includes(w)).length })).filter(x => x.s > 0);
  if (!scored.length) return null;
  scored.sort((a, b) => b.s - a.s);
  return scored.length === 1 || scored[0].s > scored[1].s ? scored[0].o : null;
}

function askText(code, options, airport) {
  const list = (options || []).length ? '\n\nThe FBOs there:\n' + options.map(o => '• *' + o.name + '* — ' + o.address).join('\n') : '';
  if (airport) return 'I found ' + code + ' — ' + airport.full + '. Is that the address it should be delivered to? Reply "yes", or tell me the FBO' + (options && options.length ? ' (below)' : '') + ' or the street address.' + list;
  return 'There are a few FBOs at ' + code + ' — which one should we deliver to?' + list.replace('\n\nThe FBOs there:', '') + '\n\nReply with the FBO\'s name, or send the street address.';
}

module.exports = { find, resolve, pick, askText };
