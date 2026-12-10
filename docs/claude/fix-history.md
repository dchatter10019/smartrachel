# Fix history: dated reviews that span several areas (chronological)

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- Fresh start said + the address answer's own request (Nov 10, DC on Claude Code: 8h after a Foodie For All proposal the
  chat reconnected -> new conversation with no word why; the held "send the delivery charge as 0" was replayed and the event
  brief sent WITH the address dropped -> "Done — delivery $0.00 on the proposal", no menu; then "send the new proposal" ->
  "How many bottles?"). Now, every channel: a conversation restarted after 1h+ of silence (connector new chat /
  /internal/new-conversation, the 4h idle expiry in /chat, /internal/age-verified's idle reset) opens its next reply with
  server.js freshStartNote ("It's been about N hours since we last talked ... please send your request again"; state.freshNote,
  [session] fresh-start note shown) and that turn's message is NOT held through age/address; an address answer that carries
  its own request (REQ_AT_ADDR, maps-link leftovers cleaned) runs that request even when an earlier message is held — a held
  fee/tax change is applied in code and said ("Delivery $0.00 will be on your proposal"), another held request runs after it;
  a fee change with no cart/proposal says the cart is empty (setting kept); a bare proposal ask on an empty cart builds this
  conversation's event brief (state.originalRequest) first, else says there's nothing to put on a proposal (no bottle count).
  prompt.md: "mixed drinks" / open bar is not a cocktail menu (the model asked "which cocktails?"). Scenario 125.
  Later Nov 10 (DC on claude.ai): the same brief with "Notes: If tequila is included, use Mi Campo" was saved WHOLE as the
  delivery instructions (the "notes" + "use" word fallback; classifier said build_package 0.97), then its "Delivery charge: $0"
  line got "Your cart is empty" — no menu either way. Now the instructions word fallback never takes a message the classifier
  filed as something else (>= 0.8) or a brief of 3+ "Field: value" lines ([order] instructions word fallback NOT applied), and a
  fee inside a build request is kept for the session while the request is built ([fees] set from a build request). Scenario 127.
  Same day: fees in the serving-mix answer ("even.. and also the delivery charge should be 0 and service charge should be 8%")
  were dropped (the answer is replaced by the held request) and the package showed $25 / 10%. Now server.js applyFeeCommands
  (serving-mix answer + held fee message) keeps + says them ("Done — ... on the proposal."), and rewriteEstimateLines
  rewrites every reply's estimate lines (tax / delivery / service / tip / grand total) from estimateFor when the session set
  fees ([fees] estimate lines rewritten) — never at checkout or on an order reply (Bevvi's real fees). The serving-mix
  handler's msgLower update had been inside a comment since Nov 9 (fixed).
- Nov 10 connector review (DC on Claude Code, Foodie For All, 10001): product_query read max_price only at the top level —
  the model sends it per query, so "cheaper rum" got the 3 dearest ($88/$71/$63) and Rachel said Brugal $62.69 was the
  cheapest (Bacardí $18.58 carried), "no wines under $20" likewise; now q.min_price/q.max_price count and go to the catalog
  search ([product_query] price range). A generic beer ask drops ciders. search-match: "silver" = white/blanco/plata/
  superior (Bacardi Silver -> Superior White). basket-line.js strips "1x" and "— $15.39 ea = $15.39" from a pasted basket
  line (the arrow swap found no line). A yes to a held one-product offer that Rachel phrased as a swap ("Shall I swap that in
  for the Bread & Butter?") replaces that line at its qty ([add-confirm] the offer was a swap for ...; was: added + "How many
  bottles?", both on the PDF). Proposal PDF: catalog category "Liquor" etc. -> Spirits (Brugal 1888 sat under Other).
  "<url|Download proposal>: https://..." -> label (formatResponse). Per-person figures in a reply = its grand total / guests
  ([per-person]); the in-code basket answers "per person" too. A fee change at the order summary stays in checkout and
  re-shows it ([order] fee change at confirm). "Nine"/"nonw"... at the driver step = none. A fresh-start turn that is a
  self-contained brief (an address, or 3+ field lines) is held through age/address as usual (13:24: the brief was dropped
  and the address asked again). Scenario 128, qa/unit/connector-nov10.test.js.
  Same day, later chat: a pick by number / by name / a yes after Rachel asked "which one would you like to swap in for The
  Prisoner?" still ADDED the wine (only the add-confirm path knew). Now applyBasketSubstitute itself reads the line from
  Rachel's last question when no original is given (swap-target.js: "swap in for X", "replacing X", "replace X with";
  "replacing ONE of the X bottles" = that line -1, the pick at 1) and every pick path says the known qty ("in place of")
  instead of "How many bottles?". [event-reroute] no longer skips a brief whose customer named spirit types (they go to
  menu_build as spirit_types; was "Here's your list:" with only Spirits) and logs when it keeps a custom_list; the mix
  question says "spirits" when 2+ spirits are named ("wine, beer or bourbon?"). Session facts carry the event (guests,
  hours, budget total + per person: "what's your additional budget?" after a $35/person brief). Wine colours know
  appellations (Pouilly-Fuissé white, Saint-Julien red). Scenario 129.
- Unplaced proposal resumed + old placed order left alone (Nov 11, DC on Claude Code, iCapital 10165: "I am trying to add more
  products to an existing order that I have not placed yet"). 6h after the iCapital proposal, "add the following to iCapital:
  Sancerre 5 btls ..." got "your earlier cart and proposal aren't carried over"; the brief resent was asked the serving mix twice
  (every drink counted); its "add" reopened the 10001 order placed the day before (#...181030) and merged the lines into it; at
  confirm "cheaper la crema Pinot" was a NO (yes/no were SUBSTRING matches: pi-NO-t; "not sure" would have been a YES) and the
  replacement summary was re-added after every reply, a real "No" too. Now, every /chat channel: resetState and clearCart keep
  state.keptProposal (kept-proposal.js: the last proposal's pdf, 14 days); a message naming its client or "the proposal/quote"
  is held through the fresh start (reply "Welcome back — I still have your <client> proposal ..."), uses the PDF's delivery
  address, and at ready the proposal's lines / client / date / fees are the cart again ([kept-proposal] resumed; not when the
  cart has lines or the zip differs). A placed order is reopened only when the message names it (placed-order-msg.js
  namesOrder: "my/the/last order", order #, id) if it is a new chat since (po.carriedOver, /internal/new-conversation) or a new
  request (3+ field lines, "Client:", counted list, proposal/quote) ([order-change] ... NOT reopened). Counted lists (3+ lines,
  serving-mix.js isCountedList) never get the mix question ([menu] serving-mix question NOT asked) nor a proposal client/date
  field edit ([proposal] field edit NOT applied). Confirm step: whole-word yes/no; a question / search leaves checkout and is
  answered ([order] question at confirm), no replacement summary under it; "no" to a replacement says the old order stays
  ([order-change] replacement of X declined). original-compare namedFromListLine reads trailing counts ("Sancerre 5 btls").
  A one-line cart re-entering checkout takes the line's qty (was "xnull — $0.00"). Scenarios 131, 132, 16;
  qa/unit/icapital-nov11.test.js. Email threads keep their own placed-order path (unchanged).
- Nov 13 email + connector review (DC forwarding Eterra Kitchen orders; DC on Claude Code, KPMG + Sancerre/Bordeaux; Sean's
  email). Every /chat channel: a forwarded copy of RACHEL'S OWN email (From: rachelai@) is cut from the body (email-body.js
  rachelForward; its "Client: / Options listed in the PDF / regenerate" text regenerated the same PDF 3x). Options in a PDF
  only on an explicit ask (proposal-options.js: "do not show any options", "take out the alternatives" drop them, also with no
  "proposal" word after one was sent; "options around $30" / "good with the choices" / Rachel's quoted text never ask; "...
  ever" is a customer preference, customer-prefs.js saysNoOptions); quote-edits never removes a line called "alternatives". A
  proposal ask that also changes the basket or says yes to changes Rachel offered ("Shall I go with X...?") goes to the model
  first (proposal-edits.js, [proposal] in-code PDF NOT made; was: the unchanged PDF). A basket change at the client question
  is not the client ([proposal] client answer NOT taken; "Make it 3 x 12 blue moon" was billed). A per-bottle price ("average
  price of the wine bottles is $15", "should not exceed $15") -> state.bottlePrice (bottle-price.js, [bottle-price]) ->
  custom_list / menu_build wine_max_price|spirit_max_price (shopping-agent passes them to buildPackage caps) and product_query
  max_price ("should not BE more than", "shouldn't cost over", "not go above", "no higher than" read too — Nov 14, DC: "The
  wines should not be more than $15" was missed, the PDF had Cloudy Bay $37; qa/unit/bottle-price-wording.test.js).
  Stated against a basket that already has dearer bottles = SWAPS in code, never options (DC, Nov 14: "if a
  customer is asking for the swaps, don't add as options but make the swap"; Nov 13 the model offered cheaper bottles, the
  PDF printed them as options, Cloudy Bay $37 / Joseph Phelps $71 stayed): server.js PRICE SWAPS + price-swap.js — each
  over-limit line of that category -> product_query (its label / grape, max/min price) -> the dearest same-type, same-size
  bottle within the limit at the line's qty ([price-swap] X -> Y / KEPT ... no ...); shownOptions cleared; a sent proposal is
  regenerated; the reply is code unless the message has other changes (then "Done — ..." + the model). "find alternatives
  around $20" / "what do you have under $15?" still lists options ([price-swap] NOT swapped). Scenarios 138, 139,
  qa/unit/price-swap.test.js. A pick with no original takes the count of a generic request line ("(1) Sancerre, ... need 15 bottles",
  "Pinot Noir – 15 bottles"; request-qty.js; the PDF had 1x each). A wine request of a known type is never matched by another
  type, also on a fuzzy brand-word hit (functions.js [buildPackage] type:; Sancerre -> Nicolas Feuillatte Champagne, Saint-
  Emilion Bordeaux -> Ste. Michelle Riesling); the stand-in search tries the request's appellation first (drink-type.js
  styleWordOf: "sancerre"). Addresses: maps links, bold, "Delivery Address:" labels and a venue line above the street are
  removed (address-extract.js cleanTyped; "Kitchen 3" is a unit line; was "3 New York, NY 10029" / "*Delivery Address:891
  Amsterdam Ave"). Event dates skip a forward's Date:/Sent: header and prefer a delivery/event line (was the forward's Nov 14);
  "this Sunday" / "next Friday" / "tomorrow" are dates (event-date.js). The email quote client: the forwarded sender's company
  from their signature (email-subject.js clientFromForward: "Eterra Kitchen <https://www.eterrakitchen.com/>"), never a Bevvi
  sender's own name. An inline ";" list counts as counted lines (no serving-mix question). The instructions word fallback
  never takes a drinks list / basket edit (Slack: the KPMG list was saved as driver notes). instructions.js: Rachel's pasted
  "I haven't done these yet" block, a bare yes, contact/phone lines and a bottle price are not tasks. Scenarios 134-136,
  qa/unit/email-connector-nov13.test.js.
- Nov 16 fixes (DC on Slack + Eterra Kitchen emails), every /chat channel. Address: a numbered street counts ("1345 6th Ave"
  — Google's form of Avenue of the Americas — asked for the street 4x); a street Google places in another zip is ASKED about
  (state.addrMismatch; "yes" = Google's, the same address again = as typed) only when its point is nearer Google's zip centre
  than the typed one (server.js zipMismatchReal — Google labels 1580 Park Ave 10029 as 10019); the street prompt's example is a
  street only (DC pasted the old "425 W 53rd St, ..., NY <his zip>" example back). Checkout: "make the delivery to 0" read
  (tax-command.js bare amount ending the message) and the confirm step takes the fact reader's fees; the reply to "Ordering
  as <name>..." changes the contact too (customer-contacts.js contactChangeIn); a message naming a PLACED order with a new
  address ("redo the order with the following address ...") reopens that order (placed-order-msg.js: "redo", bare "address"),
  never the cart's address change; the same store keeps the delivery time. Contact word fallback ("email" + "update") needs
  the verb next to the contact word in the customer's own text, never a forward's From/To/Cc. Edit reader: revise / update /
  adjust / quantities trigger it; a revised type+count list = set_qty on that type's line ("A or B" keeps the line that is
  A or B); unchanged counts skipped; the model's generate_proposal reuses the reader's PDF that turn (no second link). Zone
  question names the time read ("Which time zone is the delivery time (tomorrow at 12:00 PM) in ... reply "yes" if it's
  Eastern") and "yes" = the delivery address's zone (chat + email). Scenarios 148-152.
- Nov 18 (DC on Slack, Foodie For All, 140 guests / 2 h, 300 Park Ave), every /chat channel. "2 hours" answered alone to the
  mix + length question is kept on the held request (server.js, [menu] event length kept from the reply; was asked again
  after "Even"). "Use only 750 ml bottles" = rachel/bottle-only.js -> server.js SIZE ONLY (before the edit reader): each
  wine / spirit line in another size -> the SAME product in that size at the same volume (2 x 1.5 L -> 4 x 750 mL), short
  stock or not carried = kept and said, a line the rest of the message changes ("use high west for bourbon") is left to it;
  the rest of the message goes on; state.bottleSizeOnly -> alternatives size_ml (shopping-agent + alternatives.js want_ml:
  the ranker rejected every bottle not the ORIGINAL's size, so a 1 L Monkey 47 got only 1 L gins and "no 750 mL gin").
  applyBasketSubstitute honours opts.qty on a basket line and keeps an EVENT line's volume on a smaller bottle
  ([confirm-substitute] event volume kept: 1 x 1.75 L Woodford -> 3 x 750 High West, was 1). A whole wine kind removed from
  an event package (all its lines) -> rachel/wine-coverage.js rebalance spreads its volume over the wine kept, said in the
  reply ([wine-coverage]); eventParams.no_wine_types + the customer's words ("no sparkling", "only red and white") ->
  menu_build no_wine_types -> buildPackage moves those bottles to the kinds kept (a rebuild had put the sparkling back).
  multipick matchListedByName ignores apostrophes ("Hendricks" = Hendrick's) and "the regular / plain X" = the listed X with
  no extra words; add-item's catalog search drops "regular". cta.accepted: "Ok <new request>" is not a yes ("Ok find any other
  gin" -> "Got it. What else can I get you?"). tax-command fees: a fee's value never crosses another fee word or "free"
  ("delivery as free ... tip to be $50" set delivery $50); "delivery (as/to be) free" = 0. event-date: "Thursday 19th" / "the
  19th" = the next such day (a weekday picks among the next 3 months). rachel.js: a product_query named by "term"/"label"
  gets it as its name (it read as empty -> generic recommendation). Scenarios 156 (slack), 157 (plain);
  qa/unit/slack-nov18.test.js. alternatives-anchored no longer requires Far Niente (its Chardonnay left the 10010 catalog).
- Slack bold brief fields + placeholder stock race (Nov 19, DC on Slack, Compass Group, Jacksonville 32216): "• *Customer:*
  Compass Group" / "• *Headcount:* 1000 ppl." / "• *Menu:*" (Slack bolds the label) were read as list lines by
  original-compare.js parseRequest -> [list-reconcile] added 7 "products" -> "Customer:* Compass Group isn't available at this
  store" x7. Now a brief field ("Label: value", stars / underscores ignored; BRIEF_FIELD) or an empty heading is never a
  request line; a drink label keeps its value ("Wine: Josh Chardonnay"); an unknown label stays ("Tito's: 3 bottles");
  Slack's nested ◦ / ▪︎ bullets count. stock.js inv() checks the placeholder store list at decision time (a parallel search
  had flagged the store after Josh Chardonnay's rows came back with 10 -> swapped to La Playa / Kim Crawford -> Black
  Stallion), and the list is re-read when the other process wrote it (mtime). Every channel (/chat + connector list reads).
  Scenario 161 (plain), qa/unit/slack-brief-nov19.test.js.
  DC's follow-up the same day: a product the customer NAMED (a line with match + brand words, search-match keyOf) is never
  budget-upgraded — all three shopping-agent upgrade passes skip it ([shopping-agent] upgrade SKIPPED ... the customer named
  it; "Josh Cabernet" had become Josh Cellars Reserve Paso Robles); only generic lines / event slots upgrade. A beer line with no
  size / pack / single / keg asked sorts a PACK before a single can or bottle, right after the fit score (functions.js
  beerPackFirst, [buildPackage] beer packs first; "Michelob Ultra" had become 21 x a 25 OZ Can). Scenario 161 checks both.
  Also: "FL 32216" in a typed address was read as a FLOOR by address-extract.js UNIT (fl.) -> the echo "6426 Bowden Rd, FL
  32216, Jacksonville, FL 32216" (every Florida address typed with state + zip); a unit is never a 5-digit number now.
- Nov 20 Slack review (DC, "With A Twist", Coral Springs 33071, 100 guests / 3 h, lemon drop + triple sec), every /chat channel.
  "100, 3 hours, 6 per person" answering guests / hours / total budget was built as 6 DRINKS a person, no budget ($1,756), and
  "the budget is 6 per person" became a $6 TOTAL (PARAM-CHANGE OVERRIDE) -> failed build -> "per person or per drink?". Now
  rachel/per-person-budget.js perPerson (money cue or hours in the message; "N drinks per person" never) -> rachel.js budget =
  N x guests, a drinks_per_person equal to N removed ([per-person-budget]). Fuzzy fallback: a generic type phrase (triple sec,
  simple syrup, lemon / lime juice, sour mix, club soda, tonic, Irish cream; rachel/type-phrase.js) keeps only products of
  that kind ("Triple" matched Alizé Triple Melon Liqueur; triple sec may stand in as Cointreau / curaçao / orange liqueur;
  [doSearch] fuzzy fallback REJECTED for type phrase). A generic "White Wine" / "Red Wine" line is exact when the pick is that
  kind (drink-type.js; was "Frontera Chardonnay (no white in stock)"). instructions.js: "Requests:" / "Notes:" / "Menu:" ...
  brief lines and Rachel's basket lines pasted back unchanged are not tasks (no "I haven't done these yet"). saved-baskets.js:
  a leading "no" / "actually" / "ok" before a save / load / list command ("no save the basket" saved nothing). Scenario 182,
  qa/unit/slack-wat-nov20.test.js.
- Nov 21 Slack review (DC, Bellevue WA 98004, Equinix: 4 wines x 3 + beer styles, 35-40 guests, 3 PM-6 PM), every /chat
  channel. (1) applyBasketSubstitute ignored opts.qty when nothing was replaced: the edit reader's "Add 3 bottles of La
  Crema" went in at 1x (also stock picks) — now the count given is used ([confirm-substitute] no original — the count given).
  (2) "remove X and replace it with Y" (Y not shown yet): edit reader block searches Y in code (rachel/replace-with.js) and,
  with exactly one fitting product, puts it in X's place at the count the message set on every line of X's kind ("3 bottles
  ... for all Wines"), else X's ([replace-with]); was: X removed, Y only offered. (3) The recommendation intent searched only
  "beer" for "lagers/pilsners, IPAs, wheat beers or Kölsches, stout or porter" + NA, and Rachel said the store had none —
  rachel/beer-styles.js: one search per style named, rows whose NAME carries the style word, beer only, plain before
  flavoured, 3 each, grouped by `style`, styles_not_found said plainly ([recommendation] beer style "X"). (4) buildPackage
  beer lines naming 2+ styles ("lager pilsner beer", "wheat beer kolsch") or Kölsch were not style lines -> Black Raven
  Light Pilsner LIME and a fuzzy "wheat" hit, Heublein Wheatley VODKA Dirty Martini; now beer-styles.js handles them
  ([buildPackage] beer styles line), a style line's pick is exact (no "not an exact match — this is stout"), flavoured beers
  last. (5) A category the customer fixed (every wine line counted) gives its servings; the rest of the event's drinks go to
  the open categories ([buildPackage] customer-fixed categories give N of M drinks) — the beer had kept beer's 24% share
  (~108 drinks for 40 guests). (6) "how many total drinks?" / "is this enough for 35-40 people?" / "enough bottles to cover"
  were routed show_basket; now rachel/drinks-check.js answers in code from the live basket (wine 5 glasses, a pack = its
  units) against 2 + 1/hour, guests / hours from the message first ("35-40" = 40, "3 to 6 pm" = 3 h); short = a concrete
  top-up (cheapest drink first, round-robin, never NA, never a category the customer fixed: "the rule is 3 bottles of wine
  per type"), state.pendingDrinksTopUp, a yes applies it ([drinks-check]). (7) The fact reader's bottle_price from a pasted
  line's own price ("— $23.09 ea") is dropped (fact-reader.js bottleShape; it capped the build's wine at $23.09).
  (8) instructions.js: a pasted option pick that is now a NEW basket line is done, and a pack size ("6x 12 OZ") is never a
  count ("I haven't done these yet" under three swaps that were made). (9) LOW WINE TIER (tier_warning) skips wines the
  customer named / counted ("La Crema at $8.39 is below the $12 floor ... $14 more budget"). (10) A fresh-start turn held
  as a self-contained request no longer says "Please send your request again". (11) cta.js denumberBasketLines read a pack
  size ("— 6x 12 OZ") as "6x Product" and stripped a numbered options list's numbers (1-5 gone, "6." kept, "the Kölsch
  (#3)"). Scenarios 185, 186. The drinks sentence's
  total is the basket's REAL count (DC: "state the real count"; package-facts.js — was dpp x guests, 180 drinks read "about
  200"; per person stays a whole number; Voiceflow's own BuildPackage.js still prints dpp x guests). Catalog data: La Crema Sonoma Coast Pinot Noir is $8.39 in the 98004 catalog (market ~$20+, catalog data).
- Nov 25 Slack review (DC, Compass Group, Jacksonville 32216: the Nov 19 proposal PDF attached with Slack-italic change
  bullets), every /chat channel. (1) The file reader (server.js transcribeOrderImages) was given the message and APPLIED the
  edits while transcribing ("Invoice ... with user-requested modifications applied", Prosecco 197, beer counts it worked out);
  then the typed edits ran again. It no longer sees the message — the file is copied as printed ([vision] the message text ...
  is not shown). A file + typed CHANGES (remove / add / reduce / change / "from 50 to 30" / already have; not an order command)
  = the file's list is built alone, then the typed text runs as its own /chat turn on that basket (internal POST,
  file_followup_of) and the reply is both, "— Now your changes —" between ([order-file] the changes ran on the file's list).
  (2) original-compare.js notAProductLine: markdown stripped before the instruction test, 16+ words or "they/we ... have /
  need / decided" = prose — "_Remove Josh Cellars Chardonnay from proposal_" was re-added as 1x Josh etc. (3) on-hand.js
  inlineOnHand / removalAllowed: "they already have 7 cases of White Claw + 15 cases of Yuengling, so remove these" removes only
  a line that IS one of those or that the message names — edit-reader validate and the model's update_quantity qty 0 both
  ([edit-reader] remove L.. NOT applied / [update_quantity] remove ... NOT applied); all refused = said in code ([on-hand] said
  in code). (4) pick-list replace-in-varietal reads two-word grapes as one (Sauvignon Blanc != Cabernet Sauvignon; DAOU SB had
  replaced the Josh Cabernet); several lines of the varietal = the one Rachel's last message named. (5) A bigger bottle in place
  of a smaller line keeps the volume (100 x 375 mL -> 50 x 750 mL; [confirm-substitute] volume kept on a bigger bottle) and the
  pick replies say the qty set. (6) "only suggest 750 ML or above" on lists / alternatives / searches too (min_bottle_ml on
  custom_list, alternatives candidates, state.minBottleMl, buildPackage never the same bottle smaller, the CTA stand-in never
  smaller). (7) A complaint naming the proposal ("you read wrong from the pdf proposal attached") is not a proposal ask
  ([proposal] NOT a proposal ask) and is recorded as unhappy feedback (feedback.js "you <verb> ... wrong"). Edit reader: an add
  of a product not shown drops only that op (-> also search), and "another 167 bottles ... from 50 to 30" = set_qty 197.
  Slack "reset" / "start over" are not logged by the bot (they looked like Rachel dropping the chat). Scenarios 187-190
  (slack, plain, email), qa/unit/compass-nov25.test.js, fixture qa/fixtures/compass-proposal-nov19.pdf.
  Same day (smoke conversational-after-basket / event-serving-mix, failing since Nov 24 nightly): a generic "Beer" event line
  picked Chimay Première Red 4 x 11 OZ with 3 in stock; stock.js similar() needs the same pack and read "Red" as red wine (it
  searched "red wine"), so the line stayed at 3 packs = 12 servings for 30-40. Now a short BEER pick with no same-pack stand-in
  takes another beer pack (its own "beer" search; no cider / seltzer / NA / flavoured) with enough, counted in bottles / cans
  ([stock] SWAPPED (beer, by units): 10 x 4-pack -> 7 x 6-pack).
- Nov 25 evening Slack review (DC: Bushburg 80 Pine St 10005; ezCater - Google 2000 N Shoreline 94043). (1) "3 1L btls of Bourbon"
  = 3 one-litre bottles (original-compare.js parseRequest / namedFromListLine; was read as 1 L -> 2 x 750 mL). (2) A brand CHOICE
  line ("Bourbon (Woodford / Makers Mark)", "Tequila (Lalo, Don Fulano, G4)") is ONE line: rachel/brand-choice.js collapse runs
  after [list-reconcile] on every custom_list (customer message + originalRequest) — the named_products answering it become the
  first brand at the line's count with the rest as np.choices; buildPackage takes the first one carried ([brand-choice],
  [buildPackage] brand choice). The model had put every brand in at the full count ($1,149.83 for a $570 list). (3) menu_build
  "hard_seltzer" / seltzer / RTD categories (or category_brands seltzer) now pass hard_seltzer to buildPackage — the seltzer slot
  had never run on the normal path ("No hard seltzers were available" with White Claw / High Noon on the shelf); the beer share
  is split beer / seltzer, never added on top ([buildPackage] hard seltzer asked for). (4) instructions.js: "Event Date &amp;
  Time:" is a brief field. (5) generate-proposal.js: a "Hard Seltzer / RTD" section (White Claw, High Noon, Truly, Cutwater...;
  checked before the spirit words — High Noon "Vodka" was under Spirits). Scenarios 191, 192; qa/unit/brand-choice.test.js.
- Nov 25 21:19 Slack (DC, Compass Group PDF + bullets, after the PDF fixes). (1) "Add 25 bottles of Banshee" went in at 50 —
  the model's list build added 25, its confirm_substitute merged 25 more: a same-turn duplicate add (no original, the line not in
  the turn's starting basket, same qty) is not added again ([confirm-substitute] ... NOT added again); and the edit-reader block
  now does "add N bottles of X" with nothing shown IN CODE (replace-with.js addsIn -> catalog search, exactly one fitting product,
  [edit-reader] add "X" -> ... searched in code). (2) The Beer / Seltzers bullet was marked handled, nothing changed or asked:
  instructions.js — a category to "adjust / reduce / recalculate" is done only when a line of it changed or the reply asks about it
  (brand words like White Claw are not a category); list-reply.js keeps the "I haven't done this one yet" block and the model's
  own question about something else (the code list reply dropped both); a reply the edit reader would write in code is not, when
  a line of the message is uncovered — the model answers it ([edit-reader] NOT answered in code); lines done in code this turn
  (codeDoneForCheck) are never listed as not done. (3) Client / event date read from an attached proposal PDF (the reader's JSON
  client / event_date -> savedClientName / savedEventDate when empty; [order-file] client read from the file) — DC: "you should have
  read it from the pdf". (4) "Compass Group → you should have read it from the pdf" billed as the client: the proposal answers and
  parseProposalFieldEdit drop Slack bold and an arrow note; generate-proposal.js never prints "* " around the client (the Nov 19 PDF
  read "* Compass Group"). (5) "create the proposal" routed show_basket (0.72) is not routed. Scenario 193.
- Nov 27 nightly triage (42 failing; DC: "if it works in staging move it to prod"). Every /chat channel. (1) The fact reader's
  proposal_request (Nov 25) no longer STARTS the step-by-step proposal flow on its own when the message has no proposal /
  quote / PDF word or carries its own item list (counted lines, the reader's adds, or 4+ bare product lines) — quote emails
  had got "How many bottles would you like on the proposal?", "Rebuild it with only ..." / menu briefs "client name?"
  ([proposal] model read a proposal ask — NOT started in code). (2) A request sent in reply to the zip-mismatch question is
  held and the question asked again ([addr] zip mismatch — a request, not an answer). (3) address-extract findAddress drops
  count lines in front of the street ("Stella 1 case\nCorona 1 case\nDelivery address: 425 W 53rd St"). (4) A pick whose qty
  comes from a line removed earlier converts that line's packs, not the request line's (8x -> 4x 12-packs). (5) Edit reader:
  no set_qty without a count in the message; a list heading / a removal line its removals cover is not "uncovered".
  (6) PRICE SWAPS never run when the price is for a named replacement ("replace the Veuve with a prosecco around $30");
  price-swap onlyPriceAsk checks a sentence's other asks with the price taken out. (7) stock.js: a short beer keeps its
  style (label, else the pick's: IPA stays IPA), a short whiskey keeps bourbon / rye / scotch / Irish. functions.js
  QUANTITY-FIRST never downgrades a beer STYLE line to another style (Oktoberfest -> Budweiser). (8) instructions.js:
  forward headers, a sign-off name, a bare date/window line and "We would like to submit a new ... order" are not tasks.
  (9) A counted list that asks to be sized for an event ("create a menu for 100 people ... only beer and wine") gets the
  mix question / list_scale again (the Nov 11 counted-list guard had caught it); the list's own drink kinds are kept when
  the customer limits them in words. (10) proposal-options matches a group to the line LABELED with it (a stand-in line).
  (11) rachel.js: a beer recommendation with no query gets the customer's words when they name beer styles; a
  product_query of only style phrases becomes that recommendation. Stale tests fixed for catalog / date drift (1 Rockefeller
  Plaza is 10020; no Cakebread Chardonnay in NYC; Hess Allomi Cab carried; Budweiser 30/36 gone at 02110; past dates).
- Nov 30 Slack review (DC: Sancerre at 1076 Madison Ave 10028; Ruffino at 11 Madison Ave 10010, order
  BEVVI-AI-INFO-20261130-141829 placed for 1 bottle when "2" was said), every /chat channel. (1) A one-line cart's confirmed
  qty beats state.lastDetectedQty (an OLDER message's "1 bottle") at checkout ([order] quantity N from the cart line); the
  "How many bottles?" answer clears it and saves the basket ([qty] X set to N). (2) Text after the time at the known-contact
  step ("tomorrow at 4 pm est") that is only a zone / date is not the driver note (rachel/time-tail.js noteAfterTime; "est"
  was the delivery instructions and the driver question was skipped). (3) An empty model body before a CTA gets "Got it."
  (4) At the address question a short drinks request ("need 1 bottle of X") is held, never geocoded (server.js REQ_SHAPED).
  (5) A pasted option line picks the listed option by its price / exact name (multipick.js matchListedByName message arg).
  (6) add-item: a named producer the store doesn't carry ("Nicolas Idiart Sancerre", product_query NOT FOUND) is said and the
  region's wines listed as options — the "sancerre" synonym search never adds one ([add-item] NOT FOUND ...). (7)
  instructions.js: a stand-in line answers the request it is labeled with (label / match.asked), and "want to order" alone is
  not a task. Scenario 204 (plain), qa/unit/slack-nov30.test.js.
- Nov 30 evening Slack review (DC: Equinix saved basket, Bellevue 98004 -> order BEVVI-AI-INFO-20261130-210100; Kin Euphorics;
  Compass proposal), every /chat channel + the connector's search. (1) product_query matched a hyphenated name literally ("Kendall-
  Jackson Vintner's Reserve Chardonnay 2024 750ML" -> only the KJ Cabernet, dropped by relevance -> NOT FOUND): the saved-basket
  load said "out of stock" and "its in stock .. check again" said "confirmed not carried"; now a NOT FOUND hyphenated query is
  retried unhyphenated ([product_query] hyphen retry; buildPackage doSearch already did). (2) "check again / search again / it's
  in stock / it just got added" within 30 min of a not-found search re-runs that request and the model is told to search
  (rachel/recheck.js, server.js CHECK AGAIN, [recheck]; "check again" had got "I've already searched twice" with no search, the
  product added minutes before); a saved-basket line left out sets that request too. prompt.md: never "confirmed", never guess
  why a later search differs. (3) A saved line left out is recorded in removed-lines.js (30 min); a pick of that same product
  takes its qty ([confirm-substitute] ... is the line left out / removed earlier; was 1x + "How many bottles?"). (4) The answer
  to "How many X would you like?" worded "add 3 of them" is X's TOTAL (edit-reader.js askedQtyLine in validate + prompt; was
  1 -> 4). (5) The "PDF doesn't include this change" note is never added to an order-placed reply (placing empties the cart).
  (6) A saved basket's client is cleaned on save / load and in the proposal-ready reply (saved-baskets.js cleanClient; "Client:
  * Compass Group" from a Nov 25 save). (7) The edit-reader "How many" close says "packs" for a pack product. Scenario 206,
  qa/unit/slack-nov30-evening.test.js.
- Slack "Label: N × size" lists + size cover + wine kind / appellation (Dec 3, DC on Slack, 60 E 42nd St 10165), every channel.
  "*Ketel One:* 3 × 1L bottles" was read as ONE litre (-> 2 x 750 mL with Ketel One 1 L on the shelf), "*Prosecco:* 5 × 750 mL
  bottles" became a product "bottles 750mL" (UNAVAILABLE + a pending stand-in), the list was said to have "no quantities", and
  "Beer / Wine" was "I haven't done this one yet". original-compare.js labelCount ("<label>: N [x] [size] [bottles]" -> "N x <label>
  <size>"; never a brief field "Guests: 40") in parseRequest + namedFromListLine; "24 pack of Stella" = 1 x Stella 24-pack;
  order-wording counts those lines; instructions.js CAT_HEAD ("Beer / Wine", "Spirits & Mixers"). A size not carried is COVERED
  with the same bottle in a smaller size, rounded UP (DC: "offer more of the smaller size to cover the quantities"; 3 x 1 L -> 4 x
  750 mL, 1.75 L -> 3 x 750 mL; was rounded: 2), also when the line's category guess differs (Campari filed as wine). product-match
  fit: a colour / "wine" word the product already is (drink-type.js on name + varietal + region) is not missing ("Sancerre White
  Wine" -> La Scolca Gavi "White Label" over Marie du Lac Sancerre), and an appellation asked alone is the REGION / appellation,
  never the grape field (Binyamina The Cave, Israel, varietal "Bordeaux Blend", was the Bordeaux). A stand-in search that finds the
  product itself (Hendrick's for "Hendricks 1L") is exact, no "isn't in stock" note. Scenario 214 (154: 3 x RumChata 750 for 1.75 L),
  qa/unit/slack-list-dec3.test.js. Same day: the same list sent again got "I haven't done these yet" for every line whose basket
  line was already right (instructions.js counted a list line done only when its line CHANGED); a plain list line (no change
  verb) is done when the basket has its line at the asked count, with no count, or as a stand-in shown with its reason; a NEW
  count on an unchanged line ("6x X" with 4x) stays a task.
  Same day (DC's email "Please see the request. I am over 21. The FBO is KTEB." + "1 x Dom Perignon Champagne"): the context line
  (the age answer cut out of it) was "I haven't done this one yet". instructions.js allContext: a line whose sentences are only a
  pointer to the request ("please see the request / below / attached"), a statement with no request word ("The FBO is KTEB", "I am
  over 21") or an empty fragment is not a task. Scenario 216.
- Dec 4 Slack review (DC, Foodie For All 300 Park Ave 10022; iCapital order BEVVI-AI-INFO-20261204-185623), every /chat channel.
  "show me these items" with a file's list is answered by the list (instructions.js SHOW_ASK). "place the order" right after the
  order summary = yes ([order] ... at the order summary = yes). add-item: the one product carrying every asked word is added at
  the count, no vintage confirm ([add-item] exact fit); an add-item options list sets lastShownProducts and its count
  (pendingAddIntent.qty) goes to the pick; the fact reader's count when the classifier has none. A stock-short pick on one line
  of a longer message adds the short bottles, the rest goes on ([stock] the rest of the message goes on). "For the X
  replacement ... which would you like?" = the pick replaces X's line (swap-target.js; basket-line.js counts the line's label).
  functions.js: stripSizeFromSearchTerm reads "750ML" (was case-sensitive); a sized search with 1-2 rows merges the size-stripped
  search ("Jameson Irish Whiskey 750ML" found only Triple Triple); a fuzzy stand-in in another size puts its own 750 mL first.
  The model's own "Done! Here's what changed" under the code's list is removed. Scenarios 226-229, qa/unit/slack-dec4.test.js.
- Dec 4 email, later (DC, same Foodie For All thread: "it could not swap out the quantities, it added more quantity.. also it could
  not find cheaper rose when I asked it to"; then "I really dont want the regex screwing this up" -> rule 11). Every /chat channel.
  All of it is the MODEL's reading, the code checks numbers and acts — no wording patterns:
  (1) PART SWAP: the edit reader now gets the customer's last 3 messages (server.js earlierCustomerMessages -> erCtx.earlier);
  its prompt: a part-move with nothing chosen yet changes nothing; the pick that completes it adds the product AND lowers the
  lines it comes out of. validate() lets such a set_qty (no count in the message) through only on numbers: the line goes down,
  the reading adds a counted product, total drop <= the count added ([edit-reader] set_qty ... the part an earlier message moves).
  (2) CHEAPER: fact-reader key cheaper {kind} (enum) -> server.js [cheaper] scripted product_query of that kind (producer "",
  cheapest, still for wine kinds) under the cheapest cart line of that kind, narrate ("[cheaper] the model read a cheaper X ask").
  (3) SEARCH: product_query queries carry the model's producer ("" = a kind / style ask), still, sparkling, cheapest (rachel.js
  tool schema). shopping-agent: producer "" = general ask (no producer-word relevance drop, wine-kind filter, price spread),
  still / sparkling / cheapest from the fields; rachel.js [not-found] skips producer "" queries. No field = the old reading.
  (4) DATES: a date event-date.js's patterns find in a customer text is used only if the fact reader reads a date there too
  (server.js DATE_CONFIRM / confirmDates for every thread email and every chat message; event-date.js setDateCheck; unread =
  the patterns; "[event-date] ... the model reads no date — not used", reader_gap event_date). "1/3 of the white wines" had
  printed January 3, 2027 on three PDFs. (5) A per-bottle limit is the fact reader's (prompt: a product's price the customer
  mentions is not a limit); a saved model limit is re-read by the model once and dropped when it reads none. Scenario 231,
  qa/unit/dec4-email-rose.test.js. Catalog: "Wölffer Estate Wine - 750 ML" $4.39 (10012) is filed as rosé — looks mispriced.

## Dec 5 — open-findings review (F-0349 … F-0405)
- F-0380 / F-0399 / F-0404 ("a bare yes wipes the basket", 3x Dec 4) were DC's Slack `reset`: rachel_slack_bot.py's reset branch
  sent `__greeting__` without logging the text, the greeting asked the age question, and "yes" answered it. Transcripts had
  no row for the reset, so the nightly reviewer saw basket -> "yes" -> new-order menu. Now: a `reset` transcript row
  (action reset) and a bot log line. Dismissed, not a Rachel bug.
- F-0401: "save the basket" right after an order was placed -> "your cart is empty" (placing clears the cart). The save
  now takes the open placed order's lines (placedForReader, within 24h). Scenario 234.
- Order-history bypass (server.js, before the age gate) was a word list ("reorder", "did i order", ...): a basket name
  "Kim Crawford reorder" went to the LLM, which claimed a save. Now the turn reader's asks.order_history decides; the
  list is the logged fallback. Reader prompt: at "what would you like to call this basket?" the reply is the name (save,
  never load).
- Address: "no, use 11 Broadway ..." was stored with "no, " — the geocode text is the reader's facts.address (d5db6e8).

## Dec 7 — "I haven't done this one yet" for a line that was added (apostrophe)
- DC on Slack: "6 Titos 750 ML / 6 Mi Campo 750 ML / +6 Aperol 1 L" -> all 3 lines in the basket, then "I haven't done this
  one yet: • 6 Titos 750 ML  Want me to go ahead?". instructions.js has() matched the keyword "titos" as \btitos\b against
  "tito's handmade vodka" — the apostrophe broke it. has() now drops apostrophes (' ’ ‘ `) on both sides (punctuation only,
  no wording read). Unit: qa/unit/instructions.test.js "apostrophes". One function for every channel (/chat and the email
  quote-edit path, server.js:2328 and :5297).

## Dec 8 — customer insists on a count the store doesn't have: allowed
- DC: "if via email, slack and MCP the user wants to override the quantity but enough inventory is not available, allow the
  change to happen". DC chose: cap first (unchanged), allow on insist. Turn reader asks.over_stock; add-item adds the whole
  count; list / package builds keep a named product's count (stock.js enforce keepNamed). Detail: catalog-search.md STOCK
  OVERRIDE. Staging: "add 500 Tito's anyway" after "only 23" -> 500 in the cart; a fresh "add 500 Tito's" still capped at 23.

## Dec 8 — Sean's "Alcohol Request" email: counts cut to fit the budget, coffee liqueur -> Jägermeister, empty compare
- Quote 1: "Woodford Reserve Bourbon" / "3 × 1L" (x4 spirits) with a $500-650 budget -> 1x Woodford, 1x LALO, 2x Ketel, 2x
  Bulleit. functions.js QUANTITY-FIRST budget fit's last-resort trim cut the counts the customer gave, silently. Now a count
  the customer gave (customer_qty) is never trimmed and a product they named is never downgraded; over budget at their
  quantities -> over_budget_note ("about $924 — about $274 over your $650 budget. I kept your quantities ...") in code
  (rachel.js replyNote; shopping-agent forwards it; connector presentation shows it word for word). Rachel's picks still fit.
- "Mr Black Coffee Liqueur" -> Black Irish (Irish cream, any liqueur near $35) -> stock SWAPPED to Jägermeister (herbal).
  stock.js liqueurFamily (catalog names: coffee / chocolate / cream / herbal / orange / almond ...): a liqueur stand-in and a
  stock swap stay in the family the customer asked (the line's label); none -> "<family> liqueur" searched -> not carried.
- "don't change the quantity from the original ask. Bump ... all to 3" -> an EMPTY "Your original request vs the current quote"
  (server.js OC.isCompareAsk matched "original ask"; parseRequest reads no lines from "Name" / "3 × 1L" layouts). The compare
  route is now the model's (asks.compare_original and no ops; the pattern is the logged fallback); the "make the changes" yes
  too; originalRequestFor() uses the fact reader's adds when the layout gives no lines; an empty compare is never sent.
- "Keep the Woodford, LALO ... all at 3" was read by the fact reader as unit_corrections -> quote-edits "Not in the quote, so
  nothing to change: 3 bottles/cans of Woodford ..." — prompt: a plain count change / keep is never a unit correction.
- The edit reader was skipped while a stock offer was held (state.pendingStock): "keep LALO at 3" after the LALO stock note
  went to the LLM ("I'll keep LALO at 3 ... when we rebuild"). Now skipped only for a PICK of the offer (turn reader
  pick_option); an applied edit drops the stale offer. Scenario 237 (email), unit stock.test.js "liqueur".

## Dec 8 — Slack checkout ignored "Name: / Phone: / email:" (Bill Zacchi), plus the tip and delivery fee in it
- DC answered "Ordering as Inge Pham-Swann ... — tell me if any of that should change" with a labeled block: Name / Phone
  <tel:...|914-262-5520> / email <mailto:...|...> / Tip: $0 / Delivery Fees: $125 / date / time / driver note. The order stayed
  under Inge, the tip was asked again, delivery stayed $25; at the summary the same block (and "Name: Bill Zacchi" alone) got
  "Please confirm".
- (1) Slack's tel / mailto links made every model reading fail its quote check: /chat now unwraps them at the entry, for every
  reader ("[chat] Slack phone / email links unwrapped"). (2) order-reader.js chat prompt: a name / phone / email given as the
  order's details is the CUSTOMER contact even when the driver note says to call that person (it was filed as on_site).
  (3) details step: fees in the answer are applied (fact reader first, applyFeeCommands(state, text, modelFees)) and the tip
  is not asked again. (4) confirm step: a contact change is the model's (turn reader order_details + order reader values);
  the change-verb word pattern is only the no-reading fallback; fees in the same message go on to the fee block.
  Scenario 238 (summary step); the "Ordering as" step checked by hand on staging (QA identities have no saved contact).

## Dec 8 — "I haven't done this one yet" is no longer shown to customers
- DC on Slack: an event brief's "*POC*: Kaitlyn Reno, (510) 409-1523 -kreno@..." came back under the budget question as
  "I haven't done this one yet: • POC: ... Want me to go ahead?" — "very confusing"; "it doesn't have to tell the user what it
  hasn't worked on". server.js callRachel: instructions.js unaddressed() (a word-overlap test that flagged contacts,
  headcounts, budgets and headings for months) is now LOGGED ONLY: "[instructions] UNADDRESSED by the reply (logged only, not
  shown)". The model is still told to handle every instruction. Scenario 239; 193 no longer accepts the note.

- Dec 10 (DC on Slack, 10036), three fixes, scenarios 243-245:
  1. "can you clear the cart" removed the lines one by one (edit reader) and kept eventParams, so the next "1 Scotch, 1 Bourbon
     ... budget $800" was rebuilt from the old "3 reds + 3 whites" (PARAM-CHANGE OVERRIDE / "restored wine:red wine") and the
     wines came back on every rebuild. server.js edit reader: every line removed = clearCart(); a whole category removed is
     dropped from eventParams.named_products too ("[edit-reader] wine taken out of the basket — dropped from the event request").
  2. "3 reds and 3 whites, all unique bottles ... not less than $50" -> 3x one Caymus + 3x Gavi $21.99. fact-reader
     distinct_bottles (model) -> rachel.js "[distinct]" splits each counted kind line into one line per bottle; buildPackage:
     a generic line in a per-bottle range skips the better-fit retry, a retry never leaves the range, and a DUPLICATE generic
     line widens to its unbanded pool, then searches the colour's main grapes (drink-type.js type check, same range).
  3. "i like all the bottles.. create a proposal" after Rachel listed picks -> PDF of the old 2-line basket (edit reader ops []).
     edit-reader.js prompt: taking ALL listed products = add every one (replacing the lines they were picks for).
- Dec 10 (DC's Dec 9 Slack sessions), four more fixes, scenarios 246-248 + list-reply unit test:
  1. "7 Times Square, Floor 23rd Floor ... 10036": Google answered with the tower's other address (155 W 41st St, 10018) and
     Rachel asked 3x. server.js: a different house number from Google keeps the typed address (both the address step and an
     address change); "the same address again" = same street + zip (sameStreetAddr); "Square" etc. count as street words in the
     request-vs-answer check; a kept multi-line address is stored on one line.
  2. "Veuve Clicquot yellow label" (not carried) listed 8 Yellow Tail wines: shopping-agent product_query never searches a lone
     colour word without the producer.
  3. "3 x Veuve Clicquot" became 3x La Grande Dame 1998 ($236.49) silently: buildPackage "PRICIER CUVEE" — a brand-only line
     whose pick is > 2.5x the brand's web market price (catalog-guard) is kept and shown as not exact, with both prices.
  4. The Hibiki stock shortage was said twice (code note + model's question): list-reply.js compose drops a model question about
     a line the code's note (state.replyNote) already covers.

## Dec 10 — "place the order" answered with a PDF proposal (DC, Slack)
A proposal PDF sent as a list ("Here are the bottles that I want") makes the session corporate, so the built basket ends
"Want a PDF proposal for this?" (basket.offer_proposal). "place the order" / "I want to create an order" read place_order,
and the CTA check counted place_order as a yes to ANY offer -> "continuing as a proposal request" -> event-date question + PDF.
server.js: a place_order reading (without proposal) to basket.offer_proposal is not the offer taken; it routes as an order
(log "an order, not the PDF; routed as an order"). Scenario 249-place-order-not-proposal (fixture salesforce-proposal-dec10.pdf).
Also: 47-add-confirm-costly no longer pins Opus One 1.5 L $1,099.99 (gone from the NYC catalog; 750 mL $577.49 is offered).

## Dec 10 — "Ketel One 1 x 1L btl" became 2 x 750 mL; swap lost the 1 L; basket re-listed as options (DC, Slack)
1. original-compare.js parseRequest: a count x bottle size AFTER the name ("Ketel One 1 x 1L btl", "Lalo 2 x 1L btls") had no
   count, so list-reconcile turned the model's correct qty 1 / 1L into an AMOUNT (1000 mL) -> size cover 2 x 750 mL; "I asked
   for 1 L bottles" then resized at the same volume -> 2 x 1 L. Now read as N x <name> <size> (ml / L only; "24 x 12 oz" = pack).
2. server.js add-item: a swap with no size stated keeps the replaced line's size (model's replace_named line); "how about
   Martini Rossi" for the 1 L vermouth line was a 750 mL. Log "[add-item] swap keeps the replaced line's size".
3. list-reply.js: a numbered list in the model's reply that only repeats the basket lines is dropped (was kept as options and
   the reply ended "Which one would you like?").
Scenario 253-count-x-size-list-and-swap-size (10804).
4. (same day) Resizing back to the size the list asked for used the volume, not the list's count: 2 x 750 mL -> "I asked for
   1 L bottles" -> 2 x 1 L (list: 1 x 1L). server.js SIZE ONLY: the original request's counted line for the product in that
   size sets the count ("[size-only] ... the customer's list asked N x ... mL"); the reply says "with the counts from your
   list". Scenario 254-resize-back-to-asked-count.

## Dec 10 — delivery date / time re-asked five times ("December 12th between 12-4p est") (DC, Slack)
Only the FIRST answer to "What delivery date and time?" (the contact-offered turn) was read by the order reader; every later
answer went to chrono alone, which reads no hour in "12p" / "12-4p" and gave "Could you give me a specific delivery date and
time?" each time. And the reader's own time ("12p") was handed to chrono as written.
- server.js details step: every answer while the time is not validated is read by the order reader (readChatOrder) first.
- order-reader.js: start_time keeps the range's am / pm ("12-4p" -> "12pm", "11-2p" -> "11am"); "12p" -> "12pm" (format).
- validateDeliveryTime: "12p" / "12-4p" formats normalised for chrono (mechanical); a date alone lists that day's windows and
  keeps the date (orderData.windowsDate) for the time answer; the zone question shows the date ("12pm on Sat, Dec 12").
Scenarios 255 / 256.
