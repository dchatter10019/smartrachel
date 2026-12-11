# Event packages: serving mix, spirits / beer styles, ceilings, mixers, drinks per person

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- Events: a request mixing drink types asks "what will your guests drink most?" (server.js parseServingMix)
  -> eventParams.serving_mix -> buildPackage serving_mix (menu_build and cocktail custom_list). Drinks per
  guest = rule of thumb (2 first hour + 1/hour). Quantities use real bottle sizes; spirit TYPES follow
  the SPIRIT drinks needed (DC, Nov 9; was by target drinks, Oct 21 Voiceflow parity): up to 16 spirit drinks 2 (tequila,
  vodka), up to 48 3 (+ bourbon), up to 80 4 (+ gin), else the full bar of 5, stated (never an offer to trim); the customer's own spirit list is never trimmed; "heavy on the
  spirits" with 20+ guests = 5 types x 2. Packages spend toward the budget: no downsell,
  price-tier critic notes are dropped (rachel.js), prompt SPEND-THE-BUDGET rule. Every menu_build logs a supply check (OK/FAILED).
  "just/only beer + wine", "no liquor" set the other categories to 0%. A held PRODUCT LIST + guest count answered
  with the mix = the listed products sized for the event (eventParams.list_scale -> rachel.js [list-scale]:
  calculator quantities, 0% categories dropped and listed in the reply, no re-adds that turn) — also when the mix
  is stated in the same message ("only beer and wine, make it equal"). An aperitif (Lillet, vermouth) counts as liquor;
  "just/only beer and wine" also leaves hard seltzer out (DC) unless the customer's own words mention seltzer.
  Cocktails asked for with no names ("wine, beer and cocktails", "2 signature cocktails") are asked in code on /chat
  (Slack, WhatsApp, email) right after the serving-mix answer, or when the mix is stated in the request
  (serving-mix.js cocktailsUnnamed + COCKTAIL_ASK; names from prompt.md 8.3 read live, or any name after "cocktails:" /
  "like"; "3 x ... Cocktail" item lines never count; state.pendingCocktails; [menu] cocktails requested without names /
  answered). The answer = the held request + "Cocktails: ..." built as ONE custom_list. (Oct 7: the LLM sometimes built a
  full bar, and the names given next replaced the whole package with 7 Cointreau + 11 lime juice.) The connector already asked.
  Mix percentages: "60 pct / percent wine", "60/40 wine/beer", "wine 70%" (that form read NaN until Oct 4) (serving-mix.js).
  An event's beer packs are sized across the beer lines together on the real pack sizes to >= 95% of the need ([buildPackage]
  beer packs sized together; Oct 4: two lines each rounded up = 72 bottles for 50), and the "Beer" slot skips cider.
- Event spirits + beer style (DC Oct 7 connector Oktoberfest test; fixed Oct 9): rachel/event-prefs.js reads from the
  customer's words which spirits ("bourbon and tequila bar", "no vodka or gin"; "mostly whiskey" never shrinks the bar) and
  which beer style ("beer (Oktoberfest selections)", "German beers"; a theme alone is not the beer). menu_build gets
  spirit_types / beer_style (connector: rachel-mcp from request + serving_mix; Slack/email/WhatsApp: rachel.js from this
  message + originalRequest + serving-mix answer) -> buildPackage spirit slots = those types ([buildPackage] spirits the
  customer asked for), beer = the style's words, then its family (Oktoberfest -> German brands), else usual beer; a custom_list
  "Oktoberfest Beer" line is handled the same way — only a STYLE line (event-prefs.js isStyleLine: nothing left but style +
  beer words), never a named product that contains a style word (Oct 9: "Stella Artois Premium Lager Beer" became Busch Light
  for ~1h after the style handling shipped; caught by scenario 78, no customer affected). Not carried -> beer_note ("This store has no Oktoberfest beers right now,
  so I picked German beers instead."), appended in code on /chat (replyNote), a plain statement on the connector. Spirit
  slots never take a wine ("1000 Stories Zinfandel Bourbon") or a cream / nog / liqueur / canned cocktail, beer slots never an
  NA beer, and the QUANTITY-FIRST downgrade re-checks the slot (it swapped that "bourbon" for Evan Williams Egg Nog). Two
  lines that end up the same product are merged. Catalog rows listed twice with the same name+size+price: line-resolve takes
  the exact-name one (Oct 8: the Stella left a connector order as "not an exact catalog match"). product_query for a mixer
  (mixers.js) with no spirit in the query drops alcoholic rows ("Coca-Cola" -> Jack Daniel's & Coca-Cola). At the address
  step only an address-like message is geocoded; "150 guests, 3 hours, $1,500" is held as the request (was "I couldn't find
  that address" with the request echoed). Scenarios 98, 99.
- Small open-bar event (Nov 9, DC on Claude Code via rachel_chat: 15 guests, 2 h, "about even", $450, "spirits + mixers",
  "Mi Campo for any tequila", "only 750 mL or larger"; reply said "about 3" AND "about 5 drinks per person"). Fixed, every
  channel: the beer slot's cider filter knows cidre/cidra/sidra (functions.js CIDER_RE; "Stella Artois Cidre" was the 2nd
  beer) and beer lines whose packs aren't needed are dropped ([buildPackage] beer line dropped; each line had >= 1 pack:
  2 x 24 for 15 servings); a one-bottle spirit slot needing <= 16 drinks skips bottles over 1 L; "use X for any tequila" /
  "if there's tequila" is a brand preference, never a tequila-only bar (event-prefs.js COND); "mixers" with none named =
  tonic, club soda, cranberry, OJ (mixers.js mixersFor -> mixers_note appended in code; NYC 10019/10001 carries none ->
  "not carried"); "only 750 mL or larger" / "no half bottles" (bottle-size.js -> min_bottle_ml, wine + spirit slots;
  connector too); the event length is asked WITH the serving-mix question and read from that answer (serving-mix.js
  durationIn); a custom_list of only category words / cocktail ingredients nobody named -> menu_build ([event-reroute],
  rachel.js); "make it N drinks a person" rebuilds menu_build in code (server.js [event-dpp], scriptedToolCall narrate:
  the model writes the reply); the model gets the drinks figure as drinks_fact and never the TARGET total_drinks /
  drinks_per_person (it quoted "about 3"); its own drinks-per-person sentences are cut (package-facts.js
  stripModelDrinkClaims). A basket change after the build rewrites the drinks sentence + WINE heading from the live basket
  (the recompute was never shown before: the replyNote wrapper runs first); eventFacts cleared with the cart. "no
  champagne needed" is not a mixer decline nor a no to checkout (filler-only after "no"). The mixers question is not asked
  again once a build settled mixers (state.mixersSettled). Spirit types now follow the spirit drinks (2 types for this bar ->
  ~5 drinks per person; ~6 at "4 a person"). Scenarios 121, 122 (plain); qa/unit/event-intake-nov9.test.js.
- Event brief + proposal ask (Nov 9, DC on Claude Code: "I need an event proposal/menu ... 15 people, 2 hours, $27 a
  person"): the proposal flow took it first ("client name?") and made the PDF from the PREVIOUS Claude chat's saved basket
  (375 mL Chandon, Stella Cidre). Now: an event brief (drink types + a guest count) that asks for the proposal with no
  package in the conversation builds the package first (state.proposalAfterBuild, [proposal] event brief with no package
  yet), then the flow starts at the client step with the brief's date (state.replyTail replaces the closing question).
  /internal/new-conversation also clears the caller's saved basket (baskets.json key <email>:plain) and L1 cache.
  "Mixed drinks" is not a cocktail menu (no "which cocktails?"; the mix question says "mixed drinks") and gets the standard
  mixers like "mixers". A second build in one turn replaces the drinks sentence (it showed twice). Scenario 123.
- Bulleted event brief (Nov 9, DC on Claude Code): "if tequila is included, use Mi Campo tequila" — the second mention
  made the bar tequila-only (event-prefs.js: a conditional spirit's other mentions in that clause are conditional too); the
  reviewer's "far too small for 15 guests" with the supply check OK became a downsell menu (rachel.js: a critic QUANTITY
  concern is dropped when supply_check says OK, like price concerns); "Headcount: 15 people" got "I haven't done this one
  yet" (instructions.js FIELD: brief field lines are facts, not tasks); the builder's upgrade log (result.swaps) is
  withheld from the model ("Ruffino was swapped to Château Gloria" notes). Scenario 124.
- Event ceilings + mixers (DC, Oct 7: "you are the expert, make it easy, not too many back and forth"; claude.ai: 30
  guests / $4,000 / "mostly spirits mixed with coke and oj" got Opus One $1,100, Clase Azul, Weller — targets were $407 a
  spirit, $204 a wine — no Coke/OJ, and Claude listed changes to approve). rachel/event-ceiling.js: per-bottle ceilings for
  event packages (wine $80, sparkling $100, spirits $90 sipping / $50 mixed) on the first pick (functions.js target, logged
  [buildPackage] event ceiling) and both budget-upgrade passes (shopping-agent menu_build, and custom_list events as mixed);
  money left is stated plainly (budget_note, never an upsell). rachel/mixers.js reads mixers the customer names (Coke, OJ,
  tonic, soda, cranberry, ginger beer...) from their own words — Slack/email/WhatsApp: rachel.js from everything they said
  + eventParams.serving_mix_text (the serving-mix answer is handled in server.js, not in LLM history); connector:
  rachel_build_package serving_mix + request -> menu_build mixers / mixed_drinks: lines sized ~4 oz per spirit drink, best
  value per ml, never alcoholic/diet unless asked; not carried -> mixers_not_carried, said plainly ([menu_build] mixer added /
  NOT CARRIED). With mixers in the basket the "add mixers, water, soda, ice, or cups?" question is skipped (state.mixerAsked
  + [cta] removed). Spirit slots never pick a flavoured bottle. Connector: build_package results carry `presentation` and
  the server instructions say present Rachel's package as finished, one question (order or proposal). Tool annotations:
  search / recommend / build_package / get_session are readOnlyHint (claude.ai "always allow"-able as read-only);
  rachel_confirm_order is destructiveHint (keeps asking). Scenario 95-event-mixers-expert.
- A stated quantity to buy ("44 bottles of prosecco and the budget is $1000", "3 cases of Stella") with no guests / hours /
  event word is an ORDER: rachel/qty-order.js -> rachel.js note "QUANTITY GIVEN" ([qty-order]) -> custom_list at that qty
  + budget, never "is this for an event?" (prompt.md PRIORITY 0-PRE fired on the budget; DC, Oct 5). Connector:
  rachel_build_package's description sends a stated quantity to rachel_chat.
- Voiceflow parity (DC, Oct 21: "ensure this logic is captured within rachel so ... slack, whatsapp, MCP ... reflect it").
  The Voiceflow agent's functions + prompt live in ops/voiceflow/ (BuildPackage.js, ParseRequest.js, SearchProducts.js,
  rachel-prompt.md; offline tests ops/voiceflow/run-tests.sh — live-catalog reads, LIVE=0 skips them). Ported to Rachel, every
  channel: tequila in any package = Mi Campo (rachel/mi-campo.js: generic tequila line / slot / cocktail base, Blanco 750 first,
  below the derived price floor too; only the customer's spirit caps or stated size rule it out; never upgraded or downgraded
  away; Casa Noble not preferred); mixer lines never a soft drink they don't name, never food, soda water = plain soda not tonic
  (rachel/mixer-guard.js, [mixer-guard]); "more white than red" / "more beer than wine" / "heavy on the spirits" read in code
  (rachel/event-wishes.js — parity-tested against ParseRequest.js in qa/unit/voiceflow-sync.test.js) -> menu_build wine_lean /
  mix_bias (mix weights only when no serving mix); the drinks-per-person sentence ("about N drinks per person for your G guests
  over H hours (about T drinks total)", whole numbers) on EVERY package reply, appended in code from the FINAL items
  (rachel/package-facts.js via shopping-agent eventFacts; recomputed after a basket change), "why that many drinks?" answered
  in code (why_drinks_statement), the WINE heading rewritten in code with real red/white/sparkling counts; a bartender /
  sommelier PRICE or QUOTE ask -> fixed reply + ONE alert email per conversation to bevvi-support + the customer
  (rachel/staff-quote.js, QA = logged only), any drinks request in the same message still built. NOT synced (DC's choice):
  Rachel keeps her red-leaning default wine split and the 2 + 1/hour drinks rule; the Voiceflow display format (☐, ** bold)
  is Voiceflow-only. Connector: rachel_build_package result carries drinks_statement / why_drinks_statement / wine_heading.
  Live builder check: SA_URL=http://127.0.0.1:8301/mcp node ops/tests/voiceflow_sync_live.js (staging --with-shopping-agent).
- A QUESTION never rebuilds the basket (Nov 18, DC: "yes build it"; the Foodie For All chat: the model answered a question by
  calling menu_build again, the cart was replaced and the reply described another package). rachel/rebuild-guard.js
  questionOnly(message, event): a question (? / why / what / is ...) with no change words (add, remove, swap, make it, more,
  cheaper, use, rebuild, need, proposal ...) and no NEW guest / hour / $ number (the event's own "enough for 140 guests?" is a
  question). rachel.js: the MODEL's menu_build / custom_list on such a turn with a basket is refused before the builder
  ([rebuild-guard] ... REFUSED, basket_kept + current_basket -> the model answers about the cart it has); code-decided builds
  (scriptedToolCall: [event-dpp], list builds) never are (sessionState.scriptedBuild). Every /chat channel (Slack, WhatsApp,
  email, rachel_chat); Voiceflow's rachel_build_package is an explicit build, untouched. Scenario 158, qa/unit/rebuild-guard.test.js.
  Same day, the Nov 18 fixes checked on email + connector: "use only 750 ml bottles" in a BRIEF is read at build time too
  (bottle-only.js exactSizeIn -> menu_build exact_bottle_ml -> buildPackage wine / spirit slots take that size when carried,
  [buildPackage] ... only N mL bottles; rachel.js from the customer's words or state.bottleSizeOnly, rachel-mcp build_package
  from request + serving_mix, which also passes no_wine_types — "no sparkling" never reached Voiceflow's builds); SIZE ONLY
  regenerates a sent proposal in an email thread (or when asked; [size-only] proposal regenerated); remainderOf drops an
  email's greeting / sign-off ("Thanks, Sean" went on to the model as "Sean").
- BUDGET FIT never touches the customer's own lines (Dec 8, Sean): QUANTITY-FIRST downgrades / last-resort trims only Rachel's
  picks; a count the customer gave and a product they named are kept, and over budget at their quantities the reply says by how
  much (functions.js over_budget_note, appended in code). Detail: fix-history.md Dec 8.


## A budget change fits the current basket, in code (Dec 11)
DC's email "Last Minute Request" (150 guests, $2,402.53 of drinks): "change the budget to 15 a person and change the service
charge to 8% and delivery is free" applied the fees only (the fee step took the turn, the budget was dropped); "now the total is
$20 a person" was read as a $20 budget; "Change the budget to $15 a person, not $20" got the same basket on a new PDF (the model
called generate_proposal, which never re-prices). Now server.js BUDGET CHANGE ([budget-change], before the fee step, every
channel's /chat): the fact reader's budget (per person x guests, or total) + the turn reader's intent; fees in the same message
are applied first; budget-fees.js turns the all-in budget into product dollars at the customer's OWN fees (the builders use it
too, input.fees); budget-fit.js fits the basket: counts, customer-named / picked lines, mixers, modifiers and Mi Campo stay,
Rachel's own picks move to the best same-kind, same-size, in-stock product that fits (dearest line first going down; event
ceilings going up); the PDF is remade when one was sent. Still over = said with the amount. Every refusal logs
"[budget-change] NOT applied in code - <why>" and the model handles the message. New guests / hours in the message = the package
is rebuilt (counts change). Why not always rebuild: on staging it gave a $23 sparkling and a $2.19 vodka, $590 under budget.
Known gap (not fixed): buildPackage's budget fit does not check stock, so the stock step can put a fresh build over its budget.
Scenarios 257 (email), 258 (Slack), 241; qa/unit/budget-fit.test.js, budget-fees.test.js.
