# Catalog search, stock and stand-ins

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- STORE STOCK (rachel/stock.js; DC, Nov 14: "if the customer asks explicitly a quantity for a certain product ... tell the
  customer that exact product has only x so you can offer something similar. If the customer doesn't ask for a product
  explicitly with the desired quantity, it should only offer products that meet the quantity requirements"). The catalog row's
  `inventory` (both catalog APIs) was never read. Now: unknown / missing = enough (never block on missing data); a store whose
  in-stock rows all show one count (Boston 02110: every row 10, out-of-stock 0) is a PLACEHOLDER store — that count = unknown,
  0 = out, remembered per establishmentId in RACHEL_DATA_DIR/stock-placeholder-stores.json (catalog-api.js rowsFrom, every
  search). CUSTOMER-NAMED + their quantity (line match exact + customer_qty + producer/brand words in what they wrote —
  "50 bottles of Tito's"; "3 bottles Pinot Noir" is generic): kept at what the store has (0 = line removed), the reply says so
  in code with up to 3 similar products that cover the rest (same type, size, grape, flavour, alcoholic-ness, price 0.5-1.6x;
  a known count, except at a placeholder store) — stock.js noteFor -> replyNote; "1" / the option's name adds it at the
  shortfall (server.js STOCK PICK, state.pendingStock). RACHEL'S PICKS (event slots, generic lines, stand-ins, cocktail
  ingredients, budget upgrades): buildPackage pick() and all three shopping-agent upgrade passes take only products with
  enough; the last step of buildPackage (STOCK.enforce) swaps a short line to a similar product with enough, else splits it
  (Mi Campo is split, never swapped away). product_query takes queries[].quantity: generic = only products with enough;
  named = result.stock {available, similar} + stock_note. The in-code add-item ("I need 50 bottles of Tito's") passes the
  quantity and replies in code. The model gets stock_limits (never the note). Connector: build results carry stock_note,
  presentation says show it word for word; formatProduct carries in_stock. [stock] logs every decision. Scenario 141,
  qa/unit/stock.test.js.
- STOCK OVERRIDE (DC, Dec 8: "if the user wants to override the quantity but enough inventory is not available, allow the
  change to happen"): the FIRST ask is still capped as above; when the customer then insists on their count ("I still want
  all 500", "add 500 anyway", the list re-sent "with the full counts"), the turn reader reads asks.over_stock (rule 11) and
  the code keeps the whole count. Three paths: a "make it 500" on the line is the edit reader's set_qty (never stock-checked);
  the add-item route adds the whole count with "Heads-up: the store shows only N in stock right now" (server.js, [stock]
  OVERRIDE add-item); a list / package build gets keep_named_qty for THAT message (server.js callRachel sets
  state.keepNamedQtyFor -> rachel.js -> shopping-agent -> buildPackage -> stock.js enforce keepNamed: a product the customer
  named keeps the count, note "the store shows only N in stock right now — I kept the 500 you asked for"; Rachel's own picks
  are still swapped / split). Every channel's /chat (Slack, WhatsApp, email, the connector's rachel_chat). Stock 0 is still
  never shown or added (the product is not found). Voiceflow's direct build tools are unchanged (no input for it). Scenarios
  235 (chat), 236 (email), qa/unit/stock.test.js "override".
- Search: api-client.getbevvi.com with client=bevvibot and zipcode=; the location= variant returns nothing.
  Every live caller goes through rachel/catalog-api.js (Rachel buildPackage, coverage, shopping-agent searchProducts,
  catalog-sweep, ops/catalog-search.py). CATALOG_API=getproducts switches to dev-api-lb4.getbevvi.com/.../getProducts
  (a PRODUCTION server despite "dev"; GET zipcode/name/page/limit, rows unwrapped + links rewritten to bevvibot);
  default legacy. Staging: `CATALOG_API=getproducts ops/staging.sh start --with-shopping-agent`. Oct 7 staging suite on
  getProducts: 70/76 — better: fuzzy ("Titos", "Fever Tree" without the hyphen retry), the SF Stella 24 x 11 oz bottles
  found (legacy hides it); worse: rows legacy returns are MISSING even by exact name (NYC "Cocktail Essent Lime Juice 1%
  - 375 ML", SF "Fort Point Beer Co. KSA Kolsch Non-Alcoholic (6PKC 12 OZ)"), noisier broad words ("Lime" -> Miller High
  Life), ~0.2-0.3s slower a search (a 22-line email quote ran past the QA turn limit). Production NOT switched (DC decides).
  NYC 10019 store 5f4d1e12…, Boston 02110 689fa0c7…, SF 94104 679dadac….
  The search needs the possessive apostrophe ("Titos" finds nothing, "Tito's" does): searchWithFallbacks retries
  "<word>s" as "<word>'s" ([searchWithFallbacks] apostrophe retry); rachel.js [not-found] compares without apostrophes.
  It also matches hyphens literally ("Fever-Tree Ginger Beer" finds nothing, "Fever Tree" does): doSearch retries
  unhyphenated ([doSearch] hyphen retry). The other way round too: a search that found nothing is retried with adjacent words hyphenated
  ("Coca Cola" -> "Coca-Cola", "St Germain" -> "St-Germain"; catalog-api.js hyphenJoins, [doSearch] / [searchWithFallbacks]
  hyphen-join retry). Oct 11: the catalog was re-imported with accented / hyphenated names (Patrón, Bacardí, Kölsch, Dom
  Pérignon, St-Germain, Coca-Cola Classic, "Stella Artois 12 x 11.2 OZ Bottles"); the search is accent-insensitive, our
  matching folds accents (buildPackage term score too), and a named line ("Patron Silver") prefers the name with the fewest
  extra words before price (core-first.js extraWords: Patrón Silver Tequila $47, not Roca Patrón $77); "<X> by <brand>" is another label, never the brand, and
  a 750 mL sorts before the word count — otherLabel; Oct 14: "Whispering Angel" got The Beach by Whispering Angel, then a 375). qa/run.py compares
  replies / PDFs / logs without accents. Some packs are now named "1 x 16 OZ Can" at a pack price (catalog data, open).
  A wine's catalog region / appellation / grape / country (search rows keep region, appellation, varietal, country) counts
  as on the product when the rest of the request is in its name, and a long word spelled near (doubled letters, or one letter
  off at 7+) counts (product-match.js fit; Nov 13 Sean: "Chateau Lamour Saint Emillion Grand Cru Bordeaux" was "not exact" for
  Chateau Lamour Saint Emilion Grand Cru, region Bordeaux — it was also only added to the catalog 3h after his email; Nicolas
  Idiart Sancerre is not carried in NYC). qa/unit/wine-descriptors.test.js, scenario 140.
  A requested size matches the size field OR the size in the product's name
  (Sonoma Simple Syrup "24.5 OZ" has size field 25.4 OZ; functions.js productHasSize). (Oct 5, DC, SF: both were "not available".)
- A customer-named product is never dropped for price caps; a stated size sorts first.
- Catalog guard (store-agent/catalog-guard.js) hides bad rows + alerts QA Slack. Same product+size listed
  twice: keeps the row closest to the web MARKET price near the zip (Claude + web_search, cached 7d in
  logs/market-prices.json, stale-while-revalidate). The FIRST search for an unpriced duplicate waits for
  the web lookup (~10-30s, capped at 35s) — DC: an accurate price beats a fast reply.
- A not-carried product's stand-in is the SAME TYPE (rachel/drink-type.js: aperitif / fortified / sparkling / rose / red /
  white / spirit type; non-alcoholic only for non-alcoholic), in buildPackage and the alternatives intent (originals[].type
  only when the customer asks for another type); none of that type = unavailable, never another type. Then anchored
  to its web market price (±30% first). An exact
  product filed under another category (Lillet = Liquor/Aperitif) is kept. In an event list, aperitif/fortified
  wines (Lillet, vermouth, sherry, port...) get 1/4 of a table wine's share of the wine servings (DC). Pack size comes from the name ("6PKC").
- Search relevance (rachel/search-match.js, DC Oct 6 on claude.ai): product_query ranks results by the query's
  distinctive words before price and drops rows without its producer key ([product_query] dropped / NOT FOUND -> found:false
  + note); rachel.js [not-found] uses the same module. Was price-only: "Green Chartreuse" -> Johnnie Walker Green, "Rioja" ->
  an Argentine blend first, and the connector (which calls product_query directly) showed them as found. The catalog has
  no subcategory data (all None) — no category search; Veuve Clicquot 6 Liter is filed as Beer (catalog data).
  Oct 30 (F-0089/0090/0091): a match must also carry the grape the query names next to a producer (a name with another
  grape or "blend" is not it; no grape in the name still counts; syrah=shiraz), a bottling number ("Bin 407", "Macallan 18";
  never sizes, counts, packs, vintages) and the wine's own name after the producer: missing -> product_query searches that
  name alone in the same category ("Orin Swift Prisoner" -> "The Prisoner Napa Valley Red Blend", searched_as), else NOT
  FOUND — never the producer's other bottles (places / "original" / "label" don't count; one word < 5 letters isn't
  searched alone). qa/unit/search-match.test.js, scenarios 113-115. Smoke tip-choice matches tip amounts by shape (the
  pinned $4.93 broke when the bottle's price changed Oct 29 and blocked every fixer smoke run).
- buildPackage memoizes catalog searches per build (rawSearch; successful answers only) and hyphen-join retries only the first two
  word pairs, never packaging/style words (Oct 15: a 16-line email quote made 167 calls, 152s -> 82s, same picks; the catalog API
  answers about one call at a time, so time ~ number of calls).
- Catalog 5xx/429: searchProducts retries twice; a build that still hit failures returns CATALOG_UNREACHABLE,
  never "isn't available at this store".
- Nov 17 (DC on Slack, Gen2Fund Boston list): the same wine / spirit in another size stands in at the volume asked, said
  (functions.js size-mismatch block: "RumChata Liqueur 1.75L" -> 2 x RumChata Original 750 mL, "1.75L isn't carried — 2 x
  750 mL (1.5 L) for the 1.75 L asked"; largest bottle not over the asked size, qty = volume rounded; [buildPackage] size:) —
  it was UNAVAILABLE, then 1x, and the Limón was offered. basket-line.js takes the BEST-scoring line and it must share a
  name word (pack words "30 x 12 oz cans" never count): "change 1x Budweiser 30 x 12 to Budweiser 36 x 12" replaced the
  Michelob Ultra 30 x 12 line. Scenario 154, qa/unit/basket-line.test.js.
- A catalog row with stock 0 is OUT OF STOCK at every store and never shown, offered or added (DC, Nov 17: "any quantity
  that's 0 should be considered as out of stock. doesn't matter which store its from and should never been shown"):
  catalog-api.js inStockOnly drops it from every search ([catalog-api] out of stock (0) — not shown); missing stock is still
  unknown = kept. Gen2Fund Boston: Oyster Bay / Carlsberg 12 x 16 at 0 were listed, offered, removed again, and the Budweiser
  36 (0) went in through a swap. precheck restarts shopping-agent for catalog-api.js. qa/unit/out-of-stock.test.js.
- SEARCH NORMALIZE (DC, Nov 20; rachel/search-normalize.js, no LLM). Before every product search — shopping-agent
  searchWithFallbacks (add-item, the model's product_query, alternatives, stock lookups, the connector's rachel_search) and
  buildPackage doSearch (list / event lines) — three layers: (1) abbreviations (rachel/data/search-abbreviations.json,
  whole words, longest first: chard / cab / sauv blanc / sav / champ / cabsav; code guards: "cab franc" never expanded,
  "cab sav(v)" = cabernet sauvignon); an expanded search that finds nothing is retried ONCE with the text as typed before any
  other fallback, and the fallbacks then use it ([search-normalize] expansion found nothing - retried original; "Chard Farm"
  is a winery); (2) aliases (rachel/data/search-aliases.json, the WHOLE message normalized = a key: "vueve", "DOM", "dom p")
  -> at the ready step routed to add-item in code (classifier skipped, "... (alias) — routed to add-item"), held through the
  age gate (never a greeting), the model's search of that same text rewritten (rachel.js), the pick-by-name match; never
  inside a longer message, never while another question waits (address / zip question, checkout, proposal); (3) zero-result
  spell check — only after every exact retry found nothing — against the FIXED category words in
  rachel/data/search-category-words.json only (prosecco, chardonnay, tequila...; 5+ letters; typed word 4+ letters, same
  first letter, one unique closest match), retried once, kept only when a returned product names every word of the
  corrected search; product_query's relevance filter (search-match rankByMatch) judges rows by the text actually searched
  when a layer changed it (rows.searchedAs; [product_query] relevance judged on the searched text — staging: "proseco" found 12
  Proseccos as "prosecco" and the filter dropped them all). No store vocabulary, no brand spell check (queued). Replies keep the customer's own words. Every rewrite
  logs [search-normalize] "<before>" -> "<after>" (<layer>). OFF SWITCH: rachel/data/search-normalize-config.json
  {abbreviations, aliases, spellcheck} true|false, read at service start ([search-normalize] layers: ...) — set false and
  run precheck.sh --deploy (restarts rachel + shopping-agent) to turn a layer off with no code change. The alias /
  abbreviation files are generated from the Voiceflow export (rachel/data/README.md). Scenarios 170-180,
  qa/unit/search-normalize.test.js.
- 750 mL DEFAULT + list notes (Dec 1, DC on Slack, Liquid Labs 380 W 33rd St 10001: "always the default should be 750 ML bottles
  for wine and spirits unless stated otherwise"). Every channel: buildPackage named lines sort the 750 mL right after the fit
  (before brand / word-count / price), event wine + spirit slots take 750 mL by default (no exact size / "750 or larger" stated;
  [buildPackage] ... slot: only 750 mL bottles, the default; none carried = other sizes kept), product_query puts a product's
  750 mL before its other sizes when the ask names no size ([product_query] 750 mL first; add-item uses it). A store without a
  750 (10001 Aperol: 1 L / 375 mL only) keeps the nearest full bottle. The list: "Prosecco x 24 (anything decent and cheap
  works!)" was 1 x a 6 x 187 mL pack and "Four Roses Bourbon (standard) x 36" a product "... standard" -> "no standard in stock" ->
  split into Four Roses + Bulleit + Jefferson's: original-compare.js NOTE_PARENS (a bracketed comment / preference — standard,
  cheap, any, works, "!"... — is a note; a style / size in brackets stays) in cleanPastedLine AND parseRequest ([list-reconcile]
  had re-added the note line); "(2 cases)" = the count. stock.js enforce: a counted line whose pick carries every producer word
  the customer wrote is theirs (kept at the store's count, similar only offered), never split into other brands. Slack italics
  around list lines no longer read as "no quantities" (order-wording.js); "_Liquor Order:_" is a heading, not a task
  (instructions.js LABEL). A search's stock note never says "so I put N in your cart" (stock.noteFor {search}); the model's
  confirm_substitute count is used when it is the customer's own list-line count, and when it isn't used the model is told the
  cart's real count (quantity_note; "Swapped in Ruffino (24 bottles)" with 1 in the cart, PDF printed 1). Scenario 209,
  qa/unit/liquor-list-dec1.test.js.
- Saved basket "out of stock" for bottles on the shelf (Dec 2, DC: "many times it's saying some of the items not available when
  they are actually available"). Bevvi's search can miss a product searched by its OWN full name: Miami 33136 "Catena Malbec -
  750 ML" returned only Nicolás Catena Zapata Red, "CVNE Cune Rioja Crianza - 750 ML" nothing (both stock 10; the load then
  offered Catena Malbec as the "similar in stock" wine). server.js catalogSearch (saved-basket load, line-resolve at checkout /
  email order / connector order-preview, pick lookups): a catalog-shaped name (size / pack) with no exact-name row is searched
  again in shorter forms (rachel/catalog-name-search.js variants: no dash, no size, no first word, last two words; max 4) and
  only a row with that exact name is added ([catalog-search] ... found searching "..."). Live check: all 62 saved lines found.
  qa/unit/catalog-name-search.test.js.
- "Cheaper <type>" searches under the basket line (Dec 3, DC on Slack, Miami 33136): Don Julio Blanco $56.99 in the cart, "show
  cheaper tequlla" -> "not finding other tequila options", while Teremana Blanco $43.99 was on the shelf (found by name minutes
  later). The model searched "Tequila Blanco" under a $40 it invented (cheapest is $43.99), then "Tequila" was routed to a
  recommendation that searched the WORD "spirits" (0 rows), then alternatives for the in-basket line became that same
  recommendation. Now rachel.js [cheaper]: a cheaper / less expensive / more affordable ask with a basket line of the type the
  model's search (or the message) names = product_query for that type under that line's price (RECOMMENDATION ROUTING skipped);
  shopping-agent recommendation searches a spirit type named in the ask ("[recommendation] spirit type "tequila" is the search
  word"), never the category word "spirits". Every /chat channel; the connector's rachel_search / recommend also get the type
  search. Scenario 215.
- General product searches show the store's range (Dec 4, DC's "Request for a Quote" email, Foodie For All, 192 Mercer St 10012:
  "adjust 1/3 of the white wines for rose" -> Moët / Moët / Ruinart; "we need wines not sparkling ... the cheapest rose" -> "the
  store only carries sparkling rosé" while VieVité, Wölffer, Miraval, Gérard Bertrand, Hampton Water, Dark Horse were carried).
  store-agent product_query sorted DEAREST first and kept 3 of 12 rows, and "still" was searched as a word (Smartwater) and became
  a producer word. Now: describing words (still, non-sparkling, table, cheap/cheapest, affordable, budget, decent...) are left out
  of the search ([product_query] describing words left out); a kind / type ask reads 40 rows; a GENERAL ask (no producer, or only
  kind / type words: "rose", "tequila", "IPA") shows up to 6 spread over the price range, cheapest first — 750 mL only when no
  size is asked and 3+ are carried — and "cheapest" = the cheapest 6 ([product_query] general ask ...); a red / white / rosé ask
  with no sparkling word leaves sparkling (and non-wine rows like Ketel One Grapefruit & Rose) out ([product_query] ... is a rose
  wine ask — left out ...). Named products keep their relevance order. drink-type.js: Luc Belaire = sparkling. Every chat channel
  + the connector's rachel_search (product_query). Scenario 230. Catalog drift seen: Rombauer Chardonnay (10019) and The Prisoner
  (10020) are no longer carried (scenarios 114 / search-abbr-rombauer fail on production too); "Wölffer Estate Wine 750 ML $4.39"
  (10012) looks mispriced.
- Dec 5 (full suite): product_query with NO row at all for a multi-word name searches its trailing name words ("Orin Swift
  Prisoner" -> "Swift Prisoner" -> "Prisoner"; the store carries no Orin Swift and lists "The Prisoner Napa Valley Red Blend"),
  keeping only rows that carry every one of those words (a single word under 5 letters is never searched alone); rm.searchedAs
  = those words so rachel.js [not-found] accepts the rows. The F-0089 producer path only ran when the producer's other bottles
  came back.
- Dec 5: "replace the Bacardi with a higher end whiskey" — fact reader upgrade {kind, from}; rachel.js [upgrade] sets the search
  band from THAT basket line's price: above 1.25x, up to max($60, 4x) (the search had offered a $224 High West Midwinter). Mirror
  of [cheaper].
- Dec 5: swaps the LLM runs backwards are refused — fact reader swaps [{from, to}]; a confirm_substitute that puts `from` in place
  of `to` returns NOT swapped ("[swap] REFUSED backwards swap", email-goody-changes: Tito's already in the basket became Ketel One).
- QA scenarios that depended on live stock (146, 228, 229) now ask for counts on the shelf / accept the live shortfall; 180 uses
  Josh Cellars Chardonnay (10019 no longer carries Rombauer Chardonnay) and asserts the outcome, not the abbreviation layer.

## Priced kind asks stay a search; wine-kind recommendations (Dec 9)
DC on Slack (32246): "need white wines less than $15" was classified `recommend`, so rachel.js RECOMMENDATION ROUTING turned
the product_query ("white wine", max_price 15) into a recommendation. That path searched bare "wine", flagged every row as
the customer's history (skipping the price range) and returned plum wine / sangria / reds / port / a $95 Gaja; the reviewer
blocked it and Rachel said she couldn't find any. "search again" (a product_query) listed 20+ whites at $7-$15.
Fix: a product_query carrying a price limit (query or top-level min/max_price) is never rerouted ("RECOMMENDATION ROUTING
skipped — the search carries a price limit"). In the recommendation path the wine kind is the MODEL's reading (rachel.js sets input.wine_kind from the fact reader's
no_wine_types: one of red / white / rose left = that kind; never the occasion's wording, DC Dec 9) and is the search word,
only history terms bypass the price range, and results are kept to that wine kind via drink-type.js (same check product_query
uses; "[recommendation] "white wine" — left out N of another kind"). Scenario 240-white-wine-under-price.
