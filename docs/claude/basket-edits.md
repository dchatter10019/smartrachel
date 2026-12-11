# Basket building and edits: lists, picks, stand-ins, swaps, add vs replace, on-hand, saved baskets

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- Order words that are NOT a checkout (rachel/order-wording.js, every /chat channel; Oct 27 connector, DC): a negated order
  ("do not place the order yet") or a message carrying its own 2+ item list ("Here is what I want to order:" + bullets /
  "A x2, B x1") never starts or restarts checkout and is never a "yes" to the checkout CTA (cta.accepted) — the list is
  built (replacing the basket) and the reply offers the order ([order] order wording NOT a checkout). Was: checkout ran on
  an OLD saved basket ($1,175 of other wines) and "clear the basket, rebuild with only..." looped on the tip question.
  Scenario 108.
- A message that is ONLY a product list is built IN CODE (DC, Oct 28: "make this behaviour deterministic"): order-wording.js
  listItems reads the lines (original-compare.js namedFromListLine, bullets / "2 x X" / "X x2", or inline "only: A x2, B x1")
  -> callRachel passes scriptedToolCall -> rachel.js runs that ShoppingAgent custom_list through executeTool with no model
  call ([list-build] / [rachel] scripted ShoppingAgent call), recorded as an ordinary tool turn; the reply is list-reply.js.
  Left to the LLM: a question, event words (guests/hours/budget), proposal/quote, on-hand stock, swaps/removals/
  alternatives, "->" notes, a "case" line, a line the reader can only file as a "mixer" (unknown brand: "Stella Artois
  12 pack"), email threads, an active event (eventParams.guests), checkout/proposal in progress. Scenario 110 (plain).
- Beer counted in single bottles / cans (Nov 14, DC forwarding Eterra Kitchen): "IPA – 48 bottles/cans" was priced as 48 x
  Goose Island 12-packs (576 bottles, $1,535.52); "we need 48 bottles not 48 cases. Make the update and send over a new
  updated proposal" got the same PDF back; and 15 Pinot Noir (10 Belle Glos + 5 Etude, split by stock) both swapped to
  Underwood ended at 5. Now, every channel: rachel.js [list-units] flags a beer named_product whose own list line counts
  bottles/cans (no case/pack word) -> buildPackage np.unit_count -> qty = ceil(units / pack) ([buildPackage] units:);
  quote-edits.js reads "N bottles/cans [of X], not [N] cases/packs" (units edit -> the pack line of that beer / with that
  qty / the only pack line -> ceil(N / pack), PDF regenerated); applyBasketSubstitute ADDS a removed line's qty when its
  replacement is already a basket line (was: set). Scenario 142, qa/unit/eterra-nov14.test.js.
- A one-result search (product_query / recommendation / alternatives) at or above CONFIRM_ADD_PRICE ($200) is never captured as
  the basket: it becomes pendingAddOffer (confirm) like add-item's offer — a yes / a quantity adds it ([product-discussed] NOT
  captured). With a basket already
  there (F-0095, Oct 30) any one-result search is held as that offer too (was: neither captured nor offered, so "1" was only
  narrated as added); a held offer whose product the LLM already put in the basket is dropped, never added twice. Scenario 116. Oct 22 smoke: "I need an opus" (add_item 0.70 < 0.8 -> LLM search) put Opus One $1,099.99 in the cart at 1x.
- Multi-pick resolver only fires on a real numbered options list + a selection-shaped message.
- add_item routes in code only for ONE item: a second item without a number ("and a case of Stella") defers to the LLM
  (classify-intent.js namesAnotherItem; [add-item] multi-item/multi-name — deferring (names another item: ...)).
  Oct 9: add_item added 1 Tito's (not 3) and dropped the Stella silently.
- "use another / a different <type>" with ONE basket line of that type: the LLM's product_query is rerouted in code to
  alternatives for that line ([swap-to-alternatives]; anchored to its price, the line's own product excluded via
  originals[].exclude). A confirm_substitute whose replacement is the B of the customer's "A -> B" must replace A's line
  (name, label or what was asked): corrected, or refused when A's line already IS B / A isn't in the basket ([arrow-original]).
  (Oct 3: Goldeneye $73 offered first for La Crema; the Provence rosé replaced by Cointreau.) original-compare parseRequest
  reads "5 x Product" lines too (it read only bullets, so the LLM's left-out list lines were never re-added).
- A replacement for a not-carried line (pick from the listed options, or confirm_substitute) REPLACES it at the line's
  planned qty (buildPackage unavailable_qty -> state.unavailableQty; else the qty in the customer's own list).
  Every pick path (numbered list, add-item by name) uses pendingSubFor to find the missing line it replaces.
  The basket line an item refers to = basketLineFor (whole words, most of them) — never a first-word substring.
  "A -> B" lines (Slack sends "-&gt;") are applied in code after the LLM turn when A is a basket line (name, label or
  what was first asked) and B is ONE product just shown (size-matched); else the LLM's question stands ([arrow-swap]).
  A reply that only SAYS a swap was made (basket untouched) is flagged "I haven't done this one yet" (instructions.js).
  A list line whose pick has only part of the name searches the missing words and says "<product> is in stock too" —
  never a false "no X in stock". Two brands' words, one product each: the LATER word wins ("Remy Cointreau" =
  Cointreau, Remy Martin noted). A spirit-type word the brand implies is not missing ("Grey Goose Vodka" = Grey
  Goose 750 ML) unless the product adds words of its own (Patron XO Cafe is not "Patron Tequila"). A basket change after a proposal says the PDF is stale.
  After ANY basket change the reply lists the whole basket (2+ lines; appended in the CTA layer if the reply didn't);
  a 3+ line basket's follow-up offers order OR proposal. A price in a pick ("$24.14") is never a quantity.
- Distributor-style lists (Oct 29, Sean's Premier 360 email, F-0114..F-0121): a bare "NA" word = non-alcoholic (drink-type.js
  isNA), and a stand-in keeps alcoholic/non-alcoholic for EVERY line, typed or not (was: "APLOS NA CHILI MARGARITA" ->
  Cutwater Tequila Margarita, "GHIA NA ... LIME" -> Bud Light Lime); an NA line with no NA stand-in is unavailable, said.
  "VRTY" = variety, "XPRSO" = espresso (product-match SYN), "FZ" = oz in pack sizes ("12X11.2FZ"). Pack containers are
  compared in mL (4x100ml = 4 x 3.4 OZ, kept); same count + a near container size = kept and said ("12 x 12 OZ here — 12 x
  11.2 OZ isn't carried"); the exact asked pack among the candidates wins; only a BIGGER pack of the same product here =
  that pack, enough for the units asked, said ("12-pack, not 8"). A canned line's stand-in is a can when one fits. The
  "look for an alternative?" CTA names the item or the count ("alternatives to those 5 items?"). A "Client is: X" /
  "Client: X" line in the message or the original request is the proposal client (email-subject.js clientLabeledIn; before
  the subject; every proposal path); "menu" is a generic subject word ("Menu request" named client "Menu"); a labeled answer
  ("Event Date: TBD") is read without its label and TBD/TBA = no date. Scenario 117.
- "N btls of X" lists + liqueur type (Nov 10, DC on Claude Code, iCapital 10165): "2 btls of Woodford / 1 btl of Frangelico /
  3 btls of Prosecco" was read as 1 of "N btls of X" (original-compare.js parseRequest / namedFromListLine), so [list-reconcile]
  re-added the one-word lines: Frangelico as a MIXER (stand-in Master of Mixes Bloody Mary Mix) and a 2nd prosecco. Now
  "N btl(s)/bottles/cans of" is a count, and spirit-type.js has 'liqueur' (word: liqueur, triple sec, curacao, amaretto...;
  brands: Frangelico, Kahlua, Baileys, St-Germain, Cointreau...) so a liqueur's stand-in is a liqueur or nothing. The
  fresh-start note is now added inside the events wrapper (server.js freshPrefix) — customers saw it, but transcripts.jsonl
  and the nightly review did not. Scenario 130, qa/unit/list-reconcile.test.js.
- Specific bottles = no event questions (Nov 11, DC on Claude Code: "When I am asking for just specific bottles don't ask for
  how many guests etc"). A new chat's "Can you swap this menu with the following items * Bacardi Rum * Angel's Envy ..." got
  "how many guests / hours / budget?" twice; picks copied from the search ("Bacardi Gold Rum 750 mL — $19.79") got "how many of
  each? is this for an event?". Now order-wording.js listItems(msg, {emptyBasket}) builds a named list with NO counts in code at
  1 each (list.uncounted -> replyNote "You didn't give quantities, so I put 1 of each"); on an EMPTY cart swap words and priced
  lines count too (with a cart a swap / a pick stays with the LLM, never replacing the cart); "X is good to go" / "A or B" (first)
  read; rachel.js [named-list] note for the LLM path. original-compare.js cleanPastedLine: Rachel's own pasted lines ("2x X - 750
  ML — $48.94 ea = $97.88", "24 x 12 OZ — $62.99/case", "(This is in addition ...)") lose prices / notes, "24 x 12 OZ" = a pack;
  beer brands / packs = beer, Cab Sav / Sav Blanc = wine (also product-match SYN), "White Rum" / a wine-cask bourbon = spirits,
  an uncounted 750 mL wine/spirit line = that bottle (not an amount). serving-mix countedLines cuts prices first (a pasted
  proposal was asked the mix + duration). buildPackage: no size asked = a half bottle (187-500 mL) never beats a full one
  ("Casamigos Tequila" -> the 375). Fees: tax-command fees reads the number first ("a 8% service charge", "15% tip", "$50 tip",
  "8.875% tax"); a fee in the proposal client/date answer is kept ("12th Nov 2026, The Service charge is 8%"; [proposal] fee in
  the date answer); a fee in the proposal ask keeps the flow going ([fees] set with a proposal request); "porposal"/"propsal" = a
  proposal ask; the LLM's generate_proposal gets service_rate / tip_rate / tip_amount / delivery_fee in its schema, its invented
  names (service_charge_rate, 8 for 8%) are mapped and kept for the session, and session facts list the customer's fees (it
  had said "the template uses a fixed service charge"). confirm_substitute: a pick the customer called "in addition / as well"
  is added, never a replacement. A turn that hits 10 tool iterations with no text shows the last basket ([rachel] hit 10
  iterations). instructions.js: a list's heading line ("I need the following") is not a task. Scenario 133,
  qa/unit/connector-nov11-bottles.test.js.
- Edits to a quote the customer has (remove lines, "all beer in bottles", "only 1 case of X") are applied in
  code (quote-edits.js; email sessions or sessions with a proposal), listed back, PDF regenerated. An edit that
  also ADDS items goes to the LLM. An email quote request's reply + PDF are always built in code.
- Stock the customer says they already have ("we have the below inventory from last time") is never ordered:
  on-hand.js -> state.onHand, dropped from custom_list/menu_build in rachel.js ([on-hand] DROPPED) + noted (DC). A generic line
  ("4 white") never picks an on-hand product while another fits (np.avoid -> [buildPackage] on-hand product(s) not picked).
  A generic type+size line ("tequila blanco 1.75L") gets a MID-priced product (median of the size matches, DC);
  "a case" with no count = 24 units (a 12-pack is fine, DC); not wine/spirits. Plain water ("bottled water case") = the store's plain
  still water ([doSearch] plain water; a 24ct pack first for a case), never a word match (Oct 4: FIJI left SF and "Bottled"
  found port/bourbon). A requested pack not carried, with a smaller pack of the same product + container here, takes enough
  of those ("Stella 24 x 11 oz" -> 4 six-packs each; [buildPackage] pack:; a container within 10% counts, 11 vs 12 oz). The
  container the customer names (bottles / cans) wins over the other of the same brand ([buildPackage] container:; the brand
  is searched when the top-3 fuzzy fallback lacks it; never an NA 0.0 row; Oct 7: 4 x 12-pack CANS for "24 x 11 oz Bottles"
  with the 12pk Btl on the shelf); "lager"/"ale" the brand implies is not "missing" (no false "no lager in stock"). A PICKED
  pack stand-in keeps the units too (pack-standin.js in applyBasketSubstitute, every pick/swap path; with no original named,
  the customer's own counted pack line of that brand is the original): 2 x 24-pack -> 4 x 12pk ([confirm-substitute] pack:;
  Oct 5: the picked 12-pack went in at 1x). A smaller stand-in for a not-carried
  line makes up its volume (Lemon Juice 1L -> 3 x 375 mL). A pick replaces the pending not-carried line of the same
  kind (pending-original.js) — never pendingSubstitutes[0]. "N/A" = "NA" = non-alcoholic; "Brewing"/"Winery" are filler.
- Every ready turn, before anything reads the basket (basket-hygiene.js, [basket-hygiene]): on-hand lines (state.onHand
  + the original request) are dropped and the customer told; a pending not-carried item whose same-kind line is in the
  basket is cleared (a line labeled with ANOTHER request item never counts); a saved client with the sender's
  signature glued on is cleaned ("Goody Dipanjan Chatterjee CEO |" -> "Goody"). An on-hand product the customer CHOSE in
  a later message ("4x Conundrum White -> This is good", "so 4 The Prisoner") is released (on-hand.js releasedBy ->
  state.onHandReleased) and never dropped; "remove X" / "we have X" never release. A line with keepOnHand is kept too.
- "Compare with my original request" is answered IN CODE (original-compare.js, [original-compare]): each requested
  line vs the basket (one basket line per request line, volume or units; a pack size not in the catalog name is
  CHECK, never guessed), on-hand listed as not ordered, extras listed; quantity fixes offered and "make the changes"
  applies exactly those. The LLM ignored the same table when given it as fact (Oct 2). Notes on the customer's OWN
  request lines ("• <request line> -> not both / doesn't look right", requestNotes, [request-notes]) are answered in
  code too: "A (or B) -> not both" keeps A (their first choice) and removes B, flagged lines shown first, then the
  comparison. An "-> answer" that wraps onto the next line is one line (instructions.js joinArrowWraps); a verdict
  ("doesn't look right", "not both", "wrong") is never read as a swap.
- custom_list named_products are checked against the customer's own list lines in code (original-compare.js
  reconcileNamed, [list-reconcile]): a line with an amount and no count ("3L mango purée", "1L lemon juice") is
  np.volume_ml — any bottle size, buildPackage sizes the qty to cover it ([buildPackage] volume:) instead of
  UNAVAILABLE (size mismatch); a counted line keeps its count; a list line the LLM left out is added (on-hand lines
  never). The customer's spelling still matches ("Budlight" = Bud Light, "Michelop", "Pumkin", "Ice tea" = Iced; a near
  spelling ranks below an exact word) and an LLM line answers only ONE list line. Instruction / question lines ("can we swap X for Y?", "remove the water case") are never request rows. A pack
  request whose pick has no pack size in its name prefers a candidate that names it (Nixie -> Perrier 8pk).
- A custom_list build on an EDIT turn (add / swap / "add back" wording, not "new list" / "start over") MERGES into the
  basket, never replaces it (basket-merge.js, [basket-merge]): same product = updated, else added; "swap X for Y" removes
  X and Y takes X's qty. (Oct 2: "add back some wine? 4 red 4 white" replaced DC's 14-line Goody quote with the wine.)
- SAVED BASKETS (DC, Nov 20: "save a basket and name it and later retrieve it ... list the basket and date it was created"):
  rachel/saved-baskets.js + server.js SAVED BASKETS (ready state, before the kept proposal / classifier / edit reader / LLM;
  every /chat channel incl. email + rachel_chat — no new connector tool, Voiceflow unchanged). Per customer email (all channels;
  RACHEL_DATA_DIR/saved-baskets.json, max 50): "save this basket as X" (no name -> asked, state.pendingSaveName; re-saving a
  name replaces its lines and keeps created_at), "show my saved baskets" (bullets, never "1." — multipick; items, product
  total, saved / updated date, zip), "load X" / "use my X basket" (each line re-searched at the store for THIS address: price
  refreshed + said, relinked by product_id / UPC / name+size, a line not found = left out + said; a non-empty cart / checkout
  is cleared first; client + fees saved with it restored), "delete saved basket X". A load/delete of a name that is no saved
  basket is passed on unless the message said "saved" / load / retrieve / restore. [saved-basket] logs every decision.
  Slack link markup is read as plain text (saved-baskets.js unwrap; Nov 20 DC: the name "WAT - 707 Roy Moore Rd, Ona, FL 33865"
  came as "WAT - <maps-url|707 Roy Moore Rd...>", was refused, and the MODEL replied "Saved!" with nothing saved); a reply that
  claims a save the code didn't make is replaced by the name question again ([saved-basket] ... REPLACED). Scenarios 162, 181, qa/unit/saved-baskets.test.js.
  Nov 21 (DC on Slack: "show me all the baskets" after a fresh start -> age -> "What is your delivery address?"): the LIST
  needs no store, so it is answered right after the age yes and at either address question (server.js sbListBeforeAddress,
  [saved-basket] list answered after the age question / at the address step); a saved-basket command is held through a
  fresh start; "load X" at the address question is held and replayed after the address. "show me all the baskets" / "list
  all baskets" / "what baskets do I have" are list commands (plural only — "show me the basket" is the cart). Scenario 183.
  Same day (DC: "why would you ask for the delivery address again ... check if all the inventory is available ... offer
  alternatives"): a load with no address in the conversation uses the address saved WITH the basket (server.js sbAdoptAddress,
  after the age yes or at the address question; said on top of the reply; [saved-basket] ... using the address saved with it);
  only a basket saved without one asks. The list shows that address. Each line's stock is checked (catalog in_stock via
  stock.inv: unknown = enough, 0 / missing = out): short = kept at what the store has, out = left out, both said, with up to 3
  similar in-stock products each (stock.similar; searched by the line's grape first, then its type; any price if none in the
  0.5-1.6x band), numbered across the reply -> state.pendingStock {global} -> STOCK PICK: a number adds that product for the
  missing bottles ("in place of" an out-of-stock line); the other lines' options stay open. A short saved-basket command at
  the age question ("load WAT") is held, never a greeting.
  Then (DC: "after the age verification ask do you want to list or load saved baskets or create new order"): a customer
  with saved baskets and nothing held is asked, after the age yes and in the greeting, "start a new order, or load one of your
  saved baskets?" with the baskets listed (saved-baskets.js choiceText; state.savedChoice, 1h). The answer (choiceAnswer):
  "new order" -> the address question; a basket's name / "load X" -> loaded at its saved address; "load" / "show" -> the
  list again, asking which; anything else (an address, a request) is handled as before. No saved baskets = the address
  question as before. Scenario 184.
  Dec 3 (DC: "save with the parameters like number of people ..., number of hours, Date and time and the budget"): every save
  keeps the EVENT with the basket (rachel/basket-event.js eventOf: guests / hours / budget from state.eventParams -> eventFacts ->
  state.eventMemo; date from savedEventDate -> eventParams.event_date -> memo; time from the memo). state.eventMemo = the fact
  reader's reading of each message (new keys event_time, budget {total, per_person}; [event-memo]), cleared with the cart. The
  save reply ("Saved with the event: 40 guests, 3 hours, budget $1,200, December 17, 2026 at 6:00 PM - 9:00 PM"), the list and
  the choice text show it; a re-save keeps saved values the new conversation doesn't give; a load shows it and restore()s it
  onto the conversation (eventParams guests / hours / budget, savedEventDate, memo time — values this conversation already has
  stay), so rebuilds / drinks check / proposal don't re-ask. Baskets saved before have no event. Scenario 212,
  qa/unit/basket-event.test.js.
  Same day (DC on Slack, "EY - May 5 2027": "once I load the basket, make changes, they are not getting re-saved"): "save the
  basket *EY - May 5 2027 - v2*" (name right after "basket", no "as") was not a command; the model said "your basket has been
  saved" twice, nothing was. parse() now reads the name after the noun (not a clause: "and ...", "for ...", "to ..."), and any
  save wording the code didn't take (SB.asksSave) gets the false-claim guard (was: only after the name question) ([saved-basket]
  save wording NOT read as a command). Scenario 213.
- Swap with no known quantity (Nov 20 nightly, pick-plus-question / F-0016: "Instead of the Bacardi I'd like a higher end
  bourbon, same 5 bottles" — the edit reader removed the 5x Bacardi, the Buffalo Trace picked next went in at a silent 1x
  while the reply said 5). Every /chat channel: edit-reader.js validate() keeps a line the customer wants REPLACED by
  something not chosen yet (wantsReplaced: "instead of / in place of / replace / swap (out) / switch" + the line's brand
  words; [edit-reader] remove L.. NOT applied); lines removed in code (edit reader, quote edits) are kept 30 min with their
  qty (removed-lines.js, state.recentRemoved) and a pick naming one replaces it at that qty; nothing known = applyBasketSubstitute
  ASKS "How many X in place of the Y?" ([confirm-substitute] quantity unknown - asked customer; QUANTITY_UNKNOWN to the model),
  never 1. The held swap (pending-sub-qty.js, state.pendingSubQty) lives for the NEXT message only: a bare number on the same
  basket, the replacement still in the catalog, completes it in code; anything else drops it (logged). The model's
  confirm_substitute replacement_quantity is used only when that exact number is in the customer's current message
  ([confirm-substitute] replacement_quantity N ignored - not in customer message). qa/run.py turns may carry `internal:
  {path, body}` (a mid-conversation /internal call). Scenarios 163, 164; qa/unit/removed-lines.test.js, pending-sub-qty.test.js.
- ADD vs REPLACE (DC, Nov 20; rachel/add-replace.js). Nov 17 (DC, Slack, Gen2Fund): "can you add Oyster Bay Sauvignon Blanc"
  replaced 2x Josh Cellars Sauvignon Blanc with an Oyster Bay Rosé — the add-item "replace-in-varietal" (Sep 24) read type
  words from the MESSAGE and took the first line sharing one; applyBasketSubstitute's "only other line of its spirit type"
  (Sep 29) did the same to any add with no original ("add Casamigos" replaced the 4x Patrón). Now the add-item route replaces
  a basket line ONLY when (a) the message has a switch phrase (go with / instead / switch to / swap / replace / change to /
  make it the) and no add word (add / also / too / as well / plus / another), (b) the type comes from the PRODUCT's own name +
  category (Sauvignon Blanc, Pinot Noir... are one type each), (c) exactly one basket line has it — 2+ = Rachel asks which
  (bullets; the next message answers: a line named / "new line" / "keep both", else dropped, state.pendingAddReplace). Before
  all three: a line the message NAMES to take out ("instead of the Grey Goose", "in place of", "replace the Josh", "swap out
  the Bacardi") is replaced even with "add" (reason: named line); named but not in the basket = a new line + "I didn't find
  X in your basket". The add rule's ref keeps the clause, so the catalog search text is cut first (searchRef: "X instead of
  Y" -> X, "replace/swap (out) Y with/for X" -> X; [add-item] search text cut to ...). The route's own adds pass
  opts.newLine to applyBasketSubstitute (no same-type inference; Rachel's own "swap in for X?" question still names the line
  unless the message has an add word; a not-carried line's stand-in still applies). An options list shown by add-item stores
  the message's decision (state.pendingAddIntent: new_line / replace_named:<line> / replace_by_type), applied by the NEXT
  single pick (number or name) instead of the pick path's same-type rule ([pick] from add-item list - applying ...); anything
  else clears it (logged). Other lists, multi-pick and the model's confirm_substitute are unchanged. Logs: [add-item] replaced
  "<old>" with "<new>" qty N - reason: <phrase> / [add-item] added as new line - <reason>. Only messages starting with "add"
  (rule) or classified add_item >= 0.8 reach this route ("let's go with Tito's 750ml for vodka" scores ~0.6-0.7 -> the
  model's confirm_substitute). Scenarios 165-169, qa/unit/add-replace.test.js. Open: F-0296 (model-written swap reply
  invented a price), F-0297 (search "Oyster Bay Sauvignon Blanc" also returns 5 Cabernet Sauvignons).

## Generic list lines keep their budget target; budget raise reaches pricier bottles (Dec 9)
DC on Slack (10010): "3 red + 3 white wines, total budget $500" came back at $290 and "increase the budget to $600" returned
the same list. buildPackage picked whites near the per-bottle target ($63 / $77: Stags' Leap / Far Niente Chardonnay), then
the better-fit retry and the style-word ALTERNATIVE step both searched the word "white" and took La Scolca Gavi "White
Label" $21.99 because its name has the word. The budget upgrade then read only 20 rows of "red wine" (the $60-$100 reds sit
past row 20) so it found the same bottles at both budgets.
Fix (functions.js): a generic line with a budget target (GENERIC_LINE + genTarget, not an alternative) skips both retries —
its kind is already type-checked ("[buildPackage] better-fit retry skipped ... keeps its $X price target"). shopping-agent.js
custom_list upgrade reads 60 rows. Staging: $500 -> $329.91 (Prisoner + Flowers Chardonnay), $600 -> $402.51 (Far Niente).
Scenario 241-wine-list-budget-raise.

## A price FLOOR is not a cap — price swaps act on the model's reading (Dec 9)
DC on Slack (10036), 6-wine list: "the average price of the bottle should not be below $50". The fact reader (model) read
min $50 and state.bottlePrice took it, but PRICE SWAPS (server.js) re-read the message with bottle-price.js's pattern (max $50)
and swapped Caymus $103 / Phelps $71 / Far Niente $79 DOWN to $38-$49 bottles ("every wine is now $50 a bottle or less"), on
both times DC said it. The rebuild in between kept $13-$37 Malbec / Sauvignon Blanc / Pinot Grigio (nothing at $50+ here) and
said nothing: the reviewer's "below the min price" note was dropped as a downsell concern and the list reply is code-composed.
Fix: PRICE SWAPS uses state.bottlePrice when it was read for THIS message (turnMsg), never a second pattern read (rule 11).
price-swap.js: a max >= 99999 is no max; lines under a min are out of the limit and step UP to the cheapest same-type bottle
at or above it; limitText() words the reply ("$50.00 or more"). functions.js: a line kept because nothing of its kind is
inside the per-bottle caps is a not-exact line with the note "nothing at $50+ a bottle here" (list-reply shows it).
Unit: qa/unit/price-swap.test.js (floor). Scenario 242-bottle-price-floor-not-cap.
Follow-up (Dec 9, DC: "I had told you to ensure regex is not used anywhere"): the per-bottle price is now read by the MODEL
first (server.js, fact reader bottle_price via FR.bottleShape); bottle-price.js's pattern runs only when the model gives no
reading, logged "[bottle-price] no model reading — the pattern's limit used". The generic-line retry skip (functions.js
genTargeted) uses the line's budget target, not a GENERIC_LINE wording test.

## Several swaps in one email (Dec 11, DC's "Last Minute Request" thread)
"Grey Goose for the vodka and Casamigos for tequila, and Coronas for beer and Kim Crawford Sauv blanc for white wine": Rachel asked
about Corona / Kim Crawford and dropped the vodka + tequila; "switch Grey Goose for the vodka" was refused 4x as a "backwards swap"
(the fact reader read Grey Goose OUT); the model rebuilt the basket (Modelo added, Corona 13 -> 26, champagne 10 -> 8); "switch, not
add" then made 10x Grey Goose / 10x Casamigos; the PDF kept the old lines. Now:
- readers: "<product> for the <kind>" = the product replaces the kind's line (fact reader swaps, turn reader add_new replaces, every
  swap in a list); edit reader: a swap into a product already beside the old line = remove the old line.
- rachel.js [swap]: the turn reader's swap (it sees the basket) overrides the fact reader's direction; [edit-turn] refuses a
  custom_list / menu_build rebuild when the model read basket edits only (server.js editTurnOnly).
- server.js [swap-now]: swaps the model read but did not make are made in code when this turn's search holds exactly one match;
  the rest wait on the customer's pick.
- a sent proposal is regenerated in code after any basket change ([reply] ... regenerated in code; question turns: "I'll update the
  PDF as soon as you answer"); the edit reader regenerates on every applied change.
- a proposal request that carries its own list builds the list first ([proposal-list-first], model product_list) — it had asked
  "How many bottles would you like on the proposal?" on an inline list.
Scenario 260 (email-multi-swap).
