# Proposals: PDFs, links, requests, options, fees, proposal guard

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- Proposals: rachel/generate-proposal.js; each PDF's line items → logs/proposal-items/<pdf>.json (load one into a
  session: POST localhost:3500/internal/session-basket {session_id, from_proposal}). nginx /proposals/ serves
  ONLY bevvi-proposal*.pdf (sites rachel AND bevvi-support; until Sep 29 it served all of logs/). Since Oct 15 every
  link is https://mcp.getbevvi.com/proposals/bevvi-proposal-<client-slug>-<YYYY-MM-DD event date, else today>-<6 random
  base36>.pdf (generate-proposal.js proposalFile — used by server.js proposal guard, shopping-agent generate_proposal and
  rachel-mcp; env PROPOSAL_PUBLIC_BASE overrides the base). Was http://3.138.180.46/proposals/bevvi-proposal-<epoch>.pdf
  (no HTTPS, enumerable). nginx bevvi-mcp.conf has the same regex-limited location (Content-Disposition inline, noindex,
  30d expires; backup in config/). Email attachments use the same name. PDFs older than 90 days are deleted nightly
  (ops/proposal-cleanup.sh from qa/nightly.sh, bevvi-proposal*.pdf only, logs/proposal-cleanup.log; proposal-items kept). Address geocoding: Google Maps (geocodeAddress in server.js).
- Proposal guard = self-correcting loop (DC, Oct 13: "if you see discrepancies like this, it corrects by itself"; Sean's
  NYC quote went out billed to Gen II Fund with his Boston address). Live: every /chat reply carrying a proposal PDF
  (Slack, WhatsApp, email, rachel_chat; installed after the events wrapper in /chat) is checked by rachel/proposal-guard.js
  BEFORE it leaves, against the customer's own words: an address in this message (zip-less ones geocoded), the client the
  email subject names (unless the customer named the printed client in this message / the thread's first email, or set it),
  a date in this message, and whether the lines' store serves the printed address. A fixable mismatch = session fixed
  (address/zip, savedClientName, savedEventDate, lastProposalUrl), PDF regenerated, link + names swapped in the reply
  ([proposal-guard] CORRECTED); lines from the wrong store with no stated address = [proposal-guard] NOT corrected.
  Each -> RACHEL_DATA_DIR/self-corrections.jsonl -> monitor detector self_correction (high; not corrected = critical; QA
  skipped) -> nightly fixer (in scope.yaml fix_detectors) fixes the cause. The connector's rachel_generate_proposal is not
  guarded: its client/address/date come straight from the client's tool input, and its lines carry no store id.
  /internal/session-basket also takes address + zip (a session's delivery address corrected by hand), and loading
  from_proposal restores that PDF's fees. The guard also checks the reply's stated totals against the PDF's (rewritten
  from the PDF, field "totals") and the sender's own name billed as client while the subject names one.
- Proposal fees (Oct 13, Sean: "tax to 8.8875% / tip $50 flat / delivery $0" — the LLM's reply had them, the PDF kept
  9% / 5% / $25, billed the sender and lost the address): read in code (tax-command.js fees: tax %, service %, tip % or $,
  delivery $; "delivery to <address>" is never a fee) -> state.proposalOpts for the session -> every path (in-code
  proposal, email quote PDF, the LLM's generate_proposal — customer fees override the LLM's) -> generate-proposal.js
  proposalTotals (exact % labels; fees + totals saved in proposal-items) and every in-chat estimate (server.js estimateFor).
  Since Nov 10 the ORDER carries them too (DC: "the delivery fee and the service fee should carry to the create order, and the
  tip as well") — see orderFeesFor below. The LLM's generate_proposal keeps the saved client unless this
  message names its own; "Delivery fee" in its notes no longer drops the delivery address. Scenario 102.
- Proposal requests: phrase list + "<verb> ... proposal/pdf" (not negated/a question). A basket proposal (2+ lines) is
  generated IN CODE from the basket after client + date, reply and link written in code; the LLM is only a fallback.
  A repeat proposal in a session reuses the saved client + date and goes straight to the PDF (never a bottle count).
  The event date is cleaned by rachel/event-date.js (date step AND shopping-agent generate_proposal, every path):
  "Oct 6th, thanks Rache" -> "October 6, 2026"; no year = next upcoming; a year already past -> next occurrence.
  A quote email's date = findEventDateIn: item lines ("2 x Sun Cruiser") skipped; a weekday only as "on/this/next Saturday".
  Options shown next to a basket ("two options for the prosecco...") are kept (state.shownOptions); a proposal request
  that asks for the options/alternatives lists them in the PDF per basket line at its qty with the CHANGE to the total
  (rachel/proposal-options.js, both the code and LLM paths); totals stay on the basket; "without the options" drops them.
  A change to the client/date of a sent proposal ("remove X from the date", "client should be Y", "date: Oct 7") is
  applied in code and the PDF regenerated (parseProposalFieldEdit). Turns answered in code are recorded in the LLM
  history (recordTurn llmRan=false) — else the LLM denies a PDF it never saw being sent.
  Any LLM-generated proposal reply gets the real URL (rachel.js replaces a placeholder like "<url|...>").
- Proposal options from the alternatives search are kept too (proposal-options.js groupsFromResult labels by r.query);
  the in-code proposal retries a dropped shopping-agent fetch once (F-0021).
- The LLM's generate_proposal/place_order use the LIVE basket (state.lastLineItems after this turn's edits) and the
  saved event date/client when it omits them. In a client edit the LAST client statement wins ("it should be just Goody").
- Tax / proposal address (tax-command.js, Oct 5 DC): "the tax should be 0", "Estimated tax (10%): $79.16 is 0", "tax
  exempt" -> state.taxExempt for the session: every estimate (basket, order summary, LLM-written totals corrected in
  code [tax]), proposalOpts.tax_exempt on every PDF; "add the tax back" restores. "take out the delivery address from
  the proposal" -> state.proposalHideAddress (in-code + LLM proposals). Either one regenerates a sent proposal in code.
- Proposals: a ONE-line basket is generated in code too (the LLM said "ready" with no PDF); "None" as the event date is
  remembered (state.eventDateNone) so a repeat proposal never re-asks client/date; the shopping-agent refuses a
  proposal with no lines or a $0 line ([generate_proposal] REFUSED). A confirm_substitute whose original is no longer in
  the basket keeps the replacement line's qty (44x La Marca became 1x).

## Client fee rules (Dec 11)
DC: "if the Company Name is Foodie For All, always set the Service Charge as 8% and cap the tip to $50". rachel/client-fee-rules.js
holds the per-client rules (RULES; match on the stored client / company name, case / punctuation / Inc-LLC ignored). Applied in code
at every fee computation: generate-proposal.js proposalTotals (PDF, items file, connector proposal; label "Tip (2%, capped at $50)"; Dec 12: the capped tip is the largest WHOLE percent of the product total at or under the cap, because Bevvi's checkout charges a rounded tipPct and ignores tipAmt — see orders-checkout.md),
budget-fees.js (budget fits / builds; fees.client_name), server.js estimateFor / orderFeesFor / tipFor / email order (client =
savedClientName or the order's company_name), and shopping-agent place_order (client_name / company_name: every caller incl. the
connector). The rule beats a typed fee: service is always its rate; a tip under the cap stays. Logs: [client-fees]. Scenario 259.
To add a client: one line in RULES.

## Proposal asks that pick a product; pick lists never become the basket (Dec 16)
DC's forward of Liquid Lab NYC's "Quote Saturday 12/19" (3 cases of Prosecco) got six wrong PDFs (1x La Marca, "Client: Santa
Margherita", 36x Santa Margherita with 4 in stock, the fee turn ignoring "36 bottles of Mionetto"). Causes and fixes:
- store-agent product_query saved the FIRST search hit as the gbrain basket (qty 1) whenever the basket had <= 1 line; the proposal
  step reloads gbrain when the cart is empty -> "1x La Marca". Now a pick list (> 1 product shown) is never saved, and an existing
  basket (1 line too) is never overwritten ([shopping-agent] basket NOT saved — a pick list ...). Same rule as server.js
  [product-discussed]. Connector / Voiceflow: product_query no longer leaves a basket behind for a multi-result search.
- A proposal ask that picks / adds a product (turn reader: pick_option or an add / add_new / replace op) goes to the model first
  (adds it, then the PDF), also when Rachel was waiting on client / date: [proposal-pick-first], "[proposal] the message picks /
  adds a product". Sets proposalBuildFirst, like the list-first path.
- proposalBuildFirst: a fee in that message is kept and the turn goes on ("[fees] set from a build request (its items are built
  first)"); before, the fee step remade the PDF from the OLD basket and took the turn.
- fact reader client: never a drink / brand / producer named as the product. Order reader: a proposal / quote / PDF ask is never
  place_order (staging: "can you send me a proposal for ..." started checkout once the turn reading was dropped).
- turn-reader check: a pick with no pick_words passes when the picked product's full name (size stripped) is in the message;
  rejected readings now log the reading itself.
- prompt: a case of wine / spirits = 12 x 750 mL, never ask "6 or 12?".
Scenario 262 (email-proposal-pick-and-fee). Smoke 02 moved from Kim Crawford (one 750 mL left at 10019) to La Crema.

## Proposal client / date: the model's reading of the conversation first (Dec 15)
DC's forward of ezCater's "Last Minute Request-Alphabet Inc-Concierge Request" (*Date:* 12/16, "Google/Alphabet Inc."): "create
the proposal." got "What is the event date?" and the PDF was billed to "Last Minute". The fact reader had read client "Alphabet Inc"
and event_date "December 16, 2026" on the first email, but that reading only fed eventMemo; the proposal step used the model's
reading of THAT message only, then patterns — thread-facts pre-filled the subject guess (clientFromSubject: "<X> request" ->
"Last Minute") and findEventDateIn missed "*Date:* 12/16". Now: basket-event.remember keeps eventMemo.client; the event-memo
callback (server.js) replaces a client the CODE guessed (threadPrefill.client / an earlier model reading — never a value the
conversation set) with the model's; thread-facts.gather(ctx.modelClient) shows the model's client instead of the subject guess
(a "Client:" line still wins); the proposal step and [quote-pdf] take eventMemo.client / eventMemo.event_date before any pattern
(quote-pdf: the memo date only when the message's own pattern finds none). Logs: "[event-memo] client: the model read ...",
"[proposal] event date from the model's reading of the conversation". Scenario 261.
Seen while testing (pre-existing, not fixed): an email-context session with no thread_history (qa/run.py) drops "budget $15 a
person" given as a reply ("what's the budget?" again); the email agent always sends thread_history, so live email is unaffected.

## Several proposals in one conversation (Dec 16)
DC: "if a customer asks me to provide proposals like the email thread where I asked for two proposals but for different
products, will it support it" — it did not: "a second, separate proposal with La Marca ... keep the Mionetto one" was read as a
NEW ORDER (cart cleared, "should it go to ... again?"), and "two separate proposals: one with A and one with B" made only A's PDF.
Now (rachel/proposal-sets.js; server.js block "SEVERAL PROPOSALS", before the new-order block, every channel's /chat):
- The turn reader reads proposal_sets ([{items:[{name, qty, category}]}], qty in bottles, a case of wine = 12) + keep_current
  (the basket stays as one of them). Checked: products named in the message, 2-5 proposals in all; a failing list is dropped
  alone ("[proposal-sets] ... NOT used: <reason>").
- Each new proposal is built by the list builder (custom_list, NO email: the customer's saved basket is untouched; count 0 =
  the kept basket's count when it has one line), one PDF each with the session's fees / tax / address note. Client: named in
  the message > savedClientName > eventMemo.client; none -> "What is the client or company name for the proposals?" and the
  request is held (state.proposalSetsPending, 2h). A product the store doesn't carry is named in the reply ("Not made").
- state.proposalSets = [{items, total, url, at}]; the cart is the kept basket, else proposal 1. The reader sees them
  ("Proposals sent") and reads proposal_choice: "place the order" with none chosen -> "Which proposal should I place?"; "the La
  Marca one" / "go with proposal 2" loads it into the cart (and goes on to checkout when the customer was placing the order).
  Once the cart is none of the proposals (edited), the choice is no longer asked.
- Connector: rachel_chat gets it through /chat; Voiceflow's direct proposal tool is unchanged (one PDF per call).
Scenarios 263 (one after the other + choice at checkout), 264 (one message), 265 (Slack format, client in the message);
qa/unit/proposal-sets.test.js.
Dec 16 later (DC's Liquid Lab thread, "its still not working properly"): "two proposals: Chambord 700 mL + 36 Mionetto | Chambord +
36 Santa Margherita" printed proposal 2 with 4 Santa Margherita (stock.js cut the named count to stock, no word said) and proposal
1's product total (the proposal guard rewrote every "Product total" from the FIRST PDF); then "Proposal 2 should have 36 bottles
of Santa Margherita ... not 4" edited an OLDER basket (the cart was set to proposal 1 only when it was empty) and printed 36 Chambord.
Now: proposals build with keep_named_qty (the named count is quoted; the reply says "Stock: the store shows 4 of X (36 quoted)");
in a set of several products a product with no count is 1 (the kept basket's count is the default only for a one-product
alternative); the cart is always proposal 1 unless a basket is kept; the guard leaves totals alone when the reply carries several
PDFs; the turn reader reads proposal_edit (which listed proposal the message CHANGES) -> that proposal becomes the cart, the edit
readers change it, and state.proposalSets[n] takes the new lines + regenerated PDF ("[proposal-sets] proposal N now: ...").
Scenario 266.
