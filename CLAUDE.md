# Rachel — Bevvi's AI beverage ordering agent

## What this is
Rachel takes drink orders and event requests over Slack, email and WhatsApp, searches Bevvi's catalog,
builds priced baskets, generates PDF proposals and places orders. Owner: DC (dipanjan@getbevvi.com).
Rachel sends from rachelai@getbevvi.com. Repo: github.com/dchatter10019/smartrachel (this directory).

## Architecture (all systemd, all on this box)
- rachel (port 3500): rachel/server.js = state machine (age gate → address → basket → order/proposal)
  + rachel/rachel.js = LLM tool dispatch + rachel/classify-intent.js (Sonnet intent classifier)
  + rachel/prompt.md (system prompt, hot-reloads) + rachel/functions.js (search, buildPackage)
- shopping-agent (port 8300): store-agent/shopping-agent.js → Bevvi API (client=bevvibot, zipcode= search)
- gbrain (port 7700): customer memory; rachel/gbrain.js. rachel-mcp (3600, 127.0.0.1 only) = the "rachel" MCP connector,
  public at https://mcp.getbevvi.com/rachel/mcp (nginx /rachel/ -> :3600; the "bevvi" transactions MCP is /mcp -> :8000).
  Per-caller API keys (mcp-auth.js: /rachel/auth/request-key -> emailed code -> /rachel/auth/verify-code; 5 wrong codes
  cancel it). Age verified per API key (4h idle; kept by key hash in RACHEL_DATA_DIR/mcp-age.json so a deploy doesn't re-ask;
  verify_age confirmed:false clears it), never saved to the profile (rule 4). rachel_verify_age takes customer_said = the
  customer's exact reply to "Are you 21 or older?", read by rachel/age-answer.js parseAgeAnswer (the /chat gate's parser):
  under 21 = refused + cleared, unsure = not verified + asked again; optional (Voiceflow's copy lacks it) (Oct 20: Claude Code's
  permission check refused a bare confirmed:true as the assistant self-asserting age). Oct 23 (DC, claude.ai blocked
  rachel_verify_age even with customer_said, before it reached us): the age question is RACHEL'S, through rachel_chat —
  rachel_chat runs before the check (caller's own session mcp-<email>[-x] / qa-, format plain, never a client channel
  without the gate); held tools say "ask 'Are you 21 or older?' and send the reply word for word to rachel_chat"; after
  each unverified rachel_chat the connector reads POST /internal/age-status {session_id} (internal only): the customer
  answered Rachel (via 'rachel', not a check the connector passed her) = connection verified + age_confirmed:true; a
  refusal = connection refused 24h (memory; every tool and verify_age, AGE_BYE). rachel_verify_age stays for
  integration forms (Voiceflow); its description tells chat clients not to use it. Connector test 'age via chat'.
  Every tool is gated EXCEPT rachel_generate_proposal
  called WITH line_items (DC, Oct 15, for Voiceflow: "no age only if the drinks are already provided"; a PDF, no sale;
  rachel-mcp.js ageExempt; without line_items it reads the saved basket and is gated; proposal_from_list, search, build,
  chat and orders stay gated; the connector test checks all three). rachel_generate_proposal send_to / cc (DC, Oct 15, for
  Voiceflow): emails the PDF attached from rachelai@ (email-utils sendEmailWithAttachment), only to the caller's own email,
  its company domain (never for free mail: gmail/yahoo/outlook...) or @getbevvi.com — others dropped + reported (rejected,
  email_error), max 10, deduped (proposal-email.js, qa/unit/proposal-email.test.js); bcc bevvi-support@ (proposals@ does not
  exist; PROPOSAL_BCC overrides); subject "Your Bevvi proposal – <client> – <date>", Rachel's voice + totals, no link;
  send_to WITHOUT line_items is refused (a saved basket is never emailed, even age-verified); a QA caller or only-QA
  recipients = logged dry run. Returns emailed / sent_to / rejected / email_error. rachel_build_package = shopping-agent menu_build,
  the builder Slack/email use (was custom_list with category words as products), with Rachel's intake in code: missing guests /
  hours (or drinks per guest) / budget / drink types asked in ONE needs_info.ask_customer, then a mixed event's "what will your
  guests drink most?" (rachel/serving-mix.js, shared with server.js); only zip is required, so the client can't invent values.
  Cocktails: named none -> Rachel's "which cocktails?" list; named -> rachel/cocktail-expand.js (Sonnet 4.6, guided by prompt.md
  "Cocktail mode" + 8.3 read live — no recipe table in code, DC: hundreds of cocktails; unknown name asked back; spend ledger
  kind cocktail-expand) -> custom_list (Wine/Beer lines + every ingredient), as Rachel's cocktail mode. rachel_proposal_from_list (DC, Oct 14):
  products (list entries "3 x Tito's 750ml", "2 cases of Stella", "X x 6", or {name, qty}) + zip, customer_name / event_date
  optional -> each entry read in code (original-compare.js namedFromListLine: no count = 1, a case of wine/spirits = 12) ->
  custom_list -> the same generate-proposal.js PDF; result lists substituted (asked vs on the PDF) and not_included. Optional
  per line: price ({price} / "@ $25" / "$25 each"; a bare "$75" is not read) — on the store's product, or a not-carried /
  stand-in line printed as typed (never on another product); prices_you_set lists store vs customer price. Optional fees:
  tax_percent, tax_exempt, service_percent, tip_percent | tip_amount, delivery_fee (proposalTotals defaults otherwise). rachel_chat: a connection
  that passed rachel_verify_age tells Rachel via POST /internal/age-verified {session_id, via:'rachel-mcp'} (refused when proxied
  or after a refusal in 24h; an idle session is expired there first, else /chat's idle expiry wiped the check — Oct 4) -> that conversation only skips her age question, never the profile (DC approved, Oct 3). Tool descriptions + server instructions OPEN with when to use them (drink recommendations, events, buying / delivery,
  "even if they don't mention Bevvi") — claude.ai shows only a description's first line until a tool is loaded, and a plain
  "recommend a wine" didn't reach Rachel (DC, Oct 5). rachel-mcp.log: `initialize by <email> (client ...)` and `tools/list by
  <email> — descriptions <hash>` (TOOLS_HASH changes with every description edit) show when a client re-reads them. Clients are told (server instructions + rachel_search description + the not-found note) never to comment on the search or
  tools — false matches, categories, data quality, tool errors — only what is/isn't available and the next step (DC, Oct 6). Clients never get product urls/slugs
  (also inside JSON-text fields and chat text), buyer tier or reviewer notes; told not to judge prices (DC, Oct 3). A tool result that didn't do what was asked (age check expired, missing details, expired code, refusal) carries outcome ("NOT prepared — nothing was ordered... no duplicate") + ask_the_customer + next_step "call <tool> again" (rachel-mcp.js withNextStep), and the server instructions say never to invent another explanation (DC, Oct 15: an expired age check held rachel_place_order; Claude re-verified, never repeated it and told DC it was "blocked as a duplicate"; connector test 'order before age'). Orders are two-step:
  rachel_place_order PREPARES (server /internal/order-preview: catalog linking, real delivery windows, totals) and returns
  a 15-min one-use confirmation_code bound to the key; rachel_confirm_order places it (QA identities dry-run). Streamable
  HTTP: JSON or SSE by Accept, notifications 202, protocol version echoed. claude.ai sign-in = OAuth 2.1 (rachel/mcp-oauth.js, DC Oct 3):
  discovery /.well-known/oauth-protected-resource/rachel/mcp + /.well-known/oauth-authorization-server/rachel (+ root),
  dynamic client registration, a Bevvi sign-in page (email -> 6-digit code, same as the API keys), PKCE S256, access
  tokens 30d / refresh 90d rotated, stored hashed in config/mcp-oauth.json; the 401 carries WWW-Authenticate
  resource_metadata. API keys still work. QA emails never get the code mailed. ops/tests/mcp_connector_test.py (nightly)
  runs both paths on the public URL. nginx routes for /rachel/ and the well-known paths are not in the repo. WhatsApp bot (3601).
- CLAUDE APPS TALK TO RACHEL (DC, Oct 28: "the interaction with rachel to be the same from Claude as with slack, whatsapp"):
  a key whose last initialize came from a Claude app (clientInfo Anthropic/ClaudeAI, claude-code; rachel-mcp.js
  CHAT_ONLY_CLIENT, remembered per hashed key in RACHEL_DATA_DIR/mcp-clients.json) gets only rachel_chat + rachel_feedback
  in tools/list, relay-only server instructions (customer's words to Rachel word for word, her reply shown as written) and
  every other tool refused ("REFUSED for a Claude app", next_step = use rachel_chat). Voiceflow / other clients keep every
  tool. Connector test 'claude chat only'. Same day: the order summary is the full Slack summary on every channel (non-Slack
  got "Order summary ready. Grand total: $X. Confirm?"); delivery instructions are cleaned when taken (setDriverNote ->
  orderData.company_name); Slack "<url|label>" links become "label: url" outside Slack (formatResponse); a message that is
  a product list is never routed by the classifier ("[classify] show_basket NOT routed — the message is a product list").
- A NEW claude.ai / Claude Code chat = a NEW Rachel conversation (DC, Oct 28: "never use the old address, ask for it"):
  every chat of one caller shares mcp-<email>, so a new chat continued the old one (Mountain View address, cart). A Claude
  app's initialize marks the key (rachel-mcp freshChat); the next rachel_chat on the caller's own session calls
  POST /internal/new-conversation (internal only, mcp- sessions) -> resetState (no address / cart / history; the placed order
  is kept so "change my last order" works; age per the connector rules). Connector test 'claude new chat'. Fresh /chat
  conversations already never inherit a saved address (greeting drops the profile's).
  Nov 10 (DC: two carts wiped mid-chat): the mark was per API KEY, so any Claude app starting up with the same login (another
  Claude Code session, a claude.ai tab) reset the chat in progress. Now initialize returns an Mcp-Session-Id and only THAT
  session's first rachel_chat resets (rachel-mcp newMcpSession / startsNewChat; "[rachel-mcp] new-chat mark NOT applied —
  this request belongs to MCP session ..."); a client sending no session id keeps the per-key mark. In memory: a deploy
  never resets a chat. Two Claude chats that both talk to Rachel still share mcp-<email> (one Rachel conversation).
- Not found = the store is named (DC, Oct 28: "need a bottle of opus" -> "I couldn't find opus at this store" while Rachel
  searched the Mountain View address; NYC carries Opus One): add-item's reply and every LLM [not-found] (rachel.js -> replyNote
  "(I searched the store that delivers to <address>...)") name the delivery address; the request is kept
  (state.notFoundAsk). A bare new zip ("10019", "deliver to 10019") asks for the street there (state.pendingZip; the next
  street line is geocoded with that zip); after an address change the not-found request (30 min) is run again at the new
  store ("Updated — delivering to X. Here's what that store has:"). Also fixed: an address alone in "New York" was read as
  address + request ("new" is a filler word) — the address text is now removed before the filler words. Scenario 112.
- rachel-slack: rachel/rachel_slack_bot.py (Bolt, Socket Mode). Log: logs/slack-rachel.log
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
- Basket lines with no catalog link (a hand-built quote) are linked by line-resolve.js — same price AND name
  fits, exact only, else asked — on /internal/session-basket loads, when checkout starts on any channel (the
  delivery-window check needs the lines' store), before placing, and before an email order is placed.
- rachel-whatsapp: rachel/rachel_whatsapp_bot.py (Flask + Twilio; invite gate; admin page). Env: /etc/rachel-whatsapp.env
- Proposals: rachel/generate-proposal.js; each PDF's line items → logs/proposal-items/<pdf>.json (load one into a
  session: POST localhost:3500/internal/session-basket {session_id, from_proposal}). nginx /proposals/ serves
  ONLY bevvi-proposal*.pdf (sites rachel AND bevvi-support; until Sep 29 it served all of logs/). Since Oct 15 every
  link is https://mcp.getbevvi.com/proposals/bevvi-proposal-<client-slug>-<YYYY-MM-DD event date, else today>-<6 random
  base36>.pdf (generate-proposal.js proposalFile — used by server.js proposal guard, shopping-agent generate_proposal and
  rachel-mcp; env PROPOSAL_PUBLIC_BASE overrides the base). Was http://3.138.180.46/proposals/bevvi-proposal-<epoch>.pdf
  (no HTTPS, enumerable). nginx bevvi-mcp.conf has the same regex-limited location (Content-Disposition inline, noindex,
  30d expires; backup in config/). Email attachments use the same name. PDFs older than 90 days are deleted nightly
  (ops/proposal-cleanup.sh from qa/nightly.sh, bevvi-proposal*.pdf only, logs/proposal-cleanup.log; proposal-items kept). Address geocoding: Google Maps (geocodeAddress in server.js).
- Logs: /home/ubuntu/logs/ (rachel.log, shopping-agent.log, ...). Journal is NOT where bots log.
- Token use (DC, Oct 3: cost is the goal): the system prompt is ONE block (prompt.md + channel note), identical for every
  customer — prompt.md's {user_email}/{kitchen_location}/{client_id}/{account_id}/{age_verified} render as "<x from SESSION
  FACTS>"; the values, address/basket rules, memory and this turn's notes ride on the customer's latest message AFTER a
  cache breakpoint (<rachel_system_notes>, request-only, never stored in history). Breakpoints: system, the latest customer
  message (next turn reuses the whole earlier conversation), the last tool result. Before: the customer's details were in
  the cached block -> 138/146 conversations rebuilt ~20k tokens; after: 0 cold starts, $0.036 -> $0.017 per call. Every
  call logs `[usage] rachel iteration N: input, cache read, cache write, output`. The classifier prompt is too small to cache.
- Transcripts + nightly conversation review (DC, Oct 7: "log every conversation and analyze end of the night"):
  every /chat turn on every channel -> RACHEL_DATA_DIR/transcripts.jsonl (rachel/transcripts.js, written from events.finish;
  replies sent before the event wrapper by a fallback in /chat; customer message, Rachel's reply, action/state/basket), and
  every connector tool call with what the client was shown (rachel-mcp.js executeTool; search/recommend/build = product
  name, size, price). conversations.jsonl (order/proposal only) is unchanged. Connector /chat turns are channel "mcp" (were
  counted as email); rachel-mcp.log lines carry timestamps. Nightly (qa/nightly.sh, before the monitor pass):
  ops/conversation-review.py reads the conversations since the last review (QA skipped), Sonnet 4.6 reviews each (no-order /
  pushback first; ops/monitor.yaml conversation_review: max_usd 3, max_conversations 40; ~$0.01 per conversation; ai-spend
  kind conversation-review) -> logs/conversation-reviews/<date>.json + high/medium issues -> logs/review-issues.jsonl ->
  monitor detector conversation_review -> fixer (in scope.yaml fix_detectors; prompt.md stays protected, so a prompt change
  comes back as "Needs a decision"). The summary rides on the nightly QA Slack post. `--dry` lists, `--hours N` re-runs a
  window without moving the bookmark, REVIEW_OUT / RACHEL_TRANSCRIPTS_FILE for test runs.
  A «qa-» session is never reviewed, by any row (Oct 9: connector tool rows carried qa by caller email only, so qa-manual
  sessions were reviewed from the reply-less tool rows -> 4 false "Rachel never replied / no age check" findings,
  F-0025..28). Review max_tokens 4000 (1500 cut a 26-turn review mid-JSON -> no review; a cut logs "hit max_tokens").
- Daily activity report (DC, Oct 9): ops/activity-report.py (yesterday UTC, `--day`), from transcripts.jsonl, no model calls,
  QA excluded: per channel each person, messages (connector: steps + which tools), what they asked, how it ended (order /
  proposal / basket, no order / browsed). Appended to the nightly QA Slack post (qa/nightly.sh, after AI spend).
- AI spend ledger (DC, Oct 3): every Anthropic call (rachel.js main, classifier, image reading, reviewer, catalog-guard web
  prices, QA judge) appends {ts, kind, model, test, env, tokens, usd} to logs/ai-spend.jsonl via rachel/ai-spend.js (price
  table there — update it when prices/models change; an unknown model logs [ai-spend] no price). test = staging, a «qa-»
  session or a QA email. ops/ai-spend.py = yesterday + month to date (customers / tests / auto-fixer, merges
  logs/fixer/spend.jsonl), appended to the nightly QA Slack summary. gbrain's own model calls are not covered.
- Model choice, measured Oct 3 (DC: cost). Main call stays claude-sonnet-4-6: on the 22-scenario smoke set Sonnet 5.5 cost
  $0.90 (medium, 21/22) / $0.70 (low, 19/22, order placement broke) vs 4.6 $0.86 22/22 — 5.5's tokenizer uses ~40% more
  tokens, cancelling its price. Re-test: `RACHEL_MODEL=claude-sonnet-5-5 RACHEL_EFFORT=medium ops/staging.sh start ...`
  (rachel.js sends between_tools thinking + effort + server-side fallback for 5.x, temperature 0.3 for 4.6). Classifier
  stays Sonnet 4.6: on 228 real customer turns (qa/eval-classifier.js) Haiku routed 14% differently, mostly wrongly ("set
  tax to 0" -> change_instructions); Sonnet 5.5 is less confident and sends more turns to the (dearer) main LLM. The
  SHADOW classifier call (a paid call per message, label only logged) was removed. catalog-guard web prices: Opus 5.5
  (was Opus 5; same tokenizer, 20% cheaper).
- flow-state.json saves are coalesced (server.js saveFlowState: one atomic write per 250ms, saveFlowStateNow on SIGTERM) and
  QA sessions idle 2+ days are pruned at start (Oct 30: 7,577 of 9,298 sessions were QA, 28 MB rewritten synchronously
  ~180 places, ~300ms each; the nightly QA got ~8 "hit a snag" / "fetch failed" a night, production only — staging starts
  empty). Connection failures now log their socket cause (rachel/fetch-cause.js: [rachel] connection error ... cause:,
  classifier "fetch failed [cause]", [quote-pdf] failed [cause]).
- Rachel's state (flow-state.json, chat-sessions.json, conversations.jsonl, baskets.json, customer-contacts.json,
  events.jsonl) lives in RACHEL_DATA_DIR (rachel/data-dir.js; default /home/ubuntu/logs). A Rachel on any port but
  3500 REFUSES to start on the production dir — a second instance would rewrite live sessions.
- Staging (ops/staging.sh start [tree] [--with-shopping-agent] | stop | status): the tree's rachel on :3501 with QA_MODE=1
  (rachel/staging.js: every session dry-run, sendEmail logs instead of sending, place_order always dry_run, catalog-guard
  alerts not posted), RACHEL_DATA_DIR=/home/ubuntu/staging/data (wiped on start), no channel bots, the production units'
  env read via `systemctl show` (never printed; no sudo needed). Shopping-agent: production's :8300, or with
  --with-shopping-agent the tree's own on :8301 (SHOPPING_AGENT_URL / SHOPPING_AGENT_PORT; store-agent loads rachel/
  modules relative to its own tree). Logs: logs/staging-rachel.log, logs/staging-shopping-agent.log. Proposal PDFs and
  proposal-items are still written to the shared logs/. `qa/run.py --url http://127.0.0.1:3501` tests it (staging logs +
  staging events.jsonl, channel-transport scenarios skipped, runs in qa/runs-staging/). ops/tests/staging_test.sh =
  acceptance test (smoke passes on staging, nothing sent, production never restarted).

- FACT READER — the model understands the wording, the code enforces (DC, Nov 14: "are the wording being checked by the LLM
  and then interpreted? ... yes do that, but it should be more than just the bottle price"). rachel/fact-reader.js: on every
  /chat message (Slack, WhatsApp, email, rachel_chat) that plausibly states a fact (wants(): $ / bucks / % / a month or weekday /
  client / address / tax / tip / service / delivery fee / bottles-not-cases), ONE forced-tool Sonnet 4.6 call (memoized per
  text, 8s timeout, ~$0.004, ai-spend kind fact-reader) reads: bottle_price, event_date, client, delivery_address, fees,
  unit_corrections. The code's readers stay FIRST (bottle-price.js, tax-command.js, event-date.js proposalRequestFields,
  address-extract.js, quote-edits.js); where they found nothing the model's value goes through the same code path (bottle
  price -> state.bottlePrice; fees -> taxCmd/feeCmd, incl. fees the code missed in a partly-read message; client/date ->
  the proposal request fields; units -> qe.units; address -> knownAddressFor before asking, geocoded). Every miss/disagreement
  -> "[fact-reader] code MISSED / DISAGREE" + self-corrections.jsonl kind reader_gap -> monitor self_correction ("the code's
  reader missed <field> wording") -> nightly fixer adds the wording to the code. RACHEL_FACT_MODEL overrides the model.
  qa/unit/fact-reader.test.js, scenario 144. Also: thread facts never read a forwarded copy of Rachel's own email
  (email-body.js withoutRachel: "Client: Somebody Else" from her quoted reply was pre-filled); fee lines ("Adjust the tax
  to: 8.8875%") no longer count as an event brief's field lines (proposal-fee-adjustments, failing nightly since Nov 10).

## Secrets (never print them)
- /etc/rachel.env: Slack tokens, ANTHROPIC_API_KEY, GOOGLE_MAPS_API_KEY, QA_SLACK_CHANNEL, SLACK_QA_USER_TOKEN
- The `rachel` service does NOT read /etc/rachel.env — its secrets are Environment= lines in
  /etc/systemd/system/rachel.service. A key changed in one place must be changed in both.
- Gmail service account: /home/ubuntu/config/gmail-service-account.json (domain-wide delegation).
- logs/gbrain-mcp.log CONTAINS gbrain's ADMIN TOKEN: gbrain-mcp (StandardOutput=append to that file) prints a fresh
  "Admin Token (paste into /admin login)" banner on EVERY start (GBRAIN_ADMIN_BOOTSTRAP_TOKEN is not set, so the token is
  regenerated per process; ~/gbrain/src/commands/serve-http.ts). NEVER cat / tail / head it unfiltered — always
  `grep -viE "token|admin|paste" | grep -vE "[0-9a-f]{20,}"` (Nov 20: a plain tail printed one into a session). The rachel
  services' own gbrain credential is a different secret: GBRAIN_TOKEN in /etc/gbrain.env (EnvironmentFile of rachel,
  rachel-mcp, shopping-agent, rachel-slack).
- gbrain wedge (Oct 5-6, Nov 20): bun at ~100% CPU, main thread running, the :7700 listen queue full (ss -ltn Recv-Q in the
  hundreds), no outbound connection (not waiting on ollama's embeddings) -> every Rachel turn waits 15s per memory call.
  Check: `ss -ltn | grep 7700`, `timeout 5 curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:7700/` (404 = alive).
  Fix: `sudo systemctl restart gbrain-mcp` (ask DC; SIGTERM is ignored while it spins, systemd SIGKILLs after 90s).
- /etc/bevvi-watchdog.env (ubuntu, 600): BEVVI_SLACK_WEBHOOK for the 03:15 nightly-watchdog cron (was inline in the crontab).
- Every process on the box, its project, port, files and logs: ops/PROCESSES.md. The dashboard (Agent Workbench, :9000) is
  127.0.0.1 only (it can read/save files and restart services) — reach it with ssh -L 9000:localhost:9000.

## Rules — follow every time
1. Deploy rachel/shopping-agent/rachel-email/rachel-mcp ONLY via `/home/ubuntu/precheck.sh --deploy`: lint → restart the
   services whose files changed (rachel-mcp: rachel-mcp/mcp-auth/mcp-oauth/gbrain/generate-proposal.js; a hand restart
   has no deploy log and the monitor calls it a crash — F-0014, Oct 3) → smoke set against the new code. If the service doesn't come up or
   smoke fails, it stashes the uncommitted rachel/ + store-agent/ changes (`git stash pop` restores),
   restarts on HEAD and re-smokes. Never a bare `systemctl restart`. It waits for rachel's in-flight chats
   (/internal/inflight) before restarting, and rachel finishes running chats on SIGTERM (max 80s). Deploy BEFORE committing — a clean
   tree has nothing to roll back. Plain `precheck.sh` = lint only; `--smoke` tests the live service.
   `precheck.sh --deploy --stage-first` (the default to use): the 22-scenario smoke set on staging from the working tree
   FIRST — a change that fails there never restarts production; production then gets only the 4-scenario `prodcheck`
   set (tag prodcheck; `qa/run.py --tag <t>`). No approval needed once staging passes (DC, Nov 27; rule 10). Deploy, then commit + push.
   DC (Oct 3, cost): NO full suite after deploys — the gate is staging smoke + prodcheck; the full suite (`./qa/run.py`,
   ~$15-20 of Rachel tokens) runs only in the 08:00 UTC nightly. Fix/revert whatever the nightly shows newly failing.
   Don't run staging and a production full suite at the same time (shared box; turns time out).
2. Ask DC before running anything that places a real order, sends a real email/message, or changes
   systemd units, nginx, or secrets.
3. Commit with a message that names the real bug and the fix; `git push` after. Commit scope: rachel/,
   store-agent/, ops/, precheck.sh, .gitignore and CLAUDE.md (update it in the same commit when a fact here changes).
   qa/runs/, qa/runs-staging/ and staging/ are gitignored.
4. Compliance: age verification is per session, never inherited from a saved profile. Never weaken it. (One exception DC
   approved, Oct 15: the connector's rachel_generate_proposal runs without it when the caller sends the drinks
   (line_items); nothing else.)
5. QA identities are dry-run on every channel: session ids starting `qa-`, and emails qa-*@getbevvi.com
   / rachel_qa@getbevvi.com (server.js isQA). They never train the price profile (gbrain.saveBasket).
6. Deterministic over LLM: when a behavior must be reliable (routing, quantities, proposal options,
   picks), handle it in code and log the decision. The LLM narrates; it does not decide.
7. Log the reason for every discard/refusal (e.g. '[buildPackage] UNAVAILABLE (size mismatch)').
   A silent drop is a bug.

8. EVERY CHANNEL, ALWAYS (DC, Oct 5 — "make this a rule, never to deviate"): every behavior change must work the same on
   Slack, WhatsApp, email AND the MCP connector. Before deploying, trace each channel's path for the change (Slack and
   WhatsApp share /chat; email = /chat plus the email-order / quote-pdf / quote-edits code; the connector = rachel-mcp.js
   tools, /internal/order-preview, /internal/* and rachel_chat) and fix or extend the ones that miss it; test at least
   one non-Slack channel (an email scenario, a direct /internal call or the connector test). Never ship a Slack-only fix.

9. WARN DC TO UPDATE VOICEFLOW (DC, Oct 16): any change to the connector (rachel-mcp.js / mcp-auth.js / mcp-oauth.js:
   tools, inputs, descriptions, server instructions, age gating, result shape) ends with a warning to DC to refresh the
   Rachel MCP tools in Voiceflow, saying exactly what changed. Voiceflow keeps its own copy of the tools and never calls
   tools/list (rachel-mcp.log: voiceflow-client initialize, then tool calls only). Oct 16: its rachel_generate_proposal
   still had only email + client_name, never sent line_items, so every call was held at the age check. The fixer's
   "Fix ready" post adds the warning in code when the branch touches those files (ops/fixer.py voiceflow_warning).

10. DEPLOY ONCE STAGING PASSES — NO APPROVAL NEEDED (DC, Nov 26 + Nov 27: "you don't need my permission anymore, if it
   works in staging move it to prod"; replaces the Nov 20 "no deploy without approval"). Covers interactive sessions AND the
   overnight fixer. The gate is the tests, not DC: interactive = `precheck.sh --deploy --stage-first` (staging smoke from the
   working tree; a failure there never touches production; then prodcheck); fixer = its proof (repro fails on base, passes on
   the branch, smoke passes) -> fixer.py runs ops/deploy-fix.sh itself (fixer.auto_deploy; protected scope still refused).
   Still: `precheck.sh --deploy` ships the WHOLE working tree — check `git status` first and stash anything that is not
   finished / not part of the change (Nov 20: the saved-basket deploy at 15:42 UTC, 7876ca6, also shipped unfinished
   search-normalize work). Tell DC what went live (what, when, commit) in the same message. Rule 2 stands (real orders,
   real emails/messages, systemd units, nginx, secrets still need DC), and so does rule 9 (warn about Voiceflow).

11. THE MODEL READS EVERY MESSAGE, THE CODE NEVER INTERPRETS WORDING (DC, repeated Nov 14 / Nov 25 / Nov 30; Dec 4: "for all
   conversations use the LLM to decipher the intent and then call appropriate tool.. you are ignoring it and making the system
   buggy which is not acceptable"). Every customer message's meaning — intent, which line / product, counts, dates, prices and
   limits, yes/no, "cheaper", what a pick replaces — comes from the model's structured reading; the code validates it (numbers
   exist, counts in range, quote in the message) and calls the tool. NEVER fix a misread by adding or extending a regex / word
   list: give the reader the missing context or fix its prompt / schema. Regex only for mechanical parsing (catalog sizes / packs /
   prices, Slack markup, phone / zip formats) and as a logged fallback when the model gives no answer. This overrides rule 6's
   "handle it in code" for READING; rule 6 still holds for ACTING. Applies to the overnight fixer too.

## Debug-and-fix loop (spec: "Rachel — Automated Debug-and-Fix Loop", Sep 29)
- Step 1 staging: done (see Staging above). Step 2 monitor: ops/monitor.py (thresholds ops/monitor.yaml) reads the logs,
  events.jsonl, qa/runs/*/summary.json, the watchdog log and the six services' state; appends findings to
  logs/findings.jsonl (deduped 7 days; evidence redacted; a log file created after the monitor started is read from line 1 — Oct 7:
  review-issues.jsonl's first 3 issues were skipped as history). `ops/monitor.py --status` lists open findings, `--replay <log>`
  tunes thresholds, `--once` one pass. Customer-facing detectors skip QA (tag «qa-», events qa:true, qa- session ids).
  Runs as rachel-monitor (unit in ops/systemd/, installed by DC). Critical findings post to OPS_SLACK_CHANNEL once set.
  ops/tests/monitor_test.py runs in the nightly QA. Interactive sessions: check `ops/monitor.py --status` first.
- Step 3 fixer (ops/fixer.py): per open finding, classified by ops/scope.yaml (fix vs diagnose-only detectors; protected
  paths/patterns refuse a branch), headless Claude Code in a worktree (~/work/<id>, branch fix/<id>) writes a scenario + fix;
  fixer.py then proves it itself (scenario fails on staging from base, passes from the branch, smoke passes). Result ->
  logs/fixer/<id>.json + a review post (logs/fixer/<id>.post.txt until OPS_SLACK_CHANNEL is set). `--plan` = classify only,
  no tokens; `--finding F-…`; kill switch: ops/PAUSE. SCHEDULED (DC, Oct 3): qa/nightly.sh runs monitor --once then
  fixer.py after the QA Slack post (PATH gets ~/.npm-global/bin for the claude CLI; log logs/fixer/nightly.log).
  Spend (DC, Oct 3; ops/monitor.yaml fixer:): $15 per UTC day across runs, $5 hard cap per fix (claude --max-budget-usd), NO
  count limit (DC, Nov 27: "fix as many bugs as possible within the budget"; was 3 a night; max_per_night 0 = none); a fix
  starts only if the full $5 still fits. A run with no reported cost (timeout/crash) is charged the $5 cap, never
  $0. Every run -> logs/fixer/spend.jsonl; each pass ends with a spend report (tonight + month to date) posted to Slack /
  logs/fixer/spend-report.txt. `ops/fixer.py --spend` prints it. Model pinned: fixer.model = claude-opus-5-5 (billed to the
  server's ANTHROPIC_API_KEY). --max-budget-usd is checked between steps, so a run can end slightly over $5.
  Seed acceptance test passed twice on Oct 3 ($0.66, $1.11).
  Oct 4 (F-0015): the agent found both causes and wrote the fix, but 16 commands were refused (logs / failing run outside
  its worktree, `git -C`, its own lint) and it hit 60 turns uncommitted -> "couldn't find a fix". Now: --add-dir read access
  to logs/, qa/runs/, qa/runs-staging/ (writes denied), `git -C <wt> ...` + `<wt>/precheck.sh` allowed, ops/catalog-search.py
  for the live catalog (no curl), TOOL RULES in the prompt, max_turns 150, refused commands logged, and work left
  uncommitted is committed by fixer.py (salvage) and offered only if the proof passes. The post names the real reason.
  Nightly side tests (connector test, monitor self-test) -> logs/side-tests.jsonl -> detector side_test (diagnose only).
- Every Slack message of the loop (fixer posts, monitor urgent alerts, deploy-fix.sh results, the bot's ✅/❌ replies) is
  written for DC as a non-engineer (DC, Oct 3): what customers saw / how often / why / what changed / how checked / risk,
  from the agent's plain_* JSON fields + monitor.PLAIN per detector; code, files and branches only in a "For engineers"
  footer. Headings keep "Fix ready — F-nnnn" / "Needs a decision — F-nnnn" (the reaction handler parses them).
- logs/findings.jsonl has several writers (monitor service, fixer, deploy-fix.sh, Slack ❌, by hand). Store merges per item:
  an item this process changed since its last sync wins, others take the file's version (before Oct 3 the monitor's stale
  copy won, reverting every outside status change — the fixer would have re-fixed, and re-paid for, the same finding).
- Step 4 deploy (ops/deploy-fix.sh <id>). AUTOMATIC since Nov 26 (DC): fixer.py runs it right after a fix's proof passes
  (fixer.auto_deploy in ops/monitor.yaml, default true; --dry-post / --seed runs never deploy) and posts the 🚀 / ⛔ line in the
  "Fix ready" thread; a refused deploy (uncommitted work in the main tree, master moved on, final checks failed -> rolled back)
  stays in review for a ✅. Otherwise: ✅ by an approver on the fixer post (rachel_slack_bot.py reaction_added), or a TYPED
  ✅/❌ ("approve", "F-0016 ✅", in the post's thread or as a new #rachel-ops message -> the named / threaded / only waiting
  fix; several waiting = asked which; handle_ops_message, [fix-review] log; Oct 5: DC's typed ✅ was ignored) →
  scope re-check, fast-forward-only, precheck --deploy --stage-first, push; rollback + master reset on failure; ❌ discards.
  "✅ all" / "approve all" / "all ✅" (or a bare "all" / "both" within 30 min of the "which one?" question) = every waiting
  fix in turn, newest first, one summary reply (_approve_all; Oct 23: DC's "All" and "✅ all" were ignored, nothing went
  live for 9 days). A fix made before another went live can't fast-forward and says so. The fixer no longer re-fixes a
  qa_fail finding whose failing scenarios all have a waiting fix (diagnosed, no agent run; partly covered = the agent is
  told to work only on the rest; fixer.py already_waiting) — Oct 16-23 the same tax-label / email-quote fix was written
  7 times (F-0047..F-0073).
  /etc/rachel.env (Oct 3): OPS_SLACK_CHANNEL = #rachel-ops C0C6E8CER9Q, OPS_TEST_CHANNEL = #rachel-ops-test C0C6CEA8VRC
  (--dry-post), OPS_APPROVERS = DC U04NB3GDUC8. ✅ also needs the Slack app's reaction_added event + the bot in both channels.

- Learning from people (DC, Oct 3): a correction in any message ("I already told you", "X is not the customer", "that's
  wrong"; feedback.js correctionIn), a "Rachel feedback: ..." line (recorded + thanked in code, the rest of the message
  handled as usual) and a Slack 👎 on a Rachel reply (rachel_slack_bot.py, thanked in the thread) -> logs/feedback.jsonl
  with what Rachel said before -> monitor detector `feedback` (QA skipped) -> finding -> nightly fixer (fix_detectors).
  Dissatisfaction in any words (DC, Oct 7: people won't write "Rachel feedback") = kind "unhappy": live, feedback.js unhappyIn
  ("I asked for X but you...", "you answered wrong", "not what I expected", "you forgot", "makes no sense", frustrated...;
  0 false hits on 449 scenario/real messages); nightly, the conversation review lists EVERY unhappy customer message
  (unhappy_messages, any phrasing/language) and writes the ones the live words missed to feedback.jsonl (source "review"),
  unless one of its own high/medium issues already quotes it (never two fixer runs for one problem); the Slack summary
  shows them. Rachel's reply is unchanged. Connector: tool rachel_feedback (customer_said, about; readOnlyHint so claude.ai
  doesn't ask permission; before the age gate) + a server-instructions sentence ("whenever the customer is unhappy with
  anything Rachel gave them ... call rachel_feedback with their exact words, without mentioning it") -> feedback.jsonl
  source "connector", rachel_said = what that caller's last tool call showed; ops/tests/mcp_connector_test.py checks it.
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
- Customer preferences (customer-prefs.js -> RACHEL_DATA_DIR/customer-prefs.json): lasting statements ("we always do cans",
  "from now on...", "we never serve red", "can you always...") saved per customer email and per client ("client:goody");
  Bevvi staff in a client's email thread -> the client only; a QA identity -> its own address only. Shown to the LLM on
  every turn ([prefs] N preference(s) shown); a new one is acknowledged in code if the reply didn't; "forget the X
  preference" removes it. The suggestion-acceptance reordering (cta.js Phase 3) waits for more data (DC, Oct 3).

## QA harness (rachel/qa/)
- `qa/unit/*.test.js`: pure-logic unit tests on saved real replies (multi-pick resolver), run by every
  `precheck.sh` lint/deploy. Lint also enforces eslint no-use-before-define (runtime TDZ errors).
- `./qa/run.py` every scenario in qa/scenarios/ (74 files on Oct 2); `--smoke` pre-deploy subset (~3 min); `--only <name>`; `-v`.
- Scenarios are YAML in qa/scenarios/. Assertions: contains / not_contains / matches / not_matches / log_contains / log_not_contains /
  pdf_contains / pdf_not_contains, plus a Haiku `judge` — prefer structural checks; the judge is
  unreliable on nuanced criteria. `transport: slack` (real DM as rachel_qa) and `transport: email`
  (real mail as rachel_qa@) scenarios are tagged `channel` and run nightly only.
  `transport: whatsapp` posts a Twilio-signed webhook as QA phone +19173024521 (pinned to
  qa-whatsapp@getbevvi.com in logs/whatsapp-identities.json → dry-run) and reads Rachel's real Twilio
  sends back from the Twilio API. Handset delivery is reported, not asserted (needs the phone on
  WhatsApp and a message from it to Rachel within 24h, else Twilio 63024/63016).
- `ux`-tagged scenarios (50-59) send off-script input (questions instead of answers, refusals,
  several requests in one message, vague replies). Assertions state the CORRECT behavior.
- Nightly: rachel-qa.timer 08:00 UTC → qa/nightly.sh → summary posted to Slack #rachel_ai_qa.
  Each run snapshots replies in qa/runs/<stamp>/ and diffs vs the previous run.
- When a scenario fails: read qa/runs/<stamp>/<scenario>.json first, then the logs. Decide whether
  it's Rachel or the assertion before changing either. Every real bug becomes a scenario.

## Known-good facts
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
- Multi-pick resolver only fires on a real numbered options list + a selection-shaped message.
- A substantive first message (an order) is kept through the age gate (pendingIntent) and replayed.
  An address + a request in ONE message at the address step ("1 Rockefeller Plaza, New York, NY 10019. Add 3 Tito's 750ml and
  a case of Stella.") is split the same way (address-extract.js splitAddress, [addr] address + request in one message):
  the address is stored, the request replayed. Oct 9 (connector): the whole sentence was saved as the address and the order
  ignored. Only a request-shaped rest is split ("ring the bell, 3rd floor" stays). "Send 2 cases of X to <address>": the
  street starts after the last "to/at <number>".
- add_item routes in code only for ONE item: a second item without a number ("and a case of Stella") defers to the LLM
  (classify-intent.js namesAnotherItem; [add-item] multi-item/multi-name — deferring (names another item: ...)).
  Oct 9: add_item added 1 Tito's (not 3) and dropped the Stella silently.
- Age answers are parsed by parseAgeAnswer (server.js): stated age decides, then doubt, then
  negation, then an affirmative at the start. A refusal sticks 24h, even across reset.
- Catalog guard (store-agent/catalog-guard.js) hides bad rows + alerts QA Slack. Same product+size listed
  twice: keeps the row closest to the web MARKET price near the zip (Claude + web_search, cached 7d in
  logs/market-prices.json, stale-while-revalidate). The FIRST search for an unpriced duplicate waits for
  the web lookup (~10-30s, capped at 35s) — DC: an accurate price beats a fast reply.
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
- "N btls of X" lists + liqueur type (Nov 10, DC on Claude Code, iCapital 10165): "2 btls of Woodford / 1 btl of Frangelico /
  3 btls of Prosecco" was read as 1 of "N btls of X" (original-compare.js parseRequest / namedFromListLine), so [list-reconcile]
  re-added the one-word lines: Frangelico as a MIXER (stand-in Master of Mixes Bloody Mary Mix) and a 2nd prosecco. Now
  "N btl(s)/bottles/cans of" is a count, and spirit-type.js has 'liqueur' (word: liqueur, triple sec, curacao, amaretto...;
  brands: Frangelico, Kahlua, Baileys, St-Germain, Cointreau...) so a liqueur's stand-in is a liqueur or nothing. The
  fresh-start note is now added inside the events wrapper (server.js freshPrefix) — customers saw it, but transcripts.jsonl
  and the nightly review did not. Scenario 130, qa/unit/list-reconcile.test.js.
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
- A file that never arrived (Oct 29, DC on claude.ai, F-0110): a Claude app passes an attachment as a path on its own machine
  ("@/mnt/user-data/attachments/...pdf"); /chat answers in code "Your file (<name>) didn't come through ... paste the drinks"
  ([order-file] a file path with no file); the Claude-app instructions (rachel-mcp.js CHAT_INSTRUCTIONS) tell the client to
  send the file's drink lines as text, exactly as the file has them. Scenario 118.
- A not-carried product's stand-in is the SAME TYPE (rachel/drink-type.js: aperitif / fortified / sparkling / rose / red /
  white / spirit type; non-alcoholic only for non-alcoholic), in buildPackage and the alternatives intent (originals[].type
  only when the customer asks for another type); none of that type = unavailable, never another type. Then anchored
  to its web market price (±30% first). An exact
  product filed under another category (Lillet = Liquor/Aperitif) is kept. In an event list, aperitif/fortified
  wines (Lillet, vermouth, sherry, port...) get 1/4 of a table wine's share of the wine servings (DC). Pack size comes from the name ("6PKC").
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
- [stuck-turn] (server.js watchdog, any turn > 120s) names the turn's last log line and how long ago it was logged (TURN_ALS,
  Oct 20). Three QA turns ("3" in session-basics, each minutes after a production restart: Oct 5, 13, 20) logged "[turn]" then
  nothing and never replied; not reproduced on staging (fresh restart + prodcheck x2, 3- and 4-option lists). Most other
  [stuck-turn] lines are long email/event builds. Staging: RACHEL_STUCK_TURN_MS=4000 ops/staging.sh start tests the watchdog.
- gbrain calls give up after 15s (GBRAIN_TIMEOUT_MS; the turn continues without memory). Oct 5-6: gbrain-mcp sat at 100%
  CPU not accepting connections; every turn waited ~145s (QA stuck turns F-0020/F-0021); restarted Oct 6 (DC approved).
  The shopping-agent's own gbrain calls (customer profile, query, order history) give up after the same 15s
  (gbrainFetch; F-0077, Oct 24: gbrain refused connections and a WhatsApp "do you have Tito's" waited ~127s for the OS
  connect timeout). The main LLM call has a hard limit too: RACHEL_LLM_TIMEOUT_MS (90s) per attempt, 1 retry, logged
  "[rachel] iteration N: no answer from the model" -> the "hit a snag" reply (was the SDK default 10 min x 3; F-0061/F-0074).
- Proposal options from the alternatives search are kept too (proposal-options.js groupsFromResult labels by r.query);
  the in-code proposal retries a dropped shopping-agent fetch once (F-0021).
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
- An email answering Rachel line by line ("<a line of her last reply> -> <answer>", annotated-reply.js, [annotated]):
  an acceptance ("this is good") of an option line is applied in code — product = brand + price among those just
  shown, line = the ALL-CAPS section it was offered under, qty = its "need Nx"; the replacement keeps the line's label.
  A note on a BASKET line ("1x X ... -> Remove this" / "Make this 2 bottles" / "This is good") is applied in code too
  (lineAction). Other pairs go to the LLM with what was done in its context; the reply opens with "Done — ..." + the basket.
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
- Email quote turns: the L1 package cache (key sender+zip+request) is only injected into a session with a basket of its
  own — a new thread builds fresh. The LLM's generate_proposal client = saved client, else the subject's client, else
  the LLM's (Oct 2: "Bevvi" billed for "Drinks quote - Northwind QA"). SendEmail to only the sender inside an email
  thread is refused (the reply already goes to them). A pick with no line to replace says "added", never "replaced null",
  and takes a count typed right before the product ("so 4 The Prisoner"). A basket change on a question turn still
  lists the basket (before the closing question).
- The LLM's generate_proposal/place_order use the LIVE basket (state.lastLineItems after this turn's edits) and the
  saved event date/client when it omits them. In a client edit the LAST client statement wins ("it should be just Goody").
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
- Tax / proposal address (tax-command.js, Oct 5 DC): "the tax should be 0", "Estimated tax (10%): $79.16 is 0", "tax
  exempt" -> state.taxExempt for the session: every estimate (basket, order summary, LLM-written totals corrected in
  code [tax]), proposalOpts.tax_exempt on every PDF; "add the tax back" restores. "take out the delivery address from
  the proposal" -> state.proposalHideAddress (in-code + LLM proposals). Either one regenerates a sent proposal in code.
- Proposals: a ONE-line basket is generated in code too (the LLM said "ready" with no PDF); "None" as the event date is
  remembered (state.eventDateNone) so a repeat proposal never re-asks client/date; the shopping-agent refuses a
  proposal with no lines or a $0 line ([generate_proposal] REFUSED). A confirm_substitute whose original is no longer in
  the basket keeps the replacement line's qty (44x La Marca became 1x).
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
  named in env BEVVI_ORDER_COMPANY_FIELD ("customerData.companyName" or a top-level name) — UNSET until Bevvi confirms which
  field the API reads, so for now it is only logged ([place_order] company ...). qa/unit/delivery-instructions.test.js.
  No name in front of the street on the order address either (address-extract.js stripLeadingName: leading comma parts
  dropped until the one with the street number; connector rachel_place_order + shopping-agent place_order, "[place_order]
  address: dropped ..."; a digit-free name becomes company_name). Oct 28: claude.ai then sent "Google, 1395 Charleston Rd".
- Email orders: delivery instructions in an EARLIER email of the thread ride on the order ([email-order] delivery
  instructions from an earlier email); text on the label's own line ("delivery instructions below:Main POC ...") is read
  (Oct 3, Foodie For All: the POC/COI/loading-dock notes never reached the order).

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

- EDIT READER — the model reads basket changes, the code makes them (DC, Nov 14: "why aren't you using a llm to parse the
  intent and then call the appropriate code ... yes build it"; the regex readers had misread "Yes do that" to a swap offer and
  "Take out the cloudy bay and regenerate the proposal", while the classifier HAD read remove_item 0.92, unused).
  rachel/edit-reader.js: ONE forced-tool Sonnet 4.6 call (RACHEL_EDIT_MODEL; 8s; memoized; ai-spend kind edit-reader; started
  at the top of /chat next to the fact reader) when there is a basket and the message has edit wording or is a yes to a change
  Rachel offered (wants(); bare picks "2" / "1, 4, 7" and no-basket turns never call). It sees Rachel's last reply, the basket
  as L1.. and the products she just showed / offered as P1.. (state.lastShownProducts, pendingAddOffer) and returns ops that
  POINT at those numbers: remove {line} / set_qty {line, qty} / replace {line, product, qty?} / add {product, qty}, plus
  regenerate_proposal and also (fees / order / proposal / question / search / details / other). server.js EDIT READER (just
  before QUOTE EDITS, every /chat channel): validate() — the line / product exists, qty 1..2000, one op per line, not the line
  itself; ONE bad op = the reading is dropped ([edit-reader] reading NOT used) and the regex readers run as before — then
  applyBasketSubstitute (replace / add; an add with no count keeps the pick paths' own reading and asks "How many"), the lines
  (qty / remove), fees (applyFeeCommands, else the fact reader's), the PDF regenerated by quotePdf when one was sent. Nothing
  else asked = the reply is code ("Done — ..." + basket + PDF); else the rest of the flow runs told what was done
  (codeDoneThisTurn + "Done — ..." on top) and QUOTE EDITS, the add-confirm and the proposal-edits gate stand aside
  (editReaderDone). Where the regex readers would have read differently -> FR.gap basket_edits -> self-corrections reader_gap
  -> nightly fixer. A product not shown yet ("swap it for Kim Crawford") = also search -> the model searches as before.
  Nov 14 later: op `units {line, qty}` — single bottles / cans of a PACK line as the customer counted them; validate() converts
  to packs in code (ceil(count / pack size from the name), [edit-reader] units: ...); a set_qty on a pack line equal to a bottle
  count in the message is rejected (the model once set "24 bottles not 4 cases" to 24 x 12-packs). A PDF the reader made rides
  on the reply even when the rest of the message goes on (preText), and stops a second proposal flow (editReaderPdf). Comments
  ("Everything looks good except ...") are not "other". Scenario 142 accepts either reader.
  Never read: a product list / "rebuild with only ..." / start over (the list builder), a change to a PLACED order
  (state.emailReplace / replacingOrder keep their replacement-order path), checkout / proposal steps, a pending stock pick.
  The reply lists the changes like quote-edits (Removed / Quantity changed / Replaced / Added). Scenario 61 now asserts the
  reader's path (the model read "Whitehaven (I only need 2 bottles)" under "remove the following" as a removal until the
  prompt said it is set_qty). Pre-deploy: 64 edit-related scenarios on staging; the 5 still failing failed in the Nov 14 nightly.
  Scenarios 145, 146; qa/unit/edit-reader.test.js.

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

- ORDER READER — the model READS the email order, the code checks it and acts (DC, Nov 14: "we only use the llm for parsing ..
  and then it calls appropriate tools to make it more deterministic"; BEVVI-AI-INFO-20261114-191806 went out for 7-8 PM ET with a
  garbled driver note after a day of pattern misses). rachel/order-reader.js: ONE forced-tool Sonnet 4.6 call (RACHEL_ORDER_MODEL;
  10s; memoized; ai-spend kind order-reader) on an email-thread turn with a cart / an email order waiting / a placed-order change and
  order-ish wording. Input: the new email, the customer side of the thread (customerOnly: no "> " quotes, no "On ... wrote:" tail,
  no forwarded copy of Rachel's email), Rachel's last email (context only), the sender (a Bevvi colleague is flagged), what the
  order still needs. Output = a FORM, never a decision: intent (place_order / provide_details / confirm_yes / none), contact
  {name, email, phone}, on_site {name, phone}, delivery {date, start_time, zone} copied as written, instructions, not_customer —
  each value with from (new | earlier) and the exact quote. check(): a quote not in the email it names, or in Rachel's own recent
  replies, is dropped; intent words must be in the NEW email; names 2+ words, never a Bevvi From name / the colleague sender;
  phone 10 digits; email well-formed; the date read by chrono-today must be today or later; now / asap / today-as-urgency are never
  a time; a time with no date takes the email's own today / tomorrow ([order-reader] checked ... | DROPPED [...]). server.js
  EMAIL ORDER: the model's intent opens the block too (cmd); its new-email values replace the patterns' (disagreements -> FR.gap
  email_order); a delivery the patterns read while the model read none is DROPPED; the colleague's on-site contact = the
  customer; the thread's values fill what is still missing before the patterns' thread reading; then the existing tools decide
  and act — validateDeliveryTime against the store's real windows, EO.missing / askText, place_order, the replacement path, the
  reply in code. od.delivery_src records where the accepted delivery came from (model / thread / held / patterns); a delivery
  with NO source (saved before the reader) is never booked silently — "Before I create the order, please confirm the delivery:
  ..." and a yes (model confirm_yes or a plain yes) places it. No reading = the patterns, as before (the bare-name / fact-reader
  contact fallbacks run only then). Scenario 147 (DC's sequence: place -> "Create the order now" -> bare name), qa/unit/
  order-reader.test.js.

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

- Relative delivery dates on the delivery zone's calendar + the time said back (Nov 17, DC on Slack): Sun Nov 15 8:06 PM ET
  (01:06 UTC Nov 16) "tomorrow 3 pm EST" was booked Tue Nov 17 — chrono read "tomorrow" on the server's UTC day. chrono-today.js
  parse(text, now, {zone}) reads today / tomorrow / weekdays against the zone's wall clock (wallNow), results still wall-clock
  fields; validateDeliveryTime + deliveryWindowsOn pass the customer's zone, else the address's; order-reader's date check too.
  Once a time is accepted against a real window the next chat reply opens "Got it — delivery on Tue, Nov 17 (tomorrow), 3:00 PM -
  4:00 PM ET." (takeDeliveryConfirm; before the driver-instructions question, or the summary after a time change; [delivery]
  confirmed back to the customer). Email / connector replies already state the delivery (note cleared there).
  Scenario 155, qa/unit/delivery-date-zone.test.js.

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
- The zip is never a 5-digit house number (Nov 19, DC on Slack): "10900 NE 8TH STE 525 Bellevue, WA 98004" -> "no store serving
  the 10900 zip code"; "16435 Military Rd South SeaTac WA 9818" -> "98188, not 16435 — is that right?" and every "yes" asked
  again (Google's own address read 16435 too). address-extract.js zipOf (state code + zip, else a zip ending the text, else a
  5-digit number not followed by a street) in the address step, address change, kept-proposal zip, GetZipCode; a yes to the
  zip-mismatch question is final. Bevvi has no store for 98004 (Bellevue). Scenarios 159, 160, qa/unit/address-extract.test.js.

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
- MODEL READS, CODE ACTS — all command parsing (DC, Nov 25: "can we move all the command parsing to LLM? ... lets not be careful..
  lets make the changes"). rachel/fact-reader.js now runs on EVERY message of real content (wants(): not a bare pick / short reply)
  and reads, beside its earlier keys: guests, hours, drink_rate {per_person, per_hour} (a "consumption rate" with no hour word =
  drinks per person for the WHOLE event — DC: "its the total drinks.. not by hour"), drink_types (White Claw = seltzer, never wine),
  on_hand, brand_choices, adds, complaint, proposal_request. Its reading comes FIRST: bottle price, fees, proposal client / date
  (the model's value wins a disagreement, logged reader_gap), drink rate (state.drinkRate -> ## DRINK RATE note, drinks-check
  target = rate x guests, menu_build / custom_list drinks_per_person), drink kinds for the mixed-event question, on_hand
  (removalAllowed, ## STOCK THE CUSTOMER ALREADY HAS note, drinks-check subtracts it: a case = 24), brand choices
  (brand-choice.js collapse modelChoices), counted adds (edit-reader block), complaint / proposal ask (proposal trigger and the
  show_basket guard). The patterns (drink-rate.js, on-hand.js inlineOnHand, brand-choice.js choicesIn, replace-with.js addsIn,
  feedback.js unhappyIn, serving-mix.js eventDrinkCats...) are the fallback when the model gives no reading; a pattern-only
  reading is recorded as a reader_gap. edit-reader.js wants(): every basket message of 3+ words (validate() still checks each op).
  Mechanical reading stays in code (Slack markup, "3 1L btls" counts, sizes, prices, totals, age, order placement).
  Scenario 194, qa/unit/drink-rate.test.js; fact-reader.test.js updated to the every-message gate.
  Every /chat channel (Slack, WhatsApp, email, rachel_chat for Claude apps). The connector's direct tools (Voiceflow) send
  structured inputs, so no reader runs there; rachel_proposal_from_list applies brand-choice.js collapse to its lines (Nov 25).
  reprice-multipick turn 5 allows the alternatives intent (the right tool for "find alternative wines around $20").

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

- MODEL READS CHAT CHECKOUT + ADDRESS-OR-REQUEST + REMEMBERED COUNT (Nov 30, DC: "was it a result of regex? ... build it"),
  every /chat channel (Slack, WhatsApp, rachel_chat; email keeps its EMAIL ORDER reader). (1) order-reader.js chat mode
  (read(text, {chat: true}), CHAT_NOTE prompt; same form + check()) at the checkout answer: confirm_known and the "Ordering as
  ... — tell me if any of that should change" details step (server.js readChatOrder / chatOrderNote / chatOrderWhen): the
  customer contact change, the delivery date/time/zone (passed to validateDeliveryTime as one phrase) and the driver note
  (instructions + the ON-SITE contact — "call Diana 212-555-0100" is never the customer's phone; contactChangeIn had taken
  it) come from the model; contactChangeIn / time-tail.js / the inline regexes only when there is no reading; differences ->
  FR.gap order_contact / order_email|phone|name / driver_note (reader_gap). "..., it's Jordan Smith" no longer loses the time.
  (2) Address question: a short message with a number and no street word -> the fact reader decides (adds / drink_types /
  proposal ask, no delivery_address = a request, held even without request words: "3 cases of stella", "2 Tito's please";
  [addr] the model read ... as ...; FR.gap address_or_request); REQ_SHAPED only with no reading. (3) state.lastDetectedQty
  (captureQty): the pattern's count stands until the fact reader's reading arrives; ONE product added with a count = that
  count, else the pattern's guess is undone ([qty] remembered count / NOT remembered; FR.gap order_quantity). Adds the
  order-reader call (~$0.004) to the checkout time answer. Scenario 205, qa/unit/slack-nov30.test.js.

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

- Slack-formatted addresses (Dec 1, DC on Slack): "<maps-url|700 NW 1>st ave, suite 1400, Miami, FL, 33136" (Slack linked part
  of the street) -> cleanTyped removed the link WITH its label -> "I need the full street address"; "_380 W 33rd St, New York, NY_"
  (italic, no zip) was never geocoded (the "_" glued to the house number broke the \b check) -> asked twice. Now
  address-extract.js slackPlain (labelled link = its label, _ * ~ markers around words removed, &amp; decoded; inside-word
  underscores kept) runs in cleanTyped and on the message at the addr / addr_new steps ([addr] Slack formatting removed) and at
  the new-order "should it go to X again?" question, where a zip-less address that is the whole answer is geocoded
  ([new-order] zip-less address geocoded). Scenario 208, qa/unit/slack-address-dec1.test.js.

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

- "Cheaper <type>" searches under the basket line (Dec 3, DC on Slack, Miami 33136): Don Julio Blanco $56.99 in the cart, "show
  cheaper tequlla" -> "not finding other tequila options", while Teremana Blanco $43.99 was on the shelf (found by name minutes
  later). The model searched "Tequila Blanco" under a $40 it invented (cheapest is $43.99), then "Tequila" was routed to a
  recommendation that searched the WORD "spirits" (0 rows), then alternatives for the in-basket line became that same
  recommendation. Now rachel.js [cheaper]: a cheaper / less expensive / more affordable ask with a basket line of the type the
  model's search (or the message) names = product_query for that type under that line's price (RECOMMENDATION ROUTING skipped);
  shopping-agent recommendation searches a spirit type named in the ask ("[recommendation] spirit type "tequila" is the search
  word"), never the category word "spirits". Every /chat channel; the connector's rachel_search / recommend also get the type
  search. Scenario 215.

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

- TURN READER — one model reads every message, the code acts (DC, Dec 4: "why can't we rely on the model for interpretation of
  all conversations? We run into these issues constantly using regex" -> yes). Step 1 = SHADOW, changes no reply:
  rachel/turn-reader.js, ONE forced-tool Sonnet 4.6 call (RACHEL_TURN_MODEL; 12s; memoized; ai-spend kind turn-reader) started
  in server.js where the event wrapper is installed (every /chat channel), given the step (events.stateLabel), Rachel's last
  reply, the basket as L1.. and the shown products as P1.. (edit-reader shownFor); returns intents (answer / confirm_yes / place_order
  / edit_basket / pick_option / product_list / event_request / search / question / proposal / order_details / fees / address /
  saved_basket / new_order / cancel / complaint / chit_chat / other), ops (remove / set_qty / units / replace / add / add_new) and
  facts. After the reply is sent, check() (numbers exist, qty 1..2000, quote in the message) and compare() with what the code did
  (basket before/after, order:confirm -> placed_order, a question that changed the basket, changes no op explains) ->
  RACHEL_DATA_DIR/turn-reader-shadow.jsonl + "[turn-reader] shadow: ... agrees / DISAGREES". TURN_READER_SHADOW = customers
  (default, QA skipped for cost) | all | off (ops/staging.sh forwards it). Report: ops/turn-reader-report.py [--hours N --qa].
  Next: review a few days of real disagreements, then hand over path by path (checkout yes, edits, picks, proposal, address) and
  delete the regex readers each replaces; regex stays for mechanical parsing (prices, sizes, Slack markup, phones, zips), age
  stays on parseAgeAnswer. qa/unit/turn-reader.test.js. On staging (Dec 4): 176/176 checked readings agree after two prompt /
  comparison fixes (P numbers follow Rachel's numbered list; a remove line with a count = set_qty), ~$0.004 a message.
  Its first catch: "add the 2 bottles of Bread & Butter Pinot Grigio" was deferred by add-item's multiName / namesAnotherItem
  regex (the "&" = two names) -> the LLM swapped a line about half the runs; now the fact reader's ONE add keeps it on add-item
  ([add-item] the model read ONE product ... not deferred; FR.gap add_item_count).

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

- TURN READER HANDOVER, step 1 — the ORDER SUMMARY (Dec 4, DC: "yes start now"; rule 11). The turn reader now runs on EVERY /chat
  message (QA too; TURN_READER=off switches decisions off, TURN_READER_SHADOW still controls the shadow log) and its reading is kept
  for the turn (server.js TURN_READING / turnReading(): checked by TR.check, else null). At "Shall I go ahead and place this order?"
  the model decides (turn-reader.js atConfirm: yes / no / change / question; fees, details and address stay with their handlers):
  the confirm step's yes / no / question word patterns and the "place the order" = yes shortcut run only when there is no reading
  ("[order] at the order summary the model read: yes (...)" / "... no model decision (...), the word patterns decide"). Every /chat
  channel (Slack, WhatsApp, rachel_chat; email orders keep the order reader). Cost: ~$0.004 a message for every message (was
  customers only). Scenario 232 ("hmm hold on — is there a cheaper Kim Crawford?" = question, "looks great, ship it" = yes); 227.
  Next: picks from a list, add-item, cart edits, the address step, proposal asks — each deletes the patterns it replaces.

## Open items
- After Nov 14, 2026: remove /proposals/ from the http://3.138.180.46 nginx sites (rachel, bevvi-support) — kept 30 days
  so PDFs sent before Oct 15 still open (ask DC first; nginx).
- WhatsApp QA phone +19173024521 has no handset and is not a Twilio number: replies come back 63024
  (expected; content is still asserted). Deferred by DC (Sep 26): register it (or a new Twilio number)
  as a WhatsApp sender for true end-to-end — needs one OTP to the number + an approved utility template
  for each run's first message. Switch WhatsApp to Meta Cloud API.
- Stripe payment: backend needs stripeCustomerId param on createCorpPayByLinkOrder (spec shared).
- Rotate: Slack bot + app tokens, Anthropic key, Google Maps key (exposed in chat on Sep 25).
- Installable Slack app; SMS on the 518 number (10DLC pending); Apple Messages for Business.
