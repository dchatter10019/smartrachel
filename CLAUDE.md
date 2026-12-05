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
- gbrain (port 7700): customer memory; rachel/gbrain.js (calls give up after 15s). gbrain-mcp unit.
- rachel-mcp (port 3600, 127.0.0.1 only) = the "rachel" MCP connector, public at https://mcp.getbevvi.com/rachel/mcp
  (nginx /rachel/ -> :3600; the "bevvi" transactions MCP is /mcp -> :8000). API keys + OAuth 2.1; age gated per key;
  Claude apps get only rachel_chat + rachel_feedback, Voiceflow / other clients get every tool.
  Detail: docs/claude/connector-mcp.md.
- rachel-slack: rachel/rachel_slack_bot.py (Bolt, Socket Mode). Log: logs/slack-rachel.log
- rachel-email: rachel/email-agent.py (polls rachelai@ every 60s, every email -> Rachel /chat; thread->session map
  logs/email-thread-sessions.json). Log: logs/email-agent.log. Detail: docs/claude/email.md.
- rachel-whatsapp: rachel/rachel_whatsapp_bot.py (Flask + Twilio; invite gate; admin page). Env: /etc/rachel-whatsapp.env
- Proposals: rachel/generate-proposal.js -> https://mcp.getbevvi.com/proposals/bevvi-proposal-<client>-<date>-<rand>.pdf;
  line items in logs/proposal-items/<pdf>.json. Detail: docs/claude/proposals.md.
- Logs: /home/ubuntu/logs/ (rachel.log, shopping-agent.log, ...). Journal is NOT where bots log.
- Rachel's state lives in RACHEL_DATA_DIR (rachel/data-dir.js; default /home/ubuntu/logs). A Rachel on any port but
  3500 REFUSES to start on the production dir.
- Staging: ops/staging.sh start [tree] [--with-shopping-agent] | stop | status -> rachel on :3501, QA_MODE=1 (all dry
  run, nothing sent), data in /home/ubuntu/staging/data (wiped on start). Detail: docs/claude/ops-observability.md.
- Every process on the box, its port, files and logs: ops/PROCESSES.md.

## Key commands
- Deploy: `/home/ubuntu/precheck.sh --deploy --stage-first` (staging smoke from the working tree, then prodcheck on
  production). Plain `precheck.sh` = lint + unit tests; `--smoke` tests the live service. `git status` first (rule 10).
- QA: `./qa/run.py --smoke` / `--only <name>` / `--tag <t>` / `-v`; staging: `qa/run.py --url http://127.0.0.1:3501`.
  Full suite (`./qa/run.py`, ~$15-20) only in the 08:00 UTC nightly. Failing scenario: read qa/runs/<stamp>/<name>.json.
- Open findings: `ops/monitor.py --status` (check first in interactive sessions); fixer spend: `ops/fixer.py --spend`.
- Load a proposal into a session: POST localhost:3500/internal/session-basket {session_id, from_proposal}.
- gbrain alive?: `ss -ltn | grep 7700`; `timeout 5 curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:7700/` (404 = alive).
- Live catalog lookup: `ops/catalog-search.py`. Turn-reader report: `ops/turn-reader-report.py [--hours N --qa]`.

## Principles that apply to every change (detail in the rules below)
- The model reads every message (intent, lines, counts, dates, prices, yes/no); the code validates and acts (rule 11).
  Never add a regex / word list to interpret wording. Regex only for mechanical parsing (sizes, prices, Slack markup,
  phones, zips) and as a logged fallback.
- Every behavior works on Slack, WhatsApp, email AND the MCP connector (rule 8). Connector change -> warn DC about Voiceflow (rule 9).
- Acting is deterministic and logged; every discard / refusal logs its reason (rules 6, 7).
- QA identities are dry runs everywhere; age is verified per session, never weakened (rules 4, 5).
- Wine / spirits default to 750 mL unless a size is stated; customer-named products are never budget-upgraded; stock 0
  is out of stock everywhere (docs/claude/catalog-search.md).

## Current state — the model decides every route (Dec 5)
rachel/turn-reader.js reads every /chat message (one Sonnet 4.6 call, ~$0.004) and its checked reading decides every routing
point: checkout, order summary, list builds, picks, add-item (incl. add vs replace), new order, offers' yes/no, saved baskets,
address vs request, placed-order changes, checkout steps, complaints, check-again, drinks check, staff asks. Wording regex runs
only when there is no reading, and logs "the model decides" on every disagreement. New interpretation bugs go into the
reader's prompt / schema, never a new regex. Every other wording reader (event build, sizes, mixers, styles, serving mix,
quantities, yes/no at every step, proposal options, contact/time/instructions changes) is model-first too: rachel/model-facts.js
(fact reader) and server.js modelDecides() (turn reader). Detail: docs/claude/model-readers.md (TURN READER HANDOVER, every route;
EVERY WORDING TO THE MODEL).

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
   store-agent/, ops/, precheck.sh, .gitignore, CLAUDE.md and docs/claude/ (update CLAUDE.md, or the docs/claude/ file
   that holds the fact, in the same commit when a fact changes; new fix history goes in docs/claude/, not CLAUDE.md).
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

## Reference index (docs/claude/ — read only when the task touches that area)
Everything moved out of this file on 2026-12-05 is there word for word (full original: CLAUDE.md.backup, not in git).
- docs/claude/connector-mcp.md — rachel-mcp tools, auth / OAuth, age gate, Claude-app chat-only mode, new-chat resets.
  Read before touching rachel-mcp.js, mcp-auth.js, mcp-oauth.js or anything Voiceflow calls.
- docs/claude/email.md — email agent, thread history / thread facts, fresh forwards, order files, subject client,
  email orders and quotes. Read before touching email-agent.py, email-*.js, thread-facts.js or email-order.js.
- docs/claude/model-readers.md — fact reader, edit reader, order reader, chat checkout reader, turn reader (shadow +
  handover). Read before touching any reader or replacing a regex path.
- docs/claude/basket-edits.md — list builds, picks / stand-ins, swaps, add vs replace, quote edits, on-hand stock,
  basket hygiene, original compare, saved baskets. Read before touching basket changes or saved-baskets.js.
- docs/claude/catalog-search.md — catalog API facts, search fallbacks / relevance / normalize, stock, catalog guard,
  stand-in types, 750 mL default. Read before touching search, catalog-api.js, functions.js picks or stock.js.
- docs/claude/events-packages.md — serving mix, event prefs, ceilings, mixers, drinks per person, Voiceflow parity,
  rebuild guard. Read before touching menu_build / buildPackage event logic.
- docs/claude/orders-checkout.md — age gate, address / zip / airport-FBO, cart clearing and idle expiry, delivery
  windows and zones, order fees, placed-order changes, driver instructions. Read before touching checkout or placement.
- docs/claude/proposals.md — PDF storage / links / cleanup, proposal requests and options, fees, proposal guard.
  Read before touching generate-proposal.js or the proposal flow.
- docs/claude/ops-observability.md — token caching, transcripts + nightly review, activity report, AI spend, model
  choice, state dir, staging detail, stuck turns, timeouts. Read for cost / model questions, logs or staging trouble.
- docs/claude/debug-fix-loop.md — monitor, fixer, deploy-fix, Slack approvals, learning from feedback, customer prefs.
  Read before working on ops/monitor.py, ops/fixer.py, findings or #rachel-ops posts.
- docs/claude/fix-history.md — dated reviews spanning several areas (Nov 10 - Dec 4). Read when a nightly scenario
  fails or a bug looks like one fixed before (search it for the scenario number or customer).
