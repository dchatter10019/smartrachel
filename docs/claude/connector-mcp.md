# MCP connector (rachel-mcp): auth, age gate, tools, Claude apps, Voiceflow

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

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
- A file that never arrived (Oct 29, DC on claude.ai, F-0110): a Claude app passes an attachment as a path on its own machine
  ("@/mnt/user-data/attachments/...pdf"); /chat answers in code "Your file (<name>) didn't come through ... paste the drinks"
  ([order-file] a file path with no file); the Claude-app instructions (rachel-mcp.js CHAT_INSTRUCTIONS) tell the client to
  send the file's drink lines as text, exactly as the file has them. Scenario 118.
