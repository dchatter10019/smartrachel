# Conversation flow and orders: age gate, address, airport/FBO, cart, delivery windows, checkout, placed orders

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- Not found = the store is named (DC, Oct 28: "need a bottle of opus" -> "I couldn't find opus at this store" while Rachel
  searched the Mountain View address; NYC carries Opus One): add-item's reply and every LLM [not-found] (rachel.js -> replyNote
  "(I searched the store that delivers to <address>...)") name the delivery address; the request is kept
  (state.notFoundAsk). A bare new zip ("10019", "deliver to 10019") asks for the street there (state.pendingZip; the next
  street line is geocoded with that zip); after an address change the not-found request (30 min) is run again at the new
  store ("Updated — delivering to X. Here's what that store has:"). Also fixed: an address alone in "New York" was read as
  address + request ("new" is a filler word) — the address text is now removed before the filler words. Scenario 112.
- Basket lines with no catalog link (a hand-built quote) are linked by line-resolve.js — same price AND name
  fits, exact only, else asked — on /internal/session-basket loads, when checkout starts on any channel (the
  delivery-window check needs the lines' store), before placing, and before an email order is placed.
- A substantive first message (an order) is kept through the age gate (pendingIntent) and replayed.
  An address + a request in ONE message at the address step ("1 Rockefeller Plaza, New York, NY 10019. Add 3 Tito's 750ml and
  a case of Stella.") is split the same way (address-extract.js splitAddress, [addr] address + request in one message):
  the address is stored, the request replayed. Oct 9 (connector): the whole sentence was saved as the address and the order
  ignored. Only a request-shaped rest is split ("ring the bell, 3rd floor" stays). "Send 2 cases of X to <address>": the
  street starts after the last "to/at <number>".
- Age answers are parsed by parseAgeAnswer (server.js): stated age decides, then doubt, then
  negation, then an affirmative at the start. A refusal sticks 24h, even across reset.
- The CART is cleared (server.js clearCart, [cart] cleared (<why>); DC, Oct 28) after RACHEL_BASKET_IDLE_HOURS (4; was 1 until Nov 17 — DC: "four is fine" after the Gen2Fund 19-line cart was cleared
  3.2h in while he answered its stand-ins; same as the conversation's 4h, so in chat the fresh start now comes first), on a new delivery
  address (was: moved to the new store), and on "new/separate/another order|menu|basket|cart" / "start over" (also mid-
  checkout or mid-proposal). Email threads are exempt from the idle and address clears (the thread's quote stays). clearCart
  also drops the saved last basket (baskets.json): gbrain.getPackage never reloads one older than 4h outside email (Oct 27:
  the idle reset emptied the session, then checkout reloaded a $1,175 basket from an earlier conversation). Checkout on an
  empty cart is not started ("Your cart is empty right now — what would you like to order?"). Scenario 109.
- A conversation expires after RACHEL_IDLE_HOURS (4) idle, except email threads; age is re-asked. An email thread's
  conversation is kept until the later of last email + 14 days and EVENT DATE + 14 days (DC, Oct 3; pruneChatSessions,
  event date read relative to the last email; [memory] logs a clear). Flow state (basket, details) is never pruned.
  email-link's "only quote from this sender" uses the same live window.
- Delivery windows (server.js validateDeliveryTime): the store's windows are store-local but always labeled "EST"
  (DC confirmed Oct 5: Bevvi runs stores in their local time zones; WINDOWS_ARE_STORE_LOCAL = true).
  No time zone stated or known -> Rachel ASKS which one (PT/MT/CT/ET) and holds the time (orderData.pendingWhen; email:
  od.pending_when / od.awaiting_zone; connector: a problem asking it) — DC, Oct 5. Every window and time is then shown in
  the CUSTOMER's zone only ("2:00 PM - 3:00 PM ET"). The zone (words too: "Pacific", "eastern time", "east coast") is kept
  for the conversation (state.custZone; orderData.custZone) and holds for later bare times; a zone with no time ("I said
  PST not EST") lists the same date's windows again in that zone. QA scenarios give "... ET" with their times. (Oct 5, DC, SF: Pacific
  windows labeled EST, the correction re-asked the time, and a bare "2:00 PM" was read as Pacific — order 3h late.)
  Every channel uses validateDeliveryTime: Slack/WhatsApp (/chat order flow; the "order placed" reply gets the zoned
  window, never Bevvi's raw "EST" string), email (the stated zone + offered date ride on state.emailOrder across emails:
  od.cust_zone / od.windows_date; zoneStatedIn ignores a bare "CT"/"MT" in addresses) and the connector
  (/internal/order-preview; a time with no zone is refused with the zone question; delivery.window is in the customer's zone).
  "The name of the recipient is X but the email is Y" at the email step sets the order name (contacts.recipientNameIn).
  A pick with no original takes its count from the customer's own list line (ownListQtyFor) and a pick whose qty is
  known never asks "How many bottles?". basket-hygiene never clears a pending line by a line labeled with another
  request line (Oct 5: the Sonoma syrup pending was cleared by the mango syrup line).
- Address change at ready (server.js, Oct 5 DC): a comma-less address ("375 Revere St Revere MA 02151") is read
  (address-extract.js fallback) — it went to the LLM, which rebuilt the basket for the new zip but never changed
  state.address (proposals/orders kept 332 Pine St). Since Oct 28 a new address CLEARS the cart (see the cart
  rule; was: moved to the new store and repriced). Bevvi has no store for 02210 (Seaport) — a real coverage gap, not a Rachel bug. An address that comes WITH a request ("quote for the
  items below ... to address 1460 Broadway, New York, NY") is applied in code too when it is cued ("address", "deliver to")
  and differs from the saved one; a zip-less one is geocoded (address-extract.js findAddressNoZip); then the request goes
  on to the LLM ([addr] new address + request in one message). Subject client drops a trailing date ("Liquid Labs 12/5").
- A new order ("start a new order", "separate order", "start over") clears the cart and everything of the old order
  (not-carried lines, options, original list, proposal client/date/tax/address choices) and asks "Should it go to
  <previous address> again? Reply "yes", or send the new address" (DC, Oct 5). "yes" keeps it (a request in the same
  message is held and replayed), an address replaces it (address-change block), "no" asks for it. Email: "please create
  a new order" for the thread's quote stays an order command. Connector: rachel_place_order's description says to
  confirm the previous address. An empty cart's "show my basket" is answered in code.
- Every order Rachel places (createCorpOrder) has top-level email = rachelai@getbevvi.com (DC, Oct 3; ORDER_ACCOUNT_EMAIL in
  store-agent/shopping-agent.js, env RACHEL_ORDER_ACCOUNT_EMAIL); customerData.email = the customer; who asked is kept
  in our order log (requested_by) and [place_order] account | customer email | requested by. Until Oct 3 the top-level
  email was the requester (email sender / Slack user).
  createCorpOrder also gets deliveryCharge (DC, Nov 10): place_order input delivery_charge / delivery_fee (USD, 0 = free),
  else $25 ([place_order] deliveryCharge ...; was never sent — Bevvi added delivery at checkout); serviceChargePct = input
  service_charge_pct, else 10. orders.jsonl amount includes delivery. The fees come from server.js orderFeesFor (the
  conversation's state.proposalOpts: delivery_fee, service_rate, tip_rate | tip_amount; else $25 / 10% / tip asked) on every
  path: the chat checkout summary (no tip question when one was set; "Service charge (8%)") -> place_order instruction
  (delivery_charge / service_charge_pct / tip_amount, enforced in rachel.js from the approved summary) -> shopping-agent; the
  email order (EMAIL ORDER, reply totals too); the connector's rachel_place_order takes delivery_fee / service_percent inputs
  -> /internal/order-preview totals -> payload. QA dry runs log the fees ("[QA] place_order dry run ... | fees: ..."). A message
  that sets other fees with the tip ("delivery 0, service 8% and tip $20") is read by the fee block, never the tip handler
  (it took the 8% as the tip). Scenario 126.
- A placed order (API success only) leaves the cart → state.placedOrder (+ order_data: contact, delivery, driver note, tip;
  email: email_order). There is no order-update API. Since Oct 28 (DC: "fetch the last order and apply the change, seamlessly")
  a CHANGE to a placed order (items, recipient, contact, time, driver note — paid or not) is APPLIED: Slack / WhatsApp /
  claude.ai (rachel_chat) = server.js PLACED ORDER block puts the order back into checkout at the confirm step, the confirm
  handlers apply the change, the reply shows "Here's your updated order — it replaces order #X" + the full summary (after an
  item change it is added under the edited cart by installReplaceSummary, every turn while state.replacingOrder, unless a
  pick is still open); one "yes" places the corrected order ("This updated order replaces your earlier order #X — please pay
  only the new link"). Email = the block before QUOTE EDITS restores the lines + email_order (state.emailReplace); a detail
  change, or an item change the quote edits applied in code, places the corrected order at once with a new Payment Link
  naming the replaced order; an item change left to the LLM waits for "place the order" (replyNote). DC chose: NO support
  email, also when the customer said it was PAID (placedOrder.replaces_paid; the old order stays in Bevvi — no cancel API).
  A CANCEL ("cancel the order", ORDER_CANCEL) still goes to bevvi-support with "Our support team has been made aware...".
  "I paid" is noted (po.paid_reported) and never gets the link again. Only "a new / separate order" starts fresh.
  [order-change] logs. Scenarios 16, 17, 18, 111. QA/dry-run orders: the support email is not sent. email-agent reply-all
  reads a glued cc ("...comand") as the real address.
- Delivery instructions are the DRIVER's note only (rachel/delivery-instructions.js clean; DC, Oct 28): a "Company: X" line
  and order bookkeeping (BEVVI-... numbers, "replaces unpaid order", "ice swapped to ...") are removed on every channel
  (shopping-agent place_order, [place_order] delivery instructions cleaned) and in the connector's summary. Oct 28 claude.ai
  sent "Company: Google. Call Diana ... Replaces unpaid orders BEVVI-AI-INFO-..." and it reached the driver. The company:
  rachel_place_order company_name (or the removed "Company:" line) -> shopping-agent company_name -> the createCorpOrder field
  customerData.companyName (DC, Dec 10; env BEVVI_ORDER_COMPANY_FIELD can rename it) — see "createCorpOrder: companyName" below. qa/unit/delivery-instructions.test.js.
  No name in front of the street on the order address either (address-extract.js stripLeadingName: leading comma parts
  dropped until the one with the street number; connector rachel_place_order + shopping-agent place_order, "[place_order]
  address: dropped ..."; a digit-free name becomes company_name). Oct 28: claude.ai then sent "Google, 1395 Charleston Rd".
- Relative delivery dates on the delivery zone's calendar + the time said back (Nov 17, DC on Slack): Sun Nov 15 8:06 PM ET
  (01:06 UTC Nov 16) "tomorrow 3 pm EST" was booked Tue Nov 17 — chrono read "tomorrow" on the server's UTC day. chrono-today.js
  parse(text, now, {zone}) reads today / tomorrow / weekdays against the zone's wall clock (wallNow), results still wall-clock
  fields; validateDeliveryTime + deliveryWindowsOn pass the customer's zone, else the address's; order-reader's date check too.
  Once a time is accepted against a real window the next chat reply opens "Got it — delivery on Tue, Nov 17 (tomorrow), 3:00 PM -
  4:00 PM ET." (takeDeliveryConfirm; before the driver-instructions question, or the summary after a time change; [delivery]
  confirmed back to the customer). Email / connector replies already state the delivery (note cleared there).
  Scenario 155, qa/unit/delivery-date-zone.test.js.
- The zip is never a 5-digit house number (Nov 19, DC on Slack): "10900 NE 8TH STE 525 Bellevue, WA 98004" -> "no store serving
  the 10900 zip code"; "16435 Military Rd South SeaTac WA 9818" -> "98188, not 16435 — is that right?" and every "yes" asked
  again (Google's own address read 16435 too). address-extract.js zipOf (state code + zip, else a zip ending the text, else a
  5-digit number not followed by a street) in the address step, address change, kept-proposal zip, GetZipCode; a yes to the
  zip-mismatch question is final. Bevvi has no store for 98004 (Bellevue). Scenarios 159, 160, qa/unit/address-extract.test.js.
- Slack-formatted addresses (Dec 1, DC on Slack): "<maps-url|700 NW 1>st ave, suite 1400, Miami, FL, 33136" (Slack linked part
  of the street) -> cleanTyped removed the link WITH its label -> "I need the full street address"; "_380 W 33rd St, New York, NY_"
  (italic, no zip) was never geocoded (the "_" glued to the house number broke the \b check) -> asked twice. Now
  address-extract.js slackPlain (labelled link = its label, _ * ~ markers around words removed, &amp; decoded; inside-word
  underscores kept) runs in cleanTyped and on the message at the addr / addr_new steps ([addr] Slack formatting removed) and at
  the new-order "should it go to X again?" question, where a zip-less address that is the whole answer is geocoded
  ([new-order] zip-less address geocoded). Scenario 208, qa/unit/slack-address-dec1.test.js.
- AIRPORT / FBO instead of a street address (Dec 3, DC: "instead of sending address, the input will be Airport code ... KJFK,
  Modern Aviation KJFK, then figure out the address"; "if a FBO is not given ... show the general address and ask if thats the
  address where it should be delivered, do not assume"). rachel/airport-address.js find(): an ICAO code (KJFK, KTEB, PHNL, CYYZ —
  capitals) in a short message or with aviation words, or an IATA code (TEB) with aviation words / an FBO brand, + the FBO's name
  (known brands: Signature, Atlantic, Modern Aviation, Million Air, Sheltair, Jet Aviation...; else the capitalised words before
  the code). resolve() = Google Places Text Search (GOOGLE_MAPS_API_KEY): FBO named -> that FBO ("Modern Aviation JFK, General
  Aviation Terminal Building 145, ... NY 11430"), said back with "if it should go to another FBO or address, just send it"; several
  of that brand ("Signature at TEB") -> asked which; NO FBO named -> the airport's own address is shown and ASKED ("I found KTEB —
  Teterboro Airport, 111 Industrial Ave ... Is that the address it should be delivered to?") with the airport's FBOs listed; the
  answer (state.pendingFbo, 30 min): "yes" = the airport address, an FBO's name / number = that FBO (an FBO not listed is looked up
  at that airport), a street address = as usual. server.js AIRPORT block at the address question (addr_new; the saved-address
  question "shall I use X?" answered with an airport too), before the held-request replay; the held request (the email's order)
  runs after; store coverage checked (no store for JFK 11430 — said). The age-yes path no longer asks "What's your delivery
  address?" when the held message names an airport. [airport] logs every decision. Every /chat channel (email, Slack, WhatsApp,
  rachel_chat). Not at the ready step (a later "deliver to KTEB" goes to the model). Scenarios 217-219, qa/unit/airport-address.test.js.
  Every address question now says so (DC: "in slack, can you add that it can also take a Aiport code + FBO"): "(street, city, state,
  and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB)", all 10 address prompts in server.js, every channel.

## createCorpOrder: companyName + deliveryDateTimeToDisplay (Dec 10, DC)
- customerData.companyName: sent ONLY when the customer states the company; no company = no field. Read by the model:
  the fact reader's `client` at any checkout step (server.js, before the checkout handlers), the order reader's `company`
  (chat "Ordering as..." / details steps and email orders), a "Company: X" line in the driver note (setDriverNote) or a
  company in front of the street (shopping-agent). The order summary shows "Company: X". rachel.js puts the server's value
  on place_order and drops any company the LLM adds. BEVVI_ORDER_COMPANY_FIELD (unset) can rename the field.
- deliveryDateTimeToDisplay: the delivery date + window as approved, e.g. "Tue, Dec 15, 3:00 PM - 4:00 PM ET" (chat:
  delivery_window of the place_order message; email: od.delivery_label; connector: order-preview date + window).
- QA dry run logs both: `[QA] place_order dry run ... | company "..." | deliveryDateTimeToDisplay "..."`.
  Scenarios 250 / 251 (chat), 252 (email); connector: ops/tests/mcp_connector_test.py.
- The name step now takes the fact reader's contact name ("Jordan Smith. Company: Acme Corp" was saved whole as the name).
- tipPct vs tipAmt (Dec 12): Bevvi's checkout page charges createCorpOrder's tipPct x product total, not tipAmt.
  BEVVI-AI-INFO-20261212-160652 (Foodie For All, tip capped at $50 on $1,940.90) sent tipAmt 50 with tipPct 3 (rounded) and
  the payment link showed $58.23. shopping-agent place_order now sends a whole percent only when it reproduces the tip to the
  cent, else the exact percent to 4 decimals (logged "[place_order] tipPct ..."). Default 5% orders are unchanged.
  VERIFIED Dec 12 (BEVVI-AI-INFO-20261212-162619, tipAmt 50 / tipPct 2.5761): the backend ROUNDS tipPct to a whole percent and
  ignores tipAmt — the link still showed $58.23. A dollar tip that is not a whole percent cannot be charged exactly until the
  backend honors tipAmt (or a decimal tipPct). Raised with DC. So place_order sends a whole tipPct again (Math.round, as
  before) and, for a client tip cap (client-fee-rules.js capTip with the product total), the largest whole percent at or under
  the cap (DC, Dec 12: "calculate a number that doesn't exceed $50"): $1,940.90 -> 2% = $38.82. PDF, chat / email summaries,
  budget math and the order all use the same number; label "Tip (2%, capped at $50)".
