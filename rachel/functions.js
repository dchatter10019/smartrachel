/**
 * Rachel Functions — Node.js port of Voiceflow function calls
 * GetProductURL, AddToCart, CalculateQuantities, CalculateBasket
 */

const PM = require('./product-match.js');
const CORE_FIRST = require('../store-agent/core-first.js');   // a brand's core expression before another line of it
// Version / descriptor words that are never a brand of their own in a split request (F-0326).
const SPLIT_DESCRIPTOR = new Set(['extra', 'premier', 'premium', 'light', 'lite', 'special', 'original', 'classic', 'reserve', 'select', 'gold', 'silver', 'black', 'ultra', 'export', 'golden', 'dark', 'pale']);
const CATALOG = require('./catalog-api.js');   // the catalog search (legacy searchCorpProducts or getProducts)   // request -> product fit, per list line (buildPackage named products)

// ─── GET PRODUCT URL ─────────────────────────────────────────────────────────

async function getProductURL({ product_name, kitchen_location, client_id, min_price = 0, max_price = 999999, limit = 100 }) {
  if (!product_name || !kitchen_location) {
    return { product_found: false, product_id: "", products_json: "[]", result_count: 0, debug_info: "Missing product_name or kitchen_location" };
  }

  kitchen_location = kitchen_location.replace(/–/g, '-');

  try {
    // kitchen_location may be a 'zip:XXXXX' sentinel for zips with no hardcoded
    // kitchen_location mapping (see shopping-agent.js resolveLocation) — the search
    // API supports resolving directly from zipcode, so use that param instead.
    const isZipSentinel = kitchen_location.indexOf('zip:') === 0;
    const url = isZipSentinel
      ? `https://api-client.getbevvi.com/api/corpproducts/searchCorpProducts?zipcode=${encodeURIComponent(kitchen_location.slice(4))}&searchBy=${encodeURIComponent(product_name)}&limit=${limit}&client=bevvibot${min_price > 0 ? '&min='+min_price : ''}${max_price < 999999 ? '&max='+max_price : ''}`
      : `https://api-client.getbevvi.com/api/corpproducts/searchCorpProducts?location=${encodeURIComponent(kitchen_location)}&searchBy=${encodeURIComponent(product_name)}&limit=${limit}&client=bevvibot${min_price > 0 ? '&min='+min_price : ''}${max_price < 999999 ? '&max='+max_price : ''}`;
    const response = await fetch(url);
    if (!response.ok) return { product_found: false, product_id: "", products_json: "[]", result_count: 0, debug_info: `API HTTP error: ${response.status}` };

    const data = await response.json();
    if (!Array.isArray(data) || data.length === 0) return { product_found: false, product_id: "", products_json: "[]", result_count: 0, debug_info: "No results" };

    const filtered = data.filter(p => {
      const price = p.salePrice || p.price || 0;
      return price >= min_price && price <= max_price;
    }).slice(0, limit);

    if (filtered.length === 0) return { product_found: false, product_id: "", products_json: "[]", result_count: 0, debug_info: `${data.length} results but 0 in price range $${min_price}-$${max_price}` };

    const products = filtered.map(p => {
      const price = p.salePrice || p.price || 0;
      const size = p.size && p.units ? `${p.size}${p.units}` : "";
      const url = p.url || (p.slug ? `https://airculinaire.getbevvi.com/productdetail/${p.slug}` : "");
      const product_id = (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || "";
      return { name: p.name || "", price: price ? `$${price}` : "", size, url, product_id, upc: p.upc || "" };
    });

    return {
      product_found: true,
      result_count: products.length,
      products_json: JSON.stringify(products),
      product_id: products[0]?.product_id || "",
      debug_info: `${data.length} → filter:${filtered.length}`
    };
  } catch (err) {
    return { product_found: false, product_id: "", products_json: "[]", result_count: 0, debug_info: `Error: ${err.message}` };
  }
}

// ─── ADD TO CART ──────────────────────────────────────────────────────────────

async function addToCart({ accountId, client, location, quantity = 1, product_id }) {
  try {
    const url = `https://api.getbevvi.com/api/bevvibot/addToShoppingCart?accountId=${encodeURIComponent(accountId)}&client=bevvibot&location=${encodeURIComponent(location)}&quantity=${encodeURIComponent(quantity)}&corpproduct=${encodeURIComponent(product_id)}`;
    const response = await fetch(url, { method: 'GET', headers: { 'Content-Type': 'application/json' } });
    const data = await response.json();
    if (!response.ok) return { success: false, error: `API error: ${response.status} - ${data?.message || 'Unknown error'}` };
    return { success: true, cartData: JSON.stringify(data) };
  } catch (err) {
    return { success: false, error: err.message || 'Network error' };
  }
}

// (calculateQuantities / runCustomMode removed: dead, unexported-in-practice duplicate of
//  buildPackage's custom path. It was never called anywhere, carried a pre-existing
//  undefined `learned_splits` reference, and misled a debugging session into patching
//  the wrong function. buildPackage (below) is the live implementation.)

function calculateBasket({ total_budget, line_items }) {
  total_budget = parseFloat(total_budget) || 0;

  let products = line_items;
  if (typeof products === 'string') {
    try { products = JSON.parse(products); } catch (e) {
      return { success: "false", error: "Invalid line_items JSON: " + e.message };
    }
  }

  if (!Array.isArray(products) || products.length === 0) {
    return { success: "false", error: "No line_items provided" };
  }

  const isQuoteMode = total_budget >= 999999;
  const lineItems = [];
  let subtotal = 0;

  for (const p of products) {
    const qty       = parseInt(p.qty || p.quantity) || 1;
    const priceRaw  = p.price || p.unit_price || 0;
    const price     = typeof priceRaw === 'string' ? parseFloat(priceRaw.replace(/[^0-9.]/g, '')) || 0 : parseFloat(priceRaw) || 0;
    const lineTotal = Math.round(qty * price * 100) / 100;
    subtotal += lineTotal;
    lineItems.push({ name: p.name || "Unknown", product_id: p.product_id || "", category: p.category || "", qty, unit_price: price.toFixed(2), line_total: lineTotal.toFixed(2) });
  }

  subtotal = Math.round(subtotal * 100) / 100;

  const productBudget    = isQuoteMode ? subtotal : Math.round(((total_budget - 25) / 1.25) * 100) / 100;
  const estimatedTax     = Math.round(subtotal * 0.10 * 100) / 100;
  const serviceCharge    = Math.round(subtotal * 0.10 * 100) / 100;
  const tip              = Math.round(subtotal * 0.05 * 100) / 100;
  const delivery         = 25.00;
  const feesTotal        = Math.round((estimatedTax + serviceCharge + tip + delivery) * 100) / 100;
  const estimatedGrandTotal = Math.round((subtotal + feesTotal) * 100) / 100;
  const utilizationPct   = productBudget > 0 ? Math.round((subtotal / productBudget) * 100) : 0;

  let status = "PASS";
  if (!isQuoteMode) {
    if (utilizationPct < 75)  status = "WARN_UNDERSPEND";
    if (utilizationPct > 100) status = "WARN_OVERSPEND";
    if (utilizationPct > 115) status = "FAIL_CRITICAL_OVERSPEND";
  }

  return {
    success: "true", error: "",
    status,
    product_budget:         String(productBudget),
    product_total:          String(subtotal),
    utilization_pct:        String(utilizationPct),
    fees: {
      estimated_tax:   String(estimatedTax),
      service_charge:  String(serviceCharge),
      tip:             String(tip),
      delivery:        String(delivery),
      fees_total:      String(feesTotal)
    },
    estimated_grand_total: String(estimatedGrandTotal),
    total_budget:          String(total_budget),
    line_items_validated:  JSON.stringify(lineItems)
  };
}

// --- GET PRODUCTS BY ZIP (new API) ---
async function getProductURLByZip({ product_name, zipcode, client_id, min_price, max_price, limit, exclude_sparkling }) {
  min_price = parseFloat(min_price) || 0;
  max_price = parseFloat(max_price) || 999999;
  limit = parseInt(limit) || 10;
  const doExcludeSparkling = exclude_sparkling === true || exclude_sparkling === 'true';

  if (!zipcode) {
    return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'Missing zipcode' };
  }

  const sparklingKeywords = ['brut','champagne','prosecco','cava','cremant','sparkling','ruinart','veuve clicquot','dom perignon','moet','krug','taittinger','bollinger','mumm'];

  try {
    let data = [];
    console.log('[getProductURLByZip] zipcode:', zipcode, 'product_name:', product_name);
    {
      // Direct zipcode-based search — API now resolves the store from zipcode itself,
      // no kitchen_location mapping needed.
      const effectiveClient = client_id || 'airculinaire';
      const scUrl = 'https://api-client.getbevvi.com/api/corpproducts/searchCorpProducts?zipcode=' + encodeURIComponent(zipcode) + '&searchBy=' + encodeURIComponent(product_name || '') + '&limit=100&client=' + encodeURIComponent(effectiveClient) + (min_price > 0.01 ? '&min='+min_price : '') + (max_price < 9999 ? '&max='+max_price : '');
      const scRes = await fetch(scUrl);
      if (scRes.ok) {
        const scData = await scRes.json();
        if (Array.isArray(scData) && scData.length > 0) {
          // searchCorpProducts already filtered by name — return directly
          const mapped = scData.slice(0, limit).map(p => ({
            name: p.name || '',
            price: p.salePrice || p.price ? '$' + (p.salePrice || p.price) : '',
            size: p.size && p.units ? p.size + ' ' + p.units : '',
            url: p.url || (p.slug ? 'https://airculinaire.getbevvi.com/productdetail/' + p.slug : ''),
            product_id: (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || '',
            upc: p.upc || ''
          }));
          return { product_found: true, result_count: mapped.length, products_json: JSON.stringify(mapped), product_id: mapped[0]?.product_id || '', upc: mapped[0]?.upc || '', debug_info: 'zip:' + zipcode };
        }
      }
    }
    {
      // Fall back to getProducts API for unmapped zips
      const url = 'https://api-client.getbevvi.com/api/corpproducts/getProducts?zipcode=' + encodeURIComponent(zipcode);
      const response = await fetch(url);
      if (!response.ok) return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'API error: ' + response.status };
      const json = await response.json();
      data = json.products || [];
    }
    if (!Array.isArray(data) || data.length === 0) {
      // Fallback: try searchCorpProducts with mapped kitchen location
      
  // Zip to kitchen location mapping (fallback when getProducts returns nothing)
  const ZIP_TO_KITCHEN = {
    '07608': 'Teterboro - NJ', '07631': 'Teterboro - NJ', '07652': 'Teterboro - NJ',
    '07666': 'Teterboro - NJ', '07670': 'Teterboro - NJ', '07024': 'Teterboro - NJ',
    '07010': 'Teterboro - NJ', '07026': 'Teterboro - NJ', '07047': 'Teterboro - NJ',
    '07072': 'Teterboro - NJ', '07073': 'Teterboro - NJ', '07074': 'Teterboro - NJ',
    '10001': 'Celonis - NYC', '10002': 'Celonis - NYC', '10003': 'Celonis - NYC',
    '10004': 'Celonis - NYC', '10005': 'Celonis - NYC', '10006': 'Celonis - NYC',
    '10007': 'Celonis - NYC', '10008': 'Celonis - NYC', '10009': 'Celonis - NYC',
    '10010': 'Celonis - NYC', '10011': 'Celonis - NYC', '10012': 'Celonis - NYC',
    '10013': 'Celonis - NYC', '10014': 'Celonis - NYC', '10016': 'Celonis - NYC',
    '10017': 'Celonis - NYC', '10018': 'Celonis - NYC', '10019': 'Celonis - NYC',
    '10020': 'Celonis - NYC', '10021': 'Celonis - NYC', '10022': 'Celonis - NYC',
    '10023': 'Celonis - NYC', '10024': 'Celonis - NYC', '10025': 'Celonis - NYC',
    '10026': 'Celonis - NYC', '10027': 'Celonis - NYC', '10028': 'Celonis - NYC'
  };

      const kitchenLoc = ZIP_TO_KITCHEN[zipcode];
      if (kitchenLoc) {
        console.log('[getProducts] fallback to searchCorpProducts for', zipcode, '→', kitchenLoc);
        const fallbackUrl = 'https://api-client.getbevvi.com/api/corpproducts/searchCorpProducts?location=' + encodeURIComponent(kitchenLoc) + '&searchBy=' + encodeURIComponent(product_name || '') + '&limit=100&client=' + encodeURIComponent(client_id || 'airculinaire');
        const fbRes = await fetch(fallbackUrl);
        if (fbRes.ok) {
          const fbData = await fbRes.json();
          if (Array.isArray(fbData) && fbData.length > 0) {
            const mapped = fbData.map(p => ({
              name: p.name, upc: p.upc || '', price: p.salePrice || p.price || 0,
              size: p.size && p.units ? p.size + p.units : '',
              url: p.url || (p.slug ? 'https://airculinaire.getbevvi.com/productdetail/' + p.slug : ''),
              product_id: (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || '',
              category: p.category || '', in_stock: true
            }));
            return { product_found: true, products_json: JSON.stringify(mapped), result_count: mapped.length, debug_info: 'fallback:' + kitchenLoc };
          }
        }
      }
      return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'No inventory at this zip' };
    }

    let filtered = data;
    if (product_name) {
      const searchTerms = product_name.toLowerCase().split(/\s+/);
      filtered = data.filter(function(p) {
        const haystack = ((p.name || '') + ' ' + (p.category || '') + ' ' + (p.subCategory || '') + ' ' + (p.varietal || '') + ' ' + (p.brandinfo || '')).toLowerCase();
        return searchTerms.some(function(term) { return haystack.indexOf(term) !== -1; });
      });
    }

    filtered = filtered.filter(function(p) {
      const price = p.salePrice || p.price || 0;
      return price >= min_price && price <= max_price;
    });

    if (doExcludeSparkling) {
      filtered = filtered.filter(function(p) {
        const n = (p.name || '').toLowerCase();
        return !sparklingKeywords.some(function(kw) { return n.indexOf(kw) !== -1; });
      });
    }

    if (filtered.length === 0) return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'No results matching: ' + product_name };

    filtered.sort(function(a, b) { return (b.salePrice || b.price || 0) - (a.salePrice || a.price || 0); });

    const products = filtered.slice(0, limit).map(function(p) {
      const price = p.salePrice || p.price || 0;
      const size = p.size && p.units ? p.size + ' ' + p.units : '';
      return {
        name: p.name || '',
        price: price ? '$' + price : '',
        size: size,
        url: p.url || '',
        product_id: (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || '',
        upc: p.upc || p.origanlUpc || ''
      };
    });

    // If no filtered results, try searchCorpProducts fallback
    if (products.length === 0) {
      const ZIP_TO_KITCHEN2 = {
        '07608': 'Teterboro - NJ', '07631': 'Teterboro - NJ', '07652': 'Teterboro - NJ',
        '07666': 'Teterboro - NJ', '07670': 'Teterboro - NJ', '07024': 'Teterboro - NJ',
        '07010': 'Teterboro - NJ', '07026': 'Teterboro - NJ', '07047': 'Teterboro - NJ',
        '07072': 'Teterboro - NJ', '07073': 'Teterboro - NJ', '07074': 'Teterboro - NJ',
        '10001': 'Celonis - NYC', '10002': 'Celonis - NYC', '10003': 'Celonis - NYC',
        '10010': 'Celonis - NYC', '10011': 'Celonis - NYC', '10016': 'Celonis - NYC',
        '10019': 'Celonis - NYC', '10022': 'Celonis - NYC', '10028': 'Celonis - NYC'
      };
      const kitchenLoc = ZIP_TO_KITCHEN2[zipcode];
      if (kitchenLoc && product_name) {
        try {
          console.log('[getProducts] fallback searchCorpProducts:', zipcode, '->', kitchenLoc);
          const fbUrl = 'https://api-client.getbevvi.com/api/corpproducts/searchCorpProducts?location=' + encodeURIComponent(kitchenLoc) + '&searchBy=' + encodeURIComponent(product_name) + '&limit=20&client=' + encodeURIComponent(client_id || 'airculinaire');
          const fbRes = await fetch(fbUrl);
          if (fbRes.ok) {
            const fbData = await fbRes.json();
            if (Array.isArray(fbData) && fbData.length > 0) {
              const fbProducts = fbData.slice(0, limit).map(function(p) {
                return {
                  name: p.name || '',
                  price: p.salePrice || p.price ? '$' + (p.salePrice || p.price) : '',
                  size: p.size && p.units ? p.size + ' ' + p.units : '',
                  url: p.url || (p.slug ? 'https://airculinaire.getbevvi.com/productdetail/' + p.slug : ''),
                  product_id: (p.corpProductFilter && p.corpProductFilter.corpProductId) || p.id || '',
                  upc: p.upc || ''
                };
              });
              return { product_found: true, result_count: fbProducts.length, products_json: JSON.stringify(fbProducts), product_id: fbProducts[0]?.product_id || '', upc: fbProducts[0]?.upc || '', debug_info: 'fallback:' + kitchenLoc };
            }
          }
        } catch(e) { console.error('[getProducts] fallback error:', e.message); }
      }
      return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'No match at zip ' + zipcode };
    }
  } catch(err) {
    return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'Error: ' + err.message };
  }
  return { product_found: false, products_json: '[]', result_count: 0, debug_info: 'No result' };
}

// A cider in any spelling (Nov 9, DC on Claude Code: "Stella Artois Cidre" passed the English-only filter as the
// second "beer" of a 15-guest event — 48 bottles for 15 beer servings).
function bottleMlOf(t){ var s=String(t||'').toLowerCase(); if(/\d\s*x\s*\d/.test(s)) return 0; var m=s.match(/(\d+(?:\.\d+)?)\s*(ml|l|cl|liters?|litres?)\b/); if(!m) return 0; var v=+m[1]; return /^l|^lit/.test(m[2])?v*1000:m[2]==='cl'?v*10:v; }
var CIDER_RE=/\b(ciders?|cidres?|cidras?|sidras?|sidres?)\b/i;

async function buildPackage(iv) {
  var guests = parseInt(iv.guests) || 0;
  var hours = parseFloat(iv.hours) || 0;
  var drinksPerPersonInput = parseFloat(iv.drinks_per_person) || 0;
  // "only 750 mL or larger bottles for wine and spirits" (rachel/bottle-size.js; Nov 9: a 375 mL Chandon went in anyway).
  var minBottleMl = parseFloat(iv.min_bottle_ml) || 0;
  // "use only 750 ml bottles" in the brief (rachel/bottle-only.js; Nov 18): wine / spirit slots take that size when the store has it.
  var exactBottleMl = parseFloat(iv.exact_bottle_ml) || 0;
  var rawPackageType = iv.package_type;
  var isCustom = (rawPackageType === "CUSTOM" || rawPackageType === "custom");
  var isSplit = (rawPackageType === "SPLIT" || rawPackageType === "split");
  var packageType = isCustom ? "CUSTOM" : (isSplit ? "SPLIT" : (parseInt(rawPackageType) || 5));
  var totalBudget = parseFloat(iv.total_budget) || 0;
  var beerPackSize = parseInt(iv.beer_pack_size) || 12;
  var kitchenLocation = String(iv.kitchen_location || "").replace(/\u2013/g, "-");
  var clientName = String(iv.client_name || "");
  var hardSeltzer = String(iv.hard_seltzer || "") === "true";
  var naBeer = String(iv.na_beer || "") === "true";
  var capWineMin = parseFloat(iv.wine_min_price) || 0;
  var capWineMax = parseFloat(iv.wine_max_price) || 0;
  var capBeerMin = parseFloat(iv.beer_min_price) || 0;
  var capBeerMax = parseFloat(iv.beer_max_price) || 0;
  var capSpiritMin = parseFloat(iv.spirit_min_price) || 0;
  var capSpiritMax = parseFloat(iv.spirit_max_price) || 0;
  var hasPriceCaps = !!(capWineMax || capBeerMax || capSpiritMax || capWineMin || capBeerMin || capSpiritMin);
  // Stability hint: previously-selected products for this session, keyed by slot
  // label. When a rebuild happens (e.g. customer adds a cocktail), we prefer to keep
  // the product already chosen for a slot if it still fits the price ceiling, rather
  // than re-searching and landing on a different bottle at the same tier. Customers
  // found it odd that "add an Old Fashioned" changed their wine.
  var priorByLabel = {};
  if (iv.prior_line_items) { try { var _pl = JSON.parse(iv.prior_line_items) || []; for (var _p = 0; _p < _pl.length; _p++) { if (_pl[_p] && _pl[_p].label) priorByLabel[String(_pl[_p].label).toLowerCase()] = _pl[_p]; } } catch(e) {} }
  var cocktailIngredients = [];
  if (iv.cocktail_ingredients) { try { cocktailIngredients = JSON.parse(iv.cocktail_ingredients) || []; } catch(e) { cocktailIngredients = []; } }
  if (!Array.isArray(cocktailIngredients)) cocktailIngredients = [];
  var namedProducts = [];
  if (iv.named_products) { try { namedProducts = JSON.parse(iv.named_products) || []; } catch(e) { namedProducts = []; } }
  if (!Array.isArray(namedProducts)) namedProducts = [];

  function fail(msg) {
    return { success:"false", error:msg, line_items:"[]", line_items_display:"",
      product_total:"0", estimated_tax:"0", estimated_service:"0", estimated_tip:"0",
      delivery_fee:"25", estimated_grand_total:"0", product_budget:"0", budget_used_pct:"0",
      preferred_brands:"", unavailable:"", total_drinks:"0", summary:"", is_custom_mode:isCustom?"true":"false" };
  }

  // Resolve kitchen_location from zipcode if not provided
  if (!kitchenLocation && iv.zipcode) {
    const ZIP_MAP = {
      '07608': 'Teterboro - NJ', '07631': 'Teterboro - NJ', '07652': 'Teterboro - NJ',
      '07666': 'Teterboro - NJ', '07670': 'Teterboro - NJ', '07024': 'Teterboro - NJ',
      '07010': 'Teterboro - NJ', '07026': 'Teterboro - NJ', '07047': 'Teterboro - NJ',
      '07072': 'Teterboro - NJ', '07073': 'Teterboro - NJ', '07074': 'Teterboro - NJ',
      '10001': 'Celonis - NYC', '10002': 'Celonis - NYC', '10003': 'Celonis - NYC',
      '10010': 'Celonis - NYC', '10011': 'Celonis - NYC', '10016': 'Celonis - NYC',
      '10019': 'Celonis - NYC', '10022': 'Celonis - NYC', '10028': 'Celonis - NYC'
    };
    const CLIENT_MAP = { 'Teterboro - NJ': 'airculinaire', 'Celonis - NYC': 'fooda' };
    // Always search by ZIP. The kitchen-name (location=) variant is client-specific and
    // returns nothing under client=bevvibot; the backend resolves the store from the zip.
    // Real regression: 10019/10451/02110 (mapped) returned 0 while 94104 (unmapped) worked.
    kitchenLocation = iv.zipcode ? 'ZIP:' + String(iv.zipcode).trim() : (ZIP_MAP[iv.zipcode] || '');
    if (kitchenLocation) clientName = CLIENT_MAP[kitchenLocation] || 'airculinaire'; // always use mapped client
  }

  if (guests <= 0 || (hours <= 0 && drinksPerPersonInput <= 0)) return fail("Missing guests, and neither hours nor drinks_per_person was given");
  if (totalBudget <= 0 && !isSplit) return fail("Missing total_budget");
  var isQuoteMode = (totalBudget >= 999999) || isSplit;
  if (totalBudget < 150 && !isQuoteMode) return fail("Budget $" + totalBudget + " is below the $150 minimum.");
  if (!kitchenLocation || !clientName) return fail("Missing kitchen_location or client_name");
  if (isCustom && namedProducts.length === 0) return fail("package_type=CUSTOM requires named_products");

  var baseDpp;
  if (drinksPerPersonInput > 0) {
    // Customer specified drinks-per-person directly — use it as-is rather than
    // deriving it from event duration. This is what actually drives quantity
    // calculations everywhere downstream (totalDrinks, category splits, custom
    // mode caps), so no other logic needs to change once this is set correctly.
    baseDpp = drinksPerPersonInput;
  } else {
    // Rule of thumb (DC, Sep 27): 2 drinks per guest in the first hour, then 1 per hour —
    // 1h=2, 2h=3, 3h=4, 4h=5. Was a lower table (3h=2.9) with 0.8/0.9 cuts for wine-only
    // and wine+liquor events; those cuts are gone too.
    baseDpp = hours <= 1 ? 2 : 2 + (hours - 1);
  }
  var mult = 1.0;
  // Customer's "what will your guests drink most?" answer — {"wine":..,"beer":..,"spirits":..}.
  var servingMix=null;
  try { servingMix=typeof iv.serving_mix==="string"?(iv.serving_mix?JSON.parse(iv.serving_mix):null):(iv.serving_mix||null); } catch(e){ servingMix=null; }

  var productBudget = isQuoteMode ? 0 : require('./budget-fees.js').productBudget(totalBudget, iv.fees);   // at the customer's own fees (Dec 11)

  var NOT_PREFERRED = ["woodbridge","meiomi","robert mondavi private selection","cook's","cooks","simi","j. roget","caymus","cakebread","opus one","silver oak","far niente","duckhorn","stag's leap","stags leap"];
  var PREFERRED = ["moet & chandon","moet and chandon","dom perignon","veuve clicquot","krug","ruinart","mercier",
    "chandon","cloudy bay","terrazas","cape mentelle","newton vineyard","chateau d'yquem","chateau cheval blanc","colgin","joseph phelps",
    "hennessy","glenmorangie","ardbeg","belvedere","corona","modelo","pacifico","victoria",
    "robert mondavi winery","schrader","mount veeder","the prisoner","kim crawford","ruffino","sea smoke","lingua franca",
    "high west","nelson's green brier","mi campo",   // Casa Noble dropped (Voiceflow v2.5, Oct 21)
    "kendall-jackson","kendall jackson","la crema","cambria","carmel road","matanzas creek","murphy-goode","murphy goode","freemark abbey",
    "cardinale","lokoya","mt. brave","mt brave","gran moraine","bardstown bourbon","green river distilling"];

  function brandStatus(name) {
    var n = (name||"").toLowerCase();
    for (var i=0;i<NOT_PREFERRED.length;i++) if (n.indexOf(NOT_PREFERRED[i])>=0) return "other";
    for (var j=0;j<PREFERRED.length;j++) if (n.indexOf(PREFERRED[j])>=0) return "preferred";
    return "other";
  }
  function preferredLabel(name) {
    var n = (name||"").toLowerCase();
    for (var i=0;i<NOT_PREFERRED.length;i++) if (n.indexOf(NOT_PREFERRED[i])>=0) return "";
    for (var j=0;j<PREFERRED.length;j++) if (n.indexOf(PREFERRED[j])>=0) return PREFERRED[j];
    return "";
  }

  var MINI_WORDS = ["miniature","sample"," nip","airline"];
  function isMini(p) {
    var s = ((p.name||"")+" "+(p.sizeStr||"")).toLowerCase();
    for (var i=0;i<MINI_WORDS.length;i++) if (s.indexOf(MINI_WORDS[i])>=0) return true;
    if (/(^|[^a-z])mini([^a-z]|$)/.test(s)) return true;
    if (/(^|[^0-9])(50|100|200)\s?ml/.test(s)) return true;
    return false;
  }

  var RED_KW=["cabernet","merlot","pinot noir","malbec","syrah","shiraz","zinfandel","tempranillo","sangiovese","grenache","nebbiolo","mourvedre","petit verdot","carmenere","gamay","barbera","red blend","chianti","cotes du rhone","rioja","red wine","bordeaux","brunello","barolo","amarone","montepulciano"];
  var WHITE_KW=["sauvignon blanc","chardonnay","pinot grigio","pinot gris","riesling","moscato","muscat","viognier","gewurztraminer","albarino","chenin blanc","gruner","semillon","torrontes","white blend","chablis","white burgundy","sancerre","pouilly","white wine","vermentino","soave","gavi"];
  var SPARK_KW=["sparkling","champagne","prosecco","cava","brut","franciacorta","lambrusco","spumante","cremant","nectar imperial"];
  var NON_WINE=["vermouth","sake","port","sherry","rose","ros\u00e9"];
  var SPIRIT_KW={vodka:["vodka"],rum:["rum"],bourbon:["bourbon","whiskey","whisky"],gin:["gin"],tequila:["tequila"]};
  var ALL_SPIRIT_WORDS=["vodka","rum","bourbon","whiskey","whisky","gin","tequila","scotch","cognac","brandy","mezcal","liqueur"];

  function nameHasAny(name,kws) { var n=(name||"").toLowerCase(); for (var i=0;i<kws.length;i++) if (n.indexOf(kws[i])>=0) return true; return false; }
  function classifyOk(slotType,p) {
    var name=(p.name||"").toLowerCase();
    if (isMini(p)) return false;
    if (slotType==="red") return nameHasAny(name,RED_KW)&&!nameHasAny(name,WHITE_KW)&&!nameHasAny(name,SPARK_KW)&&!nameHasAny(name,NON_WINE)&&!nameHasAny(name,ALL_SPIRIT_WORDS)&&name.indexOf("beer")<0;
    if (slotType==="white") return nameHasAny(name,WHITE_KW)&&!nameHasAny(name,SPARK_KW)&&!nameHasAny(name,NON_WINE)&&!nameHasAny(name,ALL_SPIRIT_WORDS);
    if (slotType==="sparkling") return nameHasAny(name,SPARK_KW)&&!nameHasAny(name,NON_WINE)&&!nameHasAny(name,ALL_SPIRIT_WORDS);
    // A beer slot is alcoholic beer: Beck's Non Alcoholic came back for "Beck's" (Oct 7, Oktoberfest event).
    // ...and never a flavoured malt drink / RTD the catalog files under Beer (Dec 3: Simply Spiked, Seagram's Escapes; beer-styles.js).
    if (slotType==="beer") return !nameHasAny(name,ALL_SPIRIT_WORDS.concat(RED_KW).concat(WHITE_KW).concat(SPARK_KW))&&!require('./drink-type.js').isNA(p)&&!require('./beer-styles.js').isMaltDrink(p);
    if (slotType==="seltzer") return name.indexOf("seltzer")>=0||name.indexOf("claw")>=0||name.indexOf("truly")>=0||name.indexOf("high noon")>=0;
    if (slotType==="nabeer") return name.indexOf("non alcoholic")>=0||name.indexOf("non-alcoholic")>=0||name.indexOf("0.0")>=0||name.indexOf("athletic")>=0||name.indexOf("na beer")>=0;
    if (SPIRIT_KW[slotType]) {
      // Whole words: "gin" is inside "Disaronno Originale Amaretto" (live, Oct 21: the gin slot took it), "rum" inside "Rumchata".
      var hasW=function(n,ws){ return ws.some(function(w){ return new RegExp('\\b'+w+'\\b').test(n); }); };
      if (!hasW(name,SPIRIT_KW[slotType])) return false;
      // A spirit slot is the spirit: never a wine aged in its barrels ("1000 Stories Zinfandel Bourbon") or a cream / nog /
      // liqueur / canned cocktail that carries its word. Oct 7: the bourbon slot took the Zinfandel, the budget fit then
      // swapped it for Evan Williams Egg Nog.
      if (nameHasAny(name,RED_KW.concat(WHITE_KW).concat(SPARK_KW))||/\b(wine|nog|eggnog|cream|liqueur|cocktails?|ready to drink|rtd|punch|lemonade|seltzer|soda)\b/.test(name)) return false;
      for (var t in SPIRIT_KW) {
        if (t===slotType) continue;
        for (var k=0;k<SPIRIT_KW[t].length;k++) { var w=SPIRIT_KW[t][k]; if (SPIRIT_KW[slotType].indexOf(w)>=0) continue; if (hasW(name,[w])) return false; }
      }
      return true;
    }
    return true;
  }

  // Strip trailing size/pack/volume wording from a search term before hitting the
  // catalog API — confirmed via direct testing that the search does literal text
  // matching against catalog product names, and shorthand size notation the customer
  // or LLM might naturally use ("750mL", "1L", "6 pack") does NOT match the catalog's
  // actual format ("750 ML", "1 L", "6x12 OZ Bottle"), silently returning zero results
  // for genuinely available products. Rather than trying to normalize every possible
  // shorthand to the exact right catalog format (error-prone — many unit/pack
  // conventions), stripping size wording entirely is simpler and was confirmed to work
  // just as reliably as an exactly-matching size in every case tested.
  function stripSizeFromSearchTerm(term) {
    return String(term || '')
      .replace(/\b\d+(\.\d+)?\s*m?l\b/gi, '')       // 750mL, 750ML (was case-sensitive: "750ML" stayed, Dec 4), 1L, 1.75L, 750 ml
      .replace(/\b\d+(\.\d+)?\s*(oz|OZ)\b/g, '')       // 12oz, 12 OZ
      .replace(/\b\d+\s*x\s*\d+\s*(oz|OZ|m?[lL])?\b/g, '') // 6x12, 24x12oz
      .replace(/\b(\d+[\s-]?)?pack\b/gi, '')             // 6 pack, 6-pack, pack
      .replace(/\bcase\s+of\b/gi, '')                     // case of
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // One catalog call per distinct term per build. Real (Oct 15 nightly, F-0045): a 16-line email quote made 167 catalog
  // calls (72 repeats of the same term — "beer" 12x, each fallback tier re-searching the brand word) and took ~145s;
  // the QA turn limit is 300s. Only successful answers are kept (a failed call is retried by the next caller); every
  // caller gets its own copies (rows are annotated downstream).
  var rawCache = {};
  var STOCK = require('./stock.js'), rowById = {};   // product_id -> its catalog row (stock count) for the last step
  function rawSearch(term) {
    var k = String(term || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!rawCache[k]) rawCache[k] = rawSearchUncached(term).then(function(r) { if (!r.ok) delete rawCache[k]; return r.rows; }, function(e) { delete rawCache[k]; throw e; });
    return rawCache[k].then(function(rows) { return rows.map(function(p) { return Object.assign({}, p); }); });
  }
  async function rawSearchUncached(term) {
    var isZipSentinel = kitchenLocation.indexOf('zip:') === 0;
    var catQ = isZipSentinel ? { zip: kitchenLocation.slice(4), q: term, limit: 100, client: clientName } : { location: kitchenLocation, q: term, limit: 100, client: clientName };
    var cu = CATALOG.catalogUrl(catQ), url = cu.url;   // legacy or getProducts (catalog-api.js)
    var res=await fetch(url);
    if (!res.ok) return { ok: false, rows: [] };
    var data=CATALOG.rowsFrom(await res.json().catch(function(){ return null; }), cu.mode, catQ);
    if (!Array.isArray(data)) return { ok: false, rows: [] };
    // Catalog guard on the package builder's searches too (bad rows, duplicate listings decided on
    // the market price, size conflicts). DC, Sep 27: only shopping-agent searches were guarded, so
    // event packages could pick a row the guard hides elsewhere ("Belvedere Vodka - 1 L" listed as
    // 750 ML reached a cocktail package).
    try {
      var zipG=isZipSentinel?kitchenLocation.slice(4):"";
      data=await require('/home/ubuntu/store-agent/catalog-guard.js').guardAsync(data, term, zipG);
    } catch(eG) { console.error('[buildPackage] catalog guard failed — unscreened results used for', JSON.stringify(term)+':', eG.message); }
    return { ok: true, rows: data.map(function(p) {
      var price=p.salePrice||p.price||0;
      var sizeStr=p.size&&p.units?String(p.size)+String(p.units):"";
      var purl=p.url?p.url:(p.slug?"https://airculinaire.getbevvi.com/productdetail/"+p.slug:"");
      var pid=(p.corpProductFilter&&p.corpProductFilter.corpProductId)||p.id||"";
      // Carry Bevvi's category/subCategory through. Real bug: categorySane's "trust
      // Bevvi's category first" branch never ran because this mapping dropped the
      // field — the guard fell back to a name regex and rejected every RTD can
      // (Fresca, Topo Chico, Minute Maid, Simply Spiked) as "not a beer".
      // inventory = the store's count (stock.js; null = unknown) — every pick and the last step check it (DC, Nov 14).
      var row={name:p.name||"",price:parseFloat(price)||0,sizeStr:sizeStr,url:purl,product_id:pid,upc:p.upc||p.origanlUpc||"",establishmentId:p.establishmentId||"",category:p.category||"",subCategory:p.subCategory||p.subcategory||"",region:p.region||"",appellation:p.appellation||"",varietal:p.varietal||"",country:p.country||"",inventory:STOCK.inv(p)};
      if (pid && row.price>0) rowById[pid]=row;
      return row;
    }).filter(function(p){return p.price>0&&p.name;}) };
  }

  // Strip accented characters (ò, ä, é, etc.) to their plain ASCII equivalents —
  // confirmed via direct testing that the catalog's exact-match search fails when
  // the search term has a diacritic the specific catalog entry doesn't (e.g.
  // "Espolòn" with the accent found nothing, while "Espolon" without it matched
  // immediately) — real catalog data is inconsistent about which entries carry
  // accents at all, so stripping them from the search term is the reliable fix.
  function stripDiacritics(term) {
    return String(term || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  // Expand common colloquial brand nicknames to their formal catalog name — confirmed
  // via direct testing that "Sam Adams" (how most people naturally refer to the brand)
  // returns nothing, while "Samuel Adams" (the catalog's formal name) matches. Substring
  // replacement (not exact-match), since the nickname is usually embedded within a
  // longer product name ("Sam Adams Summer Ale"), not the whole search term.
  var BRAND_NICKNAMES = [
    [/\bsam\s+adams\b/i, 'Samuel Adams']
  ];
  function expandBrandNicknames(term) {
    var result = String(term || '');
    BRAND_NICKNAMES.forEach(function(pair) { result = result.replace(pair[0], pair[1]); });
    return result;
  }

  // Generalized fuzzy fallback — a last resort when NO exact-match retry (original,
  // size-stripped, diacritic-stripped, brand-nickname-expanded, combined) found
  // anything at all. Rather than maintaining an ever-growing hardcoded list of every
  // brand nickname/abbreviation/misspelling we happen to encounter (Sam/Samuel Adams,
  // Jack/Jack Daniel's, etc.), this searches broadly using just the first significant
  // word (usually the brand), then scores every candidate's name against the cleaned
  // search term using token overlap (same scoring formula already used elsewhere in
  // this codebase for low_confidence_match detection), keeping only genuinely close
  // matches above a confidence threshold — generalizes to any brand-naming mismatch
  // without needing to know about it in advance.
  function tokenOverlapScore(a, b) {
    var norm = function(s) { return (s || '').toLowerCase().replace(/[^a-z0-9%.\s]/g, ' ').split(/\s+/).filter(Boolean); };
    var ta = {}; norm(a).forEach(function(t){ ta[t] = true; });
    var tbArr = norm(b);
    var taSize = Object.keys(ta).length;
    if (taSize === 0 || tbArr.length === 0) return 0;
    var tb = {}; tbArr.forEach(function(t){ tb[t] = true; });
    var tbSize = Object.keys(tb).length;
    var overlap = 0;
    for (var t in ta) if (tb[t]) overlap++;
    return overlap / Math.min(taSize, tbSize);
  }
  var FUZZY_MATCH_THRESHOLD = 0.5; // at least half the smaller token set must overlap

  function scoreCandidates(cleanedTerm, candidates, excludeWord) {
    var termForScoring = cleanedTerm;
    if (excludeWord) {
      termForScoring = cleanedTerm.replace(new RegExp('\\b' + excludeWord + '\\b', 'gi'), '').trim();
    }
    return candidates
      .map(function(p) {
        var nameForScoring = excludeWord ? p.name.replace(new RegExp('\\b' + excludeWord + '\\b', 'gi'), '').trim() : p.name;
        return { product: p, score: tokenOverlapScore(termForScoring, nameForScoring) };
      })
      .filter(function(s) { return s.score >= FUZZY_MATCH_THRESHOLD; })
      .sort(function(a, b) { return b.score - a.score; });
  }

  // Coarse category fields ("spirits"/"wine"/"beer") aren't searchable text — no
  // product is literally named "spirits". Extract the SPECIFIC type keyword actually
  // present in the term itself (vodka, gin, whiskey, etc.) to use as a real, searchable
  // broadening term instead.
  var TYPE_KEYWORDS = [
    'vodka', 'gin', 'rum', 'tequila', 'whiskey', 'whisky', 'bourbon', 'scotch',
    'cognac', 'brandy', 'liqueur', 'wine', 'beer', 'seltzer', 'champagne', 'cider'
  ];
  function extractTypeKeyword(term) {
    var lower = String(term || '').toLowerCase();
    for (var i = 0; i < TYPE_KEYWORDS.length; i++) {
      if (new RegExp('\\b' + TYPE_KEYWORDS[i] + '\\b').test(lower)) return TYPE_KEYWORDS[i];
    }
    return null;
  }

  async function fuzzyFallbackSearch(cleanedTerm, category) {
    var words = cleanedTerm.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];

    // Tier 0: plain water ("Bottled Water case", "still water", "spring water") = the store's plain still water, never a
    // product that only shares a word. Real (Oct 4 nightly): FIJI left the SF store; "Bottled Water case" broad-searched
    // "Bottled" (Late Bottled Vintage Port, Bottled in Bond bourbon), and the line went "not available" while the store had
    // "Basically Purified Water 24ct 16.9 OZ". Sparkling / tonic / flavored water requests keep the normal search.
    if (/\bwater\b/i.test(cleanedTerm) && !/\b(tonic|sparkling|seltzer|soda|coconut|flavou?red|infused|mineral|alkaline|rose)\b/i.test(cleanedTerm)) {
      var NOT_PLAIN = /\b(tonic|sparkling|seltzer|soda|infused|flavou?r\w*|ros[eé]|whiske?y|crackers?|ranch|stout|beer|mint|lime|lemon|cherry|grapefruit|peach|berry|blackberry|strawberry|watermelon|wtrmln|ginger|electrolytes?|alkaline|nutrient|hydration|distilled|gallon|flower|orange|cucumber)\b/i;
      var waterRows = (await rawSearch('water')).filter(function(p) { return /\bwater\b/i.test(p.name) && !NOT_PLAIN.test(p.name); });
      if (waterRows.length) {
        var wantCase = /\b(case|cases|pack|pk|24)\b/i.test(cleanedTerm);
        var rank = function(p) { var n = p.name; return (wantCase && /\b(24\s*(ct|pk|pack|count)|24\s*x|case)\b/i.test(n) ? 0 : 2) + (/16\.9\s*oz|500\s*ml/i.test(n) ? 0 : 1); };
        waterRows.sort(function(a, b) { return rank(a) - rank(b); });
        console.log('[doSearch] plain water: ' + JSON.stringify(cleanedTerm) + ' -> ' + waterRows.slice(0, 5).map(function(p) { return p.name; }).join(', '));
        return waterRows;
      }
      console.log('[doSearch] plain water: ' + JSON.stringify(cleanedTerm) + ' — no plain still water at this store');
    }

    // Tier 1: broad search on just the first word (usually the brand name) — helps
    // when the brand word itself is correct but other words in the query are wrong.
    var broadResults = await rawSearch(words[0]);
    if (broadResults.length > 0) {
      var scored = scoreCandidates(cleanedTerm, broadResults, null);
      // A generic type phrase ("Triple Sec", "Simple Syrup", "Lemon Juice") is not brand + words: its first word alone
      // ("Triple") matched Alizé Triple Melon Liqueur and The Macallan Triple Cask (Nov 20, DC on Slack: "Triple Sec ->
      // Alizé Triple Melon Liqueur (no sec in stock)"). Only a product of that kind counts (type-phrase.js).
      var tpAccept = require('./type-phrase.js').acceptFor(cleanedTerm);
      if (tpAccept) {
        var tpDrop = scored.filter(function(sc) { return !tpAccept.test(sc.product.name); });
        if (tpDrop.length) console.log('[doSearch] fuzzy fallback REJECTED for type phrase ' + JSON.stringify(cleanedTerm) + ' (not that kind): ' + tpDrop.map(function(sc){ return sc.product.name; }).join(', '));
        scored = scored.filter(function(sc) { return tpAccept.test(sc.product.name); });
      }
      // A mixer never falls back to an alcoholic product. Real bug (event-serving-mix, Sep 27):
      // "Lime Juice" matched White Claw Natural Lime / Bud Light Lime on the word "lime" alone.
      if (String(category || '').toLowerCase() === 'mixer') {
        var ALC_RE = /\b(hard seltzer|seltzer|beer|lager|ale|ipa|stout|pilsner|cider|wine|vodka|gin|rum|tequila|mezcal|whiske?y|bourbon|scotch|cognac|brandy|liqueur|white claw|truly|high noon|bud|corona|michelob|modelo|margarita|cocktail|rtd|alcoholic|hard)\b/i;
        var isAlc = function(nm) { return ALC_RE.test(String(nm || '').replace(/\b(ginger|root|birch)\s+(beer|ale)\b/gi, ' ')); };   // ginger beer / ginger ale are mixers
        var dropped = scored.filter(function(sc) { return isAlc(sc.product.name); });
        if (dropped.length) console.log('[doSearch] fuzzy fallback REJECTED for mixer ' + JSON.stringify(cleanedTerm) + ' (alcoholic product): ' + dropped.map(function(sc){ return sc.product.name; }).join(', '));
        scored = scored.filter(function(sc) { return !isAlc(sc.product.name); });
      }
      if (scored.length > 0) {
        console.log('[doSearch] fuzzy fallback (brand-word broad search) matched:', JSON.stringify(cleanedTerm), '->', scored.map(function(s){return s.product.name + ' (' + s.score.toFixed(2) + ')';}).join(', '));
        return await with750Sibling(scored.map(function(s) { return s.product; }), cleanedTerm);
      }
    }

    // Tier 2: if the brand word itself might be misspelled (tier 1 found nothing at
    // all — the API requires exact token spelling, so no query variation of a
    // misspelled word will ever match), broaden using the SPECIFIC type keyword
    // actually present in the term (e.g. "vodka" extracted from "Absolute Vodka") —
    // NOT the coarse category bucket ("spirits"), which isn't literal searchable text
    // and returns nothing. The type keyword is excluded from scoring on both sides —
    // otherwise every candidate of that type would share the word and inflate scores
    // regardless of actual relevance.
    var typeKeyword = extractTypeKeyword(cleanedTerm) || (category && TYPE_KEYWORDS.indexOf(String(category).toLowerCase()) >= 0 ? category : null);
    if (typeKeyword) {
      var categoryResults = await rawSearch(typeKeyword);
      if (categoryResults.length > 0) {
        var categoryScored = scoreCandidates(cleanedTerm, categoryResults, typeKeyword);
        if (categoryScored.length > 0) {
          console.log('[doSearch] fuzzy fallback (type-keyword broad search) matched:', JSON.stringify(cleanedTerm), '->', categoryScored.map(function(s){return s.product.name + ' (' + s.score.toFixed(2) + ')';}).join(', '));
          return await with750Sibling(categoryScored.map(function(s) { return s.product; }), cleanedTerm);
        }
      }
    }

    return [];
  }

  // Extract a requested size like "1 L", "750mL", "1.75 L" from a raw search term,
  // normalized to a comparable form (digits + unit, no space/case sensitivity) —
  // used to verify a retry step's results actually match what was asked for, not
  // just that SOME product came back. This is what catches the case where a
  // size-stripped-but-still-accented retry "succeeds" by matching a narrower,
  // wrong-size catalog entry, instead of continuing on to a broader retry that
  // would have found the actually-requested size.
  function extractRequestedSize(term) {
    var m = String(term || '').match(/\b(\d+(\.\d+)?)\s*(m?l|oz)\b/i);
    if (!m) return null;
    return (m[1] + m[3]).toLowerCase().replace(/\s+/g, '');
  }
  function normalizeSizeStr(sizeStr) {
    return String(sizeStr || '').toLowerCase().replace(/\s+/g, '');
  }
  // A product has the requested size when its size field OR its own name says so. Real (Oct 5, DC, SF): "Sonoma
  // Classic Simple Syrup 24.5oz" was UNAVAILABLE (size mismatch) — the catalog row is "Sonoma Classic Simple Syrup
  // 24.5 OZ" with a size field of 25.4 OZ (a typo in the size field; the name and the bottle say 24.5).
  function productHasSize(p, requestedSize) {
    if (!requestedSize) return true;
    if (normalizeSizeStr(p && p.sizeStr) === requestedSize) return true;
    var nameSizes = (String(p && p.name || '').match(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/gi) || []).map(normalizeSizeStr);
    return nameSizes.indexOf(requestedSize) >= 0;
  }
  function resultsMatchRequestedSize(results, requestedSize) {
    if (!requestedSize) return true; // no specific size was requested — anything counts
    return results.some(function(p) { return normalizeSizeStr(p.sizeStr).indexOf(requestedSize) >= 0 || productHasSize(p, requestedSize); });
  }

  // A stand-in the fuzzy fallback found in another size ("Jermann Pinot Grigio" -> Mezzacorona Pinot Grigio - 1.5 L) when the
  // customer named no size: the same product's 750 mL, when the store has it, goes first — 750 mL is the default for wine and
  // spirits (DC, Dec 1; Dec 4 on Slack the 1.5 L went in and the 750 mL was only found when he asked again).
  async function with750Sibling(list, askedTerm) {
    try {
      if (!list.length || extractRequestedSize(askedTerm)) return list;
      var top = list[0], txt = String(top.sizeStr || top.size || '') + ' ' + String(top.name || '');
      if (/\b750\s*ml\b/i.test(txt) || !/\b(?:1(?:\.5|\.75)?|3)\s*l\b|\b(?:187|200|375|500)\s*ml\b/i.test(txt)) return list;
      var cat = String(top.category || top.productCategory || '').toLowerCase();
      if (cat && !/wine|liquor|spirit|sparkling|champagne/.test(cat)) return list;
      var core = String(top.name || '').replace(/\s*[-–—]\s*\d+(?:\.\d+)?\s*(?:ml|l|lt|oz)\b.*$/i, '').replace(/\s*\d+(?:\.\d+)?\s*(?:ml|l|lt)\b/i, '').trim();
      if (core.length < 5) return list;
      var nzs = function (x) { return String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ''); };
      var sib = (await rawSearch(core)).filter(function (r) { var t = String(r.sizeStr || r.size || '') + ' ' + String(r.name || ''); return /\b750\s*ml\b/i.test(t) && nzs(r.name).indexOf(nzs(core)) === 0; });
      if (!sib.length) return list;
      console.log('[doSearch] stand-in ' + JSON.stringify(top.name) + ' for ' + JSON.stringify(askedTerm) + ' — its 750 mL goes first: ' + sib[0].name + ' (750 mL default)');
      return [sib[0]].concat(list.filter(function (r) { return (r.product_id || r.name) !== (sib[0].product_id || sib[0].name); }));
    } catch (e) { return list; }
  }

  async function doSearch(term, searchCategory) {
    try {
      // Expand any colloquial brand nickname to the catalog's formal name up front —
      // safe no-op if absent, fixes the search immediately if present (e.g. "Sam
      // Adams" -> "Samuel Adams"), before any size/diacritic retry logic runs.
      var typedTerm = expandBrandNicknames(term);
      term = require('./search-normalize.js').expandAbbreviations(typedTerm);   // "chard" -> "chardonnay" (Nov 20)
      var requestedSize = extractRequestedSize(term);
      var bestSoFar = [];

      // Try the term exactly as given first — this preserves precise size-matching
      // when the format happens to be correct (e.g. "Angel's Envy Bourbon 750 ML").
      var results = await rawSearch(term);
      // The expansion found nothing: the text as typed, once, before any other retry; the retries below use it
      // ("Chard Farm Pinot Noir" is a winery). search-normalize.js expansionMissed.
      if (require('./search-normalize.js').expansionMissed(typedTerm, term, results.length)) {
        term = typedTerm; requestedSize = extractRequestedSize(term);
        results = await rawSearch(term);
      }
      if (results.length > 0) {
        bestSoFar = results;
        // A size written the way one product's NAME has it ("750ML") finds only that product: "Jameson Irish Whiskey 750ML"
        // returned just "Jameson Triple Triple Irish Whiskey 750ML" while "Jameson Irish Whiskey - 750 ML" is on the shelf
        // (Dec 4, DC on Slack, 10022: his pasted cart line came back as Triple Triple). A short result for a sized term is
        // merged with the size-stripped search, so the closest name wins.
        if (requestedSize && results.length <= 2) {
          var cleanT0 = stripSizeFromSearchTerm(term);
          if (cleanT0 && cleanT0 !== term) {
            var seen0 = new Set(results.map(function (r) { return r.product_id || r.id || r.name; }));
            var more0 = (await rawSearch(cleanT0)).filter(function (r) { return !seen0.has(r.product_id || r.id || r.name); });
            if (more0.length) { console.log('[doSearch] sized term found ' + results.length + ' — merged ' + more0.length + ' from ' + JSON.stringify(cleanT0)); results = results.concat(more0); bestSoFar = results; }
          }
        }
        if (resultsMatchRequestedSize(results, requestedSize)) return results;
      }

      // Size-stripped retry — confirmed via direct testing that shorthand size
      // notation ("750mL", "1L", "6 pack") does NOT match the catalog's actual
      // format and silently returns zero results even for genuinely available
      // products. Only accept this result immediately if it actually contains the
      // requested size (or none was requested) — otherwise keep it as a fallback
      // candidate but keep trying broader retries, since a "successful" match here
      // can still be the WRONG size if the still-accented term matches a narrower,
      // different catalog subset than a fully-cleaned search would.
      var cleanTerm = stripSizeFromSearchTerm(term);
      if (cleanTerm && cleanTerm !== term) {
        var fallbackResults = await rawSearch(cleanTerm);
        if (fallbackResults.length > 0) {
          if (bestSoFar.length === 0) bestSoFar = fallbackResults;
          if (resultsMatchRequestedSize(fallbackResults, requestedSize)) {
            console.log('[doSearch] size-stripped retry succeeded (size match):', JSON.stringify(term), '->', JSON.stringify(cleanTerm));
            return fallbackResults;
          }
        }
      }

      // Diacritic-stripped retry — confirmed via direct testing that accented
      // characters ("Espolòn") don't match catalog entries stored without the
      // accent, and the catalog is inconsistent about which entries carry accents.
      var diacriticTerm = stripDiacritics(term);
      if (diacriticTerm && diacriticTerm !== term) {
        var diacriticResults = await rawSearch(diacriticTerm);
        if (diacriticResults.length > 0) {
          if (bestSoFar.length === 0) bestSoFar = diacriticResults;
          if (resultsMatchRequestedSize(diacriticResults, requestedSize)) {
            console.log('[doSearch] diacritic-stripped retry succeeded (size match):', JSON.stringify(term), '->', JSON.stringify(diacriticTerm));
            return diacriticResults;
          }
        }
        // Both fixes combined — broadest retry, most likely to surface the full
        // candidate set (all sizes, no accent) if a term has both issues at once.
        var bothStrippedTerm = stripSizeFromSearchTerm(diacriticTerm);
        if (bothStrippedTerm && bothStrippedTerm !== diacriticTerm) {
          var bothResults = await rawSearch(bothStrippedTerm);
          if (bothResults.length > 0) {
            if (resultsMatchRequestedSize(bothResults, requestedSize)) {
              console.log('[doSearch] size+diacritic-stripped retry succeeded (size match):', JSON.stringify(term), '->', JSON.stringify(bothStrippedTerm));
              return bothResults;
            }
            // Even without an exact size match, the broadest search is the best
            // candidate set to fall back to — it has the most complete results.
            bestSoFar = bothResults;
          }
        }
      }

      // Hyphenated brand ("Fever-Tree"): the catalog spells the same brand both ways ("Fever Tree Ginger Beer - 6.8 OZ"
      // but "Fever-Tree Premium Ginger Ale"), and its search matches the spelling. Real (Oct 5, DC, SF): "Fever-Tree
      // Ginger Beer 6.8oz" found nothing, the fuzzy fallback offered the Ginger Ale, and the line went UNAVAILABLE.
      var unhyphenated = term.replace(/([A-Za-z])-([A-Za-z])/g, '$1 $2');
      if (unhyphenated !== term) {
        var unhyResults = await doSearch(unhyphenated, searchCategory);
        if (unhyResults.length > 0 && (bestSoFar.length === 0 || resultsMatchRequestedSize(unhyResults, requestedSize))) {
          console.log('[doSearch] hyphen retry:', JSON.stringify(term), '->', JSON.stringify(unhyphenated), '(' + unhyResults.length + ' result(s))');
          return unhyResults;
        }
      }

      // The other way round: the catalog hyphenates ("Coca-Cola", "St-Germain") and the term doesn't (catalog-api.js).
      if (bestSoFar.length === 0 && unhyphenated === term) {
        var joins = CATALOG.hyphenJoins(term);
        for (var hj = 0; hj < joins.length; hj++) {
          var hjResults = await rawSearch(joins[hj]);
          if (hjResults.length > 0) { console.log('[doSearch] hyphen-join retry:', JSON.stringify(term), '->', JSON.stringify(joins[hj]), '(' + hjResults.length + ' result(s))'); return hjResults; }
        }
      }

      // If NOTHING at all was found by any exact-match retry, try the generalized
      // fuzzy fallback before giving up entirely — catches brand-naming mismatches
      // we haven't seen before, without needing to hardcode each one.
      // Zero-result spell check (search-normalize.js): nothing found by any exact retry -> the closest CATEGORY words, ONE retry.
      if (bestSoFar.length === 0) {
        var fx = require('./search-normalize.js').spellFix(term);
        if (fx) {
          var fxResults = require('./search-normalize.js').acceptFix(fx, await rawSearch(fx.term));
          console.log('[doSearch] spell-check retry ' + JSON.stringify(term) + ' -> ' + JSON.stringify(fx.term) + ': ' + fxResults.length + ' result(s) kept');
          if (fxResults.length > 0) return fxResults;
        }
      }
      if (bestSoFar.length === 0) {
        var fuzzyResults = await fuzzyFallbackSearch(stripSizeFromSearchTerm(stripDiacritics(term)) || term, searchCategory);
        if (fuzzyResults.length > 0) return fuzzyResults;
      }


      // No retry step found an exact size match — return the best (most complete)
      // candidate set found so far rather than nothing, so the item still shows up
      // even if the specific size isn't available (existing size-substitution/
      // "closest available" messaging in the prompt handles telling the customer).
      return bestSoFar;
    } catch(e){return [];}
  }

  function pick(cands,slotType,targetPrice,minP,maxP,totalQty,maxUnique,allowedBrands) {
    var pool=cands.filter(function(p){
      var ok = classifyOk(slotType,p)&&p.price<=(maxP||999999)&&p.price>=(minP||0);
      if (ok && allowedBrands && allowedBrands.length > 0) {
        var nmB=(p.name||"").toLowerCase();
        ok = allowedBrands.some(function(b){ return nmB.indexOf(String(b).toLowerCase()) >= 0; });
      }
      return ok;
    });
    // The same product listed twice (two catalog rows, same name + size) is ONE choice — Oct 7: "6 x Gato Negro Sauvignon
    // Blanc" appeared as two lines of the white slot.
    var seenP={}; pool=pool.filter(function(p){ var k=String(p.name||'').toLowerCase().replace(/\s+/g,' ').trim()+'|'+String(p.sizeStr||p.size||'').toLowerCase().replace(/\s+/g,'');
      if (seenP[k]) { console.log('[buildPackage] duplicate catalog row skipped: '+p.name+' $'+p.price); return false; } seenP[k]=1; return true; });
    if (pool.length===0) return [];
    // Only products the store has enough of (DC, Nov 14: a pick must meet the quantity). Unknown counts are fine; when no
    // candidate has enough, the pool is kept and the last step (stock.js enforce) splits or reports it.
    var needEach=Math.ceil((totalQty||1)/Math.max(1,Math.min(maxUnique||2,pool.length)));
    var stocked=pool.filter(function(p){return STOCK.enough(p,needEach);});
    if (stocked.length && stocked.length<pool.length) { console.log('[stock] '+slotType+': '+(pool.length-stocked.length)+' candidate(s) with fewer than '+needEach+' in stock left out ('+pool.filter(function(p){return !STOCK.enough(p,needEach);}).slice(0,3).map(function(p){return p.name+' '+p.inventory;}).join(', ')+')'); pool=stocked; }
    var steps=[0.50,0.35,0.20,0];
    var chosenPool=null;
    for (var s=0;s<steps.length;s++) {
      var floor=Math.max(minP||0,(targetPrice||0)*steps[s]);
      var sub=pool.filter(function(p){return p.price>=floor;});
      if (sub.length>0){chosenPool=sub;break;}
    }
    if (!chosenPool) chosenPool=pool;
    // Priority: 1) Price (closest to target) 2) Sponsored brand 3) Preferred brand
    const BRAND_KEYWORD_MAP = {
      'veuve clicquot':'LVMH','moet':'LVMH','moët':'LVMH','dom perignon':'LVMH','hennessy':'LVMH','belvedere':'LVMH','krug':'LVMH','armand de brignac':'LVMH','chandon':'LVMH',
      'corona':'Constellation Brands','modelo':'Constellation Brands','robert mondavi':'Constellation Brands','kim crawford':'Constellation Brands','meiomi':'Constellation Brands','prisoner':'Constellation Brands','svedka':'Constellation Brands','high west':'Constellation Brands','mi campo':'Constellation Brands','ruffino':'Constellation Brands','woodbridge':'Constellation Brands',
      'breckenridge':'Breckenridge Distillery'
    };
    function isSponsoredProduct(p) {
      const name = (p.name || '').toLowerCase();
      const pb = (p.parentBrand || '').toLowerCase();
      const bi = (p.brandInfo || '').toLowerCase();
      for (const kw of Object.keys(BRAND_KEYWORD_MAP)) {
        if (name.includes(kw) || pb.includes(kw) || bi.includes(kw)) return true;
      }
      return false;
    }
    chosenPool.sort(function(a,b){
      // 1) Price proximity to target (within 20% tolerance = same tier)
      const tgt = targetPrice || 0;
      const aTier = tgt > 0 ? Math.floor(a.price / (tgt * 0.2)) : 0;
      const bTier = tgt > 0 ? Math.floor(b.price / (tgt * 0.2)) : 0;
      if (aTier !== bTier) return bTier - aTier; // higher price tier first
      // 2) Sponsored brand
      const aSponsored = isSponsoredProduct(a) ? 1 : 0;
      const bSponsored = isSponsoredProduct(b) ? 1 : 0;
      if (aSponsored !== bSponsored) return bSponsored - aSponsored;
      // 3) Preferred brand from order/swap history
      const pa = brandStatus(a.name) === 'preferred' ? 1 : 0;
      const pb2 = brandStatus(b.name) === 'preferred' ? 1 : 0;
      if (pa !== pb2) return pb2 - pa;
      // 4) Tiebreak: higher price
      return b.price - a.price;
    });
    var seen={};var uniq=[];
    for (var i=0;i<chosenPool.length&&uniq.length<(maxUnique||2);i++) {
      var key=chosenPool[i].name.toLowerCase();
      if (!seen[key]){seen[key]=1;uniq.push(chosenPool[i]);}
    }
    var out=[];var remaining=totalQty;
    for (var j=0;j<uniq.length;j++) {
      var share=(j===uniq.length-1)?remaining:Math.ceil(totalQty/uniq.length);
      if (share>remaining) share=remaining;
      if (share<=0) break;
      out.push({product:uniq[j],qty:share});
      remaining-=share;
    }
    return out;
  }

  var lineItems=[];var unavailable=[];var summaryBits=[];var totalDrinks=0;var fullBarNote="";var beerNote="";var categoryNeeds=null;

  function addLines(picks,label,category,needDrinks) {
    if (picks.length===0){unavailable.push(label);return;}
    // Beer packs are sized across the lines TOGETHER on the real pack sizes: each line rounded up on its own bought
    // 72 bottles for 50 beer servings (Oct 4: 3 + 2 twelve-packs planned -> 2 + 1 twenty-four-packs). Fill to >= 95%
    // of the need (the supply check's floor), one pack at a time, smallest pack first.
    var beerPlan=null;
    if ((category==='beer'||category==='seltzer') && needDrinks>0 && picks.length>1) {
      var packOfP=function(pp){ var m=String(pp.product.sizeStr||'').match(/^(\d+)\s*x/i)||String(pp.product.name||'').match(/(\d+)\s*x\s*\d/i); return m?parseInt(m[1]):beerPackSize; };
      var packs=picks.map(packOfP), implied=picks.map(function(pp){return pp.qty*beerPackSize;}), totI=implied.reduce(function(a,b){return a+b;},0)||1;
      beerPlan=picks.map(function(pp,k){ return Math.max(1, Math.floor(needDrinks*implied[k]/totI/packs[k])); });
      var supB=function(){ return beerPlan.reduce(function(a,q,k){return a+q*packs[k];},0); };
      var order=packs.map(function(p,k){return k;}).sort(function(a,b){return packs[a]-packs[b];});
      for (var g=0; supB()<needDrinks*0.95 && g<50; g++) beerPlan[order[0]]++;
      // Every line got at least one pack: with big packs that is far over the need (Nov 9: 2 x 24 for 15 servings). Drop
      // the later lines while the rest still covers >= 95% of the need.
      for (var dk=picks.length-1; dk>=1; dk--) {
        if (beerPlan[dk]>0 && supB()-beerPlan[dk]*packs[dk] >= needDrinks*0.95) { console.log('[buildPackage] beer line dropped (the other packs already cover '+Math.round(needDrinks)+' servings): '+beerPlan[dk]+'x '+picks[dk].product.name); beerPlan[dk]=0; }
      }
      console.log('[buildPackage] beer packs sized together: '+Math.round(needDrinks)+' servings -> '+picks.map(function(pp,k){return beerPlan[k]+'x '+pp.product.name;}).join(', ')+' = '+supB());
    }
    for (var i=0;i<picks.length;i++) {
      var finalQty = picks[i].qty;
      // Beer quantity was computed assuming a generic beerPackSize (default 12
      // cans/bottles per case), BEFORE the actual product was selected — real
      // beer products come in varying pack sizes (12, 18, 24, 30, 36...). If we
      // don't rescale, a product that's actually packaged in 24s gets the same
      // "qty" that was meant for 12s, silently doubling the real can/bottle
      // count delivered vs. what totalDrinks/beerDrinks actually called for.
      // Wine/spirits quantities are counted in 750 mL bottles (5 glasses / 16 drinks). Real bug:
      // a 1.75 L vodka (~39 drinks) or a 375 mL wine (2.5 glasses) counted as one 750 mL, so
      // packages over- or under-supplied. Rescale to the chosen product's real size.
      if (category === 'wine' || category === 'spirits') {
        var unitMlOf = function(t){ var m=String(t||'').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|cl)\b/); return m ? (m[2]==='l' ? +m[1]*1000 : m[2]==='cl' ? +m[1]*10 : +m[1]) : 0; };
        var mlU = unitMlOf(picks[i].product.sizeStr) || unitMlOf(picks[i].product.name);
        if (mlU > 0 && Math.abs(mlU - 750) > 10 && !/\d\s*x\s*\d/i.test(picks[i].product.name || '')) {
          var stdQ = picks[i].qty;
          finalQty = Math.max(1, Math.ceil(stdQ * 750 / mlU - 0.05));
          if (finalQty !== stdQ) console.log('[buildPackage] size-aware qty: ' + picks[i].product.name + ' — ' + stdQ + ' x 750 mL-equivalent -> ' + finalQty + ' x ' + mlU + ' mL');
        }
      }
      if (category === 'beer' || category === 'seltzer') {
        if (beerPlan && beerPlan[i] != null) { finalQty = beerPlan[i]; if (finalQty <= 0) continue; }
        else {
          var sizeStr = picks[i].product.sizeStr || '';
          var packMatch = sizeStr.match(/^(\d+)\s*x/i);
          var realPackSize = packMatch ? parseInt(packMatch[1]) : null;
          if (realPackSize && realPackSize > 0 && realPackSize !== beerPackSize) {
            var impliedDrinks = picks[i].qty * beerPackSize;
            finalQty = Math.max(1, Math.ceil(impliedDrinks / realPackSize));
          }
        }
      }
      lineItems.push({label:label,name:picks[i].product.name,qty:finalQty,upc:picks[i].product.upc||'',
        price:picks[i].product.price,size:picks[i].product.sizeStr,
        url:picks[i].product.url,product_id:picks[i].product.product_id,
        // establishmentId was never carried on the EVENT-package path (the named-product
        // path at ~1300 has it). Real failure: every party package shipped items with a
        // blank establishment; Bevvi's order proxy crashes (502) on them. It only ever
        // worked when a pass-2 tier upgrade happened to replace an item with a fresh,
        // establishment-bearing search result.
        establishmentId:picks[i].product.establishmentId||'',category:category});
    }
  }

  if (isCustom) {
    // MIXER category: cocktail mixers (lime juice, bitters, ginger beer, tonic...) are
    // now accepted. Previously any non wine/beer/spirits category hard-failed
    // ("Unknown category"), so the LLM learned to drop mixers entirely and cocktails
    // shipped incomplete (Margarita with no lime, Old Fashioned with no bitters).
    // Mixers are deliberately kept OUT of the drink-share allocation (they aren't
    // drinks) and sized on their own rule at push time.
    // A bare "Wine" line becomes Red Wine + White Wine (the wine share split between them). Real bug
    // (event-serving-mix, Sep 27): the LLM sent one generic "Wine" line and a 40-guest party
    // got 16 bottles of a single Chardonnay and no red.
    // A brand CHOICE line ("Bourbon (Woodford / Makers Mark)", brand-choice.js): the first brand the store carries, in the
    // customer's order (Nov 25, DC on Slack: every brand had been added at the full count).
    for (var cI=0;cI<namedProducts.length;cI++) {
      var npC=namedProducts[cI];
      if (!npC || !Array.isArray(npC.choices) || !npC.choices.length) continue;
      var candsC=[npC.name].concat(npC.choices), pickedC=null;
      for (var cj=0;cj<candsC.length && !pickedC;cj++) {
        var bw=String(candsC[cj]).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/['’]/g,'').split(/[^a-z0-9]+/).filter(function(w){return w.length>=2 && !/^(\d+(?:ml|l)?|ml|l|oz|bourbon|vodka|tequila|gin|rum|whiske?y|scotch|mezcal|wine|beer|liqueur|blanco|reposado|anejo)$/.test(w);});
        var rsC=await doSearch(candsC[cj], npC.category);
        var szC=(String(candsC[cj]).match(/\b(\d+(?:\.\d+)?)\s*(ml|l)\b/i)||[])[0];
        var hitC=(rsC||[]).find(function(p){ var pn=String(p.name||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/['’]/g,''); return bw.length && bw.every(function(w){return pn.indexOf(w)>=0;}) && (!szC || productHasSize(p, normalizeSizeStr(szC))); });
        if (hitC) pickedC=candsC[cj];
      }
      if (pickedC && pickedC!==npC.name) console.log('[buildPackage] brand choice: '+JSON.stringify(npC.name)+' not carried — '+JSON.stringify(pickedC)+' (the customer\'s next choice)');
      else if (pickedC) console.log('[buildPackage] brand choice: '+JSON.stringify(npC.name)+' carried (first choice)');
      else console.log('[buildPackage] brand choice: none of '+JSON.stringify(candsC)+' carried as asked — the first choice goes on as usual');
      if (pickedC) npC.name=pickedC;
      delete npC.choices;
    }
    namedProducts = namedProducts.reduce(function(acc, np){
      if (/^\s*wines?\s*$/i.test(String(np.name||'')) && String(np.category||'').toLowerCase()==='wine') {
        var q=parseInt(np.qty)||0, rq=q?Math.round(q*0.6):0;
        console.log('[buildPackage] custom_list: generic "Wine" split into Red Wine + White Wine');
        acc.push(Object.assign({}, np, {name:'Red Wine', qty:rq||np.qty}));
        acc.push(Object.assign({}, np, {name:'White Wine', qty:q?q-rq:np.qty}));
      } else acc.push(np);
      return acc;
    }, []);
    // Generic lines ("Red Wine", "Beer", "Tequila Blanco") carry no brand: they are priced to a
    // budget target like menu_build's slots. Modifiers (triple sec, vermouth...) flavour a
    // cocktail; they do not supply its servings.
    var GENERIC_LINE=/^\s*(?:(?:red|white|ros[eé]|sparkling|dry)\s+)?wines?\s*$|^\s*(?:light\s+)?(?:beer|lager|ipa|hard seltzer|seltzer)s?\s*$|^\s*(?:vodka|gin|rum|tequila|bourbon|whiske?y|scotch|mezcal|brandy|cognac)(?:\s+(?:blanco|silver|plata|reposado|anejo|añejo|white|dark|spiced|london dry))?\s*$/i;
    var MODIFIER_LINE=/\b(triple sec|cointreau|grand marnier|curacao|curaçao|orange liqueur|vermouth|campari|aperol|kahl[uú]a|coffee liqueur|amaretto|chambord|st[- ]germain|liqueur|bitters)\b/i;
    function isModifier(np){ return String(np.category||'').toLowerCase()==='spirits' && MODIFIER_LINE.test(String(np.name||'')); }
    var byCat={wine:[],beer:[],spirits:[],mixer:[]};
    for (var i=0;i<namedProducts.length;i++) {
      var cat=(namedProducts[i].category||"").toLowerCase();
      if (cat==="mixers") cat="mixer";
      if (byCat[cat]) byCat[cat].push(namedProducts[i]);
      else return fail("Unknown category: "+namedProducts[i].name);
    }
    var cmult=1.0;   // rule of thumb applies to every event; the old wine-only/wine+liquor cuts are gone
    totalDrinks=Math.round(guests*baseDpp*cmult);
    // Allocation fix (real bug from a live 150-guest event): this path used to split
    // drinks EVENLY across represented categories (1/3 each), while menu_build uses the
    // learned split (62% wine / 32% spirits / 5% beer). The same event therefore sized
    // 26 wine bottles via menu_build but only 10 via custom_list — two calculators, two
    // answers. Align custom_list to the learned split so both paths agree.
    // BUT the learned 5% beer share reflects wine-heavy corporate orders and gives ~1
    // case for 150 people when the customer explicitly asked for beer — clearly wrong.
    // So: learned split as the base, then floor every explicitly-requested category at
    // CATEGORY_FLOOR (20%, per business judgment), then renormalize to sum to 1.
    var CATEGORY_FLOOR=0.20;
    var baseSplit={wine:0.62,spirits:0.32,beer:0.05};
    var catShare={};
    var shareSum=0;
    ['wine','spirits','beer'].forEach(function(c){
      if(byCat[c].length>0){
        catShare[c]=Math.max(baseSplit[c],CATEGORY_FLOOR);
        shareSum+=catShare[c];
      }
    });
    if(shareSum>0){ Object.keys(catShare).forEach(function(c){ catShare[c]=catShare[c]/shareSum; }); }
    console.log('[buildPackage] custom_list category shares (learned split + '+(CATEGORY_FLOOR*100)+'% floor):', JSON.stringify(catShare));
    // Cocktail events are built here (named ingredients), so the customer's serving mix must
    // apply on this path too — it replaces the learned split for the categories in the list.
    if (servingMix) {
      var cmx={}, cmxSum=0;
      Object.keys(catShare).forEach(function(c){ var v=parseFloat(servingMix[c])||0; cmx[c]=v; cmxSum+=v; });
      if (cmxSum>0) { Object.keys(cmx).forEach(function(c){ catShare[c]=cmx[c]/cmxSum; }); console.log('[buildPackage] serving mix from customer (custom_list) -> '+JSON.stringify(catShare)); }
    }
    var repCats=(byCat.wine.length?1:0)+(byCat.beer.length?1:0)+(byCat.spirits.length?1:0);
    var drinksPerCat=repCats?totalDrinks/repCats:0; // legacy fallback, superseded below per-category
    // Build search terms with variations for each product
    async function doSearchWithFallbacks(name, category) {
      // Try original name first
      var results = await doSearch(name, category);
      if (results.length > 0) return results;
      // Try without apostrophes and special chars
      var simplified = name.replace(/[''']/g, '').replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
      if (simplified !== name) {
        results = await doSearch(simplified);
        if (results.length > 0) return results;
      }
      // Try first 2-3 words only
      var words = name.split(' ');
      if (words.length > 2) {
        results = await doSearch(words.slice(0, 2).join(' '));
        if (results.length > 0) return results;
      }
      // Try brand name only (first word)
      if (words.length > 1) {
        results = await doSearch(words[0]);
        if (results.length > 0) return results;
      }
      // Try common name corrections
      var corrections = {
        'titos': "tito's", 'titos vodka': "tito's", 'makers mark': "maker's mark",
        'baileys': "bailey's", 'hendricks': "hendrick's", 'mcallans': "macallan",
        'clase azul': 'clase azul', 'don julio': 'don julio'
      };
      var lower = name.toLowerCase().trim();
      if (corrections[lower]) {
        results = await doSearch(corrections[lower]);
      }
      // Distinctive-word fallback. The chain above is brand-first, and for a brand shared
      // by many products the brand terms return the WRONG items and the chain stops,
      // satisfied. Real bug: "Jack Daniel's Mixed with Coca-Cola Cocktail" — "jack
      // daniel(s)" returns the whiskies; only "coca-cola cocktail" reaches the RTD can.
      // Retry with the non-brand, non-size words that actually distinguish the item,
      // and only accept results whose names contain most of them.
      if (!results.length || !results.some(function(r){ return nameOverlap(r.name, name) >= 0.6; })) {
        var stop = /^(the|and|with|of|a|an|mixed|pack|packs|pk|bottle|bottles|can|cans|oz|ml|l|x)$/i;
        var toks = name.replace(/['\u2019]/g, '').replace(/[^a-zA-Z0-9\- ]/g, ' ').split(/\s+/).filter(function(w){ return w && !stop.test(w) && !/^\d/.test(w); });
        if (toks.length > 2) {
          var distinctive = toks.slice(-3).join(' ');   // trailing words are the distinguishing ones
          var alt = await doSearch(distinctive, category);
          var good = alt.filter(function(r){ return nameOverlap(r.name, name) >= 0.6; });
          if (good.length) { console.log('[search] distinctive-word fallback hit for', JSON.stringify(name), 'via', JSON.stringify(distinctive)); return good; }
        }
      }
      return results;
    }
    // Fraction of the requested name's meaningful words present in a candidate name.
    function nameOverlap(candName, reqName) {
      var norm = function(s){ return String(s||'').toLowerCase().replace(/['\u2019]/g,'').replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(function(w){ return w.length > 2 && !/^\d+$/.test(w) && !/^(the|and|with|pack|bottle|can|cans|oz|ml)$/.test(w); }); };
      var req = norm(reqName), cand = new Set(norm(candName));
      if (!req.length) return 0;
      var hit = req.filter(function(w){ return cand.has(w); }).length;
      return hit / req.length;
    }
    var spiritBaseCount=byCat.spirits.filter(function(x){return !isModifier(x);}).length||byCat.spirits.length;
    // Aperitif / fortified wines take a SMALLER share of the wine servings than red, white, sparkling and rosé
    // (DC, Sep 30: an event list with Lillet Blanc gave it 8 bottles, as many as each table wine). Weight 1/4.
    var APERITIF=/\b(lillet|dubonnet|cocchi|aperiti(?:f|vo)|kina|byrrh|pineau|sherry|port|porto|madeira|marsala|vermouth|sake)\b/i;
    var APERITIF_W=0.25;
    function wineWeight(np){ return APERITIF.test(String(np.name||'')) ? APERITIF_W : 1; }
    var wineWeightSum=byCat.wine.reduce(function(a,np){ return a+wineWeight(np); },0)||1;
    byCat.wine.forEach(function(np){ if (wineWeight(np)<1) console.log('[buildPackage] aperitif/fortified '+JSON.stringify(np.name)+': '+APERITIF_W+' of a table wine\'s share'); });
    // Quantity for a line — independent of which product is picked, so it is planned before
    // the search (the budget target per unit needs the category's unit count).
    function planQty(np) {
      var catN=(np.category||"").toLowerCase();
      var dpu=catN==="wine"?5:catN==="spirits"?16:(parseInt(np.pack_size)||PM.packCount(np.name)||beerPackSize);   // "...Kolsch 6-pack" is 6 per unit, not the default 12
      // Use the blended per-category share (learned split + floor) instead of the
      // legacy even split, so this path agrees with menu_build.
      var catDrinks=(catDrinksOverride&&catDrinksOverride[catN]!==undefined)?catDrinksOverride[catN]:(catShare[catN]!==undefined)?totalDrinks*catShare[catN]:drinksPerCat;
      var mod=isModifier(np);
      // Spirit servings come from the BASE spirits only. Real bug (event-serving-mix, Sep 27):
      // tequila, triple sec and vodka each took a third of 40 cocktail servings -> 1 bottle each
      // (32 pours for 40 cocktails) and the triple sec counted as a pour.
      var perProd=catN==="spirits"&&!mod?catDrinks/spiritBaseCount:catN==="wine"?catDrinks*wineWeight(np)/wineWeightSum:catDrinks/Math.max(1,byCat[catN]?byCat[catN].length:1);
      // Option C fix (real bug from a live 150-guest event): the LLM was passing
      // INVENTED qty values the customer never stated (8, 6, 13...), and any supplied
      // qty bypassed the calculator entirely — so a package the calculator would size
      // at ~54 wine bottles shipped with 14. A customer-stated qty ("3 bottles of Grey
      // Goose") must still be honored, so the fix distinguishes the two: only honor
      // np.qty when qty_from_customer is explicitly true. The flag defaults to false,
      // so if the LLM forgets it (the common failure) the calculator runs — the safe
      // outcome. Log every override so invented quantities are visible in the logs.
      var qtyFromCustomer = np.qty_from_customer === true || np.qty_from_customer === 'true';
      var hasExplicitQty = qtyFromCustomer && np.qty && parseInt(np.qty) > 0;
      var computedQty = Math.max(1,Math.ceil(perProd/dpu));
      if (mod) computedQty = Math.max(1, Math.ceil((catDrinks/spiritBaseCount)/25));   // ~1 oz per cocktail, 25 oz per 750 mL
      if (catN==="mixer") {
        // Mixer sizing: tied to the cocktail spirit volume, not the drink share.
        // Bitters: ~1 bottle per 60 cocktails (dashes). Juice/soda/tonic: ~1 bottle
        // per 15 cocktails (~750ml serves ~15). Cocktail count ≈ the spirits' share.
        var cocktailDrinksM=Math.round(totalDrinks*(catShare.spirits||0.28));
        var nm=String(np.name||'').toLowerCase();
        var isBitters=/bitter|amaro|vermouth/.test(nm);
        computedQty=Math.max(1,Math.ceil(cocktailDrinksM/(isBitters?60:15)));
      }
      var qty=hasExplicitQty ? parseInt(np.qty) : computedQty;
      var n2=Math.max(1,catN==="spirits"&&!mod?spiritBaseCount:(byCat[catN]?byCat[catN].length:1));
      var cap2=catN==="wine"?Math.max(1,Math.ceil((guests*baseDpp*0.6)/n2)):catN==="beer"?Math.max(1,Math.ceil((guests*baseDpp*0.5)/n2)):Math.max(1,Math.ceil((guests/10+1)/n2));
      if(!hasExplicitQty && catN!=="mixer" && !mod && qty>cap2) qty=cap2;
      return { qty:qty, computedQty:computedQty, hasExplicitQty:hasExplicitQty, qtyFromCustomer:qtyFromCustomer, mod:mod, servings:perProd, cap:cap2 };
    }
    // The customer FIXED a whole category (every wine line counted: "3x Kendall-Jackson, 3x Oyster Bay..."): its servings are
    // known, and the rest of the event's drinks go to the categories left to Rachel, by their shares. Nov 21 (DC, Slack,
    // Bellevue, 35-40 guests / 3 h): the beer lines still took only beer's 24% share of 160 drinks — about 8 servings a
    // line — and the menu delivered ~108 drinks (2.7 a person); "is this enough for 35-40 people?" -> no.
    var catDrinksOverride={};
    if (guests>0 && totalDrinks>0) {
      var fixedServ=0, openCats=[], openShare=0;
      ['wine','beer','spirits'].forEach(function(c){
        var ls=(byCat[c]||[]).filter(function(np){return !isModifier(np);}); if (!ls.length) return;
        var allFixed=ls.every(function(np){return (np.qty_from_customer===true||np.qty_from_customer==='true')&&parseInt(np.qty)>0;});
        if (allFixed) ls.forEach(function(np){ var d=c==='wine'?5:c==='spirits'?16:(parseInt(np.pack_size)||PM.packCount(np.name)||beerPackSize); fixedServ+=parseInt(np.qty)*d; });
        else { openCats.push(c); openShare+=(catShare[c]||0); }
      });
      if (fixedServ>0 && openCats.length) {
        var remD=Math.max(0,totalDrinks-fixedServ);
        openCats.forEach(function(c){ catDrinksOverride[c]=openShare>0?remD*(catShare[c]||0)/openShare:remD/openCats.length; });
        console.log('[buildPackage] customer-fixed categories give '+Math.round(fixedServ)+' of '+Math.round(totalDrinks)+' drinks — the rest goes to '+openCats.map(function(c){return c+' '+Math.round(catDrinksOverride[c]);}).join(', '));
      }
    }
    var plannedQty=namedProducts.map(planQty);
    // Budget target per unit for generic lines — the category's share of the product budget over
    // the units planned for it (modifiers excluded), with menu_build's beer-surplus hand-off.
    // Real bug: generic lines took the MOST EXPENSIVE match ("Wine" -> $98.99 Stag's Leap Artemis)
    // and the budget fit only trimmed it to a $79 Chardonnay.
    var genTarget={};
    if (!isQuoteMode && productBudget>0) {
      var catBud={}, catUnits={wine:0,beer:0,spirits:0};
      Object.keys(catShare).forEach(function(c){ catBud[c]=productBudget*catShare[c]; });
      namedProducts.forEach(function(np,ix){ var c=(np.category||'').toLowerCase(); if (catUnits[c]!==undefined && !plannedQty[ix].mod) catUnits[c]+=plannedQty[ix].qty; });
      if (catBud.beer && catUnits.beer) { var bEst=catUnits.beer*63, sur=catBud.beer-bEst; if (sur>50) { var ws=(catShare.wine||0), ss=(catShare.spirits||0); if (ws+ss>0) { catBud.wine=(catBud.wine||0)+sur*ws/(ws+ss); catBud.spirits=(catBud.spirits||0)+sur*ss/(ws+ss); catBud.beer=bEst; } } }
      ['wine','beer','spirits'].forEach(function(c){ if (catBud[c] && catUnits[c]) genTarget[c]=catBud[c]/catUnits[c]; });
      console.log('[buildPackage] custom_list generic-line price targets per unit: '+JSON.stringify(Object.keys(genTarget).reduce(function(o,c){o[c]=Math.round(genTarget[c]*100)/100;return o;},{})));
    }
    var results=await Promise.all(namedProducts.map(function(np){return doSearchWithFallbacks(np.name, np.category);}));
    // A mixer line never takes a soft drink it didn't name, food, or tonic for soda water (mixer-guard.js, Oct 21).
    for (var mgI=0; mgI<namedProducts.length; mgI++) {
      var mgC=String(namedProducts[mgI].category||'').toLowerCase();
      if (mgC==='mixer'||mgC==='mixers') results[mgI]=require('./mixer-guard.js').guardMixerRows(namedProducts[mgI].name, results[mgI]);
    }
    // A generic tequila line ("Tequila", "Tequila Blanco", a margarita's base) is Mi Campo when this store carries it —
    // whatever the price target; only the customer's own spirit caps (or a size they stated) rule it out (mi-campo.js).
    for (var mcI=0; mcI<namedProducts.length; mcI++) {
      var npM=namedProducts[mcI], MCM=require('./mi-campo.js');
      if (String(npM.category||'').toLowerCase()!=='spirits' || !MCM.isGenericTequila(npM.name)) continue;
      var szM0=(String(npM.name||'').match(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/i)||[''])[0].toLowerCase().replace(/\s+/g,'');
      var mcRows=(await rawSearch('Mi Campo')).filter(function(p){return !szM0||productHasSize(p,szM0);});
      var mcP=MCM.bestMiCampo(mcRows,{min:capSpiritMin,max:capSpiritMax});
      if (mcP) { npM._miCampo=true; results[mcI]=[mcP]; console.log('[buildPackage] Mi Campo for '+JSON.stringify(npM.name)+': '+mcP.name+' $'+mcP.price); }
      else console.log('[buildPackage] Mi Campo for '+JSON.stringify(npM.name)+': not carried here'+(capSpiritMin||capSpiritMax||szM0?' (within the customer\'s caps/size)':'')+' — usual tequila pick');
    }
    // A generic beer-STYLE line ("Oktoberfest Beer", "German beer" — event-prefs.js beerStyleIn) is the style's beers, then
    // its family, else the usual beer, and the customer is told (beer_note). Oct 9 (staging, the Slack path of DC's Oct 7
    // Oktoberfest brief): "Oktoberfest Beer" was not carried and had no stand-in — the event got no beer at all.
    for (var bsI=0; bsI<namedProducts.length; bsI++) {
      var npB=namedProducts[bsI];
      if (String(npB.category||'').toLowerCase()!=='beer') continue;
      var bstL=require('./event-prefs.js').isStyleLine(npB.name);   // a STYLE line only — never "Stella Artois Premium Lager Beer"
      // Two or more styles in one line ("lager pilsner beer", "wheat beer kolsch", "IPA or pale ale") — beer-styles.js: each
      // style's beers (name carries the style word, beer only, plain before flavoured). Nov 21 (DC, Slack, Bellevue): "lager
      // pilsner beer" got Black Raven Light Pilsner LIME and "wheat beer kolsch" a fuzzy word match, Heublein Wheatley VODKA
      // Dirty Martini; the store had Steeplejack Pilsner, Gaffel Kölsch, Widmer Hefeweizen.
      var BSm=require('./beer-styles.js'), stM=BSm.stylesIn(npB.name);
      var restM=String(npB.name||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'');
      stM.forEach(function(s){ restM=restM.replace(new RegExp(s.re.source,'g'),' '); });
      restM=restM.replace(/\b(beers?|selections?|styles?|ales?|brews?|cans?|bottles?|btls?|cases?|packs?|pk|oz|ml|l|x|of|a|an|the|some|any|assorted|variety|mix|or|and|like|similar|options?|craft)\b/g,' ').replace(/[\d.,()\/&+\-]+/g,' ').trim();
      if (stM.length && !restM && (stM.length>1 || !bstL || stM[0].key==='kolsch')) {
        var rsM=[];
        for (var tM=0; tM<stM.length; tM++) for (var tT=0; tT<stM[tM].terms.length; tT++) rsM=rsM.concat(await doSearch(stM[tM].terms[tT]));
        rsM=rsM.filter(function(p){return classifyOk('beer',p)&&!CIDER_RE.test(p.name||'');});
        var perM=stM.map(function(s){return BSm.rowsFor(s,rsM,npB.name);}), hM=[], seenM={};
        for (var rI=0; rI<20; rI++) perM.forEach(function(lst){ var p=lst[rI]; if (p&&!seenM[p.name]) { seenM[p.name]=1; hM.push(p); } });   // interleaved: the first pick is a plain beer of a style asked
        console.log('[buildPackage] beer styles line '+JSON.stringify(npB.name)+': '+stM.map(function(s,i){return s.label+' '+perM[i].length;}).join(', ')+' — '+hM.slice(0,4).map(function(p){return p.name;}).join(' | '));
        if (hM.length) { npB.label=npB.label||npB.name; npB._styleLine=true; npB.name='Beer'; results[bsI]=hM; continue; }
        beerNote='This store has no '+stM.map(function(s){return s.label;}).join(' or ')+' beers right now, so I picked popular beers instead.';
        results[bsI]=(await doSearch('Beer')).filter(function(p){return classifyOk('beer',p)&&!CIDER_RE.test(p.name||'');}); npB.label=npB.label||npB.name; npB._styleLine=true; npB.name='Beer';
        continue;
      }
      if (!bstL) continue;
      npB._styleLine=true;
      var nzL=function(x){return String(x||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9 ]/g,'');};
      var hitsFor=async function(terms){
        var rs=await Promise.all(terms.map(function(t){return doSearch(t);})), seen={}, out=[];
        rs.forEach(function(r,ti){ (r||[]).forEach(function(p){ var k=p.product_id||p.name;
          if (!seen[k]&&nzL(p.name).indexOf(nzL(terms[ti]))>=0&&classifyOk('beer',p)&&!CIDER_RE.test(p.name||'')) { seen[k]=1; out.push(p); } }); });
        return out;
      };
      var hL=await hitsFor(bstL.terms), usedL=bstL.label;
      { var FLm=require('./beer-styles.js').FLAVOR, reqL=String(npB.name||'').toLowerCase(), flv=function(p){var m=String(p.name||'').toLowerCase().match(FLm); return !!(m&&reqL.indexOf(m[1])<0);}; hL=hL.filter(function(p){return !flv(p);}).concat(hL.filter(flv)); }   // plain before flavoured
      if (!hL.length&&bstL.then) { hL=await hitsFor(bstL.then.terms); usedL=bstL.then.label; }
      if (!hL.length) { hL=(await doSearch('Beer')).filter(function(p){return classifyOk('beer',p)&&!CIDER_RE.test(p.name||'');}); usedL=''; }
      console.log('[buildPackage] beer style line '+JSON.stringify(npB.name)+': '+(usedL?hL.length+' '+usedL+' beer(s)':'none of the style or its family — usual beer')+' — '+hL.slice(0,4).map(function(p){return p.name;}).join(' | '));
      if (usedL!==bstL.label) beerNote='This store has no '+bstL.label+' beers right now, so I picked '+(usedL?usedL+' beers':'popular beers')+' instead.';
      npB.label=npB.label||npB.name; npB.name='Beer'; results[bsI]=hL;
    }
    // One 35s budget for ALL the market-price waits of a build, not 35s per not-carried line. Real bug (Oct 1,
    // nightly QA): Sean's 22-line email had 9 not-carried lines, each waited for its web price in turn -> 306s,
    // past the email agent's 300s chat timeout (no reply at all). Out of budget = cached price or none (logged).
    var marketWaitUntil=0;
    for (var n=0;n<namedProducts.length;n++) {
      var np=namedProducts[n];
      var catN=(np.category||"").toLowerCase();
      // Category sanity: the store search is loose and can return a product from the
      // wrong category (real bug: a generic "Beer" query returned Mr. Black Cold Brew, a
      // coffee liqueur, which then sat in the beer slot). Reject any candidate whose
      // name clearly belongs to a different category, so `best` is the first result
      // that is actually a beer / wine / spirit.
      function categorySane(p, cat){
        var nm=String(p.name||'').toLowerCase();
        // Trust Bevvi's own category field before any name regex. Real bug: four
        // available RTD cans (Fresca, Simply Spiked, Topo Chico, Minute Maid) were
        // rejected from a beer slot because their names carry no beer word — Bevvi
        // files them under Liquor / Beer / Cocktails & Spirits. A beer/RTD slot accepts
        // Bevvi's Beer, Ready to Drink, and any canned/packed Liquor or Cocktail.
        var bc=String(p.category||'').toLowerCase(), bsc=String(p.subCategory||p.subcategory||'').toLowerCase();
        if(cat==="mixer"){
          // A mixer is never an alcoholic product. Real bug (event-serving-mix, Sep 27): the
          // brand-word retry searched "Lime" and filled "Lime Juice" with White Claw Lime cases.
          var nmM=nm.replace(/\b(ginger|root|birch)\s+(beer|ale)\b/g,' ');
          // Bevvi's category decides first: never Wine / Beer / Ready to Drink ("Lime" also found
          // Prescription Chardonnay); Liquor only for bitters, syrups and juices.
          if (/wine|beer|ready to drink/.test(bc)) return false;
          if (/liquor|spirit/.test(bc) && !/bitter|mixer|syrup|juice|tonic|soda/.test(bsc+' '+nm)) return false;
          return !/\b(hard seltzer|seltzer|beer|lager|ale|ipa|stout|cider|wine|vodka|gin|rum|tequila|mezcal|whiske?y|bourbon|scotch|white claw|truly|high noon|bud|corona|michelob|modelo|alcoholic|hard)\b/.test(nmM);
        }
        var isPacked=/\d+\s*x\s*\d+\s*oz|\d+\s*-?\s*pack\b|\(\d+\s*pack\)|\bcan\b|\bcans\b/.test(nm);
        if (bc) {
          if (cat==="beer")    return /beer|seltzer|cider|ready to drink|rtd/.test(bc+' '+bsc) || (isPacked && /liquor|cocktail|spirit/.test(bc+' '+bsc));
          if (cat==="wine")    return /wine|champagne|sparkling|prosecco/.test(bc+' '+bsc) && !/liquor|spirit|beer/.test(bc);
          if (cat==="spirits") return /liquor|spirit|cocktail|whisk|vodka|gin|rum|tequila/.test(bc+' '+bsc) || (!/wine|beer/.test(bc) && !isPacked);
          return true;
        }
        // WORD BOUNDARIES on every keyword. Real bug: "rum" matched inside "ConundRUM",
        // so a correct wine result was silently rejected as a spirit and the item was
        // reported unavailable (also: "gin" in Ginger Beer, "amaro" in Amarone, etc.).
        var spiritW=/\b(vodka|rum|bourbon|whiskey|whisky|gin|tequila|scotch|cognac|brandy|mezcal|liqueur|cold brew|kahlua|amaro|aperol|campari|vermouth)\b/;
        var wineW=/\b(wine|cabernet|merlot|pinot|chardonnay|sauvignon|riesling|zinfandel|malbec|syrah|shiraz|chianti|prosecco|champagne|brut|sparkling|ros[eé])\b/;
        var beerW=/\b(beer|lager|ale|ipa|pilsner|pilsener|stout|porter|cider|seltzer)\b|\d+\s*x\s*\d+\s*oz/;
        var beerOnlyW=/\b(lager|ale|ipa|pilsner|stout|porter)\b|\d+\s*x\s*\d+\s*oz/;
        if(cat==="beer")    return !spiritW.test(nm) && !wineW.test(nm) && beerW.test(nm);
        if(cat==="wine")    return !spiritW.test(nm) && !beerOnlyW.test(nm);
        if(cat==="spirits") return !wineW.test(nm) && !/\b(lager|ipa|pilsner|stout|porter|beer)\b/.test(nm);
        return true;
      }
      var found=results[n].filter(function(p){return !isMini(p)&&categorySane(p,catN);});
      // Stock the customer already has (rachel.js np.avoid = state.onHand, not chosen later) is never the pick for this line
      // while another candidate fits. Nightly Oct 3: "White Wine" -> Conundrum White, which DC had 2 bottles of.
      if (Array.isArray(np.avoid) && np.avoid.length && found.length) {
        var OHa=require('./on-hand.js');
        var keptA=found.filter(function(p){return !OHa.isOnHand(p.name, np.avoid);});
        if (keptA.length && keptA.length<found.length) { console.log('[buildPackage] '+JSON.stringify(np.name)+': on-hand product(s) not picked — '+JSON.stringify(found.filter(function(p){return keptA.indexOf(p)<0;}).map(function(p){return p.name;}))); found=keptA; }
      }
      // Size preference: for wine and spirits, prefer 750 mL when the customer did NOT
      // state a size (a stated size lives in the product name, e.g. "Grey Goose 1.75L",
      // and is honored as-is). 750 mL is the standard event bottle; without this the
      // search just returned whatever ranked first (tequila kept landing on 1 L).
      // Stable sort: 750 mL candidates move to the front, others remain as fallbacks
      // so an item never fails just because no 750 mL version exists.
      var prefer750=(catN==="wine"||catN==="spirits")&&!/\d+(\.\d+)?\s*(mL|ML|L|oz|OZ)\b/i.test(np.name||'');
      // (750 mL preference is applied as a tiebreaker inside the main sort below —
      // a standalone pre-sort here was silently overwritten by that sort.)
      // Ready-to-drink cans are filed under beer OR spirits by Bevvi: an alternative for "margarita cans" may be either.
      function altSane(p){ return categorySane(p,catN) || (/\bcans?\b/i.test(np.name||'') && (catN==='beer'||catN==='spirits') && categorySane(p, catN==='beer'?'spirits':'beer')); }
      var reqForFit=(typeof expandBrandNicknames==='function'?expandBrandNicknames(np.name):np.name);   // "Sam Adams" -> "Samuel Adams", as the search does
      // The exact product IS carried but filed under another category than the request's: keep it — never
      // "isn't in stock here". Real case (Sep 30): "Lillet Blanc 750 mL" asked as wine; Bevvi files it as
      // Liquor / Aperitif, so the wine check rejected it and a Sauvignon Blanc stood in.
      if (found.length===0) {
        var exactX=results[n].filter(function(p){return !isMini(p)&&PM.verdict(reqForFit,p).kind==='exact';});
        // ...but a mixer / garnish is never rescued as a spirit, wine or beer that merely has its word in the name.
        // Real complaint (Oct 8, connector, mojitos): "Mint" (mixer) -> Ketel One Botanical Cucumber Mint vodka.
        // A drink type the request itself names (typeOf "Lillet Blanc" = aperitif) still counts; Cointreau / bitters have none.
        if (exactX.length && catN==='mixer') {
          var DTx=require('./drink-type.js'), reqT=DTx.typeOf({name:np.name});
          var alcX=exactX.filter(function(p){var t=DTx.typeOf(p); return t && t!==reqT;});
          if (alcX.length) { console.log('[buildPackage] category: '+JSON.stringify(np.name)+' asked as mixer — NOT kept as '+alcX.map(function(p){return p.name+' ('+(p.category||'?')+(p.subCategory?' / '+p.subCategory:'')+')';}).join(', ')+' (alcoholic product for a mixer)'); exactX=exactX.filter(function(p){return alcX.indexOf(p)<0;}); }
        }
        if (exactX.length) { found=exactX; console.log('[buildPackage] category: '+JSON.stringify(np.name)+' asked as '+catN+', the catalog files '+exactX[0].name+' as '+(exactX[0].category||'?')+(exactX[0].subCategory?' / '+exactX[0].subCategory:'')+' — exact product kept'); }
      }
      // Non-alcoholic only for non-alcoholic, alcoholic only for alcoholic — in every match, not only stand-ins. Real bug
      // (Sep 30, DC): "Fort Point Beer Co. KSA Kolsch Non-Alcoholic" -> the alcoholic "Fort Point KSA Kolsch 6pk".
      if (found.length) {
        var DTna=require('./drink-type.js'), wantNA=DTna.isNA({name:np.name});
        var naOk=found.filter(function(p){return DTna.isNA(p)===wantNA;});
        if (naOk.length<found.length) console.log('[buildPackage] '+(wantNA?'non-alcoholic':'alcoholic')+' request '+JSON.stringify(np.name)+': dropped '+(found.length-naOk.length)+' '+(wantNA?'alcoholic':'non-alcoholic')+' match(es)'+(naOk.length?'':' — none left, looking for a stand-in'));
        found=naOk;
      }
      // A wine request of a known type (drink-type.js) is never matched by a wine of another type — also when the search
      // "found" it on a shared word. Real (Nov 13, Sean's email, 10028): the brand-word fallback matched "Nicolas Idiart
      // Sancerre" -> Nicolas Feuillatte Champagne and "Chateau Lamour Saint Emillion Grand Cru Bordeaux" -> Chateau Ste.
      // Michelle Riesling (first word only), both put on the quote as "closest". None of that type left: the stand-in
      // search below (same type) runs, as for a product not carried.
      if (found.length && catN==='wine') {
        var DTt=require('./drink-type.js'), reqTy=DTt.typeOf({name:np.name});
        if (reqTy && !/^spirit:/.test(reqTy)) {
          var tyOk=found.filter(function(p){var t=DTt.typeOf(p); return !t || t===reqTy;});
          if (tyOk.length<found.length) console.log('[buildPackage] type: '+JSON.stringify(np.name)+' is '+reqTy+' — dropped '+(found.length-tyOk.length)+' match(es) of another type ('+found.filter(function(p){return tyOk.indexOf(p)<0;}).slice(0,3).map(function(p){return p.name+' = '+DTt.typeOf(p);}).join(', ')+')'+(tyOk.length?'':' — none left, looking for a '+reqTy+' stand-in'));
          found=tyOk;
        }
      }
      var altNote='', altRef0=0;
      if (found.length===0){
        // Not carried: recommend the closest style instead of dropping the line (DC, Sep 29: "if you can't
        // find something, send what you would recommend instead"). Style words only ("red ale", "margarita").
        var sq0=PM.styleQuery(reqForFit, PM.fit(reqForFit, {name:''}).missing);
        var alt0=sq0 ? (await doSearch(sq0, catN)).filter(function(p){return !isMini(p)&&altSane(p);}) : [];
        // SAME TYPE FIRST (drink-type.js): an aperitif by an aperitif, sparkling by sparkling, red by red. Real
        // complaint (DC, Sep 30): "Lillet Blanc" -> searching "blanc" -> Ruinart Blanc de Blancs, a $138 champagne.
        // None of that type here: unavailable (and said), never a different type.
        var DT=require('./drink-type.js'), origT=DT.typeOf({name:np.name});
        // Non-alcoholic for non-alcoholic, alcoholic for alcoholic — also when the line has no wine/spirit type. Real
        // (Oct 29, Sean): "APLOS NA CHILI MARGARITA" -> Cutwater Tequila Margarita, "GHIA NA LE SPRITZ LIME & SALT" ->
        // Bud Light Lime 24-pack (the NA check ran only for typed lines).
        var naWant=DT.isNA({name:np.name}), naAlt=alt0.filter(function(p){return DT.isNA(p)===naWant;});
        if (naAlt.length<alt0.length) console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': dropped '+(alt0.length-naAlt.length)+' '+(naWant?'alcoholic':'non-alcoholic')+' candidate(s)'+(naAlt.length?'':' — none left'));
        alt0=naAlt;
        if (!origT && naWant && !alt0.length && sq0) {   // style words only: a bare "non alcoholic" search is any NA drink
          var naQ=sq0+' non alcoholic';
          alt0=(await doSearch(naQ)).filter(function(p){return !isMini(p)&&DT.isNA(p);});
          console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': searched "'+naQ+'" — '+alt0.length+' non-alcoholic candidate(s)');
        }
        if (origT) {
          var origNA=DT.isNA({name:np.name});
          var sameT=alt0.filter(function(p){return DT.typeOf(p)===origT&&DT.isNA(p)===origNA;}), viaT='';
          // The request's own appellation / grape first ("Sancerre", "Bordeaux"), then the bare type (Nov 13, Sean).
          var styleW=catN==='wine'?DT.styleWordOf({name:np.name}):'';
          if (!sameT.length && styleW) {
            viaT=styleW;
            sameT=(await doSearch(styleW, catN)).filter(function(p){return !isMini(p)&&DT.typeOf(p)===origT&&DT.isNA(p)===origNA&&new RegExp('\\b'+styleW.replace(/ /g,'\\W+')+'\\b','i').test(String(p.name||'').normalize('NFD').replace(/[\u0300-\u036f]/g,''));});
          }
          if (!sameT.length && DT.searchTerm(origT)) {
            viaT=DT.searchTerm(origT);
            sameT=(await doSearch(viaT)).filter(function(p){return !isMini(p)&&DT.typeOf(p)===origT&&DT.isNA(p)===origNA;});   // no category check: an aperitif may be filed as Liquor
          }
          console.log('[buildPackage] ALTERNATIVE type for '+JSON.stringify(np.name)+': '+origT+' — '+sameT.length+' candidate(s) of that type'+(viaT?' (searched "'+viaT+'")':' of '+alt0.length+' "'+sq0+'" result(s)'));
          if (!sameT.length){console.log('[buildPackage] UNAVAILABLE (no '+origT+' stand-in here — a different type is never substituted):', JSON.stringify(np.name));unavailable.push(np.name);continue;}
          alt0=sameT;
          // A liqueur stands in only for one of its family (stock.js liqueurFamily, catalog names): Dec 8, Sean's "Mr Black Coffee
          // Liqueur" -> Black Irish Irish Cream (43 liqueurs, ranked by price only). None here -> "<family> liqueur" searched; none -> not carried.
          var famL=origT==='spirit:liqueur'?STOCK.liqueurFamily(np.name):'';
          if (famL) {
            var famC=alt0.filter(function(p){return STOCK.liqueurFamily(p.name)===famL;});
            if (!famC.length) famC=(await doSearch(famL+' liqueur')).filter(function(p){return !isMini(p)&&DT.typeOf(p)===origT&&STOCK.liqueurFamily(p.name)===famL;});
            console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': '+famL+' liqueur family — '+famC.length+' of that family');
            if (!famC.length){console.log('[buildPackage] UNAVAILABLE (no '+famL+' liqueur here — another family is never substituted):', JSON.stringify(np.name));unavailable.push(np.name);continue;}
            alt0=famC;
          }
        }
        if (!alt0.length){console.log('[buildPackage] UNAVAILABLE (no search results'+(sq0?', no "'+sq0+'" alternative':', no style words to search')+'):', JSON.stringify(np.name));unavailable.push(np.name);continue;}
        // The container asked for leads: a canned line's stand-in is a can when one fits. Real (Oct 29, Sean): "ARCHER
        // ROOSE PINOT GRIGIO CAN 4X250ML" -> Mezzacorona Pinot Grigio 1.5 L.
        if (/\bcans?\b/i.test(np.name||'')) {
          var canAlt=alt0.filter(function(p){return /\bcans?\b/i.test(String(p.name||'')+' '+String(p.sizeStr||''));});
          console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': cans asked — '+(canAlt.length?canAlt.length+' can candidate(s) kept':'no can here, other containers kept'));
          if (canAlt.length) alt0=canAlt;
        }
        found=alt0; altNote=PM.brandWords(reqForFit).length ? PM.displayName(np.name)+' isn\'t in stock here' : '';
        console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+' (not carried): searching "'+sq0+'" — '+alt0.length+' candidate(s)');
        // Anchored to the original's web market price (as the alternatives intent is), closest price first.
        // Real bug (Sep 30, DC): "Lillet Blanc 750 mL" (~$28) -> searching "blanc" -> Ruinart Blanc de Blancs at
        // $138.59, because the pick sorted by name words and then highest price.
        try {
          var CG=require('/home/ubuntu/store-agent/catalog-guard.js');
          var zipA=String(iv.zip||'')||((kitchenLocation.match(/^zip:(\d{5})/)||[])[1]||'');
          var szA=String(np.name||'').match(/\b(\d+(?:\.\d+)?)\s*(ml|l)\b/i);
          var probeA={name:np.name, size:szA?szA[1]:'750', units:szA&&/^l$/i.test(szA[2])?'L':'ML'};
          var cA=zipA?CG.cachedMarket(probeA, zipA):null;
          if (cA&&cA.median) { altRef0=cA.median; if (cA.stale) CG.lookupMarket(probeA, zipA); }
          else if (zipA) {
            if (!marketWaitUntil) marketWaitUntil=Date.now()+35000;
            var waitA=marketWaitUntil-Date.now();
            if (waitA>0) { var mA=await Promise.race([CG.lookupMarket(probeA, zipA), new Promise(function(r){setTimeout(function(){r(null);},waitA);})]).catch(function(){return null;}); if (mA&&mA.median) altRef0=mA.median; }
            else { CG.lookupMarket(probeA, zipA).catch(function(){}); console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': market-price wait budget (35s per build) used up — not waiting; lookup continues in the background for next time'); }
          }
        } catch(e) { console.log('[buildPackage] market price lookup failed for '+JSON.stringify(np.name)+': '+e.message); }
        if (altRef0) {
          var inTier=found.filter(function(p){return p.price>=altRef0*0.7&&p.price<=altRef0*1.3;});
          var near=found.filter(function(p){return p.price>=altRef0*0.5&&p.price<=altRef0*1.6;});
          if (inTier.length) found=inTier; else if (near.length) found=near;
          console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': anchored to web market price $'+altRef0.toFixed(2)+' — '+(inTier.length?inTier.length+' in tier (±30%)':near.length?near.length+' within 50-160%':'none near it, closest price wins'));
        } else console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': no market price — ranked by name fit, then price');
      }
      var capMin=0,capMax=0;
      if (catN==="wine"){capMin=capWineMin;capMax=capWineMax;}
      else if (catN==="beer"){capMin=capBeerMin;capMax=capBeerMax;}
      else if (catN==="spirits"){capMin=capSpiritMin;capMax=capSpiritMax;}
      var capMiss=false;
      if (capMin||capMax) {
        var inRange=found.filter(function(p){return p.price>=(capMin||0)&&p.price<=(capMax||999999);});
        // Price caps are a PREFERENCE for a named product, never a reason to drop it. Real
        // bug: "3 bottles Tito's 750ml" was reported "isn't available at this location"
        // because every Tito's match fell below the learned spirits floor (the profile
        // had drifted upward). The customer named it; they get it.
        if (inRange.length>0) found=inRange;
        else { capMiss=true; console.log('[buildPackage] caps', capMin, '-', capMax, 'exclude every match for', JSON.stringify(np.name), '— keeping matches (named product)'); }
      }
      if (catN==='wine' && GENERIC_LINE.test(String(np.name||''))) {
        // A generic still-wine slot takes a full bottle of still wine. Real bug: "White Wine"
        // picked Veuve Clicquot 375 mL half bottles (60 servings for 80 needed).
        var wantSpark=/sparkling|champagne|prosecco|cava/i.test(np.name||'');
        var gw=found.filter(function(p){ var t=String(p.name||'')+' '+String(p.sizeStr||''); return (wantSpark || !/\b(champagne|brut|prosecco|cava|sparkling|spumante|cr[eé]mant)\b/i.test(t)) && !/\b(187|375|500)\s*ml\b/i.test(t); });
        if (gw.length) { if (gw.length<found.length) console.log('[buildPackage] generic '+JSON.stringify(np.name)+': dropped '+(found.length-gw.length)+' sparkling/half-bottle match(es)'); found=gw; }
      }
      if (catN==='spirits' && GENERIC_LINE.test(String(np.name||''))) {
        // A generic spirit ("Vodka", "Tequila Blanco") is the classic, not a flavour. Real bug
        // (event-serving-mix): "Vodka" for Moscow Mules picked Cîroc Coconut.
        var FLAV=/\b(coconut|vanilla|citrus|citron|mandrin|mandarin|peach|mango|pineapple|berry|raspberry|strawberry|cherry|apple|pear|poire|apricot|melon|banana|pomegranate|elderflower|hibiscus|lavender|lemon|lime|orange|grapefruit|watermelon|cucumber|pepper|jalape[nñ]o|spicy|honey|cinnamon|chocolate|espresso|coffee|caramel|salted|whipped|cake|flavou?red|infused)\b/i;
        var plain=found.filter(function(p){ return !FLAV.test(String(p.name||'')) || FLAV.test(String(np.name||'')); });
        if (plain.length) { if (plain.length<found.length) console.log('[buildPackage] generic '+JSON.stringify(np.name)+': dropped '+(found.length-plain.length)+' flavoured match(es)'); found=plain; }
      }
      var foundWide=found.slice();   // before any price-band narrowing: a DUPLICATE generic line falls back to it (below)
      var tgtP=altRef0||0;   // an alternative: closest to the original's market price
      if (GENERIC_LINE.test(String(np.name||'')) && !plannedQty[n].mod && genTarget[catN] && !capMin && !capMax) {
        tgtP=genTarget[catN];
        var band=found.filter(function(p){return p.price>=tgtP*0.6&&p.price<=tgtP*1.4;});
        if (band.length) found=band;
        else console.log('[buildPackage] no match for', JSON.stringify(np.name), 'within 60-140% of target $'+tgtP.toFixed(2), '— closest price wins');
      }
      // A generic line with no budget target ("3 x 1.75L tequila (blanco)" in a customer's list) gets a MID-priced
      // product, not the priciest (DC, Oct 2). Real case (Oct 1, Goody): Don Julio Blanco at $137.01 x 3 = $411.
      var npBare=String(np.name||'').replace(/\(([^)]*)\)/g,' $1 ').replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/ig,' ').replace(/\s+/g,' ').trim();
      if (!tgtP && GENERIC_LINE.test(npBare) && found.length>2) {
        var szM=(String(np.name||'').match(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/i)||[''])[0].toLowerCase().replace(/\s+/g,'');
        var pool=found.filter(function(p){return !szM||String(p.sizeStr||'').toLowerCase().replace(/\s+/g,'')===szM;});
        if (pool.length<3) pool=found;
        var ps=pool.map(function(p){return +p.price||0;}).filter(function(x){return x>0;}).sort(function(a,b){return a-b;});
        if (ps.length) { tgtP=ps[Math.floor((ps.length-1)/2)]; console.log('[buildPackage] generic '+JSON.stringify(np.name)+': mid-priced pick — median of '+ps.length+' is $'+tgtP.toFixed(2)+' (range $'+ps[0].toFixed(2)+'-$'+ps[ps.length-1].toFixed(2)+')');
          var midBand=found.filter(function(p){return p.price>=tgtP*0.75&&p.price<=tgtP*1.25;}); if (midBand.length) found=midBand; }
      }
      var foldD=function(x){return String(x||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'');};
      var terms=foldD(np.name.toLowerCase()).split(/\s+/);
      // a line that names a producer (not "Pinot Noir", "dry rosé", "Vodka"), with no price target to keep
      var namesBrand=!tgtP&&!GENERIC_LINE.test(npBare)&&require('./search-match.js').distinctiveWords(np.name).some(function(w){return !/^(dry|sweet|light)$/.test(w);});
      // Exact-name preference: a candidate whose size-stripped name equals the request
      // beats a superset name. "Ruffino Prosecco Rosé" ties "Ruffino Prosecco" on term
      // score and then won on price — the Rosé variant kept replacing the plain one.
      var reqKey=foldD(String(np.name||'').toLowerCase()).replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l|oz)\b.*$/i,'').replace(/[^a-z0-9]/g,'');
      function nameKey(x){return foldD(String(x.name||'').toLowerCase()).replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l|oz)\b.*$/i,'').replace(/[^a-z0-9]/g,'');}
      // Also: no rosé for a non-rosé request, at initial selection time too.
      if(catN==='wine'&&!/ros[eé]|blush/.test(String(np.name||'').toLowerCase())){
        var nonRose=found.filter(function(x){return !/ros[eé]|blush/.test(String(x.name||'').toLowerCase());});
        if(nonRose.length) found=nonRose;
      }
      // A customer-stated size wins before anything else (real bug: "Tito's 750ml" — the
      // 750 mL was in the results, the price-desc sort put the 1.75 L first, and the size
      // check then declared the 750 mL "unavailable").
      var beerPackFirst=catN==='beer'&&!/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b|\b\d+\s*-?\s*(?:pk|packs?|ct)\b|\b\d+\s*[x×]\s*\d|\bsingles?\b|\btall\s*boys?\b|\bkegs?\b|\bsixtel\b/i.test(String(np.name||''));
      var isBeerPack=function(x){ var t=String(x.name||'')+' '+String(x.sizeStr||''); return /\b(?:[2-9]|[1-9]\d)\s*[x×]\s*\d+(?:\.\d+)?\s*(?:oz|ml)\b|\b(?:[2-9]|[1-9]\d)\s*-?\s*(?:pk|packs?|ct)\b|\b(?:[2-9]|[1-9]\d)pkc?\b/i.test(t); };
      if(beerPackFirst&&found.some(isBeerPack)&&found.some(function(x){return !isBeerPack(x);})) console.log('[buildPackage] beer packs first for '+JSON.stringify(np.name)+' (no size or single asked)');
      var reqSizeSort=(String(np.name||'').match(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/i)||[''])[0].toLowerCase().replace(/\s+/g,'');
      found.sort(function(a,b) {
        if(reqSizeSort){ var sa=String(a.sizeStr||'').toLowerCase().replace(/\s+/g,'')===reqSizeSort?0:1, sb=String(b.sizeStr||'').toLowerCase().replace(/\s+/g,'')===reqSizeSort?0:1; if(sa!==sb) return sa-sb; }
        // No size asked: a half bottle (187-500 mL) never beats a full one, even when its catalog name fits the request's
        // words best (Nov 11, DC on Claude Code: "Casamigos Tequila" -> "Casamigos Tequila - 375 ML" over the Añejo 750 mL).
        if(prefer750){ var hb=function(x){ return /\b(?:187|200|375|500)\s*ml\b/i.test(String(x.sizeStr||'')+' '+String(x.name||''))?1:0; }; var ha=hb(a), hbb=hb(b); if(ha!==hbb) return ha-hbb; }
        // Fit to the request (product-match.js): brand + style words present, no type-changing words, pack size.
        var fa=PM.fit(reqForFit,a).score, fb=PM.fit(reqForFit,b).score; if(fa!==fb) return fb-fa;
        // 750 mL is the DEFAULT for wine and spirits with no size stated (DC, Dec 1: "always the default should be 750 ML bottles
        // for wine and spirits unless stated otherwise") — right after the fit, before brand / word-count / price tiebreakers.
        if(prefer750){ var d7a=/\b750\s*ml\b/i.test(String(a.sizeStr||'')+' '+String(a.name||''))?0:1, d7b=/\b750\s*ml\b/i.test(String(b.sizeStr||'')+' '+String(b.name||''))?0:1; if(d7a!==d7b) return d7a-d7b; }
        // Beer: a pack before a single can / bottle when the customer named no size, pack or single (DC, Nov 19: "in case
        // of beers always packs should have the preference" — Compass Group's "Michelob Ultra" became 21 x a 25 OZ Can,
        // whose catalog name matched the request exactly).
        if(beerPackFirst){ var pka=isBeerPack(a)?0:1, pkb=isBeerPack(b)?0:1; if(pka!==pkb) return pka-pkb; }
        var ea=nameKey(a)===reqKey?1:0, eb=nameKey(b)===reqKey?1:0; if(ea!==eb) return eb-ea;
        function score(x){var s=0;var ln=foldD(x.name.toLowerCase());for(var t=0;t<terms.length;t++) if(ln.indexOf(terms[t])>=0) s++;return s;}
        if(altRef0) return Math.abs(a.price-altRef0)-Math.abs(b.price-altRef0);   // an alternative: name words don't apply (brand not carried)
        var d=score(b)-score(a);if(d) return d;
        // The name closest to the request, before price. Real (Oct 11 nightly, catalog re-imported with accents):
        // "Patron Silver 750ml" scored "patron" in neither "Patrón" row and the price sort took Roca Patrón Silver
        // $76.99 over Patrón Silver Tequila $47.29.
        if(namesBrand){
          var la=CORE_FIRST.otherLabel(np.name,a.name)?1:0, lb=CORE_FIRST.otherLabel(np.name,b.name)?1:0; if(la!==lb) return la-lb;   // "The Beach by Whispering Angel" is not Whispering Angel
          // the 750 mL before the word count: catalog names of one wine differ by size ("Whispering Angel Rosé - 375 ML" has
          // fewer words than "... Côtes de Provence Rosé - 750 ML") — Oct 14, a 6-bottle list line became 375s
          if(prefer750){ var w7a=/\b750\s*ml\b/i.test(String(a.sizeStr||a.name||''))?0:1, w7b=/\b750\s*ml\b/i.test(String(b.sizeStr||b.name||''))?0:1; if(w7a!==w7b) return w7a-w7b; }
          var xa=CORE_FIRST.extraWords(np.name,a.name), xb=CORE_FIRST.extraWords(np.name,b.name); if(xa!==xb) return xa-xb;
        }   // a generic line keeps its price target
        var pa=brandStatus(a.name)==="preferred"?1:0;
        var pb2=brandStatus(b.name)==="preferred"?1:0;
        if(pa!==pb2) return pb2-pa;
        // 750 mL preference (wine/spirits, no stated size) as a tiebreaker BEFORE price.
        // This sort runs after the earlier size sort and was silently undoing it — its
        // price-descending tiebreaker put the 1 L ahead of the 750 mL of the same brand.
        if(prefer750){
          var a750=/\b750\s*ml\b/i.test(String(a.sizeStr||a.name||''))?0:1;
          var b750=/\b750\s*ml\b/i.test(String(b.sizeStr||b.name||''))?0:1;
          if(a750!==b750) return a750-b750;
        }
        if(tgtP) return Math.abs(a.price-tgtP)-Math.abs(b.price-tgtP);   // generic line: closest to its budget target
        return b.price-a.price;
      });
      var best=found[0];
      // Not an exact fit: retry the search with just the request's distinctive words + pack count. Real bug:
      // "Bud Light 30 pack cans" returned the Platinum seltzer; "bud light 30" returns the lager 30-pack.
      // A generic line with a budget target ("white wine" x3 on a $500 list) is a KIND, already type-checked above: the
      // retry searched the bare word "white" and took La Scolca Gavi "White Label" ($21.99) over a $63 / $77 target because
      // its name has the word — so a $500 and a $600 build came back identical (Dec 9, DC on Slack, 10010).
      // The same for a generic line inside a per-bottle price range ("white wine" x3, wine $50+): the retry took the $21.99
      // Gavi "White Label" below the customer's $50 floor (Dec 10, DC on Slack, 10036) — a price range keeps the line too.
      var genCapped = !!(!altRef0 && (capMin||capMax) && GENERIC_LINE.test(npBare));
      var genTargeted = !!(tgtP && !altRef0) || genCapped;   // tgtP here is the budget or mid-price target of a generic line (set above); no new wording read
      if (genTargeted && PM.verdict(reqForFit,best).kind!=='exact') console.log('[buildPackage] better-fit retry skipped for '+JSON.stringify(np.name)+' — a generic line keeps its '+(genCapped&&!tgtP?'$'+(capMin||0)+'-$'+(capMax||'any')+' bottle price range':'$'+tgtP.toFixed(2)+' price target')+' ('+best.name+' $'+best.price+')');
      if (PM.verdict(reqForFit,best).kind!=='exact' && !altRef0 && !np._miCampo && !genTargeted) {
        var sk=PM.searchKey(reqForFit);
        if (sk && sk!==String(np.name).toLowerCase()) {
          var seen={}; found.forEach(function(p){seen[p.product_id||p.name]=1;});
          var more=(await doSearch(sk, catN)).filter(function(p){return !seen[p.product_id||p.name]&&!isMini(p)&&categorySane(p,catN);});
          if (more.length) {
            var fb0=PM.fit(reqForFit,best).score;
            more.sort(function(a,b){return PM.fit(reqForFit,b).score-PM.fit(reqForFit,a).score;});
            // Never trade away the size the customer stated. Real bug (Oct 1, DC): "Vodka 1.75L" had Svedka 1.75L,
            // the retry swapped in Ciroc 750 mL, and the size check then said "couldn't find a match for Vodka 1.75L".
            var szR=(String(np.name||'').match(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/i)||[''])[0].toLowerCase().replace(/\s+/g,'');
            var szOk=function(p){return !szR||productHasSize(p,szR);};
            if (szR && szOk(best)) { var sized=more.filter(szOk); if (sized.length<more.length) console.log('[buildPackage] better-fit retry for '+JSON.stringify(np.name)+': '+(more.length-sized.length)+' candidate(s) of another size skipped'); more=sized; }
            // a retry never brings in a bottle outside the customer's per-bottle price range (the first pick kept it)
            if ((capMin||capMax) && !capMiss) { var inCap=more.filter(function(p){return p.price>=(capMin||0)&&p.price<=(capMax||999999);}); if (inCap.length<more.length) console.log('[buildPackage] better-fit retry for '+JSON.stringify(np.name)+': '+(more.length-inCap.length)+' candidate(s) outside the $'+(capMin||0)+'-$'+(capMax||'any')+' bottle price range skipped'); more=inCap; }
            if (more.length && PM.fit(reqForFit,more[0]).score>fb0) { console.log('[buildPackage] better fit for '+JSON.stringify(np.name)+' from "'+sk+'": '+more[0].name+' (was '+best.name+')'); found=more.concat(found); best=more[0]; }
          }
        }
      }
      // A picked product missing a STYLE word the customer asked for (Octoberfest, Pilsener, Lemonade): search
      // that style and take it if it fits better — "Sam Adams Octoberfest" -> an Oktoberfest, not Boston Lager.
      if (!altNote) {
        var f0=PM.fit(reqForFit,best), sq1=f0.missing.length ? PM.styleQuery(reqForFit, f0.missing) : '';
        if (sq1 && f0.missing.some(PM.isStyle) && !np._miCampo && !genTargeted) {   // a generic "white wine" line: "white" is its kind, not a style to search (Dec 9)
          var alt1=(await doSearch(sq1, catN)).filter(function(p){return !isMini(p)&&altSane(p);});
          alt1.sort(function(a,b){return PM.fit(reqForFit,b).score-PM.fit(reqForFit,a).score;});
          if (alt1.length && PM.fit(reqForFit,alt1[0]).score>f0.score) {
            console.log('[buildPackage] ALTERNATIVE for '+JSON.stringify(np.name)+': '+best.name+' lacks "'+f0.missing.join(' ')+'" — '+alt1[0].name+' fits better (searched "'+sq1+'")');
            found=alt1.concat(found); best=alt1[0]; altNote=PM.brandWords(reqForFit).length ? PM.displayName(np.name)+' isn\'t in stock here' : '';
          }
        }
      }
      // A pack request ("Sparkling Water 24-pack") whose pick doesn't say its pack size ("Nixie ... - 12 OZ" at $7.34)
      // can't be counted: prefer a candidate whose name gives the pack (Spindrift 8pk) so the units are right. (Oct 2)
      var fwP=PM.fit(reqForFit,best);
      if (fwP.pack && fwP.pack.want && !fwP.pack.got && !PM.packCount(best.name) && !PM.packCount(best.sizeStr)) {
        var withPack=found.filter(function(p){ return p.product_id!==best.product_id && (PM.packCount(p.name)||PM.packCount(p.sizeStr))>1 && !isMini(p) && altSane(p) && categorySane(p,catN)
          && PM.fit(reqForFit,p).missing.length<=fwP.missing.length && !lineItems.some(function(li){return li.product_id===p.product_id;}); });
        if (withPack.length) { console.log('[buildPackage] pack size unknown: '+best.name+' (no pack in its name) for '+JSON.stringify(np.name)+' — using '+withPack[0].name+' (pack in its name)'); best=withPack[0]; }
        else console.log('[buildPackage] pack size unknown: '+best.name+' for '+JSON.stringify(np.name)+' — no candidate names its pack; kept (flagged)');
      }
      // The container the customer named (bottles / cans) wins over the other one of the same brand. Real bug (Oct 7
      // nightly, SF): "2 x Stella ... 24 x 11 oz Bottles" got 4 x 12-pack CANS with "Stella Artois 12pk 11.2 OZ Btl" on
      // the shelf; the customer then asked for the bottles and the LLM offered 2x of them.
      var contOf=function(s){ s=String(s||'').toLowerCase(); return /\b(bottles?|btls?)\b/.test(s)?'bottle':/\bcans?\b/.test(s)?'can':''; };
      var reqC=contOf(np.name), bestC=contOf(best.name+' '+(best.sizeStr||''));
      if (reqC && bestC && reqC!==bestC) {
        var naRe=/\b0\.0\b|non[- ]?alc|alcohol[- ]free|\bn\/?a\b/i, bw0=PM.brandWords(reqForFit);
        var whyNotC=function(p){ return p.product_id===best.product_id||contOf(p.name+' '+(p.sizeStr||''))!==reqC ? 'container' : isMini(p) ? 'mini' : !altSane(p)||!categorySane(p,catN) ? 'category' : !naRe.test(np.name)&&naRe.test(p.name) ? 'non-alcoholic'
          : fwP.pack&&fwP.pack.want&&!((PM.packCount(p.name)||PM.packCount(p.sizeStr))>1) ? 'no pack' : PM.fit(reqForFit,p).missing.some(function(w){return bw0.indexOf(w)>=0;}) ? 'other brand'
          : lineItems.some(function(li){return li.product_id===p.product_id;}) ? 'already a line' : ''; };
        var okC=function(p){ return !whyNotC(p); }, sameC=found.filter(okC), pool=found;
        // The broad fallback keeps only its top 3 word matches ("12pk 11.2 OZ Btl" scored below a keg): ask for the brand.
        if (!sameC.length && bw0.length) { pool=await doSearch(bw0.join(' '), catN); sameC=pool.filter(okC); if (sameC.length) console.log('[buildPackage] container: searched "'+bw0.join(' ')+'" for '+reqC+'s'); }
        if (sameC.length) { console.log('[buildPackage] container: '+JSON.stringify(np.name)+' asks for '+reqC+'s — '+sameC[0].name+' instead of '+best.name); best=sameC[0]; }
        else console.log('[buildPackage] container: '+JSON.stringify(np.name)+' asks for '+reqC+'s, none of this brand here — kept '+best.name+' ('+bestC+'s); looked at '+pool.length+': '+pool.filter(function(p){return contOf(p.name+' '+(p.sizeStr||''))===reqC;}).map(function(p){return p.name+': '+whyNotC(p);}).join(', '));
      }
      // Two requests never silently become the same product. Real bug: "Sun Cruiser Iced Tea" and "Sun Cruiser
      // Lemonade" were both the Iced Tea pack. Next best unused candidate; flagged either way.
      var dupOf=lineItems.find(function(li){return li.product_id&&li.product_id===best.product_id;});
      if (dupOf) {
        var nxt=found.find(function(p){return p.product_id!==best.product_id&&!lineItems.some(function(li){return li.product_id===p.product_id;});});
        // A generic kind line ("white wine" x1, split for "all unique bottles") whose price band holds only products already
        // used: the next unused product of the same kind and price range, closest to this line's own pick (Dec 10, DC on Slack:
        // the 3rd white came back as a 2nd Far Niente, merged into 2x).
        if (!nxt && GENERIC_LINE.test(npBare)) {
          var unusedW=foundWide.filter(function(p){return p.product_id&&p.product_id!==best.product_id&&!lineItems.some(function(li){return li.product_id===p.product_id;})
            &&!(catN==='wine'&&!/ros[eé]|blush/i.test(String(np.name||''))&&/ros[eé]|blush/i.test(String(p.name||'')))&&!/\b(?:187|200|375|500)\s*ml\b/i.test(String(p.sizeStr||'')+' '+String(p.name||''));});
          unusedW.sort(function(a,b){return Math.abs(a.price-best.price)-Math.abs(b.price-best.price);});
          if (unusedW.length) { nxt=unusedW[0]; console.log('[buildPackage] DUPLICATE: '+JSON.stringify(np.name)+' — its price band had only products already used; widened to '+foundWide.length+' of the same kind'); }
          // Still none (a bare "white wine" search finds few bottles by that NAME): the main grapes of that colour, the same
          // type check (drink-type.js) and the customer's per-bottle range.
          var wKind=catN==='wine'?((/\bred\b/i.test(npBare)&&'red')||(/\bwhite\b/i.test(npBare)&&'white')||''):'';
          var GRAPES={red:['cabernet sauvignon','pinot noir','merlot','red blend'],white:['chardonnay','sauvignon blanc','pinot grigio','riesling']};
          if (!nxt && wKind) {
            var DTy=require('./drink-type.js'), poolG=[];
            for (var gi=0;gi<GRAPES[wKind].length;gi++) { try { poolG=poolG.concat(await doSearch(GRAPES[wKind][gi], 'wine')); } catch(e) {} }
            poolG=poolG.filter(function(p){return p.product_id&&p.product_id!==best.product_id&&!lineItems.some(function(li){return li.product_id===p.product_id;})&&!isMini(p)&&categorySane(p,catN)
              &&DTy.typeOf({name:p.name})===wKind&&p.price>=(capMin||0)&&p.price<=(capMax||999999)&&!/\b(?:187|200|375|500)\s*ml\b/i.test(String(p.sizeStr||'')+' '+String(p.name||''));});
            poolG.sort(function(a,b){return Math.abs(a.price-best.price)-Math.abs(b.price-best.price);});
            if (poolG.length) { nxt=poolG[0]; console.log('[buildPackage] DUPLICATE: '+JSON.stringify(np.name)+' — searched '+GRAPES[wKind].join(' / ')+' for another '+wKind+': '+nxt.name+' $'+nxt.price); }
            else console.log('[buildPackage] DUPLICATE: '+JSON.stringify(np.name)+' — no other '+wKind+' in range after searching '+GRAPES[wKind].join(' / '));
          }
        }
        console.log('[buildPackage] DUPLICATE: '+JSON.stringify(np.name)+' resolved to '+best.name+', already the line for '+JSON.stringify(dupOf.label)+(nxt?' — using '+nxt.name+' instead':' — no other candidate, flagged'));
        if (nxt) best=nxt; else altNote=(altNote?altNote+'; ':'')+'same product as your '+dupOf.label+' line';
      }
      // Real bug found tonight: when a requested size ("New Amsterdam Gin 750 mL")
      // isn't available and search returns a DIFFERENT size instead (e.g. 1.75L), that
      // wrong-size item was silently added to the basket, and the "size mismatch, want
      // a different size/brand?" flagging was purely the LLM noticing it in raw search
      // results and mentioning it in text — with NO structured backend signal, meaning
      // a confirmed size-substitute choice (e.g. "yes find a 750mL gin instead" ->
      // customer picks Bombay) never got persisted the same way an unavailable-item
      // substitute does, leaving the order-confirmation loop bug from earlier tonight
      // effectively unfixed for this specific trigger. Fix: treat a genuine size
      // mismatch exactly like "not found" — push to the same `unavailable` array
      // (reusing the entire already-built and verified pendingSubstitutes -> search ->
      // merge pipeline) instead of silently adding the wrong-size item to the basket.
      // Compare like with like. Real bug: request "Stella ... 24x11 OZ Bottle" matched
      // "11 OZ" (first number-unit pair) and was compared against the catalog's whole
      // pack string "24 x 11 OZ bottle" -> mismatch -> reported unavailable, even
      // though the search had found it. If the request has a pack format (NxM OZ),
      // compare pack-to-pack with whitespace removed; otherwise compare bottle sizes.
      // "FZ" is a fluid ounce on distributor lists ("STELLA ARTOIS LAGER BTL 12X11.2FZ", Oct 29, Sean): read as oz.
      var nearNote = '';
      var reqPack = np.name.match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*(oz|fz|ml)\b/i);
      var requestedSizeMatch = reqPack ? null : np.name.match(/\d+(\.\d+)?\s*(mL|ML|L|oz|OZ)\b/i);
      if (reqPack && best.sizeStr) {
        var packKey = function(s){ var m=String(s||'').toLowerCase().match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*(oz|fz|ml)/); return m ? (m[1]+'x'+m[2]+(m[3]==='fz'?'oz':m[3])) : ''; };
        var reqPK = packKey(np.name), foundPK = packKey(best.sizeStr) || packKey(best.name);
        // A smaller pack of the SAME product and container makes up the volume: "Stella 24 x 11 oz" with only the
        // 6 x 11 oz here = 4 six-packs per 24-pack. Real (Oct 4 nightly, SF): the 24-pack left the catalog and the line
        // went UNAVAILABLE (pack mismatch) — the event was left 124 beer servings short.
        var rpm = reqPK.match(/^(\d+)x(.+)$/), fpm = (foundPK || '').match(/^(\d+)x(.+)$/);
        // A near container size counts as the same (11 oz bottles asked, 12 oz cans here). Real (Oct 5 nightly, SF,
        // F-0016): the 6 x 11 oz Stella left too; only 12 x 12 oz cans came back and the line went UNAVAILABLE.
        var unitSz = function(s){ var m = String(s || '').match(/^(\d+(?:\.\d+)?)(oz|ml)$/); return m ? { n: +m[1], u: m[2] } : null; };
        // Compared in mL, so 100 ml and 3.4 oz are the same can. Real (Oct 29, Sean): "TIP TOP MARGARITA COCKTAIL CAN
        // 4X100ML" with "Tip Top Proper Cocktails Margarita 4 x 3.4 OZ Cans" on the shelf went UNAVAILABLE (pack mismatch).
        var rU = rpm && unitSz(rpm[2]), fU = fpm && unitSz(fpm[2]);
        var inMl = function(z){ return z.u === 'oz' ? z.n * 29.5735 : z.n; };
        var nearSz = !!(rU && fU && rpm[2] !== fpm[2] && Math.abs(inMl(rU) - inMl(fU)) / Math.max(inMl(rU), inMl(fU)) <= 0.1);
        if (nearSz) console.log('[buildPackage] pack: ' + JSON.stringify(np.name) + ' container ' + rpm[2] + ' asked, ' + fpm[2] + ' here (' + best.name + ') — near enough, counted as the same');
        // Same count, near container: that product, said (never silent). Real (Oct 29, Sean): 12 x 11.2 oz Stella asked,
        // 12 x 12 oz on the quote with no word about it.
        if (reqPK && foundPK && reqPK !== foundPK && rpm && fpm && nearSz && +fpm[1] === +rpm[1]) {
          if (Math.abs(inMl(rU) - inMl(fU)) > 1.5) nearNote = fpm[1] + ' x ' + fpm[2].replace(/(oz|ml)$/, ' $1').toUpperCase() + ' here — ' + rpm[1] + ' x ' + rpm[2].replace(/(oz|ml)$/, ' $1').toUpperCase() + ' isn\'t carried';
          console.log('[buildPackage] pack: ' + JSON.stringify(np.name) + ' wanted ' + reqPK + ', ' + foundPK + ' here (' + best.name + ') — same count, kept' + (nearNote ? ' (said: ' + nearNote + ')' : ''));
        } else if (reqPK && foundPK && reqPK !== foundPK && rpm && fpm && (rpm[2] === fpm[2] || nearSz) && +fpm[1] < +rpm[1] && +fpm[1] > 1 && !PM.fit(reqForFit, best).missing.filter(function(w){return PM.brandWords(reqForFit).indexOf(w)>=0;}).length) {
          var packMult = Math.ceil(+rpm[1] / +fpm[1]);
          np._packMult = packMult;
          console.log('[buildPackage] pack: ' + JSON.stringify(np.name) + ' wanted ' + reqPK + ', only ' + foundPK + ' here (' + best.name + ') — ' + packMult + ' per requested pack');
        } else if (reqPK && foundPK && reqPK !== foundPK) {
          // The asked pack may be another candidate: take it before calling the line unavailable. Real (Oct 30 staging):
          // "SURFSIDE ICED TEA VODKA VRTY CAN 8X12FZ" ranked the 12 x 12 OZ first with the 8 x 12 OZ on the shelf.
          var bwPk=PM.brandWords(reqForFit);
          var samePk=found.find(function(p){ return p.product_id!==best.product_id && (packKey(p.sizeStr)||packKey(p.name))===reqPK && !PM.fit(reqForFit,p).missing.filter(function(w){return bwPk.indexOf(w)>=0;}).length; });
          if (samePk) { console.log('[buildPackage] pack: '+JSON.stringify(np.name)+' wanted '+reqPK+' — '+samePk.name+' instead of '+best.name+' ('+foundPK+')'); best=samePk; }
          // Only a BIGGER pack of the same product + container here: that pack, enough of them for the cans asked, said.
          // Real (Oct 30): the Surfside Iced Tea 8 x 12 OZ left the 10017 store, the 12 x 12 OZ is there.
          else if (rpm && fpm && (rpm[2] === fpm[2] || nearSz) && +fpm[1] > +rpm[1] && !PM.fit(reqForFit, best).missing.filter(function(w){return bwPk.indexOf(w)>=0;}).length) {
            np._packDiv = +fpm[1] / +rpm[1];
            nearNote = fpm[1] + '-pack here — the ' + rpm[1] + '-pack isn\'t carried';
            console.log('[buildPackage] pack: ' + JSON.stringify(np.name) + ' wanted ' + reqPK + ', only the bigger ' + foundPK + ' here (' + best.name + ') — kept, said');
          }
          else { console.log('[buildPackage] UNAVAILABLE (pack mismatch):', JSON.stringify(np.name), 'wanted', reqPK, 'found', foundPK); unavailable.push(np.name); continue; }
        }
      }
      // An amount of liquid ("3L mango purée", "1L lemon juice": np.volume_ml, set in code from the customer's own line)
      // takes any bottle size — the quantity covers the amount below. Real bug (Oct 2, DC's Goody list): "Lemon Juice 1L"
      // was UNAVAILABLE (size mismatch) with 375 mL on the shelf, and "3L mango" became 3 x 16.9 oz.
      if (np.volume_ml) requestedSizeMatch = null;
      if (requestedSizeMatch && best.sizeStr) {
        var reqSizeNorm = requestedSizeMatch[0].toLowerCase().replace(/\s+/g, '');
        var foundSizeNorm = String(best.sizeStr).toLowerCase().replace(/\s+/g, '');
        // The pick is a different brand word's product ("Remy Cointreau 750ml" -> Remy Martin 375 mL): the size is not
        // the problem — search the request's brand words the pick lacks ("cointreau") at the requested size first. Real
        // (Oct 2 QA, proposal-date-edit): "Remy Cointreau 750ml" was UNAVAILABLE while Cointreau 750 mL was in stock.
        // (not when the pick's own name states the size: Oct 11 nightly, "Fort Point KSA Kölsch Non-Alcoholic 6 x 12 OZ Cans" for
        // a 12 oz line was swapped for North Coast Brewing Co. Foggy Day IPA — size field "6 x 12 OZ", missing word "co.")
        if (reqSizeNorm !== foundSizeNorm && !productHasSize(best, reqSizeNorm)) {
          var bwS=PM.brandWords(reqForFit), missS=PM.fit(reqForFit,best).missing.filter(function(w){return bwS.indexOf(w)>=0;});
          if (missS.length) {
            var wS=missS.join(' ');
            var hitS=(await doSearch(wS+' '+requestedSizeMatch[0], catN)).concat(await doSearch(wS, catN)).filter(function(p){return !isMini(p)&&altSane(p)&&!PM.fit(wS,p).missing.length&&String(p.sizeStr||'').toLowerCase().replace(/\s+/g,'')===reqSizeNorm;});
            if (hitS.length) {
              console.log('[buildPackage] size mismatch on '+best.name+' — the request\'s brand word "'+wS+'" names the product: '+hitS[0].name+' (requested size)');
              best=hitS[0]; foundSizeNorm=reqSizeNorm;   // the match note below is computed from this pick
            }
          }
        }
        if (reqSizeNorm !== foundSizeNorm && productHasSize(best, reqSizeNorm)) {
          console.log('[buildPackage] size: ' + best.name + ' — its name states ' + requestedSizeMatch[0] + ' (size field ' + best.sizeStr + ') — counted as the requested size');
          foundSizeNorm = reqSizeNorm;
        }
        // The SAME bottle in another size (a wine / spirit / liqueur): that bottle, enough of them for the volume asked,
        // said. Real (Nov 17, DC on Slack, Gen2Fund Boston): "(1) RumChata Liqueur 1.75L" was UNAVAILABLE with RumChata
        // Original 750 mL on the shelf; the cart then got it at 1x (750 mL for 1.75 L) and Rachel offered the Limón.
        // Quantity = enough bottles to cover the asked volume (Dec 3, DC: "offer more of the smaller size to cover the quantities";
        // was rounded: 3 x 1 L -> 2 x 750 mL). Packs and minis never.
        if (reqSizeNorm !== foundSizeNorm && (catN === 'wine' || catN === 'spirits')) {
          var mlOf = function (t) { var m = String(t || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|liter|litre)\b/); return m ? (/^m/.test(m[2]) ? +m[1] : +m[1] * 1000) : 0; };
          var askMl = mlOf(requestedSizeMatch[0]);
          var bwZ = PM.brandWords(reqForFit);
          var sameProd = function (p) { return p && !isMini(p) && (altSane(p) || bwZ.length > 0) && !PM.packCount(p.name) && !PM.fit(reqForFit, p).missing.filter(function (w) { return bwZ.indexOf(w) >= 0; }).length && mlOf((p.sizeStr || '') + ' ' + p.name) > 0; };
          // "only 750 mL or above" (Nov 25, DC on Slack): never the same bottle in a smaller size — the line is not carried
          if (askMl > 0 && sameProd(best) && minBottleMl > 0 && mlOf((best.sizeStr || '') + ' ' + best.name) < minBottleMl - 10 && !(found || []).some(function (p) { return sameProd(p) && mlOf((p.sizeStr || '') + ' ' + p.name) >= minBottleMl - 10; })) {
            console.log('[buildPackage] size: ' + JSON.stringify(np.name) + ' — ' + requestedSizeMatch[0] + ' not carried and the customer asked for ' + minBottleMl + ' mL or larger: the smaller ' + best.name + ' NOT used');
          } else if (askMl > 0 && sameProd(best)) {
            var szPick = best, szMl = mlOf((best.sizeStr || '') + ' ' + best.name);
            (found || []).forEach(function (p) {   // the largest bottle not over the asked size; ties keep the ranking (best first)
              var m = sameProd(p) ? mlOf((p.sizeStr || '') + ' ' + p.name) : 0;
              if (m > 0 && m <= askMl && (szMl > askMl || m > szMl)) { szPick = p; szMl = m; }
            });
            if (szMl > 0 && Math.abs(szMl - askMl) > 1) {
              best = szPick; foundSizeNorm = reqSizeNorm;
              np._sizeTo = { askMl: askMl, unitMl: szMl, asked: requestedSizeMatch[0] };
              console.log('[buildPackage] size: ' + JSON.stringify(np.name) + ' — ' + requestedSizeMatch[0] + ' not carried; same bottle in ' + Math.round(szMl) + ' mL: ' + best.name + ' (qty sized to the volume below)');
            }
          }
        }
        if (reqSizeNorm !== foundSizeNorm) {
          console.log('[buildPackage] UNAVAILABLE (size mismatch):', JSON.stringify(np.name), 'best match:', JSON.stringify(best && best.name));
          unavailable.push(np.name);
          continue;
        }
      }
      var pq=plannedQty[n], qty=pq.qty, packMultFrom=0;
      if (np._packDiv) { var qD=Math.max(1, Math.ceil(qty / np._packDiv - 1e-9)); if (qD!==qty) console.log('[buildPackage] pack: ' + qty + ' x ' + JSON.stringify(np.name) + ' -> ' + qD + ' x ' + best.name + ' (bigger pack)'); qty=qD; delete np._packDiv; }
      if (np._packMult && !(!pq.hasExplicitQty && !pq.mod && (catN==='wine'||catN==='beer'||catN==='spirits') && pq.servings>0)) { console.log('[buildPackage] pack: ' + qty + ' x ' + JSON.stringify(np.name) + ' -> ' + (qty * np._packMult) + ' x ' + best.name); packMultFrom = qty; qty = qty * np._packMult; }
      // Size the line on the product actually picked (a 1 L bottle, a 24-pack) — the plan assumed
      // 750 mL and the default pack. Real bug: 40 beer servings bought 4x 24-packs (96).
      if (!pq.hasExplicitQty && !pq.mod && (catN==='wine'||catN==='beer'||catN==='spirits') && pq.servings>0) {
        var bTxt=String(best.name||'')+' '+String(best.sizeStr||'');   // name first: catalog size fields can be wrong
        var mlB=(function(t){ var m=t.toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|cl)\b/); return m ? (m[2]==='l' ? +m[1]*1000 : m[2]==='cl' ? +m[1]*10 : +m[1]) : 750; })(bTxt);
        var packB=(bTxt.toLowerCase().match(/(\d+)\s*x\s*\d/)||bTxt.toLowerCase().match(/(\d+)\s*-?\s*(?:pk|pack)[cbs]?\b/)||[])[1];   // "6PKC 12 OZ" (pack of cans) is a 6-pack
        var spuB=catN==='wine'?mlB/150:catN==='spirits'?mlB/46.875:(+packB||beerPackSize);
        var q2=Math.min(Math.max(1,Math.ceil(pq.servings/spuB)), catN==='beer'?Math.max(pq.cap,1):Math.max(pq.cap,Math.ceil(pq.servings/spuB)));
        if (q2!==qty) console.log('[buildPackage] qty from real size: '+best.name+' '+qty+' -> '+q2+' ('+Math.round(pq.servings)+' servings, '+Math.round(spuB*10)/10+' per unit)');
        qty=q2;
      }
      if (np.qty && parseInt(np.qty) > 0 && !pq.qtyFromCustomer) {
        console.log('[buildPackage] qty override: LLM supplied qty', np.qty, 'for', JSON.stringify(np.name), 'without qty_from_customer — using calculator value', pq.computedQty);
      }
      var vd=PM.verdict(reqForFit,best), fw=PM.fit(reqForFit,best);
      // A generic colour line ("White Wine" / "Red Wine" — a bare "Wine" split above, or the customer's own) is EXACT when
      // the pick is that kind of wine: the word "white" need not be in its name. Real (Nov 20, DC on Slack, Coral Springs):
      // "White Wine -> 12x Frontera Chardonnay (no white in stock)".
      if (vd.kind!=='exact' && /^\s*(?:red|white|ros[eé]|sparkling)(?:\s+wine)?\s*$/i.test(String(np.name||''))) {
        var gcT=require('./drink-type.js'), gcWant=gcT.typeOf({name:np.name}), gcGot=gcT.typeOf(best);
        if (gcWant && gcWant===gcGot) { console.log('[buildPackage] generic '+JSON.stringify(np.name)+': '+best.name+' is '+gcGot+' wine — exact'); vd={kind:'exact'}; }
      }
      // A different pack size keeps the customer's unit count: 8 x 12-can packs asked, 8-can packs in stock -> 12.
      if (pq.hasExplicitQty && fw.pack.want && fw.pack.got && fw.pack.want!==fw.pack.got) {
        // The pack step above already converted the count: convert from the customer's own count, never twice. Real
        // (Oct 7 nightly, F-0022, pack-standin-pick-qty): 2 x 24-pack -> 4 x 12-pack -> read as 4 x 24 -> 8 x 12-pack.
        if (packMultFrom) { console.log('[buildPackage] pack size: '+JSON.stringify(np.name)+' already converted ('+packMultFrom+' -> '+qty+') — counted from the customer\'s '+packMultFrom); qty=packMultFrom; }
        var q3=Math.ceil(qty*fw.pack.want/fw.pack.got);
        console.log('[buildPackage] pack size: '+JSON.stringify(np.name)+' asked '+qty+' x '+fw.pack.want+' = '+(qty*fw.pack.want)+' units; '+best.name+' is a '+fw.pack.got+'-pack -> '+q3);
        var packNote=fw.pack.got+'-packs here: '+q3+' = '+(q3*fw.pack.got)+' '+({bottle:'bottles',can:'cans'}[contOf(best.name+' '+(best.sizeStr||''))]||'units')+(q3*fw.pack.got===qty*fw.pack.want?', as asked':' (you asked for '+(qty*fw.pack.want)+')');
        qty=q3;
      }
      // "a case" with no count = 24 units; a 12-pack is fine when that is what the store has (DC, Oct 2). Real case
      // (Oct 1, Goody): "1 case bottled water" -> 1 single FIJI bottle. Not wine/spirits (a wine case is 12 bottles).
      if (catN!=='wine'&&catN!=='spirits'&&/\bcases?\b/i.test(String(np.name||''))&&!PM.packCount(np.name)) {
        var gotP=PM.packCount(best.name)||PM.packCount(best.sizeStr)||1, cases=qty||1;
        var perCase=gotP>=12?1:Math.ceil(24/gotP), q4=cases*perCase;
        if (q4!==qty) { console.log('[buildPackage] case: '+JSON.stringify(np.name)+' = '+cases+' case(s); '+best.name+' is '+(gotP>1?'a '+gotP+'-pack':'a single')+' -> qty '+q4+' ('+(q4*gotP)+' units)'); qty=q4; }
      }
      // Single bottles / cans counted for a pack product (rachel.js [list-units]): "IPA – 48 bottles/cans" + a 12-pack = 4.
      if (np.unit_count) {
        var upk=PM.packCount(best.name)||PM.packCount(best.sizeStr)||1;
        if (upk>1) { var qU=Math.max(1,Math.ceil(qty/upk-1e-9)); console.log('[buildPackage] units: '+JSON.stringify(np.name)+' '+qty+' bottles/cans; '+best.name+' is a '+upk+'-pack -> '+qU+' ('+(qU*upk)+' units)'); qty=qU; }
      }
      if (np.volume_ml) {
        var vT=String(best.name||'')+' '+String(best.sizeStr||'');
        var vm=vT.toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|liter|litre|oz|fl\.?\s*oz)\b/);
        var unitMl=vm ? (/^m/.test(vm[2]) ? +vm[1] : /oz/.test(vm[2]) ? +vm[1]*29.5735 : +vm[1]*1000) : 0;
        unitMl*= (PM.packCount(best.name)||PM.packCount(best.sizeStr)||1);
        if (unitMl>0) {
          var q5=Math.max(1,Math.ceil(np.volume_ml/unitMl-0.02));   // 6 x 16.9 oz = 2.998 L covers "3L"
          console.log('[buildPackage] volume: '+JSON.stringify(np.name)+' asked '+np.volume_ml+' mL; '+best.name+' is '+Math.round(unitMl)+' mL -> qty '+q5+' ('+Math.round(q5*unitMl)+' mL)');
          qty=q5;
        } else console.log('[buildPackage] volume: '+JSON.stringify(np.name)+' asked '+np.volume_ml+' mL; '+best.name+' has no readable size — qty '+qty+' kept (flagged)');
      }
      if (np._sizeTo) {   // the same bottle in another size (size-mismatch block above): the asked volume, rounded
        var zT=np._sizeTo, q6=Math.max(1,Math.ceil(qty*zT.askMl/zT.unitMl-0.02));   // enough to COVER the asked volume (DC, Dec 3: 3 x 1 L -> 4 x 750 mL, never short; 1.75 L -> 3 x 750 mL)
        var fmtL=function(ml){ return ml>=1000 ? (Math.round(ml/10)/100)+' L' : Math.round(ml)+' mL'; };
        nearNote=zT.asked.replace(/\s+/g,'')+' isn\'t carried — '+q6+' x '+fmtL(zT.unitMl)+' ('+fmtL(q6*zT.unitMl)+') for the '+fmtL(qty*zT.askMl)+' asked';
        console.log('[buildPackage] size: '+qty+' x '+JSON.stringify(np.name)+' = '+Math.round(qty*zT.askMl)+' mL -> '+q6+' x '+best.name);
        qty=q6; delete np._sizeTo;
      }
      if (typeof packNote==='string' && packNote) vd.note=vd.note.replace(/\d+-pack, not \d+/, packNote);
      // a beer STYLE line's pick is the style asked ("Beer" -> a stout for "stout or porter" was shown as "not an exact match — this is stout", Nov 21)
      if (np._styleLine && !altNote && vd.kind!=='exact') { console.log('[buildPackage] style line '+JSON.stringify(np.label||np.name)+' -> '+best.name+' — exact (the style asked)'); vd={kind:'exact'}; }
      // The stand-in search found the product itself ("Hendricks 1L" -> Hendrick's Gin - 1 L: the first search needs the apostrophe):
      // exact, never "Hendricks 1L isn't in stock here" next to it (Dec 3, DC on Slack).
      if (altNote && vd.kind==='exact' && !PM.fit(reqForFit,best).missing.length) { console.log('[buildPackage] stand-in for '+JSON.stringify(np.name)+' IS the product asked ('+best.name+') — exact, no "not in stock" note'); altNote=''; }
      // A brand named with no bottle ("3 x Veuve Clicquot") whose only match here is a far pricier cuvée of it (La Grande Dame
      // 1998 at $236.49 vs ~$60 for the usual bottle): kept, and the reply SAYS so (Dec 9, DC on Slack, 10011: $709 of La
      // Grande Dame went in silently). Numbers only: the web market price of the name asked vs the pick's price.
      if (!altNote && vd.kind==='exact' && namesBrand && !np._sizeTo && CORE_FIRST.extraWords(np.name,best.name)>=3) {
        try {
          var CGp=require('/home/ubuntu/store-agent/catalog-guard.js'), zipP=String(iv.zip||'')||((kitchenLocation.match(/^zip:(\d{5})/)||[])[1]||'');
          var probeP={name:np.name, size:'750', units:'ML'}, mP=zipP?CGp.cachedMarket(probeP, zipP):null, medP=mP&&mP.median||0;
          if (!medP && zipP) {
            if (!marketWaitUntil) marketWaitUntil=Date.now()+35000;
            var waitP=marketWaitUntil-Date.now();
            if (waitP>0) { var lkP=await Promise.race([CGp.lookupMarket(probeP, zipP), new Promise(function(r){setTimeout(function(){r(null);},Math.min(waitP,15000));})]).catch(function(){return null;}); medP=lkP&&lkP.median||0; }
            else CGp.lookupMarket(probeP, zipP).catch(function(){});
          }
          if (medP && best.price > medP*2.5) {
            console.log('[buildPackage] PRICIER CUVEE: '+JSON.stringify(np.name)+' -> '+best.name+' $'+best.price+' — the usual bottle is ~$'+medP.toFixed(2)+' (web market); kept, the customer is told');
            vd={kind:'closest', note:'the only '+PM.displayName(np.name)+' this store has — $'+Number(best.price).toFixed(2)+' a bottle, vs about $'+Math.round(medP)+' for the usual one'};
          } else if (medP) console.log('[buildPackage] price check '+JSON.stringify(np.name)+' -> '+best.name+' $'+best.price+' vs market ~$'+medP.toFixed(2)+' — fine');
        } catch(e) { console.log('[buildPackage] market price check failed for '+JSON.stringify(np.name)+': '+e.message); }
      }
      var match=altNote ? {kind:'alternative',asked:np.name,note:altNote+(vd.note&&/packs here/.test(vd.note)?'; '+packNote:'')} : vd.kind==='exact' ? {kind:'exact'} : {kind:'closest',asked:np.name,note:vd.note};
      // Nothing of this kind inside the customer's per-bottle price: the line is kept, and the reply SAYS so (list-reply.js shows
      // a not-exact line's note). Dec 9 (DC on Slack, 10036): "not below $50" rebuilt Malbec $30.79 / Sauvignon Blanc $37.39 /
      // Pinot Grigio $13.19 silently — the reviewer's "below the min price" note was dropped as a downsell concern.
      if (capMiss && ((capMin && best.price < capMin) || (capMax && best.price > capMax))) {
        var capNote = (capMin && best.price < capMin) ? 'nothing at $'+capMin+'+ a bottle here' : 'nothing at $'+capMax+' or less a bottle here';
        match = match.kind==='exact' ? {kind:'closest',asked:np.name,note:capNote} : Object.assign({}, match, {note:(match.note?match.note+'; ':'')+capNote});
        console.log('[buildPackage] '+JSON.stringify(np.name)+' -> '+best.name+' $'+best.price+' — '+capNote+' (said in the reply)');
      }
      if (nearNote && match.kind==='exact') match={kind:'closest',asked:np.name,note:nearNote};
      else if (nearNote && /isn't carried — \d+ x/.test(nearNote) && match.kind==='closest') match.note=nearNote+(match.note&&match.note.indexOf(nearNote)<0?'; '+match.note:'');
      // The request names two brands' words and the pick has only one of them ("Remy Cointreau" -> Remy Martin
      // 1738): the other word may be a product of its own. Real bug (Oct 1, DC): the note said "no cointreau in
      // stock" while Cointreau Orange Liqueur 750 mL was on the shelf. Search the missing brand words and
      // say what IS there instead of claiming it isn't.
      if (match.kind==='closest') {
        var bw=PM.brandWords(reqForFit), fB=PM.fit(reqForFit,best);
        var missB=fB.missing.filter(function(w){return bw.indexOf(w)>=0;});
        // A plain descriptor ("Extra", "Premier", "Light"...) is a version word, never a second brand: "Corona Extra 12
        // pack" with no Corona Extra at the store became 2 x Guinness Extra Stout singles (F-0326, Nov 26).
        var descB=missB.filter(function(w){return SPLIT_DESCRIPTOR.has(w);});
        if (descB.length) {
          console.log('[buildPackage] split request '+JSON.stringify(np.name)+': "'+descB.join(' ')+'" is a descriptor, not a brand — not searched on its own');
          missB=missB.filter(function(w){return !SPLIT_DESCRIPTOR.has(w);});
        }
        if (missB.length && bw.some(function(w){return fB.missing.indexOf(w)<0;})) {
          // ONE search for the missing brand words together ("cointreau", "juice force"), a hit must have all of them —
          // a word searched alone found unrelated rows ("juice" -> a juice mixer for Voodoo Ranger Juice Force).
          var wB=missB.join(' ');
          var hitB=(await doSearch(wB, catN)).filter(function(p){return !isMini(p)&&altSane(p)&&p.product_id!==best.product_id&&!PM.fit(wB,p).missing.length;});
          if (prefer750) hitB.sort(function(a,b){return (/\b750\s*ml\b/i.test(String(a.sizeStr||a.name))?0:1)-(/\b750\s*ml\b/i.test(String(b.sizeStr||b.name))?0:1);});
          console.log('[buildPackage] split request '+JSON.stringify(np.name)+': picked '+best.name+' lacks "'+wB+'" — '+(hitB.length?'"'+wB+'" IS in stock: '+hitB[0].name+' — said so':'"'+wB+'": none in stock'));
          // Two brands' words, each product has one: the LATER word names the product — a maker/parent comes first
          // ("Remy Cointreau" = Cointreau; "Moet Hennessy" = Hennessy). Real bug (Oct 1, Sean): Remy Martin 1738
          // 375 mL was put on the quote and Cointreau, what he meant, was only a "say if you meant that".
          var rw=PM.words(reqForFit), lastIx=function(ws){return Math.max.apply(null,ws.map(function(w){return rw.indexOf(w);}));};
          var hitFit=hitB.length?PM.fit(reqForFit,hitB[0]):null, bestHas=bw.filter(function(w){return fB.missing.indexOf(w)<0;});
          if (hitB.length && pq.hasExplicitQty && !altNote && hitFit.missing.length<=fB.missing.length && lastIx(missB)>lastIx(bestHas)) {
            // Compared on missing words only: the brand's own descriptor ("Orange Liqueur" on Cointreau) is not a
            // different drink here — the customer named that brand.
            var was=best;
            best=hitB[0];
            match={kind:'closest',asked:np.name,note:was.name+' ($'+Number(was.price).toFixed(2)+') is in stock too — say if you meant that'};
            console.log('[buildPackage] split request '+JSON.stringify(np.name)+': "'+wB+'" (the later word) names the product — picked '+best.name+' instead of '+was.name+' (kept in the note)');
          } else if (hitB.length) {
            var still=fB.missing.filter(function(w){return missB.indexOf(w)<0;});
            var inNote=hitB[0].name+' ($'+Number(hitB[0].price).toFixed(2)+') is in stock too — say if you meant that';
            match.note=match.note.replace(/no [^;]+ in stock/, (still.length?'no '+still.join(' ')+' in stock; ':'')+inNote);
            if (match.note.indexOf(inNote)<0) match.note=(match.note?match.note+'; ':'')+inNote;
          }
        }
      }
      packNote='';
      if (match.kind!=='exact') console.log('[buildPackage] NOT EXACT ('+match.kind+'): '+JSON.stringify(np.name)+' -> '+best.name+' — '+match.note);
      lineItems.push({label:np.name,style_label:np._styleLine?(np.label||undefined):undefined,name:best.name,qty:qty,price:best.price,size:best.sizeStr,url:best.url,product_id:best.product_id,upc:best.upc||"",establishmentId:best.establishmentId||"",category:catN,role:pq.mod?"modifier":undefined,match:match,customer_qty:pq.hasExplicitQty?true:undefined});
    }
    // Supply check for an event built from generic lines (no customer-stated quantities), as
    // menu_build does — the custom_list path logged nothing, so under-supply went unseen.
    if (guests>0 && !namedProducts.some(function(x,ix){return plannedQty[ix].hasExplicitQty;})) {
      categoryNeeds={wine:totalDrinks*(catShare.wine||0),beer:totalDrinks*(catShare.beer||0),spirits:totalDrinks*(catShare.spirits||0),full_bar:false,beer_pack:beerPackSize};
    }
    var durationLabel = hours > 0 ? (hours+"h") : (baseDpp+" drinks/person");
    summaryBits.push("CUSTOM | "+guests+" guests | "+durationLabel+" | "+(isQuoteMode?"QUOTE":"$"+totalBudget));
  } else if (isSplit) {
    // Customer-driven category percentages (e.g. "20% wine, 30% beer, 50% hard
    // seltzer") with optional per-category brand allowlists (e.g. red wine =
    // Cabernet or Pinot Noir only) and direct per-unit price targets/caps,
    // instead of a fixed total budget. category_splits keys: wine, beer,
    // hard_seltzer (or seltzer), spirits. category_brands keys: red, white,
    // beer, seltzer (or hard_seltzer), spirits — each an array of allowed
    // brand/varietal keywords; omit for "any product in that category".
    var categorySplits={};
    try { categorySplits=JSON.parse(iv.category_splits||"{}"); } catch(e){}
    var categoryBrands={};
    try { categoryBrands=JSON.parse(iv.category_brands||"{}"); } catch(e){}
    var splitSum=0;
    for (var ckKey in categorySplits) splitSum+=(parseFloat(categorySplits[ckKey])||0);
    if (splitSum<=0) return fail('category_splits required (e.g. {"wine":0.2,"beer":0.3,"hard_seltzer":0.5}) and must sum to a positive value for package_type=SPLIT');
    var normSplits={};
    for (var ckKey2 in categorySplits) normSplits[ckKey2]=(parseFloat(categorySplits[ckKey2])||0)/splitSum;

    // Critical: totalDrinks was declared as 0 at the top of buildPackage and
    // only ever assigned inside the OTHER branches (CUSTOM / standard) — must
    // set it here too before deriving per-category drink counts from it, or
    // every category silently computes against zero.
    totalDrinks=Math.round(guests*baseDpp);

    var wineTargetInput=parseFloat(iv.wine_price_target)||0;
    var beerMaxInput=parseFloat(iv.beer_max_price)||capBeerMax||0;
    var seltzerMaxInput=parseFloat(iv.seltzer_max_price)||beerMaxInput||0;

    var winePct=normSplits.wine||0;
    var beerPct=normSplits.beer||0;
    var seltzerPct=normSplits.hard_seltzer||normSplits.seltzer||0;
    var spiritPctS=normSplits.spirits||0;

    var planS=[];

    if (winePct>0) {
      var wineDrinksS=Math.round(totalDrinks*winePct);
      var wineBottlesS=Math.max(1,Math.ceil(wineDrinksS/5));
      var redRatioS=(categoryBrands.red_ratio!==undefined)?parseFloat(categoryBrands.red_ratio):0.5;
      var redBottlesS=Math.round(wineBottlesS*redRatioS);
      // "more white than red" from the customer's words (event-wishes.js) wins over any ratio the LLM sent (Oct 21 staging: a
      // wine-only event built as SPLIT came back 12 red / 9 white): red = floor(40%), white the rest; a red lean mirrors.
      var wineLeanS=/white/.test(String(iv.wine_lean||'').toLowerCase())?'white':(/red/.test(String(iv.wine_lean||'').toLowerCase())?'red':'');
      if (wineLeanS) { var minorS=Math.floor(wineBottlesS*0.4); redBottlesS=wineLeanS==='white'?minorS:wineBottlesS-minorS; console.log('[buildPackage] wine lean '+wineLeanS+' (split): '+redBottlesS+' red / '+(wineBottlesS-redBottlesS)+' white'); }
      var whiteBottlesS=wineBottlesS-redBottlesS;
      var redBrandsS=categoryBrands.red||[];
      var whiteBrandsS=categoryBrands.white||[];
      var wMinS=wineTargetInput?wineTargetInput*0.5:0;
      var wMaxS=wineTargetInput?wineTargetInput*1.5:999999;
      if (redBottlesS>0) planS.push({term:"Red Wine",slot:"red",qty:redBottlesS,target:wineTargetInput,min:wMinS,max:wMaxS,label:"Red Wine",cat:"wine",uniq:Math.max(1,redBrandsS.length||2),brands:redBrandsS});
      if (whiteBottlesS>0) planS.push({term:"White Wine",slot:"white",qty:whiteBottlesS,target:wineTargetInput,min:wMinS,max:wMaxS,label:"White Wine",cat:"wine",uniq:Math.max(1,whiteBrandsS.length||2),brands:whiteBrandsS});
    }

    if (beerPct>0) {
      var beerDrinksS=Math.round(totalDrinks*beerPct);
      var beerCasesS=Math.max(1,Math.ceil(beerDrinksS/beerPackSize));
      var beerBrandsS=categoryBrands.beer||[];
      planS.push({term:"Beer",slot:"beer",qty:beerCasesS,target:beerMaxInput||0,min:0,max:beerMaxInput||999999,label:"Beer",cat:"beer",uniq:Math.max(1,beerBrandsS.length||2),brands:beerBrandsS});
    }

    if (seltzerPct>0) {
      var seltzerDrinksS=Math.round(totalDrinks*seltzerPct);
      var seltzerCasesS=Math.max(1,Math.ceil(seltzerDrinksS/beerPackSize));
      var seltzerBrandsS=categoryBrands.seltzer||categoryBrands.hard_seltzer||[];
      planS.push({term:"Hard Seltzer",slot:"seltzer",qty:seltzerCasesS,target:seltzerMaxInput||0,min:0,max:seltzerMaxInput||999999,label:"Hard Seltzer",cat:"seltzer",uniq:Math.max(1,seltzerBrandsS.length||2),brands:seltzerBrandsS});
    }

    if (spiritPctS>0) {
      var spiritDrinksS=Math.round(totalDrinks*spiritPctS);
      var spiritBottlesS=Math.max(1,Math.ceil(spiritDrinksS/16));
      var spiritBrandsS=categoryBrands.spirits||[];
      planS.push({term:"Spirits",slot:"vodka",qty:spiritBottlesS,target:0,min:0,max:999999,label:"Spirits",cat:"spirits",uniq:Math.max(1,spiritBrandsS.length||2),brands:spiritBrandsS});
    }

    if (planS.length===0) return fail("category_splits produced no recognized categories — keys must be among wine/beer/hard_seltzer(or seltzer)/spirits");

    var brandSubstitutions=[];
    var resAllS=await Promise.all(planS.map(function(pl){ return doSearch(pl.term); }));
    for (var pIdxS=0;pIdxS<planS.length;pIdxS++) {
      var plS=planS[pIdxS];
      var picksS=pick(resAllS[pIdxS],plS.slot,plS.target,plS.min,plS.max,plS.qty,plS.uniq,plS.brands);
      if (picksS.length===0) {
        // Relax price caps first (same fallback pattern used in the standard
        // non-SPLIT path) but keep the brand filter.
        picksS=pick(resAllS[pIdxS],plS.slot,0,0,999999,plS.qty,plS.uniq,plS.brands);
      }
      if (picksS.length===0 && plS.brands && plS.brands.length>0) {
        // None of the customer's named brands are carried at this location —
        // fall back to any product in the category rather than silently
        // failing, but record it so the customer is told what was substituted
        // (never silently swap a named brand without saying so).
        picksS=pick(resAllS[pIdxS],plS.slot,0,0,999999,plS.qty,plS.uniq,null);
        if (picksS.length>0) {
          brandSubstitutions.push(plS.label+': none of your requested brands ('+plS.brands.join(', ')+') are available at this location — substituted '+picksS.map(function(pk){return pk.product.name;}).join(', ')+' instead');
        }
      }
      addLines(picksS,plS.label,plS.cat);
    }
    var durationLabelS = hours > 0 ? (hours+"h") : (baseDpp+" drinks/person");
    summaryBits.push("SPLIT | "+guests+" guests | "+durationLabelS+" | drinks "+totalDrinks);
  } else {
    var dpp2=baseDpp*mult;
    totalDrinks=Math.round(guests*dpp2);
    var splits={1:{spirits:1.00,wine:0.00,beer:0.00},2:{spirits:0.00,wine:0.00,beer:1.00},
      3:{spirits:0.00,wine:1.00,beer:0.00},4:{spirits:0.00,wine:0.50,beer:0.50},
      5:{spirits:0.40,wine:0.30,beer:0.30},6:{spirits:0.40,wine:0.60,beer:0.00},
      7:{spirits:0.40,wine:0.00,beer:0.60}};
    var split=splits[packageType]||splits[5];
    // The customer's answer to "what will your guests drink most?" (serving_mix, e.g.
    // {"wine":0.5,"beer":0.25,"spirits":0.25}) replaces the fixed row for this package's
    // categories — drinks, bottles and budget follow it. Categories the package doesn't
    // include stay at 0; the rest is renormalized. Before, a mixed event was always
    // spirits 40 / wine 30 / beer 30 whatever the crowd drinks.
    if (servingMix) {
      var mx={spirits:split.spirits>0?(parseFloat(servingMix.spirits)||0):0,wine:split.wine>0?(parseFloat(servingMix.wine)||0):0,beer:split.beer>0?(parseFloat(servingMix.beer)||0):0};
      var mxSum=mx.spirits+mx.wine+mx.beer;
      if (mxSum>0) {
        split={spirits:mx.spirits/mxSum,wine:mx.wine/mxSum,beer:mx.beer/mxSum};
        console.log("[buildPackage] serving mix from customer -> spirits "+Math.round(split.spirits*100)+"% / wine "+Math.round(split.wine*100)+"% / beer "+Math.round(split.beer*100)+"% (package "+packageType+")");
      } else console.log("[buildPackage] serving mix ignored (no overlap with package "+packageType+" categories): "+JSON.stringify(servingMix));
    }
    // "more beer than wine", "heavy on the spirits" (event-wishes.js mixBiasIn) when the customer gave no serving mix: the
    // named category weighs 1.6 vs 0.5 (pair) or 1.8 vs 0.7 (one category) — Voiceflow BuildPackage v2.7.17 (Oct 21).
    var mixBias=String(iv.mix_bias||'').toLowerCase().replace(/\s+/g,'');
    if (mixBias && !servingMix) {
      var wts={wine:1,beer:1,spirits:1}, mbp=mixBias.split('>');
      if (mbp.length===2&&wts[mbp[0]]!==undefined&&wts[mbp[1]]!==undefined) { wts[mbp[0]]=1.6; wts[mbp[1]]=0.5; }
      else if (wts[mbp[0]]!==undefined) { for (var wk in wts) wts[wk]=(wk===mbp[0])?1.8:0.7; }
      var nW=split.wine*wts.wine, nB=split.beer*wts.beer, nS=split.spirits*wts.spirits, nT=nW+nB+nS;
      if (nT>0) { split={wine:nW/nT,beer:nB/nT,spirits:nS/nT}; console.log('[buildPackage] mix bias '+mixBias+' -> spirits '+Math.round(split.spirits*100)+'% / wine '+Math.round(split.wine*100)+'% / beer '+Math.round(split.beer*100)+'%'); }
    }
    var spiritTypes2=["vodka","rum","bourbon","gin","tequila"];
    // The spirits the customer asked for (event-prefs.js spiritTypesIn: "bourbon and tequila bar", "no vodka"). Oct 7: never
    // passed, every rebuild was the five-spirit bar.
    var askedSpirits=(Array.isArray(iv.spirit_types)?iv.spirit_types:[]).filter(function(t){return spiritTypes2.indexOf(t)>=0;});
    if (askedSpirits.length) { spiritTypes2=askedSpirits; console.log('[buildPackage] spirits the customer asked for: '+spiritTypes2.join(', ')); }
    var spiritDrinks=Math.round(totalDrinks*split.spirits);
    var wineDrinks=Math.round(totalDrinks*split.wine);
    var beerDrinks=Math.round(totalDrinks*split.beer);
    var rawSB=split.spirits>0?Math.ceil(spiritDrinks/16):0;
    // How many spirit TYPES (DC, Oct 21 — same as Voiceflow BuildPackage v2.7.18): a small event gets fewer types so the
    // bottle count stays near the drinks it needs — under 60 target drinks 3 types, under 100 4, else the full bar of 5;
    // tequila, vodka, bourbon, gin, rum in that order. The money saved goes into better bottles (spiritTarget2 = spirit
    // budget / bottles). "Heavy on the spirits" with 20+ guests = all 5 types, 2 bottles each. The customer's own spirit
    // list (spirit_types) is never trimmed. Was: always the full bar of 5 (Sep 29).
    var spiritsHeavy=/^spirits(>|$)/.test(mixBias) && guests>=20;   // from the customer's words (no % split) — also when the serving mix carries it
    if (!askedSpirits.length && split.spirits>0) {
      // Nov 9 (DC: "I like the new change"): the number of types follows the SPIRIT drinks needed, not the whole event —
      // one bottle per type pours ~16, so a 15-guest even-mix bar (15 spirit drinks) got 3 bottles (~48 drinks) and showed
      // ~6 drinks per person; "4 a person" (60 target) added a 4th. Up to 16 spirit drinks 2 types, up to 48 3, up to 80 4,
      // else 5. Was by target drinks: under 60 3, under 100 4, else 5 (Oct 21, Voiceflow v2.7.18).
      var typeFloor=spiritsHeavy?5:(spiritDrinks<=16?2:(spiritDrinks<=48?3:(spiritDrinks<=80?4:5)));
      var nTypes=Math.min(5,Math.max(typeFloor,Math.min(5,rawSB)));
      if (nTypes<5) {
        var keepT=["tequila","vodka","bourbon","gin","rum"].slice(0,nTypes);
        spiritTypes2=spiritTypes2.filter(function(t){return keepT.indexOf(t)>=0;});
        console.log('[buildPackage] spirit types for '+spiritDrinks+' spirit drinks ('+totalDrinks+' target drinks): '+spiritTypes2.join(', ')+' ('+nTypes+' of 5)');
      }
    }
    var spiritBottles=split.spirits>0?Math.max(rawSB,spiritTypes2.length,spiritsHeavy?10:0):0;   // one bottle per spirit type at least
    if (spiritsHeavy && split.spirits>0) console.log('[buildPackage] heavy on the spirits: '+spiritBottles+' bottles across the 5 types');
    var wineBottles=split.wine>0?Math.ceil(wineDrinks/5):0;
    var beerCases=split.beer>0?Math.ceil(beerDrinks/beerPackSize):0;
    var redB=0,whiteB=0,sparkB=0;
    if (wineBottles>0) {
      // Rachel's default leans red (DC kept it, Oct 21). "More white than red" (event-wishes.js wineLeanIn) flips it:
      // package 5 = 50 white / 30 red / 20 sparkling; else red = floor(40%), white the rest (Voiceflow v2.7.16).
      var wineLean=/white/.test(String(iv.wine_lean||'').toLowerCase())?'white':(/red/.test(String(iv.wine_lean||'').toLowerCase())?'red':'');
      if (packageType===5){var mainC=Math.round(wineBottles*0.5),minorC=Math.round(wineBottles*0.3);redB=wineLean==='white'?minorC:mainC;whiteB=wineLean==='white'?mainC:minorC;sparkB=wineBottles-redB-whiteB;}
      else if (wineLean==='white'){redB=Math.floor(wineBottles*0.4);whiteB=wineBottles-redB;}
      else if (wineLean==='red'){whiteB=Math.floor(wineBottles*0.4);redB=wineBottles-whiteB;}
      else{redB=Math.round(wineBottles*0.6);whiteB=wineBottles-redB;}
      if (wineLean) console.log('[buildPackage] wine lean '+wineLean+': '+redB+' red / '+whiteB+' white'+(sparkB?' / '+sparkB+' sparkling':''));
      // Wine kinds the customer left out ("no sparkling, only red and white"; rachel/wine-coverage.js, Nov 18): their
      // bottles go to the kinds that stay, the same wine total.
      var noWT=Array.isArray(iv.no_wine_types)?iv.no_wine_types:[];
      if (noWT.length) {
        var keepR=noWT.indexOf('red')<0, keepW=noWT.indexOf('white')<0, keepS=noWT.indexOf('sparkling')<0;
        if (!keepS && sparkB) { if (keepR&&keepW){var toR=Math.round(sparkB*redB/Math.max(1,redB+whiteB));redB+=toR;whiteB+=sparkB-toR;} else if (keepR) redB+=sparkB; else if (keepW) whiteB+=sparkB; sparkB=0; }
        if (!keepR && redB && (keepW||keepS)) { if (keepW) whiteB+=redB; else sparkB+=redB; redB=0; }
        if (!keepW && whiteB && (keepR||keepS)) { if (keepR) redB+=whiteB; else sparkB+=whiteB; whiteB=0; }
        console.log('[buildPackage] wine kinds left out ('+noWT.join(', ')+'): '+redB+' red / '+whiteB+' white'+(sparkB?' / '+sparkB+' sparkling':''));
      }
    }
    var pb=productBudget||totalBudget;
    var spiritBudget=Math.round(pb*split.spirits*100)/100;
    var wineBudget=Math.round(pb*split.wine*100)/100;
    var beerBudget=Math.round(pb*split.beer*100)/100;
    var beerEst=beerCases*63;
    var surplus=Math.max(0,beerBudget-beerEst);
    if (surplus>50) {
      if (packageType===4) wineBudget+=surplus;
      else if (packageType===5){var wsh=servingMix&&(split.wine+split.spirits)>0?split.wine/(split.wine+split.spirits):0.6;wineBudget+=surplus*wsh;spiritBudget+=surplus*(1-wsh);}
      else if (packageType===7) spiritBudget+=surplus;
      beerBudget=beerEst;
    }
    var wineTarget=wineBottles?wineBudget/wineBottles:0;
    var spiritTarget2=spiritBottles?spiritBudget/spiritBottles:0;   // was /(ceil(bottles/5)*5): priced for bottles never bought
    var beerTarget=beerCases?beerBudget/beerCases:0;
    var wMin=capWineMin||wineTarget*0.6,wMax=capWineMax||wineTarget*1.4;
    var sMin=capSpiritMin||spiritTarget2*0.6,sMax=capSpiritMax||spiritTarget2*1.4;
    var bMin=capBeerMin||(beerTarget>80?0:beerTarget*0.6),bMax=capBeerMax||(beerTarget>80?999999:beerTarget*1.4);
    // EVENT CEILINGS (event-ceiling.js, DC Oct 7): a big budget per bottle never picks luxury bottles for a party — wine
    // under ~$80, spirits under $90 (sipping) / $50 (mixed with the customer's mixers). The customer's own caps win.
    {
      var EC=require('./event-ceiling.js'), mixedEv=!!iv.mixed_drinks;
      var wC=EC.eventCeiling('wine','Red Wine',mixedEv), sC=EC.eventCeiling('spirits','Vodka',mixedEv);
      if (!capWineMax && !wineTargetInput && wineTarget>wC*0.75) { console.log('[buildPackage] event ceiling: wine target $'+wineTarget.toFixed(2)+' -> $'+(wC*0.75).toFixed(2)+' (max $'+wC+' a bottle)'); wineTarget=wC*0.75; wMin=wineTarget*0.6; wMax=wC; }
      if (!capSpiritMax && spiritTarget2>sC*0.75) { console.log('[buildPackage] event ceiling: spirit target $'+spiritTarget2.toFixed(2)+' -> $'+(sC*0.75).toFixed(2)+' (max $'+sC+' a bottle, '+(mixedEv?'mixed drinks':'sipping')+')'); spiritTarget2=sC*0.75; sMin=spiritTarget2*0.5; sMax=sC; }
    }
    if (isQuoteMode&&!hasPriceCaps){wMin=0;wMax=999999;sMin=0;sMax=999999;bMin=0;bMax=999999;}
    if (isQuoteMode&&hasPriceCaps){
      wMin=capWineMin||0;wMax=capWineMax||999999;wineTarget=capWineMax||0;
      sMin=capSpiritMin||0;sMax=capSpiritMax||999999;spiritTarget2=capSpiritMax||0;
      bMin=capBeerMin||0;bMax=capBeerMax||999999;beerTarget=capBeerMax||0;
    }
    var hasCocktails=cocktailIngredients.length>0;
    var plan=[];
    if (wineBottles>0) {
      if (redB>0) plan.push({term:"Red Wine",slot:"red",qty:redB,target:wineTarget,min:wMin,max:wMax,label:"Red Wine",cat:"wine",uniq:2});
      if (whiteB>0) plan.push({term:"White Wine",slot:"white",qty:whiteB,target:wineTarget,min:wMin,max:wMax,label:"White Wine",cat:"wine",uniq:2});
      if (sparkB>0) plan.push({term:"Sparkling Wine",slot:"sparkling",qty:sparkB,target:wineTarget,min:wMin,max:wMax,label:"Sparkling Wine",cat:"wine",uniq:2});
    }
    if (beerCases>0) {
      // Seltzer asked for: the beer drinks are SHARED with it (half each), never added on top (Nov 25, DC on Slack: "Happy Hour
      // with Beer/Seltzers" — the slot was never built; when it was, it added 50% more cans than the event needed).
      var seltzerBrandsP=(categoryBrands&&(categoryBrands.seltzer||categoryBrands.hard_seltzer||categoryBrands.rtd))||[];
      var beerQ=hardSeltzer?Math.max(1,Math.ceil(beerCases/2)):beerCases, seltzerQ=hardSeltzer?Math.max(1,beerCases-beerQ):0;
      plan.push({term:"Beer",slot:"beer",qty:beerQ,target:beerTarget,min:bMin,max:bMax,label:"Beer",cat:"beer",uniq:2});
      if (hardSeltzer) { plan.push({term:"Hard Seltzer",slot:"seltzer",qty:seltzerQ,target:beerTarget,min:0,max:999999,label:"Hard Seltzer",cat:"beer",uniq:2,brands:seltzerBrandsP}); console.log('[buildPackage] hard seltzer asked for: beer '+beerQ+' + seltzer '+seltzerQ+' of '+beerCases+' beer-share unit(s)'); }
      if (naBeer) plan.push({term:"Non Alcoholic Beer",slot:"nabeer",qty:Math.max(1,Math.round(beerCases/2)),target:beerTarget,min:0,max:999999,label:"Non-Alcoholic Beer",cat:"beer",uniq:2});
    }
    // Servings each category must supply — checked against the FINAL package (after the
    // shopping agent's budget upgrades) by supplyCheck(). Cocktail spirits are not checked.
    categoryNeeds={wine:wineDrinks,beer:beerDrinks,spirits:hasCocktails?0:spiritDrinks,full_bar:spiritBottles>rawSB,beer_pack:beerPackSize,spirit_min_qty:spiritsHeavy?2:1};
    if (spiritBottles>0&&!hasCocktails) {
      if (rawSB < spiritBottles && (askedSpirits.length || spiritTypes2.length===5)) {
        // A statement, never an offer to trim: DC (Sep 29) — the goal is to spend the customer's whole budget, and
        // "want me to trim it?" was also a second question after the mixers upsell.
        fullBarNote = askedSpirits.length ? 'This includes one bottle each of ' + (spiritTypes2.length>1 ? spiritTypes2.slice(0,-1).join(', ') + ' and ' + spiritTypes2[spiritTypes2.length-1] : spiritTypes2[0]) + ', as asked.'
          : 'This includes a full bar — one bottle each of vodka, rum, bourbon, gin and tequila — so every guest\'s spirit is covered.';
        console.log('[buildPackage] full-bar minimum: ' + spiritBottles + ' spirit bottles for ~' + spiritDrinks + ' spirit drinks (needs ' + rawSB + ') — customer told it is a full bar (no trim offer)');
      }
      // Spread the exact bottle count across the types (13 -> 3,3,3,2,2). Real bug (found by the
      // supply check): every type got ceil(bottles/5), so 13 needed became 15 bought.
      var perTypeBase=Math.floor(spiritBottles/spiritTypes2.length), perTypeExtra=spiritBottles%spiritTypes2.length;
      for (var st=0;st<spiritTypes2.length;st++) {
        var nm=spiritTypes2[st];
        var qtyType=Math.max(1,perTypeBase+(st<perTypeExtra?1:0));
        plan.push({term:nm.charAt(0).toUpperCase()+nm.slice(1),slot:nm,qty:qtyType,target:spiritTarget2,min:sMin,max:sMax,label:nm.charAt(0).toUpperCase()+nm.slice(1),cat:"spirits",uniq:1});
      }
    }
    if (hasCocktails) {
      var cocktailDrinks=spiritBottles>0?spiritDrinks:Math.round(totalDrinks*0.3);
      for (var c=0;c<cocktailIngredients.length;c++) {
        var ing=cocktailIngredients[c];
        var role=(ing.role||"mixer").toLowerCase();
        var q=role==="base"?Math.max(1,Math.ceil(cocktailDrinks*2/25)):role==="secondary"?Math.max(1,Math.ceil(cocktailDrinks*1/25)):Math.max(1,Math.ceil(cocktailDrinks/20));
        plan.push({term:ing.search,slot:"mixer",qty:q,target:role==="base"?spiritTarget2:0,min:role==="base"?sMin:0,max:role==="base"?sMax:999999,label:ing.search,cat:role==="mixer"?"mixers":"spirits",uniq:1});
      }
    }
    if (plan.length===0) return fail("Nothing to search");
    var resAll=await Promise.all(plan.map(function(pl){return doSearch(pl.term, pl.cat==="mixers"?"mixer":undefined);}));
    for (var mgS=0; mgS<plan.length; mgS++) if (plan[mgS].cat==="mixers") resAll[mgS]=require('./mixer-guard.js').guardMixerRows(plan[mgS].term, resAll[mgS]);
    // The tequila slot and a cocktail's tequila base are Mi Campo when the store carries it (mi-campo.js; DC standing rule):
    // below the derived price floor too — only the customer's own spirit caps can rule it out.
    var mcStd=null;
    for (var mcS=0; mcS<plan.length; mcS++) {
      var plM=plan[mcS];
      if (plM.cat!=="spirits" || !(plM.slot==="tequila" || require('./mi-campo.js').isGenericTequila(plM.term))) continue;
      if (mcStd===null) mcStd=require('./mi-campo.js').bestMiCampo(await rawSearch('Mi Campo'),{min:capSpiritMin,max:capSpiritMax})||false;
      if (mcStd) { plM.miCampo=mcStd; console.log('[buildPackage] Mi Campo for the '+plM.label+' slot: '+mcStd.name+' $'+mcStd.price); }
      else console.log('[buildPackage] Mi Campo for the '+plM.label+' slot: not carried here'+(capSpiritMin||capSpiritMax?' (within the customer\'s caps)':'')+' — usual tequila pick');
    }
    // The brand the customer chose for a spirit type ("use high west for bourbon"; rachel/spirit-brands.js, F-0288): that
    // slot takes the brand's bottles when the store carries them (the size / flavour filters below still apply); else the
    // usual pick, logged. A rebuild had put Woodford Reserve back after the customer chose High West.
    var spBrands=(iv.spirit_brands&&typeof iv.spirit_brands==='object')?iv.spirit_brands:{};
    for (var sbI=0; sbI<plan.length; sbI++) {
      var plB=plan[sbI], brB=plB.cat==="spirits"&&plB.slot!=="mixer"&&!plB.miCampo?spBrands[plB.slot]:'';
      if (!brB) continue;
      var nzSB=function(x){return String(x||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9 ]/g,'');};
      var brWords=nzSB(brB).split(/\s+/).filter(Boolean);
      var brRows=[].concat(await rawSearch(brB+' '+plB.slot)||[], await rawSearch(brB)||[]), brSeen={};
      brRows=brRows.filter(function(p){ var k=p.product_id||p.name; if (brSeen[k]) return false; brSeen[k]=1; var n=nzSB(p.name); return brWords.every(function(w){return n.split(' ').indexOf(w)>=0;}) && (SPIRIT_KW[plB.slot]?classifyOk(plB.slot,p):!isMini(p)); });
      if (brRows.length) { resAll[sbI]=brRows; console.log('[spirit-brands] '+plB.slot+' slot: '+brB+' as the customer chose — '+brRows.slice(0,3).map(function(p){return p.name;}).join(' | ')); }
      else console.log('[spirit-brands] '+plB.slot+' slot: '+brB+' NOT CARRIED here — usual '+plB.slot+' pick');
    }
    // The beer the customer asked for (event-prefs.js beerStyleIn: "beer (Oktoberfest selections)", "German beers"): the
    // style's own words first, then its family (Oktoberfest -> German brands), each hit must carry the word in its name.
    // None here -> the usual beer, and the customer is told plainly (beer_note). Oct 7: never passed — Stella + Goose Island.
    if (iv.beer_style&&Array.isArray(iv.beer_style.terms)) {
      var bIdx=-1; for (var bi0=0;bi0<plan.length;bi0++) if (plan[bi0].slot==="beer") { bIdx=bi0; break; }
      if (bIdx>=0) {
        var nzB=function(x){return String(x||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9 ]/g,'');};
        var styleHits=async function(terms){
          var rs=await Promise.all(terms.map(function(t){return doSearch(t);})), seen={}, out=[];
          rs.forEach(function(r,ti){ (r||[]).forEach(function(p){ var k=p.product_id||p.name;
            if (!seen[k]&&nzB(p.name).indexOf(nzB(terms[ti]))>=0&&classifyOk('beer',p)&&!CIDER_RE.test(p.name||'')) { seen[k]=1; out.push(p); } }); });
          return out;
        };
        var bst=iv.beer_style, bHits=await styleHits(bst.terms), bUsed=bst.label;
        if (!bHits.length&&bst.then) { bHits=await styleHits(bst.then.terms); bUsed=bst.then.label; }
        if (bHits.length) {
          resAll[bIdx]=bHits;
          if (bUsed!==bst.label) beerNote='This store has no '+bst.label+' beers right now, so I picked '+bUsed+' beers instead.';
          console.log('[buildPackage] beer style '+bst.label+': '+bHits.length+' '+bUsed+' beer(s) — '+bHits.slice(0,4).map(function(p){return p.name;}).join(' | '));
        } else {
          beerNote='This store has no '+bst.label+' beers right now, so the beer is a popular pick instead.';
          console.log('[buildPackage] beer style '+bst.label+': NOT CARRIED here'+(bst.then?' (nor '+bst.then.label+')':'')+' — usual beer picks');
        }
      }
    }
    for (var pIdx=0;pIdx<plan.length;pIdx++) {
      var pl=plan[pIdx];
      // "Beer" is beer: a cider is not picked for it while beer is in stock (Oct 4, claude.ai connector: a third of a
      // beer + wine event's "beer" was Stella Artois Cider).
      if (pl.slot==="beer") {
        var noCider=(resAll[pIdx]||[]).filter(function(p){return !CIDER_RE.test(p.name||'');});
        if (noCider.length && noCider.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] beer slot: '+((resAll[pIdx]||[]).length-noCider.length)+' cider(s) left out — beer was asked for'); resAll[pIdx]=noCider; }
        var BSk=require('./beer-styles.js'), malt=(resAll[pIdx]||[]).filter(function(p){return BSk.isMaltDrink(p);});
        if (malt.length && malt.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] beer slot: '+malt.length+' flavoured malt drink(s) left out — not beer: '+malt.slice(0,4).map(function(p){return p.name;}).join(' | ')); resAll[pIdx]=(resAll[pIdx]||[]).filter(function(p){return malt.indexOf(p)<0;}); }
        // An event's beer is the store's 12 / 18 / 24 / 30-packs: never a gift set ("Duvel ... Gift Pack with Glass"), and a 4-pack
        // of Belgian ale only when no 12+ pack is carried (Dec 3 staging, Foodie For All: Chimay Première 4-pack $38.49, then the
        // budget fit went to the Duvel gift pack, 9 of them for 70 guests).
        var gift=(resAll[pIdx]||[]).filter(function(p){return /\bgift\b|\bwith (?:a )?glass(?:es)?\b|\bsampler\b/i.test(p.name||'');});
        if (gift.length && gift.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] beer slot: '+gift.length+' gift set(s) left out: '+gift.slice(0,3).map(function(p){return p.name;}).join(' | ')); resAll[pIdx]=(resAll[pIdx]||[]).filter(function(p){return gift.indexOf(p)<0;}); }
        if (totalDrinks>0) { var packN=function(p){ var m=(String(p.name||'')+' '+String(p.sizeStr||p.size||'')).match(/(\d+)\s*x\s*\d/i); return m?+m[1]:1; };
          var big=(resAll[pIdx]||[]).filter(function(p){return packN(p)>=12;});
          if (big.length>=2 && big.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] beer slot: event beer from 12+ packs — '+((resAll[pIdx]||[]).length-big.length)+' smaller pack(s) / single(s) left out'); resAll[pIdx]=big; } }
      }
      if (minBottleMl>0 && (pl.cat==="wine"||pl.cat==="spirits") && pl.slot!=="mixer" && !pl.miCampo) {
        var bigEnough=(resAll[pIdx]||[]).filter(function(p){ var ml=bottleMlOf(p.name)||bottleMlOf(p.sizeStr); return !ml || ml>=minBottleMl-10; });
        if (bigEnough.length<(resAll[pIdx]||[]).length) console.log('[buildPackage] '+pl.slot+' slot: '+((resAll[pIdx]||[]).length-bigEnough.length)+' bottle(s) under '+minBottleMl+' mL left out — the customer asked for '+minBottleMl+' mL or larger'+(bigEnough.length?'':' (none left — slot unavailable)'));
        resAll[pIdx]=bigEnough;
      }
      // 750 mL is the DEFAULT bottle for wine and spirits unless the customer stated a size (DC, Dec 1: "always the default should
      // be 750 ML bottles for wine and spirits unless stated otherwise"); a stated exact size / "750 or larger" rules instead.
      // 750 mL is the DEFAULT bottle for wine and spirits unless the customer stated a size (DC, Dec 1: "always the default should
      // be 750 ML bottles for wine and spirits unless stated otherwise"); a stated exact size / "750 or larger" rules instead.
      var slotMl=exactBottleMl>0?exactBottleMl:(minBottleMl>0?0:750), slotMlDefault=!(exactBottleMl>0);
      if (slotMl>0 && (pl.cat==="wine"||pl.cat==="spirits") && pl.slot!=="mixer") {
        var exactSz=(resAll[pIdx]||[]).filter(function(p){ var ml=bottleMlOf(p.name)||bottleMlOf(p.sizeStr); return ml && Math.abs(ml-slotMl)<=slotMl*0.05; });
        if (exactSz.length && exactSz.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] '+pl.slot+' slot: only '+slotMl+' mL bottles, '+(slotMlDefault?'the default (no size stated)':'as the customer asked')+' ('+((resAll[pIdx]||[]).length-exactSz.length)+' other size(s) left out)'); resAll[pIdx]=exactSz; }
        else if (!exactSz.length) console.log('[buildPackage] '+pl.slot+' slot: no '+slotMl+' mL bottle here — other sizes kept');
      }
      // One bottle of a spirit type that needs fewer than a 750 mL's 16 drinks is a 750 mL (or 1 L), not a 1.75 L (Nov 9:
      // Skyy 1.75 L, ~37 drinks, for a 15-guest bar's ~5 vodka drinks).
      if (pl.cat==="spirits" && pl.slot!=="mixer" && !pl.miCampo && pl.qty===1 && typeof spiritDrinks!=="undefined" && spiritTypes2.length && spiritDrinks/spiritTypes2.length<=16) {
        var stdS=(resAll[pIdx]||[]).filter(function(p){ var ml=bottleMlOf(p.name)||bottleMlOf(p.sizeStr); return ml && ml<=1000; });
        if (stdS.length && stdS.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] '+pl.slot+' slot: one bottle covers ~'+Math.round(spiritDrinks/spiritTypes2.length)+' drinks — '+((resAll[pIdx]||[]).length-stdS.length)+' bottle(s) over 1 L left out'); resAll[pIdx]=stdS; }
      }
      // A spirit-type slot ("Vodka") is the classic, never a flavour (Oct 7: Absolut Mandrin for a mixed-drinks party).
      if (pl.cat==="spirits"&&pl.slot!=="mixer") {
        var FLAVE=/\b(coconut|vanilla|citrus|citron|mandrin|mandarin|peach|mango|pineapple|berry|raspberry|strawberry|cherry|apple|pear|poire|apricot|melon|banana|pomegranate|elderflower|hibiscus|lavender|lemon|lime|orange|grapefruit|watermelon|cucumber|pepper|jalape[nñ]o|spicy|honey|cinnamon|chocolate|espresso|coffee|caramel|salted|whipped|cake|flavou?red|infused)\b/i;
        var plainE=(resAll[pIdx]||[]).filter(function(p){return !FLAVE.test(p.name||'');});
        if (plainE.length && plainE.length<(resAll[pIdx]||[]).length) { console.log('[buildPackage] '+pl.slot+' slot: '+((resAll[pIdx]||[]).length-plainE.length)+' flavoured bottle(s) left out'); resAll[pIdx]=plainE; }
      }
      var picks=pl.miCampo?[{product:pl.miCampo,qty:pl.qty}]:pick(resAll[pIdx],pl.slot,pl.target,pl.min,pl.max,pl.qty,pl.uniq);
      if (picks.length===0&&pl.slot!=="mixer"&&!(pl.cat==="wine"&&capWineMax)&&!(pl.cat==="beer"&&capBeerMax)&&!(pl.cat==="spirits"&&capSpiritMax)) {
        // Nothing in the target range: the closest price wins — still under the event ceiling when one fits (event-ceiling.js).
        var ceilF=(pl.cat==="wine"||pl.cat==="spirits")?pl.max:0;
        if (ceilF&&ceilF<999999) picks=pick(resAll[pIdx],pl.slot,0,0,ceilF,pl.qty,pl.uniq);
        if (picks.length===0) picks=pick(resAll[pIdx],pl.slot,0,0,999999,pl.qty,pl.uniq);
      }
      addLines(picks,pl.label,pl.cat,pl.slot==="beer"&&!hardSeltzer&&!naBeer?beerDrinks:0);
    }
    var durationLabel2 = hours > 0 ? (hours+"h") : (baseDpp+" drinks/person");
    summaryBits.push("Package "+packageType+" | "+guests+" guests | "+durationLabel2+" | "+(isQuoteMode?"QUOTE":"$"+totalBudget)+" | drinks "+totalDrinks);
  }

  if (lineItems.length===0) return fail("No products available at "+kitchenLocation);

  function productTotal() {
    var t=0;
    for (var i=0;i<lineItems.length;i++) t+=lineItems[i].qty*lineItems[i].price;
    return Math.round(t*100)/100;
  }
  if (!isQuoteMode) {
    // QUANTITY-FIRST budget fit (business rule: quantity always wins, price tier
    // flexes). This was the real cause of a 150-guest event getting 14 wine bottles:
    // the calculator correctly sized 35+35, then this loop repeatedly decremented the
    // line with the largest subtotal (the ~$55 Prisoner) to fit budget — fewer bottles
    // of pricier wine, the opposite of what an event needs. Now: when over budget,
    // first DOWNGRADE the highest-subtotal item to a cheaper product (quantity kept);
    // only decrement quantity as a last resort once no cheaper product exists.
    var downgraded={};
    var guard=0;
    // The customer's own lines are never fitted to the budget (Dec 8, Sean's email "Alcohol Request": "Woodford Reserve
    // Bourbon 3 x 1L" ... with a $500-650 budget was quoted at 1x Woodford, 1x LALO, 2x Ketel One, 2x Bulleit — the last-resort
    // trim cut the counts he gave, silently). A count the customer gave is never trimmed; a product they named is never
    // downgraded to another one. Over budget at their quantities: kept, and the reply says by how much (over_budget_note).
    var custQty=function(li){ return !!li.customer_qty; };
    var custNamed=function(li){ if (li.customer_qty && li.match && li.match.kind==='exact') return true; try { return !!(li.label && li.match && require('./search-match.js').keyOf(String(li.label)).length); } catch (e) { return false; } };
    for (var ip=0;ip<lineItems.length;ip++) if (custNamed(lineItems[ip])) downgraded[ip]=true;
    while (productTotal()>productBudget&&guard<50) {
      guard++;
      // Iterate: each pass re-derives ceilings from the now-cheaper basket, so the tier
      // converges on one that actually fits. An item is only marked exhausted (skipped)
      // when a search finds no cheaper same-type product, not after a single attempt.
      var idx=-1,best2=0;
      for (var i2=0;i2<lineItems.length;i2++) {
        var sub=lineItems[i2].qty*lineItems[i2].price;
        if (!downgraded[i2]&&sub>best2&&!/\bmi[ -]?campo\b/i.test(lineItems[i2].name||'')){best2=sub;idx=i2;}   // Mi Campo is never downgraded away (mi-campo.js)
      }
      if (idx>=0) {
        var li=lineItems[idx];
        var cheaperFound=false;
        try {
          // Search by the ORIGINAL label (e.g. "White Wine", "Corona Beer"), not the
          // matched product's name — the product name pulls in cross-category matches
          // (a white wine "downgraded" to Champagne; bitters to an amaro). And prefer
          // the CHEAPEST same-type product, not the next-cheapest: a $55->$50 step is a
          // useless downgrade that just falls through to a quantity trim anyway.
          var term=li.label||li.name;
          // This item's fair per-unit price ceiling (its share of the product budget). Computed
          // BEFORE the prior-pick check, which compares against it. Real bug (found by eslint
          // no-use-before-define): it was assigned further down, so the check read undefined on
          // the first item and the PREVIOUS item's ceiling on every later one.
          var grandTot=0;
          for (var oi=0;oi<lineItems.length;oi++) grandTot+=lineItems[oi].qty*lineItems[oi].price;
          var mySub=li.qty*li.price;
          var myBudget=grandTot>0?productBudget*(mySub/grandTot):0;
          var maxUnit=li.qty>0?myBudget/li.qty:0;
          // Prefer the previously-selected product for this slot if it fits the ceiling.
          var priorPick=priorByLabel[String(li.label||'').toLowerCase()];
          // Don't restore a prior pick that violates the 750 mL preference (wine/spirits,
          // no stated size) — otherwise a stale 1 L saved before the size rule existed
          // keeps getting resurrected across rebuilds.
          var priorSizeOk=true;
          if (priorPick&&(li.category==="wine"||li.category==="spirits")&&!/\d+(\.\d+)?\s*(mL|ML|L|oz|OZ)\b/i.test(li.label||'')) {
            priorSizeOk=/\b750\s*ml\b/i.test(String(priorPick.size||priorPick.name||''));
          }
          if (priorPick&&priorSizeOk&&priorPick.price>0&&priorPick.price<li.price&&priorPick.price<=maxUnit&&priorPick.name!==li.name) {
            console.log('[buildPackage] QUANTITY-FIRST budget fit: keeping prior selection',priorPick.name,'$'+priorPick.price,'for slot',li.label,'(qty kept:',li.qty+')');
            li.name=priorPick.name;li.price=priorPick.price;li.size=priorPick.size||li.size;li.url=priorPick.url||li.url;
            li.product_id=priorPick.product_id||li.product_id;li.upc=priorPick.upc||li.upc;li.establishmentId=priorPick.establishmentId||li.establishmentId;
            cheaperFound=true;
            continue;
          }
          var cands=await doSearch(term, li.category);
          // Option C: target a price tier. Compute the max unit price at which this
          // item's FULL quantity still fits within the budget (budget minus everything
          // else already in the basket), then pick the most expensive same-type product
          // at or below that ceiling. Single pass, spends the budget, no oscillation.
          // Fair ceiling: budget share for this item = its fraction of the current total
          // spend, applied to productBudget. Computing "budget minus everything else at
          // current prices" goes negative when the whole basket is over budget (nothing
          // qualifies, so it silently fell through to quantity trims). Proportional
          // allocation gives every item an achievable price tier in a single pass.
          // (ceiling computed above, before the prior-pick check)
          // Wine color guard: "Red Wine" must not resolve to a rosé/white and vice versa.
          var lbl=String(li.label||'').toLowerCase();
          var wantRed=lbl.indexOf('red')>=0, wantWhite=lbl.indexOf('white')>=0;
          function isSparkling(n){n=String(n||'').toLowerCase();return /champagne|prosecco|sparkling|brut|cava|cremant|spumante/.test(n);}
          // Wine-adjacent products that must NEVER fill a red or white table-wine slot.
          // Real bug: "Gekkeikan Sake" (rice wine) landed in the WHITE wine slot — it
          // matched no red marker, so the white slot's negative-only check let it through.
          function isNotTableWine(n){n=String(n||'').toLowerCase();return /\bsake\b|\bsaki\b|\bport\b|sherry|madeira|marsala|vermouth|cooking wine|\bmead\b|soju|plum wine|ice wine|dessert wine|concord|manischewitz|kedem|sangria|wine cooler/.test(n);}
          // Rosé is its OWN category — it fills neither a red nor a white slot. Real bug:
          // "Beringer White Zinfandel" (a rosé) passed as "white" because rosé and white
          // were lumped together for the red-slot exclusion.
          function isRose(n){n=String(n||'').toLowerCase();return /ros[eé]|white zinfand|blush/.test(n);}
          function isWhite(n){n=String(n||'').toLowerCase();return !isRose(n)&&/\bwhite\b|blanc|chardonnay|pinot grigio|pinot gris|riesling|moscato|sauvignon|albari|vermentino|gruner|viognier|semillon|chenin|torrontes|verdejo|gavi|soave|muscadet|falanghina|garganega/.test(n);}
          function isRoseOrWhite(n){return isRose(n)||isWhite(n);}
          function isRed(n){n=String(n||'').toLowerCase();return /\bred\b|cabernet|merlot|pinot noir|malbec|syrah|shiraz|nebbiolo|sangiovese|tempranillo|zinfandel(?! white)|red blend/.test(n);}
          // Normalize a size string to a comparable key: "24x12 Oz Bottle" -> "24x12", "750 ML" -> "750ml".
          function sizeKey(s){s=String(s||'').toLowerCase().replace(/\s+/g,'');var m=s.match(/(\d+)x(\d+)/);if(m)return m[1]+'x'+m[2];m=s.match(/(\d+(?:\.\d+)?)(ml|l)/);return m?(m[1]+m[2]):s;}
          var liKey=sizeKey(li.size);
          var cheaper=(cands||[]).filter(function(p){
              if(!(p.price>0&&p.price<li.price&&p.price<=maxUnit)) return false;
              // Same size/pack REQUIRED for a downgrade — a 6-pack is not a cheaper 24-pack,
              // and a 375ml is not a cheaper 750ml. Different size = different product.
              if(liKey&&sizeKey(p.sizeStr)!==liKey) return false;
              // A spirit line stays its spirit: Oct 7 "Bourbon" was downgraded to Evan Williams Egg Nog.
              var slotS=String(li.label||'').toLowerCase();
              if(li.category==='spirits'&&SPIRIT_KW[slotS]&&!classifyOk(slotS,p)) return false;
              if(li.category==='beer'&&String(li.label||'').toLowerCase()==='beer'&&!classifyOk('beer',p)) return false;
              // A beer STYLE line keeps its style word ("Oktoberfest beer" -> Budweiser, then an IPA; Nov 27, event-spirit-types)
              if(/beer/i.test(String(li.category||''))){var styleW=String(li.style_label||(li.label&&!/^beers?$/i.test(li.label)?li.label:'')).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').split(/[^a-z]+/).filter(function(w){return w.length>2&&!/^(beer|beers|ale|ales|the|and|any|some|cans?|bottles?|pack|case)$/.test(w);});
                if(styleW.length){var pn=String(p.name||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');if(!styleW.some(function(w){return pn.indexOf(w)>=0;})) return false;}}
              if(li.category==='wine'){
                // Never a sake/port/sherry/vermouth etc. in a table-wine slot.
                if(isNotTableWine(p.name)) return false;
                // No rosé unless the customer asked for rosé — applies to EVERY wine slot,
                // including sparkling (real bug: "Prosecco" kept resolving to Prosecco Rosé).
                var wantRoseSlot=/ros[eé]|blush/.test(lbl);
                if(!wantRoseSlot&&isRose(p.name)) return false;
                // Still vs sparkling must match; red/white must match the requested color.
                if(isSparkling(p.name)!==isSparkling(li.name)) return false;
                if(wantRed&&(isRoseOrWhite(p.name)||isSparkling(p.name))) return false;
                // A white slot needs a POSITIVE white match — not rosé, not merely "not red".
                if(wantWhite&&(isRed(p.name)||isSparkling(p.name)||isRose(p.name)||!isWhite(p.name))) return false;
              }
              return true;})
            .sort(function(a,b){return b.price-a.price;}); // most expensive under the ceiling first
          if (cheaper.length>0) {
            var c=cheaper[0];
            console.log('[buildPackage] QUANTITY-FIRST budget fit: downgrade',li.name,'$'+li.price,'->',c.name,'$'+c.price,'(qty kept:',li.qty+')');
            li.name=c.name;li.price=c.price;li.size=c.sizeStr||li.size;li.url=c.url||li.url;
            li.product_id=c.product_id||li.product_id;li.upc=c.upc||li.upc;li.establishmentId=c.establishmentId||li.establishmentId;
            cheaperFound=true;
          }
        } catch(e) {}
        if (cheaperFound) continue;
        downgraded[idx]=true; // no cheaper same-type product exists — exhausted
        continue;
      }
      // Last resort: no un-downgraded item had a cheaper alternative — decrement qty
      var idxQ=-1,bestQ=0;
      for (var i3=0;i3<lineItems.length;i3++) {
        var subQ=lineItems[i3].qty*lineItems[i3].price;
        if (lineItems[i3].qty>1&&subQ>bestQ&&!custQty(lineItems[i3])){bestQ=subQ;idxQ=i3;}
      }
      if (idxQ<0) { var keptL=lineItems.filter(function(l){return custQty(l)||custNamed(l);}); if (keptL.length) console.log('[buildPackage] QUANTITY-FIRST over budget at the customer\'s own lines — kept, never trimmed / downgraded: '+keptL.map(function(l){return l.qty+'x '+l.name;}).join('; ')+' | product total $'+productTotal()+' vs product budget $'+productBudget); break; }
      console.log('[buildPackage] QUANTITY-FIRST last-resort qty trim',lineItems[idxQ].name,lineItems[idxQ].qty,'->',lineItems[idxQ].qty-1);
      lineItems[idxQ].qty-=1;
    }
  }

  // The budget fit can turn two lines into the same product (Oct 7: two Barefoot Sauvignon Blanc lines both became Gato
  // Negro -> "6 x Gato Negro" twice). One product = one line, quantities added.
  for (var mi=lineItems.length-1; mi>0; mi--) {
    for (var mj=0; mj<mi; mj++) {
      var A=lineItems[mj], B=lineItems[mi];
      if (String(A.name).trim().toLowerCase()===String(B.name).trim().toLowerCase() && String(A.size||'')===String(B.size||'') && A.price===B.price) {
        console.log('[buildPackage] same product on two lines merged: '+A.name+' '+A.qty+' + '+B.qty);
        A.qty+=B.qty; lineItems.splice(mi,1); break;
      }
    }
  }

  // Trim whole units nobody needs. Rounding a large bottle up (a 1.75 L vodka covers ~37 drinks)
  // already covers part of the category, but the other lines kept their full counts — the
  // supply check caught 245 spirit servings for 200 needed. Drop a unit from the line with the
  // most servings per unit while the category stays >= 100% of its need. Lines at qty 1 are
  // never touched (one bottle per spirit type is the full bar DC chose to keep).
  if (categoryNeeds) {
    var mlT = function(t){ var m=String(t||'').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|cl)\b/); return m ? (m[2]==='l' ? +m[1]*1000 : m[2]==='cl' ? +m[1]*10 : +m[1]) : 750; };
    ['wine','spirits'].forEach(function(cat){
      var need=+categoryNeeds[cat]||0; if (need<=0) return;
      var per=cat==='wine'?150:46.875;
      var lines=lineItems.filter(function(li){ return li.category===cat && li.role!=='modifier'; });
      var sup=function(){ return lines.reduce(function(a,li){ return a+li.qty*mlT(li.name+' '+(li.size||''))/per; },0); };
      for (var guard=0; guard<200; guard++) {
        var minQ=cat==='spirits'?(+categoryNeeds.spirit_min_qty||1):1;   // "heavy on the spirits" = 2 of each, kept (Oct 21)
        var cands=lines.filter(function(li){ return li.qty>minQ && sup()-mlT(li.name+' '+(li.size||''))/per >= need; })
          .sort(function(a,b){ return mlT(b.name+' '+(b.size||''))-mlT(a.name+' '+(a.size||'')) || b.price-a.price; });
        if (!cands.length) break;
        console.log('[buildPackage] trim unneeded unit: '+cands[0].name+' '+cands[0].qty+' -> '+(cands[0].qty-1)+' ('+cat+' supply '+Math.round(sup())+' for '+Math.round(need)+' needed)');
        cands[0].qty-=1;
      }
    });
  }

  // STOCK (stock.js, DC Nov 14): no line asks the store for more than it has. A product the customer named keeps what the
  // store has + similar products offered for the rest (stock_note); Rachel's own picks are replaced / split.
  var stockShort=[], stockSwaps=[];
  try {
    var stE=await STOCK.enforce(lineItems,{ rowFor:function(li){ return rowById[li.product_id]||null; }, search:function(t){ return rawSearch(t); }, keepNamed:!!iv.keep_named_qty });
    stockShort=stE.short; stockSwaps=stE.swaps;
    if (stockShort.length||stockSwaps.length) { lineItems.length=0; Array.prototype.push.apply(lineItems, stE.lines); }
  } catch(eS) { console.log('[stock] check failed — lines kept as built: '+eS.message); }
  var pt=productTotal();
  var tax=Math.round(pt*0.10*100)/100;
  var svc=Math.round(pt*0.10*100)/100;
  var tip=Math.round(pt*0.05*100)/100;
  var delivery=25.00;
  var grand=Math.round((pt+tax+svc+tip+delivery)*100)/100;
  var usedPct=productBudget>0?Math.round(pt/productBudget*100):0;

  var prefSeen={};var prefList=[];
  for (var i3=0;i3<lineItems.length;i3++) {
    var lbl=preferredLabel(lineItems[i3].name);
    if (lbl&&!prefSeen[lbl]){prefSeen[lbl]=1;prefList.push(lineItems[i3].name.split(/ \d|\u2014|-/)[0].trim());}
  }
  var disp=[];
  for (var i4=0;i4<lineItems.length;i4++) {
    var li=lineItems[i4];
    var viewLink=li.url?"[View]("+li.url+")":"";
    disp.push(li.qty+"x "+li.name.replace(/ \*$/,"")+(li.size?" \u2014 "+li.size:"")+" \u2014 $"+li.price.toFixed(2)+" ea = $"+(li.qty*li.price).toFixed(2)+(viewLink?" | "+viewLink:""));
  }
  var summary=summaryBits.join(" ")+" | items "+lineItems.length+" | product $"+pt+" | grand $"+grand+(unavailable.length?" | UNAVAILABLE: "+unavailable.join(", "):"");

  return { success:"true", error:"", is_custom_mode:isCustom?"true":"false",
    tier_warning: (function(){
      // Low-tier signal (business rule: \$12/bottle wine floor). Quantity-first holds
      // bottle counts fixed and lets price tier absorb the budget — correct in the normal
      // range, but at a very low budget it silently lands on odd wine (real case:
      // Manischewitz Concord Grape at \$9.89 for a corporate happy hour). The calculator
      // decides deterministically; Rachel must surface it and offer the tradeoff. No
      // high-side signal by design — higher tiers are welcome sales, not a problem.
      var WINE_FLOOR = 12;
      // never a wine the customer NAMED or counted themselves (Nov 21, DC on Slack: "La Crema Sonoma Coast at $8.39 is below
      // the $12/bottle quality floor ... $14 more in budget" — a bottle he had asked for by name, 3 of them)
      var namedW = function(li){ if (li.customer_qty) return true; try { return !!(li.label && li.match && require('./search-match.js').keyOf(String(li.label)).length); } catch (e) { return false; } };
      var low = lineItems.filter(function(li){ return li.category === 'wine' && (parseFloat(li.price) || 0) > 0 && parseFloat(li.price) < WINE_FLOOR && !namedW(li); });
      if (!low.length) return '';
      var desc = low.map(function(li){ return li.qty + 'x ' + li.name + ' at $' + parseFloat(li.price).toFixed(2); }).join('; ');
      var shortfall = low.reduce(function(s, li){ return s + li.qty * (WINE_FLOOR - parseFloat(li.price)); }, 0);
      return 'LOW WINE TIER: ' + desc + ' is below the $' + WINE_FLOOR + '/bottle floor. Bringing these to $' + WINE_FLOOR + '/bottle at the same quantities needs about $' + Math.ceil(shortfall * 1.25) + ' more total budget (incl. fees).';
    })(),
    line_items:JSON.stringify(lineItems), line_items_display:disp.join("\n"),
    product_total:pt.toFixed(2), estimated_tax:tax.toFixed(2), estimated_service:svc.toFixed(2),
    estimated_tip:tip.toFixed(2), delivery_fee:delivery.toFixed(2), estimated_grand_total:grand.toFixed(2),
    product_budget:String(productBudget), budget_used_pct:String(usedPct),
    preferred_brands:prefList.join(", "), unavailable:unavailable.join(", "),
    // The quantity each unavailable named line was planned at (the customer's, or the event calculator's): its
    // stand-in gets it (server.js applyBasketSubstitute) instead of 1.
    unavailable_qty:JSON.stringify(isCustom&&plannedQty?namedProducts.reduce(function(o,np,ix){ if(unavailable.indexOf(np.name)>=0&&plannedQty[ix]) o[np.name]=plannedQty[ix].qty; return o; },{}):{}),
    brand_substitutions:(typeof brandSubstitutions!=='undefined'?brandSubstitutions:[]).join("; "),
    stock_short:stockShort.length?JSON.stringify(stockShort):"", stock_note:STOCK.noteFor(stockShort), stock_swaps:stockSwaps,
    // Over the budget at the customer's own quantities (kept, Dec 8): said in code under the reply (rachel.js -> replyNote).
    over_budget_note:(function(){
      if (isQuoteMode||!(totalBudget>0)||!lineItems.some(function(l){return !!l.customer_qty;})) return '';
      var estT=require('./budget-fees.js').grandTotal(pt, iv.fees);
      if (!(pt>productBudget+0.5)||!(estT>totalBudget)) return '';
      console.log('[buildPackage] over budget at the customer\'s quantities: estimated $'+estT.toFixed(2)+' vs budget $'+totalBudget+' — said in the reply');
      return 'Heads-up: at the quantities you asked for, the estimated total is about $'+Math.round(estT).toLocaleString('en-US')+' — about $'+Math.round(estT-totalBudget).toLocaleString('en-US')+' over your $'+Math.round(totalBudget).toLocaleString('en-US')+' budget. I kept your quantities; tell me if you\'d like cheaper picks for any line, or fewer of anything.';
    })(),
    total_drinks:String(totalDrinks), drinks_per_person:String(baseDpp), full_bar_note:fullBarNote, beer_note:beerNote,
    category_needs:categoryNeeds?JSON.stringify(categoryNeeds):"", summary:summary };
}

// Supply check: do the package's real products (real bottle sizes, real pack counts) supply
// what each category needs? UNDERSUPPLY = under 95% of the need. OVERSUPPLY = some line could
// lose one unit and the category would still have >= 110% — a whole unit bought for nothing.
// Rounding up to whole bottles/cases is fine, and so are designed minimums: a line at qty 1
// (one bottle per spirit type for the full bar, one case per beer brand) is never "extra".
function supplyCheck(items, needs) {
  if (!needs) return { ok: true, skipped: true, text: 'supply check skipped (no category needs — named products / cocktails)' };
  var mlOf = function(t){ var m=String(t||'').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|cl)\b/); return m ? (m[2]==='l' ? +m[1]*1000 : m[2]==='cl' ? +m[1]*10 : +m[1]) : 0; };
  var packOf = function(t){ var m=String(t||'').toLowerCase().match(/(\d+)\s*x\s*\d/) || String(t||'').toLowerCase().match(/(\d+)\s*-?\s*(?:pk|pack)[cbs]?\b/); return m ? +m[1] : 0; };   // "6PKC" = 6-pack of cans (Sep 30: counted as 12)
  var spu = function(it, cat){
    if (cat==='wine') { var w = mlOf(it.name) || mlOf(it.size) || 750; return w / 150; }   // name first: size fields can be wrong
    if (cat==='spirits') { var sM = mlOf(it.name) || mlOf(it.size) || 750; return sM / 46.875; }   // 16 drinks per 750 mL
    if (cat==='beer') { return packOf(it.size) || packOf(it.name) || needs.beer_pack || 12; }
    return 0;
  };
  var parts=[], problems=[];
  ['wine','beer','spirits'].forEach(function(cat){
    var need=+needs[cat]||0; if (need<=0) return;
    var lines=items.filter(function(it){ return String(it.category||'').toLowerCase()===cat && it.role!=='modifier'; });   // triple sec etc. flavour, not serve
    var sup=lines.reduce(function(a,it){ return a+(it.qty||it.quantity||1)*spu(it,cat); },0);
    parts.push(cat+' '+Math.round(need)+'/'+Math.round(sup)+(cat==='spirits'&&needs.full_bar?' (full bar)':''));
    if (sup < need*0.95) problems.push('UNDERSUPPLY '+cat+': '+Math.round(sup)+' servings for '+Math.round(need)+' needed');
    for (var i=0;i<lines.length;i++) {
      var q=lines[i].qty||lines[i].quantity||1, u=spu(lines[i],cat);
      var minQ=cat==='spirits'?(+needs.spirit_min_qty||1):1;   // "heavy on the spirits" = 2 of each by design (Oct 21)
      if (q>minQ && sup-u >= need*1.10) { problems.push('OVERSUPPLY '+cat+': '+q+'x '+lines[i].name+' ('+(q-1)+' would still cover '+Math.round(need)+' needed; supplied '+Math.round(sup)+')'); break; }
    }
  });
  return { ok: problems.length===0, text: 'supply check '+(problems.length?'FAILED — '+problems.join('; ')+' | ':'OK — ')+'need/supplied: '+parts.join(', ') };
}


module.exports = { supplyCheck, getProductURL, getProductURLByZip, searchProducts, buildPackage, addToCart, calculateBasket };

// --- SEARCH PRODUCTS (B2B by kitchen location) ---
async function searchProducts({ queries, kitchen_location, client_name, top_n }) {
  const results = [];
  for (const q of (queries || [])) {
    const terms = [q.term, ...(q.fallback_terms || [])];
    let found = false;
    for (const term of terms) {
      if (found) break;
      try {
        const result = await getProductURL({
          product_name: term,
          kitchen_location: kitchen_location || '',
          client_id: client_name || '',
          min_price: q.min_price || 0,
          max_price: q.max_price || 999999,
          limit: top_n || 5
        });
        if (result.product_found) {
          const products = JSON.parse(result.products_json).map(p => ({
            name: p.name, price: p.price, size: p.size,
            url: p.url, product_id: p.product_id, upc: p.upc, preferred: false
          }));
          results.push({ label: q.label, used_term: term, found: true, products });
          found = true;
        }
      } catch(e) {}
    }
    if (!found) results.push({ label: q.label, used_term: q.term, found: false, products: [] });
  }
  return { success: true, found_count: results.filter(r => r.found).length, results };
}
