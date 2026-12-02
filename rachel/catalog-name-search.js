// Shorter searches for a product named by its full catalog name (server.js catalogSearch). Bevvi's search can miss the
// exact product when searched by its own name: "Catena Malbec - 750 ML" -> only Nicolás Catena Zapata Red, "CVNE Cune Rioja
// Crianza - 750 ML" -> nothing, while "Catena Malbec 750 ML" and "Cune Rioja Crianza" find them (Dec 1, Miami 33136).
'use strict';

const nz = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

// The same catalog name (case, accents, punctuation and spacing ignored).
function sameName(a, b) { const x = nz(a); return !!x && x === nz(b); }

const SIZE_TAIL = /\s*-?\s*\b\d+(?:\.\d+)?\s*(?:ml|l|lt|liter|litre|oz)\b.*$/i;
const PACK_TAIL = /\s+\d+\s*x\s*\d+(?:\.\d+)?\s*(?:oz|ml)\b.*$/i;

// A full catalog name carries a size or pack ("- 750 ML", "750ML", "12 x 12 OZ Cans") — a customer's words ("red wine",
// "Tito's") are never retried.
function looksLikeCatalogName(name) { return SIZE_TAIL.test(String(name || '')) || PACK_TAIL.test(String(name || '')); }

// Shorter searches, most specific first, at most 4: without the dash, without the size / pack, without the first word
// (a producer abbreviation like "CVNE"), the last two words before the size.
function variants(name) {
  const s = String(name || '').trim();
  const core = s.replace(PACK_TAIL, '').replace(SIZE_TAIL, '').trim();
  const words = core.split(/\s+/).filter(Boolean);
  const out = [
    s.replace(/\s+-\s+/g, ' '),
    core,
    words.length >= 3 ? words.slice(1).join(' ') : '',
    words.length >= 3 ? words.slice(-2).join(' ') : '',
  ];
  return out.filter((v, i, a) => v && v.length >= 4 && v.toLowerCase() !== s.toLowerCase() && a.indexOf(v) === i).slice(0, 4);
}

module.exports = { sameName, looksLikeCatalogName, variants };
