# Ops and observability: tokens, transcripts, reviews, AI spend, models, state, staging, timeouts

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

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
