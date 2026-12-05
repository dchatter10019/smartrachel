# Debug-and-fix loop (monitor, fixer, deploy-fix), learning from people, customer preferences

Moved verbatim from CLAUDE.md on 2026-12-05 (original order kept). Rules and the index are in CLAUDE.md.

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
- Customer preferences (customer-prefs.js -> RACHEL_DATA_DIR/customer-prefs.json): lasting statements ("we always do cans",
  "from now on...", "we never serve red", "can you always...") saved per customer email and per client ("client:goody");
  Bevvi staff in a client's email thread -> the client only; a QA identity -> its own address only. Shown to the LLM on
  every turn ([prefs] N preference(s) shown); a new one is acknowledged in code if the reply didn't; "forget the X
  preference" removes it. The suggestion-acceptance reordering (cta.js Phase 3) waits for more data (DC, Oct 3).
