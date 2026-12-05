# Email channel: rachel-email agent, threads, order files, email orders and quotes

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

- rachel-email: rachel/email-agent.py (polls rachelai@ inbox every 60s, every email → Rachel chat,
  thread→session map in logs/email-thread-sessions.json). Log: logs/email-agent.log. "New" = an inbox email
  (3 days) not in logs/email-processed.json — NOT the UNREAD label (an email opened in Gmail first is still
  handled). A new thread asks /internal/email-link (email-link.js) whether it continues an earlier quote
  (same sender; a proposal PDF of it attached/linked, the client name, or — for an edit request — the one quote
  whose event date / venue / total matches, or the sender's only quote in 14 days). "Edit" never matches "address", and
  "get me a quote for ..." (a NEW quote, no "the/our/earlier quote") is not an edit (Oct 13: Sean's NYC "Liquid Labs" request
  joined his Gen II Boston thread -> PDF billed Gen II Fund, delivery Boston). Several possible: the new
  thread asks "which proposal?" (numbered), holds the email, and the answer relinks the thread to that quote
  and replays it there (state.pendingLink; `relink` in the /chat reply). Replies attach the PDF by its real name. Server-side, email bodies are cut to
  the new text + a forwarded message (email-body.js) — that is what Rachel ACTS on. The WHOLE thread is context on every
  LLM turn (DC, Nov 14: "the entire email exchanges should be always present, it's losing context"; Nov 13 HI USA Hostel: the
  order sat in the forward's quoted history, was cut, and Rachel asked "what beverages?"): email-agent thread_history = every
  earlier email of every Gmail thread mapped to the session (Rachel's too, max 40) -> context.thread_history -> email-body.js
  threadNote (first email whole incl. what it quotes/forwards; later emails = new text + whole forwards, never their quotes or
  a forward of Rachel's own email; Rachel's = her text; 40k chars, first + newest kept) -> server EMAIL_THREAD_NOTES (memory)
  -> "## THE WHOLE EMAIL THREAD" in the turn notes ([email-thread] N email(s) in the notes). Scenario 137, qa/unit/email-thread.test.js.
  Replies written IN CODE read the thread too (DC, Nov 14: "all replies to the emails should remember the history"; HI USA's
  in-code PDF said November 14 — the forward's sent date — while the thread said "delivery date is Thursday, November 19th"):
  server.js EMAIL_THREAD_EMAILS (email-body.js customerEmails: customer emails only, newest first, each read from its own sent
  time) -> threadEventDate (the in-code proposal flow, the quote PDF and the email order's delivery date take the newest
  date the thread gives when this email has none: [proposal] / [quote-pdf] / [email-order] ... from the email thread),
  threadPriorTexts (email order name / email / phone / delivery instructions from every earlier email, forwards included),
  and the proposal guard (a printed date the customer never wrote anywhere in the thread -> the thread's date, CORRECTED; a
  client named anywhere in the thread is never "corrected" to the subject's). qa/unit/email-thread-facts.test.js.
  The DELIVERY ADDRESS and the ORDER too (Nov 14, DC: HI USA re-forward — "it could not recognise the delivery address when it
  was clearly stated"): DC forwarded Esthefany's "I forgot to mention ... November 19th" reply; her address + order were in
  the original she QUOTED under it, latest() cut them, Rachel asked for the address, then "How many bottles?". Now: before
  asking for an address, an email turn searches the thread's customer emails incl. quoted history (server.js threadAddressFor
  -> address-extract.js addressAfterLabel: "Delivery Address:" + venue line + street + maps links + "City, ST [zip]";
  geocoded when no zip; [addr] from the email thread) and appends "Address: ..." to the held request; a NEW conversation
  (empty cart) whose order list exists only in the history the email quotes appends those lines as the request ([email-body]
  new conversation, empty cart — the order list in the quoted email is the request) — never with a cart (Sep 29 Gen II: a
  re-quoted old list must not re-add lines). Scenario 143, qa/unit/address-thread.test.js.
  THREAD FACTS — ask only what the thread doesn't say (DC, Nov 14: "always checks the entire email thread and gathers all
  the information and only if it can't find a required piece of information, it asks"). rachel/thread-facts.js gather() runs
  on EVERY email turn over the customer side of the whole thread (EMAIL_THREAD_EMAILS: every Gmail thread of the session,
  forwards, the history the email quotes; Rachel's own emails never count; a turn with no thread_history puts its email on
  top of the copy): address, event/delivery date, client ("Client:" line > subject > forwarded sender's company), contact
  name / email / phone (never a Bevvi forwarder), delivery window, driver instructions, per-bottle price, the original
  request's item lines — newest statement wins, items = the oldest email with a list ([thread-facts] <fields> [where]).
  Then: (1) pre-filled into state when empty (savedEventDate, savedClientName, bottlePrice; state.threadPrefill remembers
  what WE filled, so only that is replaced by a newer email — never an answer the conversation set); the address step
  (threadAddressFor), email order contact (threadPriorTexts) and time (the thread's delivery window) read it too;
  (2) the model gets "## KNOWN FROM THE EMAIL THREAD ... Never ask for anything listed here" in its notes; (3) every email
  reply is checked (askedKnown: delivery address / event date / client / phone / contact email / bottle count asked while
  the thread gives it) -> "[thread-facts] ASKED for ..." + RACHEL_DATA_DIR/self-corrections.jsonl kind asked_known ->
  monitor self_correction ("asked for X the email thread already gives") -> nightly fixer closes the gap.
  qa/unit/thread-facts.test.js; scenario 117 now expects the client known before the proposal ask. The sender's signature is
  cut too (stripSignature: "-- ", a line that is the From name, or a trailing contact block). The first real request
  (a list) is kept as state.originalRequest and shown to the LLM every turn, with state.onHand. On every
  continuation the agent sends the thread's first non-Rachel email (context.thread_first_body); a session with no
  originalRequest takes it from there (threads older than the feature), and a later email never becomes the original.
  Replies are reply-all (To + Cc of the incoming email, minus rachelai@ and the sender).
  ONE THREAD = ONE REQUEST (DC, Nov 14: "rachel needs to distinguish requests from different emails ... overwriting the
  responses"): (1) a FRESH FORWARD in a thread Rachel already answered (subject Fwd:, a forwarded message not from rachelai@,
  the sender's own words not an edit / not "the/that quote") starts a NEW session email-<thread>-<sender>-<msgid6>
  (/internal/email-fresh, email-link.js freshForward, [email-fresh]); its context and original request skip the thread's
  earlier emails (logs/email-session-starts.json). Nov 14 03:09: DC re-forwarded the HI USA order; it continued yesterday's
  half-done email order (time-zone question, PDF dated Nov 14). (2) The saved basket (baskets.json) of an EMAIL session is
  keyed by its session (gbrain.js basketKey: server.js sets the scope per /chat turn; the shopping-agent gets channel
  "plain@<session>") — it was sender+channel, so one sender's threads overwrote each other's saved cart, an empty thread
  reloaded the other's (no age limit for email) and menu_build preloaded it as prior picks. Slack/WhatsApp/connector keys
  unchanged. qa/unit/email-fresh.test.js, qa/unit/email-basket-scope.test.js.
  Automated mail is skipped and marked read, never run through Rachel (email-agent automated_reason, "Skipping automated
  email ... (<reason>)"): Bevvi's own notifications from info@getbevvi.com ("Your Order is Updated / On its Way", "Corporate
  Order Fulfilled: BEVVI-...", password resets — they reach rachelai@ because it is every order's account email), and
  Auto-Submitted / Precedence bulk|junk|auto_reply (not List-Id: Google Groups). Until Oct 6 each got 3 retries, a
  Slack "needs a person" alert and a holding email back to info@. An HTML-only email (no text/plain) is read from its
  HTML part ([html-body]); it used to reach Rachel empty.
  A payment-link reply for a customer ("send the link to inge@... and copy Sean and me") goes To the customer, Cc the sender
  + the thread (server email_to -> email-agent recipients()). Every email has an HTML part (email-agent to_html): a payment link shows as a clickable "Payment Link",
  never the token URL (DC, Oct 3; Slack: <url|Payment Link>); the plain part keeps full URLs. Every email opens "Hi <first name>," and ends "Warmly, Rachel /
  Your personal mixologist at Bevvi" (email-agent dress(); DC Oct 3: cordial, Rachel is their personal mixologist); the
  plain/email channel note tells the LLM that voice and not to add its own greeting/sign-off.
- Order lists as FILES (DC, Oct 22), every channel: email attachments (email-agent order_files: PDF, .xlsx, .csv, .xls, attached
  images >= 20KB; never Rachel's own bevvi-proposal PDFs or inline/signature images; each skip logged [files]) -> /chat `files`;
  Slack files / WhatsApp media (bots' SUPPORTED_MEDIA now include CSV + xlsx) -> /chat `images`; a Google Sheets link in any
  message (connector rachel_chat too). server.js ORDER FILES (after the email cut) + rachel/order-file.js: CSV / xlsx / Sheets
  read IN CODE (header row names product / qty / size; blank or 0 qty rows = an order form, skipped; total/fee rows skipped; a
  "Cases" column -> "N cases of X"; xlsx via the system unzip, first sheet by workbook order; [order-file] logs every skip);
  PDFs / photos -> transcribeOrderImages (Claude; max_tokens 4000, was 800). Result = "<qty> x <product> <size>" lines: email =
  typed text + the lines, elsewhere lines first. Reply opens "I read N items from <file>." (Slack/WhatsApp photos keep "From your
  photo I read"). A file with no list next to a real typed request is ignored (logos). Google Sheets: "anyone with the link" is
  read via the CSV export; a private sheet is NOT readable — the service account's delegation lacks spreadsheets.readonly
  (DC can add it in Workspace admin; the code already tries it) — and the customer is asked to share it or attach a file.
  List + "place the order" on an EMPTY basket (new thread): that turn builds the basket from the list lines only, the reply
  carries `followup` {message: the typed text}, and email-agent sends it straight back (request id <gmail id>-order) so the
  EMAIL ORDER step places / asks in the same email (was "There's no quote on this thread to order yet"). qa/unit/order-file.test.js.
  precheck --deploy now restarts rachel-whatsapp when rachel_whatsapp_bot.py changes (it never did).
- The client an email subject names: email-subject.js clientFromSubject ("Goody alcohol order" -> Goody, "... - Gen II
  Fund", "Bar order for Acme"), used by the quote PDF, quote edits and the proposal flow. An email that carries its own
  item list (3+ item lines) never enters the step-by-step proposal flow — it takes the [quote-pdf] path (client from the
  subject, date from the email). When the flow does run, it fills the client from the subject and the date from
  state.originalRequest before asking. (Oct 2: after the age gate DC was asked both, and the flow reloaded an older
  gbrain basket; QA identities have no saved basket, so QA never took that path.)
- Email orders (email-order.js, server.js EMAIL ORDER): "create/place the order", "payment link" in an email
  places the order in code (shopping-agent place_order, no LLM) and replies with the payment link. Contact =
  the customer in the email (a forwarded customer's header + signature; the sender unless @getbevvi.com; from a
  @getbevvi.com sender: the on-site contact "Main POC is Mara (862) ..." = name + phone, and the address the payment
  link "should be sent to" = email); a "delivery instructions:" paragraph is kept (Gmail link clutter cut); no date
  given = the event date, with its real windows offered; a first name alone asks only for the last name; a pasted form ("Customer Name:" with the value on the NEXT line)
  is read; "It's <First Last>" corrects the name; "<X> is not the customer" is remembered (od.not_customer) and the on-site
  contact's first name never replaces a full customer name; a field still missing is taken from the thread's earlier
  emails; the LLM's place_order is refused in email threads (EMAIL_ORDER_IN_CODE) (Oct 3, Foodie For All: Mara asked 4x); all
  missing fields (name, email, phone, delivery date+time checked against real windows) asked in ONE reply (sender only, no cc),
  kept in state.emailOrder until the answer places it. Tip 5% unless stated. A repeat re-sends the link.
- An email answering Rachel line by line ("<a line of her last reply> -> <answer>", annotated-reply.js, [annotated]):
  an acceptance ("this is good") of an option line is applied in code — product = brand + price among those just
  shown, line = the ALL-CAPS section it was offered under, qty = its "need Nx"; the replacement keeps the line's label.
  A note on a BASKET line ("1x X ... -> Remove this" / "Make this 2 bottles" / "This is good") is applied in code too
  (lineAction). Other pairs go to the LLM with what was done in its context; the reply opens with "Done — ..." + the basket.
- Email quote turns: the L1 package cache (key sender+zip+request) is only injected into a session with a basket of its
  own — a new thread builds fresh. The LLM's generate_proposal client = saved client, else the subject's client, else
  the LLM's (Oct 2: "Bevvi" billed for "Drinks quote - Northwind QA"). SendEmail to only the sender inside an email
  thread is refused (the reply already goes to them). A pick with no line to replace says "added", never "replaced null",
  and takes a count typed right before the product ("so 4 The Prisoner"). A basket change on a question turn still
  lists the basket (before the closing question).
- Email orders: delivery instructions in an EARLIER email of the thread ride on the order ([email-order] delivery
  instructions from an earlier email); text on the label's own line ("delivery instructions below:Main POC ...") is read
  (Oct 3, Foodie For All: the POC/COI/loading-dock notes never reached the order).
- Swap offers + "take out X and regenerate" (Nov 14, DC email "Bevvi - Nov 14th Delivery", 1076 Madison Ave). "Yes do that" to
  "Want me to swap the Cloudy Bay out for the Nicolas Idiart Sancerre and regenerate the proposal?" ADDED the Sancerre and asked
  "How many bottles?": swap-target.js read the NEW wine as the line. Now "swap/switch X (out) for Y" = line X (a pronoun / "swap
  in for X" keeps the old reading; the name stops at "and regenerate ..."); the add-confirm yes keeps a known count (qty_known),
  applies fees said with it (applyFeeCommands: "and also provide a free delivery" was dropped) and regenerates the PDF when the
  offer said so or the yes asks for it ([add-confirm] proposal regenerated). "Take out the cloudy bay and regenerate the proposal."
  re-sent the PDF with Cloudy Bay: quote-edits.js read "cloudy bay and regenerate the proposal" as the name (skipped for "proposal");
  the tail is cut, "regenerate the proposal" = wantsQuote; proposal-edits.js counts take out / drop / delete. The client:
  clientFromSubject skips a leading date + "delivery"/"pickup" and "Bevvi" ("Nov 14th Delivery" was billed); with no saved/subject
  client the model's client keeps only parts the email BODY names, never a Bevvi forwarder (rachel.js; it invented "Sean
  Fitzgibbons / Air Culinaire") — else blank. Scenario 145, qa/unit/email-swap-nov14.test.js.
  Same day (smoke reprice-multipick, live stock): a Rachel pick short of stock with no similar product in the 0.5-1.6x price
  band now takes one with enough at any price, closest first ([stock] ... widened to any price; was "2 bottles rosé" -> 1x
  Domaines Ott). precheck restarts shopping-agent when rachel/stock.js changes (it loads it; it never did).
- Email order from a colleague's forward (Nov 14, DC, "Bevvi - Nov 14th Delivery" — Sean's forward: "*On-Site Contact:*\n\nDiana
  Maranzano | 212-288-3500", "*Delivery Window:*\n\nSaturday 11/14 (1-3pm ET)", "*Delivery Instructions:*\n\nDeliver to the 3rd
  floor"). "I want to place the order" asked name, email, phone, time AND zone; "11/14" on Nov 14 parsed as Nov 14, 2027 ("Sun,
  Nov 14" — the order would have been a year late); "First and last Name: Diana Maranzano" was read by nothing, twice; the turn
  went to the model, its place_order was refused, and it wrote "The system will create the order ... shortly" (nothing placed).
  Now: rachel/chrono-today.js (email-order timing, deliveryWindowsOn, validateDeliveryTime) keeps a no-year date that is TODAY in
  this year ([date] ... is today, not next year); email-order.js timing takes today when written as a date (never "earlier
  today"); pocIn reads the value on the next line and a Bevvi colleague's forward; the instructions block stops at the next
  "*Label:*" and reads a colleague's forward; name labels "First and last Name:", "First name and last name:", "Full name:";
  thread-facts window on the line after its label (today / tomorrow / weekday too). EMAIL ORDER: the thread's window gives the
  date, the START of a range ("1-3pm" -> 1pm, was 3pm) and the zone ("ET"); no contact read by the code while an email order
  waits -> the fact reader's new `contact` {name, phone, email} ([fact-reader] reader_gap order_contact); after the model's
  refused place_order the reply is the code's ask (sessionState.emailOrderRefused, [email-order] ... REPLACED with the code's
  ask). "Create the order now": chrono read "now" as the delivery time (19:00 UTC booked as 7-8 PM ET) — chrono-today drops
  now / asap / immediately; a reply that is only a name ("Diana Maranzano") is the name while the email order waits for it.
  Driver note: Gmail's URL-encoded phone link ("<%28212%29%20288-3500>") is removed (cleanGmail + delivery-instructions.js clean,
  which runs at placement — so a note saved before the fix is cleaned too) and a glued "On-Site Contact:" becomes its own sentence
  ("Deliver to the 3rd floor. On-Site Contact: Diana Maranzano, 212-288-3500"); precheck restarts shopping-agent and rachel-mcp
  for delivery-instructions.js (both load it). Scenario 147, qa/unit/email-order-nov14.test.js.
- Dec 3 email review (DC's "Request for a Quote", Foodie For All, 192 Mercer St 10012: "White wines, beer, hard seltzer for 70
  people", $650, delivery 12/9 2-4pm), every channel. (1) Flavoured malt drinks / RTDs the catalog files as Beer (Simply Spiked,
  Seagram's Escapes, Cayman Jack, Mike's Hard, Smirnoff Ice, Twisted Tea, ginger / root beer...) are never beer: beer-styles.js
  isMaltDrink -> classifyOk('beer'), the event beer slot ([buildPackage] beer slot: ... flavoured malt drink(s) left out), stock.js
  beer swap (and its search widens to the store's "beer" rows when the similar search is thin), product_query beer asks, beer
  alternatives. An event beer slot also drops gift sets ("Duvel Gift Pack with Glass") and takes 12+ packs when 2+ are carried.
  A generic beer search ("beer 12 pack") with < 4 rows adds the store's beer rows in that pack size. (2) A drinks list naming the
  wine by kind with no plain "wine" ("White wines, beer, hard seltzer") leaves the other kinds out (wine-coverage.js noWineTypesIn;
  "only white wine" now leaves red out too). (3) A delivery window ("Delivery Time: 2-4pm") is not the event length (serving-mix.js
  durationIn), so the length is asked with the mix question; the question names hard seltzer ("white or beer & hard seltzer?") and
  "even" with seltzer = a third each (beer share doubled, [menu] even mix with hard seltzer). (4) The quoted-order append ("Order
  (from the email quoted below)") only on a NEW email conversation ([email-body] quoted order NOT added). (5) instructions.js: a
  bare link line, "Menu Items:", "Client Budget:" (qualifier / items word around a field label) are not tasks. (6) add-item never
  takes a bare category ("Add beers as well" -> [add-item] ... is a category — deferring to the model; was "I couldn't find beers");
  searchWithFallbacks retries a plural category word singular. (7) "Switch the bud light 6 pack to something else": alternatives
  stay alternatives (not the in-basket reprice product_query) when the customer wants the line replaced or the product has no
  varietal; the exact basket line wins in [swap-to-alternatives]; "the bud light 6 pack" is not an order quantity (qty-order.js).
  (8) Subjects: "Request for a Quote" is no client (email-subject.js filler words). (9) LOW WINE TIER is re-read from the final
  lines (shopping-agent lowWineTier; it named a wine the upgrade pass had replaced). (10) Hard seltzer gets its own subtotal
  (package-subtotals.js; "Beer total" held the seltzer). (11) feedback.js unhappy: "not following instructions", "those are not
  beers", "asked for X but you...". The Dom Pérignon -> Rosé Luminous swap in DC's "Alcohol request" thread was right (10010
  carries only that Dom). Scenario 220, qa/unit/email-quote-dec3.test.js.
