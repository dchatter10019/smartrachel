/**
 * Bevvi Shopping Agent v2 (port 8300)
 */

const http = require('http');
const ORDER_ACCOUNT_EMAIL = process.env.RACHEL_ORDER_ACCOUNT_EMAIL || 'rachelai@getbevvi.com';   // top-level email of every order Rachel places (DC, Oct 3)
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));

const PORT = Number(process.env.SHOPPING_AGENT_PORT) || 8300;   // staging: 8301 (ops/staging.sh --with-shopping-agent)
const GBRAIN_URL = 'http://127.0.0.1:7700';
const GBRAIN_TOKEN = process.env.GBRAIN_TOKEN || '';  // /etc/gbrain.env
// Memory is optional for a search: give up after this, as rachel/gbrain.js does. Oct 24 (F-0077): gbrain stopped
// accepting connections and getCustomerProfile's get_page waited for the OS connect timeout (~127s), so a WhatsApp
// "do you have Tito's" sat 145s with no reply while the catalog search itself took a second.
const GBRAIN_TIMEOUT_MS = Number(process.env.GBRAIN_TIMEOUT_MS) || 15000;

function gbrainFetch(opts, what) {
  return globalThis.fetch(GBRAIN_URL + '/mcp', Object.assign({}, opts, { signal: AbortSignal.timeout(GBRAIN_TIMEOUT_MS) }))
    .catch(function(e) {
      if (e.name === 'TimeoutError') {
        console.error('[gbrain] no answer in ' + GBRAIN_TIMEOUT_MS + 'ms (' + what + ') — continuing without memory');
        throw new Error('gbrain timeout after ' + GBRAIN_TIMEOUT_MS + 'ms');
      }
      throw e;
    });
}
const BEVVI_API = 'https://api-client.getbevvi.com';
const { guardAsync: guardCatalog } = require('./catalog-guard.js');
// Rachel's modules from THIS tree's rachel/ (production: /home/ubuntu/rachel) — a staging shopping-agent run from a
// worktree must load the worktree's code, not production's.
const RACHEL_DIR = require('path').join(__dirname, '..', 'rachel');
// The builder's LOW WINE TIER note, re-read from the FINAL lines: the budget-upgrade passes run after it, so it could name a wine
// that was already upgraded away (Dec 3, DC's email: "Dark Horse Sauvignon Blanc at ~$10.66 is below the floor" under a package
// whose white was Prophecy $14.29). Same rule as functions.js tier_warning ($12 floor, never a wine the customer named/counted).
function lowWineTier(items) {
  const FLOOR = 12;
  const named = li => { if (li.customer_qty) return true; try { return !!(li.label && li.match && require(RACHEL_DIR + '/search-match.js').keyOf(String(li.label)).length); } catch (e) { return false; } };
  // buildPackage returns line_items as a JSON STRING (functions.js): a string here crashed every package with a tier warning
  // ("(items || []).filter is not a function", Dec 5 nightly event-mixers-expert -> "system error" to the customer)
  if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { console.log('[tier] line_items not JSON — no low-tier note: ' + e.message); return ''; } }
  if (!Array.isArray(items)) { console.log('[tier] line_items not a list — no low-tier note'); return ''; }
  const low = items.filter(li => li.category === 'wine' && (parseFloat(li.price) || 0) > 0 && parseFloat(li.price) < FLOOR && !named(li));
  if (!low.length) return '';
  const desc = low.map(li => li.qty + 'x ' + li.name + ' at $' + parseFloat(li.price).toFixed(2)).join('; ');
  const shortfall = low.reduce((t, li) => t + li.qty * (FLOOR - parseFloat(li.price)), 0);
  return 'LOW WINE TIER: ' + desc + ' is below the $' + FLOOR + '/bottle floor. Bringing these to $' + FLOOR + '/bottle at the same quantities needs about $' + Math.ceil(shortfall * 1.25) + ' more total budget (incl. fees).';
}
// A line the customer named by brand ("Josh Cabernet", "Kim Crawford Sauvignon Blanc") is never upgraded to another bottle
// for the budget (DC, Nov 19: "always the exact name take the preference" — Compass Group's Josh Cabernet became Josh Cellars
// Reserve Paso Robles $20.39). Generic lines ("Pinot Noir", "Red Wine", event slots) are Rachel's picks and still upgrade.
function customerNamedLine(item) {
  if (!item || !item.match || !item.label) return false;
  try { return require(RACHEL_DIR + '/search-match.js').keyOf(String(item.label)).length > 0; } catch (e) { return false; }
}
const CATALOG = require(RACHEL_DIR + '/catalog-api.js');
const SN = require(RACHEL_DIR + '/search-normalize.js');   // abbreviations + zero-result spell check before every search (DC, Nov 20)
const STOCK = require(RACHEL_DIR + '/stock.js');   // store stock counts vs quantities (DC, Nov 14)   // the catalog search: legacy searchCorpProducts or getProducts (CATALOG_API)
const packageModel = require(RACHEL_DIR + '/package-model.js');
const { classifyProduct } = require(RACHEL_DIR + '/brand-lists.js');

const ZIP_MAP = {
  '07608':'Teterboro - NJ','07631':'Teterboro - NJ','07652':'Teterboro - NJ',
  '07666':'Teterboro - NJ','07670':'Teterboro - NJ','07024':'Teterboro - NJ',
  '07010':'Teterboro - NJ','07026':'Teterboro - NJ','07047':'Teterboro - NJ',
  '07072':'Teterboro - NJ','07073':'Teterboro - NJ','07074':'Teterboro - NJ',
  // Full Manhattan (10001–10282) + Bronx (10451–10475) -> the NYC store (client
  // 'fooda'). Real bug: unmapped zips fell back to client 'airculinaire', under which
  // the NYC store has NO products — so a Bronx address got "No products available"
  // even though Bevvi's ?zipcode= lookup returns the full catalog under 'fooda'.
  // Kept in sync with the orchestrator STORE_REGISTRY.
  '10001':'Celonis - NYC','10002':'Celonis - NYC','10003':'Celonis - NYC','10004':'Celonis - NYC','10005':'Celonis - NYC','10006':'Celonis - NYC',
  '10007':'Celonis - NYC','10008':'Celonis - NYC','10009':'Celonis - NYC','10010':'Celonis - NYC','10011':'Celonis - NYC','10012':'Celonis - NYC',
  '10013':'Celonis - NYC','10014':'Celonis - NYC','10015':'Celonis - NYC','10016':'Celonis - NYC','10017':'Celonis - NYC','10018':'Celonis - NYC',
  '10019':'Celonis - NYC','10020':'Celonis - NYC','10021':'Celonis - NYC','10022':'Celonis - NYC','10023':'Celonis - NYC','10024':'Celonis - NYC',
  '10025':'Celonis - NYC','10026':'Celonis - NYC','10027':'Celonis - NYC','10028':'Celonis - NYC','10029':'Celonis - NYC','10030':'Celonis - NYC',
  '10031':'Celonis - NYC','10032':'Celonis - NYC','10033':'Celonis - NYC','10034':'Celonis - NYC','10035':'Celonis - NYC','10036':'Celonis - NYC',
  '10037':'Celonis - NYC','10038':'Celonis - NYC','10039':'Celonis - NYC','10040':'Celonis - NYC','10041':'Celonis - NYC','10042':'Celonis - NYC',
  '10043':'Celonis - NYC','10044':'Celonis - NYC','10045':'Celonis - NYC','10046':'Celonis - NYC','10047':'Celonis - NYC','10048':'Celonis - NYC',
  '10049':'Celonis - NYC','10050':'Celonis - NYC','10051':'Celonis - NYC','10052':'Celonis - NYC','10053':'Celonis - NYC','10054':'Celonis - NYC',
  '10055':'Celonis - NYC','10056':'Celonis - NYC','10057':'Celonis - NYC','10058':'Celonis - NYC','10059':'Celonis - NYC','10060':'Celonis - NYC',
  '10061':'Celonis - NYC','10062':'Celonis - NYC','10063':'Celonis - NYC','10064':'Celonis - NYC','10065':'Celonis - NYC','10066':'Celonis - NYC',
  '10067':'Celonis - NYC','10068':'Celonis - NYC','10069':'Celonis - NYC','10070':'Celonis - NYC','10071':'Celonis - NYC','10072':'Celonis - NYC',
  '10073':'Celonis - NYC','10074':'Celonis - NYC','10075':'Celonis - NYC','10076':'Celonis - NYC','10077':'Celonis - NYC','10078':'Celonis - NYC',
  '10079':'Celonis - NYC','10080':'Celonis - NYC','10081':'Celonis - NYC','10082':'Celonis - NYC','10083':'Celonis - NYC','10084':'Celonis - NYC',
  '10085':'Celonis - NYC','10086':'Celonis - NYC','10087':'Celonis - NYC','10088':'Celonis - NYC','10089':'Celonis - NYC','10090':'Celonis - NYC',
  '10091':'Celonis - NYC','10092':'Celonis - NYC','10093':'Celonis - NYC','10094':'Celonis - NYC','10095':'Celonis - NYC','10096':'Celonis - NYC',
  '10097':'Celonis - NYC','10098':'Celonis - NYC','10099':'Celonis - NYC','10100':'Celonis - NYC','10101':'Celonis - NYC','10102':'Celonis - NYC',
  '10103':'Celonis - NYC','10104':'Celonis - NYC','10105':'Celonis - NYC','10106':'Celonis - NYC','10107':'Celonis - NYC','10108':'Celonis - NYC',
  '10109':'Celonis - NYC','10110':'Celonis - NYC','10111':'Celonis - NYC','10112':'Celonis - NYC','10113':'Celonis - NYC','10114':'Celonis - NYC',
  '10115':'Celonis - NYC','10116':'Celonis - NYC','10117':'Celonis - NYC','10118':'Celonis - NYC','10119':'Celonis - NYC','10120':'Celonis - NYC',
  '10121':'Celonis - NYC','10122':'Celonis - NYC','10123':'Celonis - NYC','10124':'Celonis - NYC','10125':'Celonis - NYC','10126':'Celonis - NYC',
  '10127':'Celonis - NYC','10128':'Celonis - NYC','10129':'Celonis - NYC','10130':'Celonis - NYC','10131':'Celonis - NYC','10132':'Celonis - NYC',
  '10133':'Celonis - NYC','10134':'Celonis - NYC','10135':'Celonis - NYC','10136':'Celonis - NYC','10137':'Celonis - NYC','10138':'Celonis - NYC',
  '10139':'Celonis - NYC','10140':'Celonis - NYC','10141':'Celonis - NYC','10142':'Celonis - NYC','10143':'Celonis - NYC','10144':'Celonis - NYC',
  '10145':'Celonis - NYC','10146':'Celonis - NYC','10147':'Celonis - NYC','10148':'Celonis - NYC','10149':'Celonis - NYC','10150':'Celonis - NYC',
  '10151':'Celonis - NYC','10152':'Celonis - NYC','10153':'Celonis - NYC','10154':'Celonis - NYC','10155':'Celonis - NYC','10156':'Celonis - NYC',
  '10157':'Celonis - NYC','10158':'Celonis - NYC','10159':'Celonis - NYC','10160':'Celonis - NYC','10161':'Celonis - NYC','10162':'Celonis - NYC',
  '10163':'Celonis - NYC','10164':'Celonis - NYC','10165':'Celonis - NYC','10166':'Celonis - NYC','10167':'Celonis - NYC','10168':'Celonis - NYC',
  '10169':'Celonis - NYC','10170':'Celonis - NYC','10171':'Celonis - NYC','10172':'Celonis - NYC','10173':'Celonis - NYC','10174':'Celonis - NYC',
  '10175':'Celonis - NYC','10176':'Celonis - NYC','10177':'Celonis - NYC','10178':'Celonis - NYC','10179':'Celonis - NYC','10180':'Celonis - NYC',
  '10181':'Celonis - NYC','10182':'Celonis - NYC','10183':'Celonis - NYC','10184':'Celonis - NYC','10185':'Celonis - NYC','10186':'Celonis - NYC',
  '10187':'Celonis - NYC','10188':'Celonis - NYC','10189':'Celonis - NYC','10190':'Celonis - NYC','10191':'Celonis - NYC','10192':'Celonis - NYC',
  '10193':'Celonis - NYC','10194':'Celonis - NYC','10195':'Celonis - NYC','10196':'Celonis - NYC','10197':'Celonis - NYC','10198':'Celonis - NYC',
  '10199':'Celonis - NYC','10200':'Celonis - NYC','10201':'Celonis - NYC','10202':'Celonis - NYC','10203':'Celonis - NYC','10204':'Celonis - NYC',
  '10205':'Celonis - NYC','10206':'Celonis - NYC','10207':'Celonis - NYC','10208':'Celonis - NYC','10209':'Celonis - NYC','10210':'Celonis - NYC',
  '10211':'Celonis - NYC','10212':'Celonis - NYC','10213':'Celonis - NYC','10214':'Celonis - NYC','10215':'Celonis - NYC','10216':'Celonis - NYC',
  '10217':'Celonis - NYC','10218':'Celonis - NYC','10219':'Celonis - NYC','10220':'Celonis - NYC','10221':'Celonis - NYC','10222':'Celonis - NYC',
  '10223':'Celonis - NYC','10224':'Celonis - NYC','10225':'Celonis - NYC','10226':'Celonis - NYC','10227':'Celonis - NYC','10228':'Celonis - NYC',
  '10229':'Celonis - NYC','10230':'Celonis - NYC','10231':'Celonis - NYC','10232':'Celonis - NYC','10233':'Celonis - NYC','10234':'Celonis - NYC',
  '10235':'Celonis - NYC','10236':'Celonis - NYC','10237':'Celonis - NYC','10238':'Celonis - NYC','10239':'Celonis - NYC','10240':'Celonis - NYC',
  '10241':'Celonis - NYC','10242':'Celonis - NYC','10243':'Celonis - NYC','10244':'Celonis - NYC','10245':'Celonis - NYC','10246':'Celonis - NYC',
  '10247':'Celonis - NYC','10248':'Celonis - NYC','10249':'Celonis - NYC','10250':'Celonis - NYC','10251':'Celonis - NYC','10252':'Celonis - NYC',
  '10253':'Celonis - NYC','10254':'Celonis - NYC','10255':'Celonis - NYC','10256':'Celonis - NYC','10257':'Celonis - NYC','10258':'Celonis - NYC',
  '10259':'Celonis - NYC','10260':'Celonis - NYC','10261':'Celonis - NYC','10262':'Celonis - NYC','10263':'Celonis - NYC','10264':'Celonis - NYC',
  '10265':'Celonis - NYC','10266':'Celonis - NYC','10267':'Celonis - NYC','10268':'Celonis - NYC','10269':'Celonis - NYC','10270':'Celonis - NYC',
  '10271':'Celonis - NYC','10272':'Celonis - NYC','10273':'Celonis - NYC','10274':'Celonis - NYC','10275':'Celonis - NYC','10276':'Celonis - NYC',
  '10277':'Celonis - NYC','10278':'Celonis - NYC','10279':'Celonis - NYC','10280':'Celonis - NYC','10281':'Celonis - NYC','10282':'Celonis - NYC',
  '10451':'Celonis - NYC','10452':'Celonis - NYC','10453':'Celonis - NYC','10454':'Celonis - NYC','10455':'Celonis - NYC','10456':'Celonis - NYC',
  '10457':'Celonis - NYC','10458':'Celonis - NYC','10459':'Celonis - NYC','10460':'Celonis - NYC','10461':'Celonis - NYC','10462':'Celonis - NYC',
  '10463':'Celonis - NYC','10464':'Celonis - NYC','10465':'Celonis - NYC','10466':'Celonis - NYC','10467':'Celonis - NYC','10468':'Celonis - NYC',
  '10469':'Celonis - NYC','10470':'Celonis - NYC','10471':'Celonis - NYC','10472':'Celonis - NYC','10473':'Celonis - NYC','10474':'Celonis - NYC',
  '10475':'Celonis - NYC',
  '85250':'Scottsdale - AZ','85251':'Scottsdale - AZ','85252':'Scottsdale - AZ','85253':'Scottsdale - AZ','85254':'Scottsdale - AZ','85255':'Scottsdale - AZ','85256':'Scottsdale - AZ','85257':'Scottsdale - AZ','85258':'Scottsdale - AZ','85259':'Scottsdale - AZ','85260':'Scottsdale - AZ','85261':'Scottsdale - AZ','85262':'Scottsdale - AZ','85266':'Scottsdale - AZ','85267':'Scottsdale - AZ','85268':'Scottsdale - AZ','85269':'Scottsdale - AZ','85271':'Scottsdale - AZ',
  '01730':'Revere - MA','01731':'Revere - MA','01741':'Revere - MA','01742':'Revere - MA','01760':'Revere - MA','01770':'Revere - MA','01773':'Revere - MA','01776':'Revere - MA','01778':'Revere - MA','01801':'Revere - MA','01803':'Revere - MA','01805':'Revere - MA','01813':'Revere - MA','01815':'Revere - MA','01821':'Revere - MA','01822':'Revere - MA','01825':'Revere - MA','01862':'Revere - MA','01864':'Revere - MA','01865':'Revere - MA','01866':'Revere - MA','01867':'Revere - MA','01876':'Revere - MA','01880':'Revere - MA','01887':'Revere - MA','01888':'Revere - MA','01889':'Revere - MA','01890':'Revere - MA','01901':'Revere - MA','01902':'Revere - MA','01903':'Revere - MA','01904':'Revere - MA','01905':'Revere - MA','01906':'Revere - MA','01907':'Revere - MA','01908':'Revere - MA','01910':'Revere - MA','01915':'Revere - MA','01923':'Revere - MA','01937':'Revere - MA','01940':'Revere - MA','01945':'Revere - MA','01949':'Revere - MA','01960':'Revere - MA','01965':'Revere - MA','01970':'Revere - MA','01982':'Revere - MA','01983':'Revere - MA','01984':'Revere - MA','02018':'Revere - MA','02021':'Revere - MA','02025':'Revere - MA','02026':'Revere - MA','02027':'Revere - MA','02030':'Revere - MA','02032':'Revere - MA','02040':'Revere - MA','02043':'Revere - MA','02044':'Revere - MA','02045':'Revere - MA','02052':'Revere - MA','02055':'Revere - MA','02060':'Revere - MA','02061':'Revere - MA','02062':'Revere - MA','02066':'Revere - MA','02067':'Revere - MA','02072':'Revere - MA','02081':'Revere - MA','02090':'Revere - MA','02108':'Revere - MA','02109':'Revere - MA','02110':'Revere - MA','02111':'Revere - MA','02112':'Revere - MA','02113':'Revere - MA','02114':'Revere - MA','02115':'Revere - MA','02116':'Revere - MA','02117':'Revere - MA','02118':'Revere - MA','02119':'Revere - MA','02120':'Revere - MA','02121':'Revere - MA','02122':'Revere - MA','02123':'Revere - MA','02124':'Revere - MA','02125':'Revere - MA','02126':'Revere - MA','02127':'Revere - MA','02128':'Revere - MA','02129':'Revere - MA','02130':'Revere - MA','02131':'Revere - MA','02132':'Revere - MA','02133':'Revere - MA','02134':'Revere - MA','02135':'Revere - MA','02136':'Revere - MA','02137':'Revere - MA','02138':'Revere - MA','02139':'Revere - MA','02140':'Revere - MA','02141':'Revere - MA','02142':'Revere - MA','02143':'Revere - MA','02144':'Revere - MA','02145':'Revere - MA','02148':'Revere - MA','02149':'Revere - MA','02150':'Revere - MA','02151':'Revere - MA','02152':'Revere - MA','02153':'Revere - MA','02155':'Revere - MA','02156':'Revere - MA','02163':'Revere - MA','02169':'Revere - MA','02170':'Revere - MA','02171':'Revere - MA','02176':'Revere - MA','02180':'Revere - MA','02184':'Revere - MA','02185':'Revere - MA','02186':'Revere - MA','02187':'Revere - MA','02188':'Revere - MA','02189':'Revere - MA','02190':'Revere - MA','02191':'Revere - MA','02196':'Revere - MA','02199':'Revere - MA','02201':'Revere - MA','02203':'Revere - MA','02204':'Revere - MA','02205':'Revere - MA','02206':'Revere - MA','02210':'Revere - MA','02211':'Revere - MA','02212':'Revere - MA','02215':'Revere - MA','02217':'Revere - MA','02222':'Revere - MA','02238':'Revere - MA','02241':'Revere - MA','02266':'Revere - MA','02269':'Revere - MA','02283':'Revere - MA','02284':'Revere - MA','02293':'Revere - MA','02297':'Revere - MA','02298':'Revere - MA','02302':'Revere - MA','02303':'Revere - MA','02304':'Revere - MA','02305':'Revere - MA','02322':'Revere - MA','02339':'Revere - MA','02343':'Revere - MA','02351':'Revere - MA','02368':'Revere - MA','02370':'Revere - MA','02420':'Revere - MA','02421':'Revere - MA','02445':'Revere - MA','02446':'Revere - MA','02447':'Revere - MA','02451':'Revere - MA','02452':'Revere - MA','02453':'Revere - MA','02454':'Revere - MA','02455':'Revere - MA','02457':'Revere - MA','02458':'Revere - MA','02459':'Revere - MA','02460':'Revere - MA','02461':'Revere - MA','02462':'Revere - MA','02464':'Revere - MA','02465':'Revere - MA','02466':'Revere - MA','02467':'Revere - MA','02468':'Revere - MA','02471':'Revere - MA','02472':'Revere - MA','02474':'Revere - MA','02475':'Revere - MA','02476':'Revere - MA','02477':'Revere - MA','02478':'Revere - MA','02479':'Revere - MA','02481':'Revere - MA','02482':'Revere - MA','02492':'Revere - MA','02493':'Revere - MA','02494':'Revere - MA','02495':'Revere - MA'
};


// For zips outside ZIP_MAP, the client is NOT always 'airculinaire' (the old default):
// the Bronx is fooda-only, San Francisco is airculinaire-only. Probe Bevvi once per
// zip and cache which client returns products, so search and createCorpOrder use it.
const unmappedZipClient = {};
async function discoverClientForZip(zip) {
  if (unmappedZipClient[zip]) return unmappedZipClient[zip];
  for (const client of ['fooda', 'airculinaire']) {
    try {
      const r = await fetch('https://api-client.getbevvi.com/api/corpproducts/searchCorpProducts?zipcode=' + encodeURIComponent(zip) + '&searchBy=wine&client=' + client + '&limit=1');
      const d = await r.json().catch(() => []);
      if (Array.isArray(d) && d.length) { unmappedZipClient[zip] = client; console.log('[resolveLocation] zip', zip, '-> client', client, '(discovered)'); return client; }
    } catch (e) {}
  }
  return 'airculinaire';
}
function resolveLocation(zip) {
  const kitchen = zip ? 'zip:' + String(zip).trim() : '';   // always search by zip (ZIP_MAP kitchen names are client-specific; retired with client=bevvibot)
  const client = 'bevvibot'   // BOT client: store resolved by zip on Bevvi's side (ZIP_MAP/unmappedZipClient retired);
  if (kitchen) return { kitchen, client, zip };
  // No hardcoded kitchen_location mapping for this zip — the search API can now
  // resolve directly from zipcode, so fall back to a zip-sentinel instead of
  // failing outright. searchProducts() detects the 'zip:' prefix and switches
  // from ?location= to ?zipcode= in the API call.
  return { kitchen: 'zip:' + zip, client, zip, unmapped: true };
}

// Bottle/pack size of a product or line, for like-for-like upgrades: "750 ML" -> "750ml",
// "1.75 L" -> "1750ml", "24x12 Oz" -> "24x12oz". '' when unknown.
function sizeKey(t) {
  const x = String(t || '').toLowerCase();
  const pk = x.match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*(oz|ml)/); if (pk) return pk[1] + 'x' + pk[2] + pk[3];
  const m = x.match(/(\d+(?:\.\d+)?)\s*(ml|l|cl)\b/); if (!m) return '';
  return Math.round(m[2] === 'l' ? +m[1] * 1000 : m[2] === 'cl' ? +m[1] * 10 : +m[1]) + 'ml';
}

const STORE_DISPLAY_MAP = {
  'Celonis - NYC': 'New York City',
  'Teterboro - NJ': 'New Jersey',
  'San Diego - CA': 'San Diego',
  'Dallas - TX': 'Dallas',
  'Chicago - IL': 'Chicago',
  'Revere - MA': 'Boston'
};

function friendlyStore(kitchen) {
  if (kitchen && kitchen.indexOf('zip:') === 0) return 'your area';
  return STORE_DISPLAY_MAP[kitchen] || kitchen;
}

async function gbrainQuery(query) {
  try {
    const res = await gbrainFetch({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + GBRAIN_TOKEN,
        'Accept': 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'query', arguments: { query } }
      })
    }, 'query');
    const text = await res.text();
    const line = text.split('\n').find(l => l.startsWith('data:'));
    if (!line) return null;
    const result = JSON.parse(line.replace('data:', '').trim());
    const content = result.result && result.result.content && result.result.content[0] && result.result.content[0].text;
    if (!content) return null;
    // GBrain returns array of chunks - find the one matching email
    try {
      const chunks = JSON.parse(content);
      if (Array.isArray(chunks)) {
        // Find chunk with matching email in customers/ slug
        const match = chunks.find(function(c) { return c.slug && c.slug.startsWith('customers/') && c.chunk_text && c.chunk_text.includes(query.split(' ').find(function(w) { return w.includes('@'); }) || ''); });
        return match ? match.chunk_text : (chunks[0] ? chunks[0].chunk_text : null);
      }
    } catch(e) {}
    return content;
  } catch(e) { return null; }
}

const profileSlugCache = {};
async function getCustomerProfile(email) {
  if (!email) return null;
  // Use get_page directly for guaranteed accuracy
  let raw = null;
  try {
    // Query GBrain first to get the customer name, then use name-based slug
    // The slug is derived from a NAME extracted from a semantic search result, so any
    // search miss (GBrain hiccup, result without a '# Name' heading) -> 'no slug' -> no
    // profile, even though the page exists. Real log: succeeds at 23901/23908, fails
    // in between, succeeds at 23966. Cache the resolved slug per email and reuse it
    // when the search misses, so the profile is a one-time lookup, not a coin flip.
    let slug = profileSlugCache[email] || null;
    if (!slug) {
      const queryRaw = await gbrainQuery('customer email ' + email);
      if (queryRaw) {
        const nameMatch = queryRaw.match(/^# ([^\n]+)/m);
        if (nameMatch) slug = 'customers/' + nameMatch[1].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
      }
      if (slug) { profileSlugCache[email] = slug; console.log('[getCustomerProfile] slug resolved and cached:', email, '->', slug); }
    }
    if (!slug) throw new Error('no slug');
    const pageRes = await gbrainFetch({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + GBRAIN_TOKEN, 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug } } })
    }, 'get_page');
    const pageText = await pageRes.text();
    const pageLine = pageText.split('\n').find(function(l) { return l.startsWith('data:'); });
    if (pageLine) {
      const pageData = JSON.parse(pageLine.slice(pageLine.indexOf(':')+1).trim());
      const pageContent = pageData?.result?.content?.[0]?.text;
      if (pageContent) {
        const page = JSON.parse(pageContent);
        raw = page.compiled_truth || null;
      }
    }
  } catch(e) { console.error('[getCustomerProfile] get_page error:', e.message); }
  if (!raw) raw = await gbrainQuery('customer email ' + email + ' spend profile price tier preferences price profile category subcategory');
  if (!raw) return null;
  console.log('[getCustomerProfile] raw length:', raw.length, 'has Price Profile:', raw.includes('Price Profile by Category'));
  const profile = { raw };
  const avgMatch = raw.match(/Avg item price[:\s]+\$?([\d.]+)/i);
  if (avgMatch) profile.avg_item_price = parseFloat(avgMatch[1]);
  const tierMatch = raw.match(/Price tier[:\s]+([^\n]+)/i);
  if (tierMatch) profile.price_tier = tierMatch[1].trim();
  const brandsMatch = raw.match(/Top brands[:\s]+([^\n]+)/i);
  if (brandsMatch) profile.top_brands = brandsMatch[1].split(',').map(function(b) { return b.trim(); });
  const productsMatch = raw.match(/Top products[:\s]+([^\n]+)/i);
  if (productsMatch) profile.top_products = productsMatch[1].split(',').map(function(p) { return p.trim().replace(/[\n\r].*/,''); }).filter(function(p) { return p.length > 0 && p.length < 60 && !p.includes('$') && !p.includes(':'); });
  // Parse per-subcategory price averages
  profile.subcat_avg = {};
  const subcatIdx = raw.indexOf('## Price Profile by Category');
  if (subcatIdx >= 0) {
    const subcatText = raw.slice(subcatIdx + 28);
    const subcatEnd = subcatText.indexOf('\n##');
    const subcatBlock = subcatEnd >= 0 ? subcatText.slice(0, subcatEnd) : subcatText.slice(0, 1000);
    subcatBlock.replace(/\\n/g, '\n').split('\n').forEach(function(line) {
      const m = line.match(/^- ([^:]+): avg \$([\d.]+)/);
      if (m) profile.subcat_avg[m[1].trim().toLowerCase()] = parseFloat(m[2]);
    });
    console.log('[subcat] parsed', Object.keys(profile.subcat_avg).length, 'subcategories, block sample:', JSON.stringify(subcatBlock.slice(0,100)));
  }
  return profile;
}

async function inferPriceRange(profile, subcategory) {
  if (!profile && !subcategory) return { min: 0, max: 999999 };

  // 1. Try customer's own subcategory history (most personalized)
  if (subcategory && profile && profile.subcat_avg) {
    const subLower = subcategory.toLowerCase();
    let subcatAvg = profile.subcat_avg[subLower];
    if (!subcatAvg) {
      const keys = Object.keys(profile.subcat_avg);
      const match = keys.find(function(k) { return k.includes(subLower) || subLower.includes(k); });
      if (match) subcatAvg = profile.subcat_avg[match];
    }
    if (subcatAvg) {
      const min = Math.max(0, Math.round(subcatAvg * 0.3));
      const max = Math.round(subcatAvg * 2.5);
      console.log('[inferPriceRange] customer subcat:', subcategory, 'avg:', subcatAvg, '->', min, '-', max);
      return { min, max };
    }
  }

  // 2. Try collective model subcategory price (learned from all orders)
  if (subcategory) {
    try {
      const modelPrice = await packageModel.getSubcategoryPrice(subcategory);
      if (modelPrice) {
        // Use p50 as center, wide range to allow variety
        const center = modelPrice.p50 || modelPrice.avg;
        const min = Math.max(0, Math.round(center * 0.25));
        const max = Math.round(center * 3);
        console.log('[inferPriceRange] collective model:', subcategory, 'p50:', center, '->', min, '-', max);
        return { min, max };
      }
    } catch(e) {}
  }

  // 3. Fall back to customer overall avg
  if (profile && profile.avg_item_price) {
    const avg = profile.avg_item_price;
    const min = Math.max(0, Math.round(avg * 0.2));
    const max = Math.round(avg * 3);
    return { min, max };
  }

  return { min: 0, max: 999999 };
}

function scoreBuyer(profile) {
  if (!profile) return { tier: 'new', discount: 0 };
  const raw = profile.raw || '';
  // Extract 90-day GMV
  const gmvMatch = raw.match(/90-day GMV[:\s]+\$?([\d,]+)/i);
  const gmv = gmvMatch ? parseFloat(gmvMatch[1].replace(',','')) : 0;
  // Extract order count
  const ordersMatch = raw.match(/Orders \(90d\)[:\s]+(\d+)/i);
  const orders = ordersMatch ? parseInt(ordersMatch[1]) : 0;
  if (gmv > 10000 || orders > 20) return { tier: 'vip',     discount: 0.10 };
  if (gmv > 3000  || orders > 8)  return { tier: 'loyal',   discount: 0.05 };
  if (gmv > 500   || orders > 2)  return { tier: 'regular', discount: 0.02 };
  return { tier: 'new', discount: 0 };
}

const { coreFirst, spaceSize, stripDescriptors } = require('./core-first.js');

const SEARCH_FAILURES = { n: 0, last: '' };
// A build during which catalog searches failed: its "unavailable" items are an outage, not the store's stock.
function catalogOutage(before, result) {
  const failed = SEARCH_FAILURES.n - before;
  if (!failed) return null;
  let unav = [];
  unav = Array.isArray(result.unavailable) ? result.unavailable : String(result.unavailable || '').split(', ').filter(Boolean);   // buildPackage returns them comma-joined
  if (result.success === 'true' && !unav.length) return null;
  console.log('[catalog] OUTAGE during build: ' + failed + ' search(es) failed (' + SEARCH_FAILURES.last + ')' + (unav.length ? ' — ' + unav.length + ' item(s) would have been called unavailable: ' + JSON.stringify(unav).slice(0, 200) : ''));
  return { success: false, error: 'CATALOG_UNREACHABLE: the Bevvi catalog returned errors (' + SEARCH_FAILURES.last + ') during this build, so availability is unknown. Do NOT tell the customer any product is unavailable. Say the catalog is not responding right now and ask them to try again in a minute.' };
}
async function searchProducts(location, client, query, limit, minPrice, maxPrice) {
  try {
    // legacy searchCorpProducts or getProducts (rachel/catalog-api.js, CATALOG_API)
    const catQ = Object.assign(location && location.indexOf('zip:') === 0 ? { zip: location.slice(4) } : { location }, { q: query, limit: limit || 10, client: 'bevvibot', min: minPrice, max: maxPrice });
    const cu = CATALOG.catalogUrl(catQ), url = cu.url;
    console.log('[searchProducts]', url);
    // Bevvi's search answers 503/429 in bursts (Sep 30: fast 503s mid-build). Retry twice with backoff; if it
    // still fails, count it — a build that hit failures says the catalog was unreachable instead of calling
    // the products "not available at this store" (SEARCH_FAILURES, checked around buildPackage).
    let res = null, why = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { res = await fetch(url); why = res.ok ? '' : 'HTTP ' + res.status; } catch (e) { res = null; why = e.message; }
      if (res && (res.ok || (res.status < 500 && res.status !== 429))) break;
      if (attempt < 3) { console.log('[searchProducts] ' + why + ' — retry ' + attempt + '/2'); await new Promise(r => setTimeout(r, attempt * 600)); }
    }
    if (!res || !res.ok) { SEARCH_FAILURES.n++; SEARCH_FAILURES.last = why; console.log('[searchProducts] HTTP error:', why, '— gave up (catalog unreachable for ' + JSON.stringify(query) + ')'); return []; }
    const data = CATALOG.rowsFrom(await res.json().catch(() => null), cu.mode, catQ);
    console.log('[searchProducts] results:', Array.isArray(data) ? data.length : 'not array');
    // Every search path (query, recommendation, custom list, menu build) comes through here:
    // rows whose price/name/size look wrong are dropped (logged) and reported to QA Slack.
    return Array.isArray(data) ? await guardCatalog(data, query, location && location.indexOf('zip:') === 0 ? location.slice(4) : location) : [];
  } catch(e) { console.error('[searchProducts] error:', e.message); return []; }
}

// Strip trailing size/pack/volume wording from a search term — confirmed via direct
// API testing that the catalog does literal text matching against product names, and
// shorthand size notation ("750mL", "1L", "6 pack") does NOT match the catalog's actual
// format ("750 ML", "1 L", "6x12 OZ Bottle"), silently returning zero results even for
// genuinely available products (e.g. "Samuel Adams Summer Ale 6 pack" -> nothing,
// "Samuel Adams Summer Ale" -> found immediately).
function stripSizeFromSearchTerm(term) {
  return String(term || '')
    .replace(/\b\d+(\.\d+)?\s*m?[lL]\b/g, '')
    .replace(/\b\d+(\.\d+)?\s*(oz|OZ)\b/g, '')
    .replace(/\b\d+\s*x\s*\d+\s*(oz|OZ|m?[lL])?\b/g, '')
    .replace(/\b(\d+[\s-]?)?pack\b/gi, '')
    .replace(/\bcase\s+of\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Strip accented characters to plain ASCII — confirmed via direct testing that the
// catalog's exact-match search fails when the search term has a diacritic the specific
// catalog entry doesn't (e.g. "Espolòn" with the accent found nothing, "Espolon" without
// it matched immediately) — the catalog is inconsistent about which entries carry accents.
function stripDiacritics(term) {
  return String(term || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// Expand common colloquial brand nicknames to their formal catalog name — confirmed via
// direct testing that "Sam Adams" (how most people naturally refer to the brand) returns
// nothing, while "Samuel Adams" (the catalog's formal name) matches.
var BRAND_NICKNAMES = [
  [/\bsam\s+adams\b/i, 'Samuel Adams'],
  // Spanish drink words -> the catalog's English names. Real bug: "hola, quiero vino tinto"
  // searched "vino tinto" (no match), and the one-word fallback "vino" offered a Vino Nobile
  // and a Moscato as red wine.
  [/\bvinos?\s+tintos?\b/i, 'red wine'], [/\bvinos?\s+blancos?\b/i, 'white wine'],
  // (Not "ron"/"cava": they are parts of real product names — Ron Zacapa, Freixenet Cava.)
  [/\bvinos?\s+rosados?\b/i, 'rose wine'], [/\bvinos?\s+espumosos?\b/i, 'sparkling wine'],
  [/\bcervezas?\b/i, 'beer'], [/\bginebra\b/i, 'gin']
];
function expandBrandNicknames(term) {
  var result = String(term || '');
  BRAND_NICKNAMES.forEach(function(pair) { result = result.replace(pair[0], pair[1]); });
  return result;
}

// The rows carry .searchedAs = the text actually searched when a search-normalize layer changed it (an abbreviation kept,
// or the spell check's retry) — product_query's relevance filter reads it, never the reply (Nov 20: "proseco" found 12
// Proseccos as "prosecco", then the filter dropped all 12 for not containing "proseco").
async function searchWithFallbacks(location, client, name, limit, minPrice, maxPrice) {
  const meta = {};
  const products = await searchWithFallbacksRaw(location, client, name, limit, minPrice, maxPrice, meta);
  const sa = SN.searchedText(name, meta.searchedAs);
  if (Array.isArray(products) && products.length && sa) products.searchedAs = sa;
  return products;
}
async function searchWithFallbacksRaw(location, client, name, limit, minPrice, maxPrice, meta) {
  meta = meta || {};
  const name0 = name;
  const typed = stripDescriptors(spaceSize(expandBrandNicknames(name)));
  name = SN.expandAbbreviations(typed);
  if (name !== typed) meta.searchedAs = name;
  if (stripDescriptors(name0) !== name0) console.log('[search] descriptor words dropped from the search text: ' + JSON.stringify(name0) + ' -> ' + JSON.stringify(name));
  let products = await searchProducts(location, client, name, limit || 10, minPrice, maxPrice);
  if (products.length) return products;
  // The expansion found nothing: the text as typed, once, before any other fallback; the fallbacks below then use it
  // ("Chard Farm Pinot Noir" is a winery, not "chardonnay Farm"). search-normalize.js expansionMissed.
  if (SN.expansionMissed(typed, name, products.length)) {
    name = typed; meta.searchedAs = null;
    products = await searchProducts(location, client, name, limit || 10, minPrice, maxPrice);
    if (products.length) return products;
  }
  // The catalog search needs the possessive apostrophe: "Titos Handmade Vodka 1.75L" -> nothing, "Tito's ..." -> found.
  // Real (Oct 2, DC's Goody thread, SF 94104): "swap the ketel one for titos" -> "Tito's 1.75L isn't available", and a
  // 750 mL Tito's went in instead. Each "<word>s" (no apostrophe) is tried as "<word>'s", up to 2 words.
  const possessive = (String(name).match(/\b[A-Za-z]{3,}s\b/g) || []).filter(w => !/(?:ss|us|is)$/i.test(w)).slice(0, 2);
  for (const w of possessive) {
    const alt = String(name).replace(new RegExp('\\b' + w + '\\b'), w.slice(0, -1) + "'s");
    products = await searchProducts(location, client, alt, limit || 10, minPrice, maxPrice);
    if (products.length) { console.log('[searchWithFallbacks] apostrophe retry succeeded:', JSON.stringify(name), '->', JSON.stringify(alt)); return products; }
  }
  // A plural CATEGORY word finds nothing ("beers" -> 0 rows at 10012, "beer" -> 60): the singular, once (Dec 3, DC's email).
  const CAT_PL = /\b(beers|wines|seltzers|lagers|ipas|ales|stouts|pilsners|ciders|spirits|liquors|tequilas|vodkas|whiskeys|whiskies|bourbons|rums|gins|proseccos|champagnes|chardonnays|cabernets|merlots|rosés|roses)\b/i;
  if (CAT_PL.test(String(name))) {
    const alt = String(name).replace(CAT_PL, w => /whiskies$/i.test(w) ? w.slice(0, -3) + 'y' : w.slice(0, -1));
    products = await searchProducts(location, client, alt, limit || 10, minPrice, maxPrice);
    if (products.length) { console.log('[searchWithFallbacks] singular retry succeeded:', JSON.stringify(name), '->', JSON.stringify(alt)); return products; }
  }
  // Try stripping size/pack wording BEFORE the more aggressive word-count fallbacks
  // below, since it preserves maximum specificity (e.g. keeps "Summer Ale", only
  // drops "6 pack") rather than discarding whole words that might matter for
  // disambiguating between similar products in a crowded catalog.
  const sizeStripped = stripSizeFromSearchTerm(name);
  if (sizeStripped && sizeStripped !== name) {
    products = await searchProducts(location, client, sizeStripped, limit || 10, minPrice, maxPrice);
    if (products.length) {
      console.log('[searchWithFallbacks] size-stripped retry succeeded:', JSON.stringify(name), '->', JSON.stringify(sizeStripped));
      return products;
    }
  }
  const diacriticStripped = stripDiacritics(name);
  if (diacriticStripped && diacriticStripped !== name) {
    products = await searchProducts(location, client, diacriticStripped, limit || 10, minPrice, maxPrice);
    if (products.length) {
      console.log('[searchWithFallbacks] diacritic-stripped retry succeeded:', JSON.stringify(name), '->', JSON.stringify(diacriticStripped));
      return products;
    }
    const bothStripped = stripSizeFromSearchTerm(diacriticStripped);
    if (bothStripped && bothStripped !== diacriticStripped) {
      products = await searchProducts(location, client, bothStripped, limit || 10, minPrice, maxPrice);
      if (products.length) {
        console.log('[searchWithFallbacks] size+diacritic-stripped retry succeeded:', JSON.stringify(name), '->', JSON.stringify(bothStripped));
        return products;
      }
    }
  }
  // The catalog hyphenates ("Coca-Cola", "St-Germain") and the search text doesn't (rachel/catalog-api.js hyphenJoins).
  for (const alt of CATALOG.hyphenJoins(name)) {
    products = await searchProducts(location, client, alt, limit || 10, minPrice, maxPrice);
    if (products.length) { console.log('[searchWithFallbacks] hyphen-join retry succeeded:', JSON.stringify(name), '->', JSON.stringify(alt)); return products; }
  }
  // Zero-result spell check (search-normalize.js): only here, after every exact retry found nothing, never when the
  // search found products. Each typed word -> its closest CATEGORY word (data/search-category-words.json), retried ONCE.
  { const fx = SN.spellFix(name);
    if (fx) {
      products = SN.acceptFix(fx, await searchProducts(location, client, fx.term, limit || 10, minPrice, maxPrice));
      console.log('[searchWithFallbacks] spell-check retry ' + JSON.stringify(name) + ' -> ' + JSON.stringify(fx.term) + ': ' + products.length + ' result(s) kept');
      if (products.length) { meta.searchedAs = fx.term; return products; }
    } }
  // Normalize common category names
  const nameMap = {'champagne': 'champagne', 'prosecco': 'prosecco', 'sparkling wine': 'champagne',
                   'red wine': 'cabernet', 'white wine': 'chardonnay', 'rose': 'rose wine', 'ros\u00e9': 'rose wine'};
  name = nameMap[name.toLowerCase()] || name;
  const simplified = name.replace(/[\u2018\u2019\u0027]/g, '').replace(/[^a-zA-Z0-9 ]/g, ' ').trim();
  if (simplified !== name) {
    products = await searchProducts(location, client, simplified, limit || 10, minPrice, maxPrice);
    if (products.length) return products;
  }
  const words = name.split(' ');
  if (words.length > 2) {
    products = await searchProducts(location, client, words.slice(0,2).join(' '), limit || 10, minPrice, maxPrice);
    if (products.length) return products;
  }
  if (words.length > 1) {
    products = await searchProducts(location, client, words[0], limit || 10, minPrice, maxPrice);
  }
  return products;
}

function formatProduct(p) {
  const classified = classifyProduct(p.name || '');
  return {
    name: p.name || '',
    price: p.salePrice || p.price || 0,
    size: p.size && p.units ? p.size + p.units : '',
    preferred: classified.preferred,
    url: p.url || (p.slug ? 'https://fooda.getbevvi.com/productdetail/' + p.slug : ''),
    upc: p.upc || p.origanlUpc || '',
    product_id: (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || '',
    establishmentId: p.establishmentId || '',
    category: p.category || '',
    in_stock: STOCK.inv(p),   // the store's count (null = unknown) — stock.js
    brand: p.brandinfo || ''
  };
}

async function executeTool(name, input) {
  { const z = input && (input.zip || (input.customer && input.customer.zipcode)); if (z && !ZIP_MAP[z] && !unmappedZipClient[z]) await discoverClientForZip(z); }
  console.log('[shopping-agent] intent:', name, JSON.stringify(input).slice(0, 150));

  if (name === 'product_query') {
    const queries = input.queries || [];
    const zip = input.zip || '';
    const email = input.email || '';
    const loc = resolveLocation(zip);
    if (!loc.kitchen) return { success: false, error: 'No store for zip ' + zip };
    const profile = await getCustomerProfile(email);
    const results = [];
    for (var i = 0; i < queries.length; i++) {
      const q = queries[i];
      // Only apply price filter if explicitly requested — never filter for named product searches
      // A per-query price too ({name, max_price}) — the model sends it there. Nov 10 (DC on Claude Code, "find cheaper rum"):
      // queries:[{name:"Rum 750 ML", max_price:50}] was read only at the top level, so the cap was ignored and the three
      // DEAREST rums came back ($87.99 / $71.49 / $62.69) — Rachel then said Brugal 1888 $62.69 was the cheapest rum here
      // (Bacardí Superior $18.58, Cruzan $18.69 ... are carried). The cap also goes to the search itself, else 12 premium-
      // first rows can hold nothing under it.
      const qMin = parseFloat(q.min_price || input.min_price) || 0, qMax = parseFloat(q.max_price || input.max_price) || 0;
      const priceRange = (qMin || qMax) ? { min: qMin, max: qMax || 999999 } : { min: 0, max: 999999 };
      if (qMin || qMax) console.log('[product_query] ' + JSON.stringify(q.name || q.term || q.label || '') + ' price range $' + qMin + ' - ' + (qMax ? '$' + qMax : 'any'));
      // Support both {name} and {term/label} formats
      // What the customer meant comes from the MODEL's query fields (rule 11, Dec 4): producer ("" = no producer, a kind / style ask),
      // still / sparkling, cheapest. The name is searched as the model wrote it.
      const askedText = String(q.name || q.term || q.label || '');
      const notSparkling = q.still === true;
      const cheapAsk = !!input._cheaperThan || q.cheapest === true;
      const producerGiven = typeof q.producer === 'string';
      const searchName = askedText;
      const fallbacks = q.fallback_terms || [];
      // Fetch at least 12 rows: Bevvi lists a brand's specialty bottles first, so with limit 3
      // "Don Julio Tequila 750 mL" (zip 33409, Sep 29) returned Primavera / Rosado / Alma Miel and
      // never the Blanco or Reposado the customer meant ("regular Don Julio blanco").
      // A kind / type ask ("rose wine", "tequila", "IPA") reads 40 rows so the price spread below is the store's, not 12 rows'.
      const kindAsk = (() => { try { return require(RACHEL_DIR + '/drink-type.js').typeOf({ name: searchName }) !== ''; } catch (e) { return false; } })();
      let raw = await searchWithFallbacks(loc.kitchen, loc.client, searchName, Math.max(q.limit || 5, kindAsk ? 40 : 12), priceRange.min || undefined, qMax || undefined);
      const mainRaw = raw;
      if (!raw.length && (qMin || qMax)) console.log('[product_query] ' + JSON.stringify(searchName) + ' — nothing in the price range');
      // Try fallback terms if main search fails
      for (var fi = 0; fi < fallbacks.length && raw.length === 0; fi++) {
        raw = await searchWithFallbacks(loc.kitchen, loc.client, fallbacks[fi], q.limit || 5);
      }
      // Sort: 1) Price tier (closest to target) 2) Preferred/sponsored 3) Swap history
      let sorted = raw
        .filter(function(p) { const price = p.salePrice || p.price || 0; return price >= priceRange.min && price <= priceRange.max && price > 0; })
        .sort(function(a, b) {
          // 1) Price — higher price first (premium preference)
          const aPrice = a.salePrice || a.price || 0;
          const bPrice = b.salePrice || b.price || 0;
          const priceDiff = bPrice - aPrice;
          // 2) Preferred/sponsored brand — breaks price ties
          const aP = classifyProduct(a.name || '').preferred ? 1 : 0;
          const bP = classifyProduct(b.name || '').preferred ? 1 : 0;
          if (aP !== bP && Math.abs(priceDiff) < aPrice * 0.15) return bP - aP; // within 15% price = same tier
          // 3) Price as primary if significant difference
          return priceDiff;
        });
      // A brand's core expressions (the row is the query plus at most Blanco/Silver/Reposado/...)
      // come before its specialty bottles; price order is kept within each group.
      let coreRank = coreFirst(searchName, sorted);
      // NOTHING at all for a multi-word name: the store may list the wine without its producer AND carry none of the producer's
      // other bottles ("Orin Swift Prisoner" -> no Orin Swift row; the store has "The Prisoner Napa Valley Red Blend": Dec 5
      // full suite, F-0089). Search the trailing name words ("Swift Prisoner", then "Prisoner") and keep only rows that carry
      // every one of them; a single word under 5 letters is never searched alone. Mechanical search fallback, not wording.
      let tailAs = '';
      if (!coreRank.length && !kindAsk && !fallbacks.length) {
        const SMt = require(RACHEL_DIR + '/search-match.js');
        const wordsT = String(searchName).trim().split(/\s+/);
        for (let ti = 1; ti < wordsT.length && !tailAs; ti++) {
          const tail = wordsT.slice(ti).join(' ');
          if (wordsT.length - ti === 1 && tail.replace(/[^a-z]/gi, '').length < 5) break;
          const rowsT = ((await searchWithFallbacks(loc.kitchen, loc.client, tail, Math.max(q.limit || 5, 12))) || [])
            .filter(p => { const pr = p.salePrice || p.price || 0; return pr >= priceRange.min && pr <= priceRange.max && pr > 0; })
            .filter(p => SMt.distinctiveWords(tail).every(w => SMt.carries(p.name, w)));
          if (rowsT.length) {
            tailAs = tail; raw = rowsT; sorted = rowsT.slice().sort((a, b) => (b.salePrice || b.price || 0) - (a.salePrice || a.price || 0)); coreRank = coreFirst(tail, sorted);
            console.log('[product_query] ' + JSON.stringify(searchName) + ' — no row at all; its name words "' + tail + '" alone: ' + rowsT.slice(0, 3).map(p => p.name).join(' | '));
          }
        }
        if (!tailAs && wordsT.length > 1) console.log('[product_query] ' + JSON.stringify(searchName) + ' — no row at all, nor for its trailing name words');
      }
      // Relevance before price (search-match.js, shared with rachel.js): the catalog returns loose word matches, and a
      // price-only order put them first — on the connector "Green Chartreuse" came back as Johnnie Walker Green, "Rioja"
      // as an Argentine Malbec blend (DC, Oct 6). Results that don't carry the query's producer words are dropped; none
      // left = not carried here.
      // The text actually searched when a search-normalize layer changed it ("proseco" -> "prosecco"); the reply keeps the
      // customer's words. Only for the main search's rows (a fallback_terms search is still judged by searchName).
      const matchName = tailAs || (raw === mainRaw && raw.searchedAs) || searchName;
      if (matchName !== searchName) console.log('[product_query] relevance judged on the searched text ' + JSON.stringify(matchName) + ' (typed ' + JSON.stringify(searchName) + ')');
      let rm = require(RACHEL_DIR + '/search-match.js').rankByMatch(producerGiven && !q.producer.trim() ? '' : matchName, coreRank);
      if (tailAs) rm.searchedAs = tailAs;   // rachel.js [not-found] checks the rows against these words
      if (producerGiven && !q.producer.trim()) console.log('[product_query] ' + JSON.stringify(askedText) + ' — the model read no producer: a general ask');
      // A MIXER asked for by name (mixers.js: Coke, OJ, tonic...) with no spirit in the query is never answered with an
      // alcoholic product that carries its word — Oct 8 (connector): "Coca-Cola" -> "Jack Daniel's & Coca-Cola" as found.
      try {
        const MXq = require(RACHEL_DIR + '/mixers.js'), DTq = require(RACHEL_DIR + '/drink-type.js');
        if (MXq.mixersIn(searchName).length && !DTq.typeOf({ name: searchName })) {
          const alc = rm.products.filter(p => DTq.typeOf(p) || /\b(cocktails?|mixed with|spiked|hard|vodka|rum|whiske?y|tequila|gin|bourbon)\b/i.test(p.name || ''));
          if (alc.length) { console.log('[product_query] ' + JSON.stringify(searchName) + ' is a mixer — dropped alcoholic result(s): ' + alc.slice(0, 5).map(p => p.name).join(' | ')); rm.products = rm.products.filter(p => alc.indexOf(p) < 0); if (!rm.products.length) rm.found = false; }
        }
      } catch (e) { console.log('[product_query] mixer check error: ' + e.message); }
      if (rm.unrelated && rm.unrelated.length) console.log('[product_query] ' + JSON.stringify(searchName) + ' — dropped ' + rm.unrelated.length + ' result(s) without "' + rm.key.join(' ') + '": ' + rm.unrelated.slice(0, 5).map(p => p.name).join(' | '));
      // A hyphenated name ("Kendall-Jackson Vintner's Reserve Chardonnay 2024 750ML") is matched literally by the catalog:
      // it returned only the Kendall-Jackson Cabernet (a loose match) and the relevance filter dropped it -> "not carried"
      // while the Chardonnay was on the shelf (Nov 30, DC on Slack: a saved-basket load and "its in stock .. check again" both
      // said out of stock; buildPackage's doSearch already retried unhyphenated). Retry once without the hyphen.
      if (!rm.found && /[A-Za-z]-[A-Za-z]/.test(searchName)) {
        const unhy = searchName.replace(/([A-Za-z])-([A-Za-z])/g, '$1 $2');
        const raw2 = await searchWithFallbacks(loc.kitchen, loc.client, unhy, Math.max(q.limit || 5, 12), priceRange.min || undefined, qMax || undefined);
        const sorted2 = raw2.filter(function(p) { const price = p.salePrice || p.price || 0; return price >= priceRange.min && price <= priceRange.max && price > 0; })
          .sort(function(a, b) { return (b.salePrice || b.price || 0) - (a.salePrice || a.price || 0); });
        const core2 = coreFirst(searchName, sorted2);
        const rm2 = require(RACHEL_DIR + '/search-match.js').rankByMatch(searchName, core2);
        console.log('[product_query] hyphen retry ' + JSON.stringify(searchName) + ' -> ' + JSON.stringify(unhy) + ': ' + raw2.length + ' row(s), ' + (rm2.found ? 'FOUND ' + rm2.products.slice(0, 3).map(p => p.name).join(' | ') : 'still not found'));
        if (rm2.found) { raw = raw2; sorted = sorted2; coreRank = core2; rm = rm2; }
      }
      if (!rm.found && coreRank.length) {
        console.log('[product_query] NOT FOUND ' + JSON.stringify(searchName) + ' — no result carries "' + rm.key.join(' ') + '"');
        results.push({ query: q.name, found: false, products: [], note: 'Not carried at this store. Say only that it is not available here — no comment on the search or its results.' });
        continue;
      }
      // The producer key matched but the wine's own name didn't ("Orin Swift Prisoner" -> only other Orin Swift wines;
      // the store lists "The Prisoner Napa Valley Red Blend" without the producer). Search the missing name words alone
      // and take the rows that carry them; none = not carried, never another bottle of that producer (F-0089, Oct 27).
      const missing = require(RACHEL_DIR + '/search-match.js').missingNameWords(searchName, rm.products);
      if (missing.length) {
        const alone = missing.join(' ');
        let named = [];
        // Same catalog category as the producer's rows ("Johnnie Walker Blue" never becomes Blue Moon beer).
        const cat0 = String((rm.products[0] && rm.products[0].category) || '').toLowerCase();
        // One short word alone ("blue" of "Johnnie Walker Blue") matches unrelated bottles (Blue Chair Bay) — not searched;
        // the producer's other bottles still never stand in for it.
        // A colour word alone is another brand's first word ("Veuve Clicquot Yellow Label" -> "yellow" -> 8 Yellow Tail wines;
        // Dec 9, DC on Slack, 10011): a colour is a label of the producer's bottle, never searched without the producer.
        if (missing.length === 1 && missing[0].length < 5) console.log('[product_query] ' + JSON.stringify(alone) + ' too short to search alone');
        else if (missing.length === 1 && /^(?:yellow|blue|black|white|red|gold|golden|green|silver|orange|pink|purple|gr[ae]y|brown|platinum|blanc|noir|rouge|rose|rosé)$/i.test(missing[0])) console.log('[product_query] ' + JSON.stringify(alone) + ' is a colour — not searched without the producer (another brand starts with it)');
        else try {
          named = ((await searchWithFallbacks(loc.kitchen, loc.client, alone, Math.max(q.limit || 5, 12))) || [])
            .filter(p => { const pr = p.salePrice || p.price || 0; return pr >= priceRange.min && pr <= priceRange.max && pr > 0; })
            .filter(p => missing.every(w => require(RACHEL_DIR + '/search-match.js').carries(p.name, w)))
            .filter(p => !cat0 || !p.category || String(p.category).toLowerCase() === cat0);
        } catch (e) { console.log('[product_query] name-word search failed for ' + JSON.stringify(alone) + ': ' + e.message); }
        if (named.length) {
          console.log('[product_query] ' + JSON.stringify(searchName) + ' — no result carries "' + missing.join(' ') + '" (dropped ' + rm.products.slice(0, 5).map(p => p.name).join(' | ') + '); searched "' + alone + '" alone: ' + named.slice(0, 5).map(p => p.name).join(' | '));
          rm.products = coreFirst(alone, named);
          rm.searchedAs = alone;   // rachel.js [not-found] checks the rows against these words, not the producer key
        } else {
          console.log('[product_query] NOT FOUND ' + JSON.stringify(searchName) + ' — no result carries "' + missing.join(' ') + '" (dropped ' + rm.products.slice(0, 5).map(p => p.name).join(' | ') + '), nor a search for it alone');
          results.push({ query: q.name, found: false, products: [], note: 'Not carried at this store. Say only that it is not available here — no comment on the search or its results.' });
          continue;
        }
      }
      // A generic beer ask ("Beer", "a beer", "IPA") is never answered with a cider (Nov 10 connector: "add a beer" offered
      // Stella Artois Cidre as a second case of beer). Same pattern as the builder's beer slot (functions.js CIDER_RE).
      if (/\b(beers?|lagers?|ipas?|ales?|pilsners?|stouts?)\b/i.test(searchName) && !/\b(ciders?|cidres?|sidras?)\b/i.test(searchName)) {
        const ci = rm.products.filter(p => /\b(ciders?|cidres?|cidras?|sidras?|sidres?)\b/i.test(p.name || ''));
        if (ci.length && ci.length < rm.products.length) { console.log('[product_query] ' + JSON.stringify(searchName) + ' is a beer ask — dropped cider(s): ' + ci.map(p => p.name).join(' | ')); rm.products = rm.products.filter(p => ci.indexOf(p) < 0); }
        // ...nor a flavoured malt drink / RTD the catalog files under Beer, unless the ask names one (Dec 3, DC's email: "a
        // different type of beer ... 12 pack" offered Simply Spiked + Cayman Jack margaritas, "Those are not Beers").
        const BSq = require(RACHEL_DIR + '/beer-styles.js');
        if (!BSq.isMaltDrink(searchName)) {
          const md = rm.products.filter(p => BSq.isMaltDrink(p));
          if (md.length) { console.log('[product_query] ' + JSON.stringify(searchName) + ' is a beer ask — dropped flavoured malt drink(s): ' + md.map(p => p.name).join(' | ')); rm.products = rm.products.filter(p => md.indexOf(p) < 0); }
        }
        // A GENERIC beer ask ("beer 12 pack", "a different type of beer") that leaves few rows: the store's own "beer" rows, real
        // beers only, in the pack size asked (Dec 3 staging: "beer 12 pack" left one Samuel Adams 24-pack while Heineken, Corona,
        // Modelo, Peroni 12-packs are carried).
        const genericBeer = /^\s*(?:(?:a|an|any|some|other|another|different|new|cold|good|nice|popular|type|kind|style|of)\s+)*beers?\b(?:\s+(?:\d{1,2}\s*-?\s*(?:packs?|pk)|packs?|cans?|bottles?|options?))*\s*$/i.test(String(searchName || ''));
        if (genericBeer && rm.products.length < 4) {
          const packAsk = +((String(searchName).match(/\b(\d{1,2})\s*-?\s*(?:packs?|pk)\b/i) || [])[1] || 0);
          const packOfP = p => { const m = (String(p.name || '') + ' ' + String(p.sizeStr || p.size || '')).match(/(\d+)\s*x\s*\d/i); return m ? +m[1] : 1; };
          let more = []; try { more = await searchWithFallbacks(loc.kitchen, loc.client, 'beer', 60) || []; } catch (e) {}
          const have = new Set(rm.products.map(p => p.name));
          more = more.filter(p => !have.has(p.name) && BSq.isBeerRow(p) && !/\b(?:ciders?|cidres?|gift|sampler)\b/i.test(p.name || '') && !require(RACHEL_DIR + '/drink-type.js').isNA(p));
          const atPack = packAsk ? more.filter(p => packOfP(p) >= packAsk) : more;
          rm.products = rm.products.concat(atPack.length ? atPack : more);
          console.log('[product_query] ' + JSON.stringify(searchName) + ' is a generic beer ask with few rows — added ' + (atPack.length ? atPack : more).length + ' beer(s) from the store\'s "beer" rows' + (packAsk ? ' (' + packAsk + '+ packs)' : ''));
        }
      }
      // WINE KIND (drink-type.js): "rose wine" / "red wine" / "white wine" with no sparkling word = still wines of that kind when
      // the store has any (Dec 4: "rose wine" came back Moët / Moët / Ruinart and Rachel said the store had only sparkling rosé
      // — VieVité, Wölffer, Miraval, Gérard Bertrand, Hampton Water were in the same 12 rows). A sparkling ask keeps sparkling.
      // General = no producer named: no key words, or only kind / type words ("rose", "tequila").
      const DTg = require(RACHEL_DIR + '/drink-type.js');
      const generalAsk = producerGiven ? !q.producer.trim() : (!(rm.key && rm.key.length) || rm.key.every(w => DTg.typeOf({ name: w }) !== ''));
      try {
        const DTk = DTg;
        const kind = DTk.typeOf({ name: searchName });
        const wantsBubbles = q.sparkling === true || kind === 'sparkling';
        if (['rose', 'red', 'white'].includes(kind) && !wantsBubbles && generalAsk && rm.products.length) {
          const same = rm.products.filter(p => DTk.typeOf(p) === kind && !/liquor|spirit|beer|seltzer|mixer/i.test(String(p.category || ''))), other = rm.products.filter(p => same.indexOf(p) < 0);
          if (same.length && other.length) { console.log('[product_query] ' + JSON.stringify(askedText) + ' is ' + (notSparkling ? 'a still ' : 'a ') + kind + ' wine ask — left out ' + other.length + ' of another kind: ' + other.slice(0, 5).map(p => p.name + ' (' + (DTk.typeOf(p) || '?') + ')').join(' | ')); rm.products = same; }
        }
      } catch (e) { console.log('[product_query] wine kind check error: ' + e.message); }
      // A GENERAL ask (no producer named: "rose wine", "IPA", "tequila") shows a SPREAD of the price range, cheapest first, up
      // to 6 — not the 3 dearest (Dec 4: the 3 dearest rosés were all Champagne; "cheapest first" was then written over
      // $24.19 / $20.89 / $28.59 and the $20.88 Hampton Water never shown). Named products keep their relevance order.
      let generalSpread = false;
      if (generalAsk && rm.products.length > 1) {
        const pr = p => parseFloat(p.salePrice || p.price) || 0;
        // 750 mL by default for wine / spirits when no size is asked (DC, Dec 1) — the spread is taken from the 750s when 3+ exist.
        const sizeAsked = /\b\d+(?:\.\d+)?\s*(?:ml|l|lt|liters?|litres?|oz)\b|\b(?:magnum|half bottle|split|mini|nip|handle|fifth|pack|case|can|cans)\b/i.test(askedText);
        const is750r = p => /\b750\s*ml\b/i.test(String(p.name || '') + ' ' + String(p.sizeStr || '') + ' ' + String(p.size || '') + ' ' + String(p.units || '')) || (Number(p.size) === 750 && /^ml$/i.test(String(p.units || '')));
        const wsRow = p => !/beer|seltzer|mixer|non-?alc|water|soda|juice/i.test(String(p.category || ''));
        let pool = rm.products;
        if (!sizeAsked) { const p750 = pool.filter(p => wsRow(p) && is750r(p)); if (p750.length >= 3 && p750.length < pool.length) { console.log('[product_query] general ask ' + JSON.stringify(askedText) + ' — 750 mL bottles only (no size asked): left out ' + (pool.length - p750.length) + ' other size(s)'); pool = p750; } }
        const asc = pool.slice().sort((a, b) => pr(a) - pr(b));
        const n = Math.max(q.limit || 3, 6);
        let pick = asc;
        if (asc.length > n) {
          if (cheapAsk) pick = asc.slice(0, n);
          else { const idx = new Set(); for (let k = 0; k < n; k++) idx.add(Math.round(k * (asc.length - 1) / (n - 1))); pick = [...idx].sort((a, b) => a - b).map(k => asc[k]); }
        }
        rm.products = pick; generalSpread = true;
        console.log('[product_query] general ask ' + JSON.stringify(askedText) + ' — ' + pick.length + ' of ' + asc.length + ', ' + (cheapAsk ? 'cheapest' : 'spread over the price range') + ', cheapest first: ' + pick.map(p => p.name + ' $' + pr(p)).slice(0, 6).join(' | '));
      }
      // 750 mL is the DEFAULT for wine and spirits when the ask names no size (DC, Dec 1): a product's 750 mL comes before its
      // other sizes (Tito's 750 before Tito's 1.75 L); different products keep their relevance order.
      if (!/\b\d+(?:\.\d+)?\s*(?:ml|l|lt|liters?|litres?|oz)\b|\b(?:magnum|half bottle|split|mini|nip|handle|fifth)\b/i.test(String(q.name || '')) && rm.products.length > 1) {
        const szKey = p => String((p && p.name) || '').toLowerCase().replace(/\s*[-—]?\s*\d+(?:\.\d+)?\s*(?:ml|l|oz)\b.*$/i, '').replace(/[^a-z0-9]/g, '');
        const is750 = p => /\b750\s*ml\b/i.test(String(p.name || '') + ' ' + String(p.size || '') + ' ' + String(p.units || '') + ' ' + String(p.sizeStr || '')) || (Number(p.size) === 750 && /^ml$/i.test(String(p.units || '')));
        const wineSpirit = p => !/beer|seltzer|mixer|non-?alc/i.test(String(p.category || ''));
        const first = {};
        rm.products.forEach((p, i) => { const k = szKey(p); if (wineSpirit(p) && is750(p) && first[k] === undefined) first[k] = i; });
        const ord = rm.products.map((p, i) => ({ p, at: (wineSpirit(p) && !is750(p) && first[szKey(p)] !== undefined && first[szKey(p)] > i) ? first[szKey(p)] + 0.5 + i / 1e4 : i }));
        ord.sort((x, y) => x.at - y.at);
        const moved = ord.some((o, i) => o.p !== rm.products[i]);
        if (moved) { rm.products = ord.map(o => o.p); console.log('[product_query] 750 mL first (no size asked): ' + JSON.stringify(searchName) + ' -> ' + rm.products.slice(0, 3).map(p => p.name).join(' | ')); }
      }
      // STOCK (stock.js, DC Nov 14) when the ask carries a quantity: a product the customer NAMED (producer words) that the
      // store has too few of is still shown, with what it has + similar products that cover the rest (stock); a GENERIC ask
      // ("vodka", "a red wine") shows only products the store has enough of.
      const qQty = parseInt(q.quantity || q.qty || input.quantity, 10) || 0;
      let stockOut = null;
      if (qQty > 1 && rm.products.length) {
        if (rm.key && rm.key.length) {
          const top = rm.products[0], have = STOCK.inv(top);
          if (have !== null && have < qQty) {
            const need = qQty - have, topR = STOCK.rowOf(top);
            const pool = (await searchWithFallbacks(loc.kitchen, loc.client, STOCK.termFor(topR), 40)).map(STOCK.rowOf);
            const sim = STOCK.similar(topR, pool, need, { knownOnly: !STOCK.isPlaceholderStore(top.establishmentId) }).slice(0, 3);   // a known count, except at a placeholder store
            console.log('[product_query] [stock] ' + top.name + ': asked ' + qQty + ', the store has ' + have + '; similar for the other ' + need + ': ' + (sim.map(o => o.name + ' (' + (o.inventory === null ? '?' : o.inventory) + ')').join(', ') || 'none'));
            stockOut = { product: top.name, asked: qQty, available: have, need, similar: sim.map(o => formatProduct(o._raw)) };
          }
        } else {
          const ok = rm.products.filter(p => STOCK.enough(p, qQty));
          if (ok.length < rm.products.length) console.log('[product_query] [stock] ' + JSON.stringify(searchName) + ' x' + qQty + ' — left out ' + (rm.products.length - ok.length) + ' with fewer in stock: ' + rm.products.filter(p => ok.indexOf(p) < 0).slice(0, 5).map(p => p.name + ' (' + STOCK.inv(p) + ')').join(' | '));
          rm.products = ok;
        }
      }
      const filtered = rm.products.slice(0, generalSpread ? Math.max(q.limit || 3, 6) : (q.limit || 3)).map(formatProduct);
      results.push(Object.assign({ query: q.name, found: filtered.length > 0, products: filtered }, rm.searchedAs ? { searched_as: rm.searchedAs } : {},
        stockOut ? { stock: stockOut, stock_note: STOCK.noteFor([{ name: stockOut.product, asked: qQty, available: stockOut.available, need: stockOut.need, similar: stockOut.similar }], { search: true }) } : {},
        !filtered.length && qQty > 1 && !(rm.key && rm.key.length) ? { stock_note: 'Nothing matching "' + searchName + '" has ' + qQty + ' in stock at this store right now.' } : {}));
    }
    // Save first product as basket for proposal/order reuse — but ONLY if there isn't
    // already a multi-item basket in progress, since overwriting a real multi-item order
    // with a single search result (e.g. a routine follow-up availability check) would
    // silently destroy the rest of the customer's order.
    // A pick list (more than one product shown) is never saved: the customer has not chosen yet. Dec 16 (DC's Liquid Lab
    // email): "something higher end?" listed La Marca / Mionetto Superiore / Santa Margherita, the first was saved here as a
    // 1-bottle basket, Rachel's proposal step reloaded it, and the PDF said "1x La Marca" for a 3-case order. Rachel's own
    // capture (server.js [product-discussed]) already skips pick lists; this save undid it through gbrain.
    const shownCount = results.reduce((n, r) => n + ((r && r.products) || []).length, 0);
    if (shownCount > 1 && input.email) console.log('[shopping-agent] basket NOT saved — a pick list of ' + shownCount + ' products, the customer has not chosen');
    if (shownCount === 1 && results[0].products && results[0].products.length > 0 && input.email) {
      try {
        const { saveBasket, getPackage } = require(RACHEL_DIR + '/gbrain.js');
        let existingCount = 0;
        try {
          const existing = await getPackage(input.email, input.channel || 'slack');
          if (existing) {
            const existingItems = typeof existing === 'string' ? JSON.parse(existing) : existing;
            existingCount = Array.isArray(existingItems) ? existingItems.length : 0;
          }
        } catch(e) {}
        // a one-line basket too (Dec 16: 36x Mionetto must not become 1x of whatever is searched next; server.js does the same)
        if (existingCount > 0) {
          console.log('[shopping-agent] skipped basket overwrite — existing basket (' + existingCount + ' item(s)) preserved for:', input.email);
        } else {
          const firstProduct = results[0].products[0];
          const basketItem = [{ name: firstProduct.name, price: firstProduct.price || firstProduct.salePrice || 0, qty: 1, size: firstProduct.size || '', category: firstProduct.category || 'wine', url: firstProduct.url || '', product_id: firstProduct.product_id || '', upc: firstProduct.upc || '', establishmentId: firstProduct.establishmentId || '' }];
          await saveBasket(input.email, JSON.stringify(basketItem), '', input.channel || 'slack');
          console.log('[shopping-agent] product saved to basket for:', input.email);
        }
      } catch(e) { console.error('[shopping-agent] basket save error:', e.message); }
    }
    return { success: true, results: results, kitchen: loc.kitchen, client: loc.client, store: friendlyStore(loc.kitchen), buyer_tier: scoreBuyer(profile).tier };
  }

  // The package's ready-made sentences from its FINAL items (rachel/package-facts.js, Oct 21): drinks per person (shown with
  // every package, appended in code), the "why that many drinks" answer, the WINE heading with its red/white/sparkling counts.
  function eventFacts(items, inp, targetDrinks) {
    try {
      const f = require(RACHEL_DIR + '/package-facts.js').packageFacts(items, { guests: inp.guests, hours: inp.hours, drinksPerPerson: inp.drinks_per_person, targetDrinks });
      if (f.drinks_statement) console.log('[package-facts] ' + f.delivered_drinks + ' drinks delivered (target ' + targetDrinks + ') — ' + f.drinks_statement + (f.wine_heading ? ' | ' + f.wine_heading : ''));
      return { drinks_statement: f.drinks_statement, why_drinks_statement: f.why_drinks_statement, wine_heading: f.wine_heading };
    } catch (e) { console.error('[package-facts] error:', e.message); return {}; }
  }
  if (name === 'menu_build') {
    const loc = resolveLocation(input.zip || '');
    if (!loc.kitchen) return { success: false, error: 'No store for zip ' + input.zip };
    const profile = await getCustomerProfile(input.email);
    const buyer = scoreBuyer(profile);
    let pkgType = input.package_type || '5';
    if (input.categories) {
      const cats = input.categories.map(function(c) { return c.toLowerCase(); });
      const hasS = cats.some(function(c) { return c.includes('spirit') || c.includes('liquor'); });
      const hasW = cats.some(function(c) { return c.includes('wine'); });
      const hasB = cats.some(function(c) { return c.includes('beer'); });
      if (hasS && hasW && hasB) pkgType = '5';
      else if (hasS && hasW) pkgType = '6';
      else if (hasS && hasB) pkgType = '7';
      else if (hasW && hasB) pkgType = '4';
      else if (hasS) pkgType = '1';
      else if (hasB) pkgType = '2';
      else if (hasW) pkgType = '3';
    }
    const { buildPackage } = require(RACHEL_DIR + '/functions.js');
    // A customer-driven category percentage split (e.g. "20% wine, 30% beer,
    // 50% hard seltzer") overrides the auto-detected package_type entirely —
    // it's a fundamentally different allocation mode (arbitrary user percentages
    // + per-category brand allowlists + direct price targets, vs. the fixed
    // lookup table pkgType otherwise uses).
    const effectivePkgType = input.category_splits ? 'SPLIT' : pkgType;
    const failBefore = SEARCH_FAILURES.n;
    const result = await buildPackage({
      guests: input.guests, hours: input.hours,
      drinks_per_person: input.drinks_per_person || 0,
      total_budget: input.budget || (input.category_splits ? 999999 : undefined), fees: input.fees || null,
      package_type: effectivePkgType,
      kitchen_location: loc.kitchen,
      zip: input.zip || '',
      client_name: loc.client,
      category_splits: input.category_splits || '',
      serving_mix: input.serving_mix || '',   // customer's "what will they drink most" answer
      mixed_drinks: !!(input.mixed_drinks || (input.mixers && input.mixers.length)),   // event-ceiling.js: mixing-grade spirits
      category_brands: input.category_brands || '',
      wine_price_target: input.wine_price_target || 0,
      beer_max_price: input.beer_max_price || input.max_price || 0,
      seltzer_max_price: input.seltzer_max_price || 0,
      wine_max_price: input.wine_max_price || 0, wine_min_price: input.wine_min_price || 0,
      spirit_max_price: input.spirit_max_price || 0, spirit_min_price: input.spirit_min_price || 0,
      beer_pack_size: input.beer_pack_size || 0,
      min_bottle_ml: input.min_bottle_ml || 0,     // rachel/bottle-size.js: "only 750 mL or larger" (Nov 9)
      exact_bottle_ml: input.exact_bottle_ml || 0, // rachel/bottle-only.js: "use only 750 ml bottles" (Nov 18)
      keep_named_qty: !!input.keep_named_qty,      // rachel/stock.js enforce keepNamed: the customer insisted on the count (Dec 8)
      no_wine_types: input.no_wine_types || null,   // rachel/wine-coverage.js: "no sparkling, only red and white" (Nov 18)
      spirit_types: input.spirit_types || null,   // rachel/event-prefs.js: the spirits the customer asked for (Oct 9)
      spirit_brands: input.spirit_brands || null, // rachel/spirit-brands.js: "use high west for bourbon" kept on a rebuild (F-0288)
      wine_lean: input.wine_lean || '',            // rachel/event-wishes.js: "more white than red" (Oct 21)
      mix_bias: input.mix_bias || '',              // rachel/event-wishes.js: "more beer than wine", "heavy on the spirits"
      beer_style: input.beer_style || null,       // rachel/event-prefs.js: the beer style asked for, closest family first
      // "Beer/Seltzers", "hard_seltzer", "RTDs" (Nov 25, DC on Slack: categories ["beer","hard_seltzer"] built beer only and
      // the reply said no seltzers were carried — the flag was never passed, White Claw / High Noon were on the shelf)
      hard_seltzer: (Array.isArray(input.categories) && input.categories.some(c => /seltzer|rtd|ready[ _-]?to[ _-]?drink|claw|high ?noon/i.test(String(c))))
        || (() => { try { const cb = typeof input.category_brands === 'string' ? JSON.parse(input.category_brands || '{}') : (input.category_brands || {}); return !!(cb.seltzer || cb.hard_seltzer || cb.rtd); } catch (e) { return false; } })() ? 'true' : ''
    });
    { const outage = catalogOutage(failBefore, result); if (outage) return outage; }
    if (result.success !== 'true') return { success: false, error: result.error };

    // MIXERS the customer named (rachel/mixers.js, DC Oct 7): added in code, sized to the spirit drinks (~4 oz of mixer each,
    // split across the mixers), before the budget upgrades so they count against the budget. One the store doesn't carry is
    // reported in mixers_not_carried — the reply says so plainly, never a question.
    const mixersNotCarried = [];
    if (Array.isArray(input.mixers) && input.mixers.length) {
      try {
        const { MIXERS } = require(RACHEL_DIR + '/mixers.js');
        const items0 = JSON.parse(result.line_items || '[]');
        let spiritDrinks = 0; try { spiritDrinks = +(JSON.parse(result.category_needs || '{}').spirits) || 0; } catch (e) {}
        if (!spiritDrinks) spiritDrinks = Math.round((+result.total_drinks || (input.guests || 0) * 3) / 2);
        const perMixerMl = spiritDrinks * 118 / input.mixers.length;
        const mlOf = (t) => { t = String(t || '').toLowerCase(); let m = t.match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*(ml|l|oz)\b/); let n = 1;
          if (m) { n = +m[1]; m = [null, m[2], m[3]]; } else m = t.match(/(\d+(?:\.\d+)?)\s*(ml|l|oz|liter|litre)\b/);
          if (!m) return 0; const v = +m[1], u = m[2]; return n * (u === 'ml' ? v : u === 'oz' ? v * 29.57 : v * 1000); };
        const ALC = /\b(vodka|rum|gin|tequila|whiske?y|bourbon|liqueur|wine|beer|seltzer|hard|spiked|cocktail|margarita|nutrl|ipa|lager|ale)\b/i;
        for (const key of input.mixers) {
          const mx = MIXERS.find(m => m.key === key); if (!mx) continue;
          const cands = (await searchWithFallbacks(loc.kitchen, loc.client, mx.search, 20))
            .map(p => ({ name: p.name, price: p.salePrice || p.price || 0, upc: p.upc || '', url: p.url || '', product_id: (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || '',
              establishmentId: p.establishmentId || '', size: (p.size && p.units ? p.size + p.units : (p.sizeStr || '')), ml: mlOf(p.name) || mlOf(p.size && p.units ? p.size + ' ' + p.units : p.sizeStr) }))
            .filter(p => p.price > 0 && p.ml > 0 && mx.re.test(p.name) && !ALC.test(p.name.replace(/\bginger\s+(beer|ale)\b/gi, ' ')) && (key === 'diet_cola' || !/\b(diet|zero)\b/i.test(p.name)));
          if (!cands.length) { mixersNotCarried.push(mx.label); console.log('[menu_build] mixer NOT CARRIED here: ' + mx.label + ' (searched "' + mx.search + '")'); continue; }
          cands.sort((a, b) => (a.price / a.ml) - (b.price / b.ml));   // best value per ml (a 2 L over cans)
          const pick = cands[0], qty = Math.max(1, Math.ceil(perMixerMl / pick.ml));
          items0.push({ label: 'Mixer: ' + mx.label, name: pick.name, qty, price: pick.price, size: pick.size, url: pick.url, product_id: pick.product_id, establishmentId: pick.establishmentId, upc: pick.upc, category: 'mixer' });
          console.log('[menu_build] mixer added: ' + qty + 'x ' + pick.name + ' $' + pick.price + ' (' + Math.round(perMixerMl) + ' ml for ~' + spiritDrinks + ' spirit drinks / ' + input.mixers.length + ' mixer(s))');
        }
        result.line_items = JSON.stringify(items0);
        { const t = Math.round(items0.reduce((sum, p) => sum + p.qty * p.price, 0) * 100) / 100;   // totals with the mixers (the upgrade pass may not run)
          result.product_total = t.toFixed(2); result.estimated_tax = (Math.round(t * 0.10 * 100) / 100).toFixed(2); result.estimated_service = result.estimated_tax;
          result.estimated_tip = (Math.round(t * 0.05 * 100) / 100).toFixed(2); result.estimated_grand_total = (t * 1.25 + 25).toFixed(2); }
      } catch (e) { console.error('[menu_build] mixers error:', e.message); }
    }
    if (mixersNotCarried.length) result.mixers_not_carried = mixersNotCarried.join(', ');
    if (input.mixers_default && Array.isArray(input.mixers) && input.mixers.length) {   // "mixers" without names -> the standard set (mixers.js)
      try { const MXd = require(RACHEL_DIR + '/mixers.js'), lbls = MXd.MIXERS.filter(m => input.mixers.includes(m.key) && !mixersNotCarried.includes(m.label)).map(m => m.key);
        if (lbls.length) result.mixers_note = MXd.defaultMixersNote(lbls); } catch (e) {}
    }
    const { eventCeiling } = require(RACHEL_DIR + '/event-ceiling.js');
    const mixedEv = !!(input.mixed_drinks || (input.mixers && input.mixers.length));
    // Price scaling: upgrade products to fill budget
    const swaps = [];
    if (input.budget && input.budget > 0) {
      const items = JSON.parse(result.line_items || '[]');
      const productBudget = require(RACHEL_DIR + '/budget-fees.js').productBudget(input.budget, input.fees);
      const currentTotal = items.reduce(function(sum, p) { return sum + p.qty * p.price; }, 0);
      const remaining = productBudget - currentTotal;
      if (remaining > 30 && items.length > 0) {
        // BUDGET-SAFE UPGRADE. Real bug: the first build overshot the budget (e.g.
        // \$2,750 on \$2,500) and only the rebuild corrected it. Two flaws: (1)
        // budget was split EVENLY per line (productBudget / items.length), blind to
        // quantity — a 3-bottle tequila got the same \$220 as 24 bottles of wine, so
        // small lines inflated far past their fair share; (2) each line was upgraded
        // independently with no check that the SUM still fit. Now: distribute the
        // REMAINING headroom proportionally to each line's current spend, and verify
        // the running total after every upgrade — stop the moment the cap is reached.
        const usedNamesPass1 = new Set(items.map(function(p) { return p.name; }));
        let runningTotalUp = currentTotal;
        for (var ii = 0; ii < items.length; ii++) {
          const item = items[ii];
          if (item.category === 'mixer') continue;   // mixers are never upgraded
          if (/\bmi[ -]?campo\b/i.test(item.name || '')) continue;   // tequila stays Mi Campo (rachel/mi-campo.js, DC)
          if (customerNamedLine(item)) { console.log('[shopping-agent] upgrade SKIPPED for ' + item.name + ' — the customer named it (' + item.label + ')'); continue; }
          const lineSpend = item.qty * item.price;
          const headroomLeft = productBudget - runningTotalUp;
          if (headroomLeft <= 30) break;
          // This line's fair share of the remaining headroom, by its share of spend.
          const share = runningTotalUp > 0 ? lineSpend / runningTotalUp : 1 / items.length;
          const lineBudget = lineSpend + headroomLeft * share;
          const targetPrice = lineBudget / item.qty;
          if (targetPrice > item.price * 1.3) {
            // Use item label (Red Wine/White Wine) for precise subcategory search
            const itemLabel = (item.label || item.category || '').toLowerCase();
            const searchTerm = itemLabel === 'red wine' ? 'Red Wine' :
              itemLabel === 'white wine' ? 'White Wine' :
              itemLabel.includes('champagne') ? 'champagne' :
              itemLabel.includes('beer') || itemLabel.includes('lager') ? 'beer' :
              (item.label || item.name).split(' ').slice(0,2).join(' ');
            const candidates = await searchWithFallbacks(loc.kitchen, loc.client, searchTerm, 20);
            const better = candidates
              .map(function(p) { return { inventory: STOCK.inv(p), name: p.name, price: p.salePrice||p.price||0, upc: p.upc||'', url: p.url||'', product_id:(p.corpProductFilter&&p.corpProductFilter.corpProductId)||p.id||'', establishmentId: p.establishmentId||'', subcategory: p.subCategory||p.subcategory||item.subcategory||'', size: (p.size&&p.units?p.size+p.units:(p.sizeStr||'')) }; })
              .filter(function(p) {
                const n=(p.name||'').toLowerCase();
                const sub=(p.subCategory||p.subcategory||'').toLowerCase();
                if (p.price <= item.price || p.price > targetPrice || usedNamesPass1.has(p.name)) return false;
                if (!STOCK.enough(p, item.qty)) return false;   // never upgrade to a product the store has too few of (stock.js)
                { const ceil = eventCeiling(item.category, item.label, mixedEv); if (ceil && p.price > ceil) return false; }   // event ceiling (event-ceiling.js)
                // Same bottle/pack size only — an upgrade is a better product, not a bigger bottle at the
                // same qty. Real bug (event-serving-mix): 2x Mi Campo 750 mL became 2x Cazadores 1.75 L and
                // the line kept size '750 ML', so the supply check counted 48 spirit servings for ~95.
                { const was = sizeKey(item.name) || sizeKey(item.size), now = sizeKey(p.name) || sizeKey(p.size); if (was && now !== was) return false; }   // name first: catalog size fields can be wrong ('Belvedere Vodka - 1 L' has size 750 ML)
                // No flavoured/spiced upgrade for a classic spirit (real bug: Mi Campo Blanco -> Ghost Blanco Spicy).
                { const FLV = /\b(coconut|vanilla|citrus|citron|mandrin|mandarin|peach|mango|pineapple|berry|raspberry|strawberry|cherry|apple|pear|poire|apricot|melon|banana|pomegranate|elderflower|hibiscus|lavender|lemon|lime|orange|grapefruit|watermelon|cucumber|pepper|jalape[nñ]o|spicy|honey|cinnamon|chocolate|espresso|coffee|caramel|salted|whipped|cake|flavou?red|infused)\b/i; if (FLV.test(p.name || '') && !FLV.test(item.name || '')) return false; }
                // A spirit stays its spirit type (live, Oct 21: pass 2 upgraded Silent Pool Gin to Mijenta Reposado Tequila).
                if (String(item.category || '').toLowerCase() === 'spirits') { const ST = require(RACHEL_DIR + '/spirit-type.js'), tW = ST.spiritType(item.label + ' ' + item.name); if (tW && ST.spiritType(p.name) !== tW) return false; }
                if (n.includes('port') || sub.includes('port') || n.includes('tawny') || n.includes('sherry') || n.includes('sake') || sub.includes('fortified')) return false;
                if (itemLabel === 'red wine' && sub && !sub.includes('red') && !sub.includes('cabernet') && !sub.includes('merlot') && !sub.includes('pinot noir') && !sub.includes('blend') && !sub.includes('chianti') && !sub.includes('bordeaux') && !sub.includes('barolo')) return false;
                if (itemLabel === 'white wine' && sub && (sub.includes('red') || sub.includes('champagne') || sub.includes('sparkling') || sub.includes('sake') || sub.includes('port'))) return false;
                return true;
              })
              .sort(function(a,b) { return b.price - a.price; });
            if (better.length > 0) {
              const best = better[0];
              // Enforce the cap: only apply if the new total still fits the product budget.
              const newLineSpend = item.qty * best.price;
              if (runningTotalUp - lineSpend + newLineSpend > productBudget) { continue; }
              console.log('[shopping-agent] menu_build upgrading', item.name, '$'+item.price, '->', best.name, '$'+best.price, '(running total', (runningTotalUp - lineSpend + newLineSpend).toFixed(2), '/', productBudget + ')');
              swaps.push({ from: item.name, to: best.name, label: item.label || item.category });
              usedNamesPass1.delete(item.name);
              Object.assign(item, best);
              usedNamesPass1.add(item.name);
              runningTotalUp = runningTotalUp - lineSpend + newLineSpend;
            }
          }
        }
        // Second pass: use remaining budget to upgrade cheapest items further
        let runningTotal2 = items.reduce(function(sum,p) { return sum+p.qty*p.price; }, 0);
        let remaining2 = productBudget - runningTotal2;
        const usedNames = new Set(items.map(function(p) { return p.name; }));
        if (remaining2 > 30) {
          const byPrice = items.slice().sort(function(a,b) { return a.price - b.price; });
          for (var jj = 0; jj < byPrice.length && remaining2 > 30; jj++) {
            const item = byPrice[jj];
            const itemCat2 = (item.category || item.label || '').toLowerCase();
            // Skip beer upgrades — keep beer as beer
            if (itemCat2.includes('beer') || itemCat2.includes('lager') || itemCat2.includes('ale')) continue;
            if (/^mixer/.test(itemCat2)) continue;
            if (/\bmi[ -]?campo\b/i.test(item.name || '')) continue;   // tequila stays Mi Campo (rachel/mi-campo.js, DC)
          if (customerNamedLine(item)) { console.log('[shopping-agent] upgrade SKIPPED for ' + item.name + ' — the customer named it (' + item.label + ')'); continue; }
            const maxForItem = item.price + remaining2 / item.qty;
            const itemLabel2 = (item.label || item.category || '').toLowerCase();
            const term2 = itemLabel2 === 'red wine' ? 'Red Wine' :
                          itemLabel2 === 'white wine' ? 'White Wine' :
                          itemLabel2.includes('champagne') ? 'champagne' :
                          itemLabel2.includes('beer') || itemLabel2.includes('lager') ? 'beer' :
                          (item.label||item.name).split(' ').slice(0,2).join(' ');
            const cands2 = await searchProducts(loc.kitchen, loc.client, term2, 50, item.price + 1, maxForItem);
            const best2 = cands2.map(function(p) { return {inventory:STOCK.inv(p),name:p.name,price:p.salePrice||p.price||0,upc:p.upc||'',url:p.url||'',product_id:(p.corpProductFilter&&p.corpProductFilter.corpProductId)||p.id||'',establishmentId:p.establishmentId||'',subcategory:p.subCategory||p.subcategory||item.subcategory||'',size:(p.size&&p.units?p.size+p.units:(p.sizeStr||''))}; })
              .filter(function(p) {
                const n=(p.name||'').toLowerCase();
                const sub=(p.subCategory||p.subcategory||'').toLowerCase();
                if (p.price <= item.price || p.price > maxForItem || usedNames.has(p.name)) return false;
                if (!STOCK.enough(p, item.qty)) return false;   // never upgrade to a product the store has too few of (stock.js)
                { const ceil = eventCeiling(item.category, item.label, mixedEv); if (ceil && p.price > ceil) return false; }   // event ceiling (event-ceiling.js)
                // Same bottle/pack size only — an upgrade is a better product, not a bigger bottle at the
                // same qty. Real bug (event-serving-mix): 2x Mi Campo 750 mL became 2x Cazadores 1.75 L and
                // the line kept size '750 ML', so the supply check counted 48 spirit servings for ~95.
                { const was = sizeKey(item.name) || sizeKey(item.size), now = sizeKey(p.name) || sizeKey(p.size); if (was && now !== was) return false; }   // name first: catalog size fields can be wrong ('Belvedere Vodka - 1 L' has size 750 ML)
                // No flavoured/spiced upgrade for a classic spirit (real bug: Mi Campo Blanco -> Ghost Blanco Spicy).
                { const FLV = /\b(coconut|vanilla|citrus|citron|mandrin|mandarin|peach|mango|pineapple|berry|raspberry|strawberry|cherry|apple|pear|poire|apricot|melon|banana|pomegranate|elderflower|hibiscus|lavender|lemon|lime|orange|grapefruit|watermelon|cucumber|pepper|jalape[nñ]o|spicy|honey|cinnamon|chocolate|espresso|coffee|caramel|salted|whipped|cake|flavou?red|infused)\b/i; if (FLV.test(p.name || '') && !FLV.test(item.name || '')) return false; }
                // A spirit stays its spirit type (live, Oct 21: pass 2 upgraded Silent Pool Gin to Mijenta Reposado Tequila).
                if (String(item.category || '').toLowerCase() === 'spirits') { const ST = require(RACHEL_DIR + '/spirit-type.js'), tW = ST.spiritType(item.label + ' ' + item.name); if (tW && ST.spiritType(p.name) !== tW) return false; }
                if (n.includes('port') || sub.includes('port') || n.includes('tawny') || n.includes('sherry') || n.includes('sake') || sub.includes('fortified')) return false;
                if (itemLabel2 === 'red wine' && sub && !sub.includes('red') && !sub.includes('cabernet') && !sub.includes('merlot') && !sub.includes('pinot noir') && !sub.includes('blend') && !sub.includes('chianti') && !sub.includes('bordeaux') && !sub.includes('barolo')) return false;
                if (itemLabel2 === 'white wine' && sub && (sub.includes('red') || sub.includes('champagne') || sub.includes('sparkling') || sub.includes('sake') || sub.includes('port'))) return false;
                return true;
              })
              .sort(function(a,b) { return b.price - a.price; });
            if (best2.length > 0) {
              console.log('[shopping-agent] pass2 upgrading', item.name, '$'+item.price, '->', best2[0].name, '$'+best2[0].price);
              swaps.push({ from: item.name, to: best2[0].name, label: item.label || item.category });
              usedNames.delete(item.name);
              Object.assign(item, best2[0]);
              usedNames.add(item.name);
              runningTotal2 = items.reduce(function(sum,p) { return sum+p.qty*p.price; }, 0);
              remaining2 = productBudget - runningTotal2;
            }
          }
        }
        // Recalculate totals
        const newTotal = Math.round(items.reduce(function(sum,p) { return sum+p.qty*p.price; }, 0)*100)/100;
        result.line_items = JSON.stringify(items);
        result.product_total = newTotal.toFixed(2);
        result.estimated_tax = (Math.round(newTotal*0.10*100)/100).toFixed(2);
        result.estimated_service = (Math.round(newTotal*0.10*100)/100).toFixed(2);
        result.estimated_tip = (Math.round(newTotal*0.05*100)/100).toFixed(2);
        result.delivery_fee = '25.00';
        result.estimated_grand_total = (newTotal + newTotal*0.10 + newTotal*0.10 + newTotal*0.05 + 25).toFixed(2);
      }
    }

    // Check budget utilization
    // Supply check on the final package — after the budget upgrades above, which can swap a
    // product for a different bottle size at the same quantity.
    let supply = { ok: true, text: 'supply check skipped' };
    try {
      const { supplyCheck } = require(RACHEL_DIR + '/functions.js');
      supply = supplyCheck(JSON.parse(result.line_items || '[]'), result.category_needs ? JSON.parse(result.category_needs) : null);
      console.log('[buildPackage] ' + supply.text + ' (' + input.guests + ' guests, ' + (input.hours || '?') + 'h, total drinks ' + result.total_drinks + ')');
    } catch (e) { console.error('[buildPackage] supply check error:', e.message); }
    const finalTotal = parseFloat(result.product_total || 0);
    const productBudgetFinal = input.budget ? require(RACHEL_DIR + '/budget-fees.js').productBudget(input.budget, input.fees) : 0;
    const utilizationPct = productBudgetFinal > 0 ? Math.round(finalTotal / productBudgetFinal * 100) : 100;
    const budgetNote = utilizationPct < 90 && productBudgetFinal - finalTotal > 100 && input.budget > 200
      ? 'Comes in under budget on purpose: every bottle is already at the top of what suits an event, and the remaining ~$' + Math.round(productBudgetFinal - finalTotal) + ' would only buy luxury bottles. State this plainly as part of the package — do not offer to spend it, rebuild, or ask a question about it.'
      : '';

    // Save package to GBrain
    try {
      const { saveBasket } = require(RACHEL_DIR + '/gbrain.js');
      await saveBasket(input.email, result.line_items, '', input.channel || 'slack');
    } catch(e) { console.error('[shopping-agent] savePackage error:', e.message); }
    return {
      success: true, kitchen: loc.kitchen, client: loc.client, store: friendlyStore(loc.kitchen),
      buyer_tier: buyer.tier, buyer_discount: buyer.discount,
      budget_note: budgetNote,
      mixers_note: result.mixers_note || '',   // the standard mixers added for an unnamed "mixers" (appended in code on /chat)
      mixers_not_carried: result.mixers_not_carried ? 'This store does not carry: ' + result.mixers_not_carried + '. Say so in one plain line (the customer can pick those up locally) — no question.' : '',
      line_items: result.line_items,
      product_total: result.product_total,
      estimated_tax: result.estimated_tax,
      estimated_service: result.estimated_service,
      estimated_tip: result.estimated_tip,
      delivery_fee: result.delivery_fee,
      estimated_grand_total: result.estimated_grand_total,
      preferred_brands: result.preferred_brands,
      unavailable: result.unavailable,
      unavailable_qty: result.unavailable_qty || '{}',
      brand_substitutions: result.brand_substitutions,
      swaps: swaps,
      total_drinks: result.total_drinks,
      drinks_per_person: result.drinks_per_person,
      full_bar_note: result.full_bar_note || '',
      beer_note: result.beer_note ? result.beer_note + ' Say this in one plain line — no question.' : '',
      stock_note: result.stock_note || '',   // stock.js: a named product the store has too few of + similar ones (appended in code on /chat)
      over_budget_note: result.over_budget_note || '',   // functions.js: the customer's own counts kept over the budget (Dec 8; appended in code)
      stock_short: result.stock_short || '',
      supply_check: supply.text,
      tier_warning: result.tier_warning ? lowWineTier(result.line_items) : '',
      ...eventFacts(result.line_items, input, result.total_drinks)
    };
  }

  if (name === 'custom_list') {
    const loc = resolveLocation(input.zip || '');
    if (!loc.kitchen) return { success: false, error: 'No store for zip ' + input.zip };
    const { buildPackage } = require(RACHEL_DIR + '/functions.js');
    // Stability: load the previously-saved package so buildPackage can prefer to keep
    // already-chosen products per slot on a rebuild (e.g. adding a cocktail shouldn't
    // silently change the customer's wine).
    let priorLineItems = '';
    try {
      const { getPackage } = require(RACHEL_DIR + '/gbrain.js');
      const prev = input.email ? await getPackage(input.email, input.channel || 'slack') : null;
      if (prev) priorLineItems = typeof prev === 'string' ? prev : JSON.stringify(prev);
    } catch(e) {}
    const failBefore = SEARCH_FAILURES.n;
    const result = await buildPackage({
      prior_line_items: priorLineItems,
      guests: input.guests || 10,
      // Only default hours to 2 if drinks_per_person wasn't given either —
      // otherwise this default would silently override an explicit
      // drinks-per-person request in the summary display (baseDpp calculation
      // itself already correctly prioritizes drinks_per_person regardless).
      hours: input.hours || (input.drinks_per_person ? 0 : 2),
      drinks_per_person: input.drinks_per_person || 0,
      total_budget: input.budget || 999999, fees: input.fees || null,
      package_type: 'CUSTOM',
      serving_mix: input.serving_mix || '',   // cocktail events are built here
      kitchen_location: loc.kitchen,
      zip: input.zip || '',
      client_name: loc.client,
      named_products: JSON.stringify(input.named_products || []),
      // a per-bottle price the customer gave (rachel/bottle-price.js, Nov 13): generic lines are picked inside it
      min_bottle_ml: input.min_bottle_ml || 0,     // "only 750 mL or above" on a product list too (Nov 25, DC on Slack)
      wine_max_price: input.wine_max_price || 0, wine_min_price: input.wine_min_price || 0,
      spirit_max_price: input.spirit_max_price || 0, spirit_min_price: input.spirit_min_price || 0,
      keep_named_qty: !!input.keep_named_qty   // rachel/stock.js enforce keepNamed: the customer insisted on the count (Dec 8)
    });
    { const outage = catalogOutage(failBefore, result); if (outage) return outage; }
    if (result.success !== 'true') return { success: false, error: result.error };

    // Price scaling: keep quantities, upgrade products to fill budget
    if (input.budget && input.budget > 0) {
      const items = JSON.parse(result.line_items || '[]');
      const productBudget = require(RACHEL_DIR + '/budget-fees.js').productBudget(input.budget, input.fees);
      const currentTotal = items.reduce(function(sum, p) { return sum + p.qty * p.price; }, 0);
      const remaining = productBudget - currentTotal;

      if (remaining > 30 && items.length > 0) {
        // BUDGET-SAFE UPGRADE. Real bug: the first build overshot the budget (e.g.
        // \$2,750 on \$2,500) and only the rebuild corrected it. Two flaws: (1)
        // budget was split EVENLY per line (productBudget / items.length), blind to
        // quantity — a 3-bottle tequila got the same \$220 as 24 bottles of wine, so
        // small lines inflated far past their fair share; (2) each line was upgraded
        // independently with no check that the SUM still fit. Now: distribute the
        // REMAINING headroom proportionally to each line's current spend, and verify
        // the running total after every upgrade — stop the moment the cap is reached.
        let runningTotalUp = currentTotal;
        for (var ii = 0; ii < items.length; ii++) {
          const item = items[ii];
          if (/\bmi[ -]?campo\b/i.test(item.name || '')) continue;   // tequila stays Mi Campo (rachel/mi-campo.js, DC)
          if (customerNamedLine(item)) { console.log('[shopping-agent] upgrade SKIPPED for ' + item.name + ' — the customer named it (' + item.label + ')'); continue; }
          const lineSpend = item.qty * item.price;
          const headroomLeft = productBudget - runningTotalUp;
          if (headroomLeft <= 30) break;
          // This line's fair share of the remaining headroom, by its share of spend.
          const share = runningTotalUp > 0 ? lineSpend / runningTotalUp : 1 / items.length;
          const lineBudget = lineSpend + headroomLeft * share;
          const targetPrice = lineBudget / item.qty;
          if (targetPrice > item.price * 1.3) {
            const searchTerm = (item.label || item.name).split(' ').slice(0,2).join(' ');
            // 60 rows, not 20: a "red wine" search lists the $60-$100 reds past row 20, so the upgrade only ever saw one
            // bottle above $55 and a $500 and a $600 list came back the same (Dec 9, DC on Slack, 10010).
            const candidates = await searchWithFallbacks(loc.kitchen, loc.client, searchTerm, 60);
            const rejectedStyle = [];
            const better = candidates
              .map(function(p) { return { inventory: STOCK.inv(p), name: p.name, price: p.salePrice||p.price||0, upc: p.upc||'', url: p.url||'', product_id:(p.corpProductFilter&&p.corpProductFilter.corpProductId)||p.id||'', establishmentId: p.establishmentId||'', size: (p.size&&p.units?p.size+p.units:(p.sizeStr||'')) }; })
              .filter(function(p) {
                if (!(p.price > item.price && p.price <= targetPrice * 1.2)) return false;
                if (!STOCK.enough(p, item.qty)) return false;   // never upgrade to a product the store has too few of (stock.js)
                { const ceil = input.guests ? require(RACHEL_DIR + '/event-ceiling.js').eventCeiling(item.category, item.label, true) : 0; if (ceil && p.price > ceil) return false; }   // event ceiling (cocktail events mix their spirits)
                // Same bottle/pack size only — an upgrade is a better product, not a bigger bottle at the
                // same qty. Real bug (event-serving-mix): 2x Mi Campo 750 mL became 2x Cazadores 1.75 L and
                // the line kept size '750 ML', so the supply check counted 48 spirit servings for ~95.
                { const was = sizeKey(item.name) || sizeKey(item.size), now = sizeKey(p.name) || sizeKey(p.size); if (was && now !== was) return false; }   // name first: catalog size fields can be wrong ('Belvedere Vodka - 1 L' has size 750 ML)
                // No flavoured/spiced upgrade for a classic spirit (real bug: Mi Campo Blanco -> Ghost Blanco Spicy).
                { const FLV = /\b(coconut|vanilla|citrus|citron|mandrin|mandarin|peach|mango|pineapple|berry|raspberry|strawberry|cherry|apple|pear|poire|apricot|melon|banana|pomegranate|elderflower|hibiscus|lavender|lemon|lime|orange|grapefruit|watermelon|cucumber|pepper|jalape[nñ]o|spicy|honey|cinnamon|chocolate|espresso|coffee|caramel|salted|whipped|cake|flavou?red|infused)\b/i; if (FLV.test(p.name || '') && !FLV.test(item.name || '')) return false; }
                // A spirit stays its spirit type (live, Oct 21: pass 2 upgraded Silent Pool Gin to Mijenta Reposado Tequila).
                if (String(item.category || '').toLowerCase() === 'spirits') { const ST = require(RACHEL_DIR + '/spirit-type.js'), tW = ST.spiritType(item.label + ' ' + item.name); if (tW && ST.spiritType(p.name) !== tW) return false; }
                // Same style as the line it upgrades (menu_build has the same guard). Real bug
                // (event-serving-mix, Sep 27): custom_list upgraded the "Red Wine" line from The
                // Prisoner Red Blend to Taylor Fladgate 20 Year Tawny Port — a dessert wine.
                const n = (p.name || '').toLowerCase(), was = (item.name || '').toLowerCase();
                const FORT = /\b(port|tawny|sherry|sake|madeira|marsala|vermouth)\b/;
                if (FORT.test(n) && !FORT.test(was)) { rejectedStyle.push(p.name); return false; }
                return true;
              })
              .sort(function(a,b) { return b.price - a.price; });
            if (rejectedStyle.length) console.log('[shopping-agent] upgrade REJECTED for', item.name, '(different style — fortified/dessert):', rejectedStyle.slice(0, 5).join(', '));
            if (better.length > 0) {
              const best = better[0];
              // Enforce the cap: only apply if the new total still fits the product budget.
              const newLineSpend = item.qty * best.price;
              if (runningTotalUp - lineSpend + newLineSpend > productBudget) { continue; }
              console.log('[shopping-agent] upgrading', item.name, '$'+item.price, '->', best.name, '$'+best.price, '(running total', (runningTotalUp - lineSpend + newLineSpend).toFixed(2), '/', productBudget + ')');
              Object.assign(item, best);
              runningTotalUp = runningTotalUp - lineSpend + newLineSpend;
            }
          }
        }
        const newTotal = items.reduce(function(sum,p) { return sum+p.qty*p.price; }, 0);
        result.line_items = JSON.stringify(items);
        result.product_total = newTotal.toFixed(2);
        // Totals recalculated below after all scaling
      }
    }

    // Recalculate all totals from final line_items
    let finalItems2 = JSON.parse(result.line_items || '[]');
    
    // Budget fitting is owned entirely by buildPackage in functions.js, which
    // runs a QUANTITY-FIRST fit WITH product-identity guards (same size/pack, same
    // category, red/white/sparkling match, 750 mL preference) before returning.
    // A duplicate unguarded downgrade loop that lived here re-trimmed the already-
    // fitted output and, lacking those guards, "downgraded" a 24-pack of Stella
    // Artois to a coffee liqueur because it was cheaper — which then made the beer
    // appear unavailable. Removed; do not reintroduce budget trimming here.
    
    const finalTotal2 = Math.round(finalItems2.reduce(function(sum,p) { return sum+p.qty*p.price; }, 0)*100)/100;
    const finalTax = Math.round(finalTotal2*0.10*100)/100;
    const finalSvc = Math.round(finalTotal2*0.10*100)/100;
    const finalTip = Math.round(finalTotal2*0.05*100)/100;
    const finalGrand = Math.round((finalTotal2+finalTax+finalSvc+finalTip+25)*100)/100;
    // Supply check on the final custom_list package too (menu_build had it; custom_list — every
    // cocktail event — logged nothing, so a 1-bottle-per-spirit under-supply went unseen).
    let supply2 = { ok: true, text: 'supply check skipped' };
    try {
      const { supplyCheck } = require(RACHEL_DIR + '/functions.js');
      supply2 = supplyCheck(finalItems2, result.category_needs ? JSON.parse(result.category_needs) : null);
      console.log('[buildPackage] custom_list ' + supply2.text + ' (' + input.guests + ' guests, ' + (input.hours || '?') + 'h)');
    } catch (e) { console.error('[buildPackage] supply check error:', e.message); }

    // Save package to GBrain
    try {
      const { saveBasket } = require(RACHEL_DIR + '/gbrain.js');
      await saveBasket(input.email, result.line_items, '', input.channel || 'slack');
    } catch(e) { console.error('[shopping-agent] savePackage error:', e.message); }
    return {
      success: true, kitchen: loc.kitchen, client: loc.client, store: friendlyStore(loc.kitchen),
      line_items: result.line_items,
      product_total: finalTotal2.toFixed(2),
      estimated_tax: finalTax.toFixed(2),
      estimated_service: finalSvc.toFixed(2),
      estimated_tip: finalTip.toFixed(2),
      delivery_fee: '25.00',
      estimated_grand_total: finalGrand.toFixed(2),
      unavailable: result.unavailable,
      unavailable_qty: result.unavailable_qty || '{}',
      supply_check: supply2.text,
      beer_note: result.beer_note ? result.beer_note + ' Say this in one plain line — no question.' : '',
      stock_note: result.stock_note || '',
      over_budget_note: result.over_budget_note || '',   // functions.js: the customer's own counts kept over the budget (Dec 8; appended in code)
      stock_short: result.stock_short || '',
      tier_warning: result.tier_warning ? lowWineTier(finalItems2) : '',
      ...(input.guests ? eventFacts(finalItems2, input, result.total_drinks) : {})
    };
  }

  // Alternatives for products this store doesn't carry. The original's web market price is the
  // anchor; candidates of the same varietal/style are ranked in-tier (±30%) first, then by region,
  // then by price closeness (store-agent/alternatives.js). Each one names the original it replaces
  // and its honest tier. Real complaint (DC, Sep 27): Paul Hobbs (~$85) / Ramey (~$45) got La
  // Crema at $21 as a "stand-in" while Far Niente, Flowers Sonoma Coast and Rombauer were in stock.
  if (name === 'alternatives') {
    const loc = resolveLocation(input.zip || '');
    if (!loc.kitchen) return { success: false, error: 'No store for zip ' + input.zip };
    const { rankAlternatives, varietalOf, regionOf } = require('./alternatives.js');
    const DT = require(RACHEL_DIR + '/drink-type.js');
    const { lookupMarket, cachedMarket } = require('./catalog-guard.js');
    const originals = (Array.isArray(input.originals) ? input.originals : []).filter(o => o && o.name).slice(0, 6);
    if (!originals.length) return { success: false, error: 'originals required: [{name, category}]' };
    const results = await Promise.all(originals.map(async (o) => {
      const oType = o.type || DT.typeOf({ name: o.name });
      const v = o.type ? '' : varietalOf(o.name), reg = regionOf(o.name);
      let ref = parseFloat(o.ref_price) || 0, refSource = ref ? 'given' : '';
      if (!ref) {
        const probe = { name: o.name, size: '750', units: 'ML' };
        const c = cachedMarket(probe, input.zip);
        if (c && c.median) { ref = c.median; refSource = 'web market median (cached)'; if (c.stale) lookupMarket(probe, input.zip); }
        else {
          // An accurate anchor beats a fast reply (DC): wait up to 35s for the web price.
          const m = await Promise.race([lookupMarket(probe, input.zip), new Promise(r => setTimeout(() => r(null), 35000))]).catch(() => null);
          if (m && m.median) { ref = m.median; refSource = 'web market median of ' + m.prices.length + ' price(s)'; }
        }
      }
      if (!ref && parseFloat(o.basket_price) > 0) { ref = parseFloat(o.basket_price); refSource = 'basket price'; }
      if (!ref) console.log('[alternatives] no market price for', JSON.stringify(o.name), '— ranking by region, then nearest the middle price; tier unknown');
      const terms = [v || DT.searchTerm(oType) || String(o.category || 'wine')];   // "Lillet Blanc" -> "aperitif", not "wine"
      if (reg && v) terms.push(reg.name + ' ' + v);
      let cands = [];
      for (const t of terms) { try { cands = cands.concat(await searchWithFallbacks(loc.kitchen, loc.client, t, 100) || []); } catch (e) { console.error('[alternatives] search failed for', t, e.message); } }
      // Bevvi's subCategory ("Aperitif", "Sparkling") decides the drink type — added here only, not to every search
      // result the LLM sees (an extra field there changed how it formatted product lists).
      // Never offer the product being replaced as its own alternative ("use another pinot noir" listed the La Crema already in
      // the basket as option 1, Oct 3). o.exclude = names to leave out (rachel.js passes the basket line).
      const nmX = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const excl = new Set([o.name].concat(Array.isArray(o.exclude) ? o.exclude : []).map(nmX));
      const nC = cands.length; cands = cands.filter(p => !excl.has(nmX(formatProduct(p).name)) && !excl.has(nmX(p.name)));
      if (cands.length < nC) console.log('[alternatives] left out ' + (nC - cands.length) + ' candidate(s) = the product being replaced: ' + JSON.stringify([...excl]));
      // A BEER's alternatives are beers: no flavoured malt drink / RTD / cider / NA, and another brand before the same brand's
      // variants (Dec 3, DC's email: "Switch the bud light 6 pack to something else" -> only Bud Light Lime; "a different type
      // of beer" -> Simply Spiked + Cayman Jack margaritas — "Those are not Beers").
      if (/beer/i.test(String(o.category || '')) || /beer/i.test(String(DT.searchTerm(oType) || ''))) {
        const BSa = require(RACHEL_DIR + '/beer-styles.js');
        const nB = cands.length;
        cands = cands.filter(p => !BSa.isMaltDrink(p) && !/\b(?:ciders?|cidres?|sidras?)\b/i.test(p.name || '') && !DT.isNA(p));
        if (cands.length < nB) console.log('[alternatives] beer: left out ' + (nB - cands.length) + ' malt drink / cider / NA candidate(s)');
        const brand = String(o.name || '').toLowerCase().split(/\s+/).slice(0, 2).join(' ');
        if (brand.length > 3) { const other = cands.filter(p => !String(p.name || '').toLowerCase().startsWith(brand)); if (other.length) cands = other.concat(cands.filter(p => other.indexOf(p) < 0)); }
      }
      // The bottle size the customer asked for (o.size_ml: "Gin 750 mL", or the session's "only 750 ml bottles") — Nov 18,
      // DC on Slack: after "use only 750 ml bottles", "find a different gin" listed only 1 L gins (the size of the Monkey 47
      // line) and said "there's no 750 mL gin available here" with Hendrick's 750 on the shelf.
      const wantMl = parseFloat(o.size_ml) || 0;
      if (wantMl) {
        const mlP = p => { const f = formatProduct(p); const t = (f.name || '') + ' ' + (f.size || f.sizeStr || ''); const m = t.match(/(\d+(?:\.\d+)?)\s*(ml|l|lt|liters?|litres?)\b/i); return m ? (/^m/i.test(m[2]) ? +m[1] : +m[1] * 1000) : 0; };
        const atSize = cands.filter(p => Math.abs(mlP(p) - wantMl) <= wantMl * 0.05);
        if (atSize.length) { console.log('[alternatives] ' + atSize.length + ' of ' + cands.length + ' candidate(s) in the ' + wantMl + ' mL asked for — only those ranked'); cands = atSize; }
        else console.log('[alternatives] none in ' + wantMl + ' mL — every size ranked (the reply says so)');
      }
      // "only 750 mL or above" (input.min_bottle_ml, Nov 25): smaller wine / spirit bottles are not offered
      const minMl = parseFloat(input.min_bottle_ml) || 0;
      if (minMl && !wantMl) {
        const mlQ = p => { const f = formatProduct(p); const t = (f.name || '') + ' ' + (f.size || f.sizeStr || ''); const m = t.match(/(\d+(?:\.\d+)?)\s*(ml|l|lt|liters?|litres?)\b/i); return m ? (/^m/i.test(m[2]) ? +m[1] : +m[1] * 1000) : 0; };
        const n0 = cands.length; cands = cands.filter(p => { const ml = mlQ(p); return !ml || ml >= minMl - 10; });
        if (cands.length < n0) console.log('[alternatives] ' + (n0 - cands.length) + ' candidate(s) under ' + minMl + ' mL left out — the customer asked for ' + minMl + ' mL or larger');
      }
      const r = rankAlternatives({ name: o.name, type: o.type || '' }, cands.map(p => Object.assign(formatProduct(p), { subCategory: p.subCategory || '' })), ref || null, wantMl ? { want_ml: wantMl } : undefined);
      console.log('[alternatives] ' + JSON.stringify(o.name) + ' | varietal ' + (r.varietal || '?') + ' | region ' + (r.region || '?') + ' | ref ' + (ref ? '$' + ref.toFixed(2) + ' (' + refSource + ')' : 'none') +
        ' | considered ' + r.considered + ', rejected ' + r.rejected.length + ' | picks: ' + r.alternatives.map(a => a.name + ' $' + a.price + ' [' + a.tier + ', ' + a.region_match + ']').join('; ') + (r.no_tier_match ? ' | NO TIER MATCH' : ''));
      return { query: o.name, found: r.alternatives.length > 0, original_price_estimate: ref ? Math.round(ref) : null, price_source: refSource || null,
        no_tier_match: r.no_tier_match, varietal: r.varietal, region: r.region, products: r.alternatives };
    }));
    return { success: true, results, store: friendlyStore(loc.kitchen),
      instruction: 'Present alternatives GROUPED BY the original they replace, in the order given (it is ranked: tier, then region, then price). For each original, say its estimated price if known. Label each alternative with its tier and region_match honestly. Never call a "lower tier" wine a stand-in or equivalent. If no_tier_match is true, say plainly that nothing at that level is in stock here and offer to alert our team to source the original. Number the options continuously across groups.' };
  }

  if (name === 'recommendation') {
    const loc = resolveLocation(input.zip || '');
    if (!loc.kitchen) return { success: false, error: 'No store for zip ' + input.zip };
    const profile = await getCustomerProfile(input.email);
    const priceRange = input.budget_per_bottle ?
      { min: input.budget_per_bottle * 0.7, max: input.budget_per_bottle * 1.3 } :
      // Most specific first: "white wine" (occasion) over bare "wine" (category). Real bug:
      // bare "wine" used the overall average ($89.99, inflated by Champagne purchases) ->
      // a $27 floor that dropped the customer's own $21 La Crema.
      // `await` was MISSING here: inferPriceRange is async, so priceRange was a Promise,
      // priceRange.min/.max were undefined, every price comparison failed, and the
      // supplement search returned 0 products since the day it was written (log showed
      // 'range undefined-undefined'). Recommendations were always 0-1 items as a result.
      await inferPriceRange(profile, (input.occasion && /wine|red|white|sparkling|champagne|vodka|gin|rum|whisk|bourbon|tequila|beer/i.test(input.occasion)) ? input.occasion : (input.category || input.occasion));
    // Build search terms — prefer customer's top products, fall back to category
    const searchTerms = [];
    if (profile && profile.top_products && profile.top_products.length > 0) {
      const cat = (input.category || '').toLowerCase();
      // Sparkling is NOT white wine (business decision). A "white wine" ask excludes
      // Champagne/Prosecco/Cava; a "sparkling"/"champagne" ask returns only those.
      // Word boundaries throughout — 'gin' in Ginger, 'rum' in Conundrum, 'ale' in
      // Ale-house were false category hits. top_products arrive from GBrain ranked by
      // purchase frequency, and that order is preserved so the go-to leads.
      const wantSparkling = /sparkling|champagne|prosecco|cava|bubbl/.test(cat);
      const wantWhite = /white/.test(cat), wantRed = /\bred\b|rouge/.test(cat);
      profile.top_products.forEach(function(p) {
        const pl = ' ' + p.toLowerCase() + ' ';
        const isSparklingRec = /\b(champagne|prosecco|cava|sparkling|brut|cremant|spumante|lambrusco)\b/.test(pl);
        const isWhiteRec = !isSparklingRec && /\b(chardonnay|sauvignon blanc|pinot grigio|pinot gris|riesling|moscato|white|blanc|albari|viognier|chablis|gavi|soave|falanghina|vermentino|chenin)\b/.test(pl);
        const isRedRec = !isSparklingRec && /\b(cabernet|merlot|pinot noir|malbec|syrah|shiraz|zinfandel|red|rouge|chianti|nebbiolo|sangiovese|tempranillo|bordeaux|rioja)\b/.test(pl);
        const isRoseRec = /\bros[eé]\b/.test(pl);
        const isWine = isSparklingRec || isWhiteRec || isRedRec || isRoseRec || /\bwine\b/.test(pl);
        const isSpirits = /\b(vodka|gin|rum|whiskey|whisky|bourbon|tequila|scotch|cognac|brandy|mezcal|liqueur)\b/.test(pl);
        const isBeer = /\b(beer|lager|ipa|ale|pilsner|stout|porter|seltzer|cider)\b/.test(pl);
        let ok;
        if (!cat) ok = true;
        else if (wantSparkling) ok = isSparklingRec;
        else if (wantWhite) ok = isWhiteRec;
        else if (wantRed) ok = isRedRec;
        else if (cat.indexOf('wine') >= 0) ok = isWine && !isSparklingRec;   // "wine" alone = still wines
        else if (cat.indexOf('spirit') >= 0 || /vodka|gin|rum|whisk|bourbon|tequila|scotch/.test(cat)) ok = isSpirits;
        else if (cat.indexOf('beer') >= 0) ok = isBeer;
        else ok = !isWine && !isSpirits && !isBeer;
        if (ok) searchTerms.push(p);
      });
    }
    // Beer STYLES asked for (rachel/beer-styles.js): one search per style, up to 3 of each, labelled with the style; a style
    // the store has none of is said (styles_not_found), never "not in the catalog" for the lot. Nov 21 (DC, Slack, 98004):
    // "lagers/pilsners, IPAs, wheat beers or Kölsches, and a stout or porter" + "NA" searched only "beer" and Rachel said the
    // store had no IPA, Kölsch, stout, porter or NA beer — it carries all of them.
    {
      const BS = require(RACHEL_DIR + '/beer-styles.js');
      const askText = String(input.occasion || '') + ' ' + String(input.query || '') + ' ' + String(input.category || '');
      const styles = /beer|ale|lager|^$/i.test(String(input.category || '')) ? BS.stylesIn(askText) : [];
      if (styles.length) {
        const byStyle = await Promise.all(styles.map(async function(st) {
          const rs = (await Promise.all(st.terms.map(function(t) { return searchWithFallbacks(loc.kitchen, loc.client, t, 20).catch(function() { return []; }); }))).flat();
          return { st: st, rows: BS.rowsFor(st, rs.filter(function(p) { return (p.salePrice || p.price || 0) > 0 && STOCK.inv(p) !== 0; }), askText).slice(0, 3) };
        }));
        const seenS = {}, products = [], notFound = [];
        byStyle.forEach(function(x) {
          const kept = x.rows.filter(function(p) { if (seenS[p.name]) return false; seenS[p.name] = 1; return true; });
          if (!kept.length) notFound.push(x.st.label);
          kept.forEach(function(p) { products.push(Object.assign(formatProduct(p), { style: x.st.label })); });
          console.log('[recommendation] beer style "' + x.st.label + '": ' + (kept.length ? kept.map(function(p) { return p.name + ' $' + (p.salePrice || p.price); }).join(' | ') : 'NONE at this store'));
        });
        if (products.length) {
          return { success: true, products: products, kitchen: loc.kitchen, client: loc.client, store: friendlyStore(loc.kitchen),
            styles_found: byStyle.filter(function(x) { return notFound.indexOf(x.st.label) < 0; }).map(function(x) { return x.st.label; }), styles_not_found: notFound,
            instruction: 'Show these GROUPED BY their style field, in that order (each product: name, size, price). These are this store\'s beers of the styles the customer asked for.' +
              (notFound.length ? ' This store has none of: ' + notFound.join(', ') + ' — say that plainly for those styles only.' : ' Every style asked for is carried — never say a style is missing.') +
              ' Never comment on the catalog or offer to alert the team.' };
        }
        console.log('[recommendation] beer styles ' + JSON.stringify(styles.map(function(s) { return s.label; })) + ': none at this store — the usual recommendation');
      }
    }
    // A spirit TYPE in the ask ("Tequila", category "spirits") is the search word — the catalog has nothing named "spirits"
    // (Dec 3, DC on Slack, Miami: three "Tequila" recommendations searched "spirits", 0 rows, "not finding other tequila options"
    // with 15 tequilas on the shelf).
    let recType = '';
    try { recType = require(RACHEL_DIR + '/spirit-type.js').spiritType(String(input.occasion || '') + ' ' + String(input.query || '') + ' ' + (/^(?:spirits?|liquor)$/i.test(String(input.category || '')) ? '' : String(input.category || ''))) || ''; } catch (e) {}
    if (recType) console.log('[recommendation] spirit type "' + recType + '" is the search word');
    // A wine colour in the ask ("white wine") is the search word, not bare "wine" — and the category search is NOT the
    // customer's history, so it keeps the price range (Dec 9, DC on Slack, 32246: "white wine" searched "wine", every row
    // was flagged as history and skipped the range: plum wine, sangria, reds, port and a $95 Gaja for a white wine ask).
    const histTerms = searchTerms.length;
    // The wine kind is the MODEL's reading, passed by rachel.js as input.wine_kind (the fact reader's no_wine_types: "white
    // wines" leaves out red / rose / sparkling -> white). Never read from the occasion's wording (rule 11; DC, Dec 9).
    const kindIn = ['red', 'white', 'rose'].includes(input.wine_kind) ? input.wine_kind : '';
    const wineKind = kindIn ? require(RACHEL_DIR + '/drink-type.js').searchTerm(kindIn) : '';
    if (searchTerms.length === 0) {
      if (input.occasion && input.occasion.toLowerCase().includes('steak')) searchTerms.push('Cabernet Sauvignon', 'Malbec', 'Merlot');
      else searchTerms.push(recType || wineKind || input.category || 'wine');
      if (wineKind) console.log('[recommendation] wine kind "' + wineKind + '" is the search word');
    }

    let allRaw = [];
    const seen = {};
    for (var si = 0; si < searchTerms.length; si++) {
      // Use the fallback chain, not a single exact-string search. Real bug: the customer's
      // top products ("La Crema Chardonnay", "Veuve Clicquot Yellow Label Brut") are
      // stored as past-order names that don't hit Bevvi's exact search -> 0 results ->
      // Rachel narrated names from memory with no prices and nothing orderable.
      const results = await searchWithFallbacks(loc.kitchen, loc.client, searchTerms[si], 10);
      results.forEach(function(p) { if (!seen[p.name]) { seen[p.name] = true; if (si < histTerms) p._fromHistory = true; allRaw.push(p); } });
    }
    // The customer's own history picks bypass the price floor — they've bought them
    // repeatedly, so they're always shown. The inferred range is a guide for NEW
    // suggestions, not a filter on proven favorites.
    // A wine kind asked for ("white wine"): only still wines of that kind from the category search (drink-type.js, the same
    // check product_query uses) — Dec 9 staging: a "white wine" search also returned a sherry and a Cook's Brut.
    if (wineKind && allRaw.length) {
      try {
        const DTr = require(RACHEL_DIR + '/drink-type.js'), kindR = kindIn;
        const same = allRaw.filter(function(p) { return p._fromHistory || DTr.typeOf(p) === kindR; });
        if (same.length && same.length < allRaw.length) { console.log('[recommendation] ' + JSON.stringify(wineKind) + ' — left out ' + (allRaw.length - same.length) + ' of another kind: ' + allRaw.filter(function(p) { return same.indexOf(p) < 0; }).slice(0, 5).map(function(p) { return p.name + ' (' + (DTr.typeOf(p) || '?') + ')'; }).join(' | ')); allRaw = same; }
      } catch (e) { console.log('[recommendation] wine kind check error: ' + e.message); }
    }
    let filtered = allRaw
      .filter(function(p) { const price = p.salePrice || p.price || 0; return price > 0 && (p._fromHistory || (price >= priceRange.min && price <= priceRange.max)); })
      .slice(0, 8).map(formatProduct);

    // If too few results from preferred brands, supplement with category search
    if (filtered.length < 4) {
      const fallbackTerm = recType || wineKind || input.category || 'wine';
      const fallbackRaw = await searchProducts(loc.kitchen, loc.client, fallbackTerm, 20, priceRange.min, priceRange.max);
      const existingNames = new Set(filtered.map(function(p) { return p.name; }));
      // supplement sparkling exclusion: the history filter drops Champagne for a "white
      // wine" ask, but the supplement search returned a Veuve among Bevvi's 20 "white
      // wine" results and only price-filtered it. Apply the same category rule here.
      const catL = String(input.category || input.occasion || '').toLowerCase();
      const wantSparklingS = /sparkling|champagne|prosecco|cava|bubbl/.test(catL);
      const isSparklingP = function(p){ return /\b(champagne|prosecco|cava|sparkling|brut|cremant|spumante|lambrusco)\b/i.test(String(p.name || '') + ' ' + String(p.subCategory || p.subcategory || '')); };
      const fallback = fallbackRaw
        .filter(function(p) { 
          const price = p.salePrice || p.price || 0; 
          if (!(price >= priceRange.min && price <= priceRange.max && price > 0 && !existingNames.has(p.name))) return false;
          if (/wine|white|red/.test(catL) && !wantSparklingS && isSparklingP(p)) return false;
          if (wantSparklingS && !isSparklingP(p)) return false;
          if (wineKind) { try { const DTs = require(RACHEL_DIR + '/drink-type.js'); if (DTs.typeOf(p) !== kindIn) return false; } catch (e) {} }
          return true;
        })
        .slice(0, 8 - filtered.length)
        .map(formatProduct);
      filtered = filtered.concat(fallback);
      console.log('[recommendation] supplement:', fallbackRaw.length, 'raw ->', fallback.length, 'kept (range', priceRange.min + '-' + priceRange.max + ')');
    }
    console.log('[recommendation] returning', filtered.length, 'products:', filtered.map(function(p){ return (p.name || '').slice(0, 30) + ' $' + p.price; }).join(' | '));
    const buyer = scoreBuyer(profile);
    return {
      success: true, products: filtered,
      kitchen: loc.kitchen, client: loc.client, store: friendlyStore(loc.kitchen),
      price_range: priceRange,
      customer_tier: buyer.tier,
      buyer_discount: buyer.discount,
      based_on: profile ? 'purchase_history' : 'default',
      top_products: profile && profile.top_products ? profile.top_products : [],
      message: 'Recommendations based on your purchase history (avg spend $' + (profile && profile.avg_item_price ? profile.avg_item_price : '?') + '/bottle). Price range: $' + priceRange.min + '-$' + priceRange.max + '. IMPORTANT: Present these ' + filtered.length + ' products directly to customer. Do NOT call product_query or recommendation again.'
    };
  }

  if (name === 'generate_proposal') {
    console.log('[generate_proposal] line_items:', JSON.stringify(input.line_items || 'none').slice(0,200));
    const { getPackage, saveBasket } = require(RACHEL_DIR + '/gbrain.js');
    const { generateProposal } = require(RACHEL_DIR + '/generate-proposal.js');
    let lineItems = input.line_items || null;
    if (!lineItems) lineItems = await getPackage(input.email, input.channel || 'slack');
    if (!lineItems) return { success: false, error: 'No active package. Provide line_items.' };
    // A proposal is never built from lines with no price: an empty basket became "Products x44 — $0.00" (Oct 5, staging,
    // after a proposal asked with nothing in the basket). Refused, with the reason, so the caller asks what to include.
    try {
      const liP = typeof lineItems === 'string' ? JSON.parse(lineItems) : lineItems;
      const bad = Array.isArray(liP) ? liP.filter(li => !(parseFloat(li && li.price) > 0)) : [];
      if (!Array.isArray(liP) || !liP.length || bad.length) {
        const why = !Array.isArray(liP) || !liP.length ? 'no line items' : bad.length + ' line(s) with no price: ' + bad.map(li => JSON.stringify((li && (li.name || li.label)) || '?')).join(', ');
        console.log('[generate_proposal] REFUSED — ' + why);
        return { success: false, error: 'Cannot build a proposal: ' + why + '. Ask the customer which products (and how many) the proposal should include, search them, and add them to the basket first.' };
      }
    } catch (e) { console.log('[generate_proposal] line_items unreadable (' + e.message + ') — refused'); return { success: false, error: 'line_items unreadable' }; }
    if (input.line_items) {
      try { await saveBasket(input.email, input.line_items, '', input.channel || 'slack'); } catch(e) {}
    }
    // Every caller (code path, LLM, quote edits) prints a clean date (rachel/event-date.js): Oct 1, the PDF read
    // "Oct 6th, thanks Rache", then "October 6, 2025".
    if (input.event_date) {
      const ed = require(RACHEL_DIR + '/event-date.js').normalizeEventDate(input.event_date);
      if (ed.changed) console.log('[generate_proposal] event date ' + JSON.stringify(input.event_date) + ' -> ' + JSON.stringify(ed.text) + ' (' + ed.why + ')');
      input.event_date = ed.text;
    }
    const pf = require(RACHEL_DIR + '/generate-proposal.js').proposalFile(input);   // readable, unguessable name + https link
    const filename = pf.filename;
    const outputPath = pf.path;
    await generateProposal({
      client_name: input.client_name,
      event_date: input.event_date || '',
      line_items: lineItems,
      notes: input.notes || '',
      tax_exempt: input.tax_exempt || false,
      totals_only: input.totals_only || false,
      hide_subtotals: input.hide_subtotals || false,
      options: input.options || null,   // alternatives listed per basket line (rachel/proposal-options.js)
      tax_rate: typeof input.tax_rate === 'number' ? input.tax_rate : undefined,
      // Fees the customer set (Rachel's proposalOpts / the LLM): service %, tip % or flat $, delivery $ (Oct 13).
      service_rate: typeof input.service_rate === 'number' ? input.service_rate : undefined,
      tip_rate: typeof input.tip_rate === 'number' ? input.tip_rate : undefined,
      tip_amount: typeof input.tip_amount === 'number' ? input.tip_amount : undefined,
      delivery_fee: typeof input.delivery_fee === 'number' ? input.delivery_fee : undefined
    }, outputPath);
    return {
      success: true,
      filename,
      download_url: pf.url,
      event_date: input.event_date || '',   // the date printed on the PDF — the reply must say this one (Oct 1: the LLM wrote "2025")
      download_text: 'Download proposal',
      message: 'Proposal generated for ' + input.client_name
    };
  }

  if (name === 'order_history') {
    const email = (input.email || '').toLowerCase();
    const limit = input.limit || 5;
    // Optional date range filter, e.g. for "what did I buy yesterday" — pass ISO
    // dates (YYYY-MM-DD). Caller (Rachel) should compute these from relative phrases.
    const since = input.since ? new Date(input.since + 'T00:00:00') : null;
    const until = input.until ? new Date(input.until + 'T23:59:59') : null;
    if (!email) return { success: false, error: 'email required' };
    try {
      const emailSlug = email.replace('@', '-at-').replace(/\./g, '-').replace(/[^a-z0-9-]/g, '');
      const slugPrefix = 'orders/' + emailSlug + '-';
      const res = await gbrainFetch({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + GBRAIN_TOKEN, 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_pages', arguments: { limit: 100, sort: 'updated_desc' } } })
      }, 'list_pages');
      const text = await res.text();
      const line = text.split('\n').find(function(l) { return l.startsWith('data:'); });
      if (!line) return { success: false, error: 'No response from gbrain' };
      const msg = JSON.parse(line.replace('data:', '').trim());
      if (msg.result && msg.result.isError) return { success: false, error: msg.result.content[0].text };
      const pages = JSON.parse(msg.result.content[0].text);
      const matching = pages.filter(function(p) { return p.slug.indexOf(slugPrefix) === 0; });
      // Fetch full page data for every matching order (up to a sane cap) BEFORE
      // slicing to limit — date filtering can only happen after we have order_date
      // from each page's frontmatter, and slicing first would wrongly restrict the
      // candidate pool to the 5 most-recently-updated pages rather than the 5 most
      // relevant ones for the requested date range.
      const fetchCap = 50;
      const allOrders = [];
      for (const p of matching.slice(0, fetchCap)) {
        const getRes = await gbrainFetch({
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + GBRAIN_TOKEN, 'Accept': 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug: p.slug } } })
        }, 'get_page');
        const getText = await getRes.text();
        const getLine = getText.split('\n').find(function(l) { return l.startsWith('data:'); });
        if (!getLine) continue;
        const getMsg = JSON.parse(getLine.replace('data:', '').trim());
        if (getMsg.result && getMsg.result.isError) continue;
        const pageData = JSON.parse(getMsg.result.content[0].text);
        const fm = pageData.frontmatter || {};
        const orderDateStr = fm.order_date || '';
        let orderDateObj = null;
        if (orderDateStr) {
          const parsed = new Date(orderDateStr);
          if (!isNaN(parsed.getTime())) orderDateObj = parsed;
        }
        allOrders.push({
          order_id: fm.order_number || p.slug,
          date: orderDateStr || pageData.updated_at || '',
          date_obj: orderDateObj,
          store: fm.store || '',
          grand_total: fm.grand_total || '',
          compiled_truth: pageData.compiled_truth || ''
        });
      }
      let filtered = allOrders;
      if (since || until) {
        filtered = allOrders.filter(function(o) {
          if (!o.date_obj) return false;
          if (since && o.date_obj < since) return false;
          if (until && o.date_obj > until) return false;
          return true;
        });
      }
      // Most recent first
      filtered.sort(function(a, b) { return (b.date_obj || 0) - (a.date_obj || 0); });
      const trimmed = filtered.slice(0, limit).map(function(o) {
        return { order_id: o.order_id, date: o.date, store: o.store, grand_total: o.grand_total, compiled_truth: o.compiled_truth };
      });
      return { success: true, orders: trimmed, order_count: filtered.length, showing: trimmed.length, total_orders_on_file: matching.length };
    } catch(e) {
      return { success: false, error: 'order_history lookup failed: ' + e.message };
    }
  }

  // Never send the same product twice (backstop for every caller — Slack/email/WhatsApp via
  // server.js, which already merged the approved summary, and rachel-mcp). Runs before the QA
  // dry run so QA exercises it too.
  if (name === 'place_order') {
    try {
      const { mergeOrderLines } = require('./order-lines.js');
      const li = typeof input.line_items === 'string' ? JSON.parse(input.line_items || '[]') : (input.line_items || []);
      const mr = mergeOrderLines(li);
      if (mr.merged.length) {
        mr.merged.forEach(m => console.log('[place_order] merged duplicate line: "' + m.dropped + '" into "' + m.kept + '" -> qty ' + m.qty + ' (' + m.reason + ')'));
        input.line_items = JSON.stringify(mr.items);
      }
    } catch (e) { console.error('[place_order] line merge failed — sending lines as given:', e.message); }
  }
  if (name === 'place_order' && input.dry_run) {
    console.log('[QA] place_order dry run — no createCorpOrder call | fees: delivery_charge ' + JSON.stringify(input.delivery_charge) + ', service_charge_pct ' + JSON.stringify(input.service_charge_pct) + ', tip_amount ' + JSON.stringify(input.tip_amount) + ' | company ' + JSON.stringify(input.company_name || '(none — no companyName sent)') + ' | deliveryDateTimeToDisplay ' + JSON.stringify(input.delivery_display || ''));
    const oid = 'QA-DRY-RUN-' + Date.now();
    return { success: true, dry_run: true, order_id: oid, order_number: oid, payment_url: 'https://corporate.getbevvi.com/direct-checkout?token=QA_DRY_RUN', message: 'Simulated order (QA)' };
  }
  if (name === 'place_order') {
    const zip = input.zip || (input.customer && input.customer.zipcode) || '';
    const loc = resolveLocation(zip);
    const products = JSON.parse(input.line_items || '[]');
    const c = input.customer || {};

    // DIRECT createCorpOrder. The store-agent/orchestrator RFQ layer is bypassed:
    // every zip maps to exactly one store (so bidding never competed), it re-matched
    // products by name (a needless failure point), it kept a THIRD zip list (gitignored,
    // and the reason a whole morning of Bronx orders failed), and its <80%-coverage
    // fallback silently routed to the WRONG endpoint (createOrder). The basket already
    // carries everything createCorpOrder needs per product — productId, upc, name,
    // quantity, establishmentId (mixed establishments are accepted; verified).
    // deliveryCharge is sent on every order ($25 unless passed; DC, Nov 10).
    // Hard backstop: never send Bevvi a product with no identifiers. A line item that
    // reached placement as a bare name (no productId AND no upc) cannot be ordered and
    // Bevvi returns an opaque error. Refuse up front and name the item so Rachel can
    // resolve it, instead of "system error placing the order".
    // Also refuse a blank establishmentId: Bevvi's proxy crashes (502) rather than
    // rejecting it, and it took a per-item bisection to find. Name the item.
    const unresolved = products.filter(p => (!(p.product_id || p.productId) && !p.upc) || !p.establishmentId);
    if (unresolved.length) {
      const names = unresolved.map(p => p.name || '(unnamed)');
      console.log('[shopping-agent] place_order refused — unresolved items:', JSON.stringify(names));
      return { success: false, order_id: '', payment_url: '', unresolved_items: names, error: 'These items are not linked to a catalog product and cannot be ordered yet: ' + names.join(', ') + '. Re-select them from search results to continue.' };
    }
    try {
      const productTotal = products.reduce((s, p) => s + (parseFloat(p.price) || 0) * (p.qty || p.quantity || 1), 0);
      // Service % the customer set (service_charge_pct; DC, Nov 10), else 10.
      const scIn = [input.service_charge_pct, input.service_percent].map(v => (typeof v === 'string' && v.trim() !== '') ? Number(v.replace(/[%\s]/g, '')) : v).find(v => typeof v === 'number' && isFinite(v) && v >= 0 && v <= 100);
      // A client's standing fee rule (rachel/client-fee-rules.js, DC Dec 11): service always its rate, tip never above its cap —
      // every caller (Rachel's chat + email orders, the connector's rachel_place_order / Voiceflow).
      const feeRule = require(RACHEL_DIR + '/client-fee-rules.js').ruleFor(input.client_name, input.company_name, (input.customer || {}).company);
      const serviceChargePct = feeRule && feeRule.service_rate != null ? Math.round(feeRule.service_rate * 10000) / 100 : scIn !== undefined ? scIn : 10;
      if (feeRule) console.log('[place_order] [client-fees] ' + feeRule.client + ': serviceChargePct ' + serviceChargePct + (scIn !== undefined && scIn !== serviceChargePct ? ' (passed ' + scIn + ', the rule wins)' : ''));
      else if (scIn !== undefined) console.log('[place_order] serviceChargePct ' + serviceChargePct + ' (passed)');
      const serviceChargeAmt = Math.round(productTotal * (serviceChargePct / 100) * 100) / 100;
      // tip_amount 0 is the customer's "no tip", not a missing value (|| turned it into 5%).
      const tipAmt0 = (typeof input.tip_amount === 'number' && input.tip_amount >= 0) ? input.tip_amount : Math.round(productTotal * 0.05 * 100) / 100;
      // Bevvi's checkout charges tipPct (a whole percent; the backend rounds it and ignores tipAmt — verified Dec 12,
      // BEVVI-AI-INFO-20261212-162619). A client's tip cap is the largest whole percent at or under the cap (capTip with the total).
      const tipC = require(RACHEL_DIR + '/client-fee-rules.js').capTip(tipAmt0, feeRule, productTotal);
      const tipPct = productTotal > 0 ? tipC.pct : 5;
      const tipAmt = feeRule && productTotal > 0 ? Math.round(productTotal * tipPct) / 100 : tipC.tip;   // what the checkout will charge
      if (feeRule && tipAmt !== Math.round(tipAmt0 * 100) / 100) console.log('[place_order] [client-fees] ' + feeRule.client + ': tip $' + tipAmt0 + ' -> ' + tipPct + '% = $' + tipAmt.toFixed(2) + ' (cap $' + feeRule.tip_cap + ', whole percent)');
      // Delivery charge (DC, Nov 10): sent on every order; $25 unless the caller passes one (0 = free delivery).
      const dcIn = [input.delivery_charge, input.delivery_fee].map(v => (typeof v === 'string' && v.trim() !== '') ? Number(v.replace(/[$,\s]/g, '')) : v).find(v => typeof v === 'number' && isFinite(v) && v >= 0);
      const deliveryCharge = dcIn !== undefined ? Math.round(dcIn * 100) / 100 : 25;
      console.log('[place_order] deliveryCharge ' + deliveryCharge + (dcIn !== undefined ? ' (passed)' : ' (default $25 — none passed)'));
      const parseAddr = (addr) => {
        const a = String(addr || '').replace(/\s+/g, ' ').trim();
        let m = a.match(/^(.*?),\s*([A-Za-z .'-]+?)[,\s]+([A-Z]{2})[,\s]+(\d{5})(?:-\d{4})?\s*$/);
        if (m) return { street: m[1].trim(), city: m[2].trim(), state: m[3], zip: m[4] };
        return { street: a, city: c.city || '', state: c.state || '', zip: c.zipcode || zip || '' };
      };
      // No company / building name in front of the street, on any channel (DC, Oct 28: "Google, 1395 Charleston Rd").
      const AXs = require(RACHEL_DIR + '/address-extract.js');
      for (const k of ['address', 'streetAddress']) {
        const sa = AXs.stripLeadingName(c[k]);
        if (sa.dropped) { console.log('[place_order] address: dropped ' + JSON.stringify(sa.dropped) + ' in front of the street (' + k + ')'); c[k] = sa.address; if (!input.company_name && !/\d/.test(sa.dropped)) input.company_name = sa.dropped; }
      }
      const pa = parseAddr(c.address);
      // Delivery instructions are for the driver: a "Company: X" line and order bookkeeping ("Replaces unpaid order BEVVI-...")
      // are taken out on every channel (rachel/delivery-instructions.js; DC, Oct 28).
      const diClean = require(RACHEL_DIR + '/delivery-instructions.js').clean(input.delivery_instructions);
      const companyName = String(input.company_name || c.company || '').trim() || diClean.company;
      if (diClean.removed.length) console.log('[place_order] delivery instructions cleaned: removed ' + diClean.removed.join('; ') + ' | kept ' + JSON.stringify(diClean.text));
      const body = {
        // Top-level email = the account every Rachel order is placed under: rachelai@getbevvi.com (DC, Oct 3). Until then
        // it was whoever asked (the email sender / Slack user), so orders were spread over staff accounts. The customer is
        // customerData.email; who asked is kept in our own order logs (requested_by).
        email: ORDER_ACCOUNT_EMAIL,
        products: products.map(p => ({
          productId:       p.product_id || p.productId || '',
          upc:             p.upc || '',
          name:            p.name || '',
          quantity:        p.qty || p.quantity || 1,
          establishmentId: p.establishmentId || ''
        })),
        customerData: {
          firstName:     c.firstName || c.first_name || '',
          lastName:      c.lastName  || c.last_name  || '',
          email:         c.email || '',
          streetAddress: c.streetAddress || pa.street,
          aptSuiteNum:   c.aptSuiteNum || '',
          city:          c.city || pa.city,
          state:         c.state || pa.state,
          zipcode:       c.zipcode || pa.zip || zip || '',
          phoneNumber:   (c.phone || c.phoneNumber || '').replace(/\D/g, '')
        },
        tipAmt, tipPct, serviceChargeAmt, serviceChargePct, deliveryCharge,
        deliveryDateTime:     input.delivery_datetime || '',
        deliveryInstructions: diClean.text,
        // The delivery date and time as the customer approved it ("Tue, Dec 15, 3:00 PM - 4:00 PM ET"; DC, Dec 10).
        deliveryDateTimeToDisplay: String(input.delivery_display || '').trim()
      };
      // The company (DC, Oct 28: "The company name field is Google, not the delivery instruction"). Sent as
      // customerData.companyName (DC, Dec 10) — only when the customer gave one; no company = no field at all.
      // BEVVI_ORDER_COMPANY_FIELD overrides the field name. Never put in the driver's note.
      if (companyName) {
        const cf = String(process.env.BEVVI_ORDER_COMPANY_FIELD || 'customerData.companyName').trim();   // DC, Dec 10: customerData.companyName
        if (/^customerData\.\w+$/.test(cf)) body.customerData[cf.split('.')[1]] = companyName;
        else if (/^\w+$/.test(cf)) body[cf] = companyName;
        console.log('[place_order] company ' + JSON.stringify(companyName) + (cf ? ' -> API field ' + cf : ' — no API company field configured (BEVVI_ORDER_COMPANY_FIELD), logged only'));
      }
      console.log('[shopping-agent] createCorpOrder body:', JSON.stringify(body));
      const ctrlCO = new AbortController(); const tCO = setTimeout(() => ctrlCO.abort(), 20000);
      let res;
      try {
        console.log('[place_order] account ' + body.email + ' | customer email ' + (body.customerData.email || 'NONE — no customer email known') + ' | requested by ' + (input.account_email || input.email || '?'));
        res = await fetch('https://api-client.getbevvi.com/api/bevvibot/createCorpOrder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrlCO.signal
        });
      } finally { clearTimeout(tCO); }
      // Bevvi's proxy returns HTML (502/503) when its upstream crashes; res.json() threw on
      // it and the failure was logged nowhere. Read text first, log it, then parse.
      const rawCO = await res.text();
      let data;
      try { data = JSON.parse(rawCO); }
      catch (e) {
        console.error('[shopping-agent] createCorpOrder NON-JSON response (' + res.status + '):', rawCO.slice(0, 200).replace(/\s+/g, ' '));
        return { success: false, order_id: '', payment_url: '', error: 'Bevvi order service returned HTTP ' + res.status + ' (upstream error, not a problem with the items or details)' };
      }
      console.log('[shopping-agent] createCorpOrder response (' + res.status + '):', JSON.stringify(data));
      const arr = Array.isArray(data) ? data[0] : (data || {});
      const paymentUrl = arr.url || arr.orderLink || arr.payment_url || '';
      let orderId = arr.orderNumber || arr.order_id || '';
      if (!orderId) {
        try {
          const tok = arr.token || (paymentUrl.match(/token=([^&]+)/) || [])[1] || '';
          const payload = tok.split('.')[1];
          if (payload) orderId = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')).orderNumber || '';
        } catch (e) {}
      }
      const success = arr.success === true || arr.success === 'true' || !!paymentUrl;
      if (!success) {
        const errMsg = String((arr.error && arr.error.message) || arr.message || arr.error || 'Order failed');
        const upcMatch = errMsg.match(/No Product found for the upc:\s*([A-Za-z0-9]+)/i);
        if (upcMatch) {
          const bad = products.find(p => String(p.upc) === upcMatch[1]);
          return { success: false, order_id: '', payment_url: '', unfulfillable_item: bad ? bad.name : ('UPC ' + upcMatch[1]), unfulfillable_upc: upcMatch[1], error: errMsg };
        }
        return { success: false, order_id: '', payment_url: '', error: errMsg };
      }
      // Order history (summary + itemized) for order_history queries.
      try {
        const orderLog = JSON.stringify({ ts: new Date().toISOString(), order_id: orderId, store: loc.kitchen, amount: Math.round((productTotal + serviceChargeAmt + tipAmt + deliveryCharge) * 100) / 100, delivery_charge: deliveryCharge, email: input.email || c.email || '', account: ORDER_ACCOUNT_EMAIL, requested_by: input.account_email || input.email || '', customer_email: c.email || '', zip });
        require('fs').appendFileSync('/home/ubuntu/logs/orders.jsonl', orderLog + '\n');
        const items = products.map(p => ({ name: p.name || '', upc: p.upc || '', qty: p.qty || p.quantity || 1, unit_price: parseFloat(p.price) || 0, line_total: Math.round((parseFloat(p.price) || 0) * (p.qty || p.quantity || 1) * 100) / 100 }));
        require('fs').appendFileSync('/home/ubuntu/logs/order-items.jsonl', JSON.stringify({ ts: new Date().toISOString(), order_id: orderId, email: input.email || c.email || '', items }) + '\n');
      } catch (e) { console.error('[shopping-agent] order log error:', e.message); }
      return { success: true, order_id: orderId, payment_url: paymentUrl, store: friendlyStore(loc.kitchen), error: '' };
    } catch (e) {
      return { success: false, order_id: '', payment_url: '', error: 'createCorpOrder failed: ' + e.message };
    }
  }

  return { error: 'Unknown intent: ' + name };
}

const TOOLS = [
  { name: 'product_query', description: 'Search for specific products. Use for do-you-have or show-me queries. A query may carry quantity (how many the customer needs): a generic ask then shows only products the store has that many of; a named product with too few in stock comes back with stock {available, similar}.', inputSchema: { type: 'object', properties: { queries: { type: 'array' }, zip: { type: 'string' }, email: { type: 'string' }, min_price: { type: 'number' }, max_price: { type: 'number' } }, required: ['queries', 'zip'] } },
  { name: 'menu_build', description: 'Build event beverage package with guest count and budget.', inputSchema: { type: 'object', properties: { guests: { type: 'number' }, hours: { type: 'number' }, budget: { type: 'number' }, categories: { type: 'array' }, zip: { type: 'string' }, email: { type: 'string' }, package_type: { type: 'string' }, spirit_types: { type: 'array' }, beer_style: { type: 'object' } }, required: ['guests', 'hours', 'zip'] } },
  { name: 'custom_list', description: 'Build package from named product list with quantities.', inputSchema: { type: 'object', properties: { named_products: { type: 'array' }, zip: { type: 'string' }, email: { type: 'string' }, budget: { type: 'number' } }, required: ['named_products', 'zip'] } },
  { name: 'alternatives', description: 'Alternatives for specific products this store does not carry, anchored to the original\'s market price and region.', inputSchema: { type: 'object', properties: { originals: { type: 'array', description: '[{name, category, ref_price?}]' }, zip: { type: 'string' }, email: { type: 'string' } }, required: ['originals', 'zip'] } },
  { name: 'recommendation', description: 'Get personalized recommendations based on occasion and customer history.', inputSchema: { type: 'object', properties: { occasion: { type: 'string' }, category: { type: 'string' }, zip: { type: 'string' }, email: { type: 'string' }, budget_per_bottle: { type: 'number' } }, required: ['zip'] } },
  { name: 'generate_proposal', description: 'Generate a PDF proposal from the active basket. Returns download URL.', inputSchema: { type: 'object', properties: { email: { type: 'string' }, client_name: { type: 'string' }, event_date: { type: 'string' }, notes: { type: 'string' } }, required: ['email', 'client_name'] } },
  { name: 'place_order', description: 'Place order after customer confirms. Pass line_items from previous result.', inputSchema: { type: 'object', properties: { line_items: { type: 'string' }, customer: { type: 'object' }, tip_amount: { type: 'number' }, delivery_datetime: { type: 'string' }, delivery_instructions: { type: 'string' }, zip: { type: 'string' } }, required: ['line_items', 'customer'] } },
  { name: 'order_history', description: 'Look up what the customer has ordered previously. Use when they ask what they bought before, their past orders, order history, or to reorder something from before. For relative date phrases ("yesterday", "last week", "in July"), compute the actual since/until ISO dates yourself based on the current date and pass them — the tool does not parse relative dates.', inputSchema: { type: 'object', properties: { email: { type: 'string' }, limit: { type: 'number', description: 'Max number of past orders to return, most recent first (default 5)' }, since: { type: 'string', description: 'ISO date YYYY-MM-DD — only return orders on or after this date' }, until: { type: 'string', description: 'ISO date YYYY-MM-DD — only return orders on or before this date' } }, required: ['email'] } }
];

function sendSSE(res, data) { res.write('data: ' + JSON.stringify(data) + '\n\n'); }

// QA log tagging (see rachel/log-tag.js): a request carrying x-qa-session logs with that tag.
const logTag = require(RACHEL_DIR + '/log-tag.js'); logTag.install();
const server = http.createServer(function(req, res) { return logTag.runTagged(req.headers[logTag.HEADER], () => handleRequest(req, res)); });
async function handleRequest(req, res) {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '2.0.0' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/mcp') {
    let body = '';
    req.on('data', function(chunk) { body += chunk; });
    // bind: a stream event does not carry the request's AsyncLocalStorage context (the QA tag) itself
    req.on('end', require('async_hooks').AsyncResource.bind(async function() {
      try {
        const msg = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        if (msg.method === 'initialize') {
          sendSSE(res, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'bevvi-shopping-agent', version: '2.0.0' }, capabilities: { tools: {} } } });
        } else if (msg.method === 'tools/list') {
          sendSSE(res, { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
        } else if (msg.method === 'tools/call') {
          let result = await executeTool(msg.params.name, msg.params.arguments || {});
          const reviewedIntents = ['product_query', 'menu_build', 'custom_list', 'recommendation', 'place_order'];
          if (reviewedIntents.includes(msg.params.name)) {
            try {
              const { reviewResult } = require('./reviewer.js');
              // Only fetch the taste profile for the intents that actually use it
              // (the LLM critic, which only runs for recommendation/menu_build) —
              // no need to pay the gbrain lookup cost for the other intents.
              let customerProfile = null;
              if ((msg.params.name === 'recommendation' || msg.params.name === 'menu_build') && msg.params.arguments && msg.params.arguments.email) {
                try { customerProfile = await getCustomerProfile(msg.params.arguments.email); } catch (e) {}
              }
              const review = await reviewResult(msg.params.name, result, msg.params.arguments || {}, customerProfile);
              if (!review.approved) {
                // A reviewer block must NOT become a bare success:false. Real failure: the
                // critic rejected a valid, numerically-checked party package as "skewed
                // toward expensive" (a price judgment its own prompt forbids); the LLM then
                // narrated the blocked package as if it had succeeded, with no basket behind
                // it. Return the real result WITH the concern attached, so Rachel presents
                // what was actually built and flags the critic's point honestly.
                console.log('[reviewer] concern attached (not blocking):', review.layer, '-', review.reason);
                result = Object.assign({}, result, {
                  review_note: review.reason,
                  review_layer: review.layer
                });
              }
            } catch (e) {
              console.error('[shopping-agent] reviewer error (failing open):', e.message);
              // Never let a reviewer bug block a legitimate result — fail open.
            }
          }
          sendSSE(res, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
        } else {
          sendSSE(res, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
        }
        res.end();
      } catch(e) {
        console.error('[shopping-agent] error:', e.message);
        // The SSE headers may already be out: answer on the stream instead of writing headers twice — that threw
        // ERR_HTTP_HEADERS_SENT and killed the process (15x in shopping-agent.log; Nov 14 staging: a "fetch failed" mid-build).
        if (res.headersSent) { try { sendSSE(res, { jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } }); res.end(); } catch (e2) {} }
        else { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
      }
    }));
    return;
  }
  res.writeHead(404); res.end('Not found');
}

server.listen(PORT, '127.0.0.1', function() {
  console.log('[shopping-agent] Bevvi Shopping Agent v2 on http://127.0.0.1:' + PORT);
});
