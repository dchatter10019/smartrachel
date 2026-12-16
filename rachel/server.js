
// Zip coverage via Bevvi's API, not the local store registry. The registry is the
// store-agent layer we no longer route orders through; product search and
// createCorpOrder both key on ?zipcode=. Real bug: 332 Pine St, San Francisco 94104
// was rejected as "no store" because the registry has no SF entry — Bevvi serves it
// (under client 'airculinaire'). Probe each known client; remember the one that works
// per zip so search/order use it too (fooda vs airculinaire differ by zip: the Bronx
// is fooda-only, SF is airculinaire-only).
const zipClientCache = {};
async function checkStoreCoverage(zip) {
  try {
    for (const client of ['bevvibot']) {   // single probe: the backend resolves the store from the zip
      const covQ = { zip, q: 'wine', limit: 1 }, cu = require('./catalog-api.js').catalogUrl(covQ), url = cu.url;   // legacy or getProducts (catalog-api.js)
      // Bevvi's search answers 503/429 in bursts (Sep 30: 17 sessions were told "we don't serve 10019" during
      // one). Retry twice; still failing = coverage UNKNOWN (null: the address is accepted, search retries later),
      // or the zip's earlier answer — never "no store".
      let res = null, why = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        try { res = await fetch(url); why = res.ok ? '' : 'HTTP ' + res.status; } catch (e) { res = null; why = e.message; }
        if (res && (res.ok || (res.status < 500 && res.status !== 429))) break;
        if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 600));
      }
      if (!res || !res.ok) {
        console.log('[coverage] zip', zip, 'catalog unreachable (' + why + ') — coverage unknown, not refused' + (zipClientCache[zip] ? ' (served earlier)' : ''));
        return zipClientCache[zip] ? { zip, store_count: 1, client: zipClientCache[zip], stores: [{ name: zipClientCache[zip] }] } : null;
      }
      const data = require('./catalog-api.js').rowsFrom(await res.json().catch(() => null), cu.mode, covQ);
      if (Array.isArray(data) && data.length > 0) {
        zipClientCache[zip] = client;
        console.log('[coverage] zip', zip, 'served by client', client);
        const est0 = (data[0] && data[0].establishmentId) || '';
        return { zip, store_count: 1, client, establishmentId: est0, stores: [{ name: client }] };
      }
    }
    console.log('[coverage] zip', zip, 'not served by any known client');
    return { zip, store_count: 0, stores: [] };
  } catch (e) {
    console.error('[rachel] checkStoreCoverage error:', e.message);
    return null;
  }
}

const MF = require('./model-facts.js');   // rule 11 (Dec 5): every wording read by the model; patterns only as the logged fallback
const express = require('express');
const { rachelChat } = require('./rachel.js');
const { getCustomerContext, getD2CSession, saveD2CSession, saveBasket, clearBasket } = require('./gbrain.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chrono = require('chrono-node');

// ── Delivery time-slot validation ───────────────────────────────────────
function parseTimeWindow(windowStr) {
  const m = windowStr.match(/(\d{1,2}):(\d{2})\s*(AM|PM)\s*-\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return null;
  const to24 = (h, mm, ap) => {
    h = parseInt(h, 10);
    if (ap.toUpperCase() === 'PM' && h !== 12) h += 12;
    if (ap.toUpperCase() === 'AM' && h === 12) h = 0;
    return h + parseInt(mm, 10) / 60;
  };
  return { start: to24(m[1], m[2], m[3]), end: to24(m[4], m[5], m[6]) };
}

async function checkDeliveryAvailability(establishmentId, dateStr) {
  try {
    const fetchFn = (url, opts) => import('node-fetch').then(({default: f}) => f(url, require('./log-tag.js').withQAHeader(url, opts)));
    const url = 'https://api-client.getbevvi.com/api/bevviutils/getDeliveryDateTimes?accountId=rachel&establishmentId=' + encodeURIComponent(establishmentId) + '&date=' + encodeURIComponent(dateStr);
    // One retry on a 5xx / dropped connection. Nightly Oct 3 (email-order-command): one failed lookup and the customer
    // was asked for "the delivery time" with no windows listed — and nothing in rachel.log said why.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetchFn(url);
        if (res.ok) return await res.json();
        console.log('[delivery-check] windows lookup ' + establishmentId + ' ' + dateStr + ': HTTP ' + res.status + (attempt === 1 && res.status >= 500 ? ' — retrying' : ' — no windows'));
        if (res.status < 500) return null;
      } catch (e) {
        console.log('[delivery-check] windows lookup ' + establishmentId + ' ' + dateStr + ' failed: ' + e.message + (attempt === 1 ? ' — retrying' : ' — no windows'));
      }
      if (attempt === 1) await new Promise(r => setTimeout(r, 1000));
    }
    return null;
  } catch (e) {
    console.log('[delivery-check] checkDeliveryAvailability error: ' + e.message);
    return null;
  }
}

// ── Channel capabilities config (live-reloaded) ─────────────────────────────
const CHANNEL_CONFIG_PATH = '/home/ubuntu/rachel/channel-capabilities.json';
let channelConfigCache = null;
let channelConfigMtime = 0;

function getChannelConfig() {
  try {
    const stat = fs.statSync(CHANNEL_CONFIG_PATH);
    if (!channelConfigCache || stat.mtimeMs !== channelConfigMtime) {
      channelConfigCache = JSON.parse(fs.readFileSync(CHANNEL_CONFIG_PATH, 'utf8'));
      channelConfigMtime = stat.mtimeMs;
      console.log('[channel-config] (re)loaded, mtime:', stat.mtimeMs);
    }
  } catch (e) {
    console.error('[channel-config] failed to load, falling back to permissive defaults:', e.message);
    channelConfigCache = null;
  }
  return channelConfigCache;
}

function getCapabilities(format) {
  const config = getChannelConfig();
  const defaults = { can_place_order: true, can_generate_proposal: true, can_add_to_cart: true, can_email_support: true, requires_age_verification: true, mention_saved_address: false };
  if (!config) return defaults;
  return Object.assign({}, defaults, config[format] || {});
}

// ── Email sending — extracted to email-utils.js so rachel-mcp.js can share it ──
const { sendEmail, sendSupportEmail } = require('./email-utils.js');
const { categorySubtotals, applySubtotals } = require('./package-subtotals.js');

const KITCHEN_TO_CLIENT = {
  'Celonis - NYC': 'fooda',
  'Teterboro - NJ': 'airculinaire',
  'San Diego - CA': 'airculinaire',
};

const app = express();
app.use(express.json({ limit: '25mb' }));   // base64 photos of order lists
// In-flight chats, so a restart finishes them instead of cutting them off. Real case (Sep 30): a deploy restarted
// rachel 11s into DC's Slack message ("Lillet Blanc -> find a sparkling wine...") and he got "I hit a snag".
// precheck.sh waits for /internal/inflight to reach 0 before restarting; SIGTERM drains what is left.
let INFLIGHT = 0, HTTP_SERVER = null;   // TURNS / TURN_SEQ (the stuck-turn watchdog) are declared just below
app.use((req, res, next) => {
  if (req.path === '/chat') {
    INFLIGHT++; let done = false; const id = ++TURN_SEQ;
    const turn = { t0: Date.now(), session: String((req.body && req.body.session_id) || '?'), msg: String((req.body && req.body.message) || '').slice(0, 80) };
    TURNS.set(id, turn);
    const fin = () => { if (!done) { done = true; INFLIGHT--; TURNS.delete(id); } }; res.on('finish', fin); res.on('close', fin);
    return TURN_ALS.run(turn, next);   // the turn's last log line rides along for [stuck-turn]
  }
  next();
});
// The last line each turn logged (any channel), so a [stuck-turn] says WHERE it stopped. Oct 20: three QA turns ("3" in
// session-basics, each just after a production restart) logged "[turn]" and then nothing — no way to tell what they waited on.
const TURN_ALS = new (require('async_hooks').AsyncLocalStorage)();
require('./gbrain.js').setBasketScope(() => { const t = TURN_ALS.getStore(); return t && t.session; });   // an email thread's basket is its own (gbrain.js basketKey)
for (const lvl of ['log', 'warn', 'error']) {
  const o = console[lvl];
  console[lvl] = (...a) => { const t = TURN_ALS.getStore(); if (t) { t.last = String(a[0] === undefined ? '' : a[0]).slice(0, 60) + (a.length > 1 ? ' ' + String(a[1]).slice(0, 60) : ''); t.lastAt = Date.now(); } return o(...a); };
}
// A turn that hangs leaves no trace — no reply, no event (Oct 2 QA, already-in-basket: "let's go with Tito's 750 ml"
// logged its classification and then nothing for 5+ minutes). Every 30s: a turn running over 120s is logged ONCE as
// [stuck-turn] (the monitor turns it into a finding). Logging only — the turn itself is left to finish or fail.
const TURNS = new Map(); let TURN_SEQ = 0;
const STUCK_MS = Number(process.env.RACHEL_STUCK_TURN_MS) || 120000;   // lowered only to test the watchdog on staging
setInterval(() => {
  const now = Date.now();
  for (const [, t] of TURNS) {
    if (!t.flagged && now - t.t0 > STUCK_MS) {
      t.flagged = true;
      console.log('[stuck-turn] ' + t.session + ' running ' + Math.round((now - t.t0) / 1000) + 's, no reply yet: ' + JSON.stringify(t.msg) + (t.last ? ' | last logged ' + Math.round((now - t.lastAt) / 1000) + 's ago: ' + JSON.stringify(t.last) : ' | nothing logged') + (/^qa-/i.test(t.session) ? ' «' + t.session + '»' : ''));
    }
  }
}, Math.min(30000, STUCK_MS)).unref();
app.get('/internal/inflight', (req, res) => res.json({ inflight: INFLIGHT }));
// QA sessions: tag every log line of the request with the session (rachel/log-tag.js), so the QA
// runner can run scenarios in parallel and still assert on just its own log lines.
const logTag = require('./log-tag.js'); logTag.install();
app.use('/chat', (req, res, next) => logTag.runTagged(req.body && req.body.session_id, next));
const events = require('./events.js');   // per-turn event record (events.jsonl) — see the EVENT LOG wrapper in /chat
app.use('/chat', (req, res, next) => events.run(next));

const PORT = process.env.RACHEL_PORT || 3500;
const STAGING = require('./staging.js');   // QA_MODE (staging): dry-run everything; the shopping-agent URL
const dataDir = require('./data-dir.js'); dataDir.assertSafe(PORT);   // staging never writes production's state files

// ── Session stores ─────────────────────────────────────────────────────────
const sessions = {};       // sessionKey -> messages[]
// Real, definitive root cause found tonight: sessions[sessionKey] (the raw Claude API
// conversation history) does NOT reliably contain the actual formatted reply text shown
// to the customer — confirmed via direct diagnostic logging that most "assistant"
// entries in it are EMPTY STRINGS or filler text, since a turn's only model output can
// be a tool_use block with no accompanying text. The real, substantive reply is
// constructed/returned separately as { text, response } via res.json() and never
// written back into sessions[sessionKey] at all. Track the actual outgoing reply text
// per session here instead — this is what candidate-extraction (for the substitute-
// merge logic) needs to scan, not the internal API conversation history.
const lastRepliesBySession = {}; // sessionKey -> array of recent outgoing reply texts
// Write the ACTUAL outgoing reply into the LLM history. Real bug: the final assistant
// entry in sessions[] is often empty (a turn's only model output can be a tool_use),
// and deterministic replies never touch the history at all — so hours later the LLM
// saw an earlier question with a blank answer and answered it AGAIN before the new one.
// Retire pending substitutes that an added item resolves (real bug: 'Dry Rose 750 mL'
// stayed pending after Whispering Angel was added via the pick list, so a later bare
// 'Yes' reopened the substitute gate on an unrelated question).
function retirePendingFor(state, addedName) {
  try {
    if (!state || !Array.isArray(state.pendingSubstitutes) || !state.pendingSubstitutes.length) return;
    const norm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const addedWords = new Set(norm(addedName).split(/[^a-z]+/).filter(w => w.length > 3));
    const before = state.pendingSubstitutes.length;
    state.pendingSubstitutes = state.pendingSubstitutes.filter(pn => !norm(pn).split(/[^a-z]+/).some(w => w.length > 3 && addedWords.has(w)));
    if (state.pendingSubstitutes.length !== before) console.log('[substitute-tracking] retired pending after add:', addedName, '->', JSON.stringify(state.pendingSubstitutes));
  } catch (e) {}
}
// Resolve a typed address with Google Geocoding: returns { formatted, zip, city, state,
// lat, lng } or null. Real case: a new invited user typed '3300 Admiral Boland Way, San
// Diego CA' (no zip) and the flow stalled on a repeated generic prompt. Google resolves
// it (92101); we hand the existing parser the normalized address so nothing downstream
// changes. Key: GOOGLE_MAPS_API_KEY in /etc/rachel.env (Geocoding API, restricted).
// Read a photo/scan of an order (handwritten list, printed order sheet, past invoice)
// into a shopping list with Claude vision. Returns { is_order, list, note }.
async function transcribeOrderImages(images, caption) {
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const vc = new Anthropic.Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const content = [];
    for (const im of images.slice(0, 4)) {
      if (/^application\/pdf$/i.test(im.media_type)) content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: im.data } });
      else content.push({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } });
    }
    // The customer's message is NOT shown to the reader (Nov 25, DC on Slack, Compass Group): given "Remove Josh Cellars ... /
    // add 25 Banshee / Prosecco 50 -> 30 + 167" with the proposal PDF, it APPLIED the edits while transcribing ("Invoice ...
    // with user-requested modifications applied", beer counts it worked out itself), then the typed edits ran again on top.
    // The file is copied as printed; the message's changes are made by the normal edit paths afterwards.
    if (caption) console.log('[vision] the message text (' + caption.length + ' chars) is not shown to the file reader — the file is copied as printed');
    content.push({ type: 'text', text: `This file was sent to a beverage-ordering assistant.
Copy what the FILE shows, exactly as printed: every drink line with its printed quantity. Never add, remove or change a line or a quantity because of anything else — any changes the customer wants are handled separately.
If it contains a list of drinks to order (handwritten, printed, an invoice, a receipt, an order form), transcribe it as a shopping list — ONE item per line, in the form "<qty> x <product name> <size if shown>". Use the quantities shown; if a quantity is missing, use 1 — except on an order form that lists products with a quantity column: skip the rows whose quantity is blank or 0. Correct obvious misspellings of well-known brands. When a line is a category rather than a brand, write it as a clean search phrase with the distinctive term first and NO parentheses — e.g. "2 x Burgundy red wine 750 mL", "1 x Napa Cabernet 750 mL", "6 x IPA beer". Ignore prices, totals, dates, and non-drink lines.
If it is NOT a list of drinks to order (a menu photo, a bottle photo, a screenshot, something unrelated), do not invent a list.
Reply ONLY with JSON: {"is_order": true|false, "list": "<lines joined with \\n, or empty>", "note": "<one short sentence about what the image is, or what was unclear>", "client": "<the client / company the document is billed or prepared for, exactly as printed, or empty>", "event_date": "<the event or delivery date exactly as printed, or empty>"}` });
    const r = await vc.messages.create({ model: 'claude-sonnet-4-6', max_tokens: 4000, messages: [{ role: 'user', content }] });   // 800 cut a 40-line order PDF
    require('./ai-spend.js').record('image', 'claude-sonnet-4-6', r.usage);
    const txt = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    const m = txt.match(/\{[\s\S]*\}/); const j = m ? JSON.parse(m[0]) : null;
    if (!j) return { is_order: false, list: '', note: 'could not read the image' };
    return { is_order: !!j.is_order && !!(j.list || '').trim(), list: String(j.list || '').trim(), note: String(j.note || '').trim(), client: String(j.client || '').trim().slice(0, 80), event_date: String(j.event_date || '').trim().slice(0, 40) };
  } catch (e) { console.log('[vision] error:', e.message); return { is_order: false, list: '', note: 'error reading the image' }; }
}
async function geocodeAddress(text) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key || !text) return null;
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch('https://maps.googleapis.com/maps/api/geocode/json?region=us&address=' + encodeURIComponent(text) + '&key=' + key, { signal: ctrl.signal });
    clearTimeout(t);
    const d = await r.json();
    if (d.status !== 'OK' || !d.results || !d.results[0]) { console.log('[geocode] no match:', d.status, JSON.stringify(text).slice(0, 60)); return null; }
    const g = d.results[0]; const comp = {};
    for (const c of (g.address_components || [])) for (const ty of c.types) comp[ty] = c.short_name;
    if (!comp.postal_code || !comp.street_number) { console.log('[geocode] partial (no zip/street number):', g.formatted_address); return null; }
    // Built from components (address-extract.js formatGeocoded): formatted_address can lead with a building
    // name ("100 Federal Street, 100 Federal St #6, ...") and drops the customer's "Floor 6".
    const formatted = require('./address-extract.js').formatGeocoded(g.address_components, text) || String(g.formatted_address || '').replace(/,\s*USA$/i, '');
    if (comp.premise) console.log('[geocode] building name dropped from the echo: ' + JSON.stringify(comp.premise) + ' (Google: ' + JSON.stringify(g.formatted_address) + ')');
    return { formatted, zip: comp.postal_code, city: comp.locality || comp.sublocality || comp.neighborhood || '', state: comp.administrative_area_level_1 || '', lat: g.geometry.location.lat, lng: g.geometry.location.lng };
  } catch (e) { console.log('[geocode] error:', e.message); return null; }
}
// llmRan = callRachel already wrote this turn into the history (it replaces sessions[sessionKey]). Real bug
// (Oct 1, Sean / Foodie For All): this was inferred from "the last message is an assistant reply", so a turn
// answered in code right after an LLM turn (proposal client -> date -> PDF) was never recorded; the next LLM
// turn said "I don't have a previously generated PDF in this conversation" about a PDF sent 4 minutes earlier.
// A basket's identity for package-facts (which products at which quantities).
function basketKeyOf(items) {
  try { const a = typeof items === 'string' ? JSON.parse(items || '[]') : (items || []); return a.map(x => String(x.name || '').toLowerCase() + ':' + (x.qty || x.quantity)).sort().join('|'); } catch (e) { return ''; }
}
// The customer's last few messages before this one (newest last), notes stripped — so a reader can see a request a pick completes
// ("adjust 1/3 of the white wines for rose" two emails before "go with Gérard Bertrand"; Dec 4, DC's email).
function earlierCustomerMessages(sessionKey, current, n = 3) {
  try {
    const textOf = m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'text').map(b => b.text).join('') : String(m.content || '');
    const cur = String(current || '').trim();
    return (sessions[sessionKey] || []).filter(m => m.role === 'user').map(textOf)
      .map(t => t.replace(/<rachel_system_notes>[\s\S]*?<\/rachel_system_notes>/g, '').trim())
      .filter(t => t && !/^__/.test(t) && t !== cur && !/^\[?tool_result/i.test(t)).slice(-n).map(t => t.slice(0, 800));
  } catch (e) { return []; }
}

function recordTurn(sessionKey, userText, replyText, llmRan) {
  try {
    if (!replyText || /^__/.test(String(userText || ''))) return;
    const hist = sessions[sessionKey] = sessions[sessionKey] || [];
    const textOf = m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'text').map(b => b.text).join('') : String(m.content || '');
    const last = hist[hist.length - 1];
    if (llmRan === false) {
      if (last && last.role === 'user' && typeof last.content === 'string') last.content += '\n\n' + String(userText);
      else hist.push({ role: 'user', content: String(userText) });
      hist.push({ role: 'assistant', content: [{ type: 'text', text: replyText }] });
      console.log('[history] code-answered turn recorded (' + hist.length + ' messages)');
    } else if (last && last.role === 'assistant') {
      const hasTool = Array.isArray(last.content) && last.content.some(b => b.type === 'tool_use');
      if (!hasTool && textOf(last).trim().length < 40) last.content = [{ type: 'text', text: replyText }];
    } else {
      if (!(last && last.role === 'user' && textOf(last) === userText)) hist.push({ role: 'user', content: String(userText) });
      hist.push({ role: 'assistant', content: [{ type: 'text', text: replyText }] });
    }
    // Trim to ~40 messages, cutting only at a plain user text message so tool_use /
    // tool_result pairs are never split (the API rejects orphaned tool_results).
    if (hist.length > 40) {
      let i = hist.length - 40;
      while (i < hist.length && !(hist[i].role === 'user' && (typeof hist[i].content === 'string' || (Array.isArray(hist[i].content) && hist[i].content.every(b => b.type === 'text'))))) i++;
      if (i > 0 && i < hist.length) hist.splice(0, i);
    }
  } catch (e) {}
}
const packageCache = {};   // cacheKey -> line_items (L1)

// flowState persisted to disk
const FLOW_STATE_PATH = dataDir.file('flow-state.json');
const IDLE_HOURS = Number(process.env.RACHEL_IDLE_HOURS) || 4;
const BASKET_IDLE_HOURS = Number(process.env.RACHEL_BASKET_IDLE_HOURS) || 4;   // silence after which the cart is emptied (DC, Oct 28: 1h; Nov 17: 4h — the Gen2Fund 19-line cart was cleared after 3.2h while DC answered its stand-ins)
const CONFIRM_ADD_PRICE = Number(process.env.RACHEL_CONFIRM_ADD_PRICE) || 200;   // a single search match at/above this per-bottle price is offered, not added (add-item)
const usd = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
let flowState = {};
try {
  flowState = JSON.parse(fs.readFileSync(FLOW_STATE_PATH, 'utf8'));
  console.log('[flowState] loaded', Object.keys(flowState).length, 'sessions');
} catch(e) { flowState = {}; }
// QA sessions («qa-», rule 5) idle 2+ days are dropped: by Oct 30 they were 7,577 of 9,298 sessions in a 28 MB file.
// Customer sessions are never pruned here.
{
  const cut = Date.now() - 2 * 86400000, gone = Object.keys(flowState).filter(k => /^qa-/.test(k) && ((flowState[k] && flowState[k].lastActive) || 0) < cut);
  gone.forEach(k => delete flowState[k]);
  if (gone.length) console.log('[flowState] pruned ' + gone.length + ' QA session(s) idle 2+ days; ' + Object.keys(flowState).length + ' left');
}

// Saves are coalesced: one write at most every 250ms (atomic tmp + rename), flushed on SIGTERM. Until Oct 30 every one of
// ~180 call sites rewrote the whole file synchronously (~300ms each at 28 MB), stalling the process several times a turn.
let flowSaveTimer = null;
function saveFlowStateNow() {
  if (flowSaveTimer) { clearTimeout(flowSaveTimer); flowSaveTimer = null; }
  try { const tmp = FLOW_STATE_PATH + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(flowState)); fs.renameSync(tmp, FLOW_STATE_PATH); }
  catch (e) { console.error('[flowState] save failed:', e.message); }
}
function saveFlowState() {
  if (!flowSaveTimer) flowSaveTimer = setTimeout(saveFlowStateNow, 250);
}

// Conversation history persisted to disk. Real bug (DC, Sep 27): sessions[] and the recent-reply
// buffer lived only in memory, so every deploy/restart wiped live conversations mid-flow — the
// next Slack message arrived with "messages: 0", Rachel no longer knew which wines "those" were,
// and multi-pick / substitute matching lost the list it resolves against. The basket and flow
// state already survived (flow-state.json); now the conversation does too. Written atomically,
// debounced after each reply, flushed on SIGTERM; pruned by the idle rule.
const CHAT_SESSIONS_PATH = dataDir.file('chat-sessions.json');
try {
  const saved = JSON.parse(fs.readFileSync(CHAT_SESSIONS_PATH, 'utf8'));
  Object.assign(sessions, saved.messages || {});
  Object.assign(lastRepliesBySession, saved.replies || {});
  console.log('[sessions] loaded', Object.keys(saved.messages || {}).length, 'conversation(s) from disk');
} catch (e) { if (e.code !== 'ENOENT') console.error('[sessions] load failed:', e.message); }
function pruneChatSessions() {
  const now = Date.now();
  for (const k of new Set([...Object.keys(sessions), ...Object.keys(lastRepliesBySession)])) {
    const last = (flowState[k] && flowState[k].lastActive) || 0;
    const keepMs = /^email-/.test(k) ? 14 * 24 * 3600e3 : /^qa-/.test(k) ? 3600e3 : IDLE_HOURS * 3600e3;
    // An email thread is kept until 14 days after its EVENT when that is later (DC, Oct 3): a quote sent a month ahead
    // keeps its whole conversation until the event is over, not just 14 days from the last email.
    let evMs = 0;
    const stK = flowState[k], rawD = /^email-/.test(k) && stK ? stK.savedEventDate || (stK.eventParams && stK.eventParams.event_date) || '' : '';
    if (rawD && last) {
      // read relative to the last email, so "Oct 6th" keeps the year it had when it was written
      try { const nd = require('./event-date.js').normalizeEventDate(rawD, new Date(last)); if (nd && nd.date) evMs = Date.parse(nd.text) || 0; } catch (e) {}
    }
    const keepUntil = Math.max(last + keepMs, evMs ? evMs + 14 * 24 * 3600e3 : 0);
    if (!last || now > keepUntil) {
      if (/^email-/.test(k) && sessions[k]) console.log('[memory] email thread conversation cleared: ' + k + ' (last email ' + (last ? new Date(last).toISOString().slice(0, 10) : '?') + (evMs ? ', event ' + new Date(evMs).toISOString().slice(0, 10) : ', no event date') + ' — both + 14 days passed)');
      delete sessions[k]; delete lastRepliesBySession[k];
    }
  }
}
function saveChatSessionsNow() {
  try {
    pruneChatSessions();
    const tmp = CHAT_SESSIONS_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), messages: sessions, replies: lastRepliesBySession }));
    fs.renameSync(tmp, CHAT_SESSIONS_PATH);
  } catch (e) { console.error('[sessions] save failed:', e.message); }
}
let chatSaveTimer = null;
function scheduleChatSessionsSave() {
  if (chatSaveTimer) return;
  chatSaveTimer = setTimeout(() => { chatSaveTimer = null; saveChatSessionsNow(); }, 500);
}
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    const stop = () => { try { if (chatSaveTimer) clearTimeout(chatSaveTimer); saveChatSessionsNow(); saveFlowStateNow(); console.log('[sessions] saved on ' + sig); } catch (e) {} process.exit(0); };
    // Finish the chats already running (up to 80s — systemd kills at 90s), taking no new connections.
    if (!INFLIGHT) return stop();
    console.log('[shutdown] ' + sig + ' with ' + INFLIGHT + ' chat(s) in flight — finishing them first (max 80s)');
    try { if (HTTP_SERVER) HTTP_SERVER.close(); } catch (e) {}
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (!INFLIGHT || Date.now() - t0 > 80000) { clearInterval(iv); console.log('[shutdown] ' + (INFLIGHT ? INFLIGHT + ' chat(s) still running after 80s — exiting anyway' : 'in-flight chats finished') + ' (' + Math.round((Date.now() - t0) / 1000) + 's)'); stop(); }
    }, 250);
  });
}

// ── Prompt ─────────────────────────────────────────────────────────────────
const RACHEL_PROMPT_PATH = path.join(__dirname, 'prompt.md');
let RACHEL_PROMPT = '';
try {
  RACHEL_PROMPT = fs.readFileSync(RACHEL_PROMPT_PATH, 'utf8');
  console.log(`[rachel] Loaded prompt (${RACHEL_PROMPT.length} chars)`);
} catch(e) {
  console.error('[rachel] Failed to load prompt:', e.message);
}
fs.watch(RACHEL_PROMPT_PATH, () => {
  try {
    RACHEL_PROMPT = fs.readFileSync(RACHEL_PROMPT_PATH, 'utf8');
    console.log(`[rachel] Prompt reloaded (${RACHEL_PROMPT.length} chars)`);
  } catch(e) {}
});

// ── Cache helpers ──────────────────────────────────────────────────────────
// A shopping-agent MCP tool, called from code (no LLM): the parsed result object.
async function callShoppingTool(name, args) {
  const rr = await fetch(STAGING.SA_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: STAGING.guardTool(name, args) } }) });
  const rt = await rr.text(); const rl = rt.split('\n').find(l => l.startsWith('data:'));
  return rl ? JSON.parse(JSON.parse(rl.replace('data:', '').trim()).result.content[0].text) : null;
}
// Catalog rows for a name in the store serving zip (shopping-agent product_query, first 12 + the product fields).
// Bevvi's search can miss a product searched by its OWN full name (Dec 1, DC on Slack, saved basket "EY - May 5 2027",
// Miami 33136: "Catena Malbec - 750 ML" returned only Nicolás Catena Zapata Red, "CVNE Cune Rioja Crianza - 750 ML" nothing —
// both on the shelf; the load said "out of stock" and then offered Catena Malbec as the similar in-stock wine). When no row
// is the exact name asked, shorter forms are searched (CS.variants) and only a row with that exact name is added.
async function catalogSearch(zip, name, category) {
  const q = async (n) => { const r = await callShoppingTool('product_query', { queries: [{ name: n, category: category || '', limit: 12 }], zip, email: 'line-resolve@getbevvi.com' }); return ((r && r.results) || []).flatMap(x => x.products || []); };
  const rows = await q(name);
  const CS = require('./catalog-name-search.js');
  if (!CS.looksLikeCatalogName(name) || rows.some(r => CS.sameName(r.name, name))) return rows;
  for (const v of CS.variants(name)) {
    let more = [];
    try { more = await q(v); } catch (e) { continue; }
    const hit = more.filter(r => CS.sameName(r.name, name));
    if (hit.length) { console.log('[catalog-search] "' + name + '" not returned by its own name — found searching "' + v + '"'); return hit.concat(rows.filter(r => !hit.some(h => h.product_id && h.product_id === r.product_id))); }
  }
  console.log('[catalog-search] "' + name + '" not found by its own name or ' + CS.variants(name).map(v => '"' + v + '"').join(' / '));
  return rows;
}
// A placed order (API success) leaves the cart; kept on placedOrder for reopen. Shared by the LLM's place_order
// (onOrderPlaced) and the email order path (placeEmailOrder) so both record it the same way.
function recordPlacedOrder(sessionKey, email, format, result, lineItems, orderData) {
      const st = getState(sessionKey);
      const prev = st.placedOrder;
      if (prev && prev.reopened) console.log('[order] ' + (result.order_id || '?') + ' REPLACES ' + prev.order_id + (prev.paid_reported ? ' — the customer said ' + prev.order_id + ' was PAID' : '') + ' — no cancel API; ' + prev.order_id + ' stays in Bevvi (DC, Oct 28: replace only, no support email)');
      // order_data: the order's details (contact, delivery, driver note, tip) so a later change can rebuild it (DC, Oct 28).
      const odSnap = orderData && Object.keys(orderData).length ? orderData : st.orderData;
      st.placedOrder = { order_id: result.order_id || '', payment_url: result.payment_url || '', line_items: typeof lineItems === 'string' ? lineItems : JSON.stringify(lineItems || []), placedAt: Date.now(), dry_run: !!result.dry_run, replaces: prev && prev.reopened ? prev.order_id : null,
        replaces_paid: !!(prev && prev.reopened && prev.paid_reported), order_data: odSnap ? JSON.parse(JSON.stringify(odSnap)) : null };
      st.lastLineItems = '[]';   // '[]', not '': an empty string triggers the getPackage() rehydrate
      st.replacingOrder = null;
      if ((orderData || st.orderData) && (orderData || st.orderData).name) { const odP = orderData || st.orderData; contacts.save(email, { name: odP.name, phone: odP.phone, email: odP.email }); };
      st.pendingSubstitutes = []; st.pendingAddOffer = null; st.pendingQtyFor = null; st.savedTipChoice = null; st.tipAsk = false;   // the next order asks for its own tip
      if (email) { Object.keys(packageCache).forEach(k => { if (k.startsWith(email + ':')) delete packageCache[k]; }); clearBasket(email, format || 'slack'); }
      saveFlowState();
      events.action('placed_order');
      console.log('[order] placed ' + (result.order_id || '?') + (result.dry_run ? ' (QA dry run)' : '') + ' — basket cleared, kept on placedOrder for reopen');
    }
function makeCacheKey(email, zip, fingerprint) {
  return email + ':' + zip + ':' + fingerprint;
}

function fingerprint(message) {
  return crypto.createHash('md5').update(message.toLowerCase().trim()).digest('hex').slice(0, 8);
}

function clearCache(email, channel) {
  // Clear L1
  Object.keys(packageCache).forEach(k => {
    if (k.startsWith(email + ':')) delete packageCache[k];
  });
  // Clear L2 async
  try {
    saveBasket(email, null, '', channel || 'slack').catch(() => {});
  } catch(e) {}
  console.log('[cache] cleared for:', email);
}

// ── Age answer (COMPLIANCE) — age-answer.js (shared with the connector's rachel_verify_age) ──
const { parseAgeAnswer } = require('./age-answer.js');
// Strip the age answer off a message that also carries a request ("yes I'm over 21, deliver
// to ..., I need 2 Tito's") so the request can be replayed after the gate.
function stripAgeAnswer(raw) {
  return String(raw || '')
    .replace(/^\s*(yes|yeah|yep|yup|sure|ok|okay|correct|absolutely|actually)\b[,.!\s]*/i, '')
    .replace(/\b(actually\s+)?(i'?m|im|i am)\s+(over|above|older than)\s+21\b/ig, '')
    .replace(/\b(actually\s+)?(i'?m|im|i am)\s+\d{1,3}(\s*(years?|yrs?)(\s+old)?)?\b/ig, '')
    .replace(/\b(over|above)\s+21\b|\b21\s*\+|\b\d{1,3}\s*(years?|yrs?)\s+old\b|\byears?\s+old\b/ig, '')
    .replace(/^\s*(i am|i'?m)\b\.?\s*$/i, '').replace(/^\s*\d{1,3}\s*$/, '')
    .replace(/^[,.!\s]+|[,\s]+$/g, '').replace(/^and\s+/i, '').trim();
}

// ── Flow state helpers ─────────────────────────────────────────────────────
function getState(sessionKey) {
  if (!flowState[sessionKey]) {
    flowState[sessionKey] = { step: 'age', ageVerified: false, addrConfirmed: false, zip: '', address: '', pendingIntent: null, lastFingerprint: '', lastZip: '', mixerAsked: false, mixerAnswered: false, packageShown: false, proposalStep: null };
  }
  return flowState[sessionKey];
}

function resetState(sessionKey, email) {
  // COMPLIANCE: a stated under-21 refusal survives "reset" (and idle expiry) for 24h — a minor
  // could otherwise type reset and answer "yes".
  const prevRefused = flowState[sessionKey] && flowState[sessionKey].ageRefusedAt;
  const keptP = KEPTP.keepFrom(flowState[sessionKey]);   // a proposal never ordered can be picked up again (kept-proposal.js)
  flowState[sessionKey] = { step: 'age', ageVerified: false, addrConfirmed: false, zip: '', address: '', pendingIntent: null, lastFingerprint: '', lastZip: '', mixerAsked: false, mixerAnswered: false, packageShown: false, proposalStep: null, proposalData: null, orderStep: null, orderData: null };
  if (prevRefused && Date.now() - prevRefused < 24 * 3600 * 1000) flowState[sessionKey].ageRefusedAt = prevRefused;
  if (keptP) flowState[sessionKey].keptProposal = keptP;
  sessions[sessionKey] = [];
  // Clear L1 cache for this user
  if (email) Object.keys(packageCache).forEach(k => { if (k.startsWith(email + ':')) delete packageCache[k]; });
}

// A conversation started fresh after a long silence says so (DC, Nov 10: a Claude Code reconnect 8h later asked the age
// and address again and the old proposal was gone, with no word why). Only when the old conversation had something in it
// and was quiet for an hour or more; shown once, at the top of the next reply (state.freshNote, /chat).
function freshStartNote(old, hours) {
  if (!old || (!old.lastActive && !hours)) return '';
  const h = hours || (Date.now() - old.lastActive) / 3600000;
  let had = !!(old.address || old.lastProposalUrl || old.packageShown || old.orderStep);
  try { if (!had) had = JSON.parse(old.lastLineItems || '[]').length > 0; } catch (e) {}
  if (h < 1 || !had) return '';
  const ago = h >= 48 ? 'about ' + Math.round(h / 24) + ' days' : h >= 24 ? 'about a day' : h < 1.5 ? 'over an hour' : 'about ' + Math.round(h) + ' hours';
  return "It's been " + ago + " since we last talked, so I've started a fresh conversation — your earlier " + (old.lastProposalUrl ? "cart and proposal aren't" : "cart isn't") + " carried over. Please send your request again (the drinks, or the event details) and I'll pick it up from there.";
}

// Empty the cart and everything of the old order (DC, Oct 5 / Oct 28): basket, not-carried lines, shown options, the
// original list / on-hand stock, the proposal's client, date, tax and address choices, an unfinished checkout, and the
// saved last basket (baskets.json) — else checkout reloads it (Oct 27: a $1,175 basket from an earlier conversation came
// back after the idle reset). Address, age and contact details stay. Returns the number of lines cleared.
function clearCart(state, email, format, why) {
  let n = 0; try { n = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
  const was = String(state.lastLineItems || '').slice(0, 120);
  { const kpC = KEPTP.keepFrom(state); if (kpC) state.keptProposal = kpC; }   // the proposal can be picked up again by name
  state.lastLineItems = '[]'; state.pendingSubstitutes = []; state.unavailableQty = {}; state.pendingAddOffer = null; state.pendingStock = null; state.pendingQtyFor = null; state.mixersSettled = false; state.eventFacts = null;
  state.shownOptions = null; state.proposalWithOptions = false; if (!(state.bottlePrice && Date.now() - (state.bottlePrice.at || 0) < 120000)) state.bottlePrice = null;   // one stated this turn stays
  state.originalRequest = ''; state.onHand = []; state.onHandReleased = []; state.eventMemo = null;
  state.lastProposalUrl = ''; state.savedClientName = ''; state.savedEventDate = ''; state.eventDateNone = false;
  state.taxExempt = false; state.proposalHideAddress = false; state.proposalOpts = {}; state.eventParams = state.qa ? { qa: true } : {}; state.savedTipChoice = null;
  state.orderStep = null; state.orderData = null; state.proposalStep = null; state.lastCta = null; state.replacingOrder = null; state.emailReplace = null;
  if (email) { Object.keys(packageCache).forEach(k => { if (k.startsWith(email + ':')) delete packageCache[k]; }); try { clearBasket(email, format || 'slack'); } catch (e) {} }
  console.log('[cart] cleared (' + why + ')' + (n ? ': ' + n + ' line(s) ' + was : ': was empty'));
  return n;
}

// The driver's note only, as soon as it is taken (delivery-instructions.js; DC, Oct 28): a "Company: X" line goes to
// orderData.company_name, order bookkeeping is dropped — so the summary and confirmation show what the driver gets.
function setDriverNote(od, raw) {
  const r = require('./delivery-instructions.js').clean(raw);
  if (r.removed.length) console.log('[order] delivery instructions cleaned: removed ' + r.removed.join('; ') + ' | kept ' + JSON.stringify(r.text));
  if (r.company && !od.company_name) od.company_name = r.company;
  od.delivery_instructions = r.text;
}

// ── Format helpers ─────────────────────────────────────────────────────────
function formatResponse(text, format) {
  if (!text) return '';
  // A link placeholder the LLM wrote NEXT TO the real URL ("<url|Download proposal>: https://...pdf", Nov 10 connector x2):
  // rachel.js only fills a placeholder when the URL is missing, so it reached the customer as is. -> its label.
  text = String(text).replace(/<(?!https?:)(?:url|link|proposal_url|pdf_url|payment_url|URL)\|([^<>|\n]{1,60})>/g, '$1');
  if (format === 'voiceflow') {
    return text.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>').replace(/\*(.*?)\*/g, '<b>$1</b>');
  }
  if (format === 'slack') return text;
  // Slack link syntax never leaves Slack (Oct 28: the claude.ai connector's order confirmation showed
  // "<Complete your payment here|https://...>"): "<url|label>" / "<label|url>" -> "label: url".
  return text.replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, '$2: $1').replace(/<([^|<>]+)\|(https?:\/\/[^>\s]+)>/g, '$1: $2').replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/([^\n:]{3,60}):\s*\1:\s*(?=https?:)/g, '$1: ');   // "Complete your payment here: <url|Complete your payment here>" said it twice
}

const CHANNEL_FORMAT_NOTES = {
  slack: `\n\n## OUTPUT FORMAT: SLACK\n- Use *bold* for product names and totals\n- Use line breaks between sections\n- No HTML tags\n- Keep responses concise\n- For payment links use: <url|Complete your payment here>\n- NEVER mention AddToCart or cart operations`,
  voiceflow: `\n\n## OUTPUT FORMAT: VOICEFLOW\n- Use <b>bold</b> for emphasis\n- Use <br> for line breaks`,
  webchat: `\n\n## OUTPUT FORMAT: WEBCHAT\n- Use <b>bold</b> for emphasis, <br> for line breaks`,
  plain: `\n\n## OUTPUT FORMAT: PLAIN TEXT\n- No formatting whatsoever`
};

function scrubDisabledOffers(text, format) {
  if (!text) return text;
  const caps = getCapabilities(format);
  if (caps.can_place_order && caps.can_generate_proposal) return text;

  const disabledPhrases = [];
  if (!caps.can_place_order) disabledPhrases.push('place (the |an |your )?order', 'checkout', 'complete (your |)purchase');
  if (!caps.can_generate_proposal) disabledPhrases.push('generate (a |the |)(pdf )?proposal', '(pdf |)proposal');
  if (disabledPhrases.length === 0) return text;

  const combined = disabledPhrases.join('|');
  // Remove any "...would you like to ... <disabled action> ...?" clause, up to the next sentence boundary or newline
  const ctaRegex = new RegExp('would you like to[^.!?\\n]*(' + combined + ')[^.!?\\n]*[.!?]?', 'gi');
  let cleaned = text.replace(ctaRegex, '');
  // Also catch shorter standalone offers not phrased as "would you like to..." (e.g. "Shall I place the order?")
  const shortRegex = new RegExp('[^.!?\\n]*\\b(' + combined + ')\\b[^.!?\\n]*\\?', 'gi');
  cleaned = cleaned.replace(shortRegex, '');
  // Collapse resulting blank lines/spaces from removed clauses
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  return cleaned;
}

function getChannelNote(format) {
  const base = CHANNEL_FORMAT_NOTES[format] || CHANNEL_FORMAT_NOTES.plain;
  const caps = getCapabilities(format);
  let restrictions = '';
  if (!caps.can_place_order) {
    restrictions += '\n- Do NOT offer to place the order, finalize checkout, or mention completing a purchase as a next step on this channel — these actions are not available here. If the customer explicitly asks to place an order anyway, let them know checkout isn\'t available on this channel and suggest completing it through the Bevvi app or website instead.';
  }
  if (!caps.can_generate_proposal) {
    restrictions += '\n- Do NOT offer to generate a PDF proposal as a next step on this channel — this action is not available here. If the customer explicitly asks for one anyway, let them know that isn\'t available on this channel and suggest contacting bevvi-support@getbevvi.com for a formal proposal.';
  }
  return base + (restrictions ? '\n\n## CHANNEL RESTRICTIONS' + restrictions : '');
}

// ── Rachel chat wrapper ────────────────────────────────────────────────────
// Hoisted so BOTH the confirm_substitute tool path and the deterministic pick-list
// handler (in the request handler, outside callRachel's scope) share one implementation.
const basketLineFor = require('./basket-line.js');   // the basket line an item name refers to (whole words)
const REMOVED = require('./removed-lines.js');
const PSQ = require('./pending-sub-qty.js');   // a swap held while Rachel asks "how many?" (next message only)   // lines taken out in code, kept 30 min with their qty (a later pick replaces them)
const AR = require('./add-replace.js');   // add-item: replace a basket line or add a new one (DC, Nov 20)
const SN = require('./search-normalize.js');   // abbreviations / whole-message aliases / zero-result spell check before searches (Nov 20)
// The ONE not-carried item (still pending) that a picked product stands in for: same varietal, or the same drink type
// when the last reply named that item. -> { name, qty } | null. Used by every pick path (numbered list, add-item by
// name), so a pick REPLACES the missing line at its planned qty. Real bug (Sep 30, DC): fixed in the add-item path
// only; the numbered-list path added "Navigator Pinot Noir" as a new line (and read "$24.14" as 24 bottles).
function pendingSubFor(state, sessionKey, pickedName, lastReply) {
  const pend = (state.pendingSubstitutes || []);
  if (!pend.length) return null;
  const { varietalOf } = require('/home/ubuntu/store-agent/alternatives.js');
  const DT = require('./drink-type.js');
  const nz = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const pv = varietalOf(pickedName), pt = DT.typeOf({ name: pickedName });
  const hits = pend.filter(pn => {
    const v = varietalOf(pn);
    if (v && pv) return v === pv;
    const w = nz(String(pn).split(/\s+/)[0]);
    return pt && DT.typeOf({ name: pn }) === pt && w.length >= 3 && nz(lastReply).includes(w);
  });
  if (hits.length !== 1) return null;
  return { name: hits[0], qty: (state.unavailableQty || {})[hits[0]] || requestedQtyFor(sessionKey, hits[0]) || 0 };
}
const pendingOriginalByType = require('./pending-original.js');   // the not-carried item a product stands in for, by kind
// The whole basket after a change, so the customer sees what they now have. DC (Sep 30): "Got it — 10x Navigator ...
// has replaced La Crema" showed one line of a 7-line event basket. Only for 2+ lines (a single line IS the reply).
function basketAfterChange(state) {
  let items = [];
  try { items = JSON.parse(state.lastLineItems || '[]') || []; } catch (e) {}
  if (items.length < 2) return '';
  const total = items.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
  return '\n\nYour order now:\n' + items.map(li => { const q = li.qty || li.quantity || 1, p = parseFloat(li.price) || 0; return q + 'x ' + String(li.name || li.label || '').replace(/ \*$/, '') + ' — $' + p.toFixed(2) + ' ea = $' + (q * p).toFixed(2); }).join('\n') +
    '\n\nProduct total: $' + total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
// The quantity the customer asked for an item in their own recent messages ("3 x La Crema Pinot Noir Sonoma Coast
// 750 mL") — for a replacement of an item that never made the basket (not carried). Real bug (Sep 30, DC): picking
// Decoy Pinot Noir for the unavailable "3 x La Crema Pinot Noir" added 1 bottle and asked "How many?".
const { parsePack, packStandInQty, requestedPackLine } = require('./pack-standin.js');
function requestedQtyFor(sessionKey, itemName) {
  const nrm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '');
  const want = nrm(itemName).replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/g, ' ').split(/[^a-z0-9]+/).filter(w => w.length >= 3);
  if (!want.length) return 0;
  const msgs = (sessions[sessionKey] || []).filter(m => m.role === 'user').slice(-8).reverse();
  for (const m of msgs) {
    for (const line of String(typeof m.content === 'string' ? m.content : '').split(/\n/)) {
      const q = line.match(/^\s*(\d{1,4})\s*(?:x|×)?\s+(.+)$/i);
      if (!q) continue;
      const lw = nrm(q[2]);
      if (want.filter(w => lw.includes(w)).length >= Math.min(3, want.length)) return parseInt(q[1], 10);
    }
  }
  return 0;
}
// The customer's own list line ("3 x Sonoma Classic Simple Syrup 24.5oz") naming a product, sizes and punctuation aside.
function rq0Line(originalRequest, productName) {
  const core = x => String(x || '').toLowerCase().replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|liters?|litres?)\b/g, ' ').replace(/[^a-z0-9]/g, '');
  const want = core(productName);
  if (want.length < 8) return null;
  for (const line of String(originalRequest || '').split(/\n+/)) {
    const m = line.match(/^\s*[-•*]?\s*(\d{1,4})\s*(?:x|×)\s*(.+)$/i);
    if (!m) continue;
    const have = core(m[2]);
    if (have.length >= 8 && (have === want || want.startsWith(have) || have.startsWith(want))) return { qty: parseInt(m[1], 10), name: m[2].trim() };
  }
  return null;
}
function ownListQtyFor(originalRequest, productName) { const l = rq0Line(originalRequest, productName); return l ? l.qty : 0; }
async function applyBasketSubstitute(sessionKey, email, originalItem, replacementName, replacementPrice, replacementSize, opts) {
      // The LLM calls this explicitly whenever it recognizes the customer has confirmed
      // a substitute, in ANY phrasing — replacing the earlier, fundamentally fragile
      // approach of trying to detect confirmations by regex-matching the customer's raw
      // text after the fact (which missed real phrasings across many rounds of tonight's
      // testing). The LLM already understands intent correctly; this just makes sure
      // that understanding reliably becomes a real state change, not just narration.
      try {
        const state = getState(sessionKey);
        if (!replacementName) return { success: false, error: 'replacement_name required' };
        let items = [];
        try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        // No original named: a replacement stands in for the ONLY other basket line of its spirit type
        // that wasn't itself just swapped in. Real bug (Sep 29, Slack): "Don Julio and Casamigos as their
        // two options" — Don Julio replaced Mi Campo, then Casamigos came with no original_item and was
        // added at 1 bottle beside the 4 Patron it was meant to replace.
        // Rachel's own question named the line this pick replaces ("Which one would you like to swap in for The Prisoner?",
        // "...(replacing one of the Prisoner bottles)?") — swap-target.js. Nov 10 (DC on Claude Code): the pick by number,
        // by name and the yes to an offer all ADDED the wine, kept The Prisoner and asked "How many bottles?".
        let oneOfIdx = -1, oneOfName = '';
        // opts.newLine (the add-item route, add-replace.js already decided no basket line is replaced): no "only other line of
        // its type" inference; Rachel's own swap question still names the line unless the message has an add word (opts.addWord).
        // A not-carried line's stand-in (not a basket line) still applies.
        if (!originalItem && !(opts && opts.add) && !(opts && opts.newLine && opts.addWord)) {
          try {
            const tg = require('./swap-target.js').swapTarget(String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''), items, replacementName);
            if (tg && tg.index >= 0) {
              const q0 = items[tg.index].qty || items[tg.index].quantity || 1;
              if (tg.oneOf && q0 > 1) { oneOfIdx = tg.index; oneOfName = tg.name; console.log('[confirm-substitute] Rachel asked to replace ONE of the ' + q0 + 'x ' + tg.name + ' — it goes to ' + (q0 - 1) + 'x, ' + replacementName + ' comes in at 1'); }
              else { originalItem = tg.name; console.log('[confirm-substitute] no original given — Rachel\'s question offered it in place of ' + JSON.stringify(tg.what) + ' -> basket line ' + tg.name); }
            } else if (tg) console.log('[confirm-substitute] Rachel\'s question named ' + JSON.stringify(tg.what) + ' — no basket line for it, the pick is added');
          } catch (e) { console.log('[confirm-substitute] swap-target check failed: ' + e.message); }
        }
        if (!originalItem && oneOfIdx < 0 && !(opts && opts.add)) {   // opts.add: a plain add (an accepted CTA), never an inferred replacement
          try {
            const { spiritType } = require('./spirit-type.js');
            const t = spiritType(replacementName);
            const nk0 = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            if (t && opts && opts.newLine) console.log('[confirm-substitute] no original given — ' + replacementName + ': no same-type line inferred (the add-item route decided: new line)');
            const cands = t && !(opts && opts.newLine) ? items.filter(it => spiritType(it.name || it.label) === t && nk0(it.name).indexOf(nk0(replacementName).slice(0, 10)) < 0 && !(it.subst_at && Date.now() - it.subst_at < 30 * 60 * 1000)) : [];
            if (cands.length === 1) { originalItem = cands[0].name; console.log('[confirm-substitute] no original given — ' + replacementName + ' replaces the only other ' + t + ' in the basket: ' + originalItem + ' (qty ' + (cands[0].qty || cands[0].quantity || 1) + ')'); }
            else if (t) console.log('[confirm-substitute] no original given — ' + cands.length + ' other ' + t + ' line(s) ' + JSON.stringify(cands.map(c => c.name)) + ', adding as a new line');
            if (!originalItem && !cands.length) {
              const po = pendingOriginalByType(state.pendingSubstitutes, replacementName);
              if (po) { originalItem = po; console.log('[confirm-substitute] no original given — ' + replacementName + ' stands in for the not-carried ' + JSON.stringify(po) + ' (same kind)'); }
            }
            // Another kind, but the customer named the not-carried item with this one's type ("Instead of the Bacardi
            // I'd like a higher end bourbon, same 5 bottles"). Real (Oct 5 nightly, F-0016): added at 1x beside nothing.
            if (!originalItem && t && (state.pendingSubstitutes || []).length) {
              const nrmP = x => String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
              const linesP = (sessions[sessionKey] || []).filter(m => m.role === 'user' && typeof m.content === 'string').slice(-6).map(m => m.content)
                .concat(state.currentUserMessage || '').flatMap(c => String(c).split(/\n+|•/)).map(nrmP);
              const rWordsP = [t].concat(t === 'whiskey' ? ['whisky', 'bourbon', 'scotch', 'rye'] : []).concat(nrmP(replacementName).split(/[^a-z0-9']+/).filter(w => w.length >= 4).slice(0, 2));
              const named = state.pendingSubstitutes.filter(p => {
                const oW = nrmP(p).split(/[^a-z0-9']+/).find(w => w.length >= 3) || '';
                return oW && linesP.some(l => new RegExp('\\b' + oW + '\\b').test(l) && rWordsP.some(w => new RegExp('\\b' + w + '\\b').test(l)));
              });
              if (named.length === 1) { originalItem = named[0]; console.log('[confirm-substitute] no original given — ' + replacementName + ' stands in for the not-carried ' + JSON.stringify(named[0]) + ' (the customer named it with "' + t + '")'); }
            }
          } catch (e) {}
          // A pack the customer asked for ("2 x Stella ... 24 x 11 oz") that only came back in another pack size: the pick
          // is its stand-in, so the units asked for carry over. Real (Oct 5): the 12-pack picked from the list went in at 1x.
          if (!originalItem) try {
            const linesK = (sessions[sessionKey] || []).filter(m => m.role === 'user' && typeof m.content === 'string').slice(-6).map(m => m.content)
              .concat(state.currentUserMessage || '').reverse().flatMap(c => String(c).split(/\n+/));
            const rl = requestedPackLine(linesK, replacementName);
            const bi = rl ? basketLineFor(items, rl.name) : -1;
            // The line in the basket for it may itself be a stand-in in another pack ("24 x 12 oz Cans" -> 4 x 12 x 12 OZ
            // Cans); "actually bottles are fine, the 12pk Btl" then swaps that line, keeping its units. Real (Oct 8, F-0023):
            // the 12-pack bottles went in at 1x beside the 4 cans. "also / another / more ..." still adds.
            const biPack = bi >= 0 ? parsePack((items[bi].name || '') + ' ' + (items[bi].size || '')) : null, rlPack = rl ? parsePack(rl.name) : null;
            const addWords = /\b(also|another|more|extra|add|adding|plus|too|as well)\b/i.test(state.currentUserMessage || '');
            if (rl && bi < 0) { originalItem = rl.name; console.log('[confirm-substitute] no original given — ' + replacementName + ' stands in for the customer\'s ' + rl.qty + ' x ' + JSON.stringify(rl.name) + ' (another pack size)'); }
            else if (rl && biPack && rlPack && biPack.count !== rlPack.count && !addWords) { originalItem = rl.name; console.log('[confirm-substitute] no original given — the basket line ' + JSON.stringify(items[bi].name) + ' already stands in for the customer\'s ' + rl.qty + ' x ' + JSON.stringify(rl.name) + ' (another pack size) — ' + replacementName + ' replaces it'); }
            else if (rl) console.log('[confirm-substitute] ' + JSON.stringify(rl.name) + ' is a basket line — the pick is not its stand-in by pack alone' + (addWords ? ' (the customer said add/also/more)' : ''));
          } catch (e) { console.log('[confirm-substitute] pack line check failed: ' + e.message); }
        }
        // A cross-type original must come from the customer. Real bug (Sep 29 QA, scenario 26): for
        // "Don Julio Blanco and Casamigos Blanco" the LLM sent original_item = the Bacardi (a rum still
        // waiting for its whiskey swap) for the Casamigos, leaving the 4 Patron in place. Allowed only
        // when one of the customer's recent lines names the original together with the replacement's
        // type or brand ("Instead of Bacardi – … whiskey"); otherwise the only other line of the
        // replacement's type is the original.
        if (originalItem) {
          try {
            const { spiritType } = require('./spirit-type.js');
            const tR = spiritType(replacementName), tO = spiritType(originalItem);
            if (tR && tO && tR !== tO) {
              const nrm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
              const userLines = (sessions[sessionKey] || []).filter(m => m.role === 'user' && typeof m.content === 'string').slice(-6).map(m => m.content)
                .concat(state.currentUserMessage || '').flatMap(c => String(c).split(/\n+|•/)).map(nrm);
              const oWord = nrm(originalItem).split(/[^a-z0-9']+/).find(w => w.length >= 3) || '';
              const rWords = [tR].concat(tR === 'whiskey' ? ['whisky', 'bourbon', 'scotch', 'rye'] : []).concat(nrm(replacementName).split(/[^a-z0-9']+/).filter(w => w.length >= 4).slice(0, 2));
              const said = userLines.some(l => l.includes(oWord) && rWords.some(w => new RegExp('\\b' + w + '\\b').test(l)));
              if (!said) {
                const nk0 = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                const cands = items.filter(it => spiritType(it.name || it.label) === tR && nk0(it.name).indexOf(nk0(replacementName).slice(0, 10)) < 0 && !(it.subst_at && Date.now() - it.subst_at < 30 * 60 * 1000));
                console.log('[confirm-substitute] ' + replacementName + ' (' + tR + ') for ' + originalItem + ' (' + tO + ') — the customer never asked for that cross-type swap; ' + (cands.length === 1 ? 'replacing ' + cands[0].name + ' instead' : cands.length + ' ' + tR + ' line(s) fit — treated as no original'));
                originalItem = cands.length === 1 ? cands[0].name : '';
              }
            }
          } catch (e) { console.log('[confirm-substitute] cross-type check failed: ' + e.message); }
        }
        // The customer said the pick is EXTRA ("Modelo Especial 24 x 12 OZ (This is in addition to the beers already there)"):
        // it is added, never a replacement for a line they kept (Nov 11, DC on Claude Code: the model swapped the Stella out).
        if (originalItem) try {
          const nrmA = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          const keyW = nrmA(replacementName).split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !/^(?:bottles?|cans?|pack)$/.test(w)).slice(0, 2);
          const lineA = String(state.currentUserMessage || '').split(/\n+/).map(nrmA).find(l => keyW.length && keyW.every(w => l.includes(w)));
          if (lineA && /\b(?:in addition|additionally|as well|on top of|plus|also add|add(?:ed)? to|keep (?:the|both|all)|not (?:instead|replacing)|extra)\b/.test(lineA)) {
            console.log('[confirm-substitute] ' + replacementName + ' is in addition (the customer: ' + JSON.stringify(lineA.slice(0, 90)) + ') — added, ' + JSON.stringify(originalItem) + ' kept');
            originalItem = '';
          }
        } catch (e) { console.log('[confirm-substitute] in-addition check failed: ' + e.message); }
        // The line being replaced (basketLineFor: whole words — "La" never matches "Blanc").
        let qtyToUse = 1;
        let qtyKnown = oneOfIdx >= 0;   // the quantity came from the line replaced / the request, not the default 1 (one of N: 1)
        let categoryToUse = '';
        let packFrom = '';   // the original's name/size when qtyToUse counts ITS packs (converted once the pick is resolved)
        // No original, but the customer's own list names this product with a count: that count. Real (Oct 5, DC, Slack):
        // "Sonoma Classic Simple Syrup 24.5 OZ — $16.79 is missing" went in at 1x and Rachel asked "How many bottles?" —
        // the list said "3 x Sonoma Classic Simple Syrup 24.5oz".
        if (!originalItem && !(opts && opts.qty) && basketLineFor(items, replacementName) < 0) {
          const rq0 = ownListQtyFor(state.originalRequest, replacementName);
          if (rq0) { qtyToUse = rq0; qtyKnown = true; console.log('[confirm-substitute] no original — the customer\'s list asks ' + rq0 + ' x ' + JSON.stringify(rq0Line(state.originalRequest, replacementName).name) + ' -> ' + replacementName + ' x' + rq0); }
          else {
            // A generic counted line ("(1) Sancerre, ... need 15 bottles", "Pinot Noir – 15 bottles") in the original request
            // or the customer's recent messages (Nov 13, DC on Claude Code: the picked Sancerre / Bordeaux went in at 1 each).
            const RQ = require('./request-qty.js');
            const texts = [state.originalRequest || ''].concat((sessions[sessionKey] || []).filter(m => m && m.role === 'user' && typeof m.content === 'string').slice(-10).reverse().map(m => m.content));
            for (const t of texts) {
              const g = t ? RQ.genericLineFor(t, replacementName) : null;
              if (g) { qtyToUse = g.qty; qtyKnown = true; console.log('[confirm-substitute] no original — the customer asked ' + g.qty + ' for ' + JSON.stringify(g.line) + ' -> ' + replacementName + ' x' + g.qty); break; }
            }
          }
        }
        // A plain add with the customer's count (edit reader "add {product, qty}", a stock pick): that count. Nov 21 (DC, Slack,
        // Bellevue): "Add 3 bottles of La Crema Sonoma Coast Pinot Noir" went in at 1x — opts.qty was read only with an original.
        if (!originalItem && opts && Number(opts.qty) > 0) { qtyToUse = Number(opts.qty); qtyKnown = true; console.log('[confirm-substitute] no original — the count given (' + qtyToUse + ') goes to ' + replacementName); }
        // The SAME product as a line taken out / left out earlier (30 min, removed-lines.js): its quantity. Nov 30 (DC, Slack):
        // the saved basket's 3x Kendall-Jackson Chardonnay was left out as out of stock; picking that same wine went in at 1x
        // with "How many bottles?".
        if (!originalItem && !(opts && Number(opts.qty) > 0) && oneOfIdx < 0) {
          const nzR = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const same = REMOVED.lookup(state, replacementName);
          if (same && (nzR(same.name) === nzR(replacementName) || nzR(same.name).indexOf(nzR(replacementName)) === 0 || nzR(replacementName).indexOf(nzR(same.name)) === 0) && !items.some(it => nzR(it.name) === nzR(replacementName))) {
            qtyToUse = same.qty; qtyKnown = true;
            console.log('[confirm-substitute] ' + replacementName + ' is the line left out / removed earlier (' + same.qty + 'x ' + same.name + ') — back at ' + same.qty);
          }
        }
        let removedLine = false;   // the original was a basket line of its own (taken out here)
        if (originalItem) {
          const removeIdx = basketLineFor(items, originalItem);
          if (removeIdx >= 0) console.log('[confirm-substitute] line replaced: ' + JSON.stringify(items[removeIdx].name || items[removeIdx].label));
          if (removeIdx >= 0) {
            // a count the caller gives wins (size-only: 2 x 1.5 L -> 4 x 750 mL; Nov 18 it was stored at the line's 2)
            qtyToUse = (opts && Number(opts.qty) > 0 ? Number(opts.qty) : 0) || items[removeIdx].qty || items[removeIdx].quantity || 1; qtyKnown = true;
            categoryToUse = items[removeIdx].category || '';
            packFrom = (items[removeIdx].name || '') + ' ' + (items[removeIdx].size || '');
            items.splice(removeIdx, 1); removedLine = true;
          } else {
            // Taken out earlier in code (edit reader / quote edits, 30 min): its quantity. Else the not-carried line's planned
            // qty / the customer's own count. Nothing knows it = ASK, never a silent 1 (Nov 20 nightly: "same 5 bottles" -> 1x).
            const recRm = !(opts && opts.qty) ? REMOVED.lookup(state, originalItem) : null;
            const rq = (opts && opts.qty) || (recRm && recRm.qty) || ((getState(sessionKey).unavailableQty || {})[originalItem]) || requestedQtyFor(sessionKey, originalItem);
            if (recRm && rq === recRm.qty) { qtyToUse = rq; qtyKnown = true; console.log('[confirm-substitute] ' + JSON.stringify(originalItem) + ' was removed earlier - its qty ' + rq + ' goes to ' + replacementName); }
            else if (rq) { qtyToUse = rq; qtyKnown = true; console.log('[confirm-substitute] ' + JSON.stringify(originalItem) + ' was never in the basket (not carried) — its requested qty ' + rq + ' goes to ' + replacementName); }
            else {
              console.log('[confirm-substitute] quantity unknown - asked customer (' + JSON.stringify(originalItem) + ' is not in the basket and no quantity is known for ' + replacementName + ')');
              const askQ = 'How many ' + replacementName + ' would you like' + ' in place of the ' + originalItem + '?';
              state.pendingSubQty = PSQ.make(originalItem, replacementName, replacementPrice, replacementSize, items); saveFlowState();
              return { success: false, needs_quantity: true, original_item: originalItem, replacement: replacementName, ask_customer: askQ,
                error: 'QUANTITY_UNKNOWN: nothing was changed. "' + originalItem + '" is not in the basket and its quantity is not known. Do not say it was swapped or added. Ask the customer: ' + askQ + ' Then call confirm_substitute again with replacement_quantity set to their answer.' };
            }
            // A smaller bottle makes up the volume asked for (DC, Oct 1: "smaller bottles are fine but they should add
            // up to 1 L"). "Lemon Juice 1L" x1 -> Master of Mixes 375 mL x3.
            const vol = x => { const m = String(x || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|liter|litre|oz)\b/); return m ? +m[1] * (m[2] === 'ml' ? 1 : m[2] === 'oz' ? 29.5735 : 1000) : 0; };
            // A qty taken from a line removed earlier counts THAT line's packs / bottles, not the request line's (Nov 27 nightly,
            // pack-standin: 4 x 12-pack removed, its 4 read as 4 x 24-pack of the request line -> 8 x 12-pack).
            const fromRm = !!(recRm && qtyToUse === recRm.qty && recRm.name);
            const origRef = fromRm ? recRm.name : originalItem;
            const vO = vol(origRef), vR = vol(replacementSize) || vol(replacementName);
            if (parsePack(origRef)) packFrom = origRef;   // a pack: units carry over below, not bottle volume
            else if (vO && vR && vR < vO * 0.9) {
              const qv = Math.ceil(((qtyToUse || 1) * vO) / vR - 0.02);
              console.log('[confirm-substitute] volume: ' + (qtyToUse || 1) + ' x ' + JSON.stringify(origRef) + ' = ' + Math.round((qtyToUse || 1) * vO) + ' mL -> ' + qv + ' x ' + Math.round(vR) + ' mL of ' + replacementName);
              qtyToUse = qv;
            }
          }
        }
        // Resolve the replacement to a REAL catalog product. Real bug: the LLM called
        // confirm_substitute without a price, and this pushed a hollow placeholder —
        // $0.00, empty product_id/upc/establishmentId — which showed as "pending
        // confirmation (currently $0.00)" in the basket and could never be ordered.
        // Look the product up by name so a swapped item is always orderable; use the
        // LLM-supplied size/price only to pick the right variant among matches.
        let resolved = null;
        // First: the products Rachel just showed. Same price (to the cent) + a shared distinctive
        // word is the product the customer picked, whatever name the LLM displayed.
        try {
          const shown = JSON.parse(state.lastShownProducts || '[]');
          const GENERICW = /^(wine|wines|vodka|tequila|gin|rum|whiskey|whisky|bourbon|scotch|beer|reserve|estate|vintner|vintners|the|and|bottle|750ml|red|white|blend)$/;
          const wordsR = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’']/g, '').split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !GENERICW.test(w));
          const want = new Set(wordsR(replacementName));
          const cands = shown.filter(x => replacementPrice && Math.abs((parseFloat(x.price) || 0) - replacementPrice) < 0.01)
            .map(x => ({ x, hit: wordsR(x.name).filter(w => want.has(w)).length })).filter(c => c.hit > 0).sort((a, b) => b.hit - a.hit);
          if (cands.length && (cands.length === 1 || cands[0].hit > cands[1].hit)) {
            const x = cands[0].x;
            resolved = { name: x.name, price: parseFloat(x.price) || 0, salePrice: parseFloat(x.price) || 0, size: x.size || '', sizeStr: x.size || '', url: x.url || '', product_id: x.product_id || '', id: x.product_id || '', upc: x.upc || '', establishmentId: x.establishmentId || '', category: x.category || '' };
            console.log('[confirm-substitute] resolved from the products just shown:', JSON.stringify(replacementName), '->', x.name, '$' + x.price);
          }
        } catch (e) {}
        if (!resolved) try {
          // One retry on a transport error. Real (Oct 13, F-0036): the shopping-agent restarted mid-turn
          // during a deploy, "fetch failed" once, and the Macallan the customer had just said yes to was dropped.
          let rt = '';
          for (let attempt = 1; ; attempt++) {
            try {
              const rr = await fetch(STAGING.SA_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'product_query', arguments: { queries: [{ name: replacementName, limit: 8 }], zip: state.zip || '', email: email } } })
              });
              rt = await rr.text();
              break;
            } catch (fe) {
              if (attempt >= 2) throw fe;
              console.log('[confirm-substitute] product lookup failed (' + fe.message + ') — retrying once');
              await new Promise(r => setTimeout(r, 1500));
            }
          }
          const rl = rt.split('\n').find(l => l.startsWith('data:'));
          const rd = rl ? JSON.parse(rl.replace('data:', '').trim()) : null;
          const rres = rd ? JSON.parse(rd.result.content[0].text) : null;
          const prods = (rres && rres.results && rres.results[0] && rres.results[0].products) || [];
          // Strip size/pack suffixes BEFORE comparing names, otherwise the catalog name
          // "Angostura Bitters - 4 OZ" reads as "angosturabitters4oz" and gets treated as
          // a different variant of "angosturabitters" (real regression: the correct plain
          // bitters scored negative and the swap stored a $0 placeholder).
          const stripSize = s => String(s || '').replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l|oz|liter|litre)\b.*$/i, '').replace(/\s*\d+\s*x\s*\d+\s*oz.*$/i, '');
          const norm = s => stripSize(s).toLowerCase().replace(/[^a-z0-9]/g, '');
          const wantSize = String(replacementSize || '').toLowerCase().replace(/[^a-z0-9]/g, ''), wantName = norm(replacementName);
          const scored = prods.map(p => {
            const pn = norm(p.name), ps = norm(p.sizeStr || p.size || '');
            let s = 0;
            // Exact match wins. A candidate that CONTAINS the wanted name with extra words
            // ("angosturabitterscocoa" for wanted "angosturabitters") is a DIFFERENT product
            // — penalize it, don't reward it (real bug: plain Angostura Bitters resolved to
            // the Cocoa variant, so the displayed swap silently didn't happen at the
            // product level). Only reward the reverse (wanted name has extra descriptors).
            if (pn === wantName) s += 100;
            else if (wantName.indexOf(pn) >= 0) s += 40;      // candidate is a shorter core of the wanted name
            else if (pn.indexOf(wantName) >= 0) s -= 30;      // candidate has extra words = different variant
            if (wantSize && ps && ps.indexOf(wantSize) >= 0) s += 30;
            const pp = parseFloat(p.salePrice || p.price) || 0;
            if (replacementPrice && pp && Math.abs(pp - replacementPrice) < 0.01) s += 20;
            return { p, s };
          }).sort((a, b) => b.s - a.s);
          if (scored.length && scored[0].s > 0) resolved = scored[0].p;
        } catch (e) { console.log('[confirm-substitute] product lookup failed:', e.message); }
        if (resolved) {
          console.log('[confirm-substitute] resolved', JSON.stringify(replacementName), '->', resolved.name, '$' + (resolved.salePrice || resolved.price));
        } else {
          // Never store an unresolved name. Real bug: the LLM invented "Kendall-Jackson
          // Vintner's Reserve Sauvignon Blanc" (catalog: "Kendall Jackson Sauvignon
          // Blanc"), the lookup failed, and this stored a bare line with no product_id
          // or establishmentId — which then skipped delivery validation (summary showed
          // the raw "tomorrow at 5 pm") and would be refused at placement. Return a
          // structured failure the LLM must act on instead.
          console.log('[confirm-substitute] REFUSED: could not resolve', JSON.stringify(replacementName), 'to a catalog product — not added');
          events.unmatched(replacementName);
          return { success: false, unresolved_replacement: replacementName, error: 'Could not find "' + replacementName + '" in the catalog. Search for it and present the real matches so the customer can pick one; do not assume a product name.' };
        }
        if (packFrom) {
          const replText = (resolved.name || replacementName) + ' ' + (resolved.sizeStr || resolved.size || replacementSize || '');
          const pk = packStandInQty(packFrom, qtyToUse, replText);
          if (pk) { console.log('[confirm-substitute] pack: ' + qtyToUse + ' x ' + pk.from + '-pack (' + JSON.stringify(packFrom.trim()) + ') -> ' + pk.qty + ' x ' + pk.to + '-pack of ' + (resolved.name || replacementName)); qtyToUse = pk.qty; }
          // An EVENT package line swapped to a smaller bottle keeps its volume (Nov 18, DC on Slack, 140 guests: "use high west
          // for bourbon" put 1 x High West 750 mL in place of 1 x Woodford 1.75 L — under half the bourbon). Not when the
          // customer gave the count, and not outside an event (one bottle for one bottle there).
          else if (removedLine && !(opts && opts.qty) && state.eventParams && Number(state.eventParams.guests) > 0) {
            const volB = x => { const m = String(x || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|lt|liters?|litres?)\b/); return m ? (/^m/.test(m[2]) ? +m[1] : +m[1] * 1000) : 0; };
            const vO = volB(packFrom), vR = volB(resolved.name) || volB(resolved.sizeStr || resolved.size || replacementSize);
            if (vO && vR && vR < vO * 0.9) {
              const qv = Math.ceil((qtyToUse * vO) / vR - 0.02);
              console.log('[confirm-substitute] event volume kept: ' + qtyToUse + ' x ' + Math.round(vO) + ' mL -> ' + qv + ' x ' + Math.round(vR) + ' mL of ' + (resolved.name || replacementName));
              qtyToUse = qv;
            }
          }
          // A BIGGER bottle in place of a smaller one keeps the volume, on every basket (Nov 25, DC on Slack, Compass Group: DAOU
          // 750 mL replaced "100 x Kim Crawford 375 mL" — itself the stand-in for 50 x 750 mL — at 100 bottles, twice the wine).
          if (removedLine && !(opts && Number(opts.qty) > 0) && !pk) {
            const volC = x => { const m = String(x || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l|lt|liters?|litres?)\b/); return m ? (/^m/.test(m[2]) ? +m[1] : +m[1] * 1000) : 0; };
            const vO2 = volC(packFrom), vR2 = volC(resolved.name) || volC(resolved.sizeStr || resolved.size || replacementSize);
            if (vO2 && vR2 && vR2 > vO2 * 1.1 && !parsePack(packFrom)) {
              const qv2 = Math.max(1, Math.ceil((qtyToUse * vO2) / vR2 - 0.02));
              console.log('[confirm-substitute] volume kept on a bigger bottle: ' + qtyToUse + ' x ' + Math.round(vO2) + ' mL -> ' + qv2 + ' x ' + Math.round(vR2) + ' mL of ' + (resolved.name || replacementName));
              qtyToUse = qv2;
            }
          }
        }
        const rp = resolved ? (parseFloat(resolved.salePrice || resolved.price) || replacementPrice || 0) : (replacementPrice || 0);
        const newPid = resolved ? ((resolved.corpProductFilter && resolved.corpProductFilter.corpProductId) || resolved.product_id || resolved.id || '') : '';
        const newName = resolved ? resolved.name : replacementName;
        const normN = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        // Duplicate guard: if this product is ALREADY in the basket (same product_id, or
        // same normalized name when no id), merge into that line instead of pushing a
        // second one. Real bug: a basket held "2x Kendall Jackson" AND "4x Kendall
        // Jackson" (same id) plus two "1x Bacardi" lines — $426 real vs $339 quoted; an
        // order would have charged for 6 Chardonnays and 2 Bacardis.
        const dupIdx = items.findIndex(it => (newPid && it.product_id === newPid) || (!newPid && normN(it.name) === normN(newName)));
        if (dupIdx >= 0) {
          const ex = items[dupIdx];
          // A replace sets the quantity; an add (no original) tops it up.
          // Original not in the basket (already replaced) and no quantity known: the line keeps its own. Real (Oct 5, DC):
          // the LLM re-sent "Ruffino -> La Marca" after the swap and 44x La Marca became 1x (the PDF showed 1 bottle).
          // Another basket line swapped INTO a product already in the basket adds its bottles. Real (Nov 14, Eterra Kitchen):
          // 15 Pinot Noir were 10 Belle Glos + 5 Etude; both -> Underwood gave 10, then the merge SET 5 (PDF: 5x Underwood).
          // The SAME add twice in one turn is one add (Nov 25, DC on Slack: "Add 25 bottles of Banshee" — the model's list build
          // added 25, then its confirm_substitute merged another 25 into that new line -> 50).
          let sameAddThisTurn = false;
          try {
            const b0 = (events.ctx() && events.ctx().basket0) || null;
            const inAtStart = b0 && String(b0.sig || '').split('|').some(k => k.replace(/x\d+$/, '') === String(ex.product_id || ex.name));
            sameAddThisTurn = !originalItem && b0 && !inAtStart && Number(ex.qty || ex.quantity) === Number(qtyToUse);
          } catch (e) {}
          if (sameAddThisTurn) console.log('[confirm-substitute] ' + ex.name + ' was already added this turn at ' + qtyToUse + ' — NOT added again');
          ex.qty = sameAddThisTurn ? Number(ex.qty || ex.quantity) : originalItem ? (removedLine ? (ex.qty || ex.quantity || 1) + (qtyToUse || 1) : qtyKnown ? qtyToUse : (ex.qty || ex.quantity || 1)) : ((ex.qty || ex.quantity || 1) + (qtyToUse || 1));
          if (originalItem && !qtyKnown) console.log('[confirm-substitute] ' + JSON.stringify(originalItem) + ' is not in the basket and ' + ex.name + ' already is — its qty ' + ex.qty + ' is kept');
          ex.quantity = ex.qty; ex.subst_at = Date.now();
          if (rp) ex.price = rp;
          console.log('[confirm-substitute] merge into existing line:', ex.name, '-> qty', ex.qty);
        } else {
          items.push({
            label: replacementName, name: newName, qty: qtyToUse, quantity: qtyToUse, subst_at: Date.now(),
            price: rp, size: resolved ? (resolved.sizeStr || resolved.size || replacementSize || '') : (replacementSize || ''),
            url: resolved ? (resolved.url || '') : '', product_id: newPid,
            upc: resolved ? (resolved.upc || '') : '', establishmentId: resolved ? (resolved.establishmentId || '') : '',
            // Bevvi's category rides along (real bug: Patron Silver and Mount Gay landed under
            // OTHER on the PDF because add paths wrote items with no category).
            category: categoryToUse || (resolved ? (resolved.category || resolved.subCategory || resolved.subcategory || '') : '')
          });
        }
        if (oneOfIdx >= 0 && items[oneOfIdx] && normN(items[oneOfIdx].name) === normN(oneOfName)) {
          const q1 = Math.max(1, (items[oneOfIdx].qty || items[oneOfIdx].quantity || 1) - 1);
          items[oneOfIdx].qty = q1; items[oneOfIdx].quantity = q1;
        }
        const newLineItems = JSON.stringify(items);
        const key2 = makeCacheKey(email, state.zip, state.lastFingerprint);
        packageCache[key2] = newLineItems;
        state.lastLineItems = newLineItems;
        if (originalItem && state.pendingSubstitutes) {
          state.pendingSubstitutes = state.pendingSubstitutes.filter(p => p !== originalItem);
        }
        saveFlowState();
        try { saveBasket(email, newLineItems, '', 'slack').catch(() => {}); } catch (e) {}
        console.log('[confirm-substitute-tool] replaced', JSON.stringify(originalItem), 'with', JSON.stringify(replacementName), 'qty', qtyToUse);
        return { success: true, replaced: originalItem || (oneOfName ? 'one ' + oneOfName : ''), with: replacementName, qty: qtyToUse, qty_known: qtyKnown || !!(opts && opts.qty) };
      } catch (e) {
        console.error('[confirm-substitute-tool] error:', e.message);
        return { success: false, error: e.message };
      }
}
// Convert a wall-clock time in America/New_York to a UTC ISO string (DST-aware via
// Intl). The server runs in UTC, so chrono's parse of "5 pm" is 17:00 UTC = 1 PM
// Eastern — every delivery time was silently 4-5h off. Stores are US/Eastern; Bevvi
// wants deliveryDateTime as 2026-09-13T17:00:00.000Z (a UTC instant).
// Store timezone from the delivery address's state. Real bug: an SF order ("11 am PST")
// was parsed by chrono as 19:00 UTC, matched the "07:00 PM" window by bare number, and
// was sent as 23:00Z (4 PM PST) — five hours off for a real customer.
const STATE_TZ = { CA:'America/Los_Angeles', WA:'America/Los_Angeles', OR:'America/Los_Angeles', NV:'America/Los_Angeles',
  AZ:'America/Phoenix', CO:'America/Denver', UT:'America/Denver', NM:'America/Denver', MT:'America/Denver', ID:'America/Denver', WY:'America/Denver',
  TX:'America/Chicago', IL:'America/Chicago', MN:'America/Chicago', WI:'America/Chicago', MO:'America/Chicago', LA:'America/Chicago', OK:'America/Chicago', KS:'America/Chicago', NE:'America/Chicago', IA:'America/Chicago', AR:'America/Chicago', MS:'America/Chicago', AL:'America/Chicago', TN:'America/Chicago', KY:'America/Chicago', SD:'America/Chicago', ND:'America/Chicago',
  HI:'Pacific/Honolulu', AK:'America/Anchorage' };
function zoneForAddress(addr) {
  const m = String(addr || '').match(/\b([A-Z]{2})\s+\d{5}(?:-\d{4})?\s*$/i);
  const st = m ? m[1].toUpperCase() : '';
  return STATE_TZ[st] || 'America/New_York';
}
// Explicit zone the customer typed (e.g. "11 am PST", "Pacific", "eastern time", "east coast") -> IANA. '' if none.
function explicitZoneIn(text) {
  const t = String(text || '');
  const w = t.match(/\b(pacific|mountain|central|eastern|west coast|east coast)\b/i);
  if (w) { const z = w[1].toLowerCase(); return /^(pacific|west)/.test(z) ? 'America/Los_Angeles' : z === 'mountain' ? 'America/Denver' : z === 'central' ? 'America/Chicago' : 'America/New_York'; }
  const m = t.match(/\b(PST|PDT|PT|MST|MDT|MT|CST|CDT|CT|EST|EDT|ET)\b/i);
  if (!m) return '';
  const z = m[1].toUpperCase();
  return /^P/.test(z) ? 'America/Los_Angeles' : /^M/.test(z) ? 'America/Denver' : /^C/.test(z) ? 'America/Chicago' : 'America/New_York';
}
// A zone stated in a longer text (an email): next to a time ("2pm ET"), a full code (PST/EDT...) or "Pacific time" — a
// bare CT / MT / PT / ET there is usually a state or a word ("Hartford, CT"), never read as a zone.
function zoneStatedIn(text) {
  const t = String(text || '');
  const m = t.match(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(PST|PDT|PT|MST|MDT|MT|CST|CDT|CT|EST|EDT|ET)\b/i) || t.match(/\b(PST|PDT|MST|MDT|CST|CDT|EST|EDT)\b/)
    || t.match(/\b(Pacific|Mountain|Central|Eastern)\s+time\b/i);
  if (!m) return '';
  const z = m[1].toUpperCase();
  return /^P/.test(z) ? 'America/Los_Angeles' : /^M/.test(z) ? 'America/Denver' : /^C/.test(z) ? 'America/Chicago' : 'America/New_York';
}
// getDeliveryDateTimes windows are STORE-LOCAL wall-clock times with a hardcoded "EST" label — CONFIRMED by DC (Oct 5):
// "Bevvi runs stores in their local time zones". The SF store's "11:00 AM - 12:00 PM EST" is 11 AM Pacific.
const WINDOWS_ARE_STORE_LOCAL = true;
// Wall-clock in an arbitrary IANA zone -> UTC ISO.
function zonedToUtcIso(dateStr, hour, minute, zone) {
  const guess = new Date(Date.UTC(+dateStr.slice(0,4), +dateStr.slice(5,7)-1, +dateStr.slice(8,10), hour, minute));
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour12: false, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
  const parts = Object.fromEntries(fmt.formatToParts(guess).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month-1, +parts.day, +parts.hour % 24, +parts.minute);
  return new Date(guess.getTime() - (asUtc - guess.getTime())).toISOString();
}
// Re-express a store window ("04:00 PM - 05:00 PM EST", in windowZone) in the
// customer's zone for DISPLAY. The instant we send is already correct; this is so a
// West-Coast customer who said "1 pm PST" sees "1:00 PM - 2:00 PM PT", not "04:00 PM
// EST" (correct underneath, but reads as "Rachel ignored my timezone").
// The store's own label is always "EST", even for the SF store (windows are store-local, above), so a window is shown
// with its REAL zone. Real (Oct 5, DC, SF): "10 am PST" got "11:00 AM - 12:00 PM EST, ..." (Pacific times labeled EST);
// "1 PM EST" got "2:00 PM - 3:00 PM ET (11:00 AM - 12:00 PM ET)" — the Pacific window in brackets labeled ET.
const ZONE_ABBR = { 'America/Los_Angeles': 'PT', 'America/Denver': 'MT', 'America/Chicago': 'CT', 'America/New_York': 'ET', 'America/Phoenix': 'MST', 'Pacific/Honolulu': 'HST', 'America/Anchorage': 'AKT' };
function fmtWindowInZone(windowStr, dateStr, windowZone, custZone) {
  try {
    const win = parseTimeWindow(windowStr); if (!win) return windowStr;
    const fmtIn = (zone) => {
      const one = (h) => {
        const iso = zonedToUtcIso(dateStr, Math.floor(h), Math.round((h - Math.floor(h)) * 60), windowZone);
        return new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(iso));
      };
      return one(win.start) + ' - ' + one(win.end) + ' ' + (ZONE_ABBR[zone] || zone);
    };
    // Shown in the customer's zone only (DC, Oct 5: "convert the times in the time zone that the user has specified").
    return fmtIn(custZone || windowZone);
  } catch (e) { return windowStr; }
}

// Hoisted so the details block, the fast-path re-entry, and the no-total reconfirm all
// render the IDENTICAL summary. Previously the builder was inline in the details block;
// callers later in the file (fast-path via a message sentinel, reconfirm) could never
// reach it in-turn, so the fast-path never rendered and reconfirm showed '$0.00'.
// ── Tip ────────────────────────────────────────────────────────────────────
// The customer chooses the driver tip (asked once per order, before the summary; changeable
// any time). Before this the tip was a fixed 5% and Rachel falsely promised "tip set to $0".
// choice: { pct } or { amount }. No choice yet = the 5% estimate shown on basket totals.
function parseTip(raw) {
  const m = String(raw || '').toLowerCase().replace(/,/g, '').trim();
  if (/^(no|none|nope|no tip|zero|0|0%|\$0|skip|nothing|no thanks|no thank you)\b/.test(m) || /\b(no tip|without (a )?tip|skip the tip|tip of (0|zero)|0 tip|zero tip)\b/.test(m)) return { pct: 0 };
  const pc = m.match(/(\d{1,3}(?:\.\d+)?)\s*(?:%|percent|pct)/);
  if (pc) return Number(pc[1]) <= 100 ? { pct: Number(pc[1]) } : null;
  const am = m.match(/\$\s*(\d{1,4}(?:\.\d{1,2})?)/) || m.match(/\b(\d{1,4}(?:\.\d{1,2})?)\s*(?:dollars?|bucks|usd)\b/);
  if (am) return { amount: Math.round(Number(am[1]) * 100) / 100 };
  if (/\b(standard|default|usual)\b/.test(m)) return { pct: 5 };
  const bare = m.replace(/[.!]+$/, '').match(/^(?:(?:ok(?:ay)?|sure|yes)[, ]+)?(?:make it |let'?s do |lets do |i'?ll do |go with |do |add |tip )?(\d{1,3}(?:\.\d{1,2})?)(?: please)?$/);
  if (bare) { const n = Number(bare[1]); return [5, 10, 15, 18, 20, 25].includes(n) ? { pct: n } : { ambiguous: n }; }
  return null;
}
// ── Event serving mix ──────────────────────────────────────────────────────
// DC: when an event mixes drink types (wine + beer + liquor, wine + beer + cocktails),
// ask what the customer wants to serve more of, and build the package on that mix.
// Keys are the package builder's categories: wine, beer (seltzer/cider count as beer),
// spirits (liquor, cocktails, mixed drinks).
// The parser lives in serving-mix.js, shared with the Rachel connector (rachel-mcp.js rachel_build_package).
const { MIX_SYN, eventDrinkCats, isCountedList, countedLines, parseServingMix, mixText, cocktailsUnnamed, COCKTAIL_ASK, durationIn } = require('./serving-mix.js');
// A product list + a guest count, with the serving mix known: the listed products are sized for the event
// (rachel.js [list-scale]) — unless the customer says to keep the quantities. Sets eventParams.list_scale.
function listScaleFor(state, reqMsg, answerMsg, got) {
  const guests = (String(reqMsg).match(/\b(\d{1,5})\s*(?:people|guests|persons|ppl|attendees|folks|pax)\b/i) || [])[1];
  const hours = (String(reqMsg).match(/\b(\d+(?:\.\d+)?)\s*-?\s*(?:hours?|hrs?)\b/i) || [])[1];
  const listLines = String(reqMsg).split('\n').filter(l => /^\s*\d+\s*(?:x|×)?\s+\S/i.test(l)).length;
  const keepQty = /\b(keep|same|don'?t change|as listed|as is)\b[^.\n]{0,20}\bquantit/i.test(answerMsg) && !/\bchange\b[^.\n]{0,20}\bquantit/i.test(answerMsg);
  if (!guests || listLines < 2 || keepQty) return false;
  // "just / only beer and wine": hard seltzer is not beer here (DC, Sep 30) — left out unless the customer's own words
  // (not the list's product names) mention seltzer.
  const ownWords = String(answerMsg).split('\n').filter(l => !/^\s*\d+\s*(?:x|×)?\s+\S/i.test(l)).join('\n');
  const noSeltzer = !!(got && got.excluded && got.excluded.length) && !/seltzer|white claw|truly|high noon/i.test(ownWords);
  state.eventParams = Object.assign({}, state.eventParams || {}, { list_scale: { guests: parseInt(guests), hours: hours ? parseFloat(hours) : null, no_seltzer: noSeltzer } });
  saveFlowState();
  console.log('[menu] request is a ' + listLines + '-product list for ' + guests + ' guests — listed products sized for the event' + (got && got.excluded ? ', ' + got.excluded.join('/') + ' left out' : ''));
  return true;
}
const LIST_SCALE_NOTE = 'The customer wants THEIR LISTED products sized for this event, with their serving preference. The system applies the preference and sizes every quantity. Build now with ONE call: intent=custom_list, every listed product (name + category), guests and hours from the request, NO qty. Do not call menu_build. In one short line, say the quantities are sized for the event and lean toward what they said.';

// Estimated tax: 10%, or $0 once the customer said the tax is 0 / tax-exempt (state.taxExempt, tax-command.js).
const taxRateFor = state => (state && state.taxExempt ? 0 : 0.10);
const taxLabelFor = state => (state && state.taxExempt ? 'Estimated tax (exempt)' : 'Estimated tax (10%)');
const TAXCMD = require('./tax-command.js');
// The fees the customer set for this session's proposals (tax-command.js fees -> state.proposalOpts), as
// Nothing in this conversation's cart (lastLineItems is a JSON string of the basket lines).
function cartEmpty(st) {
  try { const a = JSON.parse((st && st.lastLineItems) || '[]'); return !Array.isArray(a) || !a.length; } catch (e) { return true; }
}
// generate_proposal arguments. Every proposal path passes them (in-code, email quote PDF, LLM, the guard).
const FEE_KEYS = ['tax_rate', 'service_rate', 'tip_rate', 'tip_amount', 'delivery_fee'];
const feeArgs = po => Object.fromEntries(FEE_KEYS.filter(k => po && typeof po[k] === 'number').map(k => [k, po[k]]));
// Fee / tax changes in a message that another step consumes (the serving-mix answer, an address answer with a held fee
// message): applied to the session like the [fees] block in the ready turn. Returns what was set ("delivery $0.00"), or ''.
// Nov 10 (DC): "even.. and also the delivery charge should be 0 and service charge should be 8%" built the package and
// dropped both fees.
function applyFeeCommands(state, text, modelFees) {
  const fc = modelFees || TAXCMD.fees(text), tc = TAXCMD.read(text);
  if (!fc && !tc) return '';
  const po = Object.assign({}, state.proposalOpts || {});
  if (tc) { state.taxExempt = tc === 'zero'; po.tax_exempt = state.taxExempt; }
  if (fc) {
    if (fc.tip_amount != null) delete po.tip_rate; if (fc.tip_rate != null) delete po.tip_amount;
    if (fc.tax_rate != null) { po.tax_exempt = fc.tax_rate === 0; state.taxExempt = fc.tax_rate === 0; }
    Object.assign(po, fc);
  }
  state.proposalOpts = po;
  state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: po });
  const said = [tc ? (tc === 'zero' ? 'tax $0' : 'the estimated 10% tax') : '', fc ? TAXCMD.feesText(fc) : ''].filter(Boolean).join(', ');
  console.log('[fees] set from a message another step handled: ' + said + ' -> ' + JSON.stringify(feeArgs(po)) + ' (' + JSON.stringify(String(text).slice(0, 60)) + ')');
  return said;
}
// A package / basket reply's estimate lines rewritten from this session's fees (estimateFor = the PDF's math). The builder
// and the model use Bevvi's defaults (10% tax, 10% service, 5% tip, $25 delivery); once the customer set their own, every
// estimate shows those (Nov 10, DC: "$25.00 delivery, 10% service" right after "delivery 0, service 8%").
function rewriteEstimateLines(output, state) {
  const fa = feeArgs(state && state.proposalOpts);
  if (!Object.keys(fa).length) return output;
  // Checkout and a placed order keep Bevvi's real fees (the order summary / confirmation): never rewritten.
  if ((state && state.orderStep) || /payment link|direct-checkout|order (?:#|number)|order (?:is |has been )?placed|approved_totals/i.test(output)) { console.log('[fees] estimate rewrite skipped — checkout / order reply'); return output; }
  const pm = output.match(/Product total:?\**\s*\$([\d,]+\.\d{2})/i);
  if (!pm) return output;
  const E = estimateFor(state, parseFloat(pm[1].replace(/,/g, '')));
  const money = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
  let out = output, n = 0;
  const line = (re, text) => { out = out.replace(re, (m0, pre, post) => { n++; return pre + text + (post || ''); }); };
  line(/^([*_]*)Estimated tax[^\n$]*\$[\d,]+\.\d{2}([*_]*)[ \t]*$/im, cap(E.taxL) + ': ' + money(E.tax));
  line(/^([*_]*)(?:Estimated )?Delivery(?: charge| fee)?[^\n$]*\$[\d,]+\.\d{2}([*_]*)[ \t]*$/im, 'Estimated delivery: ' + money(E.del));
  line(/^([*_]*)Service charge[^\n$]*\$[\d,]+\.\d{2}([*_]*)[ \t]*$/im, cap(E.svcL) + ': ' + money(E.svc));
  line(/^([*_]*)Tip\b[^\n$]*\$[\d,]+\.\d{2}([*_]*)[ \t]*$/im, cap(E.tipL) + ': ' + money(E.tip));
  out = out.replace(/((?:Estimated )?grand total:?\**\s*)\$[\d,]+\.\d{2}/i, (m0, a) => { n++; return a + money(E.grand); });
  if (n) console.log('[fees] estimate lines rewritten from the session fees ' + JSON.stringify(fa) + ': grand total ' + money(E.grand));
  return out;
}
// One estimate for a product total: the PDF's math (generate-proposal.js proposalTotals) with this session's fees; the
// tip is the proposal tip if one was set, else the order's tip choice. Every in-chat estimate uses it.
// The client / company this conversation is for (client-fee-rules.js keys on it).
const clientOfState = state => (state && (state.savedClientName || (state.orderData && state.orderData.company_name) || (state.emailOrder && state.emailOrder.company_name))) || '';
function estimateFor(state, base) {
  const fa = feeArgs(state && state.proposalOpts), tipSet = fa.tip_amount != null || fa.tip_rate != null;
  const tc = tipFor(state || {}, base);
  const PT = require('./generate-proposal.js').proposalTotals(Object.assign({ tax_exempt: !!(state && state.taxExempt), client_name: clientOfState(state) }, fa,
    tipSet ? {} : (tc.choice && tc.choice.pct == null ? { tip_amount: tc.tip } : { tip_rate: tc.choice ? tc.choice.pct / 100 : 0.05 })), [{ qty: 1, price: base }]);
  // In chat a $0 tax reads "Estimated tax (exempt)" like the order summary; the PDF keeps "(0%)" (F-0073: the Oct 15 PDF
  // label change reached the basket too).
  return { tax: PT.tax, svc: PT.service, tip: PT.tip, del: PT.delivery, grand: PT.grandTotal, taxL: state && state.taxExempt ? taxLabelFor(state) : PT.taxLabel, svcL: PT.serviceLabel, tipL: tipSet ? PT.tipLabel : tc.label };
}
// The basket with every estimate line (show basket, tax change).
function basketTotalsText(state, items, format) {
  const lines = items.map(li => (li.qty || li.quantity || 1) + 'x ' + li.name + ' — $' + (parseFloat(li.price) || 0).toFixed(2) + ' ea = $' + ((li.qty || li.quantity || 1) * (parseFloat(li.price) || 0)).toFixed(2));
  const tot = Math.round(items.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0) * 100) / 100;
  const E = estimateFor(state, tot), tax = E.tax, svc = E.svc, tip = E.tip, del = E.del, tipL = E.tipL, grand = E.grand;
  const b = format === 'slack' ? '*' : '';
  return lines.join('\n') + '\n\nProduct total: $' + tot.toFixed(2) + '\n' + E.taxL + ': $' + tax.toFixed(2) + '\n' + E.svcL + ': $' + svc.toFixed(2) +
    '\n' + tipL + ': $' + tip.toFixed(2) + '\nEstimated delivery: $' + del.toFixed(2) + '\n' + b + 'Estimated grand total: $' + grand.toFixed(2) + b + '\n\nEstimates — actual totals may vary.';
}
// The fees an ORDER carries (DC, Nov 10: "the delivery fee and the service fee should carry to the create order, and the
// tip as well"): what the customer set for this conversation (state.proposalOpts — "delivery 0", "service 8%", "tip $50"),
// else Bevvi's defaults ($25 delivery, 10% service; the tip is asked at checkout). Every order path uses it: the chat
// checkout summary + place_order (Slack, WhatsApp, rachel_chat), the email order; the connector's rachel_place_order takes
// the same fees as inputs. Sent to createCorpOrder as deliveryCharge / serviceChargePct / tipAmt (shopping-agent).
function orderFeesFor(state) {
  const po = (state && state.proposalOpts) || {};
  const okN = v => typeof v === 'number' && isFinite(v) && v >= 0;
  const delivery = okN(po.delivery_fee) ? Math.round(po.delivery_fee * 100) / 100 : 25;
  const servicePct0 = okN(po.service_rate) ? Math.round(po.service_rate * 10000) / 100 : 10;
  const tipChoice = okN(po.tip_amount) ? { amount: po.tip_amount } : okN(po.tip_rate) ? { pct: Math.round(po.tip_rate * 10000) / 100 } : null;
  const rule = require('./client-fee-rules.js').ruleFor(clientOfState(state));   // a client's standing rule beats the typed fee
  const servicePct = rule && rule.service_rate != null ? Math.round(rule.service_rate * 10000) / 100 : servicePct0;
  return { delivery, servicePct, tipChoice, custom: okN(po.delivery_fee) || okN(po.service_rate) || !!tipChoice || !!rule, rule };
}
function tipFor(state, base) {
  const t = tipFor0(state, base), rule = require('./client-fee-rules.js').ruleFor(clientOfState(state));
  const c = require('./client-fee-rules.js').capTip(t.tip, rule, base);
  if (!c.capped) return t;
  console.log('[client-fees] ' + rule.client + ': tip $' + t.tip.toFixed(2) + ' -> ' + c.pct + '% = $' + c.tip.toFixed(2) + ' (capped at $' + rule.tip_cap + ', whole percent)');
  return { tip: c.tip, label: require('./client-fee-rules.js').capLabel(rule, c.pct), choice: t.choice, capped: true };
}
function tipFor0(state, base) {
  const c = (state.orderData && state.orderData.tipChoice) || state.savedTipChoice || null;
  if (!c) return { tip: Math.round(base * 5) / 100, label: 'Tip (5%)', choice: null };
  if (c.pct != null) return { tip: Math.round(base * c.pct) / 100, label: c.pct === 0 ? 'Tip (none)' : 'Tip (' + c.pct + '%)', choice: c };
  return { tip: c.amount, label: 'Tip', choice: c };
}
const tipText = c => c.pct != null ? (c.pct === 0 ? 'no tip' : c.pct + '%') : '$' + c.amount.toFixed(2);

function renderOrderSummary(state, email, format, res) {
  state.orderStep = 'confirm';
  // One line per product in what the customer approves (and what place_order sends — it uses
  // this same basket). DC, Sep 27: an order must never carry the same product twice.
  try {
    const { mergeOrderLines } = require('/home/ubuntu/store-agent/order-lines.js');
    const cur = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems || '[]') : (state.lastLineItems || []);
    const mr = mergeOrderLines(cur);
    if (mr.merged.length) {
      mr.merged.forEach(m => console.log('[order] merged duplicate line before the summary: "' + m.dropped + '" into "' + m.kept + '" -> qty ' + m.qty + ' (' + m.reason + ')'));
      state.lastLineItems = JSON.stringify(mr.items);
      if (mr.items.length === 1 && state.orderData) state.orderData.qty = mr.items[0].qty || mr.items[0].quantity || state.orderData.qty;
    }
  } catch (e) { console.error('[order] line merge failed:', e.message); }
  saveFlowState();
    // Build order summary
    let productName = 'Product';
    let unitPrice = 0, lineQty = 0;
    if (state.lastLineItems) {
      try {
        const items = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems) : state.lastLineItems;
        if (items && items.length > 0) {
          productName = items[0].name || 'Product';
          unitPrice = parseFloat(items[0].price || items[0].unit_price || 0);
          lineQty = Number(items[0].qty || items[0].quantity) || 0;
        }
      } catch(e) {}
    }
    // A one-line cart that re-enters checkout (after a question or change at confirm) has no orderData.qty: the cart line's
    // qty, never "xnull — $0.00" (Nov 11, scenario 132).
    if (!state.orderData.qty && lineQty) { state.orderData.qty = lineQty; console.log('[order] summary qty from the cart line: ' + lineQty); }
    const qty = state.orderData.qty || 1;
    // Multi-item basket: sum all lines and build an itemized summary
    let multiLines = null;
    let multiTotal = 0;
    try {
      const allItems = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems) : state.lastLineItems;
      if (allItems && allItems.length > 1) {
        multiLines = allItems.map(it => {
          const q = it.qty || it.quantity || 1;
          const p = parseFloat(it.price || it.unit_price || 0);
          const lt = Math.round(q * p * 100) / 100;
          multiTotal += lt;
          return q + 'x ' + (it.name || it.label) + ' — $' + p.toFixed(2) + ' ea = $' + lt.toFixed(2);
        });
        multiTotal = Math.round(multiTotal * 100) / 100;
      }
    } catch(e) {}
    const productTotal = multiLines ? multiTotal : Math.round(unitPrice * qty * 100) / 100;
    // Every path to the summary comes through here (details, fast-path re-entry, time or
    // instruction changes), so this is the one place the tip question is asked.
    const OF = orderFeesFor(state);
    if (!state.orderData.tipChoice && !state.savedTipChoice && OF.tipChoice) {
      state.orderData.tipChoice = OF.tipChoice; saveFlowState();
      console.log('[tip] the tip the customer set for this conversation (' + tipText(OF.tipChoice) + ') — not asked again');
    }
    if (!state.orderData.tipChoice && !state.savedTipChoice) {
      state.orderStep = 'tip'; state.orderData.tipBase = productTotal; saveFlowState();
      const a = p => '$' + (Math.round(productTotal * p) / 100).toFixed(2);
      console.log('[tip] asking before the summary (product total $' + productTotal.toFixed(2) + ')');
      const askT = 'Would you like to add a tip for your driver? 10% (' + a(10) + '), 15% (' + a(15) + '), 20% (' + a(20) + '), a custom amount (e.g. "$8"), or "no tip".';
      return res.json({ text: askT, response: askT });
    }
    if (!state.orderData.tipChoice) state.orderData.tipChoice = state.savedTipChoice;
    const tax = Math.round(productTotal * taxRateFor(state) * 100) / 100;
    const service = Math.round(productTotal * OF.servicePct / 100 * 100) / 100;
    const { tip, label: tipLabel } = tipFor(state, productTotal);
    const delivery = OF.delivery;   // sent on the order as createCorpOrder deliveryCharge (orderFeesFor)
    state.orderData.deliveryCharge = delivery; state.orderData.servicePct = OF.servicePct;
    if (OF.custom) console.log('[order] fees the customer set: delivery $' + delivery.toFixed(2) + ', service ' + OF.servicePct + '%' + (OF.tipChoice ? ', tip ' + tipText(OF.tipChoice) : ''));
    const grandTotal = Math.round((productTotal + tax + service + tip + delivery) * 100) / 100;
    state.orderData.grandTotal = grandTotal;
    state.orderData.productName = productName;
    state.orderData.unitPrice = unitPrice;
    state.orderData.productTotal = productTotal;
    state.orderData.tax = tax;
    state.orderData.service = service;
    state.orderData.tip = tip;
    saveFlowState();
    // The full summary on every channel (DC, Oct 28: the same as Slack). WhatsApp and the claude.ai connector got only
    // "Order summary ready. Grand total: $X. Confirm?" — no items, contact, time or instructions to check. Bold = Slack only.
    const B = format === 'slack' ? '*' : '';
    const summary = takeDeliveryConfirm(state) + B + 'Order Summary' + B + '\n\n' +
        (multiLines ? multiLines.join('\n') : productName + ' x' + qty + ' — $' + unitPrice.toFixed(2) + ' ea = $' + productTotal.toFixed(2)) + '\n' +
        'For: ' + (state.orderData.name || '') + (state.orderData.phone ? ' | ' + state.orderData.phone : '') + '\n' +
        'Recipient email: ' + (state.orderData.email || email || '') + '\n' +
        (state.orderData.company_name ? 'Company: ' + state.orderData.company_name + '\n' : '') +
        'Delivery to: ' + state.address + '\n' +
        'Delivery: ' + (state.orderData.delivery_date_label ? state.orderData.delivery_date_label + ', ' : '') + (state.orderData.delivery_window_display || state.orderData.delivery_datetime) + '\n' +
        (state.orderData.delivery_instructions ? 'Delivery instructions: ' + state.orderData.delivery_instructions + '\n' : '') + '\n' +
        'Product total: $' + productTotal.toFixed(2) + '\n' +
        taxLabelFor(state) + ': $' + tax.toFixed(2) + '\n' +
        'Service charge (' + OF.servicePct + '%): $' + service.toFixed(2) + '\n' +
        tipLabel + ': $' + tip.toFixed(2) + '\n' +
        'Estimated delivery: $' + delivery.toFixed(2) + '\n' +
        B + 'Estimated grand total: $' + grandTotal.toFixed(2) + B + '\n\n' +
        'Shall I go ahead and place this order?';
    return res.json({ text: summary, response: summary });
}
// Hoisted so the details step AND the time-change handlers (which sit later in the file)
// can validate a delivery time from the message they already have, in the same turn.
// Real complaint: 'change the delivery time to 3 pm tomorrow' re-asked for the time
// because validation was inline in the details block and unreachable from the confirm
// handler. Returns a res.json(...) response when it must ask (unparseable / unavailable),
// or null on success with the validated window stored on state.orderData.
// The store's delivery windows on a date phrase ("Monday, October 5th"): { label, options, none }.
async function deliveryWindowsOn(state, datePhrase, custZone) {
  const r = require('./chrono-today.js').parse(String(datePhrase || ''), new Date(), { zone: custZone || zoneForAddress(state.address) })[0];
  if (!r) return { label: '', options: [], none: false };
  const d = r.start.date();
  const dateStr = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  let label = dateStr; try { label = new Date(dateStr + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }); } catch (e) {}
  let est = ''; try { const it = JSON.parse(state.lastLineItems || '[]'); est = (it.find(li => li.establishmentId) || {}).establishmentId || ''; } catch (e) {}
  if (!est) { console.log('[delivery-check] no windows offered for ' + dateStr + ': no basket line has a store (establishmentId)'); return { label, options: [], none: false }; }
  const avail = await checkDeliveryAvailability(est, dateStr);
  if (!avail || !Array.isArray(avail.deliveryTimes)) { console.log('[delivery-check] no windows offered for ' + dateStr + ': lookup returned nothing usable — the time is asked without them'); return { label, options: [], none: false }; }
  const windowZone = WINDOWS_ARE_STORE_LOCAL ? zoneForAddress(state.address) : 'America/New_York';
  return { label, options: avail.deliveryTimes.map(w => fmtWindowInZone(w.deliveryTime || w.displayTime, dateStr, windowZone, custZone || null)), none: avail.deliveryTimes.length === 0 };
}
// A street Google places in another zip than the one typed: is the customer's zip really wrong? Google's zip LABEL can be
// wrong (Nov 16: "1580 Park Avenue, New York, NY 10029" -> labeled 10019, but its point is in East Harlem, 10029), so the
// street's point is compared with both zips' centres: wrong only when it is nearer Google's zip. Any lookup failing = not
// wrong (never block an address on missing data). Zip centres are cached for the process.
// The house number of an address's first part ("7 Times Square, ..." -> "7"; "155 W 41st St" -> "155"); '' when none. Mechanical.
function houseNo(a) { const m = String(a || '').trim().match(/^(?:[^,\d]*,\s*)?(\d{1,6}[a-z]?)\s+[A-Za-z]/i); return m ? m[1].toLowerCase() : ''; }
// The same street address sent again in other words ("7 Times Square, Floor 23rd Floor, Manhattan New York, NY 10036" then
// "7 Times Square, New York, NY 10036"): house number + street words of the first part, and the zip when both have one.
function sameStreetAddr(a, b) {
  const st = x => String(x || '').split(/[,\n]/)[0].toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\b(?:street|st|avenue|ave|square|sq|road|rd|boulevard|blvd|drive|dr|place|pl|west|w|east|e|north|n|south|s)\b/g, m => m[0]).replace(/\s+/g, ' ').trim();
  const za = require('./address-extract.js').zipOf(a), zb = require('./address-extract.js').zipOf(b);
  return !!(houseNo(a) && st(a) && st(a) === st(b) && (!za || !zb || za === zb));
}
const ZIP_CENTRE = {};
async function zipMismatchReal(geo, typedZip) {
  try {
    if (!geo || !geo.zip || !typedZip || geo.zip === typedZip || geo.lat == null) return false;
    const centre = async z => { if (!(z in ZIP_CENTRE)) { const g = await geocodeZipCentre(z); ZIP_CENTRE[z] = g; } return ZIP_CENTRE[z]; };
    const [a, b] = [await centre(typedZip), await centre(geo.zip)];
    if (!a || !b) { console.log('[geocode] zip mismatch ' + typedZip + ' vs ' + geo.zip + ' — a zip centre lookup failed, keeping what was typed'); return false; }
    const km = (p, q) => { const R = 6371, r = x => x * Math.PI / 180, dLa = r(q.lat - p.lat), dLo = r(q.lng - p.lng); const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(p.lat)) * Math.cos(r(q.lat)) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
    const dTyped = km(geo, a), dGoogle = km(geo, b);
    const real = dGoogle < dTyped;
    console.log('[geocode] zip mismatch ' + typedZip + ' vs Google ' + geo.zip + ': the street is ' + dTyped.toFixed(2) + ' km from ' + typedZip + ', ' + dGoogle.toFixed(2) + ' km from ' + geo.zip + ' — ' + (real ? 'the typed zip looks wrong' : 'Google\'s zip label looks wrong, keeping what was typed'));
    return real;
  } catch (e) { console.log('[geocode] zip mismatch check failed: ' + e.message); return false; }
}
async function geocodeZipCentre(zip) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return null;
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch('https://maps.googleapis.com/maps/api/geocode/json?region=us&components=postal_code:' + encodeURIComponent(zip) + '|country:US&key=' + key, { signal: ctrl.signal });
    clearTimeout(t);
    const d = await r.json(); const g = d.results && d.results[0];
    return g && g.geometry ? { lat: g.geometry.location.lat, lng: g.geometry.location.lng } : null;
  } catch (e) { return null; }
}
async function validateDeliveryTime(state, message, email, format, res) {
  // Parse as WALL-CLOCK. If the customer typed a zone ("11 am PST"), record it but
  // strip it before chrono sees it — otherwise chrono converts to UTC and the bare
  // hour no longer means what the customer said.
  // The zone the customer last stated holds for later bare times: windows listed in ET after "1 PM EST", then "2:00 PM"
  // = 2 PM ET. Real (Oct 5, DC, SF): "2:00 PM" was read as 2 PM Pacific and the order booked three hours late.
  // No zone stated or known: ASK which one, hold the time, and read it in the zone answered (DC, Oct 5: "if the user
  // doesn't specify a time zone, rachel should ask for clarification"). The zone is kept for the conversation
  // (state.custZone) — every later time and window list is in it.
  // "yes" to "Which time zone is <time> in? ... reply yes if it's <the delivery address's zone>" = that zone (Nov 16, DC).
  const statedZone = explicitZoneIn(message) || (state.orderData.pendingWhen && (await modelDecides('delivery-tz', keyOfState(state), message, READ_YES, () => /^\s*(?:yes|yeah|yep|yup|correct|right|that'?s (?:right|correct|it))\b[\s.!]*$/i.test(message))) ? zoneForAddress(state.address) : '');
  if (statedZone) { state.orderData.custZone = statedZone; state.custZone = statedZone; }
  const custZone = statedZone || state.orderData.custZone || state.custZone || '';
  if (!statedZone && custZone) console.log('[delivery-tz] no zone in "' + message.slice(0, 40) + '" — using the zone the customer stated earlier: ' + custZone);
  const storeZone = zoneForAddress(state.address);
  const msgForParse = String(message).replace(/\b(PST|PDT|PT|MST|MDT|MT|CST|CDT|CT|EST|EDT|ET)\b/gi, '')
    .replace(/\b(pacific|mountain|central|eastern)(\s+(standard|daylight))?(\s+time)?\b|\b(west|east) coast( time)?\b/gi, '').replace(/\s+/g, ' ').trim();
  // read on the calendar of the zone the time is in (customer's, else the delivery address's) — never the server's UTC day
  // Time formats chrono reads no hour in (Dec 10, DC on Slack: "December 12th between 12-4p est" re-asked five times): "12p" /
  // "4a" -> "12pm" / "4am"; a range "12-4p" / "11-2p" / "10-12p" -> its start with the meridiem it has. Mechanical (formats only).
  const msgN = msgForParse
    .replace(/\b(\d{1,2})(:\d{2})?\s*(?:-|–|to)\s*(\d{1,2})(:\d{2})?\s*([ap])\.?m?\.?(?![a-z])/gi, (m0, h1, m1, h2, m2, ap) => {
      const a = ap.toLowerCase(); let a1 = a;
      if (a === 'p' && +h1 !== 12 && (+h1 > +h2 || +h2 === 12)) a1 = 'a';   // "11-2p" / "10-12p" start in the morning
      return h1 + (m1 || '') + a1 + 'm - ' + h2 + (m2 || '') + a + 'm'; })
    .replace(/\b(\d{1,2})(:\d{2})?\s*([ap])\.?(?![a-z])/gi, '$1$2$3m');
  if (msgN !== msgForParse) console.log('[delivery] time format read: ' + JSON.stringify(msgForParse.slice(0, 60)) + ' -> ' + JSON.stringify(msgN.slice(0, 60)));
  let parsedResults = require('./chrono-today.js').parse(msgN, new Date(), { zone: custZone || storeZone }); let dateCarried = '';
  // A time with no date, answering windows listed for a date (or a date asked without a time): that date.
  if (parsedResults.length && parsedResults[0].start.isCertain('hour') && !parsedResults[0].start.isCertain('day') && !parsedResults[0].start.isCertain('weekday') && state.orderData.windowsDate) {
    const withD = require('./chrono-today.js').parse(state.orderData.windowsDate + ' ' + msgN, new Date(), { zone: custZone || storeZone });
    if (withD.length && withD[0].start.isCertain('hour')) { console.log('[delivery] time "' + msgN.slice(0, 30) + '" read on the date asked about: ' + state.orderData.windowsDate); parsedResults = withD; dateCarried = state.orderData.windowsDate; }
  }
  const hasTime = !!(parsedResults.length && parsedResults[0].start.isCertain('hour'));
  // The answer to "which time zone?": the held time, read in that zone.
  if (!hasTime && statedZone && state.orderData.pendingWhen) {
    const held = state.orderData.pendingWhen; state.orderData.pendingWhen = '';
    console.log('[delivery-tz] zone answered: ' + statedZone + ' — reading the held time "' + held.slice(0, 40) + '" in it');
    return validateDeliveryTime(state, held, email, format, res);
  }
  if (hasTime && !custZone) {
    state.orderData.pendingWhen = message;
    const where = { 'America/Los_Angeles': 'Pacific', 'America/Denver': 'Mountain', 'America/Chicago': 'Central', 'America/New_York': 'Eastern', 'America/Phoenix': 'Arizona', 'Pacific/Honolulu': 'Hawaii', 'America/Anchorage': 'Alaska' }[storeZone] || storeZone;
    console.log('[delivery-tz] no time zone stated or known for "' + message.slice(0, 40) + '" — asking (delivery address is on ' + where + ' time)');
    // The time read is said back (Nov 16, DC: the email's "Delivery Window: 10:00 AM – 12:00 PM" was read, but the reply only
    // asked "Which time zone is that in?" — it looked as if the time was missed, and DC typed it again).
    const whenShown = String(message).trim().replace(/[.\s]+$/, '').replace(/^at\s+/i, '') + (dateCarried ? ' on ' + new Date(dateCarried + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '');
    const askTz = 'Which time zone is the delivery time (' + whenShown + ') in — Pacific (PT), Mountain (MT), Central (CT) or Eastern (ET)? (The delivery address is on ' + where + ' time — reply "yes" if it\'s ' + where + '.)';
    return res.json({ text: askTz, response: askTz });
  }
  if (!hasTime) {
    // A zone with no time ("I said PST not EST") corrects how the windows were shown: list them again in that zone.
    const lastDate = state.orderData.windowsDate;
    const estW = (() => { try { return (JSON.parse(state.lastLineItems || '[]').find(li => li.establishmentId) || {}).establishmentId || ''; } catch (e) { return ''; } })();
    if (statedZone && lastDate && estW) {
      const availZ = await checkDeliveryAvailability(estW, lastDate);
      if (availZ && Array.isArray(availZ.deliveryTimes) && availZ.deliveryTimes.length) {
        const wz = WINDOWS_ARE_STORE_LOCAL ? storeZone : 'America/New_York';
        console.log('[delivery-tz] zone correction "' + message.slice(0, 40) + '" -> windows on ' + lastDate + ' listed in ' + statedZone);
        const askZ = 'Sorry about that — here are the delivery windows on ' + lastDate + ' in ' + (ZONE_ABBR[statedZone] || statedZone) + ': ' + availZ.deliveryTimes.map(w => fmtWindowInZone(w.deliveryTime, lastDate, wz, statedZone)).join(', ') + '. Which one works for you?';
        return res.json({ text: askZ, response: askZ });
      }
    }
    // A date with no time ("December 12th"): that day's delivery windows, and the date is kept for the time answer (Dec 10).
    if (parsedResults.length && (parsedResults[0].start.isCertain('day') || parsedResults[0].start.isCertain('weekday'))) {
      const pdD = parsedResults[0].start.date();
      const dD = pdD.getFullYear() + '-' + String(pdD.getMonth() + 1).padStart(2, '0') + '-' + String(pdD.getDate()).padStart(2, '0');
      const estD = (() => { try { return (JSON.parse(state.lastLineItems || '[]').find(li => li.establishmentId) || {}).establishmentId || ''; } catch (e) { return ''; } })();
      const labelD = new Date(dD + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
      const availD = estD ? await checkDeliveryAvailability(estD, dD) : null;
      if (availD && Array.isArray(availD.deliveryTimes)) {
        if (!availD.deliveryTimes.length) { const askN = 'Looks like there\'s no delivery availability on ' + labelD + ' for this store. Could you try a different date?'; return res.json({ text: askN, response: askN }); }
        state.orderData.windowsDate = dD; saveFlowState();
        const wzD = WINDOWS_ARE_STORE_LOCAL ? storeZone : 'America/New_York';
        console.log('[delivery] date only "' + message.slice(0, 40) + '" -> ' + dD + ' — its windows listed, the time asked');
        const askD = 'What time on ' + labelD + '? The delivery windows that day: ' + availD.deliveryTimes.map(w => fmtWindowInZone(w.deliveryTime || w.displayTime, dD, wzD, custZone)).join(', ') + '.';
        return res.json({ text: askD, response: askD });
      }
    }
    const ask = 'Could you give me a specific delivery date and time? (e.g. \"tomorrow at 5pm\" or \"August 5th at 2pm\")';
    return res.json({ text: ask, response: ask });
  }
  const parsedDate = parsedResults[0].start.date();
  let requestedHour = parsedDate.getHours() + parsedDate.getMinutes() / 60;
  // The customer's stated hour is in custZone (if given) else the store zone. Windows
  // are in windowZone. Shift the hour between zones for matching when they differ.
  const windowZone = WINDOWS_ARE_STORE_LOCAL ? storeZone : 'America/New_York';
  const fromZone = custZone || storeZone;
  if (fromZone !== windowZone) {
    try {
      const iso = zonedToUtcIso(parsedDate.getFullYear() + '-' + String(parsedDate.getMonth()+1).padStart(2,'0') + '-' + String(parsedDate.getDate()).padStart(2,'0'), parsedDate.getHours(), parsedDate.getMinutes(), fromZone);
      const inWin = new Intl.DateTimeFormat('en-US', { timeZone: windowZone, hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(iso));
      const h = +inWin.find(x => x.type === 'hour').value % 24, mi = +inWin.find(x => x.type === 'minute').value;
      requestedHour = h + mi / 60;
      console.log('[delivery-tz] customer', fromZone, parsedDate.getHours() + ':' + parsedDate.getMinutes(), '-> window zone', windowZone, h + ':' + mi);
    } catch (e) {}
  }
  // Use the parsed calendar fields directly (the date the customer stated), not
  // toISOString() — which is UTC and shifts evening times to the next day.
  const dateStr = parsedDate.getFullYear() + '-' + String(parsedDate.getMonth() + 1).padStart(2, '0') + '-' + String(parsedDate.getDate()).padStart(2, '0');
  // A time in the past is not a delivery request. Real bug: "yesterday at 5pm" was checked
  // against yesterday's windows and the customer was offered "06:00 PM - 07:00 PM" on a
  // date that had already gone.
  try {
    const whenUtc = new Date(zonedToUtcIso(dateStr, parsedDate.getHours(), parsedDate.getMinutes(), fromZone)).getTime();
    if (whenUtc < Date.now()) {
      console.log('[delivery] requested time is in the past (' + dateStr + ' ' + parsedDate.getHours() + ':' + String(parsedDate.getMinutes()).padStart(2, '0') + ' ' + fromZone + ') — re-asking');
      const askP = 'That time has already passed — what upcoming date and time would you like? (e.g. "tomorrow at 5pm")';
      return res.json({ text: askP, response: askP });
    }
  } catch (e) { console.error('[delivery] past-time check failed:', e.message); }

  let establishmentId = '';
  try {
    const items = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems) : state.lastLineItems;
    if (items && items.length > 0) establishmentId = items[0].establishmentId || '';
  } catch(e) {}

  let finalDeliveryText = message.trim();
  if (establishmentId) {
    const avail = await checkDeliveryAvailability(establishmentId, dateStr);
    if (avail && Array.isArray(avail.deliveryTimes)) {
      if (avail.deliveryTimes.length === 0) {
        const ask = 'Looks like there\'s no delivery availability on ' + dateStr + ' for this store. Could you try a different date?';
        return res.json({ text: ask, response: ask });
      }
      let matchedWindow = null;
      for (const w of avail.deliveryTimes) {
        const win = parseTimeWindow(w.deliveryTime);
        if (win && requestedHour >= win.start && requestedHour < win.end) {
          matchedWindow = w;
          break;
        }
      }
      if (!matchedWindow) {
        state.orderData.windowsDate = dateStr;
        const optionsText = avail.deliveryTimes.map(w => fmtWindowInZone(w.deliveryTime || w.displayTime, dateStr, windowZone, custZone)).join(', ');
        const ask = 'That time isn\'t available on ' + dateStr + '. Here are the available delivery windows: ' + optionsText + '. Which one works for you?';
        return res.json({ text: ask, response: ask });
      }
      finalDeliveryText = matchedWindow.deliveryTime;
      state.orderData.delivery_window_display = fmtWindowInZone(matchedWindow.deliveryTime, dateStr, windowZone, custZone);
      try { state.orderData.delivery_date_label = new Date(dateStr + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }); } catch (e) {}
      // Bevvi needs a real datetime, not a window string with no date. Real bug: we
      // sent deliveryDateTime '03:00 PM - 04:00 PM EST' — no day at all. Combine
      // the validated date with the window's start time into an ISO datetime.
      try {
        const win = parseTimeWindow(matchedWindow.deliveryTime);
        if (win) {
          const hh = Math.floor(win.start), mm = Math.round((win.start - hh) * 60);
          state.orderData.delivery_datetime_iso = zonedToUtcIso(dateStr, hh, mm, windowZone);   // window start in the store's zone -> UTC instant
        }
      } catch (e) {}
    } else console.log('[delivery-check] "' + message.slice(0, 40) + '" accepted UNCHECKED — the windows lookup for ' + dateStr + ' returned nothing');
  } else console.log('[delivery-check] "' + message.slice(0, 40) + '" accepted UNCHECKED — no basket line has a store (establishmentId)');

  state.orderData.delivery_datetime = finalDeliveryText;
  // Said back once the customer has given it (DC, Nov 17: "confirm the date and time once the customer has clarified") —
  // a relative "tomorrow" / weekday is named as the real date, so a wrong reading is seen before the summary.
  state.orderData.delivery_confirm_note = '';
  if (finalDeliveryText !== message.trim() && state.orderData.delivery_date_label && state.orderData.delivery_window_display) {
    const rel = (String(message).match(/\b(today|tonight|tomorrow|(?:this |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i) || [])[1];
    state.orderData.delivery_confirm_note = 'Got it — delivery on ' + state.orderData.delivery_date_label + (rel ? ' (' + rel.toLowerCase() + ')' : '') + ', ' + state.orderData.delivery_window_display + '.';
    console.log('[delivery] confirmed back to the customer: "' + String(message).slice(0, 40) + '" -> ' + state.orderData.delivery_date_label + ', ' + state.orderData.delivery_window_display);
  }
  return null;
}
// The confirmation line for a just-accepted delivery time, shown once (on the next reply).
function takeDeliveryConfirm(state) {
  const od = state.orderData || {};
  const n = od.delivery_confirm_note || '';
  od.delivery_confirm_note = '';
  return n ? n + '\n\n' : '';
}
const cta = require('./cta.js');
const QE = require('./quote-edits.js');   // edits to a quote the customer already has, applied in code
const EO = require('./email-order.js');
const OR = require('./order-reader.js');   // the model reads the email order, the code checks and acts (DC, Nov 14)
const POM = require('./placed-order-msg.js');
const KEPTP = require('./kept-proposal.js');
// Cancelling a placed order: nothing to replace it with and no cancel API, so it still goes to bevvi-support (DC, Oct 28).
const ORDER_CANCEL = /\bcancel\b[^.?!\n]{0,25}\b(?:order|it|everything|delivery|the whole)\b|^\W*cancel\W*$/i;   // a payment report / detail change on a placed order
const LR = require('./line-resolve.js');   // unlinked basket lines (a hand-built quote) -> catalog products, exact matches only   // "create the order" / "payment link" from an email, placed in code
const OW = require('./order-wording.js');   // order words that are not a checkout (a negated order, a message with its own list)
const listReply = require('./list-reply.js');   // shopping-list replies composed in code (see the NEXT-BEST-ACTION wrapper)
const contacts = require('./customer-contacts.js');   // name/phone from the last placed order + channel profile name (order flow)
const isInternalMsgEarly = m => /^__/.test(m) || /^\d{1,2}:\d{2}\s*[AP]M\s*-\s*\d{1,2}:\d{2}\s*[AP]M/i.test(m);
// The CTA table's view of a turn: which state row applies, and the facts its conditions read.
const OPTION_LINE_RE = /^\s*(?:\d+[.)]\s*|[A-Z][.)]\s+)?[*_]*([^*_\n—]+?)[*_]*\s+—\s+([^—\n$]*?\d[^—\n$]*?)\s+—\s+\$([\d,]+(?:\.\d+)?)(?!\s*ea\s*=)[^\n=]*$/gm;
function ctaTurn(st, body, question, msg, context) {
  const { spiritType } = require('./spirit-type.js');
  const e = events.ctx() || { actions: [], unmatched: [] };
  const label = events.stateLabel(st);
  if (question || label !== 'ready') return { kind: label !== 'ready' ? label : 'question', question: true, stateLabel: label };
  const captured = !!(e.ev && e.ev.discussed_capture);   // [product-discussed]: the searched product held as context
  const changed = !captured && (e.basket0 ? events.basketOf(st).sig !== e.basket0.sig : false);
  // "only 750 mL or above" (Nov 25, DC on Slack): a smaller bottle is never the offered stand-in ("Kim Crawford ... 375 mL is in stock — swap it in?")
  const minMlC = st.turnMinBottleMl || st.minBottleMl || 0;   // this message's wish = the model's reading at the turn start (rule 11)
  const mlOfC = t => { const m = String(t || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l)\b/); return m ? (m[2] === 'ml' ? +m[1] : +m[1] * 1000) : 0; };
  const opts = [...String(body).matchAll(OPTION_LINE_RE)].filter(m => !/^\s*\d+\s*x\b/i.test(m[0])).map(m => ({ name: m[1].trim(), size: m[2].trim(), price: parseFloat(m[3].replace(/,/g, '')) }))
    .filter(o => { const ml = mlOfC(o.size + ' ' + o.name); if (minMlC && ml && ml < minMlC - 10) { console.log('[cta] stand-in ' + JSON.stringify(o.name + ' ' + o.size) + ' NOT offered — the customer asked for ' + minMlC + ' mL or larger'); return false; } return true; });
  const has = a => e.actions.includes(a);
  const base = { stateLabel: label, corporate: !!((context && context.kitchen_location) || st.lastProposalUrl || st.savedClientName), orderStarted: !!st.orderStep, prevCta: st.ctaPrevId || null };
  let items = []; try { items = JSON.parse(st.lastLineItems || '[]'); } catch (x) {}
  if (has('placed_order')) return Object.assign(base, { kind: 'order_placed', basketItems: items.length });
  if (has('generated_proposal')) return Object.assign(base, { kind: 'proposal_sent' });
  // Something the customer named isn't available: offering its substitute beats the basket follow-up.
  if (e.unmatched.length) return Object.assign(base, { kind: 'item_unavailable', unmatchedName: e.unmatched[0], unmatchedCount: new Set(e.unmatched).size, substitute: opts[0] || null });
  if (has('built_basket')) return Object.assign(base, { kind: 'basket_built' });
  if (has('updated_basket') || has('showed_basket') || changed) return Object.assign(base, { kind: 'basket_updated', basketItems: items.length });
  if (opts.length >= 2) return Object.assign(base, { kind: 'search_multi', options: opts.length });
  // A single search result held as context ([product-discussed]) IS the product — known in code, whatever
  // the reply's layout (Sep 29 QA: "Yes! *Tito's Handmade Vodka 1.75 L* is available — $43.99" has no
  // "Name — size — $price" line and was read as informational). Else one bold name + price on a line.
  if (!opts.length && captured && items.length === 1) {
    const it = items[0];
    opts.push({ name: String(it.name || it.label || '').replace(/\s*-\s*[\d.]+\s*(?:ML|L|OZ)\s*$/i, ''), size: it.size || ((String(it.name || '').match(/[\d.]+\s*(?:ML|L|OZ)\s*$/i) || [''])[0]), price: parseFloat(it.price) || 0 });
  } else if (!opts.length && has('searched')) {
    const one = [...String(body).matchAll(/^[^\n]*?\*([^*\n]{3,80})\*[^\n$]*\$(\d+(?:\.\d\d)?)[^\n]*$/gm)];
    if (one.length === 1) { const sz = (one[0][1].match(/\d+(?:\.\d+)?\s*(?:ml|l|oz)\b/i) || [''])[0]; opts.push({ name: one[0][1].replace(sz, '').trim(), size: sz, price: parseFloat(one[0][2]) }); }
  }
  if (opts.length === 1 && (captured || !items.some(it => String(it.name || '').toLowerCase().indexOf(opts[0].name.toLowerCase().slice(0, 12)) >= 0))) {
    const nm = opts[0].name + ' ' + opts[0].size;
    const category = spiritType(nm) ? 'spirits' : /wine|pinot|cabernet|chardonnay|sauvignon|merlot|ros[eé]|prosecco|champagne|riesling|malbec|zinfandel|syrah/i.test(nm) ? 'wine' : '';
    const qM = String(msg || '').match(/\b(\d{1,3})\s*(?:bottles?|x)\b/i);
    const statedQty = qM ? parseInt(qM[1]) : 0;
    const offerQty = statedQty || (category === 'wine' ? 6 : 3);
    return Object.assign(base, { kind: 'search_single', category, statedQty, offerQty, product: opts[0] });
  }
  // No question and nothing changed, but a basket exists: never a dead end (cta.js basket_idle).
  return Object.assign(base, { kind: items.length ? 'basket_idle' : 'informational', basketItems: items.length });
}

// In-stock stand-in for an item the customer named that isn't available: the same product search
// without the size; offered only when the top result carries the item's own brand words (never an
// unrelated product). Capped at 5 s — the reply goes out with the generic sub.offer_search otherwise.
async function findSubstitute(name, zip, email, minMl) {
  const words = n => String(n || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|cl)\b/g, ' ').split(/[^a-z0-9']+/).filter(w => w.length >= 3 && !/^(vodka|tequila|rum|gin|whiskey|whisky|bourbon|wine|beer|bottle|bottles|the|and)$/.test(w));
  const key = words(name).slice(0, 2);
  if (!key.length || !zip) { console.log('[cta] substitute lookup skipped for ' + JSON.stringify(name) + (zip ? ' (no brand words)' : ' (no zip)')); return null; }
  const q = String(name).replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|cl)\b/gi, ' ').replace(/^\s*\d{1,3}\s*(?:x\s*)?/, '').replace(/\s+/g, ' ').trim();
  const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 5000);
  try {
    const rr = await fetch(STAGING.SA_URL, { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'product_query', arguments: { queries: [{ name: q, limit: 3 }], zip, email } } }) });
    const rt = await rr.text(); const rl = rt.split('\n').find(l => l.startsWith('data:'));
    const res = rl ? JSON.parse(JSON.parse(rl.replace('data:', '').trim()).result.content[0].text) : null;
    const prods = (res && res.results && res.results[0] && res.results[0].products) || [];
    // A mixer / garnish line ("Mint", "Lime Juice") is never offered a spirit or wine that only carries its word.
    // F-0024 (Oct 8): "Mint" for mojitos -> "Ketel One Botanical Cucumber Mint is in stock — swap it in?".
    const mixerOnly = words(name).every(w => /^(mint|lime|limes|lemon|lemons|juice|syrup|simple|soda|water|club|tonic|sugar|salt|ice|cola|coke|ginger|grenadine|cranberry|orange|grapefruit|pineapple|cucumber|basil|agave|puree|fresh|leaves|sprigs|garnish)$/.test(w));
    const DTs = require('./drink-type.js');
    const p = prods.find(pr => {
      const pw = ' ' + words(pr.name).join(' ') + ' ';
      if (!key.every(k => pw.includes(' ' + k + ' '))) return false;
      if (mixerOnly && DTs.typeOf(pr)) { console.log('[cta] substitute for mixer ' + JSON.stringify(name) + ' NOT offered: ' + pr.name + ' (' + DTs.typeOf(pr) + ', alcoholic)'); return false; }
      // "only 750 mL or above" (Nov 25): a smaller bottle of the same product is never the offered stand-in
      if (minMl) { const mm = (String(pr.name) + ' ' + String(pr.sizeStr || pr.size || '')).toLowerCase().match(/(\d+(?:\.\d+)?)\s*(ml|l)\b/); const ml = mm ? (mm[2] === 'ml' ? +mm[1] : +mm[1] * 1000) : 0;
        if (ml && ml < minMl - 10) { console.log('[cta] substitute for ' + JSON.stringify(name) + ' NOT offered: ' + pr.name + ' — under the ' + minMl + ' mL the customer asked for'); return false; } }
      return true;
    });
    if (!p) { console.log('[cta] no same-brand substitute in stock for ' + JSON.stringify(name) + ' (searched ' + JSON.stringify(q) + ': ' + prods.map(x => x.name).join(' | ') + ')'); return null; }
    const sub = { name: String(p.name).replace(/\s*-\s*[\d.]+\s*(ML|L|OZ)\s*$/i, ''), size: p.sizeStr || p.size || ((String(p.name).match(/[\d.]+\s*(?:ML|L|OZ)\s*$/i) || [''])[0]).replace(/ML$/i, 'mL'), price: parseFloat(p.salePrice || p.price) || 0 };
    console.log('[cta] substitute for ' + JSON.stringify(name) + ': ' + sub.name + ' ' + sub.size + ' $' + sub.price);
    return sub.price > 0 ? sub : null;
  } catch (e) { console.log('[cta] substitute lookup failed for ' + JSON.stringify(name) + ': ' + e.message); return null; }
  finally { clearTimeout(tm); }
}

// Email session -> this turn's whole-thread notes block (built in /chat from the email agent's thread_history; in memory
// only — never saved with the session state; the next email rebuilds it).
const EMAIL_THREAD_NOTES = new Map();
// Email session -> the customer side of the thread (email-body.js customerEmails: newest first, {text, sent, current}), for
// the facts replies written IN CODE read (dates, contact). Same lifetime as EMAIL_THREAD_NOTES (rebuilt on every email).
const EMAIL_THREAD_EMAILS = new Map();
// Email session -> thread-facts.js gather(): every fact the whole thread gives (address, date, client, contact, window,
// price limit, items), rebuilt on every email turn. Pre-fills what the conversation hasn't set, rides on the model's notes,
// and every outgoing email reply is checked for a question it answers (DC, Nov 14: ask only what the thread doesn't say).
const EMAIL_THREAD_FACTS = new Map();
function threadCustomerEmails(sessionKey) { return EMAIL_THREAD_EMAILS.get(String(sessionKey)) || []; }
// The newest date a customer email of the thread states (delivery / event line first, event-date.js findEventDateIn, read
// from the day that email was sent) -> { date, emailsBack } or null. emailsBack 0 = the email being answered.
// The customer's EARLIER emails (newest first) for a field this email lacks: the whole thread (forwards and every Gmail thread
// of the session), else this session's recorded customer turns (a session from before the thread was kept in memory).
function threadPriorTexts(sessionKey) {
  const th = threadCustomerEmails(sessionKey).filter(e => !e.current).map(e => e.text);
  const turns = (sessions[sessionKey] || []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : '')).filter(Boolean).reverse();
  return th.length ? th.concat(turns) : turns;
}
// The delivery address the customer's emails give (whole thread, newest first — incl. the history a forwarded reply quotes)
// -> "891 Amsterdam Ave, New York, NY 10025" (geocoded when it has no zip) or null. Real (Nov 14, HI USA NYC Hostel): DC
// forwarded Esthefany's "I forgot the delivery date" reply; the address was in her original, quoted below it, and Rachel
// asked "What's your delivery address?".
async function threadAddressFor(sessionKey) {
  const AX = require('./address-extract.js');   // only email turns have a thread copy (EMAIL_THREAD_EMAILS)
  const list = threadCustomerEmails(sessionKey);
  for (let k = 0; k < list.length; k++) {
    const t = list[k].text;
    const a = AX.addressAfterLabel(t) || AX.findAddress(AX.cleanTyped(t)) || AX.findAddressNoZip(t);
    if (!a) continue;
    if (/\b\d{5}(?:-\d{4})?\s*$/.test(a)) { console.log('[addr] from the email thread (' + (k ? k + ' email(s) back' : 'this email, quoted history') + '): ' + JSON.stringify(a)); return a; }
    const g = await geocodeAddress(a).catch(() => null);
    if (g && g.zip) { console.log('[addr] from the email thread (' + (k ? k + ' email(s) back' : 'this email, quoted history') + '): ' + JSON.stringify(a) + ' -> ' + g.formatted); return /\b\d{5}\b/.test(g.formatted || '') ? g.formatted : a + ' ' + g.zip; }
    console.log('[addr] the email thread has ' + JSON.stringify(a) + ' but it did not geocode — asking');
  }
  return null;
}
// The address to use before asking for one: the email thread's (threadAddressFor), else the model's reading of the message
// (fact-reader.js) when the code's patterns found none — geocoded, a gap recorded. null = ask.
async function knownAddressFor(sessionKey, text, frOpts) {
  const th = await threadAddressFor(sessionKey);
  if (th) return th;
  // The code's own zip-less readers first (F-0348: "Address: 2551 Welaunee Blvd. Tallahassee Florida" — street, city and the
  // state written out, no zip, no commas — was found only by the model).
  try {
    const AE = require('./address-extract.js');
    const c = AE.addressAfterLabel(text) || AE.findAddressNoZip(text);
    if (c && !/\b\d{5}\b/.test(c)) {
      const g = await geocodeAddress(c).catch(() => null);
      if (g && g.zip) {
        const out = /\b\d{5}\b/.test(g.formatted || '') ? g.formatted : c + ' ' + g.zip;
        console.log('[addr] zip-less address read in code: ' + JSON.stringify(c) + ' -> ' + JSON.stringify(out));
        return out;
      }
      console.log('[addr] zip-less address read in code ' + JSON.stringify(c) + ' did not geocode — the model\'s reading next');
    }
  } catch (e) { console.log('[addr] zip-less code reader failed: ' + e.message); }
  try {
    const FR = require('./fact-reader.js');
    const a = ((await FR.factsFor(text, frOpts || {})) || {}).delivery_address;
    if (!a || !/\d/.test(String(a))) return null;
    const g = await geocodeAddress(String(a)).catch(() => null);
    if (!(g && g.zip)) { console.log('[fact-reader] the model read the address ' + JSON.stringify(a) + ' but it did not geocode — asking'); return null; }
    const out = /\b\d{5}\b/.test(g.formatted || '') ? g.formatted : a + ' ' + g.zip;
    FR.gap('delivery_address', 'missed', null, out, Object.assign({ session: sessionKey, said: text }, frOpts || {}));
    return out;
  } catch (e) { return null; }
}
// DATE CONFIRM (rule 11, Dec 4): text -> the date the fact reader reads in it ('' = none). event-date.js asks it before using a
// date its patterns found ("adjust 1/3 of the white wines" was January 3 on three PDFs); unread text = the patterns, as before.
const DATE_CONFIRM = new Map();
require('./event-date.js').setDateCheck(t => (DATE_CONFIRM.has(t) ? !!DATE_CONFIRM.get(t) : undefined));
async function confirmDates(texts, isQA) {
  const ED = require('./event-date.js');
  for (const t of new Set((texts || []).map(x => String(x || '')))) if (DATE_CONFIRM.get(t) === '') console.log('[event-date] the model read no date in ' + JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 100)) + ' (read before) — the patterns\' date is not used');
  await Promise.all([...new Set((texts || []).map(t => String(t || '')).filter(t => t && !DATE_CONFIRM.has(t)))].map(async t => {
    ED.setDateCheck(null); const d = ED.findEventDateIn(t); ED.setDateCheck(tt => (DATE_CONFIRM.has(tt) ? !!DATE_CONFIRM.get(tt) : undefined));
    if (!d) return;   // the patterns found none: nothing to confirm
    const FR = require('./fact-reader.js'), f = await FR.factsFor(t, { qa: isQA }).catch(() => null);
    if (!f) return;   // no reading (timeout / not read): the patterns stand
    DATE_CONFIRM.set(t, f.event_date || '');
    if (DATE_CONFIRM.size > 3000) DATE_CONFIRM.delete(DATE_CONFIRM.keys().next().value);
    if (!f.event_date) { console.log('[event-date] the patterns read ' + JSON.stringify(d) + ', the model reads no date — not used: ' + JSON.stringify(t.replace(/\s+/g, ' ').slice(0, 100))); FR.gap('event_date', 'DISAGREE', d, null, { said: t.slice(0, 300), qa: isQA }); }
  }));
}
// TURN READING (turn-reader.js, rule 11): the model's reading of THIS turn's message, started when the turn starts. The paths handed
// over to it ask turnReading() and act on the checked reading; null = no reading (timeout / switched off) -> the old reading, logged.
const TURN_READING = new Map();
async function turnReading(sessionKey, message) {
  const t = TURN_READING.get(String(sessionKey));
  if (!t || t.msg !== message) return null;
  const TR = require('./turn-reader.js');
  const r = await t.p.catch(() => null);
  const chk = TR.check(r, message, t.ctx);
  if (!chk.ok) { console.log('[turn-reader] reading NOT used — ' + chk.problems.join('; ') + ' | read: ' + JSON.stringify({ intents: r && r.intents, quote: r && r.quote, pick_words: r && r.pick_words, ops: r && r.ops }).slice(0, 400)); return null; }
  return chk;
}
// readTurn (rule 11): the checked reading of the message the code is about to act on. When the turn replaced the message (a held
// request replayed after the age / address step, a pick answered), the model reads THAT message now with the current state.
// null = no reading (switched off / timeout / failed the check) -> the caller's pattern fallback, which it logs.
async function readTurn(sessionKey, message) {
  const TR = require('./turn-reader.js');
  if (!TR.deciding() || !message || /^__/.test(String(message))) return null;
  const t = TURN_READING.get(String(sessionKey));
  if (!t || t.msg !== message) {
    try {
      const st = flowState[sessionKey] || {};
      let b0 = []; try { b0 = JSON.parse(st.lastLineItems || '[]') || []; } catch (e) {}
      let sh0 = []; try { if (st.lastShownAt && Date.now() - st.lastShownAt < 6 * 3600000) sh0 = JSON.parse(st.lastShownProducts || '[]') || []; } catch (e) {}
      const lr0 = String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '');
      const ctx = { step: events.stateLabel(st), lastReply: lr0, basket: b0, shown: TR.orderByReply(require('./edit-reader.js').shownFor(sh0, lr0, st.pendingAddOffer || null), lr0), qa: !!st.qa, placed: placedForReader(st), proposals: st.proposalSets || [], saved: (t && t.ctx && t.ctx.saved) || [], kept: (st.keptProposal && st.keptProposal.client) || '' };
      TURN_READING.set(String(sessionKey), { msg: message, ctx, p: TR.read(message, ctx) });
    } catch (e) { console.log('[turn-reader] replayed message not read: ' + e.message); return null; }
  }
  return turnReading(sessionKey, message);
}
// A message the CODE wrote for itself after deciding (a taken offer continuing as "place the order", a yes at the summary): its
// reading is that decision — never sent to the model again.
function codeMessage(sessionKey, message, intents) {
  const t = TURN_READING.get(String(sessionKey));
  const r = { intents, ops: [], quote: '' };
  TURN_READING.set(String(sessionKey), { msg: message, ctx: (t && t.ctx) || {}, p: Promise.resolve(r), code: true });
}
// The customer's saved basket names, for the turn reader (a name it reads must be one of them).
function savedNamesForReader(who) { try { return require('./saved-baskets.js').list(who).map(b => b.name).slice(0, 20); } catch (e) { return []; } }
// The placed order the turn reader is told about (its id + lines), while it can still be changed.
function placedForReader(st) {
  const po = st && st.placedOrder;
  if (!po || po.resolved || !po.order_id) return null;
  let lines = po.line_items || []; if (typeof lines === 'string') { try { lines = JSON.parse(lines); } catch (e) { lines = []; } }
  return { id: po.order_id, lines: (Array.isArray(lines) ? lines : []).slice(0, 30) };
}
// What a message says about the PLACED order: the model's reading (rule 11), else placed-order-msg.js's patterns (logged).
// -> { names, paid, kind ('paid' | 'paid_items' | 'details' | null), change, items, cancel, by }
async function placedOrderRead(sessionKey, message, po) {
  const POMr = require('./placed-order-msg.js');
  const patt = { names: POMr.namesOrder(message, po && po.order_id), paid: POMr.paidClaim(message), kind: POMr.classify(message), change: POMr.requestSentences(message).length > 0 && (POMr.classify(message) !== null || POMr.changeRequest(message)), items: POMr.itemChange(message), cancel: ORDER_CANCEL.test(message), by: 'patterns' };
  const tr = await readTurn(sessionKey, message);
  const r = tr && tr.placed_order;
  if (!r) return patt;
  const kind = r.paid ? (r.change === 'items' ? 'paid_items' : 'paid') : r.change === 'details' ? 'details' : null;
  const out = { names: r.refers, paid: r.paid, kind, change: r.refers && (r.change !== 'none' || r.paid), items: r.change === 'items', cancel: r.cancel, by: 'model', pattChange: !!(patt.kind || patt.change) };
  const diff = ['names', 'paid', 'kind', 'change', 'items', 'cancel'].filter(k => !!out[k] !== !!patt[k] || (k === 'kind' && out.kind !== patt.kind));
  if (diff.length) console.log('[order-change] placed order ' + (po && po.order_id) + ': the model read ' + JSON.stringify(r) + ', the patterns differ on ' + diff.join(', ') + ' — the model decides');
  return out;
}
// The ORIGINAL REQUEST's lines for a compare: the layout parser's (original-compare.js parseRequest); when it reads none, the
// model's reading of that message (fact reader adds). Dec 8, Sean ("Woodford Reserve Bourbon" / "3 × 1L" on the next line):
// the parser read 0 lines and "Your original request vs the current quote:" went out empty, every line "not in your request".
async function originalRequestFor(st) {
  const orig = String((st && st.originalRequest) || '');
  try { if (require('./original-compare.js').parseRequest(orig, (st && st.onHand) || []).length) return orig; } catch (e) {}
  try {
    const f = await require('./fact-reader.js').factsFor(orig, { qa: !!(st && st.qa) });
    const adds = ((f && f.adds) || []).filter(a => a && a.product && Number(a.qty) > 0);
    if (adds.length) { console.log('[original-compare] the layout gave no list lines — the model\'s reading of the original request: ' + adds.map(a => a.qty + ' x ' + a.product).join('; ')); return adds.map(a => '- ' + a.qty + ' x ' + a.product).join('\n'); }
  } catch (e) { console.log('[original-compare] original request not read: ' + e.message); }
  return orig;
}
// The model's yes / no on a reading: true / false / null (no decision).
function readsIntent(chk, ...intents) { return !!(chk && chk.intents.some(i => intents.includes(i))); }
// Rule 11 (DC, Dec 5: "change all of it as I said before"): what a message MEANS is the turn reader's checked reading; the old
// wording pattern runs only with no reading (logged), and every disagreement is logged "the model decides".
async function modelDecides(label, sessionKey, message, test, fallback) {
  const chk = sessionKey ? await readTurn(sessionKey, message) : null;
  let p = false; try { p = !!fallback(); } catch (e) {}
  if (!chk) { if (p) console.log('[' + label + '] no model reading — the wording pattern decides (fallback)'); return p; }
  let m = false; try { m = !!test(chk); } catch (e) {}
  if (m !== p) console.log('[' + label + '] the model read ' + chk.intents.join('+') + ' -> ' + m + ' (the wording pattern: ' + p + ') — the model decides');
  return m;
}
// An email that asks to place the order: the model's reading (rule 11); email-order.js's command words only with no reading.
const isOrderCmd = (sk, msg) => modelDecides('email-order', sk, msg, c => readsIntent(c, 'place_order'), () => require('./email-order.js').isOrderCommand(msg));
const READ_YES = c => readsIntent(c, 'confirm_yes') && !readsIntent(c, 'confirm_no');
const READ_NO = c => readsIntent(c, 'confirm_no') && !readsIntent(c, 'confirm_yes');
function keyOfState(st) { return Object.keys(flowState).find(k => flowState[k] === st) || ''; }
function threadEventDate(sessionKey) {
  const ED = require('./event-date.js');
  const list = threadCustomerEmails(sessionKey);
  // all = every date any customer email states (the guard never "corrects" a printed date the customer wrote somewhere).
  const all = [];
  for (const e of list) for (const d of ED.datesIn(e.text, e.sent)) if (!all.includes(d)) all.push(d);
  for (let k = 0; k < list.length; k++) {
    const d = ED.findEventDateIn(list[k].text, list[k].sent);
    if (d && /\d/.test(d)) return { date: d, emailsBack: k, all };
  }
  return null;
}
async function callRachel({ sessionKey, message, context, format, gbrainContext, addressRule, email, onProposalGenerated, alreadyConfirmed, scripted }) {
  // A message that is only a product list is built IN CODE (order-wording.js listItems -> custom_list; DC, Oct 28: "make
  // this behaviour deterministic"): the model never decides whether or how to build it, and the reply is composed in code
  // from the basket (list-reply.js). Not for email threads (their quote paths), an active event (guests: the LLM sizes it
  // with the event), a checkout / proposal in progress, or an order / proposal call.
  let scriptedToolCall = null;
  // OVER STOCK (Dec 8, DC: "if the user wants to override the quantity but enough inventory is not available, allow the change"):
  // the customer insists on their count after Rachel's in-stock note -> the turn reader's asks.over_stock (rule 11); rachel.js then
  // sends keep_named_qty for THIS message and stock.js keeps the named product's whole count. Every channel's /chat (Slack,
  // WhatsApp, email, the connector's rachel_chat) comes through here.
  try {
    const stK = getState(sessionKey);
    const trK = await readTurn(sessionKey, message);
    // EDIT-ONLY TURN (Dec 11, DC's "Last Minute Request" email: "switch Grey Goose for the vodka and Casamigos for tequila"):
    // the model read basket edits only -> rachel.js refuses a rebuild (custom_list / menu_build) of the basket this turn; the
    // rebuild had added a Modelo line, doubled the Corona (13 -> 26) and cut the champagne 10 -> 8, none of it asked for.
    // The reading's named swaps (add_new with replaces) go to rachel.js too: they are the model's direction of each swap.
    stK.editTurnOnly = !scripted && !!(trK && readsIntent(trK, 'edit_basket', 'pick_option', 'complaint')
      && !readsIntent(trK, 'event_request', 'product_list', 'new_order', 'saved_basket'));
    try { let bK = JSON.parse(stK.lastLineItems || '[]') || []; stK.turnSwaps = (trK && trK.ops || []).filter(o => o.op === 'add_new' && o.replaces > 0 && bK[o.replaces - 1]).map(o => ({ name: o.name, out: bK[o.replaces - 1].name })); } catch (e) { stK.turnSwaps = []; }
    if (trK && trK.asks.over_stock) { stK.keepNamedQtyFor = message; console.log('[stock] the model read an over-stock override — a named product keeps the customer\'s count this turn'); }
    else delete stK.keepNamedQtyFor;
  } catch (e) { console.log('[stock] over-stock reading skipped: ' + e.message); }
  try {
    const stS = getState(sessionKey);
    let named = !onProposalGenerated && !alreadyConfirmed && !/^email-/.test(String(sessionKey || '')) && !(context && context.email_subject)
      && stS.step === 'ready' && stS.zip && !stS.orderStep && !stS.proposalStep && !(stS.eventParams && stS.eventParams.guests) ? OW.listItems(message, { emptyBasket: cartEmpty(stS) }) : null;
    // The MODEL decides whether the message IS only a product list (rule 11); listItems only reads its lines (mechanical).
    if (named) {
      const trB = await readTurn(sessionKey, message);
      const onlyList = trB && trB.intents[0] === 'product_list' && !readsIntent(trB, 'event_request', 'proposal', 'search', 'complaint', 'pick_option');   // "show me the basket first" / "do not order yet" ride along
      if (trB && !onlyList) { console.log('[list-build] NOT built in code — the model read ' + trB.intents.join('+') + ' (the model handles the message)'); named = null; }
      else if (!trB) console.log('[list-build] no model reading — the list patterns decide');
    }
    if (named) {
      const uncounted = named.uncounted || 0;
      scriptedToolCall = { name: 'ShoppingAgent', input: { intent: 'custom_list', zip: stS.zip, email: email || '', named_products: named.slice() } };
      console.log('[list-build] ' + named.length + ' list line(s) built in code (no model decision): ' + named.map(n => n.qty + ' x ' + n.name).join('; ') + (uncounted ? ' — ' + uncounted + ' without a count, 1 each' : ''));
      // Specific bottles with no counts are priced at 1 each — never "how many guests / hours / budget?" nor "how many of
      // each?" (Nov 11, DC: "When I am asking for just specific bottles don't ask for how many guests etc").
      if (uncounted) {
        const noteU = uncounted === named.length ? 'You didn\'t give quantities, so I put 1 of each — tell me any you\'d like more of.'
          : 'Where you didn\'t give a quantity I put 1 — tell me any you\'d like more of.';
        stS.replyNote = ((stS.replyNote ? String(stS.replyNote).trim() + ' ' : '') + noteU).trim();
      }
    }
  } catch (e) { console.log('[list-build] not used (' + e.message + ') — the LLM handles the list'); }
  // "Reduce it to 4 drinks a person" on an event package = the same package rebuilt at that rate, decided in code (Nov 9:
  // the model answered "it's already about 3, no reduction needed" / "did you mean increase?" — it had quoted the target).
  // The model still writes the reply from the result (narrate). A question ("why 6 drinks per person?") is not a change.
  try {
    const stD = getState(sessionKey), epD = stD.eventParams || {}, msgD = String(message || '').trim();
    const mD = !scriptedToolCall && !onProposalGenerated && !alreadyConfirmed && stD.step === 'ready' && stD.zip && !stD.orderStep && !stD.proposalStep && epD.guests && epD.intent === 'menu_build'
      ? msgD.match(/\b(\d+(?:\.\d+)?)\s*(?:drinks?|servings?)\s*(?:a|per|each|for each)\s*(?:person|guest|head|attendee)\b/i) : null;
    const nD = mD ? parseFloat(mD[1]) : 0;
    const changeD = /\b(make|reduce|lower|increase|raise|change|set|bump|cut|drop|scale|only|just|go (?:down|up)|instead)\b/i.test(msgD) && !/^\s*(why|how come|what)\b/i.test(msgD);
    if (nD > 0 && nD <= 12 && changeD) {
      let named = []; try { named = JSON.parse(epD.named_products || '[]'); } catch (e) {}
      const inp = { intent: 'menu_build', zip: stD.zip, email: email || '', guests: epD.guests, drinks_per_person: nD, _paramChange: { drinks_per_person: nD } };
      if (epD.budget) inp.budget = epD.budget;
      if (epD.categories) inp.categories = epD.categories;
      if (named.length) inp.named_products = named;
      scriptedToolCall = { name: 'ShoppingAgent', input: inp, narrate: true };
      console.log('[event-dpp] ' + nD + ' drinks per person asked — the package is rebuilt in code at that rate (guests ' + epD.guests + ', budget ' + (epD.budget || '?') + ')');
    }
  } catch (e) { console.log('[event-dpp] not used (' + e.message + ')'); }
  // "Do you have cheaper rosé?" = a SEARCH of that kind, decided in code, the model narrates (Dec 4, DC's email, 10012: the ask was
  // routed recommend 0.92, the model called no tool and wrote "the Gérard Bertrand at $20.89 is already the cheapest still rosé" —
  // Dark Horse $10.77 and La Vieille Ferme $10.99 were carried). The kind is read from the words after the cheaper word, else the
  // message; with a cart line of that kind the search is under that line's price; product_query lists the cheapest first.
  try {
    const stC = getState(sessionKey), msgC = String(message || '');
    // The MODEL reads whether this is a cheaper ask and of which kind (fact reader "cheaper", rule 11); the code finds the cart line
    // and runs the search.
    const chR = (!scriptedToolCall && stC.step === 'ready' && stC.zip && !stC.orderStep && !stC.proposalStep) ? (((await require('./fact-reader.js').factsFor(msgC, { qa: STAGING.QA_MODE || /^qa-/i.test(String(sessionKey)) }).catch(() => null)) || {}).cheaper || null) : null;
    if (chR && chR.kind && chR.kind !== 'other') {
      const DTc = require('./drink-type.js');
      const kind = DTc.typeOf({ name: chR.kind });
      if (!kind) console.log('[cheaper] the model read a cheaper ' + chR.kind + ' ask — no catalog kind for it, left to the model');
      if (kind && !/^(?:aperitif|fortified)$/.test(kind)) {
        let cart = []; try { cart = JSON.parse(stC.lastLineItems || '[]') || []; } catch (e) {}
        const ofKind = cart.filter(li => DTc.typeOf(li) === kind && parseFloat(li.price) > 0);
        const term = DTc.searchTerm(kind) || kind;
        const isSpirit = /^spirit:/.test(kind);
        const q = { name: term, producer: '', cheapest: true, still: ['rose', 'red', 'white'].includes(kind), category: isSpirit ? 'spirits' : 'wine', limit: 6 };
        const inp = { intent: 'product_query', zip: stC.zip, email: email || '', queries: [q] };
        let ref = null;
        if (ofKind.length) { ref = ofKind.reduce((a, li) => (parseFloat(li.price) < parseFloat(a.price) ? li : a)); inp.max_price = Math.round((parseFloat(ref.price) - 0.01) * 100) / 100; }
        scriptedToolCall = { name: 'ShoppingAgent', input: inp, narrate: true };
        console.log('[cheaper] the model read a cheaper ' + chR.kind + ' ask in "' + msgC.slice(0, 60).replace(/\n/g, ' ') + '" -> a search for ' + term + ' in code, cheapest first' + (ref ? ', under the cart\'s ' + ref.name + ' ($' + Number(ref.price).toFixed(2) + ')' : ' (no cart line of that kind)'));
      }
    }
  } catch (e) { console.log('[cheaper] not used (' + e.message + ')'); }
  if (scripted) scriptedToolCall = scripted;   // decided by the caller ([budget-change])
  events.note({ handled_by: scriptedToolCall ? (scriptedToolCall.narrate ? 'code+llm' : 'code') : 'llm' });   // event log: who wrote this turn's reply
  const messages = sessions[sessionKey] || [];
  let channelNote = getChannelNote(format);
  const stateForEmail = getState(sessionKey);
  // The shopping-agent's basket key for this conversation: an email thread's own (gbrain.js basketKey; DC, Nov 14).
  stateForEmail.basketChannel = /^email-/.test(String(sessionKey || '')) ? (format || 'plain') + '@' + sessionKey : undefined;
  // Several instructions in one message: tell the LLM the checklist, then check the reply (below).
  stateForEmail.currentUserMessage = message;   // read by applyBasketSubstitute's cross-type check (same-turn instructions)
  // Lines code already handled this turn (quote-edit removes) are not the LLM's to do — or to be flagged as undone.
  const doneNames = (stateForEmail.codeDoneThisTurn || []).map(d => String(d).toLowerCase());
  const instrs = require('./instructions.js').splitInstructions(message).filter(l => !(/\b(?:remove|take out|drop|delete)\b/i.test(l) && doneNames.length && doneNames.some(d => /^removed /.test(d))));
  let basketBefore = []; try { basketBefore = JSON.parse(stateForEmail.lastLineItems || '[]'); } catch (e) {}
  if (instrs.length) {
    console.log('[instructions] ' + instrs.length + ' in one message: ' + JSON.stringify(instrs));
    const work = basketBefore.map(it => Object.assign({}, it));
    const done = require('./instructions.js').applyCountInstructions(instrs, work);
    if (done.length) { stateForEmail.lastLineItems = JSON.stringify(work); saveFlowState(); try { saveBasket(email, stateForEmail.lastLineItems, '', format || 'slack').catch(() => {}); } catch (e) {} }
    channelNote += '\n\nThe customer\'s message has ' + instrs.length + ' separate instructions:\n' + instrs.map((x, i) => { const d = done.find(z => z.instr === x); return (i + 1) + '. ' + x + (d ? '  [You just changed this in the basket: ' + d.name + ' from ' + d.from + ' to ' + d.to + '. Tell the customer you updated it from ' + d.from + ' to ' + d.to + ' (never "already set" or "no change needed"); do not change it again]' : ''); }).join('\n') + '\nHandle EVERY one this turn — apply it, or ask the question you need to apply it. Never skip one.';
  }
  if (/^email-/.test(String(sessionKey || ''))) channelNote += '\n\nCHANNEL: EMAIL. Your reply is sent as an email reply in the customer\'s thread, with any proposal PDF attached — never offer to email it.';
  if (EMAIL_THREAD_NOTES.has(String(sessionKey))) channelNote += '\n\n' + EMAIL_THREAD_NOTES.get(String(sessionKey));
  if (stateForEmail.originalRequest) channelNote += '\n\n## THE CUSTOMER\'S ORIGINAL REQUEST (verbatim — the quantities and items they first asked for; use it when they refer to "my original/initial request")\n' + stateForEmail.originalRequest;
  // "my original/initial request": the line-by-line comparison is computed in code (original-compare.js) and given
  // as fact; the LLM explains it and offers the fixes, it does not work it out (Oct 2, DC's Goody thread).
  if (stateForEmail.recheckSearch) {
    channelNote += '\n\n## SEARCH AGAIN NOW\nThe customer asked you to check again for the request below — the catalog changes (products are added and restocked). Call product_query for it again this turn and answer from that new result only. Never say you already searched, never call an earlier result "confirmed", and never guess why a result changed.';
    console.log('[recheck] model told to search again');
    delete stateForEmail.recheckSearch;
  }
  if (stateForEmail.codeDoneThisTurn && stateForEmail.codeDoneThisTurn.length) {
    channelNote += '\n\n## ALREADY DONE IN CODE THIS TURN (the basket already has these; the customer is told above your reply — do not redo, re-offer, re-ask or call a tool for them; answer only the customer\'s other notes)\n' + stateForEmail.codeDoneThisTurn.map(d => '- ' + d).join('\n');
    stateForEmail.codeDoneForCheck = stateForEmail.codeDoneThisTurn.slice();   // the not-done check reads it after the reply (instructions.js)
    delete stateForEmail.codeDoneThisTurn;
  }
  if (stateForEmail.originalRequest && (await modelDecides('original-compare', sessionKey, message, c => c.asks.compare_original, () => /\b(?:original|initial|first|earlier)\s+(?:request|order|list|ask|email)\b|\bwhat i (?:asked|requested)\b|\bmatch(?:es)?\s+(?:my|the)\s+(?:request|list|order)\b/i.test(message)))) {
    try {
      const OC = require('./original-compare.js');
      const cmp = OC.compare(await originalRequestFor(stateForEmail), basketBefore, stateForEmail.onHand || []);
      if (!cmp.rows.length) throw new Error('no lines read from the original request — no comparison given');
      const table = OC.render(cmp);
      console.log('[original-compare] ' + cmp.rows.length + ' requested line(s): ' + cmp.rows.map(r => r.status).join(',') + (cmp.extra.length ? ' | extra: ' + cmp.extra.length : '') + '\n' + table);
      channelNote += '\n\n## ORIGINAL REQUEST vs BASKET (computed in code from the basket — this is the answer; report every SHORT / NOT IN BASKET / extra line exactly as listed, do not re-derive or contradict it)\n' + table;
    } catch (e) { console.log('[original-compare] error: ' + e.message); }
  }
  let prefsAddedNow = null;   // preferences stated this turn: acknowledged in code below if the reply doesn't
  try {
    const CP = require('./customer-prefs.js');
    const clientP = stateForEmail.savedClientName || require('./email-subject.js').clientFromSubject(stateForEmail.emailSubject || (context && context.email_subject) || '') || '';
    const prefs = CP.render({ email: /^email-/.test(String(sessionKey || '')) && EO.isStaff(email) ? '' : email, client: clientP });
    if (prefs) { channelNote += '\n\n' + prefs; console.log('[prefs] ' + (prefs.match(/\n- /g) || []).length + ' preference(s) shown to the LLM'); }
    if (stateForEmail.prefsNote && Date.now() - (stateForEmail.prefsNoteAt || 0) < 5 * 60e3) {   // this turn's only (a code-answered turn leaves it unused)
      channelNote += /^\(forgot/.test(stateForEmail.prefsNote[0]) ? '\n\nThe customer asked you to forget a preference — it is forgotten; confirm that in one short sentence.'
        : '\n\nIn this message the customer stated a lasting preference (' + stateForEmail.prefsNote.map(x => JSON.stringify(x)).join(', ') + '). It is saved for future orders — confirm in one short, warm sentence that you\'ll remember it, and follow it now.';
      if (!/^\(forgot/.test(stateForEmail.prefsNote[0])) prefsAddedNow = stateForEmail.prefsNote;
    }
    delete stateForEmail.prefsNote;
  } catch (e) { console.log('[prefs] not shown (' + e.message + ')'); }
  if (stateForEmail.onHand && stateForEmail.onHand.length) channelNote += '\n\n## ALREADY ON HAND (the customer has these — NEVER add them to the basket or proposal)\n' + stateForEmail.onHand.map(o => '- ' + (o.qty ? o.qty + 'x ' : '') + o.name).join('\n');
  const result = await rachelChat({
    messages: [...messages, { role: 'user', content: message }],
    context,
    rachelPrompt: RACHEL_PROMPT,
    gbrain_context: gbrainContext || '',
    address_rule: addressRule + channelNote,
    channel_format: format,
    onProposalGenerated: onProposalGenerated || null,
    currentLineItems: stateForEmail.lastLineItems || '',
    eventParams: stateForEmail.eventParams || null,
    sessionState: stateForEmail,
    customerMessage: message,
    alreadyConfirmed: alreadyConfirmed || false,
    sendEmailFn: sendEmail,
    lastProposalUrl: stateForEmail.lastProposalUrl || '',
    scriptedToolCall,
    // A placed order leaves the active cart. Real bug: after "Your order has been placed",
    // the basket stayed live — "what's in my cart?" showed the ordered items and "place the
    // order" started checkout for them again (a duplicate order). Fired only on a real
    // place_order success (rachel.js); the items are kept on placedOrder so the customer
    // can reopen the order (see PLACED ORDER below) — they may not have paid yet.
    onOrderPlaced: (result, lineItems) => recordPlacedOrder(sessionKey, email, format, result, lineItems),
    onPackageBuilt: (em, lineItems, fmt, saInput, saResult) => {
      fmt = String(fmt || '').split('@')[0] || fmt;   // an email thread's basket key ("plain@email-...") -> the channel
      // Full-bar note (DC: keep one bottle of each spirit type, but tell the customer when that's
      // more than they need). Appended to this turn's reply in code — not left to the LLM.
      // + the beer-style note (event-prefs.js; "This store has no Oktoberfest beers right now, so I picked German beers instead.")
      // + drinks per person (package-facts.js, DC Oct 21): "This package delivers about N drinks per person for your G
      // guests over H hours (about T drinks total)." — with EVERY package, in code; the model never states its own figure.
      try { const notes = [saResult && saResult.full_bar_note, saResult && saResult.beer_note && String(saResult.beer_note).replace(/\s*Say this in one plain line.*$/, ''), saResult && saResult.mixers_note, saResult && saResult.drinks_statement].filter(Boolean);
        // A second build in the same turn replaces the first one's drinks sentence and never repeats a note (Nov 9: the
        // sentence appeared twice when the model built twice).
        if (notes.length) { const stRN = getState(sessionKey); let prevN = String(stRN.replyNote || '');
          if (saResult && saResult.drinks_statement) prevN = prevN.replace(/This package delivers about \d+ drinks per person for your \d+ guests(?: over [\d.]+ hours?)? \(about \d+ drinks total\)\.\s*/g, '');
          const addN = notes.filter(n => prevN.indexOf(n) < 0);
          stRN.replyNote = ((prevN.trim() ? prevN.trim() + ' ' : '') + addN.join(' ')).trim() || null; }   // after a note set earlier this turn ("Left out, ..."), never over it
        if (saResult && (saResult.drinks_statement || saResult.wine_heading)) {
          const stF = getState(sessionKey);
          stF.eventFacts = { guests: saInput && saInput.guests, hours: saInput && saInput.hours, dpp: saInput && saInput.drinks_per_person, target: saResult.total_drinks,
            statement: saResult.drinks_statement || '', why: saResult.why_drinks_statement || '', wineHeading: saResult.wine_heading || '', key: basketKeyOf(saResult.line_items) };
          stF.factsBuiltTurn = true;
        } } catch (e) {}
      // A proposal asked for with the brief ([proposal] event brief with no package yet): the package is built, so the
      // flow starts now at the client step — the next message is the client name, the date from the brief.
      try { const stPA = getState(sessionKey); if (stPA.proposalAfterBuild && Date.now() - (stPA.proposalAfterBuild.at || 0) < 30 * 60 * 1000) {
        const dPA = stPA.proposalAfterBuild.date; stPA.proposalAfterBuild = null;
        stPA.proposalData = {}; stPA.proposalStep = 'client'; if (dPA) { stPA.savedEventDate = dPA; stPA.eventDateNone = false; }
        stPA.replyTail = 'For the PDF proposal: what is the client or company name?';
        console.log('[proposal] package built — proposal flow started at the client step' + (dPA ? ' (event date ' + dPA + ')' : ''));
      } } catch (e) {}
      // The customer's mixers are already in the package (shopping-agent menu_build, mixers.js; DC Oct 7: fewer back-and-forths):
      // no "would you also like to add mixers...?" question after it — the follow-up is order or proposal.
      try { const li = typeof lineItems === 'string' ? JSON.parse(lineItems || '[]') : (lineItems || []); getState(sessionKey).mixersSettled = !!(li.some(x => x && x.category === 'mixer') || (saResult && saResult.mixers_not_carried)); if (li.some(x => x && x.category === 'mixer')) { getState(sessionKey).mixerAsked = true; console.log('[mixers] package has the customer\'s mixers — no mixers question'); }
        // Mixers named but not carried: the not-carried note already answers the topic (Oct 11 nightly: Coke missed, the question came back).
        else if (saResult && saResult.mixers_not_carried) { getState(sessionKey).mixerAsked = true; getState(sessionKey).mixersNotCarriedTurn = true; console.log('[mixers] customer\'s mixers not carried here (said in the reply) — no mixers question'); } } catch (e) {}
      // The totals of the latest build this turn, so the reply always shows them (see [reply] totals below).
      try { if (saResult && saResult.product_total) { getState(sessionKey).builtTotals = { pt: saResult.product_total, tax: saResult.estimated_tax, svc: saResult.estimated_service, tip: saResult.estimated_tip, del: saResult.delivery_fee, grand: saResult.estimated_grand_total, budget: saInput && saInput.budget, lineItems: saResult.line_items }; } } catch (e) {}
      // A successful build supersedes any prior "unavailable" state. Real bug: two
      // beers were falsely flagged unavailable on one rebuild (stale pendingSubstitutes
      // entries), then restored fine on the NEXT rebuild — but the pending list was
      // never cleared. A later, unrelated bitters swap then fell into the regex merge
      // block, which "replaced Stella Artois" with the bitters and knocked the beer out
      // of the basket ("4x 3x Angostura ... has replaced Stella Artois 24x12 Oz").
      try {
        const stPS = getState(sessionKey);
        if (stPS.pendingSubstitutes && stPS.pendingSubstitutes.length) {
          console.log('[package-built] clearing stale pendingSubstitutes:', JSON.stringify(stPS.pendingSubstitutes));
          stPS.pendingSubstitutes = []; // fresh build supersedes prior unavailable state
        }
      } catch (e) {}
      // Persist the event parameters alongside the basket. Real bug: after a service
      // restart the LLM's conversation memory (sessions[]) was gone, and "budget is now
      // $2,500, everything else is the same" got "I don't have the details from a
      // previous build" — the basket had survived (flowState on disk) but guests/hours/
      // categories had not. Storing them here and injecting them each turn (see
      // ## EVENT PARAMETERS below) lets a single-parameter change rebuild without re-asking.
      try {
        if (saInput && (saInput.guests || saInput.hours || saInput.budget)) {
          const st = getState(sessionKey);
          // MERGE into existing params — never overwrite a known value with null. Real
          // bug: a budget-only rebuild (no guests/hours on the call) succeeded as a tool
          // call, so this fired and REPLACED guests=150/hours=3 with nulls, poisoning
          // the persisted state for every subsequent rebuild.
          const prev = st.eventParams || {};
          const merged = Object.assign({}, prev);
          const isInitial = !prev.guests;                 // first real build: capture everything
          const pc = saInput._paramChange || null;         // explicit customer param change
          // Guests/hours are only ever set from (a) the initial customer-driven build or
          // (b) a field the customer explicitly changed. A reconstructed rebuild — where
          // the LLM re-typed values from memory — never touches them. Real bug: a
          // hallucinated menu_build with guests=50 overwrote the customer's 150 and
          // poisoned every later rebuild.
          if (isInitial) {
            if (saInput.guests) merged.guests = saInput.guests;
            if (saInput.hours) merged.hours = saInput.hours;
            if (saInput.drinks_per_person) merged.drinks_per_person = saInput.drinks_per_person;
            if (saInput.categories) merged.categories = saInput.categories;
            if (saInput.intent) merged.intent = saInput.intent;
            if (saInput.named_products && saInput.named_products.length) merged.named_products = JSON.stringify(saInput.named_products);
          } else if (pc) {
            if (pc.guests) merged.guests = pc.guests;
            if (pc.hours) merged.hours = pc.hours;
            if (pc.drinks_per_person) { merged.drinks_per_person = pc.drinks_per_person; delete merged.hours; }   // [event-dpp]: the rate replaces the duration
          }
          // Budget follows the latest explicit value (initial, or a customer change).
          if (isInitial || (pc && pc.budget)) { if (saInput.budget) merged.budget = saInput.budget; }
          st.eventParams = merged;
          saveFlowState();
        }
      } catch (e) {}
      const state = getState(sessionKey);
      // An EDIT turn's custom_list adds to the basket, never replaces it (basket-merge.js). Real bug (Oct 2, DC's
      // Goody thread): "can we add back some wine? 4 red 4 white" rebuilt the 14-line quote as just the wine.
      if (saInput && saInput.intent === 'custom_list') {
        try {
          let prevB = []; try { prevB = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          const mg = saInput._paramChange ? null : require('./basket-merge.js').mergeEdit(prevB, JSON.parse(lineItems), message);
          if (mg) {
            console.log('[basket-merge] edit turn — this build (' + JSON.parse(lineItems).length + ' line(s)) merged into the ' + prevB.length + '-line basket, not replacing it: ' + JSON.stringify(mg.log));
            lineItems = JSON.stringify(mg.items);
            state.builtTotals = null;   // the build's totals were for its own lines only
          } else if (prevB.length >= 2) console.log('[basket-merge] not an edit turn — the ' + JSON.parse(lineItems).length + '-line build replaces the ' + prevB.length + '-line basket');
        } catch (e) { console.log('[basket-merge] error (build kept as is): ' + e.message); }
      }
      const key = makeCacheKey(em || email, state.zip, state.lastFingerprint);
      packageCache[key] = lineItems;
      state.lastLineItems = lineItems;
      saveFlowState();
      console.log('[package] L1 cached:', key);
      const caps = getCapabilities(fmt || format);
      if (caps.can_add_to_cart) {
        try { saveBasket(em || email, lineItems, '', fmt || format).catch(() => {}); } catch(e) {}
      } else {
        console.log('[package] cart persistence skipped (can_add_to_cart disabled for channel):', fmt || format);
      }
    },
    onUnavailableItems: (unavailableStr, unavailableQty) => {
      try { events.unmatched(String(unavailableStr || '').split(/\s*[,;\n]\s*/).map(x => x.replace(/^[-•*\s]+/, '')).filter(x => x.length > 1)); } catch (e) {}
      // Real bug found tonight: this used to REPLACE the entire pendingSubstitutes
      // list on every call, including calls that had nothing to do with the original
      // substitution search — e.g. the LLM's own follow-up "let me search for gin
      // alternatives" product_query succeeds (unavailable: ""), which was silently
      // WIPING OUT tracking of a still-unresolved item (like DeKuyper Triple Sec)
      // before the customer ever got a chance to confirm their pick for it. Merge/
      // union new unavailable items into the EXISTING list instead of replacing it —
      // an item should only ever be cleared from pendingSubstitutes by the merge step
      // actually resolving it, never as a side effect of a different, unrelated
      // search happening to succeed.
      const state = getState(sessionKey);
      const newItems = (unavailableStr || '')
        .split(',').map(s => s.trim()).filter(Boolean);
      const existing = state.pendingSubstitutes || [];
      const merged = [...existing];
      for (const item of newItems) {
        if (!merged.some(e => e.toLowerCase() === item.toLowerCase())) merged.push(item);
      }
      state.pendingSubstitutes = merged;
      try { const uq = JSON.parse(unavailableQty || '{}') || {}; if (Object.keys(uq).length) { state.unavailableQty = Object.assign({}, state.unavailableQty || {}, uq); console.log('[substitute-tracking] planned qty of unavailable lines: ' + JSON.stringify(uq)); } } catch (e) {}
      saveFlowState();
      if (state.pendingSubstitutes.length > 0) {
        console.log('[substitute-tracking] pending:', state.pendingSubstitutes.join(', '));
      }
    },
    onProductDiscussed: (em, lineItems, fmt, groups) => {
      fmt = String(fmt || '').split('@')[0] || fmt;   // an email thread's basket key ("plain@email-...") -> the channel
      // Options shown next to a basket ("two options for the prosecco, sauv blanc and rose"), kept for a proposal that
      // asks to include them (proposal-options.js). The reply that showed them is added when it is sent.
      try {
        const stO = getState(sessionKey); let bk = []; try { bk = JSON.parse(stO.lastLineItems || '[]'); } catch (e) {}
        if (Array.isArray(groups) && groups.length && bk.length) {
          const want = require('./proposal-options.js').countAsked(message);
          // Searches in the same turn accumulate (F-0022, Oct 7 nightly: the LLM searched prosecco, sauv blanc and rose
          // in three calls and only the rose options reached the PDF). Same label = the newer search.
          const prevO = stO.shownOptions;
          const sameTurn = prevO && prevO.msg === message && Date.now() - (prevO.at || 0) < 120000 && Array.isArray(prevO.groups);
          const merged = sameTurn ? prevO.groups.filter(g => !groups.some(n => n.label === g.label)).concat(groups) : groups;
          if (sameTurn) console.log('[options] same turn — added to the ' + prevO.groups.length + ' group(s) already kept');
          stO.shownOptions = { groups: merged, want, reply: null, at: Date.now(), msg: message };
          console.log('[options] kept for a proposal: ' + merged.map(g => g.label + ' (' + g.products.length + ')').join(', ') + (want ? ' — ' + want + ' asked per item' : ''));
        }
      } catch (e) { console.log('[options] not kept: ' + e.message); }
      // Remember the products just SHOWN (real catalog names, ids, prices), separately from the
      // basket, so a pick from Rachel's list resolves to the product actually offered even when
      // the LLM displayed a tidied name ("Kendall-Jackson Vintner's Reserve Pinot Noir" for the
      // catalog's "Kendall Jackson Pinot Noir Vint Rs"). Searches in the same turn accumulate.
      try {
        const stS = getState(sessionKey); const now = Date.now();
        const prev = (stS.lastShownAt && now - stS.lastShownAt < 120000) ? JSON.parse(stS.lastShownProducts || '[]') : [];
        const add = JSON.parse(lineItems || '[]');
        const seenS = new Set(prev.map(x => x.product_id || x.name));
        stS.lastShownProducts = JSON.stringify(prev.concat(add.filter(x => !seenS.has(x.product_id || x.name))).slice(-60));
        stS.lastShownAt = now;
      } catch (e) {}
      // Separate from onPackageBuilt on purpose — a real, severe bug found tonight:
      // treating EVERY product_query/recommendation result as "the new active order"
      // (the old behavior) meant a narrow "here are 2 gin options to pick from" search
      // during mid-order substitution silently REPLACED the customer's entire ~20-item
      // order with just those 2 options, which then became the actual order sent to
      // place_order — while Rachel's own displayed "here's your updated full order" text
      // (pure LLM narration from conversation memory, no real merge ever happened) looked
      // completely correct to the customer even though the real saved state was wrong.
      //
      // Only allow this to become the active order when there ISN'T already a substantive
      // basket in progress — this is what the original fix was actually meant to handle: a
      // simple "do you have Opus One" -> "yes" -> "place the order" flow starting from
      // nothing. If a real multi-item order already exists, skip the overwrite entirely and
      // leave it alone — safer to require the customer to explicitly resolve a pending
      // substitution than to silently destroy 18 correct items.
      const state = getState(sessionKey);
      let existingCount = 0;
      try { existingCount = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      if (existingCount > 0) {
        console.log('[product-discussed] SKIPPED overwrite — existing basket has', existingCount, 'item(s), narrow search result not saved as active order');
        // ONE product found is still OFFERED (add-confirm): a yes / a quantity adds it in code. Real (F-0095, Oct 28):
        // add-item's lookup failed, the LLM's search found the one Macallan 18 ($428.99) and asked "how many?"; the
        // "1" was only narrated ("1x Macallan ... added") and the basket kept the prosecco alone.
        try {
          const arr1 = JSON.parse(lineItems || '[]'), one1 = arr1[0] || {};
          const p1 = Number(one1.price || one1.unit_price || 0);
          if (arr1.length === 1 && one1.name && p1 > 0) {
            state.pendingAddOffer = { name: one1.name, price: p1, size: one1.size || '', qty: 0, confirm: true, fromSearch: true };
            saveFlowState();
            console.log('[product-discussed] NOT captured — ' + one1.name + ' $' + p1.toFixed(2) + ' (basket has ' + existingCount + ' line(s)): offered, a yes or a quantity adds it (add-confirm)');
          }
        } catch (e) {}
        return;
      }
      // A multi-option pick list is NOT an order. Real bug: "need a KJ Chardonnay and
      // a 12-pack Corona" returned 5 candidates (two KJ sizes, two Corona sizes, Corona
      // Light); all 5 were captured as the basket, the customer's pick of two was only
      // narrated, and the order placed with all five (\$215 instead of ~\$60). Only
      // auto-capture an unambiguous result: at most one candidate per requested item.
      try {
        const arr = JSON.parse(lineItems || '[]');
        const byLabel = {};
        arr.forEach(it => { const k = String(it.label || it.name || '').toLowerCase(); byLabel[k] = (byLabel[k] || 0) + 1; });
        const hasMultiPerRequest = Object.values(byLabel).some(n => n > 1);
        // Stricter: ANY multi-result search is a pick list, never an order. The label-
        // based check missed 3 distinct-name Kim Crawford options (no shared label,
        // not >3), captured all three, and the order shipped with four items.
        if (hasMultiPerRequest || arr.length > 1) {
          console.log('[product-discussed] SKIPPED capture — multi-option pick list (' + arr.length + ' candidates), waiting for the customer to choose');
          return;
        }
      } catch (e) {}
      // A costly bottle the search found is OFFERED, never put in the basket (the add-item rule, CONFIRM_ADD_PRICE).
      // Real (Oct 22 smoke, add-confirm-costly): "I need an opus" scored add_item 0.70 (< 0.8), went to the LLM's search,
      // and this capture put Opus One $1,099.99 in the cart at 1x while Rachel was still asking "magnum or 750?".
      try {
        const one = JSON.parse(lineItems || '[]')[0] || {};
        const pOne = Number(one.price || one.unit_price || 0);
        if (one.name && pOne >= CONFIRM_ADD_PRICE) {
          state.pendingAddOffer = { name: one.name, price: pOne, size: one.size || '', qty: 0, confirm: true };
          saveFlowState();
          console.log('[product-discussed] NOT captured — ' + one.name + ' $' + pOne.toFixed(2) + ' >= $' + CONFIRM_ADD_PRICE + ': offered, a yes or a quantity adds it (add-confirm)');
          return;
        }
      } catch (e) {}
      const key = makeCacheKey(em || email, state.zip, state.lastFingerprint);
      packageCache[key] = lineItems;
      state.lastLineItems = lineItems;
      saveFlowState();
      console.log('[product-discussed] captured as active context (no prior basket):', key);
      events.note({ discussed_capture: true });   // a search result held as context — not a basket change the customer made (cta.js)
    },
    // show_basket: return the AUTHORITATIVE current basket. Real gap found: the LLM had
    // no way to READ state.lastLineItems — "show me the basket" only ever worked when
    // the basket happened to still be in the LLM's recent context. After a swap via
    // confirm_substitute (a state change the LLM doesn't see as line items), its memory
    // went stale and it fell back to order history, telling the customer it "can't
    // display the basket." This is the same authoritative source place_order and
    // generate_proposal now use, formatted like a package summary.
    // update_quantity: set the qty of one or more existing basket items. Real bug: the
    // customer said "reduce the beers to 6 cases total", confirmed "yes" three times,
    // and Rachel just re-asked for confirmation each time — there was no tool to change
    // a quantity (confirm_substitute replaces a product; custom_list rebuilds everything),
    // so she had nothing to call. Accepts a list so a split ("3 Stella + 3 Corona") is
    // one call. Matches items by name substring (case-insensitive); qty 0 removes.
    onUpdateQuantity: (updates) => {
      try {
        const state = getState(sessionKey);
        let items = [];
        try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        if (!items.length) return { success: false, error: 'No active basket' };
        const list = Array.isArray(updates) ? updates : [];
        const applied = [], notFound = [];
        for (const u of list) {
          const want = String((u && u.item) || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
          const qty = parseInt(u && u.qty);
          if (!want || isNaN(qty) || qty < 0) { notFound.push(String((u && u.item) || '?')); continue; }
          // Best match: the item whose name contains the most words of the request.
          const wantWords = want.split(' ').filter(w => w.length > 1);
          let best = -1, bestScore = 0;
          items.forEach((it, i) => {
            const nm = String(it.name || it.label || '').toLowerCase();
            const score = wantWords.filter(w => nm.indexOf(w) >= 0).length;
            if (score > bestScore) { bestScore = score; best = i; }
          });
          if (best < 0 || bestScore === 0) { notFound.push(u.item); continue; }
          const it = items[best];
          const before = it.qty || it.quantity || 1;
          if (qty === 0) { items.splice(best, 1); applied.push(it.name + ': removed'); }
          else { it.qty = qty; it.quantity = qty; applied.push(it.name + ': ' + before + ' -> ' + qty); }
        }
        const newLineItems = JSON.stringify(items);
        const key3 = makeCacheKey(email, state.zip, state.lastFingerprint);
        packageCache[key3] = newLineItems;
        state.lastLineItems = newLineItems;
        saveFlowState();
        console.log('[update-quantity]', JSON.stringify(applied), notFound.length ? '| not found: ' + JSON.stringify(notFound) : '');
        const total = items.reduce((s, li) => s + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
        return { success: true, applied, not_found: notFound, line_items: newLineItems, product_total: total.toFixed(2) };
      } catch (e) { return { success: false, error: e.message }; }
    },
    onShowBasket: () => {
      try {
        const state = getState(sessionKey);
        let items = [];
        try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        // Self-heal duplicates left by earlier sessions: collapse lines sharing a
        // product_id (or normalized name) by summing quantities, and persist.
        {
          const seen = new Map(); const merged = [];
          const nk = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          for (const it of items) {
            const k = it.product_id || ('n:' + nk(it.name));
            if (seen.has(k)) { const ex = seen.get(k); ex.qty = (ex.qty || ex.quantity || 1) + (it.qty || it.quantity || 1); ex.quantity = ex.qty; }
            else { seen.set(k, it); merged.push(it); }
          }
          if (merged.length !== items.length) {
            console.log('[show-basket] collapsed', items.length - merged.length, 'duplicate line(s)');
            items = merged; state.lastLineItems = JSON.stringify(items); saveFlowState();
          }
        }
        if (!items.length) return { success: true, empty: true, line_items: '[]', line_items_display: '', product_total: '0.00' };
        const disp = items.map(li => {
          const qty = li.qty || li.quantity || 1, price = parseFloat(li.price) || 0;
          return qty + 'x ' + String(li.name || li.label || '').replace(/ \*$/, '') + (li.size ? ' \u2014 ' + li.size : '') + ' \u2014 $' + price.toFixed(2) + ' ea = $' + (qty * price).toFixed(2);
        });
        const total = items.reduce((s, li) => s + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
        return { success: true, empty: false, line_items: JSON.stringify(items), line_items_display: disp.join('\n'), product_total: total.toFixed(2), item_count: items.length };
      } catch (e) { return { success: false, error: e.message }; }
    },
    onSubstituteConfirmed: async (originalItem, replacementName, replacementPrice, replacementSize, replacementQty) => applyBasketSubstitute(sessionKey, email, originalItem, replacementName, replacementPrice, replacementSize, replacementQty ? { qty: replacementQty } : undefined)
  });
  sessions[sessionKey] = result.messages;
  const out = scrubDisabledOffers(formatResponse(result.response, format), format);
  let numbered = require('./multipick.js').numberOptionLines(out);
  if (numbered !== out) console.log('[reply] numbered an unnumbered options list (LLM left it bare) so a "3" can pick from it');
  // "A -> B" swaps applied in code (rule 6). Real bug (Oct 1, DC, Slack): "Remy Cointreau -> Cointreau 750 ML" — the LLM
  // searched, replied "✅ Cointreau … replacing the Remy Martin 1738" and never called confirm_substitute; the basket and
  // the proposal PDF kept the Remy Martin. A is a basket line (its product, or what the customer first asked for), B is
  // the ONE product just shown that fits (several sizes -> the LLM's question stands). Every decision is logged.
  try {
    const IN = require('./instructions.js');
    const swaps = IN.arrowSwaps(message);
    if (swaps.length) {
      const stA = getState(sessionKey);
      const shownA = (stA.lastShownAt && Date.now() - stA.lastShownAt < 300000) ? JSON.parse(stA.lastShownProducts || '[]') : [];
      for (const sw of swaps) {
        let itemsA = []; try { itemsA = JSON.parse(stA.lastLineItems || '[]'); } catch (e) {}
        const idx = itemsA.findIndex(it => [it.name, it.label, it.match && it.match.asked].some(n => n && basketLineFor([{ name: n }], sw.from) === 0));
        if (idx < 0) { console.log('[arrow-swap] ' + JSON.stringify(sw.line) + ': no basket line for ' + JSON.stringify(sw.from) + ' — left to the LLM'); continue; }
        const p = IN.uniqueProductFor(sw.to, shownA);
        if (!p) { console.log('[arrow-swap] ' + JSON.stringify(sw.line) + ': ' + JSON.stringify(sw.to) + ' is not ONE of the ' + shownA.length + ' product(s) just shown — left to the LLM (its question stands)'); continue; }
        if ((p.product_id && p.product_id === itemsA[idx].product_id) || p.name === itemsA[idx].name) { console.log('[arrow-swap] ' + JSON.stringify(sw.line) + ': already ' + p.name); continue; }
        const r = await applyBasketSubstitute(sessionKey, email, itemsA[idx].name, p.name, parseFloat(p.price) || 0, p.size || p.sizeStr || '');
        if (r && r.success) { events.action('updated_basket'); console.log('[arrow-swap] APPLIED in code: ' + JSON.stringify(sw.line) + ' -> ' + itemsA[idx].name + ' replaced by ' + p.name + ' (the LLM had not)'); }
        else console.log('[arrow-swap] ' + JSON.stringify(sw.line) + ': substitute FAILED (' + ((r && r.error) || '?') + ') — left to the LLM');
      }
    }
  } catch (e) { console.log('[arrow-swap] error (reply unchanged): ' + e.message); }
  if (instrs.length) {
    let basketAfter = []; try { basketAfter = JSON.parse(getState(sessionKey).lastLineItems || '[]'); } catch (e) {}
    let missed = require('./instructions.js').unaddressed(instrs, numbered, basketBefore, basketAfter);
    // done IN CODE before the model ran (edit reader "removed Josh Cellars Chardonnay"): not "I haven't done this one yet" (Nov 25)
    { const stCD = getState(sessionKey), cd = (stCD.codeDoneForCheck || []).map(x => String(x).toLowerCase()); delete stCD.codeDoneForCheck;
      if (cd.length && missed.length) {
        const KW = require('./instructions.js').keywords;
        const before0 = missed.length;
        const namesCD = basketAfter.map(it => String(it.name || '').toLowerCase()).join(' | ');
        missed = missed.filter(x => { const kw = KW(x).filter(w => !/^(remove|add|from|proposal|order|basket|bottles?|the)$/.test(w)); return !(kw.length && cd.some(d => kw.filter(w => d.includes(w)).length >= Math.min(2, kw.length) || kw.some(w => w.length >= 5 && d.includes(w) && namesCD.includes(w)))); });
        if (missed.length < before0) console.log('[instructions] ' + (before0 - missed.length) + ' line(s) were done in code this turn — not listed as not done');
      } }
    // Logged only — never shown to the customer (Dec 8, DC on Slack: "I haven't done this one yet: • POC: Kaitlyn Reno ...
    // Want me to go ahead?" was "very confusing"; "it doesn't have to tell the user what it hasn't worked on"). The word-overlap
    // test flagged contact lines, headcounts, budgets and headings as tasks for months. The line is in the log for review.
    if (missed.length) console.log('[instructions] UNADDRESSED by the reply (logged only, not shown): ' + JSON.stringify(missed));
    else console.log('[instructions] all ' + instrs.length + ' handled');
  }
  // A preference stated this turn is always acknowledged (staging Oct 3: told to, the LLM skipped it).
  if (prefsAddedNow && typeof numbered === 'string' && !/\bremember|\bnoted\b|\bgoing forward\b|\bfrom now on\b/i.test(numbered)) {
    numbered = 'Noted — I\'ll remember that for your future orders: ' + prefsAddedNow.map(x => '"' + x.replace(/[.!]+$/, '') + '"').join(', ') + '.\n\n' + numbered;
    console.log('[prefs] acknowledged in code (the reply did not)');
  }
  return numbered;
}

// ── POST /chat ─────────────────────────────────────────────────────────────
const REQUEST_REPLIES = new Map();   // session|request_id -> { at, payload, done } (idempotent retries; see /chat)
app.post('/chat', async (req, res) => {
  // `let`, not `const`: the proposal flow re-dispatches into the date handler by
  // reassigning `message = state.savedEventDate` when client+date are already saved.
  // As a const this threw "Assignment to constant variable" at runtime — a TypeError
  // that node --check cannot catch — on exactly the path where both were remembered.
  let { message, context, gbrain_context, session_id, format = 'markdown', skip_gbrain = false, images = null } = req.body;
  let askAtConfirmTurn = false;   // this turn is a question asked at the order confirm step (no replacement summary added under it)
  let freshTurn = false;   // the fresh-start note is on this reply (freshStartNote): the message is not held
  // The fresh-start note's text: added to the reply INSIDE the events / transcript wrappers, so transcripts.jsonl and the
  // nightly review see what the customer saw (Nov 10: the note reached DC at 18:06 but the transcript row lacked it).
  let freshPrefix = '';
  // A caller that sends no context object (Oct 5, F-0017: a hand-run curl) crashed the turn at context.saved_zip = ...
  // and the customer got "I hit a snag". Every channel sends one; a missing one is now an empty one.
  if (!context || typeof context !== 'object') { if (context !== undefined) console.log('[chat] context was not an object — treated as empty'); context = {}; }
  // Slack phone / email links (<tel:9142625520|914-262-5520>, <mailto:x@y.com|x@y.com>) unwrapped to the text the customer typed,
  // before any reader sees the message (Dec 8, DC on Slack: every reading of "Phone: 914-262-5520" failed the quote check —
  // "reading NOT used — quote not in the message" — so the contact block was never read). Mechanical parsing (rule 11).
  if (typeof message === 'string' && /<(?:tel|mailto):[^|>]*\|[^>]*>/i.test(message)) {
    message = message.replace(/<tel:[^|>]*\|([^>]*)>/gi, '$1').replace(/<mailto:[^|>]*\|([^>]*)>/gi, '$1');
    console.log('[chat] Slack phone / email links unwrapped');
  }
  // Photos / scans of an order (from WhatsApp media or Slack file uploads): transcribe
  // with vision, show the customer what was read, and run the list through the normal
  // pipeline (age/address gating and the custom_list build all apply unchanged).
  // QA DRY-RUN: a session id starting with 'qa-' (or qa:true) never places real orders
  // or sends real email — place_order and SendEmail simulate success. Everything else
  // (search, builds, proposals) runs for real so tests exercise the actual catalog.
  const isQA = STAGING.QA_MODE || !!(req.body.qa) || /^qa-/i.test(String(session_id || '')) || /^(qa-[^@]*|rachel_qa)@getbevvi\.com$/i.test(String((context && context.user_email) || ''));   // QA identities are dry-run on EVERY channel
  // IDEMPOTENT RETRY: a caller's request_id (email: the Gmail message id) runs ONCE per session. Real bug
  // (Sep 29): Sean's email timed out on the agent's side while Rachel finished; the retry fed the same email
  // into the session again and Rachel replied to it as edits ("couldn't find 1x Oyster Bay"). A repeat gets
  // the first run's reply — waiting for it if it's still running.
  // TRANSCRIPT for replies sent before the EVENT LOG wrapper below is installed (email "which proposal?", the feedback
  // thank-you, a photo with no list): the event wrapper marks the turn transcribed; anything else is written here (Oct 7).
  {
    const trMsg = message, _jT = res.json.bind(res);
    res.json = (payload) => {
      try {
        const c = events.ctx();
        // A reset (Slack "reset" / "start over" / "clear" sends __greeting__) is written as its own row: without it the nightly
        // reviewer saw a basket, then "yes" -> the age question's new-order menu, and filed "a bare yes wipes the basket" three
        // times (F-0380 / F-0399 / F-0404, Dec 4 — each was DC's reset, then "yes" to the age question).
        if (!(c && c.transcribed) && trMsg === '__greeting__') {
          require('./transcripts.js').write({ session: session_id, channel: events.channelOf(format, context), customer: String((context && context.user_email) || '').toLowerCase(), qa: isQA,
            message: '[the customer reset the conversation (reset / start over / clear)]', reply: payload && (payload.text || payload.response), action: 'reset' });
          if (c) c.transcribed = true;
        } else if (!(c && c.transcribed) && trMsg && !/^__/.test(String(trMsg))) {
          require('./transcripts.js').write({ session: session_id, channel: events.channelOf(format, context), customer: String((context && context.user_email) || '').toLowerCase(), qa: isQA,
            message: trMsg, reply: payload && (payload.text || payload.response), action: 'early_reply' });
          if (c) c.transcribed = true;
        }
      } catch (e) {}
      return _jT(payload);
    };
  }
  const reqId = req.body.request_id ? String(session_id || '') + '|' + String(req.body.request_id) : '';
  if (reqId) {
    const prev = REQUEST_REPLIES.get(reqId);
    if (prev) {
      console.log('[request] repeat of ' + reqId + ' — ' + (prev.payload ? 'returning the stored reply' : 'waiting for the first run') + ', not running it again');
      // The first run may have crashed without replying: wait at most 4 min, then run it fresh (logged).
      const payload = prev.payload || await Promise.race([prev.done, new Promise(r => setTimeout(() => r(null), 240e3))]);
      if (payload) return res.json(payload);
      console.log('[request] first run of ' + reqId + ' never replied — running it again');
      REQUEST_REPLIES.delete(reqId);
    }
    let resolveDone; const entry = { at: Date.now(), payload: null, done: new Promise(r => { resolveDone = r; }) };
    REQUEST_REPLIES.set(reqId, entry);
    for (const [k, v] of REQUEST_REPLIES) if (Date.now() - v.at > 6 * 3600e3) REQUEST_REPLIES.delete(k);
    const _jR = res.json.bind(res);
    res.json = (payload) => { entry.payload = payload; resolveDone(payload); return _jR(payload); };
  }
  if (!message && !(Array.isArray(images) && images.length) && !(Array.isArray(req.body.files) && req.body.files.length)) return res.status(400).json({ error: 'message required' });

  // EMAIL: act on the new text (+ a forwarded message), never the quoted history below it (email-body.js).
  // Real case (Sep 29, Gen II Fund): a forwarded edit request also carried the customer's ORIGINAL order list.
  if (/^email-/.test(String(session_id || '')) || (context && context.email_subject)) {
    const rawEmail = String(message || '');
    const eb = require('./email-body.js').latest(message);
    if (eb.trimmed) { console.log('[email-body] ' + (eb.rachelForward ? 'a forwarded copy of Rachel\'s own email cut, ' : '') + (eb.forwarded ? 'forwarded message kept, ' : '') + 'quoted history cut: ' + String(message).length + ' -> ' + eb.text.length + ' chars'); message = eb.text; }
    const sig = require('./email-body.js').stripSignature(message, context && context.user_name);
    if (sig.cut) { console.log('[email-body] signature cut: ' + JSON.stringify(sig.cut.slice(0, 80))); message = sig.text; }
    // The WHOLE thread rides on every LLM turn as context (email-body.js threadNote; DC, Nov 14). The email agent sends the
    // conversation's earlier emails (context.thread_history, every Gmail thread mapped to this session); this email is added
    // last with what it quotes / forwards. A call without thread_history (the agent's follow-up call) keeps this email's.
    try {
      const hist = context && Array.isArray(context.thread_history) ? context.thread_history : null;
      const cur = { from: (context && (context.user_name ? context.user_name + ' <' + (context.user_email || '') + '>' : context.user_email)) || 'customer', body: rawEmail, current: true };
      if (hist || !EMAIL_THREAD_EMAILS.has(String(session_id))) EMAIL_THREAD_EMAILS.set(String(session_id), require('./email-body.js').customerEmails([].concat(hist || [], [cur])));
      else {   // no history sent (the agent's follow-up call, QA): this email goes on top of the copy we have
        const prevE = EMAIL_THREAD_EMAILS.get(String(session_id)).map(e => Object.assign({}, e, { current: false }));
        const curE = require('./email-body.js').customerEmails([{ from: cur.from, body: rawEmail, current: true }]);
        EMAIL_THREAD_EMAILS.set(String(session_id), curE.concat(prevE.filter(e => !curE.some(c => c.text === e.text))));
      }
      // THREAD FACTS (thread-facts.js; DC, Nov 14): gathered from the whole thread, then (1) pre-filled into whatever this
      // conversation hasn't set yet — never over a value set in the conversation; (2) shown to the model (threadNote below);
      // (3) every reply checked: a question the thread already answers is logged + recorded for the nightly fixer.
      try {
        const TF = require('./thread-facts.js');
        await confirmDates((EMAIL_THREAD_EMAILS.get(String(session_id)) || []).map(e => e.text), isQA);
        const facts = TF.gather(EMAIL_THREAD_EMAILS.get(String(session_id)), { subject: context && context.email_subject, senderName: context && context.user_name, senderEmail: context && context.user_email, modelClient: ((getState(String(session_id)).eventMemo || {}).client) || '' });
        EMAIL_THREAD_FACTS.set(String(session_id), facts);
        const ks = Object.keys(facts);
        if (ks.length) console.log('[thread-facts] ' + ks.map(k => k + (k === 'items' ? ' (' + facts.items.count + ')' : '') + ' [' + facts[k].from + ']').join(', '));
        const stF = getState(String(session_id)), filled = [];
        // Filled when empty — or when it still holds the value WE filled and a newer email says otherwise ("Client is: X"
        // after a subject guess). A value the conversation set (an answer, an edit) is never overwritten.
        const tp = stF.threadPrefill || (stF.threadPrefill = {});
        if (facts.eventDate && !stF.eventDateNone && (!stF.savedEventDate || (stF.savedEventDate === tp.date && tp.date !== facts.eventDate.value))) { stF.savedEventDate = tp.date = facts.eventDate.value; filled.push('event date ' + JSON.stringify(facts.eventDate.value)); }
        if (facts.client && (!stF.savedClientName || (stF.savedClientName === tp.client && tp.client !== facts.client.value))) { stF.savedClientName = tp.client = facts.client.value; filled.push('client ' + JSON.stringify(facts.client.value)); }
        if (facts.bottlePrice && !stF.bottlePrice) { try { stF.bottlePrice = Object.assign(JSON.parse(facts.bottlePrice.value), { at: Date.now() }); filled.push('bottle price ' + facts.bottlePrice.value); } catch (e) {} }
        if (filled.length) { console.log('[thread-facts] pre-filled from the thread: ' + filled.join('; ')); saveFlowState(); }
        const _jTF = res.json.bind(res);
        res.json = (payload) => {
          try {
            const txt = payload && (payload.text || payload.response);
            const known = typeof txt === 'string' ? TF.askedKnown(txt, EMAIL_THREAD_FACTS.get(String(session_id)) || {}) : [];
            if (known.length) {
              console.log('[thread-facts] ASKED for ' + known.map(k => k.field + ' (the thread gives ' + JSON.stringify(k.value) + ', ' + k.from + ')').join('; ') + ' — a gap in the code, recorded');
              try { fs.appendFileSync(dataDir.file('self-corrections.jsonl'), JSON.stringify({ ts: new Date().toISOString(), kind: 'asked_known', session: String(session_id), channel: 'email', customer: (context && context.user_email) || '', qa: !!isQA, customer_said: String(rawEmail).slice(0, 600), reply: String(txt).slice(0, 400), issues: known.map(k => ({ field: k.field, expected: k.value, why: 'the email thread gives it (' + k.from + ')' })), corrected: [] }) + '\n'); } catch (e) {}
            }
          } catch (e) {}
          return _jTF(payload);
        };
      } catch (e) { console.log('[thread-facts] not gathered: ' + e.message); }
      // A NEW email conversation (empty cart) whose only order list is in the history the forwarded email QUOTES: those lines
      // are the request. Real (Nov 14, HI USA NYC Hostel): DC forwarded Esthefany's "I forgot to mention ... delivery date is
      // Thursday, November 19th" reply; her order (Sauvignon Blanc 10 / Pinot Noir 6 / Prosecco 5) and address were quoted
      // under it, cut, and Rachel asked for the address, then "How many bottles?". Never with a cart: an edit email that
      // re-quotes an old list (Sep 29, Gen II Fund) must not re-add it.
      try {
        const stQ = getState(String(session_id));
        let cartQ = []; try { cartQ = JSON.parse(stQ.lastLineItems || '[]'); } catch (e) {}
        const cutCount = l => /^\s*(?:[-•*·]\s+\S|\d{1,4}\s*(?:x|×)\s*\S)|\S.*\s[–—-]\s*\d{1,4}\s*(?:x\s*)?(?:bottles?|btls?|cans?|cases?|packs?)\b/i.test(l);
        // ...and only a NEW conversation: a reply in a thread whose request Rachel already has (state.originalRequest, a held
        // mix question / event) re-quotes Rachel's own email — Dec 3, DC's "2 hours" reply got "Order (from the email quoted
        // below): • < • Menu Items: ..." (her "I haven't done these yet" bullets) and the mix question was asked again.
        const ongoingQ = !!(stQ.originalRequest || stQ.pendingMenu || stQ.pendingCocktails || (stQ.eventParams && (stQ.eventParams.guests || stQ.eventParams.serving_mix)));
        if (ongoingQ && !cartQ.length && message !== rawEmail) console.log('[email-body] quoted order NOT added — the conversation already has its request');
        if (!ongoingQ && !cartQ.length && message !== rawEmail && String(message).split('\n').filter(cutCount).length < 2) {
          const quoted = rawEmail.replace(/\r/g, '').split('\n').map(l => l.replace(/^\s*(?:>\s?)+/, '')).filter(l => cutCount(l) && String(message).indexOf(l.trim()) < 0).map(l => l.trim()).slice(0, 60);
          if (quoted.length >= 2) {
            message = String(message).trim() + '\n\nOrder (from the email quoted below):\n' + quoted.map(l => /^[-•*·]\s/.test(l) ? l : '- ' + l).join('\n');
            console.log('[email-body] new conversation, empty cart — the order list in the quoted email is the request (' + quoted.length + ' line(s)): ' + JSON.stringify(quoted.slice(0, 4)));
          }
        }
      } catch (e) { console.log('[email-body] quoted order not checked: ' + e.message); }
      if (hist || !EMAIL_THREAD_NOTES.has(String(session_id))) {
        const tn = require('./email-body.js').threadNote([].concat(hist || [], [cur]), { currentText: message });
        { const fn = require('./thread-facts.js').note(EMAIL_THREAD_FACTS.get(String(session_id)) || {}); if (fn) tn.note = (tn.note ? tn.note + '\n\n' : '') + fn; }
        if (tn.note) { EMAIL_THREAD_NOTES.set(String(session_id), tn.note); console.log('[email-thread] ' + tn.count + ' email(s) in the notes (' + tn.chars + ' chars' + (tn.omitted ? ', ' + tn.omitted + ' in between left out for length' : '') + ')'); }
        else EMAIL_THREAD_NOTES.delete(String(session_id));
      }
    } catch (e) { console.log('[email-thread] not built (' + e.message + ')'); }
  }

  // ── ORDER FILES (order-file.js; DC, Oct 22) ── an order list sent as a file: photos / PDFs (Claude reads them, as
  // before), CSV / Excel attachments and Google Sheets links (read in code). Every channel: email attachments, Slack
  // files, WhatsApp media, a Sheets link in any message (the connector's rachel_chat too). Runs after the email cut so
  // the appended list is never taken for quoted history or a signature. The list becomes ordinary "<qty> x <product>"
  // lines: the email quote / order, custom_list and original-compare paths take it unchanged.
  let imagePrefix = '';
  {
    const OF = require('./order-file.js');
    const atts = [].concat(Array.isArray(images) ? images : [], Array.isArray(req.body.files) ? req.body.files : []).filter(f => f && f.data);
    const links = OF.sheetLinksIn(message);
    if (atts.length || links.length) {
      const isEmailF = /^email-/.test(String(session_id || '')) || !!(context && context.email_subject);
      const caption = String(message || '').trim();
      const lines = [], read = [], unreadable = [], visual = [], oddRows = [];
      let sheetShareFailed = false;
      const fromRows = (rows, label) => {
        const r = OF.rowsToList(rows);
        console.log('[order-file] ' + label + ': ' + rows.length + ' row(s) -> ' + r.lines.length + ' line(s)' + (r.header ? '' : ' (no header row)')
          + (r.skipped.length ? ' | skipped: ' + JSON.stringify(r.skipped.slice(0, 12).map(x => x.why + ': ' + x.row.slice(0, 60))) : ''));
        oddRows.push(...r.skipped.filter(x => /not a number|whole count/.test(x.why)).map(x => x.row));
        if (r.lines.length) { lines.push(...r.lines); read.push(label); }
        return r.lines.length;
      };
      for (const f of atts.slice(0, 6)) {
        const k = OF.kindOf(f), label = f.name || (k === 'image' ? 'your photo' : 'your ' + (k || 'file'));
        try {
          if (k === 'csv') fromRows(OF.parseCsv(Buffer.from(f.data, 'base64').toString('utf8')), label);
          else if (k === 'xlsx') fromRows(OF.parseXlsx(Buffer.from(f.data, 'base64')), label);
          else if (k === 'pdf' || k === 'image') visual.push(f);
          else { unreadable.push(label); console.log('[order-file] ' + label + ' (' + (f.media_type || '?') + ') — not a file type Rachel reads, ignored'); }
        } catch (e) { unreadable.push(label); console.log('[order-file] ' + label + ' could not be read: ' + e.message); }
      }
      for (const l of links.slice(0, 3)) {
        const g = await OF.fetchSheetCsv(l);
        if (!g.ok) { sheetShareFailed = true; console.log('[order-file] Google Sheet ' + l.id.slice(0, 12) + '… NOT read — ' + g.why); continue; }
        console.log('[order-file] Google Sheet ' + l.id.slice(0, 12) + '… read (' + g.via + ')');
        fromRows(OF.parseCsv(g.csv), 'your Google Sheet');
      }
      if (visual.length) {
        const t = await transcribeOrderImages(visual, caption);
        console.log('[vision] is_order=' + t.is_order + ' lines=' + (t.list ? t.list.split('\n').length : 0) + ' | ' + t.note);
        if (t.is_order) {
          lines.push(...t.list.split('\n').map(x => x.trim()).filter(Boolean));
          // The client / event date printed on the file (a Bevvi proposal) are kept for the proposal (Nov 25, DC on Slack: "Compass
          // Group → you should have read it from the pdf", "December 17, 2026 → this was also in the pdf"). Never over a value the
          // conversation set.
          try {
            const skV = session_id || `${context?.account_id || 'anon'}-${context?.kitchen_location || 'noloc'}`;
            const stV = flowState[skV] = flowState[skV] || {};
            t.client = String(t.client || '').replace(/^[\s*•·_~`:\-–—]+|[\s*_~`]+$/g, '').trim();   // the Nov 19 PDF itself printed "* Compass Group"
            if (t.client && !stV.savedClientName && !/bevvi/i.test(t.client)) { stV.savedClientName = t.client; console.log('[order-file] client read from the file: ' + JSON.stringify(t.client)); }
            const nV = t.event_date ? require('./event-date.js').normalizeEventDate(t.event_date) : null;
            const dV = nV && nV.date ? nV.text : '';
            if (dV && !stV.savedEventDate) { stV.savedEventDate = dV; stV.eventDateNone = false; console.log('[order-file] event date read from the file: ' + JSON.stringify(dV)); }
          } catch (e) { console.log('[order-file] client/date from the file not kept: ' + e.message); }
          read.push(...visual.map(f => f.name || (OF.kindOf(f) === 'pdf' ? 'your PDF' : 'your photo')));
        } else console.log('[order-file] ' + visual.length + ' PDF/photo(s) with no drinks list: ' + t.note);
      }
      const textLeft = caption.replace(/https?:\/\/docs\.google\.com\/spreadsheets\/\S+/gi, '').trim();
      if (!lines.length) {
        if (sheetShareFailed) { console.log('[order-file] the Google Sheet is the list and it is not shared — asked to share it'); return res.json({ text: OF.SHARE_ASK, response: OF.SHARE_ASK }); }
        // An email's logo / a signature image / an unrelated PDF next to a typed request: the text is handled as usual.
        if (textLeft.length > 15 && !/^(here|this is|attached|see attached|my order|order|list|photo|image|pdf|file)\b[^\n]{0,30}$/i.test(textLeft)) {
          console.log('[order-file] no list in the file(s) — the message text is handled as usual');
        } else {
          const rNI = visual.length && visual.every(f => OF.kindOf(f) === 'image')
            ? "I looked at the photo but didn't see a drinks list to order from. Send a photo of a written or printed list and I'll build it, or just type what you'd like."
            : "I opened " + (unreadable.concat(visual.map(f => f.name || 'the file'))[0] || 'the file') + " but couldn't find a drinks list in it. I can read PDFs, Excel (.xlsx) and CSV files and Google Sheets — a column with the product and one with the quantity works best. Or just type what you'd like.";
          return res.json({ text: rNI, response: rNI });
        }
      } else {
        const rest = textLeft && !/^(here|this is|attached|see attached|my order|order|list|photo|image|pdf|file)\b[^\n]{0,30}$/i.test(textLeft) ? textLeft : '';
        // Email: the typed request first (address, date, "place the order"), then the list. Elsewhere the list leads, as before.
        // A file + typed CHANGES to it ("take this one.. but make the following changes: remove X / add 25 Y / 50 -> 30"): the
        // file's list is built first, exactly as printed, and the typed changes then run as their own turn on that basket — the
        // edit reader / quote edits / the model's edit tools, as for any change (Nov 25, DC on Slack, Compass Group: list + changes
        // in one message kept both Josh Cellars wines and the 50 Prosecco). Every /chat channel; not an email order command
        // (that one has its own follow-up below).
        const FILE_EDITS = /\b(?:remove|take (?:out|off)|drop|delete|add|reduce|increase|decrease|lower|raise|change|changes|swap|switch|replace|instead|make (?:it|that|the)|from \d+ to \d+|already have)\b/i;
        // the model reads whether the typed text asks for changes / to place the order (rule 11); the patterns only with no reading
        const fileFollow = rest && !req.body.file_followup_of && (await MF.flag('file follow-up changes', rest, x => !!(x.item_changes || (x.adds || []).length || (x.on_hand || []).length || (x.unit_corrections || []).length) && !x.place_order,
          () => FILE_EDITS.test(rest) && !/\b(?:place|create|submit)\s+(?:the\s+|an?\s+|my\s+)?order\b|\bpayment link\b/i.test(rest), { qa: isQA }));
        if (fileFollow) {
          const skF = session_id || `${context?.account_id || 'anon'}-${context?.kitchen_location || 'noloc'}`;   // = sessionKey (defined below)
          message = lines.join('\n');
          // a minimum bottle size typed with the file ("only 750 mL or above for wines") holds for the file's list too
          try { const mbF = await MF.minBottleMl(rest, { qa: isQA }); if (mbF) { flowState[skF] = flowState[skF] || {}; flowState[skF].minBottleMl = mbF; console.log('[bottle-size] ' + mbF + ' mL or larger kept for the conversation (typed with the file)'); } } catch (e) {}
          console.log('[order-file] the message also asks for changes — the file\'s ' + lines.length + ' line(s) are built first, then the changes run as their own turn: ' + JSON.stringify(rest.slice(0, 100)));
          const _jFF = res.json.bind(res);
          res.json = async (payload) => {
            try {
              const stFF = flowState[skF] || {}; let nFF = 0; try { nFF = JSON.parse(stFF.lastLineItems || '[]').length; } catch (e) {}
              if (!payload || typeof payload.text !== 'string' || !nFF) { console.log('[order-file] the file\'s list was not built (' + nFF + ' lines) — the changes are not run'); return _jFF(payload); }
              const body2 = Object.assign({}, req.body, { message: rest, images: null, files: null, request_id: undefined, file_followup_of: String(req.body.request_id || Date.now()) });
              const r2 = await fetch('http://127.0.0.1:' + PORT + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body2) });
              const p2 = await r2.json();
              const t2 = p2 && (p2.text || p2.response);
              if (!t2) { console.log('[order-file] the changes turn gave no reply — the list reply stands'); return _jFF(payload); }
              console.log('[order-file] the changes ran on the file\'s list (' + nFF + ' lines)');
              const head = String(payload.text).replace(/\n+(?:Want me to|Would you like|Anything else|Shall I)[^\n]*\??\s*$/i, '').trim();
              const merged = Object.assign({}, p2, { text: head + '\n\n— Now your changes —\n\n' + t2, response: head + '\n\n— Now your changes —\n\n' + t2 });
              return _jFF(merged);
            } catch (e) { console.log('[order-file] the changes turn failed: ' + e.message + ' — the list reply stands'); return _jFF(payload); }
          };
        } else
        message = isEmailF ? (rest ? rest + '\n\n' : '') + lines.join('\n') : lines.join('\n') + (rest ? '\n' + rest : '');
        const names = [...new Set(read)];
        const photoOnly = read.length === visual.length && visual.every(f => OF.kindOf(f) === 'image');   // Slack/WhatsApp photos keep their old reply
        imagePrefix = photoOnly && !isEmailF
          ? 'From your photo I read:\n' + lines.join('\n') + '\n\n(Tell me if anything\'s off.)\n\n'
          : 'I read ' + lines.length + ' item' + (lines.length === 1 ? '' : 's') + ' from ' + names.join(', ') + '.'
            + (oddRows.length ? ' I left out ' + oddRows.length + ' row' + (oddRows.length === 1 ? '' : 's') + ' I couldn\'t read a quantity from: ' + oddRows.slice(0, 5).map(r => '"' + r.slice(0, 50) + '"').join(', ') + '.' : '')
            + (sheetShareFailed ? ' (I couldn\'t open the Google Sheet — it isn\'t shared with me.)' : '')
            + (unreadable.length ? ' (I couldn\'t read ' + unreadable.join(', ') + '.)' : '') + '\n\n';
        console.log('[order-file] ' + lines.length + ' line(s) from ' + JSON.stringify(names) + ' -> the request' + (rest ? ' (with the message text)' : ''));
      }
    }
  }
  if (imagePrefix) { const _j0 = res.json.bind(res); res.json = (payload) => { try { if (payload && typeof payload.text === 'string') { payload.text = imagePrefix + payload.text; payload.response = imagePrefix + (payload.response || ''); } } catch (e) {} return _j0(payload); }; }
  if (!message) return res.status(400).json({ error: 'message required' });

  if (context && context.kitchen_location && KITCHEN_TO_CLIENT[context.kitchen_location]) {
    context.client_id = KITCHEN_TO_CLIENT[context.kitchen_location];
  }

  console.log(`[rachel] format: ${format} session: ${session_id}`);
  console.log(`[rachel] context:`, JSON.stringify({ kitchen_location: context?.kitchen_location, client_id: context?.client_id, user_email: context?.user_email }));

  const sessionKey = session_id || `${context?.account_id || 'anon'}-${context?.kitchen_location || 'noloc'}`;
  // Every reader of this message reads it as the answer to Rachel's last message (fact-reader.js setContext; rule 11)
  try { if (message && !/^__/.test(String(message))) require('./fact-reader.js').setContext(message, String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '')); } catch (e) {}
  const _originalJson = res.json.bind(res);
  res.json = (body) => {
    try {
      const outText = body && (body.text || body.response);
      if (outText && sessionKey) {
        if (!lastRepliesBySession[sessionKey]) lastRepliesBySession[sessionKey] = [];
        lastRepliesBySession[sessionKey].push(outText);
        if (lastRepliesBySession[sessionKey].length > 6) lastRepliesBySession[sessionKey].shift();
        const stR = flowState[sessionKey];
        if (stR && stR.shownOptions && stR.shownOptions.reply == null) stR.shownOptions.reply = outText;   // what the customer saw
      }
      scheduleChatSessionsSave();   // the history is complete by now (recordTurn wraps outside this)
    } catch (e) {}
    return _originalJson(body);
  };
  if (!sessions[sessionKey]) sessions[sessionKey] = [];

  const email = context?.user_email || '';
  const isD2C = !context?.kitchen_location;
  // Email sessions remember who wrote and the subject, so a later NEW thread (a forward) can be linked back
  // to this quote (/internal/email-link, email-link.js).
  if (/^email-/.test(String(sessionKey)) || (context && context.email_subject)) {
    const stE = getState(sessionKey);
    if (email) stE.userEmail = String(email).toLowerCase();
    if (context && context.email_subject && !stE.emailSubject) stE.emailSubject = String(context.email_subject);   // the FIRST subject names the client; a forward's ("Fwd: ... - Drinks order") doesn't
    // Every proposal PDF this session sent — a forward or attachment of any of them links a new thread back here.
    const _jP = res.json.bind(res);
    res.json = (payload) => {
      try {
        const stP = flowState[sessionKey], pdf = stP && stP.lastProposalUrl ? String(stP.lastProposalUrl).split('/').pop() : '';
        if (pdf && !(stP.proposalPdfs || []).includes(pdf)) { stP.proposalPdfs = (stP.proposalPdfs || []).concat(pdf).slice(-20); saveFlowState(); }
      } catch (e) {}
      return _jP(payload);
    };
  }
  // PENDING LINK (email-link.js): a new email thread asked to change "the proposal" and this sender has several.
  // The first turn asks which one (the email is held); the answer relinks the thread to that quote and the held
  // email is replayed there by the email agent (`relink` in the reply). Decided in code, logged.
  {
    const stL = flowState[sessionKey];
    if (stL && stL.pendingLink && message !== '__greeting__') {
      const EL = require('./email-link.js'), pl = stL.pendingLink;
      if (!pl.asked) {
        pl.asked = true; saveFlowState();
        const q = EL.question(pl.choices);
        console.log('[email-link] asked which proposal (' + pl.choices.map(c => c.session_id).join(', ') + ') — held: ' + JSON.stringify(String(pl.held).slice(0, 80)));
        return res.json({ text: q, response: q });
      }
      const a = EL.answer(message, pl.choices);
      if (!a) {
        const q = "Sorry, I couldn't tell which one you meant. " + EL.question(pl.choices).replace(/^[^\n]*\n\n/, 'Which proposal should I update?\n\n');
        console.log('[email-link] answer not understood: ' + JSON.stringify(String(message).slice(0, 80)) + ' — asked again');
        return res.json({ text: q, response: q });
      }
      stL.pendingLink = null; saveFlowState();
      if (a.new) {
        console.log('[email-link] answer: a new request — held email replayed on this session ' + sessionKey);
        return res.json({ text: '', response: '', relink: { session_id: sessionKey, message: pl.held } });
      }
      const c = pl.choices[a.index];
      console.log('[email-link] answer -> ' + c.session_id + ' (' + c.label + ') — held email replayed there, thread relinked');
      const t = 'Updating: ' + c.label + '.';
      return res.json({ text: t, response: t, relink: { session_id: c.session_id, message: pl.held } });
    }
  }

  // IDLE EXPIRY: a conversation ends after IDLE_HOURS of silence and the next message starts
  // fresh, exactly as if the customer had typed "reset". Real complaint: flowState lives on
  // disk and never expired, so a customer coming back hours or days later landed in an old
  // basket / half-finished order and had to type "reset" before every use. The age gate is
  // asked again on the new conversation (compliance: per session), and a substantive first
  // message is kept through it (pendingIntent). Email is exempt: the thread IS the
  // conversation, and a reply days later continues it on purpose.
  {
    const st0 = flowState[sessionKey];
    const idleSim = isQA && Number(req.body.simulate_idle_hours);   // QA: `idle: 1.5` in a scenario turn
    const idleH = idleSim > 0 && st0 ? idleSim : st0 && st0.lastActive ? (Date.now() - st0.lastActive) / 3600000 : 0;
    const forced = isQA && req.body.simulate_idle && st0;   // QA: test the expiry without waiting
    if (st0 && message !== '__greeting__' && !/^email-/.test(sessionKey) && (idleH > IDLE_HOURS || forced)) {
      console.log(`[session] idle ${forced ? '(simulated)' : idleH.toFixed(1) + 'h'} > ${IDLE_HOURS}h — fresh conversation for ${sessionKey} (was step=${st0.step}${st0.orderStep ? ' orderStep=' + st0.orderStep : ''}${st0.proposalStep ? ' proposalStep=' + st0.proposalStep : ''})`);
      const fnI = freshStartNote(st0, idleH);
      // F-0328 (Nov 26, DC on Slack): "save this basket" 19h after building an 11-item cart opened a fresh conversation and
      // the cart was gone — the save was never done. A SAVE command that opens the fresh conversation keeps the earlier cart
      // (and its address) for that save only; it comes back after the age question (sbRestoreForSave).
      let keptForSave = null;
      try {
        const cS = require('./saved-baskets.js').parse(message), itS = JSON.parse(st0.lastLineItems || '[]');
        if (cS && cS.kind === 'save' && Array.isArray(itS) && itS.length && st0.address && st0.zip) {
          keptForSave = { at: Date.now(), items: st0.lastLineItems, address: st0.address, zip: st0.zip, client: st0.savedClientName || '', proposalOpts: st0.proposalOpts || null, taxExempt: !!st0.taxExempt };
          console.log('[saved-basket] fresh start on a save command — the earlier cart is kept for it: ' + itS.length + ' line(s), ' + st0.address);
        } else if (cS && cS.kind === 'save') console.log('[saved-basket] fresh start on a save command — earlier cart NOT kept (' + (itS.length ? 'no address' : 'it was empty') + ')');
      } catch (e) { console.log('[saved-basket] keep-for-save check failed: ' + e.message); }
      resetState(sessionKey, email);
      if (fnI) flowState[sessionKey].freshNote = keptForSave ? fnI.replace(/ — your earlier cart[^.]*/, ' — I kept your earlier cart so I can save it') : fnI;
      if (keptForSave) flowState[sessionKey].keptCartForSave = keptForSave;
      try { if (email) clearBasket(email, format || 'slack'); } catch (e) {}   // the saved last basket too, else checkout reloads it
    } else if (st0 && message !== '__greeting__' && !/^email-/.test(sessionKey) && idleH > BASKET_IDLE_HOURS && !st0.newOrderAddrAsk) {
      // DC (Oct 28): "if it's idle for 1 hour you clear the basket" — the conversation (age, address) goes on.
      if (clearCart(st0, email, format, 'idle ' + idleH.toFixed(1) + 'h > ' + BASKET_IDLE_HOURS + 'h')) {
        // Said once, in code, at the top of this turn's reply — the customer may have come back to "place the order".
        const _jI = res.json.bind(res);
        res.json = (payload) => {
          try {
            const note = "It's been about " + Math.round(idleH) + " hours, so I cleared your earlier cart — let's start fresh.";
            if (payload && typeof payload.text === 'string' && payload.text.trim() && !/cleared your earlier cart/.test(payload.text)) {
              payload.text = note + '\n\n' + payload.text; if (typeof payload.response === 'string') payload.response = payload.text;
            }
          } catch (e) {}
          return _jI(payload);
        };
      }
    }
    getState(sessionKey).lastActive = Date.now();
    // The fresh-start note (freshStartNote): this turn's message is not held through the age / address questions — it
    // usually refers to the old conversation ("send the delivery charge as 0"); the customer is asked to send it again.
    if (flowState[sessionKey].freshNote) {
      const fnote = flowState[sessionKey].freshNote; flowState[sessionKey].freshNote = null; saveFlowState();
      // A message that stands on its own (a delivery address in it, or a brief of 3+ "Field: value" / bullet lines) is a
      // NEW request and is held through the age / address questions as usual. Nov 10 (DC on Claude Code, 13:24): the full
      // event brief with "Delivery address: 132 West 32nd Street..." was dropped after "Yes" and the address asked again.
      let selfContained = false;
      try {
        const fieldLines = String(message).split('\n').filter(l => /^\s*(?:[-•*]\s*)?[A-Za-z][A-Za-z /&]{1,30}:\s*\S/.test(l) || /^\s*[-•*]\s+\S/.test(l)).length;
        selfContained = fieldLines >= 3 || !!require('./address-extract.js').splitAddress(message) || !!require('./saved-baskets.js').parse(message);
      } catch (e) {}
      // The message names the proposal this conversation kept (its client, "the proposal"): it is held, the proposal comes
      // back at the ready step ([kept-proposal]) and its delivery address is used (Nov 11, DC: "add the following to
      // iCapital" got "your earlier cart and proposal aren't carried over").
      let fnoteR = fnote;
      try {
        const stF = flowState[sessionKey], kpF = stF.keptProposal && KEPTP.load(stF.keptProposal.pdf), why = kpF && KEPTP.refersTo(message, kpF);
        if (why) {
          selfContained = true; stF.resumeProposal = stF.keptProposal.pdf;
          const adF = KEPTP.addressOf(kpF);
          if (adF && !require('./address-extract.js').splitAddress(message)) { message = message + '\nDelivery address: ' + adF; }   // msgLower is declared further down (TDZ)
          fnoteR = 'Welcome back — I still have your ' + KEPTP.label(kpF) + ' and will pick it up from there.';
          console.log('[kept-proposal] fresh start, message ' + why + ' — holding it and resuming ' + stF.keptProposal.pdf + (adF ? ' (its address: ' + adF + ')' : ''));
        }
      } catch (e) { console.log('[kept-proposal] resume check failed: ' + e.message); }
      freshTurn = !selfContained;
      // held as a new request: never "please send your request again" above "I have your request" (Nov 21, DC on Slack)
      if (selfContained && fnoteR === fnote) fnoteR = fnote.replace(/ Please send your request again[^.]*\./, ' I\'ll work from the request you just sent.');
      console.log('[session] fresh-start note shown — ' + (selfContained ? 'a self-contained request, held as usual: ' : 'this message is not held: ') + JSON.stringify(String(message).slice(0, 60)));
      freshPrefix = fnoteR;   // put on the reply by the wrapper installed right after the events wrapper (below)
    }
    saveFlowState();
  }
  // ── FEEDBACK + CUSTOMER PREFERENCES (feedback.js, customer-prefs.js; DC, Oct 3: learn from every correction) ──────
  // A correction ("I already told you", "Mara is not the customer") or a "Rachel feedback:" line is recorded with what
  // Rachel said before it -> logs/feedback.jsonl -> monitor finding -> the nightly fixer. A lasting preference ("we always
  // do cans") is saved for the customer / client and shown to the LLM on later turns.
  if (message && !/^__/.test(message)) {
    try {
      const FB = require('./feedback.js');
      const lastSaid = String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '').slice(0, 1500);
      const who = String(email || (context && context.user_email) || '');
      const fl = FB.feedbackLine(message);
      if (fl && fl.text) {
        FB.record({ kind: 'feedback', session: sessionKey, who, channel: format, text: fl.text, rachel_said: lastSaid, qa: isQA });
        if (!fl.rest || /^(?:thanks?|thank you|cheers|best|regards)[\s\S]{0,60}$/i.test(fl.rest)) {
          const t = 'Thank you for the feedback — I\'ve passed it on to the team so it gets fixed.';
          return res.json({ text: t, response: t });
        }
        message = fl.rest;   // the rest of the message is handled as usual
      } else {
        // THE MODEL DECIDES (rule 11) whether the customer is unhappy / correcting Rachel (turn reader complaint), recorded when the
        // reading arrives (no wait); correctionIn / unhappyIn are the fallback with no reading.
        const msgF = message;
        readTurn(sessionKey, msgF).then(trF => {
          const cP = FB.correctionIn(msgF), uP = cP ? '' : FB.unhappyIn(msgF);
          let kind = cP ? 'correction' : uP ? 'unhappy' : '', text = cP || uP;
          if (trF) {
            const isC = readsIntent(trF, 'complaint');
            if (isC !== !!kind) console.log('[feedback] the model read ' + (isC ? 'a complaint' : 'no complaint') + ' (' + trF.intents.join('+') + '), the patterns ' + (kind || 'none') + ' — the model decides');
            kind = isC ? (cP ? 'correction' : 'unhappy') : ''; text = isC ? (cP || uP || (trF.quote || String(msgF).slice(0, 300))) : '';
          }
          if (kind) FB.record({ kind, source: 'live', session: sessionKey, who, channel: format, text, message: String(msgF).slice(0, 1500), rachel_said: lastSaid, qa: isQA });
        }).catch(e => console.log('[feedback] not recorded: ' + e.message));
      }
      {
        const stP = getState(sessionKey);
        const client = stP.savedClientName || require('./email-subject.js').clientFromSubject(stP.emailSubject || (context && context.email_subject) || '') || '';
        const lp = require('./customer-prefs.js').learn(message, { email: who, client, staff: /^email-/.test(sessionKey) && EO.isStaff(who) });
        if (lp.added.length || lp.forgot) { stP.prefsNote = lp.added.length ? lp.added : ['(forgot ' + lp.forgot + ')']; stP.prefsNoteAt = Date.now(); saveFlowState(); }
      }
    } catch (e) { console.log('[feedback] error (turn continues): ' + e.message); }
  }
  // A per-bottle price for the wine / spirits ("average price of the wine bottles is $15", "should not exceed $15") —
  // kept for the conversation and applied in rachel.js to every build and search (bottle-price.js; Nov 13, DC's Eterra
  // emails: Cloudy Bay $37 and Joseph Phelps $71 on a "$15 a bottle" quote). The latest statement wins.
  // FACT READER (fact-reader.js, DC Nov 14): the model reads the same message for the facts the code's patterns read —
  // started here (no wait), awaited only where a fact is needed and the code found nothing.
  const FR = require('./fact-reader.js');
  const frCtx = { session: sessionKey, channel: format === 'plain' ? 'email' : (format || 'slack'), qa: !!isQA, said: message };
  if (!/^__/.test(String(message || ''))) await confirmDates([message], isQA);   // a date the patterns find in this message is used only if the model reads one too
  if (!/^__/.test(String(message || ''))) FR.factsFor(message, { qa: isQA }).then(f => {
    // The event this conversation is for (guests, hours, budget, date, time) — kept for a saved basket (basket-event.js; DC, Dec 3).
    try { const stEM = getState(sessionKey), chEM = require('./basket-event.js').remember(stEM, f, require('./event-date.js').normalizeEventDate);
      if (chEM.length) { saveFlowState(); console.log('[event-memo] from the message: ' + chEM.map(k => k + '=' + JSON.stringify(stEM.eventMemo[k])).join(', ')); }
      // The client the model read beats a client the CODE guessed (the thread pre-fill from the subject, or an earlier model
      // reading); a client the conversation set (a proposal answer, "change the company to X") is never overwritten.
      // Real (Dec 15, DC's ezCater forward "Last Minute Request-Alphabet Inc-Concierge Request"): the subject guess
      // "Last Minute" was billed on the PDF while the model had read "Alphabet Inc".
      const mC = chEM.includes('client') && stEM.eventMemo.client, tpM = stEM.threadPrefill || (stEM.threadPrefill = {});
      if (mC && stEM.savedClientName !== mC && (!stEM.savedClientName || stEM.savedClientName === tpM.client || stEM.savedClientName === tpM.modelClient)) {
        console.log('[event-memo] client: the model read ' + JSON.stringify(mC) + (stEM.savedClientName ? ', the code guessed ' + JSON.stringify(stEM.savedClientName) + ' — the model decides' : ''));
        stEM.savedClientName = tpM.modelClient = mC; saveFlowState();
      } } catch (e) {}
  }).catch(() => null);
  // EDIT READER (edit-reader.js, DC Nov 14): the model reads basket changes; started here, used at the EDIT READER block.
  const ER = require('./edit-reader.js');
  const erCtx = () => {
    const stR = getState(sessionKey);
    let b = []; try { b = JSON.parse(stR.lastLineItems || '[]'); } catch (e) {}
    let sh = []; try { if (stR.lastShownAt && Date.now() - stR.lastShownAt < 6 * 3600000) sh = JSON.parse(stR.lastShownProducts || '[]'); } catch (e) {}
    return { basket: b, shown: sh, lastReply: String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''), offer: stR.pendingAddOffer || null, qa: !!isQA, earlier: earlierCustomerMessages(sessionKey, message) };
  };
  if (!/^__/.test(String(message || ''))) { try { ER.read(message, erCtx()).catch(() => null); } catch (e) {} }
  // A per-bottle limit the model read from a product's price the customer mentioned (before the Dec 4 guard) is dropped: it would cap
  // every later wine search ("I see you have Dark Horse at $10.77 and La Vieille Ferme at $10.99" -> wine $10.77-$10.99, DC's email).
  // The model re-reads the words a saved model limit came from (once per text, memoized); no limit read now = dropped.
  try {
    const stBX = getState(sessionKey), bpX = stBX.bottlePrice;
    if (bpX && bpX.via === 'model' && bpX.said && !bpX.recheckedAt) {
      const fX = await FR.factsFor(bpX.said, { qa: isQA }).catch(() => null);
      if (fX && !fX.bottle_price) { console.log('[bottle-price] saved limit $' + bpX.max + ' dropped — the model reads no limit in ' + JSON.stringify(bpX.said)); delete stBX.bottlePrice; }
      else if (fX) bpX.recheckedAt = Date.now();
      saveFlowState();
    }
  } catch (e) {}
  try {
    // The MODEL reads the per-bottle price (fact reader, already running for this message); the pattern only when the model
    // gives no reading, logged (rule 11). Dec 9 (DC on Slack): the pattern ran first and the model was asked only to settle a
    // different max — "should not be below $50" (a FLOOR) reached the swaps as a $50 cap.
    let bp = null;
    if (!/^__/.test(String(message || ''))) {
      const fB = await FR.factsFor(message, { qa: isQA }).catch(() => null);
      if (fB) bp = FR.bottleShape(fB.bottle_price, message) || null;
      else {
        bp = require('./bottle-price.js').read(message, { context: String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '') });
        if (bp) console.log('[bottle-price] no model reading — the pattern\'s limit used (logged fallback): ' + JSON.stringify({ min: bp.min || 0, max: bp.max }));
      }
    }
    if (bp && !/^__/.test(String(message || ''))) {
      const stBP = getState(sessionKey);
      stBP.bottlePrice = Object.assign(bp, { at: Date.now(), turnMsg: String(message) });   // turnMsg: PRICE SWAPS acts on THIS reading
      saveFlowState();
      console.log('[bottle-price] ' + bp.category + ' ' + (bp.min ? '$' + bp.min + '-' : 'up to ') + '$' + bp.max + ' a bottle, kept for the conversation: ' + JSON.stringify(bp.said));
    }
  } catch (e) { console.log('[bottle-price] read failed: ' + e.message); }
  // Stock the customer already has ("we have the below inventory from last time") is never ordered (on-hand.js).
  try {
    const oh = require('./on-hand.js').parseOnHand(message);
    if (oh.length) {
      const stOH = getState(sessionKey);
      const prev = stOH.onHand || [];
      stOH.onHand = prev.concat(oh.filter(o => !prev.some(p => p.name.toLowerCase() === o.name.toLowerCase())));
      console.log('[on-hand] customer already has: ' + oh.map(o => (o.qty ? o.qty + 'x ' : '') + o.name).join(', ') + ' — not ordered');
      saveFlowState();
    }
  } catch (e) { console.log('[on-hand] parse error: ' + e.message); }
  // The customer's first real request (a list / a long ask), kept for the whole session and shown to the LLM every
  // turn. Real bug (Oct 1, DC's Goody quote): 20+ emails in, "use the amount I asked in my initial request" got
  // "I don't have your original request visible" — the 40-message history had dropped it.
  try {
    const stOR = getState(sessionKey);
    const itemLines = String(message || '').split(/\n/).filter(l => /^\s*(?:[-•*·]|\d+\s*(?:x|×)?\s+\S)/i.test(l)).length;
    // An email thread's first email comes from the email agent on every continuation (context.thread_first_body),
    // cleaned like any email. Real miss (Oct 2, Goody): a thread started before this existed had no originalRequest
    // and its first email was long gone from the history — "take my original request" got "could you paste it here".
    const isEmailSess = /^email-/.test(String(sessionKey)) || !!(context && context.email_subject);
    if (!stOR.originalRequest && isEmailSess && context && context.thread_first_body) {
      const EB = require('./email-body.js');
      let first = EB.latest(String(context.thread_first_body)).text;
      first = EB.stripSignature(first, context.user_name).text;
      if (first.trim()) {
        stOR.originalRequest = first.slice(0, 6000);
        console.log('[original-request] taken from the thread\'s first email (' + first.length + ' chars)');
        saveFlowState();
      }
    }
    // Otherwise only an email thread's FIRST turn counts (a long later email is not the original request).
    const firstEmailTurn = !isEmailSess || !(sessions[sessionKey] || []).some(m => m && m.role === 'user');
    if (!stOR.originalRequest && firstEmailTurn && !/^__/.test(String(message || '')) && (itemLines >= 3 || String(message || '').length >= 300)) {
      stOR.originalRequest = String(message).slice(0, 6000);
      console.log('[original-request] kept for the session (' + itemLines + ' item line(s), ' + String(message).length + ' chars)');
      saveFlowState();
    }
  } catch (e) { console.log('[original-request] error: ' + e.message); }
  // A reply to / forward of a proposal the CONNECTOR emailed (F-0122): this email thread has no quote of its own, so load
  // that PDF's lines, client, date, fees and delivery address — "take the address out and resend" then edits it. (Oct 30:
  // the thread started empty and Rachel asked DC for a delivery address twice.) Only the email's sender who received it.
  try {
    const stPT = getState(sessionKey);
    const isEmailPT = /^email-/.test(String(sessionKey)) || !!(context && context.email_subject);
    if (isEmailPT && !stPT.lastLineItems && !stPT.lastProposalUrl && !stPT.proposalThreadChecked && !/^__/.test(String(message || ''))) {
      stPT.proposalThreadChecked = true;
      const PT = require('./proposal-threads.js');
      const hit = PT.find({ session_id: sessionKey, sender: email, subject: context && context.email_subject });
      if (hit) {
        let prop = null;
        try { prop = JSON.parse(fs.readFileSync(path.join('/home/ubuntu/logs/proposal-items', path.basename(hit.pdf) + '.json'), 'utf8')); } catch (e) {}
        if (prop && Array.isArray(prop.line_items) && prop.line_items.length) {
          loadProposalInto(stPT, prop, prop.line_items, sessionKey);
          const ad = !stPT.address && PT.addressFromNotes(prop.notes);
          if (ad) { stPT.address = ad.address; stPT.zip = ad.zip; stPT.addrConfirmed = true; if (stPT.step === 'addr_new' || stPT.step === 'addr') stPT.step = 'ready'; }
          console.log('[proposal-thread] loaded ' + hit.pdf + ' (' + prop.line_items.length + ' line(s), client ' + JSON.stringify(prop.client_name || '') + ') — ' + hit.why + (ad ? ' | address ' + JSON.stringify(ad.address) : ' | no address in its notes'));
        } else console.log('[proposal-thread] ' + hit.pdf + ' matched (' + hit.why + ') but its saved lines are missing — not loaded');
      }
      saveFlowState();
    }
  } catch (e) { console.log('[proposal-thread] error: ' + e.message); }
  // EVENT LOG (events.js): one line per turn to logs/events.jsonl. Installed before the other reply
  // wrappers so it sees the final text; state_in is taken after the idle reset.
  {
    const evSt0 = getState(sessionKey), evIn = events.stateLabel(evSt0), evBasket0 = events.basketOf(evSt0), evMsg = message;
    if (events.ctx()) events.ctx().basket0 = evBasket0;
    // TURN READER, shadow (turn-reader.js; DC, Dec 4): the model reads this message with the state the turn starts in; after
    // the reply is sent its reading is compared with what the code did -> turn-reader-shadow.jsonl. Changes no reply.
    let trShadow = null;
    try {
      const TR = require('./turn-reader.js');
      if ((TR.enabled(isQA) || TR.deciding()) && evMsg && !/^__/.test(String(evMsg))) {
        let b0 = []; try { b0 = JSON.parse(evSt0.lastLineItems || '[]') || []; } catch (e) {}
        let sh0 = []; try { if (evSt0.lastShownAt && Date.now() - evSt0.lastShownAt < 6 * 3600000) sh0 = JSON.parse(evSt0.lastShownProducts || '[]') || []; } catch (e) {}
        const lr0 = String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '');
        const trCtx = { step: evIn, lastReply: lr0, basket: b0, shown: TR.orderByReply(require('./edit-reader.js').shownFor(sh0, lr0, evSt0.pendingAddOffer || null), lr0), qa: !!isQA, placed: placedForReader(evSt0), proposals: evSt0.proposalSets || [], saved: savedNamesForReader(email || ('session:' + sessionKey)), kept: (evSt0.keptProposal && evSt0.keptProposal.client) || '' };
        TURN_READING.set(String(sessionKey), { msg: evMsg, ctx: trCtx, p: TR.read(evMsg, trCtx) });   // started now, in parallel with the turn
        if (TR.enabled(isQA)) trShadow = (ev) => TR.shadow(evMsg, trCtx, () => {
          const stA = flowState[sessionKey]; let bA = []; try { bA = JSON.parse((stA && stA.lastLineItems) || '[]') || []; } catch (e) {}
          return { basketAfter: bA, stateIn: evIn, stateOut: events.stateLabel(stA), action: ev && ev.action, intent: ev && ev.intent };
        }, { session: sessionKey, channel: events.channelOf(format, context), qa: !!isQA });
      }
    } catch (e) { console.log('[turn-reader] not started: ' + e.message); }
    const _jE = res.json.bind(res);
    res.json = (payload) => {
      let evOut = null;
      try { if (message !== '__greeting__') evOut = events.finish({ st: flowState[sessionKey], stateIn: evIn, basketBefore: evBasket0, sessionKey, format, context, email, isQA, reply: payload && (payload.text || payload.response), message: evMsg }); } catch (e) {}
      const sent = _jE(payload);
      if (trShadow) { const f = trShadow; trShadow = null; setImmediate(() => f(evOut)); }
      return sent;
    };
  }
  {
    const _jFP = res.json.bind(res);
    res.json = (payload) => {
      try { if (freshPrefix && payload && typeof payload.text === 'string' && payload.text.trim()) { payload.text = freshPrefix + '\n\n' + payload.text; if (typeof payload.response === 'string') payload.response = payload.text; freshPrefix = ''; } } catch (e) {}
      return _jFP(payload);
    };
  }
  // PROPOSAL GUARD (proposal-guard.js, DC Oct 13: "a self correcting loop"): a reply that carries a proposal PDF is
  // checked against what the customer said (address / client / date / which store the lines are from) before it
  // leaves; a mismatch is corrected here (session fixed, PDF regenerated, link swapped) and logged to
  // self-corrections.jsonl -> monitor detector self_correction -> the nightly fixer fixes the cause. Every channel's
  // /chat reply passes here (Slack, WhatsApp, email, rachel_chat); the connector's own proposal tool has its check.
  {
    const _jG = res.json.bind(res);
    const message0 = message;   // the customer's words: later code reassigns `message` (e.g. to the saved event date)
    res.json = (payload) => {
      const message = message0;
      const txt = payload && typeof payload.text === 'string' ? payload.text : '';
      const PG = require('./proposal-guard.js');
      const pm = txt.match(PG.PDF_RE);
      if (!pm) return _jG(payload);
      return (async () => {
        try {
          const stG = flowState[sessionKey] || {};
          const piFile = path.join('/home/ubuntu/logs/proposal-items', pm[1] + '.json');
          const pi = JSON.parse(fs.readFileSync(piFile, 'utf8'));
          const AX = require('./address-extract.js');
          let stated = null;
          const fa = AX.findAddress(message);
          if (fa && /\d{5}(?:-\d{4})?$/.test(fa)) stated = { address: fa, zip: fa.match(/(\d{5})(?:-\d{4})?$/)[1] };
          else { const nz = AX.findAddressNoZip(message); const g = nz ? await geocodeAddress(nz) : null; if (g && g.zip) stated = { address: /\d{5}$/.test(g.formatted || '') ? g.formatted : nz + ' ' + g.zip, zip: g.zip }; }
          const pAddr = PG.printedAddress(pi.notes), pZip = (pAddr.match(/(\d{5})(?:-\d{4})?$/) || [])[1];
          const covP = pZip ? await checkStoreCoverage(pZip).catch(() => null) : null;
          const covS = stated ? await checkStoreCoverage(stated.zip).catch(() => null) : null;
          const thE = threadCustomerEmails(sessionKey);
          const issues = PG.check(pi, { message, subject: context && context.email_subject, threadFirst: context && context.thread_first_body, senderName: context && context.user_name,
            threadText: thE.map(e => e.text).join('\n\n'), threadDate: /^email-/.test(String(sessionKey)) ? threadEventDate(sessionKey) : null,
            stated, printedStore: covP && covP.establishmentId, statedStore: covS && covS.establishmentId });
          // Totals the reply states must be the PDF's (checked after any regeneration below, on the final PDF).
          const totalsFix = (piT) => {
            // several proposals in one reply (proposal-sets.js: each total is its own PDF's, computed in code): one PDF's totals
            // are never written over every "Product total" line (Dec 16: proposal 2's $150.41 was "corrected" to proposal 1's $660.73)
            const pdfsG = new Set((payload.text.match(new RegExp(PG.PDF_RE.source, 'g')) || []));
            if (pdfsG.size > 1) { console.log('[proposal-guard] ' + pdfsG.size + ' proposal PDFs in the reply — totals not rewritten from the first'); return []; }
            const ft = PG.fixTotals(payload.text, piT && piT.totals);
            if (!ft.changed.length) return [];
            payload.text = ft.text; if (typeof payload.response === 'string') payload.response = PG.fixTotals(payload.response, piT.totals).text;
            console.log('[proposal-guard] CORRECTED reply totals to the PDF\'s: ' + ft.changed.map(c => c.line + ' $' + c.was + ' -> $' + c.now).join('; '));
            return [{ field: 'totals', printed: ft.changed.map(c => c.line + ' $' + c.was).join('; '), expected: ft.changed.map(c => c.line + ' $' + c.now).join('; '), why: 'the reply stated amounts the PDF does not have', fixable: true }];
          };
          if (!issues.length) {
            const tIss = totalsFix(pi);
            if (tIss.length) { try { fs.appendFileSync(dataDir.file('self-corrections.jsonl'), JSON.stringify({ ts: new Date().toISOString(), session: sessionKey, channel: format === 'plain' ? 'email' : (format || 'slack'), customer: email || '', qa: !!isQA, customer_said: String(message).slice(0, 600), pdf_before: pm[1], issues: tIss, corrected: ['totals'] }) + '\n'); } catch (e) {} }
            return _jG(payload);
          }
          const fix = issues.filter(i => i.fixable);
          const rec = { ts: new Date().toISOString(), session: sessionKey, channel: format === 'plain' ? 'email' : (format || 'slack'), customer: email || '', qa: !!isQA,
            customer_said: String(message).slice(0, 600), pdf_before: pm[1], issues };
          if (fix.length) {
            const next = Object.assign({ client_name: pi.client_name, event_date: pi.event_date, notes: pi.notes, line_items: pi.line_items, options: pi.options }, pi.fees || {}, { tax_exempt: !!stG.taxExempt });
            for (const i of fix) {
              if (i.field === 'address') { next.notes = String(next.notes || '').replace(pAddr, i.expected); stG.address = i.expected; stG.zip = i.zip; stG.addrConfirmed = true; stG.geocoded = null; }
              if (i.field === 'client') { next.client_name = i.expected; stG.savedClientName = i.expected; }
              if (i.field === 'date') { next.event_date = i.expected; stG.savedEventDate = i.expected; }
            }
            const pf = require('./generate-proposal.js').proposalFile(next), fname = pf.filename;
            await require('./generate-proposal.js').generateProposal(next, pf.path);
            const newUrl = pf.url;
            stG.lastProposalUrl = newUrl; saveFlowState();
            const swap = t => { let o = String(t || '').split(pm[0]).join(newUrl); for (const i of fix) if (i.printed && i.expected) o = o.split(i.printed).join(i.expected); return o; };
            payload.text = swap(payload.text); if (typeof payload.response === 'string') payload.response = swap(payload.response);
            rec.pdf_after = fname; rec.corrected = fix.map(i => i.field);
            try { const tIss = totalsFix(JSON.parse(fs.readFileSync(path.join('/home/ubuntu/logs/proposal-items', fname + '.json'), 'utf8'))); if (tIss.length) { rec.issues = rec.issues.concat(tIss); rec.corrected.push('totals'); } } catch (e) {}
            console.log('[proposal-guard] CORRECTED ' + fix.map(i => i.field + ' ' + JSON.stringify(i.printed) + ' -> ' + JSON.stringify(i.expected) + ' (' + i.why + ')').join('; ') + ' | ' + pm[1] + ' -> ' + fname);
          }
          if (!fix.length) { const tIss = totalsFix(pi); if (tIss.length) { rec.issues = rec.issues.concat(tIss); rec.corrected = ['totals']; } }
          const left = issues.filter(i => !i.fixable);
          if (left.length) console.log('[proposal-guard] NOT corrected (needs a person): ' + left.map(i => i.field + ': ' + i.why).join('; '));
          try { fs.appendFileSync(dataDir.file('self-corrections.jsonl'), JSON.stringify(rec) + '\n'); } catch (e) { console.log('[proposal-guard] log write failed: ' + e.message); }
        } catch (e) { console.log('[proposal-guard] check skipped: ' + e.message); }
        return _jG(payload);
      })();
    };
  }
  // PACKAGE FACTS in the reply (package-facts.js, DC Oct 21 — Voiceflow BuildPackage v2.7.18-20, every channel):
  //  - the WINE heading carries the real red / white / sparkling counts of the basket (the model wrote "WINE — 7 bottles"
  //    and dropped the sparkling) — rewritten in code from the current basket;
  //  - after a basket change on an event (no rebuild this turn) the drinks-per-person sentence is recomputed and added;
  //  - a lead line set this turn (the bartender-quote alert) goes first.
  { const _jP = res.json.bind(res); res.json = (payload) => {
    try {
      const stP = flowState[sessionKey];
      if (stP && payload && typeof payload.text === 'string') {
        const PF = require('./package-facts.js');
        let items = []; try { items = JSON.parse(stP.lastLineItems || '[]'); } catch (e) {}
        const fixHeading = (t) => String(t || '').replace(/WINE\s*[—–-]\s*\d+\s*bottles?(?:\s*\([^)\n]*\))?/g, (m) => {
          const h = (stP.factsBuiltTurn && stP.eventFacts && stP.eventFacts.key === basketKeyOf(items) && stP.eventFacts.wineHeading) || PF.wineHeading(items);   // a change after this turn's build (Nov 9: "no champagne") = the live basket
          if (h && h !== m) console.log('[package-facts] WINE heading "' + m + '" -> "' + h + '"');
          return h || m;
        });
        payload.text = fixHeading(payload.text); if (typeof payload.response === 'string') payload.response = fixHeading(payload.response);
        const ef = stP.eventFacts;
        // The basket changed after the package was built (a later edit turn, or a build + "no champagne" removal in one turn):
        // the drinks sentence is recomputed from the live basket and written into the reply HERE. This wrapper runs after the
        // replyNote one (installed later = called first), so a note set here was never shown (Oct 21 - Nov 9), and a build's
        // sentence already in the text was stale. Replaced when present, else added before a closing question.
        if (ef && stP.eventParams && stP.eventParams.guests && items.length && basketKeyOf(items) !== ef.key && /\b\d+\s*x\s+\S/i.test(payload.text)) {
          const f = PF.packageFacts(items, { guests: ef.guests, hours: ef.hours, drinksPerPerson: ef.dpp, targetDrinks: ef.target });
          if (f.drinks_statement) {
            ef.statement = f.drinks_statement; ef.why = f.why_drinks_statement; ef.wineHeading = f.wine_heading; ef.key = basketKeyOf(items);
            const CODE_S = /This package delivers about \d+ drinks per person for your \d+ guests(?: over [\d.]+ hours?)? \(about \d+ drinks total\)\./;
            const put = (t) => {
              t = String(t || '');
              if (CODE_S.test(t)) return t.replace(CODE_S, f.drinks_statement);
              t = PF.stripModelDrinkClaims(t).text;
              const paras = t.trimEnd().split(/\n\s*\n/);
              if (paras.length > 1 && /\?\s*[*_]*\s*$/.test(paras[paras.length - 1])) paras.splice(paras.length - 1, 0, f.drinks_statement); else paras.push(f.drinks_statement);
              return paras.join('\n\n');
            };
            payload.text = put(payload.text); if (typeof payload.response === 'string') payload.response = put(payload.response);
            console.log('[package-facts] basket changed — drinks statement recomputed: ' + f.drinks_statement);
          }
        }
        if (stP.replyLead) { payload.text = stP.replyLead + '\n\n' + payload.text; if (typeof payload.response === 'string') payload.response = stP.replyLead + '\n\n' + payload.response; stP.replyLead = null; }
        stP.factsBuiltTurn = false;
        saveFlowState();
      }
    } catch (e) { console.log('[package-facts] reply step skipped: ' + e.message); }
    return _jP(payload);
  }; }
  // A note produced while building this turn (e.g. the full-bar note) is added to the reply — before a
  // closing question ("Would you also like to add mixers…?") so that question stays last.
  { const _jN = res.json.bind(res); res.json = (payload) => { try { const stN = flowState[sessionKey]; if (stN && stN.replyTail && payload && typeof payload.text === 'string') { const tail = stN.replyTail; stN.replyTail = null; const addTail = (t) => { const paras = String(t || '').trimEnd().split(/\n\s*\n/); if (paras.length > 1 && /\?\s*[*_]*\s*$/.test(paras[paras.length - 1])) paras.pop(); paras.push(tail); return paras.join('\n\n'); }; payload.text = addTail(payload.text); payload.response = addTail(payload.response || ''); console.log('[reply] closing question replaced: ' + tail); saveFlowState(); } if (stN && stN.replyNote && payload && typeof payload.text === 'string') { console.log('[reply] appended note: ' + stN.replyNote.slice(0, 80)); const addNote = (t) => { if (/drinks per person/.test(stN.replyNote)) { const r = require('./package-facts.js').stripModelDrinkClaims(t); if (r.removed) { console.log('[package-facts] removed ' + r.removed + ' drinks-per-person claim(s) the model wrote itself — the code\'s figure is appended'); t = r.text; } } const paras = String(t || '').trimEnd().split(/\n\s*\n/); if (paras.length > 1 && /\?\s*\**\s*$/.test(paras[paras.length - 1])) paras.splice(paras.length - 1, 0, stN.replyNote); else paras.push(stN.replyNote); return paras.join('\n\n'); }; payload.text = addNote(payload.text); payload.response = addNote(payload.response || ''); stN.replyNote = null; saveFlowState(); } } catch (e) {} return _jN(payload); }; }

  console.log(`[rachel] chat — session: ${sessionKey} messages: ${sessions[sessionKey].length} — "${message}"`);
  // A swap held while Rachel asked "how many?" lives for THIS message only: a bare whole number completes it (ready state,
  // below), anything else drops it — the model can still finish it later through confirm_substitute replacement_quantity.
  let pendSubQ = null;
  // The "which line should X replace?" question (add-replace.js) is answered by the NEXT message only.
  let pendAddR = null;
  // The add-item decision stored with an options list (add-replace.js intentFor): the NEXT message only, applied if it picks
  // from that list (pick-list path), else cleared with the reason logged.
  let pendAddI = null;
  { const stI0 = getState(sessionKey);
    if (stI0.pendingAddIntent) {
      pendAddI = stI0.pendingAddIntent; pendAddI.used = false; stI0.pendingAddIntent = null; saveFlowState();
      const _jI = res.json.bind(res);
      res.json = (payload) => { if (pendAddI && !pendAddI.used) { console.log('[pick] add-item decision ' + AR.intentLabel(pendAddI.intent) + ' cleared - ' + (pendAddI.why || 'the next message was not a pick from that list') + ' (' + JSON.stringify(String(message).slice(0, 60)) + ')'); pendAddI.used = true; } return _jI(payload); };
    } }
  { const stR0 = getState(sessionKey);
    if (stR0.pendingAddReplace) { pendAddR = stR0.pendingAddReplace; stR0.pendingAddReplace = null; saveFlowState(); } }
  { const stQ = getState(sessionKey);
    if (stQ.pendingSubQty) {
      const pq = stQ.pendingSubQty, nq = PSQ.bareQty(message); stQ.pendingSubQty = null; saveFlowState();
      if (nq) {
        pendSubQ = { p: pq, n: nq, used: false };
        // answered before the ready step (another state / an earlier block replied): said in the log, never silent
        const _jQ = res.json.bind(res);
        res.json = (payload) => { if (pendSubQ && !pendSubQ.used) { console.log('[confirm-substitute] pending swap dropped - the quantity answer ' + nq + ' was answered elsewhere (step ' + getState(sessionKey).step + ')'); pendSubQ.used = true; } return _jQ(payload); };
      }
      else console.log('[confirm-substitute] pending swap dropped - next message was not a quantity (' + JSON.stringify(String(message).slice(0, 60)) + '; swap ' + JSON.stringify(pq.replacement) + ' for ' + JSON.stringify(pq.original) + ')');
    } }

  try {
    // ── B2B flow (kitchen_location set) — pass straight to Rachel ─────────
    if (!isD2C) {
      let gbrainContext = '';
      if (email) {
        gbrainContext = await getCustomerContext(context.account_id || context.client_id, context.kitchen_location, context.client_id, email);
      }
      const result = await rachelChat({
        messages: [...sessions[sessionKey], { role: 'user', content: message }],
        context,
        rachelPrompt: RACHEL_PROMPT,
        gbrain_context: skip_gbrain ? gbrain_context : (gbrainContext || gbrain_context || ''),
        address_rule: '',
        channel_format: format,
        onPackageBuilt: (em, lineItems, fmt, saInput) => {
          fmt = String(fmt || '').split('@')[0] || fmt;   // an email thread's basket key ("plain@email-...") -> the channel
      // A successful build supersedes any prior "unavailable" state. Real bug: two
      // beers were falsely flagged unavailable on one rebuild (stale pendingSubstitutes
      // entries), then restored fine on the NEXT rebuild — but the pending list was
      // never cleared. A later, unrelated bitters swap then fell into the regex merge
      // block, which "replaced Stella Artois" with the bitters and knocked the beer out
      // of the basket ("4x 3x Angostura ... has replaced Stella Artois 24x12 Oz").
      try {
        const stPS = getState(sessionKey);
        if (stPS.pendingSubstitutes && stPS.pendingSubstitutes.length) {
          console.log('[package-built] clearing stale pendingSubstitutes:', JSON.stringify(stPS.pendingSubstitutes));
          stPS.pendingSubstitutes = []; // fresh build supersedes prior unavailable state
        }
      } catch (e) {}
      // Persist the event parameters alongside the basket. Real bug: after a service
      // restart the LLM's conversation memory (sessions[]) was gone, and "budget is now
      // $2,500, everything else is the same" got "I don't have the details from a
      // previous build" — the basket had survived (flowState on disk) but guests/hours/
      // categories had not. Storing them here and injecting them each turn (see
      // ## EVENT PARAMETERS below) lets a single-parameter change rebuild without re-asking.
      try {
        if (saInput && (saInput.guests || saInput.hours || saInput.budget)) {
          const st = getState(sessionKey);
          // MERGE into existing params — never overwrite a known value with null. Real
          // bug: a budget-only rebuild (no guests/hours on the call) succeeded as a tool
          // call, so this fired and REPLACED guests=150/hours=3 with nulls, poisoning
          // the persisted state for every subsequent rebuild.
          const prev = st.eventParams || {};
          const merged = Object.assign({}, prev);
          const isInitial = !prev.guests;                 // first real build: capture everything
          const pc = saInput._paramChange || null;         // explicit customer param change
          // Guests/hours are only ever set from (a) the initial customer-driven build or
          // (b) a field the customer explicitly changed. A reconstructed rebuild — where
          // the LLM re-typed values from memory — never touches them. Real bug: a
          // hallucinated menu_build with guests=50 overwrote the customer's 150 and
          // poisoned every later rebuild.
          if (isInitial) {
            if (saInput.guests) merged.guests = saInput.guests;
            if (saInput.hours) merged.hours = saInput.hours;
            if (saInput.drinks_per_person) merged.drinks_per_person = saInput.drinks_per_person;
            if (saInput.categories) merged.categories = saInput.categories;
            if (saInput.intent) merged.intent = saInput.intent;
            if (saInput.named_products && saInput.named_products.length) merged.named_products = JSON.stringify(saInput.named_products);
          } else if (pc) {
            if (pc.guests) merged.guests = pc.guests;
            if (pc.hours) merged.hours = pc.hours;
            if (pc.drinks_per_person) { merged.drinks_per_person = pc.drinks_per_person; delete merged.hours; }   // [event-dpp]: the rate replaces the duration
          }
          // Budget follows the latest explicit value (initial, or a customer change).
          if (isInitial || (pc && pc.budget)) { if (saInput.budget) merged.budget = saInput.budget; }
          st.eventParams = merged;
          saveFlowState();
        }
      } catch (e) {}
          packageCache[(em || email) + ':b2b'] = lineItems;
        }
      });
      sessions[sessionKey] = result.messages;
      return res.json({ text: formatResponse(result.response, format), response: formatResponse(result.response, format) });
    }

    // ── D2C flow — state machine ───────────────────────────────────────────
    const state = getState(sessionKey);
    let msgLower = message.toLowerCase().trim().replace(/\*/g, '').replace(/_/g, '');

    // Capture a mentioned quantity from ANY message (e.g. "need a bottle of opus", "get me
    // 2 bottles") and persist it on state, since the actual "how many bottles?" question may
    // come several turns later (after address confirmation, after choosing order vs proposal,
    // etc.) by which point the original message's wording is no longer available to parse.
    (function captureQty() {
      const wordToNumQ = { 'a': 1, 'an': 1, 'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5,
        'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10 };
      const prevQ = state.lastDetectedQty;
      // "one more bottle" / "2 extra bottles" (F-0337: "add one more bottle of X" was read by nothing)
      const digitMatchQ = message.match(/\b(\d+)\s*(?:(?:more|extra|additional)\s+)?(bottle|bottles|case|cases|pack|packs)\b/i);
      const wordMatchQ = digitMatchQ ? null : msgLower.match(/\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:more|extra|additional)\s+)?bottle/);
      // "make it 1x Cointreau ... — $49.99 ea = $149.97" (F-0359): a typed "Nx <product>" count on ONE line, prices cut
      // first (a pasted line's "= $149.97" total is never a count; "24 x 12 OZ" is a pack, not a count).
      const noPriceQ = String(message || '').replace(/\$\s*\d[\d,.]*/g, ' ');
      // A multi-line message counts too when exactly ONE line has the "Nx <product>" count and no other line is a list line
      // (F-0360: "Please see the request. ...\n\n1 x Dom Perignon Champagne" read nothing -> "code MISSED order_quantity").
      const linesQ = noPriceQ.split('\n').map(l => l.trim()).filter(Boolean);
      const X_RE_Q = /(?:^|[\s(•*])(\d{1,4})\s*x\s+(?=\*?[A-Za-z])/i;
      const otherListQ = linesQ.filter(l => !X_RE_Q.test(l) && /^(?:[-•*◦▪]|\d+[.)]?\s)/.test(l)).length;
      const xCountsQ = (digitMatchQ || wordMatchQ || otherListQ) ? [] : [...noPriceQ.matchAll(/(?:^|[\s(•*])(\d{1,4})\s*x\s+(?=\*?[A-Za-z])/gi)];
      const xQ = xCountsQ.length === 1 ? parseInt(xCountsQ[0][1]) : null;
      if (xQ && linesQ.length > 1) console.log('[qty] typed count ' + xQ + ' read from the one "Nx <product>" line of a ' + linesQ.length + '-line message');
      const patQ = digitMatchQ ? parseInt(digitMatchQ[1]) : wordMatchQ ? wordToNumQ[wordMatchQ[1]] : xQ;
      if (patQ) state.lastDetectedQty = patQ;   // until the model's reading arrives
      // The MODEL's reading of this message decides (Nov 30, DC: "build it"): ONE product added with a count = that count;
      // several products, or none, = no single remembered count (the pattern's guess is undone). No reading = the pattern.
      if (/^__/.test(String(message || ''))) return;
      FR.factsFor(message, { qa: isQA }).then(f => {
        if (!f) return;
        const a = Array.isArray(f.adds) ? f.adds : [];
        let mQ = a.length === 1 && Number(a[0].qty) > 0 ? Number(a[0].qty) : null;
        // A typed "Nx <product>" count beats a model count the customer never typed (F-0359: the model read the pasted
        // "$49.99 ea = $149.97" as 3 for "make it 1x Cointreau ..."). Not a reader gap — the code read the typed count.
        if (xQ && patQ === xQ) {
          const typedM = mQ != null && new RegExp('(^|[^\\d.,])' + mQ + '(?![\\d.,]*\\d)').test(noPriceQ.replace(/\b\d+(?:\.\d+)?\s*(?:oz|ml|l|liter|litre)\b/gi, ' '));
          console.log('[qty] typed count ' + xQ + ' (an "' + xQ + 'x <product>" line' + (mQ && mQ !== xQ ? (typedM ? '' : '; the model\'s count ' + mQ + ' is not a number the customer typed — not used') : '') + ')');
          if (mQ && mQ !== xQ && !typedM) mQ = xQ;
        }
        // A reader gap only where the CODE could have read a count (F-0337): the model's 1 for an add with no count typed
        // ("add X — 8 OZ — $32.99") is its default, and a count the model read as no single add (a quantity change "change X
        // to 100 bottles", two products) is the model's decision — neither is wording the code missed. Logged, not recorded.
        const typedCount = /\b\d+\b|\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten|dozen)\b\s+(?:(?:more|extra|additional)\s+)?(bottle|case|pack|can)/i.test(String(message || '').replace(/\$\s*\d[\d,.]*|\b\d+(?:\.\d+)?\s*(?:oz|ml|l|liter|litre)\b/gi, ' '));
        if (mQ && !patQ && mQ === 1 && !typedCount) console.log('[qty] not a reader gap — the model\'s count 1 is its default (no count typed)');
        else if (patQ && !mQ) console.log('[qty] not a reader gap — the model read ' + (a.length ? a.length + ' products' : 'no single add') + ', the pattern ' + patQ);
        else if ((mQ || patQ) && mQ !== patQ) FR.gap('order_quantity', patQ ? 'disagree' : 'missed', patQ, mQ, frCtx);
        if (mQ) { if (state.lastDetectedQty !== mQ) { state.lastDetectedQty = mQ; saveFlowState(); } console.log('[qty] remembered count ' + mQ + ' (the model read one product added: ' + JSON.stringify(a[0].product) + ')'); }
        else if (patQ && state.lastDetectedQty === patQ) { state.lastDetectedQty = prevQ; saveFlowState(); console.log('[qty] the pattern\'s count ' + patQ + ' NOT remembered — the model read ' + (a.length ? a.length + ' products' : 'no product added with a count')); }
      }).catch(() => {});
    })();
    const yesWords = ['yes', 'yeah', 'yep', 'sure', 'ok', 'okay', 'correct', 'confirmed', 'use it', 'go ahead', 'absolutely', 'i am', 'i\'m over', 'over 21'];
    const noWords = ['no', 'nope', 'not yet', 'i\'m not', 'im not', 'under 21'];

    // ── GREETING ──────────────────────────────────────────────────────────
    if (message === '__greeting__') {
      resetState(sessionKey, email);
      const s = getState(sessionKey);

      // Load D2C session
      if (email) {
        try {
          const d2c = await getD2CSession(email);
          if (d2c) {
            // COMPLIANCE: age verification is per-session and per-person. Never inherit it
            // from a saved profile (invited users are bound to another account's email).
            s.ageVerified = false;
            // Do NOT inherit the profile's delivery address either — each user sets their own.
            s.zip = '';
            s.address = '';
          }
        } catch(e) {}
      }

      let greet = "Hi! I\'m Rachel, your personal beverage specialist. I can help you find the perfect wines, spirits, and beers for any occasion.\n\n";

      const capsGreet = getCapabilities(format);
      if (s.ageVerified || !capsGreet.requires_age_verification) {
        s.zip = s.zip || '';
        if (s.address && capsGreet.mention_saved_address) {
          // Don't auto-confirm — let the existing 'addr' state ask to confirm,
          // check store coverage, and replay the customer's first real request.
          s.addrConfirmed = false;
        } else {
          s.addrConfirmed = !!s.address;
        }
        if (s.ageVerified && capsGreet.requires_age_verification) {
          greet += '\u2713 Age verified.\n\n';
        }
        // Ask for the delivery address up front (business decision): every later search
        // is then scoped to the right store/client, and the customer isn't interrupted
        // mid-request. The existing 'addr' / 'addr_new' handlers take the answer, check
        // coverage, and reply "Got it! Delivering to X. How can I help you today?". If
        // the customer types a product request here instead, those handlers stash it
        // as pendingIntent and replay it once the address is confirmed.
        if (s.address && capsGreet.mention_saved_address) {
          s.step = 'addr';
          greet += 'I have your delivery address on file as ' + s.address + ' \u2014 shall I use this for your order?';
        } else if (s.address) {
          s.step = 'ready';
          greet += 'How can I help you today?';
        } else {
          s.step = 'addr_new';
          let chG = ''; try { chG = require('./saved-baskets.js').choiceText(email || ('session:' + sessionKey)); } catch (e) {}
          if (chG) { s.savedChoice = Date.now(); greet += chG; console.log('[saved-basket] greeting — asked: new order or a saved basket'); }
          else greet += 'What is your delivery address? (Include street, city, state, and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB)';
        }
      } else {
        s.step = 'age';
        greet += 'Before we get started — are you 21 or older?';
      }

      return res.json({ text: greet, response: greet });
    }

    // ── Load D2C session if not already loaded ─────────────────────────────
    if (!state.zip && email) {
      try {
        const d2c = await getD2CSession(email);
        if (d2c) {
          // COMPLIANCE: do not inherit age verification from the saved profile.
          state.ageVerified = state.ageVerified || false;
          // Do not inherit the saved address; the user sets their own this session.
        }
      } catch(e) {}
    }

    // ── Order history bypass ──────────────────────────────────────────────
    // "What did I buy before/yesterday/last time" etc. doesn't need delivery address
    // or age re-verification — it's a read-only lookup keyed by email. Intercept it
    // before the onboarding gate so it isn't blocked behind "what's your zip code".
    // Route to the LLM (not a hardcoded reply) so relative date phrases like
    // "yesterday" or "last week" get parsed naturally and passed as since/until
    // to the order_history tool, rather than always returning the last 5 orders.
    const orderHistoryTriggers = ['what did i buy', 'what did i order', 'my past order', 'my previous order',
      'my order history', 'order history', 'my last order', 'reorder', 'buy before', 'ordered before',
      'purchase history', 'my purchases', 'did i ever buy', 'did i ever order', 'did i buy', 'did i order',
      'have i bought', 'have i ordered', 'have i purchased', 'have i ever bought', 'have i ever ordered'];
    // THE MODEL DECIDES (rule 11): the turn reader's asks.order_history; the word list is the logged fallback with no reading.
    // Dec 5 (staging): a saved basket's name "Kim Crawford reorder", given at "what would you like to call this basket?", hit
    // "reorder" here and went to the LLM, which said "saved" with nothing saved.
    if (email && !/^__/.test(message) && (await modelDecides('order-history', sessionKey, message, c => !!(c.asks && c.asks.order_history), () => orderHistoryTriggers.some(t => msgLower.includes(t))))) {
      const today = new Date().toISOString().split('T')[0];
      const gbrainContextOH = await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '');
      const addressRuleOH = `\n\n## DELIVERY ADDRESS\nZip: ${state.zip}. Address: ${state.address}. NEVER ask about address or age for an order-history lookup — this is a read-only question, not an order.\n\n## AGE\nCustomer is verified 21+. Never ask for age.\n\n## TODAY'S DATE\n${today} — use this to compute since/until ISO dates for relative phrases like "yesterday", "last week", "this month" when calling ShoppingAgent intent="order_history".`;
      const outputOH = await callRachel({ sessionKey, message, context, format, gbrainContext: gbrainContextOH, addressRule: addressRuleOH, email });
      return res.json({ text: outputOH, response: outputOH });
    }

    // ── STATE: age ─────────────────────────────────────────────────────────
    const AGE_BYE = 'I\'m sorry, I can only assist customers who are 21 or older. Have a great day!';
    if (state.ageRefusedAt && Date.now() - state.ageRefusedAt < 24 * 3600 * 1000 && getCapabilities(format).requires_age_verification) {
      // COMPLIANCE: a refusal sticks — "no" then "yes" (or "actually I'm 22") never passes.
      console.log('[age] refused earlier in this session — still refusing: ' + JSON.stringify(message).slice(0, 60));
      return res.json({ text: AGE_BYE, response: AGE_BYE });
    }
    // Saved-basket LIST before an address is known (saved-baskets.js): the list needs no store. Load still needs the address.
    const sbListBeforeAddress = async (t) => {
      try {
        const SB = require('./saved-baskets.js');
        let c = t && SB.parse(t);
        // the model decides "show my saved baskets" (rule 11); parse() is the fallback with no reading
        const trSL = t ? await readTurn(sessionKey, t) : null;
        if (trSL) { const r = readsIntent(trSL, 'saved_basket') && trSL.saved_basket; const isL = !!(r && r.action === 'list');
          if (isL !== !!(c && c.kind === 'list')) console.log('[saved-basket] list: the model read ' + trSL.intents.join('+') + (r ? ' ' + r.action : '') + ', the patterns ' + JSON.stringify(c) + ' — the model decides');
          c = isL ? { kind: 'list' } : null; }
        if (!c || c.kind !== 'list') return '';
        const who = email || ('session:' + sessionKey);
        console.log('[saved-basket] list for ' + who + ' before the delivery address: ' + SB.list(who).length + ' basket(s)');
        const txt = SB.listText(who);
        recordTurn(sessionKey, t, txt, false);
        return txt;
      } catch (e) { console.log('[saved-basket] list before the address failed: ' + e.message); return ''; }
    };
    const sbChoiceText = () => { try { return require('./saved-baskets.js').choiceText(email || ('session:' + sessionKey)); } catch (e) { console.log('[saved-basket] choice text failed: ' + e.message); return ''; } };
    // "load X" with no delivery address yet: the address saved WITH the basket is used (DC, Nov 21: "why would you ask for the
    // delivery address again"). The conversation becomes ready at that address; the load handler below says so.
    let sbAddrNote = '';
    const sbAdoptAddress = (t) => {
      try {
        const SB = require('./saved-baskets.js'), c = t && SB.parse(t);
        if (!c || c.kind !== 'load') return false;
        const f = SB.find(email || ('session:' + sessionKey), c.name), e = f.entry;
        if (!e || !e.address || !e.zip) { console.log('[saved-basket] load "' + c.name + '" before an address — ' + (e ? 'no address saved with it, asking' : 'no such saved basket')); return false; }
        state.address = e.address; state.zip = e.zip; state.addrConfirmed = true; state.step = 'ready'; saveFlowState();
        sbAddrNote = 'Delivering to ' + e.address + ' — the address saved with this basket (send a new address if it should go somewhere else).';
        console.log('[saved-basket] load "' + e.name + '" before an address — using the address saved with it: ' + e.address + ' (' + e.zip + ')');
        return true;
      } catch (er) { console.log('[saved-basket] saved address check failed: ' + er.message); return false; }
    };
    if (state.step === 'age') {
      const capsAge = getCapabilities(format);
      const age = parseAgeAnswer(message);
      if (!capsAge.requires_age_verification) {
        state.step = state.address ? 'ready' : 'addr_new';
      } else if (state.ageVerified) {
        state.step = state.address ? 'ready' : 'addr_new';
      } else if (age.answer === 'yes') {
        console.log('[age] verified (' + age.why + '): ' + JSON.stringify(message).slice(0, 60));
        state.ageVerified = true;
        state.step = state.address ? 'ready' : 'addr_new';
        // Save to GBrain
        if (email) {
          try {
            const d2c = await getD2CSession(email) || {};
            await saveD2CSession(email, Object.assign({}, d2c, { age_verified: true, onboarded: true }));
          } catch(e) {}
        }
        // A held / carried "show my saved baskets" needs no store: answered now, the address is asked only when one is
        // loaded (Nov 21, DC on Slack: "show me all the baskets" -> fresh start -> "yes" -> "What is your delivery address?").
        { const [lt1, lt2] = await Promise.all([sbListBeforeAddress(state.pendingIntent), stripAgeAnswer(message) ? sbListBeforeAddress(stripAgeAnswer(message)) : '']); const lt = lt1 || lt2;
          if (lt && state.step !== 'ready') { state.pendingIntent = null; saveFlowState(); console.log('[saved-basket] list answered after the age question — no address needed'); return res.json({ text: lt, response: lt }); } }
        if (state.step !== 'ready') {
          const heldL = [state.pendingIntent, stripAgeAnswer(message)].find(t => t && sbAdoptAddress(t));
          if (heldL) { state.pendingIntent = null; message = heldL; msgLower = message.toLowerCase().trim(); saveFlowState(); console.log('[saved-basket] held load replayed after the age question'); }
        }
        // F-0328: the save command that opened this fresh conversation — the earlier cart kept for it comes back (with its
        // address) and the save runs at the ready step below (it asks the name when none was given).
        if (state.step !== 'ready' && state.keptCartForSave) {
          const kc = state.keptCartForSave; state.keptCartForSave = null;
          const heldS = [state.pendingIntent, stripAgeAnswer(message)].find(t => { try { const c = t && require('./saved-baskets.js').parse(t); return c && c.kind === 'save'; } catch (e) { return false; } });
          if (heldS && Date.now() - (kc.at || 0) < 60 * 60000) {
            state.lastLineItems = kc.items; state.address = kc.address; state.zip = kc.zip; state.addrConfirmed = true; state.step = 'ready';
            if (kc.client && !state.savedClientName) state.savedClientName = kc.client;
            if (kc.proposalOpts && !(state.proposalOpts && Object.keys(state.proposalOpts).length)) state.proposalOpts = kc.proposalOpts;
            if (kc.taxExempt) state.taxExempt = true;
            state.pendingIntent = null; message = heldS; msgLower = message.toLowerCase().trim(); saveFlowState();
            console.log('[saved-basket] earlier cart restored for the held save: ' + JSON.parse(kc.items || '[]').length + ' line(s), delivering to ' + kc.address);
          } else { saveFlowState(); console.log('[saved-basket] earlier cart kept for a save NOT restored — ' + (heldS ? 'kept over an hour ago' : 'no save command held')); }
        }
        // The yes may carry the whole request ("yes I'm over 21, deliver to 425 W 53rd St, NY
        // 10019, I need 2 Tito's"). Real bug: the entire sentence was stored as the ADDRESS and
        // the items were dropped. Keep the rest as the pending request; the address extraction
        // below pulls an address out of it, and the rest replays once the address is in.
        const rest = stripAgeAnswer(message);
        if (rest.replace(/[^a-z0-9]/gi, '').length > 8) {
          state.pendingIntent = [rest, state.pendingIntent].filter(Boolean).join('. ');
          console.log('[age] request carried with the yes, held for after the address: ' + JSON.stringify(rest).slice(0, 80));
          const thA = state.step === 'addr_new' && !require('./address-extract.js').findAddress(state.pendingIntent) ? await knownAddressFor(sessionKey, state.pendingIntent, { qa: isQA }) : null;
          if (thA) state.pendingIntent = state.pendingIntent + '\nAddress: ' + thA;
          else if (state.step === 'addr_new' && !require('./address-extract.js').findAddress(state.pendingIntent) && !require('./airport-address.js').find(state.pendingIntent)) {
            saveFlowState();
            const askA = 'Thanks! What\'s your delivery address? (street, city, state and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB) — I\'ll pick up your request right after.';
            return res.json({ text: askA, response: askA });
          }
        } else if (state.step === 'addr_new' && !(state.pendingIntent && require('./address-extract.js').findAddress(state.pendingIntent)) && !require('./airport-address.js').find(state.pendingIntent || message)
            && !(await knownAddressFor(sessionKey, state.pendingIntent || message, { qa: isQA }).then(a => { if (a) state.pendingIntent = (state.pendingIntent ? state.pendingIntent + '\n' : '') + 'Address: ' + a; return a; }))) {
          // Nothing held + saved baskets: new order or a saved basket? (DC, Nov 21) — the address is asked only for a new order.
          const chA = !state.pendingIntent ? sbChoiceText() : '';
          if (chA) { state.savedChoice = Date.now(); saveFlowState(); console.log('[saved-basket] after the age question — asked: new order or a saved basket'); return res.json({ text: chA, response: chA }); }
          saveFlowState();
          const askA = 'What is your delivery address? (Please include street, city, state, and zip code — or an airport code + FBO, e.g. Atlantic Aviation KTEB)';
          return res.json({ text: askA, response: askA });
        }
        saveFlowState();
      } else if (age.answer === 'no') {
        console.log('[age] REFUSED (' + age.why + '): ' + JSON.stringify(message).slice(0, 60));
        state.ageRefusedAt = Date.now(); state.pendingIntent = null; saveFlowState();
        return res.json({ text: AGE_BYE, response: AGE_BYE });
      } else {
        console.log('[age] no clear answer (' + age.why + ') — asking again: ' + JSON.stringify(message).slice(0, 60));
        // A question about the gate itself gets a real answer, not the canned line.
        if (await modelDecides('age', sessionKey, message, c => c.asks.why_age, () => /\b(why|what for|how come|do you need|is (this|that) (necessary|required))\b/i.test(message) && /\b(age|old|21|birthday|id)\b/i.test(message))) {
          const why = 'It\'s the law — Bevvi can only sell alcohol to adults, so I\'m required to confirm you\'re 21 or older before we continue. Are you 21 or older?';
          return res.json({ text: why, response: why });
        }
        if (age.why === 'unsure') {
          const u = 'No problem — I just need a yes or no: are you 21 or older?';
          return res.json({ text: u, response: u });
        }
        const ask = 'Before we get started — are you 21 or older?';
        // A substantive first message (an order, a question) is kept and replayed after the
        // gate instead of being discarded — real gap on email/WhatsApp, where the first
        // message usually IS the order. Only the FIRST one: a later off-script reply at the
        // gate must not overwrite the customer's actual request.
        // A short message that IS a product alias ("DOM", "titos") is a request, held through the gate (search-normalize.js).
        // A saved-basket command ("load WAT") is a request too, however short.
        const greetingOnly = await modelDecides('age-hold', sessionKey, message, c => c.intents.every(i => ['chit_chat', 'other', 'new_order', 'cancel'].includes(i)) && !c.ops.length && !SN.aliasFor(message),   // a greeting / "reset" / start over is nothing to hold
         
          () => !SN.aliasFor(message) && !require('./saved-baskets.js').parse(message) && (msgLower.length < 12 || /^(hi|hello|hey|yo|hola|good (morning|afternoon|evening)|reset)[\s!.,]*$/i.test(msgLower)));   // the model reads whether it is a request to hold (rule 11)
        if (!greetingOnly && !state.pendingIntent && !freshTurn) {
          state.pendingIntent = message; saveFlowState();
          const ack = 'Thanks — I have your request and will pick it up right after one quick check. Are you 21 or older?';
          return res.json({ text: ack, response: ack });
        }
        return res.json({ text: ask, response: ask });
      }
    }
    // "show my saved baskets" at the address question (new or saved address): answered, the question stays open.
    if ((state.step === 'addr_new' || state.step === 'addr') && (state.ageVerified || !getCapabilities(format).requires_age_verification)) {
      // The answer to "new order, or a saved basket?" (sbChoiceText, asked after the age question / in the greeting).
      if (state.savedChoice) {
        const SBc = require('./saved-baskets.js'), whoC = email || ('session:' + sessionKey);
        let ans = (Date.now() - state.savedChoice < 60 * 60000) ? SBc.choiceAnswer(message, whoC) : null;
        // THE MODEL DECIDES (rule 11): new order / load <name> / list, from the turn reader; choiceAnswer is the fallback.
        const trCh = (Date.now() - state.savedChoice < 60 * 60000) ? await readTurn(sessionKey, message) : null;
        if (trCh) {
          const sbR = readsIntent(trCh, 'saved_basket') ? trCh.saved_basket : null;
          const nameR = (sbR && sbR.name) || (readsIntent(trCh, 'answer') ? trCh.answer : '');
          const fR = nameR ? SBc.find(whoC, SBc.cleanName(SBc.unwrap(nameR))) : {};
          const ansM = readsIntent(trCh, 'new_order') ? { kind: 'new' } : fR.entry ? { kind: 'load', name: fR.entry.name }
            : (sbR && (sbR.action === 'list' || sbR.action === 'load')) ? { kind: 'list' } : null;
          if (JSON.stringify(ansM) !== JSON.stringify(ans)) console.log('[saved-basket] choice: the model read ' + trCh.intents.join('+') + ' -> ' + JSON.stringify(ansM) + ', the patterns ' + JSON.stringify(ans) + ' — the model decides');
          ans = ansM;
        }
        state.savedChoice = null; saveFlowState();
        console.log('[saved-basket] choice answer ' + JSON.stringify(message.slice(0, 60)) + ' -> ' + (ans ? ans.kind + (ans.name ? ' "' + ans.name + '"' : '') : 'none — handled as usual'));
        if (ans && ans.kind === 'new') {
          const askN = state.step === 'addr' && state.address ? 'Great — a new order. I have your delivery address on file as ' + state.address + ' — shall I use this for your order?' : 'Great — a new order. What is your delivery address? (Please include street, city, state, and zip code — or an airport code + FBO, e.g. Atlantic Aviation KTEB)';
          return res.json({ text: askN, response: askN });
        }
        if (ans && ans.kind === 'list') {
          const lc = SBc.list(whoC).length ? SBc.listText(whoC).replace(/Say "load <name>"[^\n]*$/, 'Which one would you like to load? Reply with its name, or "new order".') : SBc.listText(whoC);
          state.savedChoice = Date.now(); saveFlowState();
          return res.json({ text: lc, response: lc });
        }
        if (ans && ans.kind === 'load') { message = 'load ' + ans.name; msgLower = message.toLowerCase(); }
      }
      const lt = await sbListBeforeAddress(message);
      if (lt) { console.log('[saved-basket] list answered at the address step (' + state.step + ') — no address needed'); return res.json({ text: lt, response: lt }); }
      // "load X" here needs the address first: held, replayed once the address is in (it was dropped: "How can I help?").
      let sbL = null; try { sbL = require('./saved-baskets.js').parse(message); } catch (e) {}
      { const trAL = await readTurn(sessionKey, message);   // the model decides a "load X" here (rule 11); parse() is the fallback
        if (trAL) { const r = readsIntent(trAL, 'saved_basket') && trAL.saved_basket; const nmL = r && r.action === 'load' ? require('./saved-baskets.js').cleanName(require('./saved-baskets.js').unwrap(r.name || '')) : '';
          const m2 = nmL ? { kind: 'load', name: nmL } : null;
          if (JSON.stringify(m2) !== JSON.stringify(sbL && sbL.kind === 'load' ? { kind: 'load', name: sbL.name } : null)) console.log('[saved-basket] address step: the model read ' + JSON.stringify(m2) + ', the patterns ' + JSON.stringify(sbL) + ' — the model decides');
          sbL = m2; } }
      if (sbL && sbL.kind === 'load' && sbAdoptAddress(message)) { /* ready at the saved address — the load runs below */ }
      else if (sbL && sbL.kind === 'load' && state.step === 'addr_new') {
        state.pendingIntent = message; saveFlowState();
        console.log('[saved-basket] load "' + sbL.name + '" at the address step — held for after the address');
        const askL = 'Sure — what\'s the delivery address? (street, city, state and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB) I\'ll check each item of "' + sbL.name + '" at the store that delivers there.';
        return res.json({ text: askL, response: askL });
      }
    }
    // ── AIRPORT / FBO instead of a street address (DC, Dec 3: "instead of sending address, the input will be Airport code ... KJFK,
    // Modern Aviation KJFK, then figure out the address"). airport-address.js: the code (+ the FBO's name) -> Google Places -> the
    // FBO's address, said back; several FBOs at that airport -> asked which (state.pendingFbo, 30 min). Every /chat channel.
    const REQ_AT_ADDR_AP = /\b(add|want|need|order|send me|get|bottles?|cases?|packs?|wine|beer|vodka|tequila|whiskey|bourbon|rum|gin|champagne|prosecco|spirits|party|event|proposal|quote|menu|\d+\s*x)\b/i;
    // "Shall I use <saved address>?" answered with an airport ("no, KTEB" / "Modern Aviation KJFK") = a new address.
    if (state.step === 'addr' && (state.ageVerified || !getCapabilities(format).requires_age_verification) && require('./airport-address.js').find(message) && !require('./address-extract.js').findAddress(message)) {
      console.log('[airport] saved-address question answered with an airport — taken as the new address: ' + JSON.stringify(message.slice(0, 60)));
      state.step = 'addr_new';
    }
    if (state.step === 'addr_new' && (state.ageVerified || !getCapabilities(format).requires_age_verification) && !/^__/.test(message)) {
      const AP = require('./airport-address.js'), AEx = require('./address-extract.js');
      let apPick = null, apFrom = '';
      if (state.pendingFbo) {
        const pf = state.pendingFbo; state.pendingFbo = null; saveFlowState();
        if (Date.now() - (pf.at || 0) < 30 * 60000) {
          apPick = AP.pick(message, pf.options || []);
          // "yes" to the airport's general address
          if (!apPick && pf.airport && !AEx.findAddress(message) && (await modelDecides('airport', sessionKey, message, READ_YES, () => /^\s*(?:y(?:es|ep|eah|up)?|sure|ok(?:ay)?|correct|that'?s (?:it|right|correct)|right|confirm(?:ed)?)\b/i.test(message)))) apPick = pf.airport;
          // an FBO named that wasn't in the list: looked up at that airport
          if (!apPick && !AEx.findAddress(message) && message.split(/\s+/).length <= 6 && !(await modelDecides('airport', sessionKey, message, READ_NO, () => /^\s*(?:no|nope)\b/i.test(message)))) {
            const r2 = await AP.resolve({ code: pf.code, fbo: message.replace(/[^A-Za-z0-9&' ]+/g, ' ').trim() });
            if (r2 && r2.one) apPick = r2.one;
          }
        }
        console.log('[airport] FBO answer ' + JSON.stringify(message.slice(0, 50)) + ' -> ' + (apPick ? apPick.name : 'no pick — handled as usual'));
        apFrom = 'answer';
      }
      if (!apPick && !AEx.findAddress(message)) {
        const src = AP.find(message) ? message : (state.pendingIntent && AP.find(state.pendingIntent) ? state.pendingIntent : '');
        const hit = src ? AP.find(src) : null;
        if (hit) {
          const r = await AP.resolve(hit);
          if (r && r.one) { apPick = r.one; apFrom = src === message ? 'message' : 'held'; }
          else if (r && (r.confirm || (r.many && r.many.length))) {
            // a request in this message beyond the airport is held for after the FBO answer
            if (src === message && !state.pendingIntent && message.replace(/\b(?:the\s+)?fbo\s+is\b|\b(?:deliver|send)\s+(?:it\s+)?to\b/ig, '').replace(new RegExp('\\b' + hit.code + '\\b', 'g'), '').replace(/[^a-z]/gi, '').length > 12) state.pendingIntent = message;
            state.pendingFbo = { code: hit.code, options: r.many || [], airport: r.confirm || null, at: Date.now() }; saveFlowState();
            console.log('[airport] ' + hit.code + ': ' + (r.confirm ? 'no FBO named — asked to confirm the airport address ' + r.confirm.full + ' (' + (r.many || []).length + ' FBOs listed)' : (r.many || []).length + ' FBOs — asked which'));
            const askF = AP.askText(hit.code, r.many || [], r.confirm);
            return res.json({ text: askF, response: askF });
          } else console.log('[airport] ' + hit.code + (hit.fbo ? ' / ' + hit.fbo : '') + ': no FBO address found — asking for the street address as usual');
        }
      }
      if (apPick) {
        const coverage = await checkStoreCoverage(apPick.zip);
        if (coverage && coverage.store_count === 0) {
          const noStoreA = 'I found ' + apPick.name + ' (' + apPick.address + '), but we don\'t currently have a store serving the ' + apPick.zip + ' zip code, so I\'m unable to deliver there yet. Our support team at bevvi-support@getbevvi.com can look into it.';
          console.log('[airport] ' + apPick.name + ' ' + apPick.zip + ': no store');
          return res.json({ text: noStoreA, response: noStoreA });
        }
        state.address = apPick.full; state.zip = apPick.zip; state.addrConfirmed = true; state.step = 'ready'; state.deliveryVenue = apPick.name;
        saveFlowState();
        console.log('[airport] delivery address = ' + apPick.full + ' (' + apPick.code + ', from the ' + apFrom + ')');
        const okA = 'Got it — delivering to ' + apPick.full + ((apPick.types || []).includes('airport') ? ' (' + apPick.code + ')' : ' (the FBO at ' + apPick.code + ')') + '. If it should go to another FBO or address, just send it.';
        // the request to run now: the held one, else this message when it asks for something beyond the airport
        const replay = state.pendingIntent || (apFrom === 'message' && (await modelDecides('airport', sessionKey, message, c => readsIntent(c, 'product_list', 'event_request', 'search', 'proposal', 'edit_basket', 'pick_option', 'saved_basket', 'question'), () => REQ_AT_ADDR_AP.test(message))) ? message : '');
        if (replay) {
          state.pendingIntent = null; saveFlowState();
          message = replay; msgLower = message.toLowerCase();
          const _jAP = res.json.bind(res); res.json = (payload) => { try { if (payload && typeof payload.text === 'string') { payload.text = okA + '\n\n' + payload.text; payload.response = okA + '\n\n' + (payload.response || ''); } } catch (e) {} return _jAP(payload); };
        } else {
          const rA = okA + ' How can I help you today?';
          return res.json({ text: rA, response: rA });
        }
      }
    }
    // Pre-gate message stashed above: if it contains a delivery address, run that through
    // the address step now and replay the rest once the address is accepted; if the flow is
    // already ready (saved address), replay it whole.
    // The address answer may carry its own request ("Can you create a menu ... Address: 132 W 32nd St ... Headcount: 15");
    // request-shaped = REQ_AT_ADDR. A pasted maps link leaves "Address: [](https://...)" behind — cleaned (cleanAddrRest).
    const REQ_AT_ADDR = /\b(add|want|need|order|looking|send|get|do you|have|show|price|how much|bottles?|cases?|wine|beer|vodka|tequila|whiskey|bourbon|rum|gin|champagne|prosecco|spirits|party|event|recommend|guests?|menu|bar|headcount|people|budget|proposal)\b/i;
    const cleanAddrRest = (t) => String(t || '').replace(/\[\s*\]\([^)]*\)/g, '').replace(/^\s*(?:delivery\s+)?address\s*:?\s*$/gim, '').replace(/\n{2,}/g, '\n').trim();
    if (state.pendingIntent && state.step === 'addr_new') {
      // address-extract.js: line breaks and unit lines inside the address (Sep 29: "Floor 6\r\nBoston" became "6, Boston").
      const sp = require('./address-extract.js').splitAddress(state.pendingIntent);
      if (sp) {
        message = sp.address; msgLower = message.toLowerCase();
        state.pendingIntent = sp.rest; saveFlowState();
        console.log('[age] pre-gate message: address', JSON.stringify(message), '| replaying rest:', JSON.stringify((state.pendingIntent || '').slice(0, 80)));
      } else {
        // The held message had no address, and THIS message is the address plus a request of its own: that request is
        // run (Nov 10, DC on Claude Code: the held "send the delivery charge as 0" was replayed and the event brief that
        // came with the address was dropped — no menu built). A held fee / tax change is applied in code and said; any
        // other held request is run after the new one.
        const sp2 = require('./address-extract.js').splitAddress(message);
        const rest2 = sp2 ? cleanAddrRest(sp2.rest) : '';
        if (sp2 && rest2.split(/\s+/).length >= 2 && REQ_AT_ADDR.test(rest2)) {
          const held = state.pendingIntent;
          const saidH = applyFeeCommands(state, held);
          if (saidH) {
            state.heldFeeSaid = saidH;
            state.pendingIntent = rest2;
            console.log('[addr] address + request in one message, held fee change applied in code (' + state.heldFeeSaid + ') — replaying the new request:', JSON.stringify(rest2.slice(0, 80)));
          } else {
            state.pendingIntent = rest2 + '\n' + held;
            console.log('[addr] address + request in one message — replaying the new request, then the held one:', JSON.stringify(rest2.slice(0, 60)), '+', JSON.stringify(String(held).slice(0, 40)));
          }
          saveFlowState();
          message = sp2.address; msgLower = message.toLowerCase();
        }
      }
    } else if (state.step === 'addr_new') {
      // The address AND a request in one message at the address step: "1 Rockefeller Plaza, New York, NY 10019. Add 3
      // Tito's 750ml and a case of Stella." Real (Oct 9, connector): the whole sentence was saved as the address
      // ("delivering to 1 Rockefeller Plaza, ... Add 3 Tito's..") and the order ignored, so the customer typed it again.
      // The address goes through the step below; the request is replayed after it (as the pre-gate message is). Only a
      // request-shaped rest — "ring the bell, 3rd floor" / "Apt 4B" stay with the address.
      const sp = require('./address-extract.js').splitAddress(message);
      const spRest = sp ? cleanAddrRest(sp.rest) : '';
      if (sp && spRest && spRest.split(/\s+/).length >= 2 && REQ_AT_ADDR.test(spRest)) {
        console.log('[addr] address + request in one message — address', JSON.stringify(sp.address), '| replaying:', JSON.stringify(spRest.slice(0, 80)));
        state.pendingIntent = state.pendingIntent ? state.pendingIntent + '\n' + spRest : spRest; saveFlowState();
        message = sp.address; msgLower = message.toLowerCase();
      }
    } else if (state.pendingIntent && state.step === 'ready' && state.ageVerified) {
      message = state.pendingIntent; msgLower = message.toLowerCase(); state.pendingIntent = null; saveFlowState();
    }

    // ── STATE: addr_new ────────────────────────────────────────────────────
    // Address normalization via Google at the address steps (and an address change at
    // confirm). A zip-less address gets its zip; a sloppy one ('425 west 53rd st, NY, NY
    // 10019') becomes a clean one. The parser below then sees a complete address.
    // Address-like = a full address, a street word after the number, or a short reply. Real (Oct 7, connector): "Please
    // revise the package: ... 150 guests, 3 hours ... $1,500 total budget" was geocoded ("150 guests") and answered "I
    // couldn't find that address" with the whole request echoed back as the example.
    // The answer to "I found <street> in <zip>, not <typed zip> ... is that right?" (state.addrMismatch, set below): a yes
    // takes Google's address; the SAME typed address again keeps what the customer typed (they know their building's zip);
    // anything else is read as a new address.
    // Slack formatting around an address answer is plain text first (address-extract.js slackPlain; Dec 1, DC on Slack: a maps
    // link around "700 NW 1" lost the street, "_380 W 33rd St, New York, NY_" was never geocoded).
    if (['addr', 'addr_new'].includes(state.step)) {
      const sp = require('./address-extract.js').slackPlain(message).trim();
      if (sp && sp !== message.trim()) { console.log('[addr] Slack formatting removed: ' + JSON.stringify(message.slice(0, 80)) + ' -> ' + JSON.stringify(sp.slice(0, 80))); message = sp; msgLower = message.toLowerCase(); }
    }
    let addrMismatchKept = false;
    if (state.addrMismatch && (['addr', 'addr_new'].includes(state.step) || (state.step === 'ready' && !state.orderStep && !state.proposalStep))) {
      const mm = state.addrMismatch; state.addrMismatch = null; saveFlowState();
      const normA = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (await modelDecides('addr', sessionKey, message, c => READ_YES(c) && !readsIntent(c, 'address'), () => /^\s*(?:yes|yeah|yep|yup|correct|right|ok|okay|sure|that'?s (?:it|right|correct)|use (?:it|that|that one))\b[\s.!]*$/i.test(message))) {
        console.log('[addr] zip mismatch — customer accepted Google\'s address: ' + mm.formatted);
        message = mm.formatted; msgLower = message.toLowerCase();
        addrMismatchKept = true;   // a yes is final — never the same question again (Nov 19: "yes" re-asked 3x for SeaTac)
      } else if (normA(message) === normA(mm.typed) || sameStreetAddr(message, mm.typed)) {
        console.log('[addr] zip mismatch — customer sent the same address again, keeping what they typed: ' + JSON.stringify(mm.typed));
        addrMismatchKept = true;
      } else if (['addr', 'addr_new'].includes(state.step) && !require('./address-extract.js').findAddress(message)
          && !/\b\d{1,6}\s+(?:[A-Za-z0-9'.-]+\s+){0,4}?(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Pl|Place|Ct|Court|Pkwy|Parkway|Plaza|Broadway|Sq|Square|Ter|Terrace|Hwy|Highway|Cir|Circle|Row|Bowery)\b/i.test(message)   // "7 Times Square" is a street (Dec 9: held as a request)
          && message.trim().split(/\s+/).length >= 3) {
        // A request instead of an answer ("I need 500 bottles of Tito's 750 ML"): held for after the address and the question
        // asked again (Nov 27 nightly, stock-limits: it was geocoded as an address -> "I couldn't find that address", request lost).
        state.addrMismatch = mm;
        state.pendingIntent = state.pendingIntent ? state.pendingIntent + '\n' + message : message; saveFlowState();
        console.log('[addr] zip mismatch — a request, not an answer: held for after the address, question asked again: ' + JSON.stringify(message.slice(0, 70)));
        const bM2 = format === 'slack' ? '*' : '';
        const rM2 = 'Happy to help with that — first, the address: I found ' + bM2 + mm.formatted + bM2 + ', which is in ' + mm.zip + '. Is that the right place? Reply "yes" to use it, send the same address again to keep it as you typed it, or send the correct street address.';
        return res.json({ text: rM2, response: rM2 });
      }
    }
    const STREET_W = /\b\d{1,6}\s+(?:[A-Za-z0-9'.-]+\s+){0,4}?(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Pl|Place|Ct|Court|Pkwy|Parkway|Ter|Terrace|Sq|Square|Hwy|Highway|Cir|Circle|Plaza|Row|Wharf|Pier|Broadway|Bowery)\b\.?/i;
    // A short message is address-like unless it is a drinks request: "need 1 bottle of rufino prosecco" at the address
    // question was geocoded ("I couldn't find that address") and the request was lost (Nov 30, DC on Slack).
    const REQ_SHAPED = /\b\d{1,4}\s*(?:x\s+)?(?:bottles?|btls?|cases?|packs?|cans?|six[- ]?packs?|12[- ]?packs?)\b|^\s*(?:i\s+)?(?:need|want|order|get me|looking for|do you have|can i get|add)\b/i;
    const strongAddr = !!require('./address-extract.js').findAddress(message) || STREET_W.test(message);
    let addrLike = strongAddr || (message.trim().split(/\s+/).length <= 8 && !REQ_SHAPED.test(message));
    let addrModelReq = false;   // the model read this message as a drinks request (held below, whatever its words)
    let addrRead = false;   // the turn reader read this message: its request / not-a-request decides, never the wording list below
    // The model decides between a short drinks request and an address (Nov 30, DC: "build it"): only for a short message with a
    // number and no street word, at an address question. Its reading: an add / drink kinds / proposal ask and no delivery
    // address = a request (held); a delivery address = address-like. REQ_SHAPED above is the fallback with no reading.
    if (!strongAddr && ['addr', 'addr_new'].includes(state.step) && message.trim().split(/\s+/).length <= 8 && /\b\d{1,6}\s+[A-Za-z]/.test(message)) {
      let fa = null; try { fa = await FR.factsFor(message, { qa: isQA }); } catch (e) {}
      if (fa) {
        const isReq = !fa.delivery_address && ((fa.adds && fa.adds.length) || (fa.drink_types && fa.drink_types.length) || fa.proposal_request || (fa.brand_choices && fa.brand_choices.length));
        const modelLike = fa.delivery_address ? true : isReq ? false : addrLike;
        if (modelLike !== addrLike) FR.gap('address_or_request', 'disagree', addrLike ? 'address' : 'request', modelLike ? 'address' : 'request', frCtx);
        console.log('[addr] the model read ' + JSON.stringify(message).slice(0, 60) + ' as ' + (modelLike ? 'an address' : 'a request') + (fa.delivery_address ? ' (' + JSON.stringify(fa.delivery_address).slice(0, 60) + ')' : ''));
        addrLike = modelLike;
        addrModelReq = !modelLike;
      }
    }
    // THE TURN READER decides address vs drinks request at the address question (rule 11): an address intent = address-like; a
    // request (list / event / search / proposal / edit) with no address = held as the request. The checks above are the fallback.
    if (['addr', 'addr_new'].includes(state.step)) {
      const trA = await readTurn(sessionKey, message);
      if (trA) {
        addrRead = true;
        const isAddr = readsIntent(trA, 'address'), isReq = !isAddr && readsIntent(trA, 'product_list', 'event_request', 'search', 'proposal', 'edit_basket', 'pick_option', 'saved_basket');
        if (isAddr && !addrLike) { console.log('[addr] the turn reader read an address (' + trA.intents.join('+') + ') — address-like'); addrLike = true; addrModelReq = false; }
        else if (isReq && addrLike && !strongAddr) { console.log('[addr] the turn reader read a request (' + trA.intents.join('+') + '), not an address — held'); addrLike = false; addrModelReq = true; }
        else if (isReq && !strongAddr && !addrModelReq) { console.log('[addr] the turn reader read a request (' + trA.intents.join('+') + ') — held'); addrModelReq = true; }
      }
    }
    if ((['addr', 'addr_new'].includes(state.step) || (state.orderStep === 'confirm' && (await modelDecides('addr', sessionKey, message, c => readsIntent(c, 'address'), () => /\b(address|deliver to|delivery location)\b/i.test(message)))))
        && /\b\d{1,6}\s+(?:[A-Za-z]|\d{1,3}(?:st|nd|rd|th)\b)/i.test(message) && !/^\s*(yes|yeah|yep|no|nope|same)\b[\s.!]*$/i.test(message)
        && (addrLike || (console.log('[addr] not geocoded — not address-like: ' + JSON.stringify(message).slice(0, 70)), false))) {   // only a BARE yes/no is skipped; 'no, use 11 Broadway...' is geocoded
      // The ADDRESS is the turn reader's address fact (rule 11): "no, use 11 Broadway, New York, NY" was stored as "no, 11 Broadway,
      // New York, NY 10004" (Dec 5, staging smoke) — the wording strip below took off "no, " and left "use", and the replace kept
      // the "no, ". The reading is checked (every word of it is in the message); the strip is the logged fallback with no reading.
      const trG = await readTurn(sessionKey, message);
      const rdAddr = String((trG && trG.facts && trG.facts.address) || '').trim();
      const msgWords = new Set((message.toLowerCase().match(/[a-z0-9]+/g) || []));
      const rdOk = rdAddr && /\d/.test(rdAddr) && (rdAddr.toLowerCase().match(/[a-z0-9]+/g) || []).every(w => msgWords.has(w));
      if (rdAddr && !rdOk) console.log('[addr] reader address not in the message, not used: ' + JSON.stringify(rdAddr).slice(0, 70));
      const addrText = rdOk ? rdAddr : message.replace(/^.*?\b(address|deliver to|delivery location|ship to)\b\s*(to|is|:)?\s*/i, '').replace(/^(no|nope|use|instead)[,.\s]+/i, '').trim();
      if (!rdOk) console.log('[addr] no reader address — wording fallback: ' + JSON.stringify(addrText).slice(0, 70));
      // Only an address (the reader read nothing else in the message): the message becomes the geocoded address, so no "no, use"
      // around it is stored. With a request in it too, only the address part is replaced (the request is still read after).
      const addrOnly = rdOk && trG.intents && trG.intents.length && trG.intents.every(i => i === 'address');
      const geo = await geocodeAddress(addrText);
      if (geo) {
        const hadZip = require('./address-extract.js').zipOf(message) || undefined;   // never the house number (Nov 19: 10900 NE 8th St ... WA 98004)
        if (!hadZip || hadZip === geo.zip) {
          console.log('[geocode]', JSON.stringify(addrText).slice(0, 60), '->', geo.formatted + (addrOnly ? ' (address only — the message is the address)' : ''));
          message = addrOnly ? geo.formatted : message.replace(addrText, geo.formatted);
          state.geocoded = { formatted: geo.formatted, zip: geo.zip, lat: geo.lat, lng: geo.lng };
        } else if (['addr', 'addr_new'].includes(state.step) && !addrMismatchKept && houseNo(addrText) && houseNo(geo.formatted) && houseNo(addrText) !== houseNo(geo.formatted)) {
          // Google answered with ANOTHER street address ("7 Times Square, NY 10036" -> Times Square Tower, "155 W 41st St, 10018";
          // Dec 9, DC on Slack: asked 3 times, then the floor was lost). That says nothing about the typed zip: kept as typed.
          console.log('[geocode] zip mismatch ' + hadZip + ' vs ' + geo.zip + ' — Google matched a different street address (' + geo.formatted + ', house no. ' + houseNo(geo.formatted) + ' vs ' + houseNo(addrText) + '): keeping the typed address');
          if (/\n/.test(message.trim())) message = message.trim().replace(/\s*\n\s*/g, ', ');   // one line, like a geocoded one
        } else if (['addr', 'addr_new'].includes(state.step) && !addrMismatchKept && await zipMismatchReal(geo, hadZip)) {
          // The street is somewhere else than the zip says. Ask, never store it silently (Nov 16, DC on Slack: "425 W 53rd St,
          // New York, NY 10105" — Google: 10019 — was accepted; the order went to the wrong street for a 10105 delivery).
          state.addrMismatch = { typed: message.trim(), formatted: geo.formatted, zip: geo.zip }; saveFlowState();
          console.log('[geocode] zip mismatch — asking the customer: typed ' + hadZip + ', Google ' + geo.zip + ' (' + geo.formatted + ')');
          const bM = format === 'slack' ? '*' : '';
          const rM = 'Just to check the address — I found ' + bM + geo.formatted + bM + ', which is in ' + geo.zip + ', not ' + hadZip + '. Is that the right place? Reply "yes" to use it, send the same address again to keep it as you typed it, or send the correct street address.';
          return res.json({ text: rM, response: rM });
        } else console.log('[geocode] zip mismatch, keeping typed address:', hadZip, 'vs', geo.zip);
      } else if (!require('./address-extract.js').zipOf(message) && ['addr', 'addr_new'].includes(state.step)) {
        // No match and no zip: ask specifically rather than repeating the generic prompt.
        const rG = 'I couldn\'t find that address — could you double-check the street number and city, or add the zip code? (e.g. "' + addrText + ', 10019")';
        return res.json({ text: rG, response: rG });
      }
    }
    if (state.step === 'addr_new') {
      // An email's address block: links, bold markers, the "Delivery Address:" label and a venue line above the street go
      // (address-extract.js cleanTyped; Nov 13: "*Delivery Address:891 Amsterdam Ave, New York, NY 10025" was stored).
      { const ct = require('./address-extract.js').cleanTyped(message, { fromStreet: true }); if (ct && ct !== message.trim() && /\d/.test(ct) && ct.split('\n').length <= 4) { console.log('[addr] address block cleaned: ' + JSON.stringify(message.slice(0, 80)) + ' -> ' + JSON.stringify(ct.slice(0, 80))); message = ct.replace(/\s*\n\s*/g, ', '); msgLower = message.toLowerCase(); } }
      // Strip a conversational prefix so "address is 425 W 53rd St" is stored as the
      // address, not the sentence (real bug: summary read "Delivery to: address is 425...").
      message = message.replace(/^\s*(?:my |the |our )?(?:new |delivery |shipping )?address(?: is|:)?\s*/i, '').replace(/^\s*(?:deliver(?: it)? to|ship(?: it)? to|send(?: it)? to)\s*:?\s*/i, '').trim();
      // The zip, never a 5-digit house number (Nov 19, DC on Slack: "10900 NE 8TH STE 525 Bellevue, WA 98004" -> "we don't
      // have a store serving the 10900 zip code"; address-extract.js zipOf).
      const zipA = require('./address-extract.js').zipOf(message);
      if (zipA) {
        const candidateZip = zipA;
        const coverage = await checkStoreCoverage(candidateZip);
        if (coverage && coverage.store_count === 0) {
          const noStoreMsg = `Sorry, it looks like we don't currently have a store serving the ${candidateZip} zip code, so I'm unable to fulfill orders there yet. I'd recommend reaching out to our support team at bevvi-support@getbevvi.com — they can look into delivery options for your area. Would you like to try a different delivery address?`;
          return res.json({ text: noStoreMsg, response: noStoreMsg });
        }
        // A zip alone is not a delivery address. Real bug: "90210" was accepted ("Got it —
        // delivering to 90210") and the order would have gone out with no street.
        // A numbered street counts ("1345 6th Ave"; Nov 16, DC on Slack: Google turned "1345 Avenue of the Americas" into
        // "1345 6th Ave, New York, NY 10105" and this check, wanting a LETTER after the house number, asked for the street 4x).
        if (!/\b\d{1,6}\s+(?:[A-Za-z]|\d{1,3}(?:st|nd|rd|th)\b)/i.test(message.replace(new RegExp('\\b' + candidateZip + '(-\\d{4})?\\b', 'g'), ''))) {
          console.log('[addr] zip only, no street — asking for the street address: ' + JSON.stringify(message).slice(0, 60));
          // The example is a street only — a full example address carrying the customer's zip was pasted back as their address
          // (Nov 16, DC on Slack: "425 W 53rd St, New York, NY 10105").
          const askS = 'Thanks — I need the full street address for delivery. What\'s the street number and name in ' + candidateZip + '? (for example: 350 5th Ave)';
          return res.json({ text: askS, response: askS });
        }
        state.zip = candidateZip;
        state.address = message;
        state.addrConfirmed = true;
        state.step = 'ready';
        // Save to GBrain
        if (email) {
          try {
            const d2c = await getD2CSession(email) || {};
            await saveD2CSession(email, Object.assign({}, d2c, { delivery_address: message, delivery_zip: state.zip }));
          } catch(e) {}
        }
        // Always ECHO the accepted address (QA caught the reply falling through to the LLM's
        // generic greeting with no address shown). If the customer had typed a request
        // before giving the address, replay it with the confirmation on top.
        saveFlowState();
        let addrOk = 'Got it — delivering to ' + state.address + '.';
        if (state.heldFeeSaid) { addrOk += ' ' + state.heldFeeSaid.charAt(0).toUpperCase() + state.heldFeeSaid.slice(1) + ' will be on your proposal.'; state.heldFeeSaid = null; }
        if (state.pendingIntent) {
          const pend = state.pendingIntent; state.pendingIntent = null; saveFlowState();
          message = pend;
          { const _jA = res.json.bind(res); res.json = (payload) => { try { if (payload && typeof payload.text === 'string') { payload.text = addrOk + '\n\n' + payload.text; payload.response = addrOk + '\n\n' + (payload.response || ''); } } catch (e) {} return _jA(payload); }; }
        } else {
          const rOk = addrOk + ' How can I help you today?';
          return res.json({ text: rOk, response: rOk });
        }
      } else {
        // Not an address. A request ("I want some beer") is held and replayed after the
        // address, as at the age gate; anything else gets a concrete example, not the same line.
        // Digits are fine when the message isn't address-like ("revise the package ... 150 guests, $1,500"; Oct 7).
        const looksLikeRequest = (!/\d/.test(message) || !addrLike) && message.split(/\s+/).length >= 2 && /\b(want|need|order|looking|do you|have|show|price|how much|bottles?|wine|beer|vodka|tequila|whiskey|bourbon|champagne|spirits|party|event|recommend|package|guests?|budget|revise|add|change)\b/i.test(message);
        if ((addrRead ? addrModelReq : looksLikeRequest) && !state.pendingIntent && !freshTurn) {   // the model decides (rule 11); the word list only with no reading
          state.pendingIntent = message; saveFlowState();
          console.log('[addr] request at the address step — held for after the address: ' + JSON.stringify(message).slice(0, 70));
          const askR = 'Happy to help with that — first, what\'s your delivery address? (street, city, state and zip, e.g. "425 W 53rd St, New York, NY 10019" — or an airport code + FBO, e.g. "Atlantic Aviation KTEB")';
          return res.json({ text: askR, response: askR });
        }
        console.log('[addr] no address in reply — asking with an example: ' + JSON.stringify(message).slice(0, 60));
        const ask = 'To deliver, I need a street address — street, city, state and zip (e.g. "425 W 53rd St, New York, NY 10019"), or an airport code + FBO (e.g. "Atlantic Aviation KTEB"). Where should we deliver?';
        return res.json({ text: ask, response: ask });
      }
    }

    // ── STATE: addr (has saved address, needs confirmation) ────────────────
    if (state.step === 'addr') {
      if (yesWords.some(w => msgLower.includes(w))) {
        const coverage = await checkStoreCoverage(state.zip);
        if (coverage && coverage.store_count === 0) {
          state.step = 'addr_new';
          state.pendingIntent = null;
          const noStoreMsg = `Sorry, it looks like we don't currently have a store serving the ${state.zip} zip code on file. Could you provide a different delivery address? Or reach out to bevvi-support@getbevvi.com for help.`;
          return res.json({ text: noStoreMsg, response: noStoreMsg });
        }
        state.addrConfirmed = true;
        state.step = 'ready';
        // Replay pending intent if any
        if (state.pendingIntent) {
          const pending = state.pendingIntent;
          state.pendingIntent = null;
          const fp = fingerprint(pending);
          state.lastFingerprint = fp;
          state.lastZip = state.zip;
          const gbrainContext = email ? await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '') : '';
          context.saved_zip = state.zip;
          const addrRule = `\n\n## DELIVERY\nZip: ${state.zip}. Address: ${state.address}. Use this zip for ALL ShoppingAgent calls. Never ask about address or age.`;
          let reply = await callRachel({ sessionKey, message: pending, context, format, gbrainContext, addressRule: addrRule, email });
          // Apply the same CTA logic as the main flow, since this replay path bypasses it otherwise
          const replayHasProposal = reply.toLowerCase().includes('your proposal') || reply.includes('proposals/bevvi-proposal') || reply.includes('download proposal');
          // Case-insensitive: replies say "Product Total" / "Estimated Grand Total" (title
          // case), which the old lowercase substring checks never matched — so packageShown
          // stayed false and the deterministic mixer-decline gate never fired on the
          // first "no" (real bug: "no" to mixers re-displayed the package twice).
          const replayIsEventPackage = /product total|estimated (grand )?total|grand total/i.test(reply);
          const replayIsSingleProduct = !replayIsEventPackage && reply.includes('$') && (reply.match(/\d+ML/i) !== null || reply.match(/\d+L\b/) !== null) && reply.split('$').length <= 3;
          const replayCtaPatterns = [
            'place the order', 'place an order', 'placing the order', 'placing an order',
            'pdf proposal', 'generate a proposal', 'generate the proposal',
            'make any changes', 'any changes', 'anything else', 'would you like to',
            'shall i', 'let me know if'
          ];
          const replayHasCTA = reply.trim().endsWith('?') || replayCtaPatterns.some(p => reply.toLowerCase().includes(p));
          if (replayIsEventPackage || replayIsSingleProduct) state.packageShown = true;
          if (replayHasProposal) { state.packageShown = false; state.mixerAsked = false; state.mixerAnswered = false; }
          const replayHasMixerQuestion = reply.toLowerCase().includes('add mixers') || reply.toLowerCase().includes('mixers, water, soda');
          if (replayHasMixerQuestion) state.mixerAsked = true;
          if (!replayHasCTA && !replayHasProposal && !replayHasMixerQuestion && (state.packageShown || replayIsEventPackage || reply.includes('$'))) {
            if (replayIsEventPackage && !state.mixerAsked) {
              reply += '\n\nWould you also like to add mixers, water, soda, ice, or cups?';
              state.mixerAsked = true;
            } else if (!replayIsEventPackage || state.mixerAnswered || state.mixerAsked) {
              const replayCaps = getCapabilities(format);
              const replayCtaActions = [];
              if (replayCaps.can_place_order) replayCtaActions.push(format === 'slack' ? '*place the order*' : 'place the order');
              if (replayCaps.can_generate_proposal) replayCtaActions.push(format === 'slack' ? '*generate a PDF proposal*' : 'generate a PDF proposal');
              if (replayCtaActions.length > 0) {
                reply += '\n\nWould you like to ' + replayCtaActions.join(' or ') + ', or make any changes?';
              } else {
                reply += '\n\nWould you like to make any changes, or is there anything else I can help with?';
              }
            }
          }
          saveFlowState();
          const prefix = `Got it! Delivering to ${state.address}.\n\n`;
          return res.json({ text: prefix + reply, response: prefix + reply });
        }
        const ok = `Got it! Delivering to ${state.address}. How can I help you today?`;
        return res.json({ text: ok, response: ok });
      } else if (!/\b\d{5}\b/.test(message) && (await modelDecides('addr', sessionKey, message, c => READ_NO(c) && !readsIntent(c, 'address'), () => noWords.some(w => msgLower === w || msgLower.startsWith(w + ' '))))) {
        // Only a BARE no asks again. 'No, use 100 Federal St, Boston, MA 02110' carries the
        // answer — the zip branch below handles it in one turn (real case: it re-asked).
        state.step = 'addr_new';
        // Keep pendingIntent as-is so the original request can still be replayed once a new address is confirmed
        const ask = 'No problem! What is your delivery address? (Include street, city, state, and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB)';
        return res.json({ text: ask, response: ask });
      } else if (require('./address-extract.js').zipOf(message)) {
        // Customer provided a brand-new address directly (with or without "no" framing) — treat it as a new address instead of re-asking
        const candidateZip = require('./address-extract.js').zipOf(message);
        const coverage = await checkStoreCoverage(candidateZip);
        if (coverage && coverage.store_count === 0) {
          const noStoreMsg = `Sorry, it looks like we don't currently have a store serving the ${candidateZip} zip code, so I'm unable to fulfill orders there yet. I'd recommend reaching out to our support team at bevvi-support@getbevvi.com. Would you like to try a different delivery address?`;
          return res.json({ text: noStoreMsg, response: noStoreMsg });
        }
        state.zip = candidateZip;
        state.address = message;
        state.addrConfirmed = true;
        state.step = 'ready';
        if (email) {
          try {
            const d2c = await getD2CSession(email) || {};
            await saveD2CSession(email, Object.assign({}, d2c, { delivery_address: message, delivery_zip: state.zip }));
          } catch(e) {}
        }
        if (state.pendingIntent) {
          const pending = state.pendingIntent;
          state.pendingIntent = null;
          const fp = fingerprint(pending);
          state.lastFingerprint = fp;
          state.lastZip = state.zip;
          const gbrainContext = email ? await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '') : '';
          context.saved_zip = state.zip;
          const addrRule = `\n\n## DELIVERY\nZip: ${state.zip}. Address: ${state.address}. Use this zip for ALL ShoppingAgent calls. Never ask about address or age.`;
          let reply = await callRachel({ sessionKey, message: pending, context, format, gbrainContext, addressRule: addrRule, email });
          const replayHasProposal = reply.toLowerCase().includes('your proposal') || reply.includes('proposals/bevvi-proposal') || reply.includes('download proposal');
          // Case-insensitive: replies say "Product Total" / "Estimated Grand Total" (title
          // case), which the old lowercase substring checks never matched — so packageShown
          // stayed false and the deterministic mixer-decline gate never fired on the
          // first "no" (real bug: "no" to mixers re-displayed the package twice).
          const replayIsEventPackage = /product total|estimated (grand )?total|grand total/i.test(reply);
          const replayIsSingleProduct = !replayIsEventPackage && reply.includes('$') && (reply.match(/\d+ML/i) !== null || reply.match(/\d+L\b/) !== null) && reply.split('$').length <= 3;
          const replayCtaPatterns = [
            'place the order', 'place an order', 'placing the order', 'placing an order',
            'pdf proposal', 'generate a proposal', 'generate the proposal',
            'make any changes', 'any changes', 'anything else', 'would you like to',
            'shall i', 'let me know if'
          ];
          const replayHasCTA = reply.trim().endsWith('?') || replayCtaPatterns.some(p => reply.toLowerCase().includes(p));
          if (replayIsEventPackage || replayIsSingleProduct) state.packageShown = true;
          if (replayHasProposal) { state.packageShown = false; state.mixerAsked = false; state.mixerAnswered = false; }
          const replayHasMixerQuestion = reply.toLowerCase().includes('add mixers') || reply.toLowerCase().includes('mixers, water, soda');
          if (replayHasMixerQuestion) state.mixerAsked = true;
          if (!replayHasCTA && !replayHasProposal && !replayHasMixerQuestion && (state.packageShown || replayIsEventPackage || reply.includes('$'))) {
            if (replayIsEventPackage && !state.mixerAsked) {
              reply += '\n\nWould you also like to add mixers, water, soda, ice, or cups?';
              state.mixerAsked = true;
            } else if (!replayIsEventPackage || state.mixerAnswered || state.mixerAsked) {
              const replayCaps = getCapabilities(format);
              const replayCtaActions = [];
              if (replayCaps.can_place_order) replayCtaActions.push(format === 'slack' ? '*place the order*' : 'place the order');
              if (replayCaps.can_generate_proposal) replayCtaActions.push(format === 'slack' ? '*generate a PDF proposal*' : 'generate a PDF proposal');
              if (replayCtaActions.length > 0) {
                reply += '\n\nWould you like to ' + replayCtaActions.join(' or ') + ', or make any changes?';
              } else {
                reply += '\n\nWould you like to make any changes, or is there anything else I can help with?';
              }
            }
          }
          saveFlowState();
          const prefix = `Got it! Delivering to ${state.address}.\n\n`;
          return res.json({ text: prefix + reply, response: prefix + reply });
        }
        const ok = `Got it! Delivering to ${state.address}. How can I help you today?`;
        return res.json({ text: ok, response: ok });
      } else {
        // Store intent and ask for address confirmation (only if not already set, so we don't lose the original request)
        if (!state.pendingIntent) {
          state.pendingIntent = message;
        }
        const addrQ = `I have your delivery address on file as ${state.address} — shall I use this for your order?`;
        return res.json({ text: addrQ, response: addrQ });
      }
    }

    // ── STATE: ready — check if we need address confirmation first ─────────
    if (state.step === 'ready' && !state.addrConfirmed && state.address) {
      state.step = 'addr';
      state.pendingIntent = message;
      const addrQ = `I have your delivery address on file as ${state.address} — shall I use this for your order?`;
      return res.json({ text: addrQ, response: addrQ });
    }

    // ── CHECK AGAIN (Nov 30, DC on Slack): "do you have Kin Euphorics" -> not carried; DC added it to the catalog (OpenClaw,
    // 20:36 UTC); "check again" at 20:41 got "I've already searched twice and the result is the same" with NO search. A
    // "check again / search again / it's in stock / it just got added" within 30 min of a not-found search runs that
    // request again (the catalog changes) and the model is told to search, never to refuse.
    if (state.step === 'ready' && !state.orderStep && state.notFoundAsk && state.notFoundAsk.message && Date.now() - state.notFoundAsk.at < 30 * 60e3 &&
        await (async () => {   // the model decides "look again" (rule 11); recheck.js's words are the fallback with no reading
          const p = require('./recheck.js').isRecheck(message), tr = await readTurn(sessionKey, message);
          if (!tr) return p;
          if (tr.asks.search_again !== !!p) console.log('[recheck] the model read ' + (tr.asks.search_again ? 'a search-again ask' : 'no search-again ask') + ', the patterns ' + (p ? 'one' : 'none') + ' — the model decides');
          return tr.asks.search_again;
        })()) {
      const nfR = state.notFoundAsk;
      console.log('[recheck] ' + JSON.stringify(message) + ' — searching again for the earlier not-found request: ' + JSON.stringify(nfR.message).slice(0, 120));
      state.recheckSearch = nfR.message;
      message = nfR.message; msgLower = message.toLowerCase().trim().replace(/\*/g, '').replace(/_/g, '');
    }

    // ── SAVED BASKETS (saved-baskets.js; DC, Nov 20: "save a basket and name it and later retrieve it ... list the basket
    // and date it was created"). In code, every /chat channel, before the classifier / edit reader / LLM. Kept per customer
    // email (all their channels). Load = the cart again, each line re-checked at the store serving this address.
    if (state.step === 'ready' && state.orderStep !== 'placing' && !/^__/.test(message)) {
      const SB = require('./saved-baskets.js');
      const who = email || ('session:' + sessionKey);
      // THE MODEL DECIDES (rule 11): a saved-basket command and its name come from the turn reader (saved_basket {action, name});
      // the name must be in the customer's words. SB.parse is the fallback with no reading.
      const sbP = SB.parse(message), trSB = await readTurn(sessionKey, message);
      let sbCmd = sbP, sbClaimGuard = false;
      if (trSB) {
        const sbR = readsIntent(trSB, 'saved_basket') ? trSB.saved_basket : null;
        if (!sbR) sbCmd = null;
        else {
          let nmR = SB.cleanName(SB.unwrap(sbR.name || ''));
          const nzS = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
          if (nmR && nzS(SB.unwrap(message)).indexOf(nzS(nmR)) < 0) { console.log('[saved-basket] the model\'s name ' + JSON.stringify(nmR) + ' is not in the message — ' + (sbP && sbP.kind === sbR.action ? 'the patterns\' name used' : 'no name')); nmR = sbP && sbP.kind === sbR.action ? sbP.name : ''; }
          if (nmR && sbP && sbP.kind === sbR.action && sbP.name && sbP.name.toLowerCase().includes(nmR.toLowerCase()) && sbP.name.length > nmR.length) nmR = sbP.name;   // the whole name as typed (a Slack link label inside it)
          sbCmd = sbR.action === 'list' ? { kind: 'list' } : { kind: sbR.action, name: nmR, explicit: true };
          if ((sbR.action === 'load' || sbR.action === 'delete') && nmR && !SB.find(who, nmR).entry && !(sbP && sbP.kind === sbR.action)) { console.log('[saved-basket] the model read ' + sbR.action + ' ' + JSON.stringify(nmR) + ' but no saved basket has that name — not a saved-basket command'); sbCmd = null; }
          if ((sbR.action === 'load' || sbR.action === 'delete') && !nmR) sbCmd = { kind: 'list' };
        }
        if (JSON.stringify(sbCmd && [sbCmd.kind, sbCmd.name || '']) !== JSON.stringify(sbP && [sbP.kind, sbP.name || ''])) console.log('[saved-basket] the model read ' + JSON.stringify(sbCmd) + ', the patterns ' + JSON.stringify(sbP) + ' — the model decides');
      }
      if (!sbCmd && state.pendingSaveName) {
        let nmA = (Date.now() - (state.pendingSaveName.at || 0) < 30 * 60000) ? SB.nameAnswer(message) : '';
        if (nmA && trSB) {   // the model decides whether the message answers "what should I call it?" (rule 11)
          const ansR = readsIntent(trSB, 'answer') && !readsIntent(trSB, 'product_list', 'edit_basket', 'question', 'search', 'event_request') ? SB.cleanName(SB.unwrap(trSB.answer || '')) : '';
          if (!ansR) { console.log('[saved-basket] the model read ' + trSB.intents.join('+') + ' — not the basket\'s name'); nmA = ''; }
          else if (ansR !== nmA && !nmA.toLowerCase().includes(ansR.toLowerCase()) && String(SB.unwrap(message)).toLowerCase().includes(ansR.toLowerCase())) { console.log('[saved-basket] name: the model read ' + JSON.stringify(ansR) + ', the patterns ' + JSON.stringify(nmA) + ' — the model decides'); nmA = ansR; }
        }
        state.pendingSaveName = null; saveFlowState();
        if (nmA) sbCmd = { kind: 'save', name: nmA };
        else {
          console.log('[saved-basket] name question NOT answered — ' + JSON.stringify(message.slice(0, 60)) + ' goes on as a normal message');
          sbClaimGuard = true;
        }
      } else if (!sbCmd && (trSB ? (readsIntent(trSB, 'saved_basket') && !!trSB.saved_basket && trSB.saved_basket.action === 'save') : SB.asksSave(message))) {
        // Dec 3 (DC on Slack): "save the basket *EY - May 5 2027 - v2*" was not read as a save; the model said "saved" twice and
        // nothing was saved. Any save wording the code didn't take gets the same guard.
        console.log('[saved-basket] save wording NOT read as a command — ' + JSON.stringify(message.slice(0, 80)) + ' goes on; a "saved" claim in the reply will be replaced');
        sbClaimGuard = true;
      }
      if (sbClaimGuard) {
        {
          // Only the code saves. A reply that still says the basket was saved (Nov 20: "Saved! Your basket "WAT" is ready to
          // go" with nothing saved) has that paragraph replaced by the name question again.
          const savedBefore = SB.list(who).length;
          const _jS = res.json.bind(res);
          res.json = (payload) => {
            try {
              if (payload && typeof payload.text === 'string' && SB.claimsSaved(payload.text) && SB.list(who).length === savedBefore) {
                const ask = 'I haven\'t saved the basket yet — what name would you like for it? (e.g. "Holiday Party")';
                const fix = (t) => { const paras = String(t || '').split(/\n\s*\n/); const i = paras.findIndex(p => SB.claimsSaved(p)); if (i >= 0) paras[i] = ask; return paras.filter((p, j) => j === i || !SB.claimsSaved(p)).join('\n\n'); };
                payload.text = fix(payload.text); if (typeof payload.response === 'string') payload.response = fix(payload.response);
                const stS = flowState[sessionKey]; if (stS) { stS.pendingSaveName = { at: Date.now() }; saveFlowState(); }
                console.log('[saved-basket] reply said the basket was saved but nothing was saved — REPLACED with the name question');
              }
            } catch (e) {}
            return _jS(payload);
          };
        }
      }
      const sbReply = (t) => { recordTurn(sessionKey, message, t, false); return res.json({ text: t, response: t }); };
      const cartNow = () => { try { return JSON.parse(state.lastLineItems || '[]'); } catch (e) { return []; } };
      if (sbCmd && sbCmd.kind === 'list') {
        console.log('[saved-basket] list for ' + who + ': ' + SB.list(who).length + ' basket(s)');
        return sbReply(SB.listText(who));
      }
      if (sbCmd && sbCmd.kind === 'save') {
        // An order placed in this session clears the cart; "save the basket" right after it saves THAT order's lines (Dec 4, DC on
        // Slack after the iCapital order: "save the basket" x3 got "What else can I get you?", "I'm not able to save baskets", then
        // "your cart is empty" — F-0401). Only while the placed order is open in the session (placedForReader), within 24h.
        let itemsS = cartNow(), fromPlaced = null;
        if (!itemsS.length) {
          const poS = placedForReader(state);
          if (poS && poS.lines.length && state.placedOrder.placedAt && Date.now() - state.placedOrder.placedAt < 24 * 3600000) {
            itemsS = poS.lines; fromPlaced = poS.id;
            console.log('[saved-basket] cart empty — saving the order just placed (' + poS.id + '): ' + itemsS.length + ' line(s)');
          }
        }
        if (!itemsS.length) { console.log('[saved-basket] save NOT done — the cart is empty'); return sbReply('Your cart is empty right now, so there\'s nothing to save yet. Add some drinks and then say "save this basket as <name>".'); }
        if (!sbCmd.name) {
          state.pendingSaveName = { at: Date.now() }; saveFlowState();
          console.log('[saved-basket] save asked with no name — asking for one');
          return sbReply('Happy to save it. What would you like to call this basket? (e.g. "Holiday Party")');
        }
        try {
          const BEV = require('./basket-event.js'), evS = BEV.eventOf(state);
          const { entry, replaced } = SB.save(who, sbCmd.name, itemsS, { event: evS, zip: state.zip || '', address: state.address || '', client: state.savedClientName || '', fees: state.proposalOpts && Object.keys(state.proposalOpts).length ? state.proposalOpts : null, tax_exempt: !!state.taxExempt, channel: format || '', session: sessionKey });
          console.log('[saved-basket] ' + (replaced ? 'UPDATED' : 'saved') + ' "' + entry.name + '" for ' + who + ': ' + itemsS.length + ' line(s), ' + SB.money(entry.total) + (state.zip ? ', zip ' + state.zip : '') + ', event: ' + (entry.event ? JSON.stringify(entry.event) : 'none known'));
          const evTxtS = BEV.text(entry.event);
          return sbReply((replaced ? 'Updated your saved basket *' + entry.name + '* (first saved ' + SB.fmtDate(entry.created_at) + ')' : 'Saved your basket as *' + entry.name + '*') +
            ' — ' + itemsS.length + ' item' + (itemsS.length === 1 ? '' : 's') + ', ' + SB.money(entry.total) + ' product total.\n\n' + itemsS.map(SB.lineText).join('\n') +
            (evTxtS ? '\n\nSaved with the event: ' + evTxtS + '.' : '') +
            '\n\nSay "load ' + entry.name + '" any time to bring it back, or "show my saved baskets" to see them all. ' +
            (fromPlaced ? 'These are the lines of order #' + fromPlaced + ', which is already placed — nothing about it changed.' : 'Your cart is unchanged — would you like to place the order, generate a PDF proposal, or keep editing?'));
        } catch (e) { console.log('[saved-basket] save FAILED: ' + e.message); return sbReply('Sorry — I couldn\'t save that basket just now. Please try again in a moment.'); }
      }
      if (sbCmd && (sbCmd.kind === 'load' || sbCmd.kind === 'delete')) {
        const f = SB.find(who, sbCmd.name);
        if (!f.entry) {
          if (f.matches.length > 1) { console.log('[saved-basket] ' + sbCmd.kind + ' "' + sbCmd.name + '" — ' + f.matches.length + ' names fit, asked which'); return sbReply('A few saved baskets fit "' + sbCmd.name + '": ' + f.matches.map(b => '"' + b.name + '"').join(', ') + '. Which one?'); }
          if (sbCmd.explicit) {
            console.log('[saved-basket] ' + sbCmd.kind + ' "' + sbCmd.name + '" — no saved basket by that name for ' + who);
            const names = SB.namesText(who);
            return sbReply('I don\'t have a saved basket called "' + sbCmd.name + '".' + (names ? ' Your saved baskets: ' + names + '.' : ' You haven\'t saved any baskets yet — say "save this basket as <name>" when your cart is ready.'));
          }
          console.log('[saved-basket] "' + sbCmd.name + '" is not a saved basket name and the message didn\'t say "saved" — NOT a saved-basket command, goes on');
          sbCmd = null;
        } else if (sbCmd.kind === 'delete') {
          SB.remove(who, f.entry.name);
          console.log('[saved-basket] deleted "' + f.entry.name + '" for ' + who);
          return sbReply('Deleted your saved basket *' + f.entry.name + '* (saved ' + SB.fmtDate(f.entry.created_at) + '). Your current cart is unchanged.');
        } else {
          const e = f.entry, before = cartNow().length;
          const items = JSON.parse(JSON.stringify(e.items || []));
          // Each line re-checked at the store that serves THIS address: price now, still carried (stock 0 = out), relinked
          // to this store's product (a basket saved for another zip is matched by UPC / name + size).
          const nzS = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const changes = [], gone = [], unchecked = [], short = [];
          const STOCKM = require('./stock.js');
          const catOf = c => /spirit|liquor/i.test(c || '') ? 'liquor' : /wine/i.test(c || '') ? 'wine' : /beer/i.test(c || '') ? 'beer' : '';
          const kept = [];
          // Out of stock / short lines and their alternatives, numbered across the reply.
          const sbStockText = (sh) => {
            if (!sh.length) return '';
            let n = 0, any = false;
            const parts = sh.map(x => {
              const head = x.available > 0
                ? '• ' + x.li.name + ' — only ' + x.available + ' in stock (you saved ' + x.asked + '), so the cart has ' + x.available + '.'
                : '• ' + x.li.name + ' — out of stock right now (you saved ' + x.asked + '), so it isn\'t in the cart.';
              if (!(x.options || []).length) return head + ' I found nothing similar in stock.';
              any = true;
              return head + ' Similar, in stock:\n' + x.options.map(o => '   ' + (++n) + '. ' + o.name + ' — ' + SB.money(o.price)).join('\n');
            });
            return '\n\nOut of stock or short at this store:\n' + parts.join('\n') + (any ? '\n\nReply with a number and I\'ll add that one for the missing bottles.' : '');
          };
          if (state.zip) {
            const checks = await Promise.all(items.map(li => catalogSearch(state.zip, li.name, catOf(li.category)).then(rows => ({ li, rows }), err => ({ li, err }))));
            for (const { li, rows, err } of checks) {
              if (err) { unchecked.push(li.name); kept.push(li); continue; }
              const hit = rows.find(r => li.product_id && r.product_id === li.product_id) || rows.find(r => li.upc && r.upc && String(r.upc) === String(li.upc)) ||
                rows.find(r => nzS(r.name) === nzS(li.name) && (!li.size || !r.size || nzS(r.size) === nzS(li.size)));
              const askedQ = SB.qtyOf ? SB.qtyOf(li) : (Number(li.qty || li.quantity) || 1);
              if (!hit) { gone.push(li.name); short.push({ li, asked: askedQ, available: 0 }); REMOVED.record(state, [{ name: li.name, qty: askedQ }]); state.notFoundAsk = { message: 'Do you have ' + gone.join(' and ') + '?', at: Date.now() }; console.log('[saved-basket] load "' + e.name + '": ' + li.name + ' NOT carried / out of stock at the store for ' + state.zip + ' — left out'); continue; }
              const was = parseFloat(li.price) || 0, now = parseFloat(hit.price) || 0;
              if (now > 0 && Math.abs(now - was) >= 0.005) { changes.push(li.name + ': ' + SB.money(was) + ' → ' + SB.money(now)); li.price = now; }
              Object.assign(li, { product_id: hit.product_id || li.product_id, upc: hit.upc || li.upc, establishmentId: hit.establishmentId || li.establishmentId, url: hit.url || li.url });
              // Stock (stock.js: unknown = enough, 0 = out): fewer than the basket's quantity -> what the store has, the rest offered.
              const haveQ = STOCKM.inv(Object.assign({}, hit, { inventory: hit.in_stock }));
              if (haveQ !== null && haveQ < askedQ) {
                short.push({ li: Object.assign({}, li), asked: askedQ, available: haveQ });
                console.log('[saved-basket] load "' + e.name + '": ' + li.name + ' — the store has ' + haveQ + ' of the ' + askedQ + ' saved' + (haveQ ? ', kept at ' + haveQ : ', left out'));
                if (!haveQ) continue;
                li.qty = haveQ; li.quantity = haveQ;
              }
              kept.push(li);
            }
          } else kept.push(...items);
          // Alternatives for what is out of stock / short (DC, Nov 21: "if not offer alternatives and mention those items are
          // out of stock"): up to 3 similar products in stock per line (stock.similar: same type, size, grape, flavour, price
          // 0.5-1.6x, else any price), numbered across the reply; a number adds that one for the rest (STOCK PICK).
          const offersL = [];
          if (short.length) {
            const rowsOf = (ps) => (ps || []).map(p => Object.assign({}, p, { inventory: p.in_stock, sizeStr: p.size }));
            await Promise.all(short.map(async (sh) => {
              const need = sh.asked - sh.available;
              try {
                // The grape the line names is searched first ("white wine" returned Champagne / Riesling, which similar() then
                // rejects for a Sauvignon Blanc), then the type.
                const ex = kept.map(k => k.name);
                const grapesL = require('./search-match.js').grapesOf(String(sh.li.name || ''));
                const terms = [grapesL.length ? grapesL.join(' ') : '', STOCKM.termFor(sh.li)].filter((x, i, a) => x && a.indexOf(x) === i);
                let rows = [], sim = [];
                for (const term of terms) {
                  rows = rowsOf(await catalogSearch(state.zip, term, catOf(sh.li.category)));
                  sim = STOCKM.similar(sh.li, rows, need, { exclude: ex });
                  if (sim.length) break;
                }
                if (!sim.length) { sim = STOCKM.similar(sh.li, rows, need, { exclude: ex, anyPrice: true }); if (sim.length) console.log('[saved-basket] similar for ' + sh.li.name + ' widened to any price'); }
                sh.options = sim.slice(0, 3).map(r => ({ name: r.name, price: Number(r.price) || 0, size: r.size || '', url: r.url || '', product_id: r.product_id || '', upc: r.upc || '', establishmentId: r.establishmentId || '', category: r.category || '' }));
              } catch (er) { sh.options = []; console.log('[saved-basket] similar search FAILED for ' + sh.li.name + ': ' + er.message); }
              sh.need = need;
              console.log('[saved-basket] ' + sh.li.name + ': ' + sh.options.length + ' similar offered for ' + need + ' (' + sh.options.map(o => o.name).join(' | ') + ')');
            }));
            for (const sh of short) if (sh.options.length) offersL.push({ for: sh.li.name, need: sh.need, options: sh.options, replaces: !sh.available });
          }
          if (!kept.length) {
            console.log('[saved-basket] load "' + e.name + '" NOT done — none of its ' + items.length + ' line(s) are carried at the store for ' + state.zip);
            state.pendingStock = offersL.length ? { offers: offersL, at: Date.now(), global: true } : null; saveFlowState();
            return sbReply((sbAddrNote ? sbAddrNote + '\n\n' : '') + 'I found your saved basket *' + e.name + '*, but none of its items are in stock at the store that delivers to ' + (state.address || state.zip) + ' right now.' + sbStockText(short) + (offersL.length ? '' : ' Your cart is unchanged.'));
          }
          if (before || state.orderStep || state.proposalStep || state.lastProposalUrl) clearCart(state, email, format, 'saved basket "' + e.name + '" loaded');
          state.lastLineItems = JSON.stringify(kept); state.pendingSubstitutes = []; state.pendingAddOffer = null; state.pendingQtyFor = null; state.lastCta = null;
          if (e.client) state.savedClientName = SB.cleanClient(e.client);
          if (e.fees) { state.proposalOpts = Object.assign({}, e.fees); state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: state.proposalOpts }); }
          if (e.tax_exempt) state.taxExempt = true;
          let evSetL = []; try { evSetL = require('./basket-event.js').restore(state, e.event); } catch (er) { console.log('[saved-basket] event NOT restored: ' + er.message); }
          if (e.event) console.log('[saved-basket] load "' + e.name + '": event ' + JSON.stringify(e.event) + (evSetL.length ? ' — restored: ' + evSetL.join(', ') : ' — the conversation already had its own values'));
          saveFlowState();
          try { if (email) saveBasket(email, state.lastLineItems, '', format || 'slack').catch(() => {}); } catch (er) {}
          console.log('[saved-basket] loaded "' + e.name + '" for ' + who + ' (saved ' + e.created_at + '): ' + kept.length + '/' + items.length + ' line(s)' + (gone.length ? ', left out: ' + gone.join(' | ') : '') + (changes.length ? ', repriced: ' + changes.join(' | ') : '') + (unchecked.length ? ', NOT checked (search failed): ' + unchecked.join(' | ') : '') + (before ? ', replaced a ' + before + '-line cart' : ''));
          const tot = SB.totalOf(kept);
          const otherStore = e.zip && state.zip && e.zip !== state.zip;
          state.pendingStock = offersL.length ? { offers: offersL, at: Date.now(), global: true } : null; saveFlowState();
          const rL = (sbAddrNote ? sbAddrNote + '\n\n' : '') + 'Loaded your saved basket *' + e.name + '* (saved ' + SB.fmtDate(e.created_at) + (SB.fmtDate(e.updated_at) !== SB.fmtDate(e.created_at) ? ', updated ' + SB.fmtDate(e.updated_at) : '') + ')' +
            (before ? ' — it replaces the ' + before + ' item' + (before === 1 ? '' : 's') + ' that were in your cart' : '') + '.\n\n' +
            (otherStore ? 'It was saved for delivery to ' + e.zip + '; I matched it to the store that delivers to ' + state.zip + '.\n\n' : '') +
            (e.event ? 'Event: ' + require('./basket-event.js').text(e.event) + '\n\n' : '') +
            kept.map(SB.lineText).join('\n') + '\n\nProduct total: ' + SB.money(tot) +
            (changes.length ? '\n\nPrices that changed since you saved it:\n' + changes.map(c => '• ' + c).join('\n') : '') +
            sbStockText(short) +
            (unchecked.length ? '\n\nI couldn\'t re-check the current price of: ' + unchecked.join('; ') + '.' : '') +
            '\n\nWould you like to place the order, generate a PDF proposal, or make any changes?';
          return sbReply(rL);
        }
      }
    }

    // ── A KEPT PROPOSAL comes back (kept-proposal.js; DC, Nov 11) ──────────────
    // Empty cart, no proposal in this conversation, and the message names the proposal kept from the last one (its client,
    // "the proposal"): its lines, client, date and fees are the cart again, so "add the following to iCapital" adds to it.
    if (state.step === 'ready' && state.keptProposal && !state.lastProposalUrl && !state.orderStep && !state.proposalStep && !/^__/.test(message)) {
      let nowN = 0; try { nowN = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      const kpR = KEPTP.load(state.keptProposal.pdf);
      const whyR = kpR && (state.resumeProposal === state.keptProposal.pdf ? 'held from the fresh start' : KEPTP.refersTo(message, kpR));
      state.resumeProposal = null;
      if (!kpR) { console.log('[kept-proposal] ' + state.keptProposal.pdf + ' has no saved lines — dropped'); state.keptProposal = null; saveFlowState(); }
      else if (whyR && nowN) console.log('[kept-proposal] NOT resumed — the cart already has ' + nowN + ' line(s) (' + state.keptProposal.pdf + ')');
      else if (whyR) {
        const zipP = require('./address-extract.js').zipOf(KEPTP.addressOf(kpR));
        if (zipP && state.zip && zipP !== state.zip) console.log('[kept-proposal] NOT resumed — it delivers to ' + zipP + ', this conversation to ' + state.zip + ' (' + state.keptProposal.pdf + ')');
        else {
          loadProposalInto(state, kpR, KEPTP.lines(kpR), sessionKey);
          if (state.placedOrder && !state.placedOrder.resolved) { state.placedOrder.resolved = true; console.log('[kept-proposal] placed order ' + state.placedOrder.order_id + ' left as placed — this message is about the proposal'); }
          state.keptProposal = null; saveFlowState();
          console.log('[kept-proposal] resumed ' + kpR.pdf + ' (' + whyR + '): ' + KEPTP.lineCount(kpR) + ' line(s), client ' + JSON.stringify(kpR.client_name || '') + ', date ' + JSON.stringify(kpR.event_date || ''));
          context.order_change_note = 'The customer\'s earlier proposal (' + KEPTP.label(kpR) + ') is back in the basket. This message changes THAT proposal: add / change what they ask on top of its lines (never replace them, never drop them), then list the whole basket and offer an updated proposal or the order.';
        }
      }
    }

    // ── Event menu: ask what the guests will drink most ─────────────────────
    // (not isInternalMsg: that const is declared further down — referencing it here threw a TDZ ReferenceError on every turn)
    if (state.eventParams && state.eventParams.list_scale) { delete state.eventParams.list_scale; saveFlowState(); }   // one turn only (rachel.js [list-scale])
    if (state.step === 'ready' && !state.orderStep && !state.proposalStep && !state.pendingQtyFor && !/^__/.test(message)) {
      if (state.pendingCocktails) {
        // The answer to "which cocktails?" (asked in code below): the held event request + the names, built as ONE list.
        const pc = state.pendingCocktails;
        state.pendingCocktails = null; saveFlowState();
        console.log('[menu] cocktails answered: ' + JSON.stringify(message).slice(0, 80) + ' — building the held request: ' + JSON.stringify(pc.message).slice(0, 80));
        const answer = message;
        message = pc.message + '\nCocktails: ' + answer; msgLower = message.toLowerCase().trim();
        context.order_change_note = 'The customer was asked which cocktails they want for this event and answered ' + JSON.stringify(answer).slice(0, 200) +
          '. If they named cocktails: build the WHOLE event now in ONE custom_list (Cocktail mode) — the event\'s wine and beer lines AND every ingredient of each named cocktail (spirits + mixers), with guests/hours/budget; not a full bar, no category_splits; the serving mix is applied automatically. If they declined cocktails: build with intent=menu_build without cocktails.';
      } else if (state.pendingMenu) {
        const pm = state.pendingMenu;
        // the model reads the answer WITH the question it answers (rule 11): "mostly wine" to "what will your guests drink most?"
        const mixQ = 'What will your guests drink most: ' + (pm.labels || pm.cats).join(', ') + '? (e.g. "mostly ' + ((pm.labels || pm.cats)[0]) + '", two of them, or "about even")';
        const got = await MF.servingMix(message, pm.cats, false, { qa: isQA, context: mixQ });
        // "Equal quantities" of wine, beer AND hard seltzer = a third each: seltzer is carved out of the beer share in the builder,
        // so beer's share is doubled here (Dec 3, DC's email, Foodie For All: "even" gave wine 50% / beer 25% / seltzer 25%).
        if (got && got.why === 'even' && pm.cats.includes('beer') && (await MF.flag('hard seltzer asked', pm.message, x => (x.drink_types || []).includes('seltzer'), () => /\b(?:hard\s+)?seltzers?\b|\bwhite\s*claw\b|\btruly\b|\bhigh\s*noon\b/i.test(pm.message), { qa: isQA }))) {
          const n = pm.cats.length + 1, mixE = {}; for (const k of pm.cats) mixE[k] = +((k === 'beer' ? 2 : 1) / n).toFixed(4);
          console.log('[menu] even mix with hard seltzer asked for: ' + mixText(got.mix) + ' -> ' + mixText(mixE) + ' (seltzer takes half of the beer share)');
          got.mix = mixE;
        }
        if (got) {
          state.eventParams = Object.assign({}, state.eventParams || {}, { serving_mix: JSON.stringify(got.mix), serving_mix_text: String(message).slice(0, 500) });   // the words too: mixers named in the answer (mixers.js, Oct 7)
          state.pendingMenu = null; saveFlowState();
          console.log('[menu] serving mix (' + got.why + '): ' + mixText(got.mix) + ' — building the held request: ' + JSON.stringify(pm.message).slice(0, 80));
          // Fees in the same answer ("even.. and the delivery charge should be 0 and service 8%") are kept, and said.
          const feeSaidMix = applyFeeCommands(state, message);
          if (feeSaidMix) {
            saveFlowState();
            const _jM = res.json.bind(res);
            res.json = (payload) => {
              try { if (payload && typeof payload.text === 'string' && payload.text.trim()) { payload.text = 'Done — ' + feeSaidMix + ' on the proposal.\n\n' + payload.text; if (typeof payload.response === 'string') payload.response = payload.text; } } catch (e) {}
              return _jM(payload);
            };
          }
          // Cocktails asked for but never named: ask which, in code, before any build (prompt COCKTAIL NAMES gate; the LLM
          // sometimes built a full bar, and the names given next replaced the package with their ingredients — Oct 7).
          if ((got.mix.spirits || 0) > 0 && (await MF.cocktailsUnnamed(pm.message + '\n' + message, { qa: isQA }))) {
            state.pendingCocktails = { message: pm.message }; saveFlowState();
            console.log('[menu] cocktails requested without names — asking which before building');
            return res.json({ text: COCKTAIL_ASK, response: COCKTAIL_ASK });
          }
          // A held PRODUCT LIST + a guest count: the answer asks for the listed products sized for the event
          // (rachel.js [list-scale]: calculator quantities, left-out categories dropped) — unless it says to
          // keep the quantities. Real case (Sep 30, DC): "take the same ones listed but change the quantities".
          listScaleFor(state, pm.message, message, got);
          { const dur = await MF.duration(message, { qa: isQA }), durHeld = await MF.duration(pm.message, { qa: isQA }); const answerMsg = message;   // the model reads the event length (rule 11)
            message = (dur && !durHeld) ? pm.message.trimEnd() + ' The event is ' + dur + ' long.' : pm.message;   // inline: a new line made instructions.js read it as a second request (the LLM then built a cocktail list)
            msgLower = message.toLowerCase().trim();
            if (dur && !durHeld) console.log('[menu] event length in the serving-mix answer: ' + JSON.stringify(dur) + ' (' + JSON.stringify(answerMsg).slice(0, 60) + ')'); }
          // No percentages in this note: given numbers, the LLM put them in category_splits and
          // switched the builder into SPLIT mode (spirits dropped, reviewer blocked the build).
          context.order_change_note = state.eventParams.list_scale
            ? LIST_SCALE_NOTE
            : 'The customer answered which drinks their guests will have most (' + JSON.stringify(message).slice(0, 80) + '). That preference is applied automatically by the system. Build the event package now with intent=menu_build exactly as you normally would — do NOT set category_splits. In one short line, mention the package leans toward what they said.';
        } else if (!pm.reasked) {
          pm.reasked = true;
          // The event length answered alone is kept on the held request (Nov 18, DC on Slack: "2 hours" to "what will they
          // drink most? And how long is the event?" got the mix question again, then "Even" built without the hours and
          // the model asked "how long is the event?" a second time).
          const durR = await MF.duration(message, { qa: isQA });
          if (durR && !(await MF.duration(pm.message, { qa: isQA }))) { pm.message = pm.message.trimEnd() + ' The event is ' + durR + ' long.'; console.log('[menu] event length kept from the reply: ' + JSON.stringify(durR) + ' — the mix is still asked'); }
          saveFlowState();
          console.log('[menu] no serving preference in reply — asking once more: ' + JSON.stringify(message).slice(0, 60));
          const rQ = (durR ? 'Got it — ' + durR + '. ' : '') + 'Just so I get the quantities right — which will your guests drink most: ' + pm.labels.join(', ') + '? You can say "mostly ' + pm.labels[0] + '", name two, or "about even".';
          return res.json({ text: rQ, response: rQ });
        } else {
          state.pendingMenu = null; saveFlowState();
          console.log('[menu] still no serving preference — building with the standard mix');
          message = pm.message; msgLower = message.toLowerCase().trim();
        }
      } else {
        // The event's drink kinds = the model's reading (fact reader event + drink_types; rule 11). Nov 25 staging: "7 cases of White
        // Claw" made the pattern ask "white or beer?". Seltzer counts with beer here; stock they already have is never asked about.
        // "only beer and wine" under a list that has spirits (Nov 27, event-list-mix-stated-swap): the kinds the customer LEFT OUT
        // (excluded_drink_types) stay in the mix at 0% so the reply says what was left out.
        let cats = await MF.eventDrinkCats(message, { qa: isQA });
        if (cats && isCountedList(message)) {
          const exM = ((await MF.factsOf(message, { qa: isQA })) || {}).excluded_drink_types || [];
          const withEx = ['wine', 'beer', 'spirits'].filter(k => cats.includes(k) || exM.includes(k));
          if (withEx.length > cats.length) { console.log('[menu] kept the list\'s kinds ' + withEx.join(' + ') + ' — the customer left out ' + exM.join(', ') + ' in words (the mix sets them to 0%)'); cats = withEx; }
        }
        // Drinks already counted (3+ "2 btls of X" / "Sancerre 5 btls" / "Stella 1 case" lines): a list to price, never the
        // mix question (Nov 11, DC: the iCapital brief was asked "prosecco, beer or spirits?" twice). serving-mix.js.
        // ...unless the message asks to SIZE the list for an event ("can you create a menu for 100 people for a 3 hour event, but
        // only beer and wine.. make it equal" under 10 counted lines): the listed products sized for it (list_scale). The guard
        // had caught these since Nov 11 (Nov 27 nightly: event-list-scaled / -mix-stated-swap / -swap-by-number).
        const SIZE_FOR_EVENT = /\b(?:create|make|build|plan|put together|design)\b[^.\n]{0,30}\b(?:menu|package|bar)\b[^.\n]{0,30}\bfor\s+\d{1,5}\s*(?:people|guests|ppl|persons|attendees)\b|\bchange the quantities\b|\b(?:scale|size)\s+(?:it|this|them|the list|the quantities)\b/i;
        const sizeForEvent = cats && isCountedList(message) && (await MF.flag('size the list for the event', message, 'size_list_for_event', () => SIZE_FOR_EVENT.test(message), { qa: isQA }));
        if (sizeForEvent) console.log('[menu] counted list asked to be sized for an event — the mix question / list scale apply: ' + JSON.stringify((message.match(SIZE_FOR_EVENT) || [''])[0]));
        else if (cats && isCountedList(message)) { console.log('[menu] serving-mix question NOT asked — the drinks are already counted (' + countedLines(message).length + ' line(s)): ' + JSON.stringify(countedLines(message).slice(0, 3))); state.eventParams = Object.assign({}, state.eventParams || {}, { serving_mix: null, serving_mix_text: null }); cats = null; }
        if (cats) {
          const stated = await MF.servingMix(message, cats, true, { qa: isQA });
          state.eventParams = Object.assign({}, state.eventParams || {}, { serving_mix: stated ? JSON.stringify(stated.mix) : null, serving_mix_text: null });   // a new event never inherits an old mix (or its words)
          if (stated) {
            saveFlowState();
            console.log('[menu] serving mix stated in the request (' + stated.why + '): ' + mixText(stated.mix));
            if ((stated.mix.spirits || 0) > 0 && (await MF.cocktailsUnnamed(message, { qa: isQA }))) {
              state.pendingCocktails = { message }; saveFlowState();
              console.log('[menu] cocktails requested without names — asking which before building');
              return res.json({ text: COCKTAIL_ASK, response: COCKTAIL_ASK });
            }
            // A product list + a guest count + the mix in ONE message ("create a menu for 100 people, only beer and
            // wine, make it equal" with a photo of an invoice): the listed products sized for the event, as when the
            // mix is answered separately. Real bug (Sep 30, DC): the photo's own quantities came back, vodka and gin in.
            if (listScaleFor(state, message, message, stated)) context.order_change_note = LIST_SCALE_NOTE;
          } else {
            // Labels from the customer's own words — never from product names in a list (Sep 30: a photo list asked
            // "red, hard seltzer or vodka?" from "Prisoner RED Blend", "HARD SELTZER Variety", "Tito's VODKA").
            const own = message.split('\n').filter(l => !/^\s*\d+\s*(?:x|×)?\s+\S/i.test(l)).join('\n');
            const said = k => { const mm = own.match(MIX_SYN[k]); return mm ? mm[0].toLowerCase() : (k === 'spirits' ? 'liquor' : k); };
            // Several spirits named ("bourbon, vodka, gin, tequila, rum"): the label is "spirits", never the first one (Nov 10,
            // DC on Claude Code: "what will your guests drink most: wine, beer or bourbon?").
            let nSpW = 0; try { const spW = await MF.spiritTypes(own, { qa: isQA }); nSpW = ((spW && spW.types) || []).length; } catch (e) {}
            const rL = await MF.factsOf(message, { qa: isQA });   // cocktails / mixed drinks asked: the model's reading (rule 11)
            const askCk = rL ? ((rL.drink_types || []).includes('cocktails') || (rL.cocktails || []).length > 0 || !!rL.cocktails_unnamed) : /\bcocktails?\b/i.test(message);
            const askMx = rL ? !!rL.mixed_drinks : /\bmixed drinks?\b/i.test(message);
            const labels = cats.map(k => k === 'spirits' ? (askCk ? 'cocktails' : askMx ? 'mixed drinks' : nSpW >= 2 ? 'spirits' : said('spirits')) : said(k));
            // Hard seltzer asked for rides on the beer share — the question names it (Dec 3: "white or beer?" for "White wines, beer, hard seltzer")
            { const bi = cats.indexOf('beer'), dtL = rL ? (rL.drink_types || []) : null;
              const selt = dtL ? dtL.includes('seltzer') : /\b(?:hard\s+)?seltzers?\b/i.test(own), beerToo = dtL ? dtL.includes('beer') : /\bbeers?\b/i.test(own);
              if (bi >= 0 && selt && !/seltzer/i.test(labels[bi])) labels[bi] = (beerToo ? labels[bi] + ' & hard seltzer' : 'hard seltzer'); }
            state.pendingMenu = { message, cats, labels }; saveFlowState();
            console.log('[menu] mixed event (' + cats.join(' + ') + ') with no serving preference — asking what they\'ll drink most');
            const ask = 'Happy to put that together! To get the mix right — what will your guests drink most: ' + labels.slice(0, -1).join(', ') + ' or ' + labels[labels.length - 1] + '? (e.g. "mostly ' + labels[0] + '", "' + labels[0] + ' and ' + labels[1] + '", or "about even")'
            // No event length yet (and none from an earlier build): ask it in the same message — one back-and-forth, not two.
            const askHours = !(await MF.duration(message, { qa: isQA })) && !(state.eventParams && (state.eventParams.hours || state.eventParams.drinks_per_person));
            if (askHours) { state.pendingMenu.askedHours = true; saveFlowState(); console.log('[menu] no event length either — asking it with the serving mix'); }
            const askFull = askHours ? ask + '\n\nAnd how long is the event? (e.g. 2 hours)' : ask;
            return res.json({ text: askFull, response: askFull });
          }
        }
      }
    }

    // ── Tip: set or change it any time ──────────────────────────────────────
    // "make the tip 15%", "no tip", "tip $8". At the tip step or the summary, re-render the
    // summary with the new tip; earlier, remember it for the order. Decided in code.
    // A message that also sets delivery / service / tax ("make the delivery charge 0, service charge 8% and tip $20") is the
    // fee block's (below): it reads all of them; this handler took "8%" (the service) as the tip and dropped the rest (Nov 10).
    const feeOthers = (() => { const f = TAXCMD.fees(message) || {}; return Object.keys(f).some(k => !/^tip_/.test(k)) || !!TAXCMD.read(message); })();
    if (feeOthers && /\btip\b/i.test(message)) console.log('[tip] the message sets other fees too — the fee block reads the tip with them: ' + JSON.stringify(String(message).slice(0, 60)));
    if (state.step === 'ready' && state.orderStep !== 'tip' && !feeOthers && (state.tipAsk || (await MF.flag('tip set', message, x => !!(x.fees && (x.fees.tip_percent != null || x.fees.tip_amount != null)), () => /\btip\b/i.test(message) && /\b(make|set|change|add|leave|give|remove|no|zero|without|waive|skip|lower|reduce|increase|raise|bump|drop|less|more)\b[^.?!]*\btip\b|\btip\b[^.?!]*\b(to|at|of|is)\s*\$?\d|\btip\b\s*(?:=|:)?\s*\$?\d|\bno tip\b/i.test(message), { qa: isQA })))) {
      const tc = parseTip(message);
      if (tc && tc.ambiguous == null) {
        state.savedTipChoice = tc; state.tipAsk = false;
        if (state.orderData) state.orderData.tipChoice = tc;
        saveFlowState();
        console.log('[tip] set to ' + tipText(tc) + ' (' + JSON.stringify(message).slice(0, 50) + ')' + (state.orderStep ? ' during orderStep=' + state.orderStep : ''));
        if (state.orderStep === 'confirm') return renderOrderSummary(state, email, format, res);
        const rT = 'Done — ' + (tc.pct === 0 ? 'no tip on this order' : 'the driver tip is set to ' + tipText(tc)) + '. It\'ll show on your order summary. Anything else?';
        return res.json({ text: rT, response: rT });
      }
      if (!state.tipAsk) {
        state.tipAsk = true; saveFlowState();
        const rQ = tc && tc.ambiguous != null ? 'Is that ' + tc.ambiguous + '% or $' + tc.ambiguous + '?' : 'Sure — what tip would you like for the driver? (e.g. 15%, $8, or "no tip")';
        return res.json({ text: rQ, response: rQ });
      }
      state.tipAsk = false; saveFlowState();   // second unclear reply: drop it and carry on normally
      console.log('[tip] still no tip amount after asking — handling the message normally');
    }

    // ── SEVERAL PROPOSALS (proposal-sets.js, Dec 16, DC) ─────────────────────────────
    // "two proposals: one with A and one with B" / "a second, separate proposal with B, keep the first": the model reads it
    // (turn reader proposal_sets, rule 11), the code builds each proposal and its PDF. Before: the second ask was a NEW ORDER
    // (cart cleared) and a one-message ask made one PDF, the other dropped silently. With several proposals sent, "place the
    // order" asks which one (proposal_choice), while the cart is still one of them.
    if (state.step === 'ready' && state.zip && !isInternalMsgEarly(message)) {
      const PSX = require('./proposal-sets.js');
      const trPS = await readTurn(sessionKey, message);
      if (trPS && trPS.sets_dropped) console.log('[proposal-sets] the model read several proposals — NOT used: ' + trPS.sets_dropped);
      const qtyPS = li => Number(li && (li.qty || li.quantity)) || 1;
      const keyPS = items => (items || []).map(li => String(li.name || li.label || '').toLowerCase() + ':' + qtyPS(li)).sort().join('|');
      let jobPS = trPS && trPS.proposal_sets && !state.orderStep ? trPS.proposal_sets : null;
      const heldPS = state.proposalSetsPending && Date.now() - state.proposalSetsPending.at < 2 * 3600e3 ? state.proposalSetsPending : null;
      if (!jobPS && heldPS) {
        const clPS = trPS ? String((trPS.facts || {}).client || (readsIntent(trPS, 'answer') ? trPS.answer : '') || '').trim() : '';
        if (clPS) { state.savedClientName = clPS; jobPS = heldPS.job; console.log('[proposal-sets] client from the answer (the model\'s reading): ' + JSON.stringify(clPS) + ' — making the held proposals'); }
        else { console.log('[proposal-sets] held proposals dropped — the reply ' + (trPS ? 'gave no client name (' + trPS.intents.join('+') + ')' : 'had no model reading')); }
        state.proposalSetsPending = null; saveFlowState();
      }
      if (jobPS) {
        state.proposalStep = null; state.proposalData = null;
        const emPS = state.eventMemo || {};
        const clientPS = String((trPS && (trPS.facts || {}).client) || '').trim() || state.savedClientName || emPS.client || '';   // a client named in this message wins
        if (!clientPS) {
          state.proposalSetsPending = { job: jobPS, at: Date.now() }; saveFlowState();
          console.log('[proposal-sets] ' + (jobPS.sets.length + (jobPS.keep_current ? 1 : 0)) + ' proposals asked, no client known — asking first');
          const qPS = 'What is the client or company name for the proposals?';
          return res.json({ text: qPS, response: qPS });
        }
        const datePS = state.savedEventDate || emPS.event_date || '';
        let curPS = []; try { curPS = JSON.parse(state.lastLineItems || '[]') || []; } catch (e) {}
        const optsPS = { saUrl: STAGING.SA_URL, zip: state.zip, defaultQty: curPS.length === 1 ? qtyPS(curPS[0]) : 1, client: clientPS, date: datePS,
          channel: format || 'plain', taxExempt: !!state.taxExempt, fees: feeArgs(state.proposalOpts),
          notes: state.address && !state.proposalHideAddress ? 'Delivery: ' + state.address + '.' : '' };
        console.log('[proposal-sets] the model read ' + jobPS.sets.length + ' new proposal(s)' + (jobPS.keep_current ? ' + the current basket' : '') + ': '
          + jobPS.sets.map(st => st.map(it => (it.qty || 'default ' + (st.length === 1 ? optsPS.defaultQty : 1)) + 'x ' + it.name).join(' + ')).join(' | '));
        const propsPS = [], missedPS = [];
        if (jobPS.keep_current && curPS.length) propsPS.push({ items: curPS, kept: true });
        for (const st of jobPS.sets) {
          const bPS = await PSX.build(st, optsPS);
          if (bPS.error) { missedPS.push(st.map(it => it.name).join(' + ')); console.log('[proposal-sets] NOT built (' + bPS.error + '): ' + JSON.stringify(st.map(it => it.name))); continue; }
          if (bPS.unavailable) console.log('[proposal-sets] built without: ' + bPS.unavailable);
          if (bPS.stock) console.log('[proposal-sets] ' + bPS.stock);
          propsPS.push({ items: bPS.lines, note: [bPS.unavailable ? 'Not available at this store: ' + bPS.unavailable : '', bPS.stock || ''].filter(Boolean).join('\n') });
        }
        if (propsPS.length < 2) {
          console.log('[proposal-sets] only ' + propsPS.length + ' proposal(s) could be built — told the customer');
          const tF = 'I couldn\'t build ' + (missedPS.length ? missedPS.join('; ') : 'the second proposal') + ' — the store doesn\'t carry it right now. Would you like me to look for an alternative?';
          saveFlowState(); return res.json({ text: tF, response: tF });
        }
        try { for (const pr of propsPS) { pr.total = PSX.total(pr.items); pr.url = await PSX.pdf(pr.items, optsPS); } }
        catch (e) {
          console.log('[proposal-sets] PDF FAILED: ' + e.message);
          const tE = 'Sorry — I hit a problem making the proposal PDFs. Please try again in a moment.';
          return res.json({ text: tE, response: tE });
        }
        state.proposalSets = propsPS.map(pr => ({ items: pr.items, total: pr.total, url: pr.url, at: Date.now() }));
        state.proposalChosen = 0; state.proposalChoiceAsk = false;
        state.lastProposalUrl = propsPS[propsPS.length - 1].url; state.savedClientName = clientPS; if (datePS) state.savedEventDate = datePS;
        // the cart: the kept basket, else proposal 1 (Dec 16: an older basket stayed the cart when no proposal kept it — the cart was
        // none of the proposals, so the next turn dropped them and "Proposal 2 should have 36 ..." edited the old basket)
        if (!propsPS[0].kept) state.lastLineItems = JSON.stringify(propsPS[0].items);
        state.proposalEditing = 0;
        saveFlowState(); events.action('generated_proposal');
        console.log('[proposal-sets] ' + propsPS.length + ' proposals made for ' + JSON.stringify(clientPS) + ': ' + propsPS.map(pr => pr.url).join(' , '));
        let tPS = PSX.replyText(propsPS, { client: clientPS, date: datePS, format });
        if (missedPS.length) tPS += '\n\nNot made (the store doesn\'t carry it right now): ' + missedPS.join('; ');
        return res.json({ text: tPS, response: tPS });
      }
      // CHANGING ONE OF THE PROPOSALS SENT (Dec 16, DC: "Proposal 2 should have 36 bottles of Santa Margherita ... not 4" was applied
      // to the cart — proposal 1 / an older basket — and replaced its Mionetto with 36 Chambord). The model reads which listed
      // proposal the message changes (proposal_edit, rule 11); that proposal becomes the cart, the edit readers below change it, and
      // when the reply goes out the proposal's entry takes the changed lines and the regenerated PDF.
      if ((state.proposalSets || []).length >= 2 && trPS && trPS.proposal_edit && !state.orderStep && !jobPS) {
        const nE = trPS.proposal_edit, pE = state.proposalSets[nE - 1], urlBefore = pE.url;
        state.lastLineItems = JSON.stringify(pE.items); state.lastProposalUrl = pE.url; state.proposalChosen = nE; state.proposalEditing = nE; state.proposalChoiceAsk = false; saveFlowState();
        console.log('[proposal-sets] the model read a change to proposal ' + nE + ' — it is the cart for this change (' + pE.items.length + ' line(s))');
        const _jPE = res.json.bind(res);
        res.json = (payload) => {
          try {
            const stE = flowState[sessionKey] || {}; let cE = []; try { cE = JSON.parse(stE.lastLineItems || '[]') || []; } catch (e) {}
            const ent = stE.proposalSets && stE.proposalSets[nE - 1];
            if (ent && cE.length && stE.proposalEditing === nE) {
              ent.items = cE; ent.total = PSX.total(cE); ent.at = Date.now();
              if (stE.lastProposalUrl && stE.lastProposalUrl !== urlBefore) ent.url = stE.lastProposalUrl;
              saveFlowState();
              console.log('[proposal-sets] proposal ' + nE + ' now: ' + cE.map(li => qtyPS(li) + 'x ' + String(li.name || li.label || '')).join(' + ') + (ent.url !== urlBefore ? ' | ' + ent.url : ' | PDF not regenerated'));
            }
          } catch (e) { console.log('[proposal-sets] proposal ' + nE + ' not updated: ' + e.message); }
          return _jPE(payload);
        };
      }
      // Choosing one of the proposals sent — only while the cart is still one of them (an edited cart = the customer moved on).
      const setsPS = state.proposalSets || [];
      if (setsPS.length >= 2 && trPS && !state.orderStep) {
        let curC = []; try { curC = JSON.parse(state.lastLineItems || '[]') || []; } catch (e) {}
        const stillOne = setsPS.some(pr => keyPS(pr.items) === keyPS(curC));
        const choicePS = trPS.proposal_choice;
        if (!stillOne && !choicePS) { console.log('[proposal-sets] the cart is none of the ' + setsPS.length + ' proposals any more — the choice is not asked'); state.proposalSets = null; saveFlowState(); }
        else if (choicePS) {
          const pk = setsPS[choicePS - 1], wantsOrder = readsIntent(trPS, 'place_order') || !!state.proposalChoiceAsk;
          state.lastLineItems = JSON.stringify(pk.items); state.lastProposalUrl = pk.url; state.proposalChosen = choicePS; state.proposalChoiceAsk = false; saveFlowState();
          console.log('[proposal-sets] the model read proposal ' + choicePS + ' chosen — in the cart (' + pk.items.length + ' line(s))' + (wantsOrder ? ', checkout goes on' : ''));
          if (wantsOrder) { message = 'place the order'; msgLower = message; }
          else {
            const tC = 'Done — proposal ' + choicePS + ' is in your cart.\n\n' + basketTotalsText(state, pk.items, format) + '\n\nWould you like me to place the order?';
            return res.json({ text: tC, response: tC });
          }
        } else if (readsIntent(trPS, 'place_order') && !state.proposalChosen) {
          state.proposalChoiceAsk = true; saveFlowState();
          console.log('[proposal-sets] checkout asked with ' + setsPS.length + ' proposals sent and none chosen — asking which');
          const tA = PSX.choiceAsk(setsPS);
          return res.json({ text: tA, response: tA });
        } else if (state.proposalChoiceAsk) { state.proposalChoiceAsk = false; saveFlowState(); console.log('[proposal-sets] the reply chose no proposal (' + trPS.intents.join('+') + ') — handled normally'); }
      }
    }

    // ── A NEW ORDER: confirm the delivery address first (DC, Oct 5) ─────────────────
    // "start a new order" kept the last address without a word (Oct 5: the prosecco order quietly went to 332 Pine St,
    // SF). Now Rachel shows it and asks: "yes" keeps it, a new address replaces it (the address-change block below),
    // "no" asks for the new one. Anything else the customer said with or before the answer is held and replayed after.
    // "create a new menu / new order" mid-checkout or mid-proposal leaves that flow first (DC, Oct 28) — it restarted the
    // checkout of the OLD basket ("explicit re-request").
    const NEW_ORDER = /\b(?:new|separate|another|different|second|fresh) (?:order|menu|basket|cart)\b|\bstart (?:a )?(?:new|fresh|over)\b/i;
    // THE MODEL DECIDES (rule 11): a new / separate order or start over = turn reader new_order; NEW_ORDER is the fallback.
    const trNew = state.step === 'ready' ? await readTurn(sessionKey, message) : null;
    const newOrderAsk = trNew ? readsIntent(trNew, 'new_order') : NEW_ORDER.test(message);
    if (trNew && newOrderAsk !== NEW_ORDER.test(message)) console.log('[new-order] the model read ' + (newOrderAsk ? 'a new order' : 'no new order') + ' (' + trNew.intents.join('+') + '), the patterns ' + (newOrderAsk ? 'none' : 'a new order') + ' — the model decides');
    if (state.step === 'ready' && (state.orderStep || state.proposalStep) && state.orderStep !== 'placing' && state.address && newOrderAsk) {
      console.log('[new-order] asked during ' + (state.orderStep ? 'checkout (' + state.orderStep + ')' : 'the proposal flow (' + state.proposalStep + ')') + ' — leaving it: ' + JSON.stringify(message).slice(0, 60));
      state.orderStep = null; state.orderData = null; state.proposalStep = null;
    }
    if (state.step === 'ready' && !state.orderStep && !state.proposalStep && state.address) {
      let addrIn = require('./address-extract.js').findAddress(message);
      if (state.newOrderAddrAsk) {
        // The answer is read as plain text (Dec 1, DC on Slack: a maps link around "700 NW 1" / an italic address); a
        // zip-less address that is the whole answer ("380 W 33rd St, New York, NY") is geocoded here, so the address-change
        // block below gets it with its zip (it was "held, asked again").
        { const AX = require('./address-extract.js'); const sp = AX.slackPlain(message).trim();
          if (sp && sp !== message.trim()) { console.log('[new-order] Slack formatting removed: ' + JSON.stringify(message.slice(0, 80)) + ' -> ' + JSON.stringify(sp.slice(0, 80))); message = sp; msgLower = message.toLowerCase(); addrIn = AX.findAddress(message); }
          if (!addrIn && message.split(/\s+/).length <= 14 && AX.findAddressNoZip('address ' + message)) {
            const nz = AX.findAddressNoZip('address ' + message); let g = null; try { g = await geocodeAddress(nz); } catch (e) {}
            if (g && g.zip && g.formatted) { console.log('[new-order] zip-less address geocoded: ' + JSON.stringify(nz) + ' -> ' + g.formatted); message = g.formatted; msgLower = message.toLowerCase(); addrIn = AX.findAddress(message) || g.formatted; }
            else console.log('[new-order] zip-less address NOT geocoded: ' + JSON.stringify(nz));
          }
        }
        const yesAP = /^\s*(?:yes|yep|yeah|yup|y|sure|correct|same|same (?:one|address|place)|that'?s (?:right|correct|fine)|ok(?:ay)?|use (?:it|that|the (?:old|same|previous) (?:one|address))|the (?:old|same|previous) (?:one|address)|keep it|please do)\b/i.test(message) && !/\b(?:no|not|different|change|new)\b/i.test(message);
        const noAP = !addrIn && /^\s*(?:no|nope|nah|different|change it|a different (?:one|address)|new (?:one|address)|not (?:that|the same))\b/i.test(message);
        // The yes / no to "should it go to X again?" is the model's (rule 11); the word patterns are the fallback with no reading.
        const yesA = !addrIn && (trNew ? readsIntent(trNew, 'confirm_yes') && !readsIntent(trNew, 'confirm_no') : yesAP);   // "yes" here confirms the address: an address intent with no address in it is that yes
        const noA = !addrIn && (trNew ? readsIntent(trNew, 'confirm_no') : noAP);
        if (trNew && (yesA !== !!yesAP || noA !== !!noAP)) console.log('[new-order] address question: the model read ' + trNew.intents.join('+') + ', the patterns ' + (yesAP ? 'yes' : noAP ? 'no' : 'neither') + ' — the model decides');
        const held = state.newOrderHeld || '';
        if (yesA) {
          state.newOrderAddrAsk = false; state.newOrderHeld = ''; saveFlowState();
          console.log('[new-order] address kept: ' + JSON.stringify(state.address) + (held ? ' — replaying the held request' : ''));
          if (!held) { const rY = 'Great — delivering to ' + state.address + '. What are you looking for?'; return res.json({ text: rY, response: rY }); }
          message = held; msgLower = held.toLowerCase().trim().replace(/\*/g, '').replace(/_/g, '');
        } else if (addrIn) {
          state.newOrderAddrAsk = false; saveFlowState();   // the address-change block below takes it (and replays nothing)
          console.log('[new-order] new address given: ' + JSON.stringify(addrIn));
        } else if (noA) {
          saveFlowState();
          const rN = 'No problem — what\'s the new delivery address? (street, city, state and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB)';
          return res.json({ text: rN, response: rN });
        } else {
          if (!held) { state.newOrderHeld = message; saveFlowState(); }
          console.log('[new-order] no answer to the address question in ' + JSON.stringify(message).slice(0, 60) + ' — held, asked again');
          const bA = format === 'slack' ? '*' : '';
          const rA = 'Before we start — should this order go to ' + bA + state.address + bA + ' again? Reply "yes", or send the new address.';
          return res.json({ text: rA, response: rA });
        }
      } else if (newOrderAsk && !addrIn && !((/^email-/.test(sessionKey) || (context && context.email_subject)) && (await isOrderCmd(sessionKey, message)) && (() => { try { return JSON.parse(state.lastLineItems || '[]').length > 0; } catch (e) { return false; } })())) {
        // (An email "please create a new order" for the thread's quote is an order command, not a fresh start.)
        let cartN0 = 0; try { cartN0 = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
        if (state.placedOrder && !state.placedOrder.resolved) {
          state.placedOrder.resolved = true;
          console.log('[order] customer asked for a new order; ' + state.placedOrder.order_id + ' left as placed: ' + JSON.stringify(message).slice(0, 80));
        }
        // A new order starts with an empty cart and nothing of the old one (DC, Oct 5): basket, not-carried lines,
        // shown options, the original list / on-hand stock, and the proposal's client, date, tax and address choices.
        clearCart(state, email, format, 'new order: ' + JSON.stringify(String(message).slice(0, 60)));
        // What else the message asks for ("new order: 10 Tito's") is held until the address is settled.
        const rest = String(message).replace(NEW_ORDER, '').replace(/\b(?:i'?d like|i want|i need|let'?s|please|can (?:you|we)|to|a|an|the|for|place|make|create|do|start|begin)\b|[^a-z0-9]/gi, '');
        state.newOrderAddrAsk = true; state.newOrderHeld = rest.length > 6 ? message : ''; saveFlowState();
        console.log('[new-order] asking whether to use the previous address ' + JSON.stringify(state.address) + (state.newOrderHeld ? ' (request held: ' + JSON.stringify(message).slice(0, 60) + ')' : ''));
        const bQ = format === 'slack' ? '*' : '';
        const rQ = 'Sure — a new order!' + (cartN0 ? ' I\'ve cleared the previous cart.' : '') + ' Should it go to ' + bQ + state.address + bQ + ' again? Reply "yes", or send the new address.';
        return res.json({ text: rQ, response: rQ });
      }
    }

    // ── STATE: ready — a new delivery address ──────────────────────────────
    // Real bug: after one address was set, a new full address went to the LLM, which said
    // "I'm not able to change the delivery address mid-conversation". Changing it is allowed:
    // check coverage, and if a different store serves it, the basket (built for the old
    // store's catalog) has to be rebuilt — say so.
    // A new address for a PLACED order ("redo the order with the following address ...") is a change to that order: the
    // PLACED ORDER block restores it into checkout and the confirm step changes the address. Here it cleared the cart and
    // the model wrote an order summary with no checkout behind it; the fee change after it found an empty cart (Nov 16, DC
    // on Slack, order BEVVI-AI-INFO-20261116-010951). Email threads keep their own placed-order path.
    let placedOrderAddr = false;
    { const poA = state.placedOrder; let cartA = 0; try { cartA = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      if (poA && !poA.resolved && cartA === 0 && !/^email-/.test(sessionKey) && !(context && context.email_subject) && (await placedOrderRead(sessionKey, message, poA)).names) {
        placedOrderAddr = true; console.log('[addr] message names the placed order ' + poA.order_id + ' — the address goes to that order, not the cart: ' + JSON.stringify(message).slice(0, 80));
      } }
    if (state.step === 'ready' && !state.orderStep && !state.proposalStep && !placedOrderAddr) {
      // address-extract.js, not a one-line pattern: "100 Federal Street, Floor 6, Boston, MA 02110" (a unit with a
      // number) didn't match, so the change fell through to the LLM (Sep 29, Gen II session).
      const AX = require('./address-extract.js');
      // A bare zip that isn't the delivery zip ("10019", "zip 10019", "deliver to 10019"): another store — ask for the street
      // there (an order needs it), then the next street line is read with that zip (DC, Oct 28: "10019" was ignored and the
      // Mountain View store searched again).
      const zipOnly = String(message).trim().match(/^(?:(?:my |the |delivery )?zip(?:\s*code)?\s*(?:is|:)?\s*|(?:deliver(?:y|ing|ed)?\s+)?(?:to|in|at)\s+)?(\d{5})\s*[.!]?$/i);
      if (zipOnly && zipOnly[1] !== state.zip) {
        const covZ = await checkStoreCoverage(zipOnly[1]);
        if (covZ && covZ.store_count === 0) {
          console.log('[addr] bare zip ' + zipOnly[1] + ' — no store serves it');
          const rZ0 = 'I can\'t deliver to ' + zipOnly[1] + ' yet — no store serves that zip. I\'m still delivering to ' + state.address + '.';
          return res.json({ text: rZ0, response: rZ0 });
        }
        state.pendingZip = zipOnly[1]; saveFlowState();
        console.log('[addr] bare zip ' + zipOnly[1] + ' (delivery zip ' + state.zip + ') — asking for the street there');
        const rZ = 'Right now I\'m delivering to ' + state.address + '. What\'s the street address in ' + zipOnly[1] + '? I\'ll switch to the store that delivers there.';
        return res.json({ text: rZ, response: rZ });
      }
      if (state.pendingZip) {
        const pz = state.pendingZip; state.pendingZip = null; saveFlowState();
        if (!AX.findAddress(message) && /^\s*\d+[a-z]?(?:-\d+)?\s+[a-z]/i.test(message) && !/\b\d{5}\b/.test(message) && String(message).length < 120) {
          const gZ = await geocodeAddress(String(message).trim().replace(/[.,\s]+$/, '') + ', ' + pz);
          if (gZ && gZ.zip === pz && gZ.formatted) { console.log('[addr] street for zip ' + pz + ': ' + JSON.stringify(message) + ' -> ' + JSON.stringify(gZ.formatted)); message = /\d{5}$/.test(gZ.formatted) ? gZ.formatted : gZ.formatted + ' ' + pz; msgLower = message.toLowerCase(); }
          else console.log('[addr] street for zip ' + pz + ' not geocoded there: ' + JSON.stringify(message));
        }
      }
      let afR = AX.findAddress(message), afTyped = afR;
      // No zip ("to address 1460 Broadway, New York, NY"): geocoded for it. Real (Oct 13, Sean's email quote): the
      // session kept its Boston address; the LLM priced NYC, but the PDF said "Delivery: 100 Federal Street, Boston".
      if (!afR) {
        const nz = AX.findAddressNoZip(message);
        const g = nz ? await geocodeAddress(nz) : null;
        if (g && g.zip) { afTyped = nz; afR = /\d{5}$/.test(g.formatted || '') ? g.formatted : nz + ' ' + g.zip; console.log('[addr] address with no zip in the message: ' + JSON.stringify(nz) + ' -> ' + JSON.stringify(afR)); }
        else if (nz) console.log('[addr] address with no zip not geocoded — left to the LLM: ' + JSON.stringify(nz));
      }
      const am = afR ? [afR, afR, (afR.match(/(\d{5})(?:-\d{4})?$/) || [])[1]] : null;
      // What's left once the address is taken out (letters only, so line breaks and commas don't matter).
      const lettersOf = x => String(x || '').replace(/[^a-z]/gi, '').toLowerCase();
      // The address comes out FIRST, then the filler words: "new" is filler, so "425 W 53rd St, New York, NY 10019" alone
      // left "york" behind and was read as an address + a request (Oct 28).
      const FILLER = /\b(please|change|update|use|switch|new|my|the|delivery|address|deliver|ship|send|it|to|is|at|instead|actually|now)\b|[^a-z]/gi;
      const rest = am ? (String(message).includes(afTyped) ? lettersOf(String(message).split(afTyped).join(' ').replace(FILLER, ''))
        : lettersOf(String(message).replace(FILLER, '')).replace(lettersOf(String(afTyped).replace(FILLER, '')), '')) : 'x';
      // An address that comes WITH a request ("quote for the items below ... to address <new address>"): the address
      // is applied here, then the request goes on to the LLM. Only a cued address ("address", "deliver to") that is
      // not the one already saved — a venue named in passing is left alone.
      const streetKey = a => (String(a || '').toLowerCase().match(/^\s*(\d+[a-z]?)\s+([a-z]+)/) || []).slice(1).join(' ');
      let addrWithRequest = false;
      if (am && rest.length > 3 && am[2]) {
        const at = String(message).indexOf(String(afTyped).split(',')[0]);
        const cued = at >= 0 && /(?:address|deliver\w*\s+(?:to|at)|ship\w*\s+to|send (?:it )?to)\b(?:\s+is)?\s*:?\s*$/i.test(String(message).slice(Math.max(0, at - 40), at));
        const same = am[2] === state.zip && streetKey(afR) === streetKey(state.address);
        addrWithRequest = cued && !same;
        if (cued && !same) console.log('[addr] new address + request in one message: ' + JSON.stringify(state.address) + ' -> ' + JSON.stringify(afR) + ' — address applied, the request goes on');
      }
      if (am && (rest.length <= 3 || addrWithRequest)) {
        const newZip = am[2];
        const cov = await checkStoreCoverage(newZip);
        if (cov && cov.store_count === 0) {
          const rNo = 'I can\'t deliver to ' + newZip + ' yet — no store serves that zip. I\'ll keep delivering to ' + state.address + ', or give me a different address.';
          return res.json({ text: rNo, response: rNo });
        }
        // Verified like the address step: a street that Google places in another zip is asked about (Nov 16, DC on Slack).
        if (!addrMismatchKept && !state.orderStep && !state.proposalStep) {
          const gR = await geocodeAddress(am[1]).catch(() => null);
          console.log('[addr] verified at ready: ' + JSON.stringify(am[1]) + ' -> ' + (gR ? gR.formatted + ' (' + gR.zip + ')' : 'no geocode'));
          const otherNoR = gR && houseNo(am[1]) && houseNo(gR.formatted) && houseNo(am[1]) !== houseNo(gR.formatted);   // Google matched another street address: not a zip question (Dec 9)
          if (otherNoR && gR.zip !== newZip) console.log('[geocode] zip mismatch (address change) ' + newZip + ' vs ' + gR.zip + ' — Google matched a different street address (' + gR.formatted + '): keeping the typed address');
          if (gR && gR.zip && gR.zip !== newZip && !otherNoR && await zipMismatchReal(gR, newZip)) {
            state.addrMismatch = { typed: String(message).trim(), formatted: gR.formatted, zip: gR.zip }; saveFlowState();
            console.log('[geocode] zip mismatch — asking the customer (address change): typed ' + newZip + ', Google ' + gR.zip + ' (' + gR.formatted + ')');
            const bR = format === 'slack' ? '*' : '';
            const rR = 'Just to check the address — I found ' + bR + gR.formatted + bR + ', which is in ' + gR.zip + ', not ' + newZip + '. Is that the right place? Reply "yes" to use it, send the same address again to keep it as you typed it, or send the correct street address.';
            return res.json({ text: rR, response: rR });
          }
        }
        const prevCov = state.zip ? await checkStoreCoverage(state.zip) : null;
        let items = []; try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        // The store, not the client: SF and Boston are both "bevvibot" (Oct 5, DC: 94104 -> 02151 kept the SF lines).
        const basketEst = (items.find(li => li && li.establishmentId) || {}).establishmentId || '';
        const storeChanged = cov && cov.establishmentId && basketEst ? cov.establishmentId !== basketEst
          : !!(prevCov && cov && prevCov.client && cov.client && prevCov.client !== cov.client);
        console.log('[addr] address changed at ready: ' + JSON.stringify(state.address) + ' -> ' + JSON.stringify(am[1]) + ' | store changed: ' + storeChanged + ' | basket items: ' + items.length);
        const prevAddrA = state.address, prevZipA = state.zip;
        state.address = am[1]; state.zip = newZip; state.addrConfirmed = true; state.geocoded = null;
        // A new address empties the cart (DC, Oct 28: "if you change address ... you clear the basket"); it was moved to the
        // new store line by line (Oct 5). Not an email thread: there the address corrects the thread's own quote.
        const sameAddr = newZip === prevZipA && streetKey(am[1]) === streetKey(prevAddrA);
        let cleared = 0;
        if (items.length && !sameAddr && !/^email-/.test(sessionKey)) cleared = clearCart(state, email, format, 'address changed ' + JSON.stringify(prevAddrA) + ' -> ' + JSON.stringify(am[1]));
        saveFlowState();
        if (email) { try { const d2c = await getD2CSession(email) || {}; await saveD2CSession(email, Object.assign({}, d2c, { delivery_address: state.address, delivery_zip: newZip })); } catch (e) {} }
        // The request that wasn't found at the old store is run again at the new one (DC, Oct 28: Opus One, Mountain View ->
        // NYC), within 30 minutes.
        const nfA = state.notFoundAsk;
        if (!addrWithRequest && nfA && nfA.message && Date.now() - nfA.at < 30 * 60e3) {
          state.notFoundAsk = null;
          state.replyLead = 'Updated — delivering to ' + state.address + '.' + (cleared ? ' I cleared your earlier cart.' : '') + ' Here\'s what that store has:';
          console.log('[addr] re-running the request that wasn\'t found at the old store: ' + JSON.stringify(nfA.message).slice(0, 80));
          message = nfA.message; msgLower = message.toLowerCase().trim().replace(/\*/g, '').replace(/_/g, '');
          addrWithRequest = true;
        }
        if (addrWithRequest) {
          // The request is answered next (LLM); a proposal from it now prints the new address.
          if (email) Object.keys(packageCache).forEach(k => { if (k.startsWith(email + ':')) delete packageCache[k]; });
        } else {
        const usd2 = n => '$' + n.toFixed(2);
        // The whole basket, one line too (basketAfterChange lists 2+ lines only).
        const listB = () => { let b = []; try { b = JSON.parse(state.lastLineItems || '[]'); } catch (e) {} return b.length ? '\n\n' + b.map(li => (li.qty || li.quantity || 1) + 'x ' + li.name + ' — ' + usd2(parseFloat(li.price) || 0) + ' ea = ' + usd2((li.qty || li.quantity || 1) * (parseFloat(li.price) || 0))).join('\n') : ''; };
        const rA = 'Updated — delivering to ' + state.address + '.' + (cleared
          ? ' New address, new order — I cleared your earlier cart (' + cleared + (cleared === 1 ? ' item' : ' items') + '). What can I get you?'
          : items.length ? ' Your basket stays the same.' + listB() + '\n\nAnything else, or ready to place the order?' : ' What can I get you?')
          + (state.lastProposalUrl && items.length ? '\n\n(Your earlier proposal shows the old address — say "send the proposal" for an updated one.)' : '');
        return res.json({ text: rA, response: rA });
        }
      }
    }

    // ── BASKET HYGIENE (basket-hygiene.js): on-hand lines out, resolved substitutes cleared, client cleaned ──
    // In code, every turn, before anything reads the basket. Real case (Oct 2, DC's Goody thread): the wine DC
    // already has stayed on every PDF, "still need a substitute for Vodka" was repeated with Ketel One in the
    // basket, and the PDF was billed to "Goody Dipanjan Chatterjee CEO |".
    try {
      const BH = require('./basket-hygiene.js');
      const h = BH.check(state, { userName: context && context.user_name, message });
      if (h.released.length && JSON.stringify(h.released) !== JSON.stringify(state.onHandReleased || [])) {
        console.log('[basket-hygiene] on-hand product(s) the customer chose — ordered, never dropped as on-hand: ' + h.released.join(', '));
        state.onHandReleased = h.released; saveFlowState();
      }
      if (h.onHand.length && JSON.stringify(h.onHand) !== JSON.stringify(state.onHand || [])) {
        state.onHand = h.onHand;
        console.log('[basket-hygiene] on-hand list: ' + h.onHand.map(o => (o.qty ? o.qty + 'x ' : '') + o.name).join(', '));
      }
      if (h.droppedOnHand.length) {
        state.lastLineItems = JSON.stringify(h.items);
        if (state.zip) packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
        console.log('[basket-hygiene] on-hand DROPPED from the basket: ' + h.droppedOnHand.map(d => d.qty + 'x ' + d.name + ' (has "' + d.onHand + '")').join(', '));
        const note = 'I took these off the quote — you said you already have them: ' + h.droppedOnHand.map(d => d.qty + 'x ' + d.name).join(', ') + '.';
        const _jH = res.json.bind(res);
        res.json = (payload) => { try { if (payload && typeof (payload.text || payload.response) === 'string') { const t = note + '\n\n' + (payload.text || payload.response); payload.text = t; payload.response = t; } } catch (e) {} return _jH(payload); };
      }
      if (h.pendingCleared.length) {
        const gone = new Set(h.pendingCleared.map(c => c.pending));
        state.pendingSubstitutes = (state.pendingSubstitutes || []).filter(p => !gone.has(p));
        console.log('[basket-hygiene] pending substitute(s) already in the basket — cleared: ' + h.pendingCleared.map(c => c.pending + ' <- ' + c.by).join(', '));
      }
      if (h.client && state.savedClientName && h.client !== state.savedClientName) {
        console.log('[basket-hygiene] saved client cleaned: ' + JSON.stringify(state.savedClientName) + ' -> ' + JSON.stringify(h.client));
        state.savedClientName = h.client;
      }
      if (h.droppedOnHand.length || h.pendingCleared.length) saveFlowState();
    } catch (e) { console.log('[basket-hygiene] error: ' + e.message); }

    // ── NOTES ON THE CUSTOMER'S OWN REQUEST (original-compare.js requestNotes) ──
    // "• <a line of their original request> -> not both / doesn't look right". Real case (Oct 2, DC's Goody thread):
    // the LLM asked about each one, acted on none, and the wrapped "doesn;t look rith" came back as an instruction.
    // "A (or B) -> not both" keeps A (their first choice) and removes B; "doesn't look right" shows that line's
    // comparison from code; the reply is the code comparison. A note that is neither goes to the LLM (what was
    // done is in its context).
    if (state.originalRequest && !state.orderStep && !state.proposalStep) {
      try {
        const OC = require('./original-compare.js');
        const notes = OC.requestNotes(message, state.originalRequest, state.onHand || []);
        if (notes.length) {
          let itemsN = []; try { itemsN = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          const done = [];
          for (const nt of notes.filter(x => x.kind === 'not_both')) {
            const r = OC.applyNotBoth(itemsN, nt);
            if (r.removed.length) { itemsN = r.items; done.push('removed ' + r.removed.join(', ') + ' — you asked for ' + r.main + ' or ' + r.alt + ', not both; I kept your first choice (' + r.main + '). Say so if you\'d rather have ' + r.alt + ' instead'); }
            console.log('[request-notes] not both: ' + JSON.stringify(nt.quote.slice(0, 60)) + (r.removed.length ? ' -> removed ' + JSON.stringify(r.removed) : ' -> nothing to remove (' + (r.why || 'only one of them is in the basket') + ')'));
          }
          if (done.length) {
            state.lastLineItems = JSON.stringify(itemsN);
            if (state.zip) packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
            saveFlowState(); events.action('updated_basket');
          }
          const other = notes.filter(x => x.kind === 'other');
          console.log('[request-notes] ' + notes.length + ' note(s): ' + notes.map(x => x.kind).join(',') + (other.length ? ' — ' + other.length + ' left to the LLM' : ' — reply written in code'));
          if (!other.length) {
            const cmp = OC.compare(state.originalRequest, itemsN, state.onHand || []);
            const rep = OC.reply(cmp, state.onHand || []);
            const tag = { ok: 'matches', short: 'SHORT', over: 'more than asked', missing: 'NOT IN THE QUOTE', unclear: 'the catalog name doesn\'t give the pack size — please check' };
            const flagged = notes.filter(x => x.kind === 'wrong').map(nt => nt.rows.map(rw => { const c = cmp.rows.find(z => z.asked === rw.text.replace(/\s+/g, ' ').trim()); return '- ' + rw.text + ' — ' + (c ? tag[c.status] + (c.have ? ': ' + c.have : '') + (c.fix ? ' → I\'d change it to ' + c.fix.to + 'x' : '') : 'not found'); }).join('\n'));
            if (rep.fixes.length) state.pendingCompareFixes = rep.fixes;
            saveFlowState();
            const txt = (done.length ? 'Done — ' + done.join('; ') + '.\n\n' : '') + (flagged.length ? 'The lines you flagged, as the quote has them now:\n' + flagged.join('\n') + '\n\n' : '') + rep.text;
            return res.json({ text: txt, response: txt });
          }
          if (done.length) {
            state.codeDoneThisTurn = done.slice();
            const _jN = res.json.bind(res);
            res.json = (payload) => { try { const t0 = payload && (payload.text || payload.response); if (typeof t0 === 'string') { const t = 'Done — ' + done.join('; ') + '.\n\n' + t0; payload.text = t; payload.response = t; } } catch (e) {} return _jN(payload); };
          }
        }
      } catch (e) { console.log('[request-notes] error (left to the LLM): ' + e.message); }
    }

    // ── ANNOTATED REPLY (annotated-reply.js): "<a line of Rachel's reply> -> <answer>", pair by pair, in code ──
    // Real case (Oct 2, DC's Goody thread): "San Pellegrino 500 ML 12-pack — $19.94 (need 4x...) -> this is good"
    // went in at 1x beside the sparkling water it was meant to replace, and the ginger beer question in the same
    // email was dropped. Accepted options are applied here (the product = brand + price among those just shown,
    // the line = the section it was offered under, qty = the "need Nx" it was offered at); the rest go to the LLM
    // with what was already done, and the substitute heuristics are skipped for the turn.
    let skipSubMerge = false;
    let pickDeferredToLLM = false;
    try {
      const AR = require('./annotated-reply.js');
      const lastRA = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';
      const pairs = state.orderStep || state.proposalStep ? [] : AR.parse(message, lastRA);
      if (pairs.length) {
        skipSubMerge = true;
        let shownAR = []; try { shownAR = JSON.parse(state.lastShownProducts || '[]'); } catch (e) {}
        const done = [], open = [];
        for (const p of pairs) {
          const tag = JSON.stringify(p.quote.slice(0, 60)) + ' -> ' + JSON.stringify(p.answer.slice(0, 40));
          // A note on a BASKET line ("1x Owen's ... -> Remove this", "-> Make this 2 bottles", "-> This is good"): applied here.
          const la = /^\s*(?:[-•*·]\s*)?\d+\s*x\s+/i.test(p.quote) ? AR.lineAction(p.answer) : null;
          if (la) {
            let itemsL = []; try { itemsL = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
            const qn = AR.quoteName(p.quote);
            let li = itemsL.findIndex(x => String(x.name || '').trim().toLowerCase() === qn.toLowerCase());
            if (li < 0) li = basketLineFor(itemsL, qn);
            if (li < 0) { open.push(p); console.log('[annotated] ' + tag + ': no basket line ' + JSON.stringify(qn) + ' — left to the LLM'); continue; }
            const ln = itemsL[li];
            if (la.keep) { done.push('kept ' + (ln.qty || 1) + 'x ' + ln.name); console.log('[annotated] KEPT: ' + tag); continue; }
            if (la.remove) { itemsL.splice(li, 1); done.push('removed ' + ln.name); }
            else { const was = ln.qty || 1; ln.qty = la.qty; if (ln.quantity != null) ln.quantity = la.qty; done.push(ln.name + ' ' + was + ' -> ' + la.qty); }
            state.lastLineItems = JSON.stringify(itemsL); saveFlowState();
            console.log('[annotated] APPLIED: ' + tag + ' -> ' + (la.remove ? 'removed' : 'qty ' + la.qty) + ' (' + ln.name + ')');
            continue;
          }
          if (!p.accept) { open.push(p); console.log('[annotated] ' + tag + ': not an acceptance — left to the LLM'); continue; }
          let itemsAR = []; try { itemsAR = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          const prod = AR.productFor(p.quote, shownAR);
          const idx = AR.lineForHeader(p.header, itemsAR);
          if (!prod) { open.push(p); console.log('[annotated] ' + tag + ': not ONE product just shown (brand + price) — left to the LLM'); continue; }
          if (idx < 0) { open.push(p); console.log('[annotated] ' + tag + ': no single basket line for section ' + JSON.stringify(p.header) + ' — left to the LLM'); continue; }
          const was = itemsAR[idx];
          const r = await applyBasketSubstitute(sessionKey, email, was.name, prod.name, parseFloat(prod.price) || 0, prod.size || prod.sizeStr || '');
          if (!(r && r.success)) { open.push(p); console.log('[annotated] ' + tag + ': substitute FAILED (' + ((r && r.error) || '?') + ') — left to the LLM'); continue; }
          const stAR = getState(sessionKey);
          let after = []; try { after = JSON.parse(stAR.lastLineItems || '[]'); } catch (e) {}
          const li = after.find(x => x.name === prod.name || (prod.product_id && x.product_id === prod.product_id));
          // The replacement keeps what the customer asked for (the label) — the original-request comparison and
          // basketLineFor find the line by it (Oct 2 replay: San Pellegrino lost "Sparkling Water 24-pack").
          if (li && was.label && li.label !== was.label) li.label = was.label;
          if (li && p.qty && li.qty !== p.qty) { li.qty = p.qty; if (li.quantity != null) li.quantity = p.qty; }
          if (li) { stAR.lastLineItems = JSON.stringify(after); saveFlowState(); }
          const q = (li && li.qty) || p.qty || 1;
          done.push(q + 'x ' + prod.name + ' replaces ' + was.qty + 'x ' + was.name);
          console.log('[annotated] APPLIED: ' + tag + ' -> ' + was.name + ' replaced by ' + q + 'x ' + prod.name + ' (section ' + JSON.stringify(p.header) + ')');
        }
        if (done.some(d => !/^kept /.test(d))) events.action('updated_basket');   // getState returns this same state object
        if (done.length && !open.length) {
          let itemsD = []; try { itemsD = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          const tot = itemsD.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
          const txt = 'Done — ' + done.join('; ') + '.\n\nYour order now:\n' + itemsD.map(li => { const q = li.qty || li.quantity || 1, pr = parseFloat(li.price) || 0; return q + 'x ' + li.name + ' — $' + pr.toFixed(2) + ' ea = $' + (q * pr).toFixed(2); }).join('\n') + '\n\nProduct total: $' + tot.toFixed(2);
          return res.json({ text: txt, response: txt });
        }
        if (done.length) {
          // The LLM answers only the open pairs; what code did goes in its context (never in the customer's words —
          // instructions.js would read it as an instruction), and the reply opens with it + the basket, in code.
          message = open.map(p => p.quote + ' -> ' + p.answer).join('\n');
          state.codeDoneThisTurn = done.slice();
          const _jA = res.json.bind(res);
          res.json = (payload) => {
            try {
              const t0 = payload && (payload.text || payload.response);
              if (typeof t0 === 'string') {
                let itemsD = []; try { itemsD = JSON.parse(getState(sessionKey).lastLineItems || '[]'); } catch (e) {}
                const tot = itemsD.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
                const list = /Product total/i.test(t0) ? '' : '\n\nYour order now:\n' + itemsD.map(li => { const q = li.qty || li.quantity || 1, pr = parseFloat(li.price) || 0; return q + 'x ' + li.name + ' — $' + pr.toFixed(2) + ' ea = $' + (q * pr).toFixed(2); }).join('\n') + '\n\nProduct total: $' + tot.toFixed(2);
                const t = 'Done — ' + done.join('; ') + '.\n\n' + t0 + list;
                payload.text = t; payload.response = t;
              }
            } catch (e) {}
            return _jA(payload);
          };
        }
      }
    } catch (e) { console.log('[annotated] error (left to the LLM): ' + e.message); }

    // ── ORIGINAL REQUEST vs QUOTE (original-compare.js): the comparison reply and its fixes, in code ──
    // Real case (Oct 2, DC's Goody thread): given the computed table as fact, the LLM still said the on-hand wine was
    // in the basket and San Pellegrino was 1x (it was 4x). The reply is now written here; "make the changes" applies
    // the quantity fixes it listed (and nothing else); any other reply drops them.
    try {
      const OC = require('./original-compare.js');
      const fixes = state.pendingCompareFixes;
      // The model decides (rule 11): a yes to "want me to make those changes?"; isApplyAsk is the logged no-reading fallback.
      if (fixes && fixes.length && !state.orderStep && !state.proposalStep && (await modelDecides('original-compare', sessionKey, message, c => readsIntent(c, 'confirm_yes') && !c.ops.length, () => OC.isApplyAsk(message)))) {
        let itemsF = []; try { itemsF = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        const applied = [];
        for (const f of fixes) {
          const li = itemsF.find(x => x.name === f.name);
          if (!li) { console.log('[original-compare] fix skipped — ' + JSON.stringify(f.name) + ' is no longer in the basket'); continue; }
          if ((li.qty || li.quantity || 1) !== f.from) { console.log('[original-compare] fix skipped — ' + f.name + ' is now ' + (li.qty || li.quantity) + 'x (was ' + f.from + 'x when offered)'); continue; }
          li.qty = f.to; if (li.quantity != null) li.quantity = f.to;
          applied.push(f.name + ' ' + f.from + 'x → ' + f.to + 'x');
        }
        delete state.pendingCompareFixes;
        if (applied.length) {
          state.lastLineItems = JSON.stringify(itemsF);
          if (state.zip) packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
          saveFlowState(); events.action('updated_basket');
          console.log('[original-compare] APPLIED the offered fixes: ' + applied.join('; '));
          const tot = itemsF.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
          const txt = 'Done — ' + applied.join('; ') + '.\n\nYour order now:\n' + itemsF.map(li => { const q = li.qty || li.quantity || 1, pr = parseFloat(li.price) || 0; return q + 'x ' + li.name + ' — $' + pr.toFixed(2) + ' ea = $' + (q * pr).toFixed(2); }).join('\n') + '\n\nProduct total: $' + tot.toFixed(2);
          return res.json({ text: txt, response: txt });
        }
      } else if (fixes) delete state.pendingCompareFixes;
      // The model decides (rule 11; Dec 8, Sean: "don't change the quantity from the original ask. Bump ... all to 3" matched the
      // "original ask" pattern and got a comparison instead of the 5 changes the readers read): a compare ask that changes
      // nothing. isCompareAsk is the logged no-reading fallback.
      if (state.originalRequest && !state.orderStep && !state.proposalStep && (await modelDecides('original-compare', sessionKey, message, c => c.asks.compare_original && !c.ops.length, () => OC.isCompareAsk(message)))) {
        let itemsC = []; try { itemsC = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        const cmp = OC.compare(await originalRequestFor(state), itemsC, state.onHand || []);
        if (!cmp.rows.length) throw new Error('no lines read from the original request — no comparison sent');
        const r = OC.reply(cmp, state.onHand || []);
        console.log('[original-compare] reply written in code: ' + cmp.rows.map(x => x.status).join(',') + (cmp.extra.length ? ' | extra: ' + JSON.stringify(cmp.extra) : '') + (r.fixes.length ? ' | fixes offered: ' + JSON.stringify(r.fixes) : ''));
        if (r.fixes.length) state.pendingCompareFixes = r.fixes;
        saveFlowState();
        return res.json({ text: r.text, response: r.text });
      }
    } catch (e) { console.log('[original-compare] error (left to the LLM): ' + e.message); }

    // ── STATE: ready — pass to Rachel ──────────────────────────────────────
    // "only 750 mL or above" in THIS message, read by the model (rule 11) — the CTA's stand-in offer never goes smaller
    state.turnMinBottleMl = isInternalMsgEarly(message) ? 0 : await MF.minBottleMl(message, { qa: isQA });
    console.log('[turn] state.step:', state.step, '| pendingSubstitutes:', JSON.stringify(state.pendingSubstitutes), '| message:', JSON.stringify(message).slice(0,80));
    { const _turnMsg = message; const _json = res.json.bind(res); const _hist0 = sessions[sessionKey], _len0 = (_hist0 || []).length;
      res.json = (payload) => { try { const h = sessions[sessionKey]; recordTurn(sessionKey, _turnMsg, payload && (payload.text || payload.response), h !== _hist0 || (h || []).length !== _len0); } catch (e) {} return _json(payload); }; }
    // ── HELD SWAP + QUANTITY ANSWER (pending-sub-qty.js, Nov 20) ── Rachel asked "how many <replacement>?" because the
    // original line was gone and no quantity was known; this bare number completes that swap in code — only on the basket
    // Rachel asked about, and only while the replacement is still in the catalog. Else nothing changes and she says why.
    if (pendSubQ && !pendSubQ.used) {
      pendSubQ.used = true;
      const { p: pq, n: nq } = pendSubQ;
      let itQ = []; try { itQ = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      const chk = PSQ.check(pq, itQ, basketLineFor);
      let whyQ = chk.ok ? '' : chk.why, rowQ = null;
      if (!whyQ) {
        try { rowQ = PSQ.findProduct(await catalogSearch(state.zip || '', pq.replacement), pq.replacement); if (!rowQ) whyQ = 'the replacement is not in this store\'s catalog now'; }
        catch (e) { whyQ = 'the catalog check failed (' + e.message + ')'; }
      }
      let tQ = '';
      if (whyQ) {
        console.log('[confirm-substitute] quantity answer ' + nq + ' NOT applied - ' + whyQ + ' (swap ' + JSON.stringify(pq.replacement) + ' for ' + JSON.stringify(pq.original) + ')');
        tQ = /catalog/.test(whyQ) ? 'I couldn\'t add ' + pq.replacement + ' — it isn\'t available at this store right now, so your basket is unchanged. Want me to show you similar options?'
          : 'I haven\'t added the ' + pq.replacement + ' — ' + (/changed/.test(whyQ) ? 'your basket changed since I asked' : /back/.test(whyQ) ? 'the ' + pq.original + ' is back in your basket' : 'that question has expired') + ', so nothing was changed. Tell me how many ' + pq.replacement + ' you\'d like and I\'ll put them in.';
      } else {
        const rQ = await applyBasketSubstitute(sessionKey, email, pq.original, rowQ.name || pq.replacement, parseFloat(rowQ.salePrice || rowQ.price) || pq.price, rowQ.sizeStr || rowQ.size || pq.size, { qty: nq });
        if (!rQ || rQ.success === false) {
          console.log('[confirm-substitute] quantity answer ' + nq + ' NOT applied - the swap was refused: ' + ((rQ && rQ.error) || '?'));
          tQ = 'I couldn\'t put the ' + pq.replacement + ' in your basket, so nothing was changed. Want me to search for it again?';
        } else {
          console.log('[confirm-substitute] quantity answer ' + nq + ' -> ' + (rQ.qty || nq) + 'x ' + (rowQ.name || pq.replacement) + ' in place of ' + JSON.stringify(pq.original));
          retirePendingFor(state, rowQ.name || pq.replacement);
          events.action('updated_basket');
          tQ = 'Got it — ' + (rQ.qty || nq) + 'x ' + (rowQ.name || pq.replacement) + ' in place of the ' + pq.original + '.' + basketAfterChange(state) + '\n\nAnything else, or ready to place the order?';
        }
      }
      return res.json({ text: tQ, response: tQ });
    }
    // ── WHICH LINE DOES THE ADDED PRODUCT REPLACE? (add-replace.js, Nov 20) ── the answer to Rachel's question when 2+ basket
    // lines had the product's type: a line named = replaced at its qty; "new line" / "both" / "keep them" = added; anything
    // else = the question is dropped (logged) and the message goes on as usual.
    if (pendAddR && Date.now() - (pendAddR.at || 0) < 30 * 60 * 1000) {
      let itR0 = []; try { itR0 = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      const ansR = AR.answer(message, pendAddR, itR0, basketLineFor), pp = pendAddR.product, qA = pendAddR.qty || 0;
      pendAddR = null;
      if (!ansR) console.log('[add-item] which-line question dropped - the answer named no line and no "new line" (' + JSON.stringify(String(message).slice(0, 60)) + '; ' + pp.name + ')');
      else if (ansR.action === 'replace') {
        const rA0 = await applyBasketSubstitute(sessionKey, email, ansR.line.name, pp.name, pp.price, pp.size);
        if (!(rA0 && rA0.success === false)) {
          const kq0 = (rA0 && Number(rA0.qty) > 0 ? Number(rA0.qty) : 0) || ansR.line.qty || ansR.line.quantity || 1;
          console.log('[add-item] replaced ' + JSON.stringify(ansR.line.name) + ' with ' + JSON.stringify(pp.name) + ' qty ' + kq0 + ' - reason: the customer chose that line');
          retirePendingFor(state, pp.name); events.action('updated_basket');
          const tA0 = 'Got it — ' + kq0 + 'x ' + pp.name + ' (replacing ' + ansR.line.name + ').' + basketAfterChange(state) + '\n\nAnything else, or ready to place the order?';
          return res.json({ text: tA0, response: tA0 });
        }
        console.log('[add-item] which-line answer NOT applied - the swap was refused: ' + ((rA0 && rA0.error) || '?'));
      } else {
        const rA1 = await applyBasketSubstitute(sessionKey, email, '', pp.name, pp.price, pp.size, qA ? { add: true, qty: qA } : { add: true });
        if (!(rA1 && rA1.success === false)) {
          console.log('[add-item] added as new line - the customer chose a new line (' + pp.name + (qA ? ' x' + qA : '') + ')');
          retirePendingFor(state, pp.name); events.action('updated_basket');
          if (qA) { try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''); const row = it.find(x => nk(x.name) === nk(pp.name)); if (row) { row.qty = qA; row.quantity = qA; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {} }
          else state.pendingQtyFor = pp.name;
          saveFlowState();
          const tA1 = qA ? 'Added ' + qA + 'x ' + pp.name + ' as a new line.' + basketAfterChange(state) + '\n\nAnything else, or ready to place the order?'
            : 'Added ' + pp.name + ' as a new line. How many bottles would you like?';
          return res.json({ text: tA1, response: tA1 });
        }
        console.log('[add-item] which-line answer NOT applied - the add was refused: ' + ((rA1 && rA1.error) || '?'));
      }
    }
    // ── A FILE THAT NEVER ARRIVED (Oct 29, DC on claude.ai: "@/mnt/user-data/attachments/...arch_ny_proposal.pdf the alcohol
    // in this menu") ── a Claude app passes the customer's attachment as a path on its own machine; the file itself never
    // reaches Rachel, and the LLM said "that's a limitation on my end" (F-0110). Answered in code, every channel.
    {
      const lostFile = String(message || '').match(/(?:^|[\s"'@(])(\/mnt\/(?:user-data|data)\/[^\s"')]+?\.(pdf|xlsx?|csv|png|jpe?g|heic|docx?))\b/i);
      const gotFiles = [].concat(Array.isArray(images) ? images : [], Array.isArray(req.body.files) ? req.body.files : []).some(f => f && f.data);
      if (lostFile && !gotFiles && (OW.listItems(message) || []).length < 2) {
        const nm = lostFile[1].split('/').pop().replace(/^[0-9a-f]{8}-/i, '');
        console.log('[order-file] a file path with no file: ' + JSON.stringify(lostFile[1]) + ' — asked for the list as text');
        const t = 'Your file (' + nm + ') didn\'t come through to me — only its name did, so I can\'t see what\'s in it. Paste the drinks from it here (names, sizes and quantities) and I\'ll build the order right away.';
        return res.json({ text: t, response: t });
      }
    }
    // ── A CHANGE TO A PLACED ORDER, EMAIL (DC, Oct 28: "fetch the last order and apply the change, seamlessly") ──────────
    // Bevvi has no order-update API, so the change is applied to a copy: the placed order's lines and details come back
    // (placedOrder.line_items / email_order), the change is applied by the usual email paths (quote edits, the email order
    // step's details), and the email order step places the corrected order with a new Payment Link that names the order it
    // replaces. DC chose: replace only (no support email), also when the customer said it was paid. A cancel still goes to
    // support (nothing to replace it with). An item change the code couldn't apply (the LLM handles it) is not placed blind:
    // the reply asks for "place the order". Slack / WhatsApp / claude.ai: the PLACED ORDER block below.
    if ((/^email-/.test(sessionKey) || (context && context.email_subject)) && state.step === 'ready' && state.placedOrder && !state.placedOrder.resolved && !state.orderStep && !state.proposalStep && !isInternalMsgEarly(message)) {
      const poX = state.placedOrder;
      let cartX = 0, itemsX = []; try { cartX = JSON.parse(state.lastLineItems || '[]').length; itemsX = JSON.parse(poX.line_items || '[]'); } catch (e) {}
      const prX = await placedOrderRead(sessionKey, message, poX);   // the model's reading (rule 11); patterns with none
      const changeX = prX.change;
      if (!cartX && itemsX.length && changeX && !prX.cancel) {
        if (prX.paid && !poX.paid_reported) { poX.paid_reported = true; poX.paid_reported_at = Date.now(); }
        state.lastLineItems = poX.line_items;
        state.emailOrder = Object.assign({}, poX.email_order || {});
        poX.reopened = true; poX.resolved = true; state.emailReplace = poX.order_id;
        saveFlowState();
        console.log('[order-change] email: order ' + poX.order_id + ' restored (' + itemsX.length + ' line(s)' + (poX.paid_reported ? ', customer said PAID' : '') + ') — applying the change, then placing the replacement: ' + JSON.stringify(message).slice(0, 80));
      }
    }
    // ── PRICE SWAPS (price-swap.js; DC, Nov 14: "if a customer is asking for the swaps, don't add as options but make the
    // swap") ── a per-bottle limit stated THIS message ("The bottles should not exceed $15 for wine", "the average price ...
    // $15") against a basket with dearer bottles of that kind: each is swapped in code for a same-type, same-size bottle
    // within the limit, at its qty. Nov 13 (two Eterra Kitchen email quotes): the model listed cheaper bottles, the PDF
    // printed them as options and the basket kept Cloudy Bay $37 / Joseph Phelps $71 / Kim Crawford $17. Every channel.
    if (state.step === 'ready' && !state.orderStep && !state.proposalStep && !state.replacingOrder) {
      try {
        const PS = require('./price-swap.js');
        // The limit read for THIS message above (the model's reading when it has one — rule 11), never a second pattern read:
        // Dec 9 (DC on Slack) the model read "not below $50" as min $50, the pattern here re-read it as max $50 and swapped
        // Caymus $103 / Phelps $71 / Far Niente $79 DOWN to $38-$49 bottles, twice.
        const bpS = (state.bottlePrice && state.bottlePrice.turnMsg === String(message)) ? state.bottlePrice : null;
        let sItems = []; try { sItems = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        const over = bpS && sItems.length ? PS.overLimit(sItems, bpS) : [];
        if (over.length && PS.asksForOptions(message)) { console.log('[price-swap] NOT swapped — the customer asked to see alternatives/options (the model lists them)'); over.length = 0; }
        // The price belongs to a replacement the customer names ("replace the Veuve with a prosecco around $30 per bottle"): not a
        // cap on every line (Nov 27 nightly, proposal-edits-first: both wine lines "kept", the Corona change + the PDF lost).
        if (over.length && (await modelDecides('price-swap', sessionKey, message, c => c.ops.some(o => o.op === 'replace' || (o.op === 'add_new' && o.replaces > 0)), () => /\b(?:replace|swap|switch|instead\s+of|in\s+place\s+of)\b[^.!?\n]{0,80}\b(?:with|for|to)\b[^.!?\n]{0,40}\$\s?\d/i.test(message)))) { console.log('[price-swap] NOT swapped — the price is for the replacement the customer named'); over.length = 0; }
        if (over.length) {
          const swaps = [], kept = [];
          for (const i of over) {
            const line = sItems[i], q = PS.queryFor(line);
            let rows = [];
            try {
              const r = await callShoppingTool('product_query', { queries: [{ name: q, category: bpS.category === 'spirits' ? 'liquor' : 'wine', limit: 24, max_price: PS.hasMax(bpS) ? bpS.max : 0, min_price: bpS.min || 0 }], zip: state.zip, email: 'line-resolve@getbevvi.com' });
              rows = ((r && r.results) || []).flatMap(x => x.products || []);
            } catch (e) { console.log('[price-swap] search for ' + JSON.stringify(q) + ' failed: ' + e.message); }
            const row = PS.pick(rows, line, bpS);
            if (row) { const nl = PS.swapLine(line, row); swaps.push({ from: line, to: nl, qty: line.qty || 1 }); sItems[i] = nl; console.log('[price-swap] ' + line.name + ' $' + PS.priceOf(line) + ' -> ' + row.name + ' $' + PS.priceOf(row) + ' x' + (line.qty || 1) + ' (searched ' + JSON.stringify(q) + ', limit ' + PS.limitText(bpS) + ')'); }
            else { kept.push(line); console.log('[price-swap] KEPT ' + line.name + ' $' + PS.priceOf(line) + ' — no ' + JSON.stringify(q) + ' of the same type/size at ' + PS.limitText(bpS) + ' here (' + rows.length + ' row(s) searched)'); }
          }
          const doneTxt = PS.describe(swaps, kept, bpS);
          if (swaps.length) {
            state.lastLineItems = JSON.stringify(sItems);
            packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
            try { saveBasket(email, state.lastLineItems, '', format || 'slack').catch(() => {}); } catch (e) {}
            state.shownOptions = null; state.proposalWithOptions = false;   // the swap IS the answer — never options on the PDF
            state.pendingSubstitutes = []; state.pendingAddOffer = null; state.lastCta = null;
          }
          saveFlowState();
          const asksProposal = await modelDecides('price-swap', sessionKey, message, c => readsIntent(c, 'proposal'), () => /\b(?:proposal|porposal|propsal|pdf|quote)\b/i.test(message));
          if (PS.onlyPriceAsk(message, bpS) && (state.lastProposalUrl || !asksProposal)) {
            let txt = doneTxt + '\n\n' + PS.basketText(sItems);
            if (state.lastProposalUrl && swaps.length) {
              const subj = String(state.emailSubject || (context && context.email_subject) || '');
              const client = state.savedClientName || require('./email-subject.js').clientLabeledIn(state.originalRequest || message) || require('./email-subject.js').clientFromSubject(subj) || String((context && context.user_name) || '').trim();
              try { const url = await quotePdf(state, sItems, String(client || '').trim(), state.savedEventDate || '', 0); txt += '\n\nYour updated PDF proposal is attached: ' + url; console.log('[price-swap] proposal regenerated with the swaps (no options)'); }
              catch (e) { console.log('[price-swap] PDF regeneration failed (swaps kept, customer told): ' + e.message); txt += "\n\nI couldn't regenerate the PDF just now — reply \"send the proposal\" and I'll try again."; }
              txt += '\n\nReply with any other changes, or say "place the order" when you\'re ready.';
            } else txt += '\n\nWould you like a PDF proposal, or shall I place the order?';
            console.log('[price-swap] reply written in code (' + swaps.length + ' swapped, ' + kept.length + ' kept)');
            return res.json({ text: txt, response: txt });
          }
          // More in the message (a proposal to start, other changes): the flow goes on with the swapped basket, told.
          state.codeDoneThisTurn = (state.codeDoneThisTurn || []).concat(swaps.map(s => 'swapped ' + s.from.name + ' for ' + s.to.name + ' (' + s.qty + 'x, within the customer\'s ' + PS.limitText(bpS) + ' a bottle)'), kept.map(k => 'kept ' + k.name + ' — nothing of that kind at ' + PS.limitText(bpS) + ' here'));
          console.log('[price-swap] swaps applied; the rest of the message goes on (' + (asksProposal ? 'proposal ask' : 'other instructions') + ')');
          const _jS = res.json.bind(res);
          res.json = (payload) => { try { const t0 = payload && (payload.text || payload.response); if (typeof t0 === 'string' && doneTxt) { const t = doneTxt + '\n\n' + t0; payload.text = t; payload.response = t; } } catch (e) {} return _jS(payload); };
        }
      } catch (e) { console.log('[price-swap] error (left to the flow): ' + e.message); }
    }
    // ── QUOTE EDITS (quote-edits.js) ─────────────────────────────────────────────────────────────────
    // "Remove the following ... remove all beer in bottles ... I only need 1 case ... resend the updated
    // quote" against a quote the customer already has: parsed and applied in code, every change listed,
    // the PDF regenerated. Real case (Sep 29, Gen II Fund): there was no deterministic path — the LLM's
    // update_quantity matched by substring ("Cantena" missed Catena), had no "all bottled beer" rule and
    // nothing re-sent the PDF. Scope: email sessions and sessions that already have a proposal; an edit
    // that also ADDS items goes to the LLM (adds need a catalog search). Removals/quantities only.
    let preText = '';   // quote edits applied this turn, shown above the order reply when the same email also orders
    // ── SIZE ONLY (bottle-only.js; Nov 18, DC on Slack: "Use only 750 ml bottles… use high west for bourbon") ────────────
    // Each wine / spirit line in another size -> the same product in that size at the same volume (in code); none in that
    // size = kept and said. The rest of the message ("use high west for bourbon") goes on as its own message.
    if (state.step === 'ready' && !state.orderStep && !state.proposalStep && !state.emailReplace && !state.replacingOrder && !isInternalMsgEarly(message)) {
      const BO = require('./bottle-only.js');
      const wantMl = isInternalMsgEarly(message) ? 0 : await MF.exactBottleMl(message, { qa: isQA });   // the model reads it (rule 11)
      let itS = []; try { itS = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      if (wantMl && itS.length) {
        state.bottleSizeOnly = wantMl;
        const isWS = li => /^(?:wine|spirits?|liquor)$/i.test(String(li.category || '')) || /^spirit:|^(?:red|white|rose|sparkling)$/.test(require('./drink-type.js').typeOf({ name: li.name }));
        const off = itS.filter(li => isWS(li) && !/\b\d+\s*x\s*\d/i.test(li.name) && BO.mlOf(li.name + ' ' + (li.size || '')) && Math.abs(BO.mlOf(li.name + ' ' + (li.size || '')) - wantMl) > wantMl * 0.05);
        const resized = [], kept = []; let listCountUsed = false;
        const restS0 = BO.remainderOf(message).toLowerCase();
        for (const li of off) {
          // a line the rest of the message changes ("use high west for bourbon") is left to it — never "kept" then swapped
          { const st = require('./spirit-type.js').spiritType(li.name); if (restS0 && st && new RegExp('\\b' + st + '\\b').test(restS0)) { console.log('[size-only] ' + li.name + ' left to the rest of the message (' + JSON.stringify(restS0) + ')'); continue; } }
          const ml0 = BO.mlOf(li.name + ' ' + (li.size || '')), q0 = Number(li.qty || li.quantity) || 1;
          let prods = [];
          try {
            const rr = await fetch(STAGING.SA_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'product_query', arguments: { queries: [{ name: BO.coreOf(li.name) + ' ' + wantMl + ' mL', limit: 8 }], zip: state.zip || '', email } } }) });
            const rt = await rr.text(); const rl = rt.split('\n').find(l => l.startsWith('data:'));
            const rres = rl ? JSON.parse(JSON.parse(rl.replace('data:', '').trim()).result.content[0].text) : null;
            prods = (rres && rres.results && rres.results[0] && rres.results[0].products) || [];
          } catch (e) { console.log('[size-only] search failed for ' + li.name + ': ' + e.message); }
          const p = BO.sameInSize(li.name, prods, wantMl);
          if (!p) { kept.push(li.name); console.log('[size-only] KEPT ' + li.name + ' — not carried in ' + wantMl + ' mL (' + prods.length + ' result(s) searched)'); continue; }
          let q = Math.max(1, Math.ceil(q0 * ml0 / wantMl - 0.02));
          // The customer's own count for this product IN this size wins over the volume (Dec 10, DC on Slack: "Ketel One 1 x 1L btl"
          // had gone in as 2 x 750 mL; "I asked for 1 L bottles" made it 2 x 1 L "same volume" — the list said 1). Their original
          // list line (state.originalRequest) for this product, with a count, in wantMl bottles = that count.
          try {
            const OCq = require('./original-compare.js');
            const rowsQ = OCq.parseRequest(state.originalRequest || '').filter(r => r.counted && r.ml && r.qty > 0 && r.pack === 1 && Math.abs(r.ml / r.qty - wantMl) <= wantMl * 0.05);
            let bestQ = null, bsQ = 0;
            for (const r of rowsQ) { const sc = Math.max(...r.names.map(n => OCq.matchScore(n, { name: li.name }))); if (sc > bsQ) { bsQ = sc; bestQ = r; } }
            if (bestQ && bsQ >= 1 && bestQ.qty !== q) { listCountUsed = true; console.log('[size-only] ' + li.name + ': the customer\'s list asked ' + bestQ.qty + ' x ' + wantMl + ' mL (' + JSON.stringify(bestQ.text) + ') — ' + bestQ.qty + ', not ' + q + ' by volume'); q = bestQ.qty; }
          } catch (e) { console.log('[size-only] original-request count check failed: ' + e.message); }
          const inv = Number(p.in_stock != null ? p.in_stock : p.inventory);
          if (inv > 0 && inv < q) { kept.push(li.name + ' (only ' + inv + ' in ' + wantMl + ' mL in stock)'); console.log('[size-only] KEPT ' + li.name + ' — ' + p.name + ' has ' + inv + ' in stock, ' + q + ' needed (stock.js)'); continue; }
          const r = await applyBasketSubstitute(sessionKey, email, li.name, p.name, parseFloat(p.salePrice || p.price) || 0, p.sizeStr || p.size || '', { qty: q });
          if (r && r.success !== false) { const qd = Number(r.qty) || q; resized.push(q0 + 'x ' + li.name + ' → ' + qd + 'x ' + p.name); console.log('[size-only] ' + q0 + ' x ' + ml0 + ' mL ' + li.name + ' -> ' + qd + ' x ' + wantMl + ' mL ' + p.name + (qd === q ? ' (same volume)' : ' (asked ' + q + ')')); }
          else { kept.push(li.name); console.log('[size-only] KEPT ' + li.name + ' — the swap was refused: ' + ((r && r.error) || '?')); }
        }
        saveFlowState();
        const sizeL = wantMl >= 1000 ? (wantMl / 1000) + ' L' : wantMl + ' mL';
        const said = (resized.length ? 'Done — ' + sizeL + ' bottles only, ' + (listCountUsed ? 'with the counts from your list' : 'same amount to drink') + ':\n' + resized.map(x => '• ' + x).join('\n') : (off.length ? '' : 'Everything is already in ' + sizeL + ' bottles.'))
          + (kept.length ? (resized.length ? '\n\n' : '') + 'Not carried in ' + sizeL + ' here, so I kept ' + (kept.length === 1 ? 'it' : 'them') + ' as is: ' + kept.join(', ') + '. Say "find another" and I\'ll look for one in ' + sizeL + '.' : '');
        console.log('[size-only] ' + sizeL + ' only: ' + resized.length + ' line(s) resized, ' + kept.length + ' kept | session size ' + wantMl);
        const restS = BO.remainderOf(message);
        // A proposal the customer already has is regenerated (email quotes stay current, like QUOTE EDITS; any channel when the
        // message asks for it) — Nov 18: the resized basket was only listed, the PDF kept the 1.75 L bottles.
        let pdfS = '';
        if (!restS && resized.length && state.lastProposalUrl && (/^email-/.test(String(sessionKey || '')) || (await modelDecides('size-only', sessionKey, message, c => readsIntent(c, 'proposal'), () => /\b(?:proposal|pdf|quote|regenerate)\b/i.test(message))))) {
          try {
            let itP = []; try { itP = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
            const url = await quotePdf(state, itP, String(state.savedClientName || '').trim(), state.savedEventDate || '', 0);
            pdfS = '\n\nYour updated PDF proposal is attached: ' + url; console.log('[size-only] proposal regenerated (' + itP.length + ' lines): ' + url);
          } catch (e) { pdfS = '\n\nI couldn\'t regenerate the PDF just now — reply "send the proposal" and I\'ll try again.'; console.log('[size-only] proposal regeneration FAILED (changes kept, customer told): ' + e.message); }
        }
        if (!restS) {
          const rS = said + basketAfterChange(state) + pdfS + (pdfS ? '' : '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?');
          return res.json({ text: rS, response: rS });
        }
        // the rest goes on as its own message, told what was done
        state.codeDoneThisTurn = (state.codeDoneThisTurn || []).concat(resized.map(x => 'resized to ' + sizeL + ': ' + x), kept.map(k => 'kept (no ' + sizeL + '): ' + k));
        message = restS; msgLower = message.toLowerCase().trim();
        { const _jS = res.json.bind(res); const pS = said; res.json = (payload) => { try { const t0 = payload && (payload.text || payload.response); if (typeof t0 === 'string' && pS && t0.indexOf(pS) < 0) { payload.text = pS + '\n\n' + t0; payload.response = payload.text; } } catch (e) {} return _jS(payload); }; }
        console.log('[size-only] the rest of the message goes on: ' + JSON.stringify(restS));
      }
    }
    // ── DRINKS CHECK (drinks-check.js; Nov 21, DC on Slack: "how many total drinks?" / "is this enough for 35-40 people?" got
    // the basket only, then the model's hand counts) — answered in code from the live basket; a short one offers a concrete
    // top-up, and a yes to it is applied here.
    {
      const DCk = require('./drinks-check.js');
      let itD = []; try { itD = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      const tu = state.pendingDrinksTopUp;
      const trD = (tu || itD.length) && !isInternalMsgEarly(message) ? await readTurn(sessionKey, message) : null;   // the model decides (rule 11)
      const yesD = trD ? readsIntent(trD, 'confirm_yes') && !readsIntent(trD, 'confirm_no') : DCk.YES.test(message);
      if (tu && !(Date.now() - tu.at < 30 * 60000 && yesD && !state.orderStep && !state.proposalStep)) {
        console.log('[drinks-check] top-up offer ' + (Date.now() - tu.at >= 30 * 60000 ? 'lapsed' : 'not taken — ' + JSON.stringify(message.slice(0, 60))));
        state.pendingDrinksTopUp = null; saveFlowState();
      } else if (tu) {
        const nzD = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''), doneD = [];
        for (const t of tu.changes) { const row = itD.find(x => nzD(x.name) === nzD(t.name)); if (row && (+row.qty || 0) === t.from) { row.qty = t.to; row.quantity = t.to; row.qty_confirmed = true; doneD.push(t.name + ': ' + t.from + ' → ' + t.to); } }
        state.pendingDrinksTopUp = null;
        if (doneD.length) {
          state.lastLineItems = JSON.stringify(itD); packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
          state.pendingAddOffer = null; state.lastCta = null; saveFlowState();
          try { saveBasket(email, state.lastLineItems, '', format || 'slack').catch(() => {}); } catch (e) {}
          events.action('updated_basket');
          const rD = 'Done — here are the changes:\n\nQuantity changed:\n' + doneD.map(d => '• ' + d).join('\n') + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
          console.log('[drinks-check] top-up applied in code: ' + JSON.stringify(doneD));
          recordTurn(sessionKey, message, rD, false);
          return res.json({ text: rD, response: rD });
        }
        console.log('[drinks-check] top-up NOT applied — the basket changed since it was offered');
        saveFlowState();
      } else if (itD.length && !state.orderStep && !state.proposalStep && !isInternalMsgEarly(message) && (trD ? (trD.asks.drinks_enough !== !!DCk.asks(message) && console.log('[drinks-check] the model read ' + (trD.asks.drinks_enough ? 'a drinks check' : 'no drinks check') + ' — the model decides'), trD.asks.drinks_enough) : DCk.asks(message))) {
        const ep = state.eventParams || {}, ef = state.eventFacts || {}, st = DCk.statedIn(message);
        const usersD = (sessions[sessionKey] || []).filter(m => m && m.role === 'user' && typeof m.content === 'string').slice(-12).map(m => m.content);
        const frGH = (await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {};
        const guestsD = (+frGH.guests > 0 ? +frGH.guests : 0) || st.guests || parseInt(ef.guests || ep.guests, 10) || 0, hoursD = (+frGH.hours > 0 ? +frGH.hours : 0) || st.hours || parseFloat(ef.hours || ep.hours) || 0;
        const frD = (await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {};
        const rateD = (frD.drink_rate && +frD.drink_rate.per_person > 0 && !frD.drink_rate.per_hour ? { dpp: +frD.drink_rate.per_person } : null) || require('./drink-rate.js').rateIn(message) || state.drinkRate || null;
        if (frD.drink_rate && +frD.drink_rate.per_person > 0 && !frD.drink_rate.per_hour) state.drinkRate = { dpp: +frD.drink_rate.per_person, said: 'model' };
        if (rateD) console.log('[drink-rate] drinks check uses the customer\'s rate: ' + rateD.dpp + ' drinks per person for the event');
        const ohD = (Array.isArray(frD.on_hand) && frD.on_hand.length ? frD.on_hand : null) || state.onHandModel || null;
        if (ohD) state.onHandModel = ohD;
        const ck = DCk.check(itD, { guests: guestsD, hours: hoursD, dpp: rateD ? rateD.dpp : 0, onHand: ohD, fixedCategories: DCk.fixedIn([message].concat(usersD)) });
        if (ck.topUp) { state.pendingDrinksTopUp = { at: Date.now(), changes: ck.topUp.map(t => ({ name: t.name, from: t.from, to: t.to })) }; state.pendingAddOffer = null; state.lastCta = null; saveFlowState(); }
        console.log('[drinks-check] answered in code: ' + ck.delivered + ' drinks vs ' + ck.target + ' (' + guestsD + ' guests, ' + hoursD + ' h)' + (ck.topUp ? ' — top-up offered: ' + JSON.stringify(ck.topUp.map(t => t.name + ' ' + t.from + '->' + t.to)) : ''));
        recordTurn(sessionKey, message, ck.text, false);
        return res.json({ text: ck.text, response: ck.text });
      }
    }
    // ── EDIT READER (edit-reader.js; DC, Nov 14: "use a llm to parse the intent and then call the appropriate code") ────────
    // The model reads the basket changes in this message (remove / quantity / swap for a product just shown / add a shown
    // product, a yes to Rachel's offered change, "regenerate the proposal"); the code checks every one against the basket and
    // the shown products and makes them here. An invalid or missing reading = the code's own readers below, as before.
    let editReaderDone = false, editReaderPdf = false;
    // (a change to a PLACED order keeps its own path: the corrected replacement order is placed there — state.emailReplace /
    //  state.replacingOrder)
    // (a message that IS a product list — "Rebuild it with only: A x2, B x1" — or starts over keeps the list builder)
    // A product list / a rebuild / a new order is the list builder's, never an edit (the MODEL decides; the patterns are the fallback).
    const trE = await readTurn(sessionKey, message);
    const erList = trE ? (trE.intents[0] === 'product_list' || (readsIntent(trE, 'new_order') && !trE.ops.some(o => o.op !== 'add_new')))
      : (!!OW.listItems(message, { emptyBasket: cartEmpty(state) }) || /\b(?:re-?build|start over|new (?:list|order|basket|cart)|from scratch)\b/i.test(message));
    if (trE && erList) console.log('[edit-reader] not read — the model read ' + trE.intents.join('+') + ' (the list builder\'s)');
    if (!erList && !state.orderStep && !state.proposalStep && !state.emailReplace && !state.replacingOrder && !isInternalMsgEarly(message) && !(state.orderData && message === state.orderData.delivery_datetime)
      // A held stock offer ("Reply with a number and I'll add 1 of it") takes only a PICK of it (the model decides); any other change
      // is read here. Dec 8, Sean-style email: "keep the LALO at 3" after the LALO stock note was never applied (the edit reader
      // was skipped while state.pendingStock was set) and the LLM promised "I'll keep LALO at 3 ... when we rebuild".
      && !(state.pendingStock && (trE ? readsIntent(trE, 'pick_option') : true))) {
      const ctxR = erCtx();
      const rd = ctxR.basket.length ? await ER.read(message, ctxR).catch(() => null) : null;
      if (rd) { try { rd.onHandModel = (((await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {}).on_hand) || null; } catch (e) {} }
      const v = rd ? ER.validate(rd, ctxR.basket, message, { lastReply: ctxR.lastReply, heldReplace: state.heldReplace, earlier: ctxR.earlier }) : null;
      // a line kept to be replaced lives for the NEXT message only (F-0344)
      if (state.heldReplace && !(rd && rd.heldReplace)) console.log('[edit-reader] held line ' + state.heldReplace.name + ' released (one message only)');
      state.heldReplace = rd && rd.heldReplace ? Object.assign({}, rd.heldReplace, { at: Date.now() }) : null;
      if (rd && !v.ok) console.log('[edit-reader] reading NOT used — ' + v.why + ' — the code\'s readers decide');
      // "They already have 7 cases of White Claw + 15 cases of Yuengling, so remove these" (Nov 25, DC on Slack): the removals of
      // lines they did NOT name were refused (on-hand.js removalAllowed). Said in code — the model claimed "both beers removed".
      if (rd && v.ok && (rd.onHandKept || []).length) {
        const ohN = ((rd.onHandModel && rd.onHandModel.length) ? rd.onHandModel : require('./on-hand.js').inlineOnHand(message)).map(o => (o.qty ? o.qty + ' ' + (o.unit || 'cases') + ' of ' : '') + o.name);
        const keptTxt = 'You already have ' + ohN.join(' + ') + ' — ' + (ohN.length > 1 ? 'none of those is' : 'that isn\'t') + ' in your order, so I didn\'t remove anything for it. ' + rd.onHandKept.join(', ') + (rd.onHandKept.length > 1 ? ' stay' : ' stays') + ' as they are.';
        console.log('[on-hand] said in code — nothing removed for stock the customer has; kept: ' + JSON.stringify(rd.onHandKept));
        if (!v.ops.length && !(rd.also || []).length && !rd.regenerate_proposal) {
          const rOH = keptTxt + basketAfterChange(state) + '\n\nAnything else to change, or shall I place the order or send you a PDF proposal?';
          return res.json({ text: rOH, response: rOH });
        }
        state.replyNote = (state.replyNote ? state.replyNote + '\n\n' : '') + keptTxt;
      }
      if (rd && v.ok && v.ops.length) {
        const rv = ER.regexView(message, ctxR.basket, ctxR.lastReply);
        const nzR = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const done = [], failed = [];
        let askQtyR = '';
        // A pick from Rachel's add-item options list takes the count the customer gave when asking ("add 10 Kendall-Jackson ..."
        // -> options -> the pick; Dec 4, DC on Slack: "How many bottles would you like?" after he had said 10).
        if (pendAddI && !pendAddI.used && pendAddI.qty > 1 && Date.now() - (pendAddI.at || 0) < 30 * 60 * 1000) for (const o of v.ops) {
          if (o.op === 'add' && !o.qty && o.product && (pendAddI.options || []).some(n => nzR(n) === nzR(o.product.name))) { o.qty = pendAddI.qty; pendAddI.used = true; console.log('[edit-reader] add ' + o.product.name + ' — count ' + o.qty + ' from the add-item ask'); }
        }
        // An "add" of a product Rachel offered as the replacement for a basket line ("For the Jermann Pinot Grigio replacement
        // ... Which would you like for the 6 bottles?") replaces that line (swap-target.js) unless the message says add / also.
        if (!(await modelDecides('swap-target', sessionKey, message, c => c.ops.some(o => o.op === 'add' || (o.op === 'add_new' && !(o.replaces > 0))) && !c.ops.some(o => o.op === 'replace'), () => require('./add-replace.js').ADD_RE.test(message)))) for (const o of v.ops) {
          if (o.op !== 'add' || !o.product) continue;
          try { const tg = require('./swap-target.js').swapTarget(ctxR.lastReply, ctxR.basket, o.product.name);
            if (tg && tg.index >= 0 && !tg.oneOf && !v.ops.some(x => x.item && nzR(x.item.name) === nzR(tg.name))) { o.op = 'replace'; o.item = ctxR.basket[tg.index]; console.log('[edit-reader] add ' + o.product.name + ' -> REPLACES ' + tg.name + ' (Rachel offered it for ' + JSON.stringify(tg.what) + ')'); }
          } catch (e) {}
        }
        // swaps and adds first (applyBasketSubstitute reads the live basket each time), then quantities and removals by name
        for (const o of v.ops.filter(x => x.op === 'replace' || x.op === 'add')) {
          const r = await applyBasketSubstitute(sessionKey, email, o.op === 'replace' ? o.item.name : '', o.product.name, o.product.price, o.product.size,
            // an add with no count: no opts, so the pick paths' own reading runs (a not-carried line it stands in for, the
            // customer's list count) — and if nothing knows the count, the customer is asked
            // a replace with no count takes the line's own qty inside applyBasketSubstitute — passing it as opts.qty skipped the
            // bigger-bottle volume rule (8 x 375 mL -> 8 x 750 mL; Nov 27, event-list-mix-stated-swap)
            o.op === 'add' ? (o.qty ? { add: true, qty: o.qty } : undefined) : (o.qty ? { qty: o.qty } : {}));
          if (!r || r.success === false) { failed.push(o.product.name + ' (' + ((r && r.error) || 'could not be added') + ')'); continue; }
          retirePendingFor(state, o.product.name);
          if (o.op === 'add' && !o.qty && !r.qty_known && !r.replaced) askQtyR = o.product.name;
          done.push(o.op === 'replace' ? 'replaced ' + o.item.name + ' with ' + (r.qty || '') + 'x ' + o.product.name
            : r.replaced ? 'put ' + (r.qty || 1) + 'x ' + o.product.name + ' in place of ' + r.replaced : 'added ' + (askQtyR === o.product.name ? '' : (r.qty || o.qty || 1) + 'x ') + o.product.name);
        }
        let itR = []; try { itR = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        for (const o of v.ops.filter(x => x.op === 'set_qty')) {
          const row = itR.find(x => nzR(x.name) === nzR(o.item.name));
          if (!row) { failed.push(o.item.name + ' (no longer in the basket)'); continue; }
          const from = row.qty || row.quantity || 1; row.qty = o.qty; row.quantity = o.qty; row.qty_confirmed = true;
          if (o.units) console.log('[edit-reader] units: ' + o.units.count + ' single bottles/cans of ' + o.item.name + ' = ' + o.qty + ' x ' + o.units.pack + '-pack (ceil, in code)');
          done.push(o.item.name + ': ' + from + ' -> ' + o.qty);
        }
        const removedR = [];
        for (const o of v.ops.filter(x => x.op === 'remove')) {
          const i = itR.findIndex(x => nzR(x.name) === nzR(o.item.name));
          if (i < 0) { failed.push(o.item.name + ' (no longer in the basket)'); continue; }
          removedR.push(itR[i]); itR.splice(i, 1); done.push('removed ' + o.item.name);
        }
        // A whole kind of wine out of an EVENT package: its servings go to the wine that stays (wine-coverage.js; Nov 18).
        let coverNoteR = '';
        if (removedR.length) {
          const wc = require('./wine-coverage.js').rebalance(itR, removedR, { guests: state.eventParams && state.eventParams.guests });
          if (wc) {
            itR = wc.items;
            for (const c of wc.changes) done.push(c.name + ': ' + c.from + ' -> ' + c.to);
            const kind = wc.types.map(t => t === 'rose' ? 'rosé' : t).join(' and ');
            coverNoteR = 'To keep your ' + state.eventParams.guests + ' guests covered, the ' + kind + '\'s servings went to the wine you kept (' + wc.bottles + ' more bottle' + (wc.bottles === 1 ? '' : 's') + ').';
            // a later rebuild leaves that kind out too
            state.eventParams = Object.assign({}, state.eventParams, { no_wine_types: [...new Set([].concat(state.eventParams.no_wine_types || [], wc.types))] });
            console.log('[wine-coverage] ' + kind + ' removed from the event package — ' + wc.bottles + ' bottle(s) added to the wine kept: ' + JSON.stringify(wc.changes.map(c => c.name + ' ' + c.from + '->' + c.to)) + ' | no_wine_types ' + JSON.stringify(state.eventParams.no_wine_types));
          }
        }
        if (removedR.length) REMOVED.record(state, removedR);
        state.lastLineItems = JSON.stringify(itR);
        packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
        state.pendingAddOffer = null; state.lastCta = null;
        if (done.length) { state.shownOptions = null; events.action('updated_basket'); }
        saveFlowState();
        try { saveBasket(email, state.lastLineItems, '', format || 'slack').catch(() => {}); } catch (e) {}
        // "remove X and replace it with Y" (Y not shown yet): Y is searched HERE and, when the store has exactly one product
        // for it, put in X's place — at the count this message gave every line of X's kind ("lower ... to 3 for all wines"),
        // else X's own. Nov 21 (DC, Slack): the 19 Crimes was removed, La Crema only offered ("Just to confirm — I have..."),
        // and the next "Add 3 bottles of La Crema" went in at 1x.
        if (removedR.length === 1 && (rd.also || []).includes('search') && state.zip) {
          const RW = require('./replace-with.js'), want = RW.replacementIn(message, removedR[0]);
          if (want) {
            try {
              const rows = await catalogSearch(state.zip, want, removedR[0].category || '');
              const fits = RW.fitting(rows, want);
              if (fits.length === 1) {
                const qW = RW.qtyFor(v.ops, removedR[0], itR);
                const rW = await applyBasketSubstitute(sessionKey, email, '', fits[0].name, parseFloat(fits[0].salePrice || fits[0].price) || 0, fits[0].sizeStr || fits[0].size || '', { add: true, qty: qW });
                if (rW && rW.success !== false) {
                  const di = done.indexOf('removed ' + removedR[0].name);
                  if (di >= 0) done.splice(di, 1);
                  done.push('replaced ' + removedR[0].name + ' with ' + (rW.qty || qW) + 'x ' + fits[0].name);
                  rd.also = (rd.also || []).filter(a => a !== 'search');
                  try { itR = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
                  state.pendingAddOffer = null;
                  console.log('[replace-with] "' + want + '" -> ' + fits[0].name + ' x' + (rW.qty || qW) + ' in place of ' + removedR[0].name + ' (one match at this store)');
                }
              } else console.log('[replace-with] "' + want + '": ' + fits.length + ' fitting product(s) — left to the model\'s search (' + rows.slice(0, 4).map(p => p.name).join(' | ') + ')');
            } catch (e) { console.log('[replace-with] search failed (' + e.message + ') — left to the model'); }
          }
        }
        // "Add 25 bottles of Banshee Cabernet" with nothing shown: searched HERE; exactly one fitting product = added at that count
        // (replace-with.js addsIn), never left to the model to offer or to add twice (Nov 25, DC on Slack).
        // the model's adds first (fact reader), the pattern when it gave none (Nov 25, DC: "move all the command parsing to LLM")
        const addsM = ((((await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {}).adds) || []).filter(a => a && a.product && +a.qty > 0 && (!a.unit || a.unit === 'bottles')).map(a => ({ qty: +a.qty, want: String(a.product).trim() }));
        const addsL = addsM.length ? addsM : require('./replace-with.js').addsIn(message);
        if (!addsM.length && addsL.length) FR.gap('adds', 'missed', addsL, null, { session: sessionKey, said: message, qa: isQA });
        if (addsL.length && state.zip) {
          const RW2 = require('./replace-with.js');
          for (const ad of addsL) {
            try {
              let itNow = []; try { itNow = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
              if (RW2.fitting(itNow, ad.want).length) { console.log('[edit-reader] add "' + ad.want + '": already a basket line — not added again'); continue; }
              const rowsA = await catalogSearch(state.zip, ad.want, '');
              const fitsA = RW2.fitting(rowsA, ad.want);
              if (fitsA.length !== 1) { console.log('[edit-reader] add "' + ad.want + '": ' + fitsA.length + ' fitting product(s) — left to the model\'s search'); continue; }
              const rA = await applyBasketSubstitute(sessionKey, email, '', fitsA[0].name, parseFloat(fitsA[0].salePrice || fitsA[0].price) || 0, fitsA[0].sizeStr || fitsA[0].size || '', { add: true, qty: ad.qty, newLine: true });
              if (rA && rA.success !== false) {
                done.push('added ' + (rA.qty || ad.qty) + 'x ' + fitsA[0].name);
                state.pendingAddOffer = null;
                console.log('[edit-reader] add "' + ad.want + '" -> ' + fitsA[0].name + ' x' + (rA.qty || ad.qty) + ' (searched in code, one match at this store)');
              }
            } catch (e) { console.log('[edit-reader] add "' + ad.want + '" search failed (' + e.message + ') — left to the model'); }
          }
          if (done.some(d => /^added /.test(d)) && addsL.every(ad => { let itN = []; try { itN = JSON.parse(state.lastLineItems || '[]'); } catch (e) {} return RW2.fitting(itN, ad.want).length; })) rd.also = (rd.also || []).filter(a => a !== 'search');
          try { itR = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        }
        // Every line taken out = the cart is cleared, the same as clearCart() everywhere else (Dec 10, DC on Slack: "can you clear
        // the cart" removed the 6 wines line by line, eventParams kept the "3 reds + 3 whites" request, and the next "1 Scotch, 1
        // Bourbon ... budget $800" was rebuilt from it — the wines came back on every rebuild).
        // A whole category taken out (the last wine line removed) leaves the event's named products too, so a later rebuild
        // ("redo the basket with just the spirits") does not restore it (rachel.js "filled missing params ... restored wine").
        if (removedR.length) {
          let itNowC = []; try { itNowC = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          if (!itNowC.length) clearCart(state, email, format, 'every basket line removed by the edit reader');
          else if (state.eventParams && state.eventParams.named_products) {
            const catN = c => { c = String(c || '').toLowerCase(); return /spirit|liquor/.test(c) ? 'spirits' : /wine|champagne|sparkling/.test(c) ? 'wine' : /beer|seltzer|cider/.test(c) ? 'beer' : c; };
            const left = new Set(itNowC.map(x => catN(x.category)));
            const gone = [...new Set(removedR.map(x => catN(x.category)).filter(c => c && !left.has(c)))];
            if (gone.length) {
              try {
                const np = JSON.parse(state.eventParams.named_products) || [];
                const kept = np.filter(n => !gone.includes(catN(n.category)));
                if (kept.length < np.length) {
                  state.eventParams = Object.assign({}, state.eventParams, { named_products: JSON.stringify(kept) });
                  console.log('[edit-reader] ' + gone.join(' + ') + ' taken out of the basket — dropped from the event request too (' + (np.length - kept.length) + ' named line(s)): a rebuild will not restore it');
                }
              } catch (e) { console.log('[edit-reader] event request not pruned: ' + e.message); }
            }
          }
        }
        editReaderDone = done.length > 0;
        if (editReaderDone && state.pendingStock) { console.log('[edit-reader] held stock offer dropped — the basket was changed instead'); state.pendingStock = null; }
        console.log('[edit-reader] APPLIED in code: ' + JSON.stringify(done) + (failed.length ? ' | NOT done: ' + JSON.stringify(failed) : '') + ' | also: ' + JSON.stringify(rd.also));
        const diffs = ER.disagreement(v.ops, rv);
        if (diffs.length) FR.gap('basket_edits', 'disagree', rv, v.ops.map(o => o.op + ' ' + (o.item ? o.item.name : '') + (o.product ? ' -> ' + o.product.name : '') + (o.qty ? ' x' + o.qty : '')), Object.assign({}, frCtx, { said: message }));
        // fees said with the change ("Yes do that.. and also provide a free delivery")
        let feeSaidR = applyFeeCommands(state, message);
        if (!feeSaidR && (rd.also || []).includes('fees')) {
          const fm = FR.feesShape(((await FR.factsFor(message, { qa: isQA })) || {}).fees);
          if (fm) { state.proposalOpts = Object.assign({}, state.proposalOpts || {}, fm); state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: state.proposalOpts }); feeSaidR = TAXCMD.feesText(fm); FR.gap('fees', 'missed', null, fm, frCtx); }
        }
        if (feeSaidR) { done.push(feeSaidR + ' on the proposal'); saveFlowState(); }
        const rest = (rd.also || []).filter(a => a !== 'fees' && !(a === 'proposal' && (rd.regenerate_proposal || state.lastProposalUrl)));
        const nItems = itR.length;
        // The proposal: regenerated in code when one was sent (client / date / fees kept); a first proposal goes on to the flow.
        let pdfR = '';
        // Dec 11 (DC's email): "I said switch the vodka, and tequila, not add" changed the basket and the PDF kept the old lines.
        // A proposal that was sent is the document being edited: every change regenerates it.
        if (done.length && nItems && state.lastProposalUrl) {
          try {
            const url = await quotePdf(state, itR, String(state.savedClientName || '').trim(), state.savedEventDate || '', 0);
            pdfR = '\n\nYour updated PDF proposal is attached: ' + url; console.log('[edit-reader] proposal regenerated (' + nItems + ' lines): ' + url);
            state.editReaderPdf = { url, at: Date.now(), key: basketKeyOf(itR) };   // the model's generate_proposal this turn reuses it (rachel.js)
          } catch (e) { pdfR = '\n\nI couldn\'t regenerate the PDF just now — reply "send the proposal" and I\'ll try again.'; console.log('[edit-reader] proposal regeneration FAILED (changes kept, customer told): ' + e.message); }
        } else if (done.length && (rd.regenerate_proposal || (rd.also || []).includes('proposal')) && !state.lastProposalUrl) rest.push('proposal');
        // the reply lists the changes like the quote edits do (Removed / Quantity changed / Replaced / Added / fees)
        const grpR = [['Removed', d => /^removed /.test(d), d => d.replace(/^removed /, '')], ['Quantity changed', d => / -> \d+$/.test(d) && !/^(?:replaced|added|put) /.test(d), d => d.replace(/ -> (\d+)$/, ' \u2192 $1')],
          ['Replaced', d => /^(?:replaced|put) /.test(d), d => d.replace(/^replaced (.+?) with (\d+x .+)$/, '$1 \u2192 $2').replace(/^replaced (.+) with (.+)$/, '$1 \u2192 $2').replace(/^put (.+) in place of (.+)$/, '$2 \u2192 $1')], ['Added', d => /^added /.test(d), d => d.replace(/^added /, '')]];
        const partsR = grpR.map(([h, t, f]) => { const ds = done.filter(t); return ds.length ? h + ':\n' + ds.map(d => '\u2022 ' + f(d)).join('\n') : ''; }).filter(Boolean);
        const feeDone = done.filter(d => / on the proposal$/.test(d));
        if (feeDone.length) partsR.push(feeDone.map(d => d.charAt(0).toUpperCase() + d.slice(1) + '.').join(' '));
        if (coverNoteR) partsR.push(coverNoteR);
        const doneLine = done.length ? 'Done \u2014 here are the changes:\n\n' + partsR.join('\n\n') : '';
        const failLine = failed.length ? (doneLine ? '\n\n' : '') + 'I couldn\'t make this change: ' + failed.join('; ') + '.' : '';
        // A line of the message the reading did not cover ("Beer / Seltzers — ... can you adjust the beer menu accordingly?") is
        // not dropped by a reply written in code: the rest of the flow (the model) answers it, told what was done (Nov 25, DC on Slack)
        if (!rest.length) {
          try {
            const INs = require('./instructions.js'), ins = INs.splitInstructions(message);
            if (ins.length >= 2) {
              const doneL = done.map(d => String(d).toLowerCase());
              const namesL = (itR || []).concat(ctxR.basket || []).map(it => String(it.name || '').toLowerCase()).join(' | ');
              const left = INs.unaddressed(ins, doneLine, ctxR.basket, itR).filter(x => { const kw = INs.keywords(x).filter(w => !/^(remove|add|from|proposal|order|basket|bottles?|the)$/.test(w)); return !(kw.length && doneL.some(d => kw.filter(w => d.includes(w)).length >= Math.min(2, kw.length) || kw.some(w => w.length >= 5 && d.includes(w) && namesL.includes(w)))); });
              // a list heading ("Please remove the following") is not a task, and a removal line is covered by a removal that
              // fits it ("remove all beer in bottles" -> Corona Extra 12 x 12 OZ Bottles removed) (Nov 27, email-quote-edits)
              const STOPW = /^(?:remove|removing|take|out|drop|delete|please|additionally|also|order|cannot|can't|have|that|from|all|the|any|items?|basket|quote|proposal)$/;
              const left2 = left.filter(x => !/\b(?:following|below)\b\W*$/i.test(x)
                && !(/\b(?:remove|take out|drop|delete)\b/i.test(x) && doneL.some(d => /^removed /.test(d) && (String(x).toLowerCase().match(/[a-z']+/g) || []).some(w => w.length > 3 && !STOPW.test(w) && d.includes(w.replace(/s$/, ''))))));
              if (left2.length < left.length) console.log('[edit-reader] covered: ' + JSON.stringify(left.filter(x => !left2.includes(x)).map(x => x.slice(0, 60))));
              left.length = 0; left.push(...left2);
              if (left.length) { console.log('[edit-reader] NOT answered in code — ' + left.length + ' line(s) of the message are not covered by the changes, the model answers them: ' + JSON.stringify(left.map(x => x.slice(0, 80)))); rest.push('other'); }
            }
          } catch (e) { console.log('[edit-reader] uncovered-lines check failed: ' + e.message); }
        }
        if (!rest.length) {
          const listR = nItems >= 2 ? basketAfterChange(state) : (nItems === 1 ? '\n\nYour order now: ' + (itR[0].qty || 1) + 'x ' + itR[0].name + ' — ' + usd(itR[0].price) + ' ea' : '\n\nYour cart is empty now.');
          if (askQtyR) state.pendingQtyFor = askQtyR;
          const close = askQtyR ? 'How many ' + (/\b(?:\d+\s*-?\s*packs?|pack|pk|variety|\d+\s*x\s*\d+)\b/i.test(askQtyR) ? 'packs' : 'bottles') + ' of ' + askQtyR + ' would you like?' : nItems ? (pdfR ? 'Reply with any other changes, or say "place the order" when you\'re ready.' : 'Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?') : 'What would you like to order?';
          const rE = doneLine + failLine + listR + pdfR + '\n\n' + close;
          console.log('[edit-reader] answered in code (' + done.length + ' change(s)' + (pdfR ? ', PDF' : '') + ')');
          return res.json({ text: rE, response: rE });
        }
        // Something else in the message (a question, a search, an order, a first proposal, details): the rest of the flow
        // handles it, told what was done — the code's edit readers below stand aside so nothing is done twice.
        if (done.length || failed.length) {
          state.codeDoneThisTurn = (state.codeDoneThisTurn || []).concat(done, failed.map(f => 'NOT done: ' + f));
          preText = (doneLine + failLine + pdfR).trim();
          if (pdfR) editReaderPdf = true;
          const _jR = res.json.bind(res);
          // The model's own "Done! Here's what changed:" under the code's "Done — here are the changes:" said it twice (Dec 4, DC on
          // Slack): its opening goes, and its bullets for changes the code already listed go.
          const doneNames = done.map(d => String(d).replace(/^(?:added|removed|replaced)\s+(?:\d+x\s+)?/i, '').split(/:|\s+->|\s+with\s+/)[0].toLowerCase().replace(/[^a-z0-9]/g, '')).filter(x => x.length >= 6);
          const dedupe = t0 => { if (!/^\s*Done\b/i.test(t0)) return t0;
            let t1 = t0.replace(/^\s*Done\b[^\n]*\n+/i, '');
            t1 = t1.split('\n').filter(l => !(/^\s*[-•*]\s/.test(l) && doneNames.some(n => l.toLowerCase().replace(/[^a-z0-9]/g, '').indexOf(n.slice(0, 24)) >= 0))).join('\n').replace(/^\s+/, '');
            if (/^\s*[-•*]\s/.test(t1)) t1 = 'Also:\n' + t1;
            console.log('[edit-reader] the model\'s own "Done" opening removed (the code already listed the changes)'); return t1; };
          res.json = (payload) => { try { const t0 = payload && (payload.text || payload.response); if (typeof t0 === 'string' && preText && t0.indexOf(preText) < 0 && !/^Done —/.test(t0)) { const t = preText + '\n\n' + dedupe(t0); payload.text = t; payload.response = t; } } catch (e) {} return _jR(payload); };
          console.log('[edit-reader] the rest of the message (' + rest.join(', ') + ') goes on — the code\'s edit readers stand aside this turn');
        }
      }
    }
    if (!editReaderDone && !state.orderStep && !state.proposalStep && (/^email-/.test(sessionKey) || (context && context.email_subject) || state.lastProposalUrl)) {
      let qItems = []; try { qItems = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      let qe = qItems.length ? QE.parseEdits(message) : null;
      // The MODEL decides whether the email changes the quote (rule 11): with a reading that has no edit, the quote-edit patterns
      // never act (they had read "1/3 of the white wines" / a forwarded quote's wording as edits).
      if (qe && qe.count) { const trQ = await readTurn(sessionKey, message);
        if (trQ && !trQ.ops.length && !readsIntent(trQ, 'edit_basket', 'pick_option')) { console.log('[quote-edits] NOT applied — the model read no basket change (' + trQ.intents.join('+') + '); the patterns read ' + qe.count + ' edit(s)'); qe = null; } }
      // "N bottles/cans, not cases" in a wording quote-edits.js doesn't know: the model's reading (fact-reader.js).
      if (qe && !(qe.units || []).length) {   // the model's unit corrections, whatever the wording (rule 11)
        const ucM = (((await FR.factsFor(message, { qa: isQA })) || {}).unit_corrections || []).filter(u => u && +u.count > 0);
        if (ucM.length) { qe.units = ucM.map(u => ({ count: +u.count, was: null, about: String(u.product || '').trim() })); qe.count += qe.units.length; FR.gap('unit_corrections', 'missed', null, ucM, frCtx); }
      }
      // Removes / quantities are applied here; anything else in the same email (an add, a swap, a question) goes to the
      // LLM, told what was done — never a code reply that answers only part of the email. Real bug (Oct 2, DC's Goody
      // thread): "swap the ketel one for titos? / remove the water case / remove the sparkling water / add back some
      // wine? 4 red 4 white" got "Done — Not in the quote, so nothing to change: sparkling water" and nothing else.
      const qeRest = qe && qe.count && (qe.adds || qe.swaps || (qe.questions || []).some(l => !/\b(?:remove|take out|drop|delete)\b/i.test(l) && !/\b(?:quote|proposal|pdf|estimate|invoice)\b/i.test(l)));   // "could you resend an updated quote?" is done here
      if (qeRest) {
        const r = QE.applyEdits(qItems, qe);
        console.log('[quote-edits] ' + qe.count + ' edit(s) applied in code -> ' + JSON.stringify(r.changes.map(c => c.kind + ': ' + c.name + (c.to != null ? ' ' + c.from + '->' + c.to : '')))
          + (r.notFound.length ? ' | NOT FOUND: ' + JSON.stringify(r.notFound) : '') + (r.ambiguous.length ? ' | AMBIGUOUS: ' + JSON.stringify(r.ambiguous) : '')
          + ' | the rest of the email (' + [qe.adds && 'add', qe.swaps && 'swap', (qe.questions || []).length && 'questions'].filter(Boolean).join(', ') + ') goes to the LLM');
        const doneQ = r.changes.map(c => c.kind + ' ' + c.name + (c.to != null ? ' (' + c.from + ' -> ' + c.to + ')' : ''));
        if (r.changes.length) {
          REMOVED.record(state, r.changes.filter(c => c.kind === 'removed'));
          state.lastLineItems = JSON.stringify(r.items);
          packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
          state.pendingSubstitutes = []; state.lastCta = null;
        }
        const notQ = r.notFound.map(n => 'not in the quote: ' + n).concat(r.ambiguous.map(a => 'several lines match (ask which): ' + JSON.stringify(a)));
        if (doneQ.length || notQ.length) {
          state.codeDoneThisTurn = doneQ.concat(notQ);
          saveFlowState();
          const _jQ = res.json.bind(res);
          res.json = (payload) => { try { const t0 = payload && (payload.text || payload.response); if (typeof t0 === 'string' && doneQ.length) { const t = 'Done — ' + doneQ.join('; ') + '.\n\n' + t0; payload.text = t; payload.response = t; } } catch (e) {} return _jQ(payload); };
        }
      }
      else if (qe && qe.count) {
        const r = QE.applyEdits(qItems, qe);
        console.log('[quote-edits] ' + qe.count + ' edit(s) -> ' + JSON.stringify(r.changes.map(c => c.kind + ': ' + c.name + (c.to != null ? ' ' + c.from + '->' + c.to : '') + (c.why && c.why !== 'asked' ? ' (' + c.why + ')' : '')))
          + (r.notFound.length ? ' | NOT FOUND (told the customer): ' + JSON.stringify(r.notFound) : '') + (r.ambiguous.length ? ' | AMBIGUOUS (asked): ' + JSON.stringify(r.ambiguous) : '')
          + ' | total $' + QE.total(qItems) + ' -> $' + QE.total(r.items));
        if (r.changes.length) {
          REMOVED.record(state, r.changes.filter(c => c.kind === 'removed'));
          state.lastLineItems = JSON.stringify(r.items);
          packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
          state.pendingSubstitutes = []; state.lastCta = null; saveFlowState();
        }
        let txt = QE.describe(r, qItems);
        // A change to a placed order (state.emailReplace, DC Oct 28) goes on to place the corrected order, like "create the order".
        const replaceNow = !!state.emailReplace && r.changes.length > 0;
        const alsoOrder = ((await isOrderCmd(sessionKey, message)) || replaceNow) && !r.ambiguous.length && r.items.length;
        if (alsoOrder) { preText = txt.replace(/\n\nReply with any other changes[\s\S]*$/, ''); if (replaceNow) state.emailReplaceReady = true; console.log('[quote-edits] ' + (replaceNow ? 'a change to placed order ' + state.emailReplace + ' — placing the corrected order' : 'the email also asks to create the order — continuing to the email order')); }
        else if (r.changes.length && r.items.length) {
          const subj = String(state.emailSubject || (context && context.email_subject) || '');
          const client = state.savedClientName || require('./email-subject.js').clientLabeledIn(state.originalRequest || message) || require('./email-subject.js').clientFromSubject(subj) || String((context && context.user_name) || '').trim();
          try {
            const url = await quotePdf(state, r.items, String(client || '').trim(), state.savedEventDate || '', r.items.filter(li => li.match && li.match.kind && li.match.kind !== 'exact').length);
            txt += '\n\nYour updated PDF proposal is attached: ' + url;
          } catch (e) {
            console.log('[quote-edits] PDF regeneration failed (changes kept, customer told): ' + e.message);
            txt += "\n\nI couldn't regenerate the PDF just now — reply \"send the proposal\" and I'll try again.";
          }
        }
        if (!alsoOrder) {
          if (!r.ambiguous.length) txt += '\n\nReply with any other changes, or say "place the order" when you\'re ready.';
          return res.json({ text: txt, response: txt });
        }
      }
    }
    // ── EMAIL ORDER (email-order.js) ─────────────────────────────────────────────────────────────────
    // DC (Sep 29): "create the order" / "send a payment link" in an email creates the order and the reply
    // carries the payment link. Contact = the customer in the email; everything missing is asked for in ONE
    // reply and the answer places it; tip 5% unless stated. Placed here in code (no LLM), QA = dry run.
    // ORDER READER (order-reader.js; DC, Nov 14: "only use the llm for parsing ... then it calls appropriate tools"): the model
    // fills the order form (intent, contact, on-site contact, delivery date / start / zone, driver note) with the words each
    // value came from; order-reader.js check() drops what the emails don't say; the code below decides and acts as before.
    let orC = null, orStaff = false;
    if ((/^email-/.test(sessionKey) || (context && context.email_subject)) && !state.orderStep && !state.proposalStep && !isInternalMsgEarly(message)
        && (state.emailOrder || state.emailReplace || (await modelDecides('email-order', sessionKey, message, c => readsIntent(c, 'place_order', 'confirm_yes', 'order_details', 'answer'), () => EO.isOrderCommand(message) || /\b(?:order|book|payment|link|go ahead|place it|confirm|deliver(?:y|ed)?|name|phone|email|time)\b/i.test(message))))) {
      let nItO = 0; try { nItO = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      if (nItO || state.emailOrder || state.emailReplace) {
        const earlierO = threadPriorTexts(sessionKey);
        orStaff = EO.isStaff(email);
        const staffNames = [orStaff ? String((context && context.user_name) || '') : ''].concat(earlierO.concat(message).join('\n').split('\n')
          .map(l => (l.match(/^\W*(?:from|to|cc)\s*:\s*([^<\n]+?)\s*<[^>@]+@getbevvi\.com>/i) || [])[1]).filter(Boolean));
        const rdO = await OR.read(message, { earlier: earlierO, lastReply: String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''),
          sender: String((context && context.user_name) || '') + ' <' + email + '>' + (orStaff ? ' (a Bevvi colleague — not the customer)' : ''), needs: state.emailOrder ? EO.missing(state.emailOrder) : [], qa: isQA });
        if (rdO) {
          orC = OR.check(rdO, { newText: message, earlierTexts: earlierO, staffNames, rachelTexts: (lastRepliesBySession[sessionKey] || []).slice(-6), zoneOf: z => explicitZoneIn(z) || zoneStatedIn(z), zone: state.custZone || zoneForAddress(state.address) });
          console.log('[order-reader] checked: intent ' + orC.intent + ' | this email ' + JSON.stringify(Object.fromEntries(Object.entries(orC.fields.new).map(([k, v]) => [k, v.value])))
            + ' | earlier ' + JSON.stringify(Object.fromEntries(Object.entries(orC.fields.earlier).map(([k, v]) => [k, v.value]))) + (orC.rejected.length ? ' | DROPPED ' + JSON.stringify(orC.rejected) : ''));
        }
      }
    }
    const orPlace = !!(orC && orC.intent === 'place_order');
    const orYes = !!(state.emailOrder && state.emailOrder.confirm_delivery && (orC ? orC.intent === 'confirm_yes' : /^\W*(?:yes|yep|yeah|correct|confirmed?|that'?s (?:right|correct)|looks good|go ahead)\b/i.test(message)));   // the order reader decides; the words only with no reading
    if ((/^email-/.test(sessionKey) || (context && context.email_subject)) && !state.orderStep && !state.proposalStep
        && ((await isOrderCmd(sessionKey, message)) || state.emailOrder || orPlace)) {
      let oItems = []; try { oItems = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      // A change to a placed order (restored above): details are applied here and placed; an item change only when the quote
      // edits applied it in code this turn — else the LLM makes it and the customer says "place the order" (never blind).
      const trRR = state.emailReplace ? await readTurn(sessionKey, message) : null;   // an item change = the model's reading (rule 11)
      const itemChR = trRR ? (trRR.ops.length > 0 || readsIntent(trRR, 'edit_basket', 'pick_option', 'product_list')) : POM.itemChange(message);
      const replaceReady = !!state.emailReplace && (!itemChR || !!state.emailReplaceReady || (state.codeDoneThisTurn || []).some(d => !/^(?:not in the quote|several lines)/.test(d)));
      state.emailReplaceReady = null;
      if (state.emailReplace && !replaceReady && !state.replyNote) { state.replyNote = 'When this looks right, reply "place the order" and I\'ll create the updated order (it replaces order #' + state.emailReplace + ') with a new Payment Link.'; console.log('[order-change] email: item change left to the LLM — the replacement waits for "place the order"'); }
      const cmd = (await isOrderCmd(sessionKey, message)) || replaceReady || orPlace || orYes, poE = state.placedOrder;
      const x = EO.extract(message, { name: context && context.user_name, email }, new Date());
      // The model's reading of THIS email first; the patterns' values only where the model read nothing (logged when they differ).
      // A delivery time the patterns read while the model read none is dropped ("Create the order now" booked 7 PM ET, Nov 14).
      if (orC) {
        const N = orC.fields.new, fz = v => String(v || '').toLowerCase().replace(/[^a-z0-9@.]/g, '');
        const diff = [];
        const put = (k, v) => { if (!v) return; if (x[k] && fz(x[k]) !== fz(v)) diff.push(k + ': patterns ' + JSON.stringify(x[k]) + ' / model ' + JSON.stringify(v)); x[k] = v; };
        put('name', N.name && N.name.value); put('email', N.email && N.email.value); put('phone', N.phone && N.phone.value); put('instructions', N.instructions && N.instructions.value);
        if (N.name || N.email || N.phone) x.source = 'typed';
        if (!x.name && orStaff && N.onsite_name) { x.name = N.onsite_name.value; x.source = 'contact in the email'; if (!x.phone && N.onsite_phone) x.phone = N.onsite_phone.value; }
        if (N.date || N.time) {
          const zw = N.zone ? ' ' + N.zone.value : '';
          if (N.date && N.time) { x.when = N.date.value + ' at ' + N.time.value + zw; x.date = ''; x.time = ''; }
          else if (N.date) { x.when = ''; x.date = N.date.value; x.time = ''; }
          else { x.when = ''; x.date = ''; x.time = N.time.value + zw; }
          x.whenSrc = 'model';
        } else if (x.when || x.time || x.date) {
          console.log('[order-reader] the patterns read a delivery ' + JSON.stringify(x.when || x.time || x.date) + ' the email does not state — dropped');
          diff.push('delivery: patterns ' + JSON.stringify(x.when || x.time || x.date) + ' / model none');
          x.when = ''; x.date = ''; x.time = '';
        }
        if (N.zone && !x.when && !x.time) x.zone = N.zone.value;
        // every name the order reader says is not the customer (rule 11) — not only the ones the old pattern missed (with the pattern
        // gone from the remember step below, a name both found was dropped: Dec 5 staging email-order-not-the-poc)
        for (const nc of orC.notCustomer) if (!(x.notCustomer || []).includes(nc)) x.notCustomer = (x.notCustomer || []).concat(nc);
        if (diff.length) FR.gap('email_order', 'disagree', null, diff, frCtx);
      }
      // A bare "2pm" answers the time question; a bare "ET" / "Pacific" answers the time-zone question (DC, Oct 5).
      const eoQ = state.emailOrder || {};
      const zoneAnswer = !!((eoQ.pending_when || eoQ.awaiting_zone) && String(message).trim().length <= 120 && (explicitZoneIn(message) || (await modelDecides('email-order', sessionKey, message, READ_YES, () => /^\s*(?:yes|yeah|yep|yup|correct|right|that'?s (?:right|correct|it))\b[\s.!]*$/i.test(String(message).split('\n')[0])))));
      // Waiting on contact details and the code read none: the model's reading (fact-reader contact) fills what it states.
      // Real (Nov 14, DC): "First and last Name: Diana Maranzano" was read by nothing; the turn went to the model, whose
      // place_order was refused, and it told DC "The system will create the order ... shortly" — nothing was placed.
      // A reply that is only a name ("Diana Maranzano") while the name is what is missing (Nov 14, DC: it went to the model).
      if (!orC && state.emailOrder && !x.name) {
        const bare = String(message).replace(/\r/g, '').split(/\n\s*\n|\n(?:On .+wrote:|-{3,}|Dipanjan|Thanks|Best)/)[0].trim();
        if (/^[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){1,2}\.?$/.test(bare) && !/\b(?:Create|Place|Order|Thanks|Thank|Please|Yes|No)\b/.test(bare)) { x.name = bare.replace(/\.$/, ''); x.source = x.source || 'typed'; console.log('[email-order] a reply that is only a name: ' + JSON.stringify(x.name)); }
      }
      if (!orC && state.emailOrder && !(x.name || x.phone || x.email)) {
        const cM = ((await FR.factsFor(message, { qa: isQA })) || {}).contact;
        if (cM && (cM.name || cM.phone || cM.email)) {
          if (cM.name && String(cM.name).trim().split(/\s+/).length >= 1 && !/@|\d/.test(cM.name)) x.name = String(cM.name).trim();
          if (cM.phone && /\d{3}\D*\d{3}\D*\d{4}/.test(cM.phone)) x.phone = String(cM.phone).trim();
          if (cM.email && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(cM.email).trim())) x.email = EO.fixAddr(String(cM.email).trim());
          FR.gap('order_contact', 'missed', null, cM, frCtx);
        }
      }
      // The model's own place_order is refused in an email thread (rachel.js): its reply is never the answer — the code
      // asks for exactly what is missing (it said the order "will be created shortly" when nothing was placed).
      if (state.emailOrder || (await isOrderCmd(sessionKey, message))) {
        const _jO = res.json.bind(res);
        res.json = (payload) => {
          try {
            const stO = flowState[sessionKey] || state;
            if (stO.emailOrderRefused) {
              stO.emailOrderRefused = false;
              const odO = stO.emailOrder || {}, missO = EO.missing(odO);
              if (missO.length) { const t = EO.askText(missO, odO, ''); payload.text = t; payload.response = t; console.log('[email-order] the model\'s reply after its refused place_order REPLACED with the code\'s ask: ' + JSON.stringify(missO)); }
            }
          } catch (e) {}
          return _jO(payload);
        };
      }
      const provided = !!(x.name || x.phone || x.email || x.when || x.date || x.time || x.zone || x.instructions || x.tip || zoneAnswer || orYes);
      // A NEW thread with its list (typed, attached, a Google Sheet) AND "place the order" (DC, Oct 22): the basket is
      // built from the list this turn, then the email agent sends the email's typed text back (`followup`) and this block
      // places the order / asks for what's missing, in the same reply. Before: "There's no quote on this thread yet".
      const ITEM_LINE = /^\s*(?:\d+|an?)\s*(?:x|×|cases?\s+of|bottles?\s+of|cans?\s+of)\s+\S/i;
      const listLines = String(message).split('\n').filter(l => ITEM_LINE.test(l));
      if (!oItems.length && cmd && !(poE && poE.payment_url) && listLines.length) {
        const typed = String(message).split('\n').filter(l => !ITEM_LINE.test(l)).join('\n').trim();
        console.log('[email-order] order command + a ' + listLines.length + '-line list on an empty basket — building the basket first, the order follows (typed text: ' + JSON.stringify(typed.slice(0, 80)) + ')');
        // This turn sees only the list: with "place the order" still in it the generic checkout started on the empty basket.
        message = listLines.join('\n');
        const _jF = res.json.bind(res);
        res.json = (payload) => {
          try {
            const stF = flowState[sessionKey] || state; let n = 0; try { n = JSON.parse(stF.lastLineItems || '[]').length; } catch (e) {}
            if (payload && n && typed) { payload.followup = { message: typed }; console.log('[email-order] basket built (' + n + ' lines) — the order step follows'); }
            else console.log('[email-order] basket not built this turn (' + n + ' lines) — order not continued, the reply stands');
          } catch (e) {}
          return _jF(payload);
        };
      } else if (!oItems.length && cmd) {
        const t = poE && poE.payment_url
          ? 'Happy to help — this order was already created (order #' + poE.order_id + '). Here is your Payment Link again: ' + poE.payment_url + '\n\nIf anything should change before it\'s paid, just reply with the change and I\'ll put together an updated order.\n\nWarmly,\nRachel\nYour personal mixologist at Bevvi'
          : 'There\'s no quote on this thread to order yet — send the list of items (and the delivery address) and I\'ll put it together.';
        console.log('[email-order] command with an empty basket — ' + (poE && poE.payment_url ? 'already placed ' + poE.order_id + ', link re-sent' : 'nothing to order, asked for the list'));
        return res.json({ text: t, response: t, email_cc: x.link_to || [], email_to: poE && poE.payment_url ? (x.link_to || []).filter(a => !EO.isStaff(a)) : [] });
      }
      if (oItems.length && (cmd || provided)) {
        const od = Object.assign({}, state.emailOrder || {});
        // "Mara is not the customer" (DC, Oct 3) is remembered for the thread, and the on-site contact's first name never
        // replaces a full customer name already given.
        for (const nm of (orC ? [] : EO.notCustomer(message)).concat(x.notCustomer || []))   /* the order reader's names (x.notCustomer) when it read the email; the pattern only without (rule 11) */ if (!(od.not_customer || []).includes(nm)) { od.not_customer = (od.not_customer || []).concat(nm); console.log('[email-order] ' + JSON.stringify(nm) + ' is not the customer (said in the email)'); }
        const notC = n => (od.not_customer || []).some(b => String(n || '').toLowerCase().split(/\s+/)[0] === b.toLowerCase());
        if (notC(od.name)) { console.log('[email-order] dropped ' + JSON.stringify(od.name) + ' as the customer name (not the customer)'); od.name = ''; }
        if (x.name && (notC(x.name) || (x.source === 'contact in the email' && String(od.name || '').trim().split(/\s+/).length >= 2 && x.name.trim().split(/\s+/).length < 2))) {
          console.log('[email-order] kept ' + JSON.stringify(od.name || '') + ' — ignored ' + JSON.stringify(x.name) + ' (' + (notC(x.name) ? 'not the customer' : 'on-site contact, a full customer name is already given') + ')');
          x.name = '';
        }
        for (const k of ['name', 'email', 'phone', 'instructions']) if (x[k]) od[k] = x[k];
        // The company the order is for, only when the customer states it in the thread (customerData.companyName; DC, Dec 10).
        { const cR = orC && (orC.fields.new.company || orC.fields.earlier.company); if (cR && cR.value !== od.company_name) { od.company_name = cR.value; console.log('[email-order] company read by the model: ' + JSON.stringify(cR.value)); } }
        if (x.tip) od.tip = x.tip;
        if (x.source) od.source = x.source;
        if (x.link_to && x.link_to.length) od.link_to = [...new Set((od.link_to || []).concat(x.link_to).map(EO.fixAddr))];
        if (od.email) od.email = EO.fixAddr(od.email);   // a saved "...comand" from before the fix is repaired too
        // Still missing a name / email / phone: the thread's earlier emails, newest first. Real (Oct 3, DC): "You have the
        // name from before" — Sean's form two emails up had the customer's name, email and phone.
        // The thread, as the model read it (the patterns' thread reading below fills only what is still missing).
        let orWhen = '';
        if (orC) {
          const E = orC.fields.earlier, got = [];
          const full = n => String(n || '').trim().split(/\s+/).length >= 2;
          if (!full(od.name)) { const nE = (E.name && E.name.value) || (orStaff && E.onsite_name && E.onsite_name.value) || (orStaff && orC.fields.new.onsite_name && orC.fields.new.onsite_name.value); if (nE && !notC(nE) && full(nE)) { od.name = nE; got.push('name ' + JSON.stringify(nE)); if (!od.phone && !E.phone && E.onsite_phone) { od.phone = E.onsite_phone.value; got.push('phone (on-site contact)'); } } }
          if (!od.phone && E.phone) { od.phone = E.phone.value; got.push('phone'); }
          if (!od.email && E.email && !EO.isStaff(E.email.value)) { od.email = E.email.value; got.push('email'); }
          if (!od.instructions && E.instructions) { od.instructions = E.instructions.value; got.push('instructions'); }
          if (!x.when && !x.date && !x.time && !od.delivery_ok && !od.delivery_date && E.date) {
            od.delivery_date = E.date.value; got.push('delivery date ' + JSON.stringify(E.date.value));
            if (E.time) { orWhen = E.date.value + ' at ' + E.time.value + (E.zone ? ' ' + E.zone.value : ''); got.push('time ' + JSON.stringify(E.time.value)); }
          }
          if (!od.cust_zone && !state.custZone && (x.zone || E.zone)) { const zM = explicitZoneIn((x.zone) || E.zone.value) || zoneStatedIn((x.zone) || E.zone.value); if (zM) { od.cust_zone = zM; state.custZone = zM; got.push('zone ' + zM); } }
          if (got.length) console.log('[order-reader] from the thread (the model\'s reading, checked): ' + got.join(', '));
        }
        if (!(String(od.name || '').trim().split(/\s+/).length >= 2 && od.email && od.phone)) {
          const prior = threadPriorTexts(sessionKey);
          const got = [];
          for (const t of prior) {
            const px = EO.extract(t, { name: context && context.user_name, email }, new Date());
            if (px.name && !notC(px.name) && px.name.trim().split(/\s+/).length >= 2 && String(od.name || '').trim().split(/\s+/).length < 2) { got.push('name ' + JSON.stringify(px.name) + (od.name ? ' (was ' + JSON.stringify(od.name) + ')' : '')); od.name = px.name; }
            if (!od.email && px.email) { od.email = px.email; got.push('email'); }
            if (!od.phone && px.phone) { od.phone = px.phone; got.push('phone'); }
          }
          if (got.length) console.log('[email-order] from earlier emails in the thread: ' + got.join(', '));
        }
        // Delivery instructions given in an earlier email ride on the order too (Oct 3, Foodie For All: the POC / COI /
        // loading-dock notes were two emails up; the order was placed from "place the order" and went out without them).
        if (!od.instructions) {
          const prior = threadPriorTexts(sessionKey);
          for (const t of prior) {
            const px = EO.extract(t, { name: context && context.user_name, email }, new Date());
            if (px.instructions) { od.instructions = px.instructions; console.log('[email-order] delivery instructions from an earlier email in the thread: ' + JSON.stringify(px.instructions).slice(0, 160)); break; }
          }
        }
        let problem = '';
        // A date alone is kept; a time alone joins the kept date (Sep 29, Gen II: "the delivery date is Monday,
        // October 5th" was ignored and the date+time asked for again).
        if (!x.when && x.date) { od.delivery_date = x.date; od.delivery_ok = false; }
        // No date anywhere yet: the event's date (subject / saved) is the delivery date to offer windows on. Real (Oct 2,
        // Sean, "Foodie For All Event - Oct 6th": "please let us know what time we should expect the delivery") — he was
        // asked for "the delivery date and time" instead of the Oct 6 windows.
        if (!x.when && !x.date && !od.delivery_date && !od.delivery_ok) {
          const tD = threadEventDate(sessionKey);
          const evD = require('./event-date.js').normalizeEventDate((tD && tD.date) || state.savedEventDate || require('./event-date.js').findEventDateIn(String(state.emailSubject || '')) || '', new Date());
          if (evD && evD.date) { od.delivery_date = evD.text; console.log('[email-order] no delivery date in this email — ' + (tD ? 'the date the thread gives (' + tD.emailsBack + ' email(s) back)' : 'the event date') + ' is used: ' + JSON.stringify(evD.text)); }
        }
        // The thread's delivery window ("Saturday 11/14 (1-3pm ET)", "Tomorrow (1-3pm ET)") gives the date, the START time and
        // the zone when this email gives none (Nov 14, DC: all three were asked although Sean's forward said them).
        const fWin = (EMAIL_THREAD_FACTS.get(String(sessionKey)) || {}).window;
        const winV = fWin ? String(fWin.value || '') : '';
        if (winV && !x.when && !x.date && !od.delivery_date && !od.delivery_ok) {
          const wd = EO.timing([winV], new Date()).date || (/\btoday\b/i.test(winV) ? 'today' : /\btomorrow\b/i.test(winV) ? 'tomorrow' : '');
          if (wd) { od.delivery_date = wd; console.log('[email-order] delivery date from the thread\'s window (' + fWin.from + '): ' + JSON.stringify(winV) + ' -> ' + JSON.stringify(wd)); }
        }
        if (winV && !od.cust_zone && !state.custZone) { const zW = zoneStatedIn(winV) || explicitZoneIn(winV); if (zW) { od.cust_zone = zW; state.custZone = zW; console.log('[email-order] time zone from the thread\'s window: ' + zW); } }
        let whenPhrase = x.when || (x.time && od.delivery_date ? od.delivery_date + ' at ' + x.time : '');
        let whenSrc = whenPhrase ? (x.whenSrc || (orC ? 'model' : 'patterns')) : '';
        // (a time held for the zone question goes first, below)
        if (!whenPhrase && orWhen && !od.delivery_ok && !(od.pending_when && od.cust_zone)) { whenPhrase = orWhen; whenSrc = 'thread'; console.log('[order-reader] delivery from the thread: ' + JSON.stringify(orWhen)); }
        // A delivery window an earlier email (or the history this one quotes) gives is the time — never asked again
        // (thread-facts.js; DC, Nov 14: ask only what the thread doesn't say).
        if (!whenPhrase && !od.delivery_ok && od.delivery_date) {
          const fW = (EMAIL_THREAD_FACTS.get(String(sessionKey)) || {}).window;
          // a range "1-3pm" starts at 1pm (the start, with the range's am/pm) — it was read as 3pm
          const rgW = fW && String(fW.value).match(/\b(\d{1,2}(?::\d{2})?)\s*(am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::\d{2})?\s*(am|pm)\b/i);
          const tW = rgW ? rgW[1] + (rgW[2] || rgW[3]) : fW && (String(fW.value).match(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i) || [])[0];
          if (tW) { whenPhrase = od.delivery_date + ' at ' + tW; whenSrc = 'thread'; console.log('[email-order] delivery time from the email thread (' + fW.from + '): ' + JSON.stringify(fW.value) + ' -> ' + JSON.stringify(whenPhrase)); }
        }
        // The zone: stated in this email ("times in PST please"), or — when Rachel asked for it — a short answer ("ET").
        { const zE = zoneStatedIn(message) || ((od.pending_when || od.awaiting_zone) && String(message).trim().length <= 120 ? explicitZoneIn(message) : '')
            || ((od.pending_when || od.awaiting_zone) && (await modelDecides('email-order', sessionKey, message, READ_YES, () => /^\s*(?:yes|yeah|yep|yup|correct|right|that'?s (?:right|correct|it))\b[\s.!]*$/i.test(String(message).split('\n')[0]))) ? zoneForAddress(state.address) : '');   // "yes" = the delivery address's zone
          if (zE) { od.cust_zone = zE; state.custZone = zE; od.awaiting_zone = false; } else if (!od.cust_zone && state.custZone) od.cust_zone = state.custZone; }
        // A time Rachel held while asking the zone, now answered.
        if (!whenPhrase && od.pending_when && od.cust_zone) { whenPhrase = od.pending_when; whenSrc = 'held'; console.log('[email-order] zone answered (' + od.cust_zone + ') — the held time ' + JSON.stringify(od.pending_when) + ' is checked in it'); }
        if (!whenPhrase && od.delivery_date && !od.delivery_ok && !od.cust_zone) {
          // Windows for a date alone are shown in the customer's zone — asked first (DC, Oct 5).
          od.awaiting_zone = true;
          console.log('[email-order] delivery windows on ' + JSON.stringify(od.delivery_date) + ' — no time zone known, asking it first');
          problem = 'Which time zone should I show the delivery times in — Pacific (PT), Mountain (MT), Central (CT) or Eastern (ET)?';
        } else if (!whenPhrase && od.delivery_date && !od.delivery_ok) {
          const w = await deliveryWindowsOn(state, od.delivery_date, od.cust_zone);
          od.delivery_date_label = w.label || od.delivery_date;
          if (w.none) { problem = "There's no delivery availability on " + od.delivery_date_label + ' — which other date works?'; od.delivery_date = ''; od.delivery_date_label = ''; }
          else if (w.options.length) problem = 'Delivery windows on ' + od.delivery_date_label + ': ' + w.options.join(', ') + '. Which one works?';
        }
        if (whenPhrase) {
          // The store's real delivery windows (validateDeliveryTime), captured instead of sent: a problem goes
          // into the ONE reply with the other questions.
          // The customer's stated zone and the date whose windows were offered carry across the thread's emails (each
          // email is a new turn) — "2 PM" after windows shown in ET is 2 PM ET, as on Slack (Oct 5, DC).
          state.orderData = { custZone: od.cust_zone || '', windowsDate: od.windows_date || '', pendingWhen: od.pending_when || '' }; let askedT = null;
          await validateDeliveryTime(state, whenPhrase, email, format, { json: pl => { askedT = pl && (pl.text || pl.response); return null; } }); state.orderData.delivery_confirm_note = '';   // email / connector replies show the delivery themselves
          if (state.orderData.custZone) od.cust_zone = state.orderData.custZone;
          if (state.orderData.windowsDate) od.windows_date = state.orderData.windowsDate;
          od.pending_when = state.orderData.pendingWhen || '';
          // The date stands when only the time wasn't available: a reply with just a time ("5 PM") joins it.
          if (askedT && state.orderData.windowsDate && !x.date) od.delivery_date = state.orderData.windowsDate;
          if (askedT) { problem = askedT; od.delivery_ok = false; }
          else {
            od.delivery_ok = true; od.delivery_src = whenSrc || 'patterns'; od.confirm_delivery = false; od.delivery_iso = state.orderData.delivery_datetime_iso || ''; od.delivery_window = state.orderData.delivery_datetime || x.when;
            od.delivery_label = [state.orderData.delivery_date_label, state.orderData.delivery_window_display].filter(Boolean).join(', ') || whenPhrase;
          }
          state.orderData = null;
        }
        // Every line must be a catalog product before Bevvi can take the order: link what matches exactly (same
        // price + name), and ask about the rest in the same single reply — never a guess.
        let unlinked = [];
        if (oItems.some(LR.needsLink) && state.zip) {
          const rr = await LR.resolveLines(oItems, (n, c) => catalogSearch(state.zip, n, c));
          if (rr.linked.length) { oItems = rr.items; state.lastLineItems = JSON.stringify(oItems); saveFlowState(); }
          unlinked = rr.unresolved;
        }
        const miss = EO.missing(od);
        // A delivery the customer never stated in words we can point to (saved before the order reader) is confirmed first —
        // never booked silently (Nov 14: BEVVI-AI-INFO-20261114-191806 went out for 7-8 PM from "Create the order now").
        if (od.delivery_ok && !od.delivery_src && orYes) { od.delivery_src = 'confirmed'; od.confirm_delivery = false; console.log('[order-reader] delivery ' + JSON.stringify(od.delivery_label) + ' confirmed by the customer'); }
        if (!miss.length && od.delivery_ok && !od.delivery_src) {
          od.confirm_delivery = true; state.emailOrder = od; saveFlowState();
          console.log('[order-reader] delivery ' + JSON.stringify(od.delivery_label) + ' has no source in the customer\'s words — asked to confirm before placing');
          const tC = (preText ? preText + '\n\n' : '') + 'Before I create the order, please confirm the delivery: ' + od.delivery_label + ' to ' + state.address + '.\n\nReply "yes" to place it, or send the delivery date and time you want.';
          return res.json({ text: tC, response: tC, email_cc: [] });
        }
        if (unlinked.length) {
          miss.push('which product you mean for ' + unlinked.length + ' item(s) I can\'t match exactly in this store\'s catalog');
          problem = (problem ? problem + '\n\n' : '') + unlinked.map(u => '• ' + u.name + ' — ' + u.reason + (u.options.length ? '. Closest: ' + u.options.join('; ') : '')).join('\n');
        }
        console.log('[email-order] ' + (cmd ? 'command' : 'details reply') + ' | contact: ' + JSON.stringify({ name: od.name, email: od.email, phone: od.phone, source: od.source }) + ' | delivery: ' + (od.delivery_ok ? od.delivery_label : (whenPhrase ? 'REJECTED "' + whenPhrase + '"' : od.delivery_date ? 'date only "' + od.delivery_date + '" (time asked)' : 'none')) + (od.link_to ? ' | link also to: ' + od.link_to.join(', ') : '') + ' | tip: ' + JSON.stringify(od.tip || 'default 5%') + (miss.length ? ' | MISSING (asked in one reply): ' + miss.join('; ') : ' | complete -> placing'));
        if (miss.length) {
          state.emailOrder = od; saveFlowState();
          const t = (preText ? preText + '\n\n' : '') + EO.askText(miss, od, problem);
          // The questions go to the sender only; the payment-link recipient gets the email with the link (Oct 2: Sean
          // is Bevvi staff working out the details — the customer shouldn't get "what's Mara's last name?").
          return res.json({ text: t, response: t, email_cc: [] });
        }
        const pt = QE.total(oItems);
        const OFe = orderFeesFor(state), tipE = od.tip || OFe.tipChoice;   // fees the customer set in this thread (orderFeesFor)
        const tipCE = require('./client-fee-rules.js').capTip(tipE ? (tipE.amount != null ? tipE.amount : Math.round(pt * tipE.pct) / 100) : Math.round(pt * 5) / 100, OFe.rule, pt);
        const tipAmt = tipCE.tip;   // a client's standing tip cap (client-fee-rules.js)
        const tipLabel = tipCE.capped ? require('./client-fee-rules.js').capLabel(OFe.rule, tipCE.pct) : tipE ? (tipE.amount != null ? 'Tip' : 'Tip (' + tipE.pct + '%)') : 'Tip (5%)';
        if (OFe.custom) console.log('[email-order] fees the customer set: delivery $' + OFe.delivery.toFixed(2) + ', service ' + OFe.servicePct + '%' + (!od.tip && OFe.tipChoice ? ', tip ' + tipText(OFe.tipChoice) : ''));
        const nm = String(od.name).trim().split(/\s+/);
        let r = null;
        try {
          r = await callShoppingTool('place_order', {
            line_items: state.lastLineItems,
            customer: { firstName: nm[0], lastName: nm.slice(1).join(' '), email: od.email, phone: od.phone, address: state.address, zipcode: state.zip },
            account_email: email, email, tip_amount: tipAmt, delivery_charge: OFe.delivery, service_charge_pct: OFe.servicePct,
            delivery_datetime: od.delivery_iso || od.delivery_window, delivery_instructions: od.instructions || '',
            company_name: od.company_name || '',   // only when the customer stated it (customerData.companyName)
            client_name: clientOfState(state),   // client-fee-rules.js, checked again in place_order
            delivery_display: od.delivery_label || '',   // createCorpOrder deliveryDateTimeToDisplay (DC, Dec 10)
            zip: state.zip, dry_run: isQA });
        } catch (e) { r = { success: false, error: e.message }; }
        if (!r || !r.success) {
          console.log('[email-order] place_order FAILED (customer told, details kept for a retry): ' + JSON.stringify(r).slice(0, 300));
          state.emailOrder = od; saveFlowState();
          const why = r && r.unresolved_items ? 'these items aren\'t linked to a catalog product yet: ' + r.unresolved_items.join(', ') : (r && r.error) || 'no response from the order service';
          const t = (preText ? preText + '\n\n' : '') + 'I couldn\'t create the order — ' + why + '. A member of the Bevvi team will follow up; your details are saved, so replying "create the order" will retry.';
          return res.json({ text: t, response: t, email_cc: od.link_to || [] });
        }
        recordPlacedOrder(sessionKey, email, format, r, state.lastLineItems, {});   // {}: a forwarded customer is not saved as the sender's own contact
        if (state.placedOrder) state.placedOrder.email_order = JSON.parse(JSON.stringify(od));   // a later change rebuilds the order from these (DC, Oct 28)
        const replacedE = state.placedOrder && state.placedOrder.replaces;
        state.emailOrder = null; state.emailReplace = null; saveFlowState();
        const tax = Math.round(pt * 10) / 100, svc = Math.round(pt * OFe.servicePct) / 100, grand = Math.round((pt + tax + svc + tipAmt + OFe.delivery) * 100) / 100;
        const m2 = n => QE.money(n);
        // Written to the CUSTOMER (they are the To — DC, Oct 3), in Rachel's voice: a personal mixologist, warm, never a log line.
        const first = String(od.name || '').trim().split(/\s+/)[0] || 'there';
        const forWhom = state.savedClientName ? ' for ' + state.savedClientName : '';
        const lines = oItems.map(li => { const q = li.qty || li.quantity || 1, p = parseFloat(li.price) || 0; return q + 'x ' + li.name + ' — ' + m2(p) + ' ea = ' + m2(p * q); }).join('\n');
        const t = (preText ? preText + '\n\n' : '') + 'Hi ' + first + ',\n\n' +
          (replacedE ? 'Done — I\'ve updated your order' + forWhom + ' with your change.' + (r.dry_run ? ' (QA dry run — order #' + r.order_id + '.)' : '') + ' This order replaces order #' + replacedE + ' — please use only the Payment Link below, not the earlier one.'
            : 'Wonderful news — your order' + forWhom + ' is all set, and I\'m so glad to be part of it!' + (r.dry_run ? ' (QA dry run — order #' + r.order_id + '.)' : '')) +
          '\n\nHere is your Payment Link: ' + r.payment_url + '\nYour order is confirmed as soon as it\'s paid.' +   // the email's HTML part shows "Here is your Payment Link." with the link on "Payment Link" (DC, Oct 3)
          '\n\nHere\'s what\'s coming your way:\n' + lines +
          '\n\nProduct total: ' + m2(pt) + '\nEstimated tax: ' + m2(tax) + '\nService charge (' + OFe.servicePct + '%): ' + m2(svc) + '\n' + tipLabel + ': ' + m2(tipAmt) + '\nEstimated delivery: ' + m2(OFe.delivery) + '\nEstimated total: ' + m2(grand) +
          '\n\nDelivery: ' + od.delivery_label + '\n' + state.address + (od.instructions ? '\nNotes for our driver: ' + od.instructions : '') +
          '\nOrder for: ' + od.name + ', ' + od.phone + ', ' + od.email + (r.dry_run ? '' : '\nOrder #' + r.order_id) +
          '\n\nIf anything needs a little tweak before the big day, just reply to this email and I\'ll take care of it. Cheers to a wonderful event!' +
          '\n\nWarmly,\nRachel\nYour personal mixologist at Bevvi';
        // "send the payment link to <customer> and copy Sean and me" (DC, Oct 3): the customer is the To, the thread is copied.
        const linkTo = (od.link_to || []).filter(a => !EO.isStaff(a));
        console.log('[email-order] placed ' + r.order_id + (r.dry_run ? ' (QA dry run)' : '') + ' — payment link sent: ' + r.payment_url + (linkTo.length ? ' — To: ' + linkTo.join(', ') + ', the sender and the thread in Cc' : od.link_to ? ' (also to ' + od.link_to.join(', ') + ')' : ''));
        return res.json({ text: t, response: t, email_cc: od.link_to || [], email_to: linkTo });
      }
    }
    // ── NEXT-BEST-ACTION (cta.js; Learning Phase 1, Part B) ──────────────────────────────────────────
    // Installed after recordTurn's wrapper so it runs FIRST: the history records the reply the customer
    // actually got. Every reply here: the old four-action trailer is stripped; a generic LLM closer is
    // replaced by the table's CTA; a real question stays and gets none (one question per turn).
    {
      const _jC = res.json.bind(res), turnMsg = message;
      state.composedReplyTurn = false;   // set by [budget-change]: its reply is final, never re-composed as a list build
      res.json = (payload) => {
        try {
          if (payload && typeof payload.text === 'string' && !/^__/.test(turnMsg)) {
            const st = flowState[sessionKey] || state;
            const orig = payload.text;
            if (events.stateLabel(st) !== 'ready') {   // order / proposal / age / address steps own their question
              cta.chooseCta(st, { kind: events.stateLabel(st), question: true });
              st.lastCta = null; saveFlowState();
              return _jC(payload);
            }
            // A shopping list (custom_list) turn: the reply is composed in code from the real basket (list-reply.js).
            let listText = null;
            const evL = events.ctx();
            // An EMAIL quote request is always composed here with the PDF built in code, even when the LLM generated
            // its own proposal this turn. Real (Sep 29, QA 61): the classifier timed out, the LLM called
            // generate_proposal itself with client "airculinaire" (the context client_id) and its reply was kept.
            const subjQ = String((context && context.email_subject) || '');
            const emailQuote = !!((/^email-/.test(sessionKey) || subjQ) && /\b(quote|proposal|pdf|estimate)\b/i.test(turnMsg + ' ' + subjQ));
            if (emailQuote && evL && evL.ev && evL.ev.list_build && evL.actions.includes('generated_proposal')) console.log('[quote-pdf] the LLM generated its own proposal on an email quote turn — replaced by the reply and PDF built in code');
            if (evL && evL.ev && evL.ev.list_build && !st.composedReplyTurn && !evL.actions.includes('placed_order') && (!evL.actions.includes('generated_proposal') || emailQuote)) {
              let itL = []; try { itL = JSON.parse(st.lastLineItems || '[]'); } catch (e) {}
              if (itL.length) {
                const cL = listReply.compose({ items: itL, unmatched: evL.unmatched, llmText: orig, codeNote: st.replyNote || '' });
                console.log(cL.log);
                evL.unmatched.sort((a, b) => (listReply.isNamed(b) ? 1 : 0) - (listReply.isNamed(a) ? 1 : 0));   // the CTA offers a substitute for [0]: a named product first
                listText = cL.text;
                // An EMAIL asking for a quote/proposal gets the PDF now, built in code from this basket (DC, Sep 29:
                // "just send the proper proposal"). Real gap: Sean's quote request got a basket and no PDF.
                const subj = String((context && context.email_subject) || '');
                if ((/^email-/.test(sessionKey) || subj) && /\b(quote|proposal|pdf|estimate)\b/i.test(turnMsg + ' ' + subj) && !cL.blocks.length) {
                  const ES = require('./email-subject.js');
                  const fwdC = ES.clientFromForward(st.originalRequest || message) || ES.clientFromForward(message);
                  // The sender's own name only for a customer writing for themselves — never a Bevvi forwarder (Nov 13: the
                  // Eterra Kitchen quote was billed to "Dipanjan Chatterjee").
                  const senderC = EO.isStaff(email) ? '' : String((context && context.user_name) || '').trim();
                  // the model's reading (eventMemo) beats a client the code guessed from the subject (Dec 15, "Last Minute")
                  const emQ = st.eventMemo || {}, guessedQ = !st.savedClientName || st.savedClientName === (st.threadPrefill || {}).client;
                  if (emQ.client && guessedQ && st.savedClientName !== emQ.client) console.log('[quote-pdf] client from the model\'s reading: ' + JSON.stringify(emQ.client) + (st.savedClientName ? ' (the code guessed ' + JSON.stringify(st.savedClientName) + ' — the model decides)' : ''));
                  const client = (emQ.client && guessedQ ? emQ.client : st.savedClientName) || ES.clientLabeledIn(st.originalRequest || message) || ES.clientFromSubject(st.emailSubject || subj) || fwdC || senderC || '';
                  if (!st.savedClientName && fwdC && client === fwdC) console.log('[quote-pdf] client from the forwarded email\'s company: ' + JSON.stringify(fwdC));
                  let eventDate = require('./event-date.js').findEventDateIn(turnMsg);   // not cta.DATE_RE: "Sun" Cruiser was a date
                  if (!eventDate && emQ.event_date) { eventDate = emQ.event_date; console.log('[quote-pdf] event date from the model\'s reading of the conversation: ' + JSON.stringify(eventDate)); }
                  else if (eventDate) console.log('[quote-pdf] event date read from the email: ' + JSON.stringify(eventDate));
                  else { const tD = threadEventDate(sessionKey); if (tD) { eventDate = tD.date; console.log('[quote-pdf] event date from the email thread (' + tD.emailsBack + ' email(s) back): ' + JSON.stringify(eventDate)); } }
                  const lt = listText;
                  quotePdf(st, itL, client.trim(), eventDate, cL.inexact.length).then(url => {
                    payload.text = lt + (url ? '\n\nYour PDF proposal is attached' + (eventDate ? '' : ' — reply with the event date and I\'ll add it') + ': ' + url : '');
                    if (typeof payload.response === 'string') payload.response = payload.text;
                    st.lastCta = null; saveFlowState();
                    _jC(payload);
                  }).catch(e => { console.log('[quote-pdf] failed (list sent without it): ' + e.message + ' [' + require('./fetch-cause.js').causeOf(e) + ']'); payload.text = lt; payload.response = lt; _jC(payload); });
                  return res;
                }
              } else console.log('[list-reply] custom_list turn with an empty basket — LLM reply kept');
            }
            const orig0 = orig;
            const dn = cta.denumberBasketLines(orig);
            if (dn !== orig) console.log('[cta] removed list numbering from basket lines (they are not pick options)');
            let t = listText != null ? listText : cta.stripTrailer(dn);
            if (listText == null && t !== orig.trimEnd()) console.log('[cta] stripped the generic four-action trailer');
            // The prompt's "add mixers, water, soda, ice, or cups?" belongs after a PACKAGE. On a one-product search it is not
            // the customer's next step: kept as a "real question" it blocked the quantity offer, and the bare "3" that followed
            // went to the LLM, which said "Got it — 3 bottles" with the basket still at 1 (nightly Oct 3, cta-search-single).
            const evS = events.ctx() || { actions: [] };
            if (evS.ev && evS.ev.discussed_capture && !(evS.actions || []).includes('built_basket') && /add mixers, water, soda/i.test(t)) {
              t = t.replace(/[^\n.!?]*\badd mixers, water, soda[^?\n]*\?[*_]*/i, '').replace(/\n{3,}/g, '\n\n').trimEnd();
              console.log('[cta] removed the package mixers question from a single-product search reply — the table decides the follow-up');
            }
            // The package already has the customer's mixers (mixers.js, DC Oct 7: "not too many back and forth"): the LLM's
            // "would you also like to add (mixers,) water, soda, ice, or cups?" goes — the follow-up is order or proposal.
            try {
              const liM = JSON.parse((st && st.lastLineItems) || '[]');
              // Also when this build's mixers aren't carried here (Nov 9: "this store doesn't carry tonic ... " then "Would you
              // also like to add mixers, water, soda, ice, or cups?").
              const mixNC = !!(st && (st.mixersNotCarriedTurn || st.mixersSettled)); if (st) st.mixersNotCarriedTurn = false;   // settled by this package's build: never asked again on a later edit turn
              if ((liM.some(x => x && x.category === 'mixer') || mixNC) && /would you (?:also )?like to add[^?\n]*\b(?:water|soda|ice|cups)\b[^?\n]*\?/i.test(t)) {
                t = t.replace(/[^\n.!?]*would you (?:also )?like to add[^?\n]*\b(?:water|soda|ice|cups)\b[^?\n]*\?[*_]*/i, '').replace(/\n{3,}/g, '\n\n').trimEnd();
                console.log('[cta] removed the add-mixers/water/ice question — the package already has the customer\'s mixers');
              }
            } catch (e) {}
            const ga = cta.trimGenericAlternative(t);
            if (ga.cut.length) { t = ga.text; console.log('[cta] cut the generic alternative off a real question: ' + JSON.stringify(ga.cut.join(' | ').slice(0, 100))); }
            const cl = cta.splitCloser(t);
            if (cl.generic) { t = cl.body; console.log('[cta] removed generic closer ' + JSON.stringify(cl.closer.slice(0, 80)) + ' — the table decides the follow-up'); }
            else if (cl.question) console.log('[cta] kept the reply\'s own question ' + JSON.stringify(cl.closer.slice(0, 80)) + ' — no CTA (question turn)');
            const realQ = cl.question || cta.hasRealQuestion(t);
            if (realQ && !cl.question) console.log('[cta] the reply asks a real question earlier on — no CTA (question turn)');
            const turn = ctaTurn(st, t, realQ, turnMsg, context);
            // The basket changed this turn but the reply doesn't list it: show it. DC (Sep 30): "after making the change
            // the basket still doesn't show up.. I needed to ask for it" — whichever path made the change.
            // Also on a question turn (Oct 2, DC: "Done! 4x Troublemaker swapped for 4x The Prisoner ... Shall I regenerate
            // the proposal?" — no basket): the basket goes before the reply's closing question.
            if ((turn.kind === 'basket_updated' || turn.question) && evL && evL.actions && evL.actions.includes('updated_basket') && !/Product total/i.test(t)) {
              const bk = basketAfterChange(st);
              if (bk) {
                const paras = t.trimEnd().split(/\n\s*\n/);
                if (paras.length > 1 && /\?\s*[*_)]*\s*$/.test(paras[paras.length - 1])) { const q = paras.pop(); t = paras.join('\n\n') + bk + '\n\n' + q; }
                else t = t.trimEnd() + bk;
                console.log('[reply] basket changed, reply did not list it — full basket ' + (turn.question ? 'put before the closing question' : 'appended'));
              }
            }
            // An order placed this turn: the reply MUST carry its payment link — never left to the LLM. Real (Oct 2 QA,
            // order-flow): "Your order is placed! 🎉 ... Cheers!" with no link; the customer had no way to pay.
            if (turn.kind === 'order_placed' && st.placedOrder && st.placedOrder.payment_url && t.indexOf(st.placedOrder.payment_url) < 0) {
              const pu = st.placedOrder.payment_url;
              t = t.trimEnd() + '\n\n' + (format === 'slack' ? '<' + pu + '|Payment Link>' : 'Payment link: ' + pu) + ' — the order is confirmed once it\'s paid.';   // Slack: a named link (DC, Oct 3)
              console.log('[order] placed-order reply had no payment link — added in code (' + st.placedOrder.order_id + ')');
            }
            // The customer holds a proposal PDF that this change makes stale: say so. Real bug (Oct 1, DC): Cointreau went
            // in after the Foodie For All PDF was sent; nothing said the PDF still had the Remy Martin.
            // Changed = the basket's signature differs from the turn's start (every path: tool, pick-list, arrow-swap, add-item).
            const chgP = !!(evL && evL.basket0 && events.basketOf(st).sig !== evL.basket0.sig);
            if (st.lastProposalUrl && chgP && !(evL.actions || []).includes('generated_proposal') && !(evL.actions || []).includes('placed_order') && turn.kind !== 'order_placed' && !/proposal/i.test(t)) {   // placing the order empties the cart — not a change to the PDF (Nov 30)
              // Dec 11 (DC's email thread): "say 'send the proposal'" after every change is not good enough — the PDF that was sent
              // is the document being edited, so it is regenerated in code with the change. A turn still waiting on the customer's
              // choice (a question) says the PDF follows once they answer.
              let itS = []; try { itS = JSON.parse(st.lastLineItems || '[]') || []; } catch (e) {}
              if (!turn.question && itS.length) {
                const tt = t;
                quotePdf(st, itS, String(st.savedClientName || '').trim(), st.savedEventDate || '', 0).then(url => {
                  console.log('[reply] basket changed after a proposal was sent — proposal regenerated in code (' + itS.length + ' lines): ' + url);
                  saveFlowState(); finishCta(st, turn, tt.trimEnd() + '\n\nYour updated PDF proposal is attached: ' + url, orig, payload); _jC(payload);
                }).catch(e => {
                  console.log('[reply] proposal regeneration FAILED after a change (customer told): ' + e.message);
                  finishCta(st, turn, tt.trimEnd() + '\n\nThe proposal PDF I sent earlier doesn\'t include this change yet — reply "send the proposal" and I\'ll make the updated one.', orig, payload); _jC(payload);
                });
                return res;
              }
              t = t.trimEnd() + '\n\nI\'ll update the proposal PDF with ' + (itS.length ? 'these changes' : 'this') + ' as soon as you answer.';
              console.log('[reply] basket changed after a proposal was sent, a question is open — the PDF follows the answer (' + String(st.lastProposalUrl).split('/').pop() + ')');
            }
            if (turn.kind === 'item_unavailable' && !turn.substitute && turn.unmatchedName) {
              // sub.offer_named needs a real in-stock candidate: look it up, then send (the caller only returns res).
              const tt = t;
              findSubstitute(turn.unmatchedName, st.zip, email, st.minBottleMl || 0).then(sub => {
                turn.substitute = sub;
                finishCta(st, turn, tt, orig, payload);
                _jC(payload);
              }).catch(() => { finishCta(st, turn, tt, orig, payload); _jC(payload); });
              return res;
            }
            finishCta(st, turn, t, orig, payload);
          }
        } catch (e) { console.log('[cta] error (reply sent unchanged): ' + e.message); }
        return _jC(payload);
      };
    }
    // The quote PDF for an email list request: generate_proposal on the real basket (no LLM), logged.
    async function quotePdf(st, items, client, eventDate, inexactCount) {
      const rr = await fetch(STAGING.SA_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_proposal', arguments: {
          line_items: JSON.stringify(items), client_name: client, event_date: eventDate, email, channel: format || 'plain',
          tax_exempt: !!st.taxExempt,   // the session's tax / address choices hold on email quotes too (DC, Oct 5)
          ...feeArgs(st.proposalOpts),
          notes: (st.address && !st.proposalHideAddress ? 'Delivery: ' + st.address + '.' : '') + (inexactCount ? ' Some items are recommended alternatives to what was asked (see email).' : '')
            + (items.some(li => /\*\s*$/.test(String(li.name || ''))) ? ' * = recommended in place of a requested item this store does not carry.' : '') } } }) });
      const rt = await rr.text(); const rl = rt.split('\n').find(l => l.startsWith('data:'));
      const r = rl ? JSON.parse(JSON.parse(rl.replace('data:', '').trim()).result.content[0].text) : null;
      if (!r || !r.success) throw new Error((r && r.error) || 'no result');
      st.lastProposalUrl = r.download_url; if (client) st.savedClientName = client; if (eventDate) st.savedEventDate = eventDate;
      events.action('generated_proposal');
      console.log('[quote-pdf] email quote request -> proposal generated in code for ' + JSON.stringify(client) + ' (' + items.length + ' lines' + (eventDate ? ', event ' + eventDate : ', no event date') + '): ' + r.download_url);
      return r.download_url;
    }
    function finishCta(st, turn, t, orig, payload) {
      try {
            const c = cta.chooseCta(st, turn);
            st.lastCta = null;
            if (c) {
              const t0 = t; t = cta.scrubGenericQuestions(t);
              if (t !== t0.trimEnd()) console.log('[cta] removed generic question(s) from the body — the CTA is the one question');
              // An empty body (the model wrote nothing) gets a short acknowledgement, never a blank line before the CTA
              // (Nov 30, DC on Slack: "no" to "Anything else?" came back as "\n\nWould you like me to place the order...").
              if (!String(t || '').trim()) console.log('[cta] empty reply body — "Got it." before the CTA');
              t = (String(t || '').trim() ? t.trimEnd() + '\n\n' : 'Got it. ') + c.text;
              st.lastCta = { id: c.id, product: turn.product || null, qty: turn.offerQty || 0, stated: turn.statedQty || 0, substitute: turn.substitute || null, at: Date.now() };
              events.note({ cta_id: c.id });
            }
            let nB = 0; try { nB = JSON.parse(st.lastLineItems || '[]').length; } catch (e) {}
            const fb = cta.fallbackIfEmpty(t, st, turn, nB);
            if (fb) {
              t = fb.text;
              if (fb.cta) { st.lastCta = { id: fb.cta.id, product: null, qty: 0, substitute: null, at: Date.now() }; events.note({ cta_id: fb.cta.id }); }
            }
            saveFlowState();
            if (t !== orig) { payload.text = t; if (typeof payload.response === 'string') payload.response = t; }
      } catch (e) { console.log('[cta] error (reply sent unchanged): ' + e.message); }
    }
    // Did the customer act on the previous turn's CTA? Recorded on THIS turn's event (cta_taken); a CTA
    // not taken is not offered again this session. An accepted CTA is carried out here, in code.
    if (!isInternalMsgEarly(message)) state.ctaPrevId = state.lastCta ? state.lastCta.id : null;   // the CTA offered on the previous turn (basket_idle isn't repeated back to back)
    if (state.lastCta && state.step === 'ready' && !isInternalMsgEarly(message)) {
      const lc = state.lastCta; state.lastCta = null;
      // THE MODEL DECIDES (rule 11) whether the message takes Rachel's offer: confirm_yes / place_order / proposal (to the order-or-
      // proposal offer) / a count answering it; a no, a question, a new request = not taken. cta.accepted is the fallback.
      const trCta = await readTurn(sessionKey, message);
      const tookP = cta.accepted(lc.id, message);
      let took = tookP;
      if (trCta) {
        const pureNew = readsIntent(trCta, 'product_list', 'event_request', 'new_order', 'saved_basket', 'cancel', 'complaint') || trCta.ops.some(o => o.op === 'add_new')
          || (/offer_checkout|offer_order/.test(lc.id) && readsIntent(trCta, 'pick_option', 'search'))   // naming a product is not a yes to checkout
          || (/offer_checkout|offer_order/.test(lc.id) && (fNamed => (fNamed.adds || []).length > 0 || (fNamed.spirit_brands || []).length > 0)((await MF.factsOf(message, { qa: isQA })) || {}));   // ... nor when the fact reader reads a product in it
        // "place the order" to "Want a PDF proposal for this?" is a different request, not a yes to the PDF (Dec 10, DC on
        // Slack: "place the order" / "I want to create an order" after a list build got "what's the event date?" and a PDF).
        // It goes on to the order route below; the PDF offer is not taken.
        const otherOffer = lc.id === 'basket.offer_proposal' && readsIntent(trCta, 'place_order') && !readsIntent(trCta, 'proposal');
        if (otherOffer) console.log('[cta] ' + lc.id + ': the model read place_order — an order, not the PDF; routed as an order');
        took = !readsIntent(trCta, 'confirm_no') && !pureNew && !otherOffer && (readsIntent(trCta, 'confirm_yes', 'place_order') || (lc.id === 'basket.offer_order_or_proposal' && readsIntent(trCta, 'proposal'))
          || (readsIntent(trCta, 'answer') && /^(?:search\.offer_qty|search\.add_more|sub\.offer_named)$/.test(lc.id) && !!(trCta.facts || {}).count));
        if (took !== tookP) console.log('[cta] ' + lc.id + ': the model read ' + trCta.intents.join('+') + ' = ' + (took ? 'TAKEN' : 'not taken') + ', the patterns ' + (tookP ? 'taken' : 'not taken') + ' — the model decides');
      }
      events.note({ cta_taken: took, cta_prev: lc.id });

      // Declined = an explicit no. Moving on ("show my basket", a new question) is not taken (cta_taken:
      // false, counted in the digest) but doesn't ban the CTA for the session — viewing the basket would
      // otherwise have killed the checkout offer for good (Sep 29 QA).
      // "no champagne needed" / "no beer" is a basket change, not a no to the offer (Nov 9): a "no" followed by more than
      // filler words is never a decline.
      const said_no = !took && trCta ? readsIntent(trCta, 'confirm_no') : !took && /^\s*(?:no|nope|nah|not (?:yet|now|right now)|later|maybe later|no thanks?|not really|i'?m good|all good|that'?s (?:it|all))\b/i.test(message)
        && !/^\s*(?:no|nope|nah)\b[\s,]+(?!thanks?\b|thank you\b|not\b|yet\b|i'?m\b|we'?re\b|that'?s\b|all\b|not now\b|maybe\b|later\b|good\b|need\b)[a-z]/i.test(message);
      console.log('[cta] previous ' + lc.id + ' ' + (took ? 'TAKEN' : said_no ? 'not taken — declined, not offered again this session' : 'not taken (customer moved on)') + ' — ' + JSON.stringify(message.slice(0, 60)));
      if (said_no) state.ctaDeclined = [...new Set([...(state.ctaDeclined || []), lc.id])];
      saveFlowState();
      // "yes" to "place the order, or send you a PDF proposal?" names neither: ask which, in code (the LLM
      // would guess). "place the order" / "send the proposal" route normally below.
      if (took && lc.id === 'basket.offer_order_or_proposal' && (trCta ? !readsIntent(trCta, 'place_order', 'proposal') : !/\bplace\b|\border\b|checkout|proposal|\bpdf\b|\bquote\b/i.test(message))) {
        console.log('[cta] basket.offer_order_or_proposal: bare yes — asking which');
        const rW = 'Sure — shall I place the order, or send you the PDF proposal?';
        return res.json({ text: rW, response: rW });
      }
      if (took && !state.orderStep && !state.proposalStep) {
        const pr = lc.id === 'sub.offer_named' ? lc.substitute : lc.product;
        if ((lc.id === 'search.offer_qty' || lc.id === 'search.add_more' || lc.id === 'sub.offer_named') && pr && pr.name) {
          const nM = message.match(/^\s*(\d{1,3})\b/) || message.match(/\b(\d{1,3})\s*(?:bottles?|x)\b/i);
          // a number = the quantity; a bare "yes" = the customer's own stated number if any, else add it and ask how many
          const q = lc.id === 'search.offer_qty' ? (nM ? parseInt(nM[1]) : (lc.stated || 0)) : 0;
          const r = await applyBasketSubstitute(sessionKey, email, '', pr.name, pr.price, pr.size, { add: true });
          if (r && r.success) {
            let nm = r.with || pr.name;
            try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''); const row = it.find(x => nk(x.name).indexOf(nk(nm).slice(0, 12)) >= 0); if (row) { nm = row.name; if (q > 0) { row.qty = q; row.quantity = q; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } } catch (e) {}
            if (q > 0) {
              saveFlowState(); events.action('updated_basket');
              console.log('[cta] ' + lc.id + ' accepted -> ' + q + 'x ' + nm + ' added');
              const rA = 'Got it — ' + q + 'x ' + nm + ' added to your order.';
              return res.json({ text: rA, response: rA });
            }
            state.pendingQtyFor = nm; saveFlowState(); events.action('updated_basket');
            console.log('[cta] ' + lc.id + ' accepted -> ' + nm + ' added, asking how many');
            const rH = 'Added *' + nm + '*. How many would you like?';
            return res.json({ text: rH, response: rH });
          }
          console.log('[cta] ' + lc.id + ' accepted but the add failed (' + ((r && r.error) || '?') + ') — falling through');
        } else if ((lc.id === 'basket.offer_checkout' || lc.id === 'proposal.offer_order') && !(trCta ? readsIntent(trCta, 'place_order') : /\bplace\b.*\border\b/i.test(message))) {
          console.log('[cta] ' + lc.id + ' accepted -> continuing as "place the order"');
          message = 'place the order'; msgLower = message; codeMessage(sessionKey, message, ['place_order', 'confirm_yes']);
        } else if (lc.id === 'basket.offer_proposal' && !(trCta ? readsIntent(trCta, 'proposal') : /\b(proposal|pdf|quote)\b/i.test(message))) {
          console.log('[cta] ' + lc.id + ' accepted -> continuing as a proposal request');
          message = 'generate a PDF proposal'; msgLower = message.toLowerCase(); codeMessage(sessionKey, message, ['proposal']);
        }
      }
    }
    // Internal sentinels / replayed delivery windows are never classified. (Until Oct 3 a SHADOW classifier call ran here on
    // every message — a paid Sonnet call whose label only went to the log; the routing call below already logs its label.)
    const isInternalMsg = /^__/.test(message) || /^\d{1,2}:\d{2}\s*[AP]M\s*-\s*\d{1,2}:\d{2}\s*[AP]M/i.test(message) || (state.orderData && message === state.orderData.delivery_datetime);
    if (state.step !== 'ready') {
      // Shouldn\'t happen but fallback
      const ask = 'What is your delivery address? (Include street, city, state, and zip — or an airport code + FBO, e.g. Atlantic Aviation KTEB)';
      state.step = 'addr_new';
      return res.json({ text: ask, response: ask });
    }

    // ── PLACED ORDER: reopen only with the customer's permission ───────────
    // After an order is placed the cart is empty (onOrderPlaced). The customer may not have
    // paid yet and may want to change it. There is no order-update API: a change request is emailed
    // to bevvi-support and the customer told support will update it (DC, Oct 4). Decided here, in
    // code — the LLM never re-populates a placed order on its own. (The reopen question below only
    // finishes sessions that were asked it before Oct 4.)
    // A placed order being replaced (DC, Oct 28): every reply until it is placed again shows the updated order — the confirm
    // step's own summary gets a heading; a finished cart change (a reply that doesn't end in a question, e.g. "which size?")
    // gets the summary added under it, rebuilt from the order's saved details. One "yes" then places the corrected order.
    const installReplaceSummary = () => {
      const _jR = res.json.bind(res);
      res.json = (payload) => {
        try {
          const stR = flowState[sessionKey] || state, replacing = stR.replacingOrder, snap = stR.replaceSnap;
          const askTurnR = !!askAtConfirmTurn;   // a question at confirm is answered on its own (Nov 11) — the summary waits for "place the order"
          const t0 = payload && (payload.text || payload.response);
          const head = 'Here\'s your updated order — it replaces order #' + replacing + '. Say yes and I\'ll place it with a new payment link.';
          if (replacing && typeof t0 === 'string' && /Order Summary/.test(t0)) {
            if (!t0.includes('it replaces order #')) { payload.text = head + '\n\n' + t0; if (typeof payload.response === 'string') payload.response = payload.text; }
          } else if (replacing && typeof t0 === 'string' && !stR.orderStep && !stR.proposalStep && snap && snap.name && snap.delivery_datetime_iso
              && !askTurnR
              && !stR.pendingQtyFor && !stR.pendingAddOffer && !/^\s*\d{1,2}[.)]\s+\S/m.test(t0)) {   // a pick still open ("which size?", "how many?") waits
            let n = 0; try { n = JSON.parse(stR.lastLineItems || '[]').length; } catch (e) {}
            if (n) {
              stR.orderData = Object.assign(JSON.parse(JSON.stringify(snap)), { instructions_asked: true, datetime_validated: true }); stR.orderStep = 'confirm';
              { let li = []; try { li = JSON.parse(stR.lastLineItems || '[]'); } catch (e) {} if (li.length === 1) stR.orderData.qty = li[0].qty || li[0].quantity || 1; }   // the edited cart, not the old order's qty
              const sm = renderOrderSummary(stR, email, format, { json: p => p });
              const st = sm && (sm.text || sm.response);
              const body = t0.replace(/\n*[^\n]*\b(?:anything else|ready to (?:place|order|check ?out)|place the order|shall i)\b[^\n]*\?\s*$/i, '').trim();   // the summary asks the one question
              if (st && /Order Summary/.test(st)) { payload.text = body + '\n\n' + head + '\n\n' + st; if (typeof payload.response === 'string') payload.response = payload.text; console.log('[order-change] updated summary added after the cart change (replaces ' + replacing + ')'); }
            }
          }
        } catch (e) { console.log('[order-change] summary not added: ' + e.message); }
        return _jR(payload);
      };
    };
    if (state.replacingOrder && !isInternalMsg) installReplaceSummary();
    if (state.placedOrder && !state.placedOrder.resolved && !state.orderStep && !state.proposalStep && !isInternalMsg) {
      const po = state.placedOrder;
      let cartN = 0; try { cartN = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      const heldRequest = () => { const h = po.heldMessage; message = h; msgLower = h.toLowerCase().trim().replace(/\*/g, '').replace(/_/g, ''); };
      // "I just made the payment" / a delivery-detail change (recipient, driver note, COI) is not a reason to reopen: never
      // re-send the payment link to someone who says they paid, and pass detail changes to the team (no order-update API).
      // (Oct 4, Foodie For All: BJ paid and asked to change the recipient — Rachel re-sent the link and asked reopen/new.)
      // DC (Oct 4): ANY change to a placed order — paid or not, items or delivery details — goes to bevvi-support the same
      // way; Rachel no longer offers to reopen it (that placed a second order). Only "a new / separate order" starts fresh.
      const wantsNewOrder = await modelDecides('order-change', sessionKey, message, c => readsIntent(c, 'new_order') && !(c.placed_order && c.placed_order.refers && c.placed_order.change !== 'none'), () => /\b(?:new|separate|another|different|second) order\b|\bstart (?:a )?(?:new|fresh|over)\b/i.test(message));
      if (wantsNewOrder && cartN === 0 && !po.awaitingReopen) {
        po.resolved = true; saveFlowState();
        console.log('[order] customer asked for a new order; ' + po.order_id + ' left as placed: ' + JSON.stringify(message).slice(0, 80));
      }
      // Reopened only when the message is about THAT order (Nov 11, DC on Claude Code: in a new chat, the iCapital brief —
      // "Client: iCapital", its own address, contact and an 11-line menu — had an "add" in it, so the 10001 order placed
      // the day before came back into checkout and the iCapital lines were merged into it; every later message, even "no",
      // re-showed that order). After a new chat, or for a message that is a new request (a brief of 3+ "Field: value" lines,
      // a "Client:" line, a counted list, a proposal / quote), the order has to be named ("my order", "the last order", #id).
      const prO = await placedOrderRead(sessionKey, message, po);   // the model's reading (rule 11); patterns with none
      const namesOrder = prO.names;
      let newReq = '';
      if (prO.by === 'model' && !namesOrder) newReq = 'the model read it as not about the placed order';
      else if (!namesOrder) {
        const fieldN = String(message).split('\n').filter(l => /^\s*(?:[-•*]\s*)?[A-Za-z][A-Za-z /&]{1,30}:\s*\S/.test(l)).length;
        newReq = po.carriedOver ? 'a new chat since it was placed' : fieldN >= 3 ? 'a brief (' + fieldN + ' field lines)' : /^\s*client\s*(?:name)?\s*:/im.test(message) ? 'a "Client:" line'
          : isCountedList(message) ? 'a counted list' : (await modelDecides('order-change', sessionKey, message, c => readsIntent(c, 'proposal'), () => /\b(?:proposal|quote)\b/i.test(message))) ? 'about a proposal / quote' : '';
      }
      const mayReopen = !newReq;
      if (!mayReopen && cartN === 0 && !po.resolved && (prO.kind || prO.change || prO.pattChange)) console.log('[order-change] placed order ' + po.order_id + ' NOT reopened — the message does not name it and is ' + newReq + ': ' + JSON.stringify(message).slice(0, 80));
      let pom = mayReopen && cartN === 0 && !po.resolved ? prO.kind : null;
      if (!pom && mayReopen && cartN === 0 && !po.resolved && !wantsNewOrder && prO.change) pom = po.paid_reported ? 'paid_items' : 'items';
      if (pom) {
        if (/^paid/.test(pom) && !po.paid_reported) { po.paid_reported = true; po.paid_reported_at = Date.now(); po.paid_reported_by = email || ''; }
        po.awaitingReopen = false;
        let asks = POM.requestSentences(message);
        if (!asks.length && pom !== 'paid') asks = [String(message).trim()];
        // A CHANGE IS APPLIED, seamlessly (DC, Oct 28: "fetch the last order and apply the change"). No order-update API, so
        // the placed order comes back into checkout (its lines + placedOrder.order_data: contact, delivery, driver note,
        // tip) at the confirm step; the confirm step's own handlers apply the change (contact / time / address / driver
        // note re-render the summary; an item change edits the cart and the summary is added after it), and one "yes"
        // places the corrected order, whose reply names the order it replaces. DC chose: no support email, also when the
        // customer said it was paid. A cancel still goes to support. Email: the block before QUOTE EDITS.
        let itemsR = []; try { itemsR = JSON.parse(po.line_items || '[]'); } catch (e) {}
        const emailS = /^email-/.test(sessionKey) || !!(context && context.email_subject);
        if (asks.length && itemsR.length && !emailS && !prO.cancel) {
          const od = Object.assign({}, po.order_data || {});
          state.lastLineItems = po.line_items; po.reopened = true; po.resolved = true; state.replacingOrder = po.order_id;
          if (od.name && od.phone && od.delivery_datetime_iso) {
            state.orderData = Object.assign(od, { instructions_asked: true, datetime_validated: true }); state.orderStep = 'confirm';
            if (itemsR.length === 1) state.orderData.qty = itemsR[0].qty || itemsR[0].quantity || 1;
          } else {   // an order placed before Oct 28 has no saved details: checkout asks for what's missing
            if (od.name || od.phone) state.savedCustomer = { name: od.name || '', phone: od.phone || '', email: od.email || '' };
          }
          saveFlowState();
          console.log('[order-change] order ' + po.order_id + ' restored into checkout (' + itemsR.length + ' line(s), ' + (state.orderStep === 'confirm' ? 'details kept' : 'details to ask') + (po.paid_reported ? ', customer said PAID' : '') + ') — applying: ' + JSON.stringify(message).slice(0, 80));
          state.replaceSnap = po.order_data || null; saveFlowState();
          installReplaceSummary();
          // fall through: the confirm step (or, with details missing, the normal path) handles the change
        } else {
        let fwd = false;
        if (asks.length) {
          if (isQA || po.dry_run) console.log('[order] QA/dry-run — support note for ' + po.order_id + ' NOT sent');
          else {
            try {
              await sendSupportEmail('Order change request — ' + po.order_id + (po.paid_reported ? ' (customer says PAID)' : ''),
                'Rachel placed order ' + po.order_id + ' and the customer asked for a change Rachel cannot make (no order-update API).\n\n' +
                'From: ' + (email || 'unknown') + '\nChannel: ' + format + '\nSession: ' + sessionKey + '\nPaid (customer says): ' + (po.paid_reported ? 'yes' : 'not said') + '\n\nRequest:\n' + message);
              fwd = true;
            } catch (e) { console.error('[order] support note for ' + po.order_id + ' failed: ' + e.message); }
          }
        }
        saveFlowState();
        console.log('[order] placed order ' + po.order_id + ': ' + pom + ' — ' + (asks.length ? (fwd ? 'change request sent to support' : 'change request not sent (QA/dry-run or error)') : 'no change asked') + ', no payment link, no reopen question: ' + JSON.stringify(message).slice(0, 80));
        // No order-update API yet: the reply just says support has it (DC, Oct 4: "just simply reply").
        const head = /^paid/.test(pom) ? 'Thank you — I\'ve noted that order #' + po.order_id + ' is paid.' : 'Thanks — got it for order #' + po.order_id + '.';
        let rP = head;
        if (asks.length) rP += ' Our support team has been made aware of this request — we\'ll update the order and let you know once it\'s done.';
        else rP += ' Your delivery is all set — just reply here if anything needs a tweak.';
        return res.json({ text: rP, response: rP });
        }   // end support path (a cancel, or nothing to rebuild)
      }
      if (po.awaitingReopen) {
        // "1" / "2" = the options as numbered; every other wording is the model's reading (rule 11)
        const wantsNew = /^\s*2\s*$/.test(msgLower) || (await modelDecides('reopen', sessionKey, message, c => readsIntent(c, 'new_order') || READ_NO(c), () => /^(no|nope|nah|new|separate|fresh)\b/.test(msgLower) || /\b(new|separate|another|different) order\b|\bstart (a )?(new|fresh|over)\b/.test(msgLower)));
        const wantsReopen = !wantsNew && (/^\s*1\s*$/.test(msgLower) || (await modelDecides('reopen', sessionKey, message, c => READ_YES(c) || readsIntent(c, 'edit_basket', 'order_details'), () => /^(yes|yeah|yep|yup|sure|ok|okay|please|reopen|re-open|go ahead)\b/.test(msgLower) || /\b(re-?open|change (it|that|the order)|modify|edit (it|the order)|update (it|the order))\b/.test(msgLower))));
        if (wantsReopen) {
          state.lastLineItems = po.line_items; po.reopened = true; po.resolved = true; po.awaitingReopen = false;
          console.log('[order] reopened ' + po.order_id + ' at customer request — basket restored; replaying: ' + JSON.stringify(po.heldMessage).slice(0, 80));
          heldRequest(); saveFlowState();
          context.order_change_note = 'The customer\'s order #' + po.order_id + ' was already placed and they just asked to REOPEN it: its items are back in the basket. Handle their request on that basket. When they place it again, a NEW order and payment link are created — tell them to pay only the new link, not the earlier one.';
        } else if (wantsNew) {
          po.resolved = true; po.awaitingReopen = false;
          console.log('[order] customer chose a new order; ' + po.order_id + ' left as placed — replaying: ' + JSON.stringify(po.heldMessage).slice(0, 80));
          heldRequest(); saveFlowState();
        } else if (!po.reasked) {
          po.reasked = true; saveFlowState();
          console.log('[order] reopen answer unclear — asking once more: ' + JSON.stringify(message).slice(0, 60));
          const rq = 'Just to check — should I *reopen* order #' + po.order_id + ' so you can change it, or start a *new* separate order?';
          const rqOut = format === 'plain' ? rq.replace(/\*/g, '') : rq;
          return res.json({ text: rqOut, response: rqOut });
        } else {
          po.resolved = true; po.awaitingReopen = false; saveFlowState();
          console.log('[order] reopen still unclear after re-ask — leaving ' + po.order_id + ' as placed, handling message as new');
        }
      }
    }

    // ── Email support request ───────────────────────────────────────────────
    const emailSupportTriggers = ['email support', 'contact support', 'notify the team', 'notify support', 'request this product', 'can you email support', 'reach out to support', 'request that we carry'];
    if (emailSupportTriggers.some(t => msgLower.includes(t)) && !state.orderStep && !state.proposalStep) {
      const caps = getCapabilities(format);
      if (!caps.can_email_support) {
        const noEmail = 'I\'m not able to send a request to our support team from this channel right now — you can reach them directly at bevvi-support@getbevvi.com. Anything else I can help with?';
        return res.json({ text: noEmail, response: noEmail });
      }
      try {
        const subject = 'Customer request via Rachel (' + format + ')';
        const body = 'Channel: ' + format + '\n' +
          'Customer email: ' + (email || 'unknown') + '\n' +
          'Location: ' + (context?.kitchen_location || 'unknown') + '\n' +
          'Delivery zip: ' + (state.zip || 'unknown') + '\n' +
          'Delivery address: ' + (state.address || 'unknown') + '\n' +
          'Timestamp: ' + new Date().toISOString() + '\n\n' +
          'Customer message:\n' + message;
        await sendSupportEmail(subject, body);
        const confirmMsg = 'Done — I\'ve sent your request to our support team at bevvi-support@getbevvi.com. They\'ll follow up with you directly. Anything else I can help with?';
        return res.json({ text: confirmMsg, response: confirmMsg });
      } catch (e) {
        console.error('[email-support] send failed:', e.message);
        const errMsg = 'Sorry, I ran into an issue sending that to our support team — you can reach them directly at bevvi-support@getbevvi.com. Anything else I can help with?';
        return res.json({ text: errMsg, response: errMsg });
      }
    }

    // ── Order state machine ────────────────────────────────────────────────────
    const orderTriggers = ['place the order', 'place order', 'place an order', 'order it', 'buy it', 'purchase', 'order this', 'checkout', 'i want to order', 'want to place', 'create the order', 'create order', 'create an order', 'want to create the order', 'submit the order', 'go ahead with the order', 'proceed with the order'];
    // Also catch "order a bottle of X" / "order 2 bottles of X" / "order me a X" — a direct
    // request to order a specific product, not just the fixed confirmation phrases above.
    // Anchored on "order" near the start of the message (not "in order to...") followed by
    // a quantity word, to avoid misfiring on unrelated sentences that merely contain "order".
    const orderProductPattern = /^(order|buy|get|i want|i'd like|i need)\s+(me\s+)?(a|an|\d+|one|two|three|four|five)\s+\w/i;
    let isDirectOrderRequest = orderProductPattern.test(message.trim()) && /\border\b|\bbuy\b/i.test(message.slice(0, 15));
    // ORDER INTENT (regex), not a literal phrase list. Real bug: "lets order" matched
    // none of the fixed phrases, so the deterministic order flow never engaged and the
    // LLM improvised its own — different wording, different question order, none of
    // the pre-fill/skip/validation safeguards. Natural forms now all route here.
    const orderIntentRe = /^\s*(?:ok(?:ay)?[,!]?\s*)?(?:(?:let'?s|lets)\s+(?:order|do it|go(?!\s+with\b)|place|buy|proceed|finalize|check ?out)|(?:i(?:'m| am)\s+)?ready\s+to\s+(?:order|buy|check ?out|place)|place\s+(?:the|this|my|an?)?\s*order|order\s+(?:it|this|now|that|these)|go\s+ahead(?:\s+and\s+(?:order|place|buy))?|proceed(?:\s+with\s+(?:the\s+)?order)?|finali[sz]e(?:\s+(?:the|my)\s+order)?|check ?out|buy\s+(?:it|this|these|now)|i(?:'ll| will)\s+take\s+(?:it|them|these|that)|submit(?:\s+(?:the|my)\s+order)?|confirm\s+(?:the|my)\s+order|complete\s+(?:the|my)\s+order|make\s+(?:the|it\s+an?)\s+order|purchase(?:\s+(?:it|this|these))?)\b/i;
    // CLASSIFIER ROUTING (safe subset). Awaited here — only for messages not already
    // inside a deterministic step — and only high-confidence labels for intents where
    // the classifier is clearly better than regex ('lets order' missed the phrase list;
    // 'can you ensure the quantities are correct' is a basket check). Everything else
    // falls through to the existing path unchanged; regex remains the fallback.
    if (isQA) { state.qa = true; state.eventParams = Object.assign({}, state.eventParams || {}, { qa: true }); }
    // Proposal modifiers said WITH the request ('generate the proposal without the subtotals',
    // 'just the total', 'tax exempt') are captured here and injected into the generate call
    // deterministically — the proposal flow asks client/date first, and by the time the
    // tool call is built the LLM had lost the modifier (real bug: subtotals still shown).
    // How the PDF shows prices — the model's reading (fact reader proposal_options / fees.tax_exempt; rule 11). The patterns
    // only when there is no reading.
    if (!isInternalMsg && (await MF.flag('proposal options', message, x => !!(x.proposal_options && (x.proposal_options.hide_subtotals || x.proposal_options.totals_only)) || !!(x.fees && x.fees.tax_exempt), () => /\b(proposal|pdf|quote)\b/i.test(message) && (/\b(without|no|drop|hide|skip|remove)\b[^.]{0,30}\bsub-?totals?\b/i.test(message) || /\bsub-?totals?\b[^.]{0,20}\b(off|out|removed|hidden)\b/i.test(message) || /\b(just|only)\s+(the\s+)?(grand\s+)?total\b|\btotals?\s+only\b|\bno\s+(fee\s+)?breakdown\b|\bwithout\s+(the\s+)?(fee\s+)?breakdown\b|\b(don'?t|do not)\s+show\s+(the\s+)?(tax|tip|service|fees)\b/i.test(message) || /\btax[- ]?exempt\b|\bno\s+(sales\s+)?tax\b|\bset\s+tax\s+to\s+(0|zero)\b/i.test(message)), { qa: isQA }))) {
      const po = Object.assign({}, state.proposalOpts || {});
      const rPO = await MF.factsOf(message, { qa: isQA });
      if (rPO) {
        if (rPO.proposal_options && rPO.proposal_options.hide_subtotals) po.hide_subtotals = true;
        if (rPO.proposal_options && rPO.proposal_options.totals_only) po.totals_only = true;
        if (rPO.fees && rPO.fees.tax_exempt) po.tax_exempt = true;
      } else {
        if (/\b(without|no|drop|hide|skip|remove)\b[^.]{0,30}\bsub-?totals?\b/i.test(message) || /\bsub-?totals?\b[^.]{0,20}\b(off|out|removed|hidden)\b/i.test(message)) po.hide_subtotals = true;
        if (/\b(just|only)\s+(the\s+)?(grand\s+)?total\b|\btotals?\s+only\b|\bno\s+(fee\s+)?breakdown\b|\bwithout\s+(the\s+)?(fee\s+)?breakdown\b|\b(don'?t|do not)\s+show\s+(the\s+)?(tax|tip|service|fees)\b/i.test(message)) po.totals_only = true;
        if (/\btax[- ]?exempt\b|\bno\s+(sales\s+)?tax\b|\bset\s+tax\s+to\s+(0|zero)\b/i.test(message)) po.tax_exempt = true;
      }
      if (Object.keys(po).length) { state.proposalOpts = po; state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: po }); saveFlowState(); console.log('[proposal] options captured:', JSON.stringify(po)); }
    }
    // STOCK PICK (stock.js, DC Nov 14): the reply said "<product>: the store has only N ... Similar, with M in stock: 1. ... Reply
    // with a number and I'll add M of it." A number / one option's name adds that product at M; anything else lets it lapse.
    if (state.pendingStock && !state.orderStep && !state.proposalStep && !isInternalMsg) {
      const ps = state.pendingStock; state.pendingStock = null; saveFlowState();
      const offers = (ps.offers || []).filter(o => o && o.options && o.options.length);
      const t = String(message || '').trim().toLowerCase().replace(/[.!]+$/, '');
      const nzS = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
      let hit = null;
      const num = t.match(/^(?:(?:yes|ok|okay|sure)[,\s]+)?(?:#|no\.?\s*|number\s+|option\s+|the\s+)?([1-9])(?:st|nd|rd|th)?(?:\s+(?:one|please|pls))?$/);
      if (num && offers.length === 1 && offers[0].options[+num[1] - 1]) hit = { offer: offers[0], opt: offers[0].options[+num[1] - 1] };
      // A saved-basket load numbers the options across several lines (ps.global): "4" = the 4th option shown.
      if (!hit && num && ps.global) { const flatO = offers.flatMap(o => o.options.map(op => ({ offer: o, opt: op }))); if (flatO[+num[1] - 1]) hit = flatO[+num[1] - 1]; }
      if (!hit && t.length <= 80 && !num) for (const o of offers) for (const op of o.options) {
        const w = nzS(op.name).slice(0, 10);
        if (w.length >= 5 && nzS(t).indexOf(w) >= 0) { hit = { offer: o, opt: op }; break; }
      }
      // One LINE of a longer message picks the option (Dec 4, DC on Slack: "use J. Lohr Estates Riverstone Chardonnay - 750 ML —
      // $15.39\nuse any other Pinot Grigio ..." -> the offer lapsed and the model REPLACED all 10 Kendall-Jackson with J. Lohr
      // instead of adding the 2 short). The other lines go on as the rest of the message.
      let stockRest = '';
      if (!hit && !num && /\n/.test(String(message))) {
        const ls = String(message).split(/\n+/).map(x => x.trim()).filter(Boolean);
        for (let li = 0; li < ls.length && !hit; li++) {
          if (ls[li].length > 100) continue;
          for (const o of offers) { for (const op of o.options) { const w = nzS(op.name).slice(0, 10); if (w.length >= 5 && nzS(ls[li]).indexOf(w) >= 0) { hit = { offer: o, opt: op }; break; } } if (hit) break; }
          if (hit) stockRest = ls.filter((x, j) => j !== li).join('\n');
        }
      }
      if (hit && hit.opt.spent) { console.log('[stock] pick ' + JSON.stringify(t.slice(0, 40)) + ' — that line was already filled, not added again'); hit = null; }
      if (hit) {
        const op = hit.opt, q = hit.offer.need;
        let it = []; try { it = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        const ex = it.find(x => nzS(x.name) === nzS(op.name));
        if (ex) { ex.qty = (Number(ex.qty || ex.quantity) || 0) + q; ex.quantity = ex.qty; }
        else it.push({ label: op.name, name: op.name, qty: q, quantity: q, price: Number(op.price) || 0, size: op.size || '', url: op.url || '', product_id: op.product_id || '', upc: op.upc || '', establishmentId: op.establishmentId || '', category: op.category || '', qty_confirmed: true });
        state.lastLineItems = JSON.stringify(it); saveFlowState(); events.action('updated_basket');
        console.log('[stock] pick ' + JSON.stringify(t.slice(0, 40)) + ' -> added ' + q + 'x ' + op.name + ' (for ' + hit.offer.for + ')');
        // The other lines' options stay open with the same numbers (the picked line's are spent).
        if (ps.global && offers.length > 1) { state.pendingStock = Object.assign({}, ps, { offers: ps.offers.map(o => o === hit.offer || (o.for === hit.offer.for) ? Object.assign({}, o, { options: o.options.map(x => Object.assign({}, x, { spent: true })) }) : o), at: Date.now() }); saveFlowState(); }
        if (stockRest) {
          state.replyNote = (state.replyNote ? state.replyNote + '\n\n' : '') + 'Added ' + q + 'x ' + op.name + ' — ' + usd(Number(op.price) || 0) + ' ea' + (hit.offer.replaces ? ', in place of the ' + hit.offer.for : ', for the rest of the ' + hit.offer.for) + '.';
          state.codeDoneThisTurn = (state.codeDoneThisTurn || []).concat(['added ' + q + 'x ' + op.name + ' for the rest of the ' + hit.offer.for + ' (the ' + hit.offer.for + ' line stays as it is)']);
          saveFlowState();
          console.log('[stock] the rest of the message goes on: ' + JSON.stringify(stockRest.slice(0, 80)));
          message = stockRest; msgLower = message.toLowerCase().trim().replace(/\*/g, '').replace(/_/g, '');
        } else {
        const rSt = 'Added ' + q + 'x ' + op.name + ' — ' + usd(Number(op.price) || 0) + ' ea' + (hit.offer.replaces ? ', in place of the ' + hit.offer.for : ', for the rest of the ' + hit.offer.for) + '.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
        recordTurn(sessionKey, message, rSt, false);
        return res.json({ text: rSt, response: rSt });
        }
      } else console.log('[stock] offer lapsed — reply is not a pick: ' + JSON.stringify(t.slice(0, 60)));
    }
    // Answer to the add-item confirmation ("I found X — $1,099.99 a bottle. Want me to add it? If so,
    // how many bottles?"). A yes or a quantity adds it; anything else lets the offer lapse (logged)
    // and the message is handled normally.
    if (!editReaderDone && state.pendingAddOffer && state.pendingAddOffer.confirm && !state.orderStep && !state.proposalStep && !isInternalMsg) {
      const off = state.pendingAddOffer; state.pendingAddOffer = null; saveFlowState();
      const NW = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, 'a dozen': 12, dozen: 12 };
      const qm = msgLower.trim().replace(/[.!]+$/, '').match(/^(?:(?:yes|yeah|yep|sure|ok(?:ay)?|please)[,!\s]+)?(?:(?:add|get|give me|i'?ll take|make it|let'?s do|lets do)\s+)?(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|twelve|a dozen|dozen)(?:\s*x)?(?:\s+(?:bottles?|of (?:them|it|those)))?(?:\s+please)?$/);
      const yes = await modelDecides('add-offer', sessionKey, message, READ_YES, () => /^\s*(yes|yes please|yeah|yep|sure|ok|okay|please|do it|do that|add it|go ahead|absolutely|sounds good)\b/i.test(message));
      // An offer held from a search result whose product the LLM already put in the basket that turn: never added twice.
      let inBasketAlready = false;
      if (off.fromSearch) { try { const nzB = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); inBasketAlready = JSON.parse(state.lastLineItems || '[]').some(x => nzB(x.name) === nzB(off.name)); } catch (e) {} }
      if (inBasketAlready) console.log('[add-confirm] offer for ' + off.name + ' dropped — already in the basket (added on the search turn)');
      else if (qm || yes) {
        let q = qm ? (NW[qm[1]] || parseInt(qm[1])) : off.qty;
        // An offer phrased as a swap ("Shall I swap that in for the Bread & Butter?"): applyBasketSubstitute reads the line
        // from Rachel's question (swap-target.js) and keeps its quantity.
        const rrOff = await applyBasketSubstitute(sessionKey, email, '', off.name, off.price, off.size);
        const swapFrom = rrOff && rrOff.success !== false && rrOff.replaced ? { name: rrOff.replaced } : null;
        if (swapFrom && !qm) q = rrOff.qty || 1;
        // A count the pick already knows (the customer's own "12 Bottles - Nicolas Idiart Sancerre" line) is never asked
        // again (Nov 14, DC email: "[confirm-substitute] ... x12" then "How many bottles would you like?").
        if (!q && !qm && rrOff && rrOff.success !== false && rrOff.qty_known && rrOff.qty > 0) q = rrOff.qty;
        // Fees said with the yes ("Yes do that.. and also provide a free delivery") are kept and said — they were dropped.
        const feeSaidA = rrOff && rrOff.success !== false ? applyFeeCommands(state, message) : '';
        const feeLineA = feeSaidA ? '\n\nDone \u2014 ' + feeSaidA + ' on the proposal.' : '';
        // Rachel's offer said she would regenerate the proposal ("Want me to swap X out for Y and regenerate the proposal?"),
        // or the customer asks for it now: the PDF is made from the changed basket in this reply.
        const lastRA = String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '');
        const regenA = !!state.lastProposalUrl && (/\b(?:re-?generate|update|re-?send|send)\b[^?\n]{0,30}\b(?:proposal|pdf|quote)\b[^\n]*\?/i.test(lastRA) || (await modelDecides('add-offer', sessionKey, message, c => readsIntent(c, 'proposal'), () => /\b(?:proposal|pdf|quote)\b/i.test(message))));
        async function pdfLineA() {
          if (!regenA) return '';
          try {
            const itP = JSON.parse(state.lastLineItems || '[]');
            const url = await quotePdf(state, itP, String(state.savedClientName || '').trim(), state.savedEventDate || '', 0);
            console.log('[add-confirm] proposal regenerated after the change (' + itP.length + ' lines): ' + url);
            return '\n\nYour updated PDF proposal: ' + url;
          } catch (e) { console.log('[add-confirm] proposal regeneration FAILED (change kept, customer told): ' + e.message); return '\n\nI couldn\'t regenerate the PDF just now \u2014 reply "send the proposal" and I\'ll try again.'; }
        }
        const nzA = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const labelA = off.name + (off.size && nzA(off.name).indexOf(nzA(off.size)) < 0 ? ' — ' + off.size : '') + ' — ' + usd(off.price);
        // Never say "Added" for a line that isn't in the basket. Real (Oct 13, F-0036): the lookup failed,
        // the add was refused, and the reply still said "Added 1x The Macallan 18" — the basket showed only the prosecco.
        if (rrOff && rrOff.success === false) {
          state.pendingAddOffer = Object.assign({}, off, { qty: q || off.qty || 0 }); saveFlowState();
          console.log('[add-confirm] NOT added — ' + off.name + ' could not be added (' + (rrOff.error || 'unresolved') + '); offer kept for a retry');
          const rX = 'Sorry — I couldn\'t add ' + labelA + ' just now (the store didn\'t answer). Reply "yes" or the number of bottles and I\'ll try again.';
          return res.json({ text: rX, response: rX });
        }
        retirePendingFor(state, off.name);
        console.log('[add-confirm] accepted ' + JSON.stringify(message.slice(0, 40)) + ' -> ' + off.name + (q ? ' x' + q : ' (quantity to ask)') + (swapFrom ? ' — replacing ' + swapFrom.name : ''));
        if (swapFrom) {
          try { const it = JSON.parse(state.lastLineItems || '[]'); const row = it.find(x => nzA(x.name) === nzA(off.name)); if (row) { row.qty = q; row.quantity = q; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {}
          saveFlowState(); events.action('updated_basket');
          const pdfS = await pdfLineA(); saveFlowState();
          const rS = 'Got it \u2014 ' + q + 'x ' + labelA + ' in place of ' + swapFrom.name + '.' + basketAfterChange(state) + feeLineA + pdfS + '\n\n' + (pdfS ? 'Reply with any other changes, or say "place the order" when you\'re ready.' : 'Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?');
          return res.json({ text: rS, response: rS });
        }
        if (q > 0) {
          try { const it = JSON.parse(state.lastLineItems || '[]'); const row = it.find(x => nzA(x.name) === nzA(off.name)); if (row) { row.qty = q; row.quantity = q; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {}
          saveFlowState();
          const pdfQ = await pdfLineA(); saveFlowState();
          const rQ = 'Added ' + q + 'x ' + labelA + (q > 1 ? ' (' + usd(off.price * q) + ')' : '') + '.' + feeLineA + pdfQ + ' ' + (pdfQ ? '\n\nReply with any other changes, or say "place the order" when you\'re ready.' : 'Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?');
          return res.json({ text: rQ, response: rQ });
        }
        state.pendingQtyFor = off.name; saveFlowState();
        const rY = 'Added ' + labelA + '. How many bottles would you like?' + feeLineA;
        return res.json({ text: rY, response: rY });
      }
      if (!inBasketAlready) console.log('[add-confirm] offer for ' + off.name + ' lapsed — reply is not a yes or a quantity: ' + JSON.stringify(message.slice(0, 60)));
    }
    // "WHY N DRINKS PER PERSON?" — answered in code with the package's why sentence (package-facts.js, DC Oct 21: the
    // Voiceflow agent pastes why_drinks_statement verbatim and nothing else; never a "standard rate" or "sized to budget").
    if (state.eventFacts && !state.orderStep && !state.proposalStep && !isInternalMsg && (await modelDecides('why-drinks', sessionKey, message, c => c.asks.why_drinks, () => /\bwhy\b[^.?!\n]{0,80}\b(drinks?|servings?|so much|so many)\b/i.test(message)))) {
      let itW = []; try { itW = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      const efW = state.eventFacts, fW = itW.length ? require('./package-facts.js').packageFacts(itW, { guests: efW.guests, hours: efW.hours, drinksPerPerson: efW.dpp, targetDrinks: efW.target }) : {};
      const rW = fW.why_drinks_statement || efW.why;
      if (rW) { console.log('[package-facts] "why that many drinks" answered in code'); recordTurn(sessionKey, message, rW, false); return res.json({ text: rW, response: rW }); }
    }
    // BARTENDER / STAFF PRICE OR QUOTE (staff-quote.js, DC Oct 21): Rachel can't price staff. Fixed reply + ONE alert email
    // per conversation to bevvi-support + the customer (QA: logged, not sent). A drinks request in the same message is
    // still handled — the alert line leads that reply.
    if (!state.orderStep && !isInternalMsg) {
      const SQ = require('./staff-quote.js');
      let sq = SQ.staffQuoteAsk(message);
      { const trS = await readTurn(sessionKey, message);   // the model decides a staff price ask (rule 11); the pattern is the fallback
        if (trS && trS.asks.staff_price !== !!sq) { console.log('[staff-quote] the model read ' + (trS.asks.staff_price ? 'a staff price ask' : 'no staff price ask') + ' — the model decides'); sq = trS.asks.staff_price ? (sq || { word: /sommelier/i.test(message) ? 'sommelier' : /mixolog/i.test(message) ? 'mixologist' : 'bartender' }) : null; } }
      if (sq) {
        if (!state.staffAlertSent) {
          const ep = state.eventParams || {};
          let menu = ''; try { menu = JSON.parse(state.lastLineItems || '[]').map(x => x.qty + 'x ' + x.name).join('; ').slice(0, 400); } catch (e) {}
          const al = SQ.alertEmail(sq.word, { customerEmail: email || (context && context.user_email) || '', location: state.address || state.zip || '', guests: ep.guests, hours: ep.hours, date: state.savedEventDate || '', menu, message });
          state.staffAlertSent = Date.now(); saveFlowState();
          if (isQA) console.log('[staff-quote] QA — alert NOT sent: to ' + al.to.join(', ') + ' | ' + al.subject);
          else sendEmail(al.to, al.subject, al.body).then(() => console.log('[staff-quote] alert sent: to ' + al.to.join(', ') + ' | ' + al.subject)).catch(e => console.log('[staff-quote] alert email FAILED: ' + e.message));
        } else console.log('[staff-quote] alert already sent this conversation — reply only');
        const rS = SQ.reply(sq.word);
        const rest = String(message).replace(/[^.?!\n]*\b(bartend\w*|bar[- ]?tenders?|mixologists?|sommeliers?|bar[- ]?staff)\b[^.?!\n]*[.?!]?/ig, ' ').trim();
        const drinksAsk = await modelDecides('staff-quote', sessionKey, message, c => readsIntent(c, 'event_request', 'product_list', 'proposal', 'search', 'edit_basket', 'pick_option'), () => /\b(\d+\s*(?:guests|people|persons|ppl|attendees)|wine|beer|spirits|liquor|cocktails?|package|menu|quote|proposal|budget|\$\s*\d)\b/i.test(rest));
        if (!drinksAsk) { recordTurn(sessionKey, message, rS, false); return res.json({ text: rS, response: rS }); }
        state.replyLead = rS; saveFlowState();
        console.log('[staff-quote] the message also asks for drinks — handled as usual, the alert line leads the reply');
      }
    }
    let clsIntent = null, clsRef = '', clsSeen = null;   // clsSeen = the classifier's label even when not routed
    // clear stale classifier label: eventParams persists across turns (guests/budget for
    // rebuilds), so last turn's 'recommend' must not rewrite this turn's product query.
    if (state.eventParams && state.eventParams.classified_intent) { delete state.eventParams.classified_intent; delete state.eventParams.classified_ref; }
    // A pending "how many?" only owns QUANTITY-shaped replies (handled below); anything else is
    // classified. Real bug (Sep 28 QA): "Kendall Pinot" while a quantity was pending skipped
    // routing and the LLM claimed the Pinot was "already in your basket".
    const qtyShaped = /^\s*(\d{1,3}|one|two|three|four|five|six|a dozen)\s*(?:x|bottles?|cases?|packs?)?\s*\.?\s*$/i.test(message);
    // The LLM's own "How many bottles?" gets a code-owned answer too. Real bug (Sep 29 QA): after
    // "do you have Tito's 1.75 L?" (search result captured as the basket at qty 1), "3" went to the
    // LLM, which replied "adding 3 bottles" and made no tool call — the basket stayed at 1. Bind the
    // quantity to the one line the question is about, then the pendingQtyFor handler below sets it.
    if (qtyShaped && !state.pendingQtyFor && !state.pendingQtyChange && !state.orderStep && !state.proposalStep && !isInternalMsg) {
      const lastRq = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';
      // Only a BOTTLE question: "How many guests?" answered "30" must never become 30 bottles.
      const qtyQ = (lastRq.match(/[^?\n]*\bhow many\b[^?\n]*\?/gi) || []).pop() || '';
      if (/\bhow many\s+(?:bottles?|cases?|packs?|cans?|of (?:those|them|these|it)|would you like|do you (?:want|need))\b/i.test(qtyQ) && !/\b(guests?|people|persons|hours?|attendees)\b/i.test(qtyQ) && !/^\s*\d+[.)]\s/m.test(lastRq)) {
        let itq = []; try { itq = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        const nq = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const named = itq.filter(x => !x.qty_confirmed && nq(lastRq).indexOf(nq(String(x.name || '').replace(/\s*-\s*[\d.]+\s*(?:ml|l|oz)\s*$/i, '')).slice(0, 12)) >= 0);
        const line = named.length === 1 ? named[0] : itq.length === 1 && !itq[0].qty_confirmed ? itq[0] : null;
        if (line) { state.pendingQtyFor = line.name; saveFlowState(); console.log('[qty] answer to the LLM\'s "how many" bound to ' + JSON.stringify(line.name) + ' (' + (named.length === 1 ? 'named in the question' : 'only basket line') + ')'); }
        else console.log('[qty] "how many" answer not bound — ' + (itq.length ? named.length + ' unconfirmed lines named in the question, ' + itq.length + ' in the basket' : 'basket empty') + '; LLM handles it');
      }
    }
    // A pending "Change it to N, or add N more?" owns only a change/add answer (the same words the handler below reads); any
    // other message ("estimated price") is classified as usual and the question dropped (F-0332, Nov 28 nightly: the classifier
    // was skipped, the change dropped below and the model wrote its own estimate with no grand total).
    if (state.pendingQtyChange && !state.orderStep && !state.proposalStep && !isInternalMsg
        && !(await modelDecides('qty-change', sessionKey, message, c => READ_YES(c) || c.ops.some(o => ['add', 'add_new', 'set_qty', 'replace'].includes(o.op)) || readsIntent(c, 'answer'), () => /\b(add|more|extra|another|on top|plus|change|chnage|yes|yeah|yep|sure|ok|okay|make|set|update|replace|that)\b/.test(String(message || '').toLowerCase())))) {
      console.log('[qty-change] pending change for ' + state.pendingQtyChange.name + ' dropped — ' + JSON.stringify(String(message).slice(0, 60)) + ' is not a change/add answer — classified');
      state.pendingQtyChange = null; saveFlowState();
    }
    if (!state.orderStep && !state.proposalStep && !(state.pendingQtyFor && qtyShaped) && !state.pendingQtyChange && !isInternalMsg) {   // a pending change-vs-add answer is handled below (pendingQtyChange)
      try {
        const { classifyIntent, groundedRef } = require('./classify-intent.js');
        const lastR2 = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';
        let bsz2 = 0; try { bsz2 = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
        // The whole message is a product alias ("DOM", "vueve", "dom p"): it is a product search, in code — never a greeting
        // for the model to answer (Nov 20 QA: "DOM" -> "I'm here and ready to help!"). search-normalize.js aliasFor.
        const alM = SN.aliasFor(message);
        if (alM) console.log('[search-normalize] ' + JSON.stringify(message) + ' -> ' + JSON.stringify(alM.to) + ' (alias) — routed to add-item, classifier not called');
        const cr = alM ? { intent: 'add_item', ref: alM.to, qty: 0, confidence: 1, source: 'rule:alias' }
          : await classifyIntent(message, { lastKind: 'other', orderStep: null, basketSize: bsz2, lastQuestion: lastR2.slice(0, 160) });
        // Per-intent thresholds: the cost of a wrong route differs. show_basket is harmless
        // if wrong (0.65); place_order starts a multi-step flow (0.75); add_item changes
        // the basket (0.8).
        const THRESH = { place_order: 0.75, show_basket: 0.65, change_time: 0.75, change_instructions: 0.75, change_contact: 0.75, recommend: 0.65, add_item: 0.8 };
        // place_order with an EMPTY basket and named products is a build request, not a
        // checkout (real bug: "I'd like to order 3 bottles of Tito's…" at 0.78 jumped to
        // "What is your full name?" with nothing in the basket).
        const clsUsable = /^(llm|rule)/.test(cr.source);
        // A product ref must be words the customer wrote — never one the classifier copied from
        // Rachel's list ("Put it in the cart" -> ref "Kendall-Jackson ... Cabernet", added unasked).
        if (clsUsable && (cr.intent === 'add_item' || cr.intent === 'select_option') && cr.ref) {
          const g = groundedRef(cr.ref, message);
          if (!g) { console.log('[classify] ref ' + JSON.stringify(cr.ref) + ' is not in the message — dropped (no product named)'); cr.ref = ''; }
        }
        // A pick by NAME is resolved like an add: the add_item handler checks Rachel's recent
        // option lists first (matchListedByName), then the catalog. Real bug (Sep 28 QA): the same
        // "Kendall Pinot" was labeled add_item once and select_option once; select_option was not
        // routed, the pick-list gate saw no list (it was two replies back) and the LLM improvised.
        // Numbered/grouped picks ("2", "Pinot Noir 2") stay with the pick-list/multi-pick resolvers.
        // The MESSAGE must be one pick too: the classifier sometimes names one product for a
        // several-pick message (Sep 29 smoke: "Sauvignon Blanc 1, Pinot Noir 1, rosé 1" -> ref
        // "Justin Sauvignon Blanc"; add_item took the turn and the other two picks were lost).
        const selParts = require('./multipick.js').splitSelection(message);
        if (clsUsable && cr.intent === 'select_option' && cr.ref && (selParts.length >= 2 || /\?/.test(message))) {
          console.log('[classify] select_option by name ' + JSON.stringify(cr.ref) + ' NOT routed to add_item — message has ' + (selParts.length >= 2 ? selParts.length + ' parts' : 'a question') + ' (multi-pick resolver / LLM)');
        } else if (clsUsable && cr.intent === 'select_option' && cr.ref && !/\d/.test(cr.ref) && !/[,;&]/.test(cr.ref)) {
          console.log('[classify] select_option by name ' + JSON.stringify(cr.ref) + ' -> add_item (resolved against the listed options)');
          cr.intent = 'add_item';
        }
        if (clsUsable && cr.intent === 'place_order' && bsz2 === 0 && (cr.ref || /\b\d+\s*(bottles?|cases?|x)\b/i.test(message))) {
          console.log('[classify] place_order with empty basket + products -> treated as build, not checkout');
          cr.intent = 'custom_list';
        }
        if (clsUsable) clsSeen = { intent: cr.intent, confidence: cr.confidence };
        if (!(clsUsable && THRESH[cr.intent] !== undefined && cr.confidence >= THRESH[cr.intent])) {
          if (clsUsable && THRESH[cr.intent] !== undefined) events.note({ low_conf_intent: cr.intent, intent_conf: Math.round(cr.confidence * 100) / 100 });
          console.log('[classify->no-route] ' + cr.intent + ' ' + cr.confidence.toFixed(2) + ' [' + cr.source + '] — ' + (!clsUsable ? 'classifier failed' : THRESH[cr.intent] === undefined ? 'not a routed intent' : 'below threshold ' + THRESH[cr.intent]) + ' | ' + JSON.stringify(message).slice(0, 60));
        }
        if (clsUsable && THRESH[cr.intent] !== undefined && cr.confidence >= THRESH[cr.intent]) {
          clsIntent = cr.intent; clsRef = cr.ref || ''; var clsQty = cr.qty || 0;
          events.note({ intent: clsIntent, intent_conf: Math.round(cr.confidence * 100) / 100 });
          console.log('[classify->route]', clsIntent, cr.confidence.toFixed(2), '[' + cr.source + ']', (clsRef ? 'ref=' + JSON.stringify(clsRef) : ''), '|', JSON.stringify(message).slice(0, 60));
          // Hand the label to rachel.js's executeTool via eventParams (already threaded
          // through; context is not) so the recommendation rewrite fires on it.
          state.eventParams = Object.assign({}, state.eventParams || {}, { classified_intent: clsIntent, classified_ref: clsRef });
        }
      } catch (e) { console.log('[classify->no-route] error:', e.message); }
    }
    // A message that is only a product list is built from that list (order-wording.js listItems -> callRachel's in-code
    // build), whatever the classifier said. Oct 28 staging: "Rebuild it with only: A x2, B x1. ... Show me the basket and
    // total first." was routed show_basket (0.72) and the old basket was shown, unchanged.
    // A plain proposal ask is the proposal flow's, never show_basket (Nov 25 staging: "create the proposal" -> show_basket 0.72,
    // the basket came back and no PDF)
    if (clsIntent === 'show_basket' && (await MF.flag('proposal ask', message, 'proposal_request', () => /\b(?:generate|create|make|send|build|prepare|draft|redo|regenerate)\b[^.?!\n]{0,24}?\b(?:proposal|porposal|propsal|pdf|quote)\b|^\W*(?:the\s+|a\s+)?(?:proposal|pdf)(?:\s+please)?\W*$/i.test(message) && !/\b(?:show|see|view|list|what'?s in)\b|\b(?:no|not|don'?t)\b[^.?!\n]{0,15}\b(?:proposal|pdf)\b/i.test(message), { qa: isQA }))) { console.log('[classify] show_basket NOT routed — a proposal request'); clsIntent = null; clsRef = ''; }
    {
      const trL = await readTurn(sessionKey, message);
      const isList = trL ? readsIntent(trL, 'product_list') : !!OW.listItems(message, { emptyBasket: cartEmpty(state) });
      if (clsIntent && isList) { console.log('[classify] ' + clsIntent + ' NOT routed — ' + (trL ? 'the model read a product list' : 'the message is a product list (patterns, no reading)') + ' (built from the list)'); clsIntent = null; clsRef = ''; }
      // The classifier's route must agree with the model's reading (rule 11): a route the reading contradicts is not taken.
      const CLS_NEEDS = { place_order: ['place_order', 'confirm_yes'], add_item: ['edit_basket', 'pick_option', 'answer'], show_basket: ['question', 'other', 'chit_chat'], recommend: ['search', 'question'], change_time: ['order_details'], change_contact: ['order_details'], change_instructions: ['order_details'] };
      const clsAgrees = !trL || !CLS_NEEDS[clsIntent] || readsIntent(trL, ...CLS_NEEDS[clsIntent]) || (clsIntent === 'add_item' && (trL.ops.some(o => o.op === 'add_new' || o.op === 'add') || (readsIntent(trL, 'search') && !trL.ops.length)));
      if (clsIntent && !clsAgrees) { console.log('[classify] ' + clsIntent + ' NOT routed — the model read ' + trL.intents.join('+')); clsIntent = null; clsRef = ''; }
    }
    // Not a checkout (order-wording.js, Oct 27 connector): a negated order phrase, or a message carrying its own item list.
    const orderNegated = OW.orderNegated(message);
    const ownListN = OW.ownListCount(message);
    // THE MODEL DECIDES whether this is a checkout (rule 11, turn reader): place_order, not a product list (built first) and not a
    // negation (the model reads "do not place the order yet" as no checkout). The phrase list / regex / negation / list count are
    // the fallback with no reading.
    const trOrder = await readTurn(sessionKey, message);
    const orderPhraseP = clsIntent === 'place_order' || orderIntentRe.test(message) || orderTriggers.some(t => msgLower.includes(t));
    let orderPhrase = orderPhraseP, hasOrderIntent;
    if (trOrder) {
      orderPhrase = readsIntent(trOrder, 'place_order');
      hasOrderIntent = orderPhrase && !readsIntent(trOrder, 'product_list');
      const patt = orderPhraseP && !orderNegated && ownListN < 2;
      if (hasOrderIntent !== patt) console.log('[order] the model read ' + (hasOrderIntent ? 'a checkout' : 'no checkout') + ' (' + trOrder.intents.join('+') + '), the patterns ' + (patt ? 'a checkout' : 'none') + ' — the model decides | ' + JSON.stringify(message).slice(0, 70));
      if (isDirectOrderRequest && !hasOrderIntent) { console.log('[order] direct-order wording NOT a checkout — the model read ' + trOrder.intents.join('+')); isDirectOrderRequest = false; }
      if (orderPhraseP && !hasOrderIntent) console.log('[order] order wording NOT a checkout — the model read ' + trOrder.intents.join('+') + ' | ' + JSON.stringify(message).slice(0, 70));
    } else {
      if (orderPhrase && (orderNegated || ownListN >= 2)) console.log('[order] order wording NOT a checkout — ' + (orderNegated ? 'negated ("do not place...")' : 'the message carries its own ' + ownListN + '-item list (built first)') + ' | ' + JSON.stringify(message).slice(0, 70));
      hasOrderIntent = orderPhrase && !orderNegated && ownListN < 2;
      if (orderPhraseP || isDirectOrderRequest) console.log('[order] no model reading — the order patterns decide');
    }
    // "place the order" right after Rachel showed the order summary and asked "Shall I go ahead and place this order?" IS the yes
    // (Dec 4, DC on Slack: two "place the order" in a row each re-showed the same summary; only a bare "yes" placed it).
    // The MODEL decides at the order summary (rule 11): with a reading, order wording there goes to the confirm step untouched and
    // turn-reader atConfirm decides; the pattern below is only the fallback.
    const atSummaryM = hasOrderIntent && state.orderStep === 'confirm' && !state.proposalStep && /\bplace this order\?|\bShall I (?:go ahead and )?place\b/i.test(String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''));
    const decSummaryM = atSummaryM ? (await turnReading(sessionKey, message).then(c => (c ? require('./turn-reader.js').atConfirm(c) : null)).catch(() => null)) : null;
    if (decSummaryM) {
      console.log('[order] order wording at the order summary — the model decides there (' + decSummaryM + ')');
    } else if (hasOrderIntent && state.orderStep === 'confirm' && !state.proposalStep && /^\W*(?:(?:ok(?:ay)?|yes|yeah|yep|sure|great|perfect|please|pls|now|go ahead(?: and)?|just|ya)[\s,!.]+)*(?:please\s+)?(?:place|submit|confirm|finali[sz]e|complete|send|put (?:in|through))\s+(?:the|this|my|that|it|our)?\s*(?:order)?(?:\s+(?:now|please|pls|then))*\W*$/i.test(message)
      && /\bplace this order\?|\bShall I (?:go ahead and )?place\b/i.test(String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''))) {
      console.log('[order] "' + message.slice(0, 40) + '" at the order summary = yes, place it');
      message = 'yes'; msgLower = 'yes'; codeMessage(sessionKey, message, ['confirm_yes', 'place_order']);
    } else if ((hasOrderIntent || (isDirectOrderRequest && !orderNegated && ownListN < 2)) && state.orderStep && state.orderStep !== 'placing' && !state.proposalStep) {
      // An explicit order request always restarts the flow. Real bug: a crash mid-entry
      // left orderStep='confirm' on disk; the next 'place the order' didn't trigger and
      // fell into the stale confirm handler ('$0.00 estimated'). Same guard proposals have.
      console.log('[order] explicit re-request while orderStep=' + state.orderStep + ' — resetting stale flow (details preserved)');
      { const od0 = state.orderData || {};
        if (od0.name || od0.phone) state.savedCustomer = { name: od0.name || (state.savedCustomer || {}).name || '', phone: od0.phone || (state.savedCustomer || {}).phone || '', email: od0.email || (state.savedCustomer || {}).email || '' };
        if (od0.delivery_datetime_iso) { state.savedDeliveryIso = od0.delivery_datetime_iso; state.savedDeliveryWindow = od0.delivery_window_display || od0.delivery_datetime; state.savedDeliveryLabel = od0.delivery_date_label || ''; }
        if (od0.delivery_instructions) state.savedInstructions = od0.delivery_instructions; }
      state.orderStep = null; state.orderData = null; saveFlowState();
    }
    // Checkout starts: link any basket line with no catalog product NOW (line-resolve.js, exact matches only).
    // The delivery-time check reads the store from the lines, so an unlinked basket couldn't even confirm a
    // delivery window (Sep 29 QA: "I couldn't confirm a delivery window" on a hand-built basket). Unmatched
    // lines are asked about before any checkout question.
    if ((hasOrderIntent || (isDirectOrderRequest && !orderNegated && ownListN < 2)) && !state.orderStep && !state.proposalStep && state.zip) {
      let itemsE = []; try { itemsE = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      if (itemsE.some(LR.needsLink)) {
        const rr = await LR.resolveLines(itemsE, (n, c) => catalogSearch(state.zip, n, c));
        if (rr.linked.length) { state.lastLineItems = JSON.stringify(rr.items); saveFlowState(); }
        if (rr.unresolved.length) {
          console.log('[order] checkout held — ' + rr.unresolved.length + ' line(s) not linked to the catalog, customer asked: ' + JSON.stringify(rr.unresolved.map(u => u.name)));
          const tE = 'Before I start the order I need you to confirm ' + (rr.unresolved.length === 1 ? 'one item' : rr.unresolved.length + ' items') + " I can't match exactly in this store's catalog:\n" +
            rr.unresolved.map(u => '• ' + u.name + ' — ' + u.reason + (u.options.length ? '. Closest: ' + u.options.join('; ') : '')).join('\n') +
            '\n\nWhich product should I use for ' + (rr.unresolved.length === 1 ? 'it' : 'each') + ' — or should I remove ' + (rr.unresolved.length === 1 ? 'it' : 'them') + '?';   // a real question: no CTA appended after it
          return res.json({ text: tE, response: tE });
        }
      }
    }
    if (clsIntent === 'show_basket') {
      events.action('showed_basket');
      // "what's the per person cost now" routed here: the basket reply also gives the per-person figure, from its own grand
      // total (Nov 10, DC on Claude Code: the basket came back and the per-person question was never answered).
      if (await modelDecides('per-person', sessionKey, message, c => c.asks.per_person_cost, () => /\bper[- ]?(?:person|peson|preson|guest|head)\b|\beach (?:person|guest)\b|\ba (?:person|head)\b/i.test(message))) {
        const gPP = parseInt((state.eventParams || {}).guests || (state.eventFacts || {}).guests, 10);
        const _jPP = res.json.bind(res);
        res.json = (payload) => {
          try {
            const t = payload && typeof payload.text === 'string' ? payload.text : '';
            const gm = t.match(/(?:Estimated )?grand total:?[*_]*\s*\$([\d,]+\.\d{2})/i);
            if (gm && gPP > 0 && !/\bper[- ]?(?:person|guest)\b/i.test(t)) {
              const pp = parseFloat(gm[1].replace(/,/g, '')) / gPP;
              const ln = 'Per person (' + gPP + ' guests): $' + pp.toFixed(2);
              payload.text = t.replace(gm[0], gm[0] + '\n' + ln); if (typeof payload.response === 'string') payload.response = payload.text;
              console.log('[per-person] answered with the basket: ' + ln);
            } else if (!(gPP > 0)) console.log('[per-person] asked, no guest count known — basket shown without it');
          } catch (e) {}
          return _jPP(payload);
        };
      }
      try {
        const items = JSON.parse(state.lastLineItems || '[]');
        // single-product estimate: if the previous reply was a lookup of ONE product that
        // isn't in the basket, 'estimated price' means THAT product (real confusion:
        // 'price of a Duckhorn cab' -> 'estimated price' -> got the basket total instead).
        {
          const lastR = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';
          const one = lastR.replace(/\*/g, '').match(/^\s*([^\n]+?)\s+—\s+([^\n—$]*?)\s*—\s*\$([\d,.]+)\s*$/m);
          const nk = x => String(x||'').toLowerCase().replace(/[^a-z0-9]/g,'');
          const isList = /^\s*1[\.\)]\s/m.test(lastR);
          // Never when the customer names the basket: "show my basket" after Rachel quoted one
          // product got that product's estimate plus 'say "show my basket"' (Sep 29 QA).
          const asksBasket = await modelDecides('show-basket', sessionKey, message, c => c.asks.basket, () => /\b(basket|cart|my order|order so far)\b/i.test(message));
          if (one && !isList && !asksBasket && !items.some(it => nk(it.name).indexOf(nk(one[1]).slice(0, 12)) >= 0)) {
            const pp = parseFloat(one[3].replace(/,/g, '')) || 0;
            const E1 = estimateFor(state, pp), tax1 = E1.tax, svc1 = E1.svc, tip1 = E1.tip, tipL1 = E1.tipL, del1 = E1.del, g1 = E1.grand;
            const r1 = 'Estimated all-in for 1x ' + one[1].trim() + (one[2] ? ' — ' + one[2].trim() : '') + ':\n\n' +
              'Product: $' + pp.toFixed(2) + '\n' + E1.taxL + ': $' + tax1.toFixed(2) + '\n' + E1.svcL + ': $' + svc1.toFixed(2) +
              '\n' + tipL1 + ': $' + tip1.toFixed(2) + '\nEstimated delivery: $' + del1.toFixed(2) + '\n*Estimated total: $' + g1.toFixed(2) + '*' +
              '\n\nEstimates — actual totals may vary.' +
              (items.length ? '\n\n(Your basket has ' + items.length + ' other item' + (items.length === 1 ? '' : 's') + ' — say "show my basket" for that total.)' : '') +
              '\n\nWant me to add it to your order?';
            state.pendingAddOffer = { name: one[1].trim(), size: (one[2] || '').trim(), price: pp }; saveFlowState();
            return res.json({ text: r1, response: r1 });
          }
        }
        if (items.length) {
          const lines = items.map(li => (li.qty || li.quantity || 1) + 'x ' + li.name + ' — $' + (parseFloat(li.price) || 0).toFixed(2) + ' ea = $' + ((li.qty || li.quantity || 1) * (parseFloat(li.price) || 0)).toFixed(2));
          const tot = items.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
          // Full estimate, same math as the order summary. Real regression: 'estimated
          // price' routed here (show_basket 0.90) and got only the product total — no tax,
          // service, tip, or delivery.
          const E = estimateFor(state, Math.round(tot * 100) / 100), tax = E.tax, svc = E.svc, tip = E.tip, tipL = E.tipL, del = E.del, grand = E.grand;
          const reply = 'Here\'s your current basket:\n\n' + lines.join('\n') +
            '\n\nProduct total: $' + tot.toFixed(2) +
            '\n' + E.taxL + ': $' + tax.toFixed(2) +
            '\n' + E.svcL + ': $' + svc.toFixed(2) +
            '\n' + tipL + ': $' + tip.toFixed(2) +
            '\nEstimated delivery: $' + del.toFixed(2) +
            '\n*Estimated grand total: $' + grand.toFixed(2) + '*' +
            '\n\nEstimates — actual totals may vary.\n\nWould you like to place the order, generate a PDF proposal, or make any changes?';
          return res.json({ text: reply, response: reply });
        }
        // An empty cart is said plainly, in code. Real (Oct 5, staging): after "start a new order" the LLM said the
        // items "may not have saved properly" and listed the old order from the conversation.
        if (state.lastLineItems === '[]') {
          console.log('[show-basket] cart is empty');
          const rE = 'Your cart is empty right now — what are you looking for?';
          return res.json({ text: rE, response: rE });
        }
      } catch (e) {}
    }
    // ADD_ITEM (deterministic). Real gap: 'I want to add a Macallan 18' -> the LLM found
    // exactly one match and asked 'Would you like to add this?' — the customer had
    // already said add, moved on, and the basket never got it. One match -> add now
    // (qty from the message, else ask); several -> numbered list (the pick-list handler
    // resolves it); none -> say so.
    // A multi-item list is not an add. Real bug: a five-line shopping list was labeled
    // add_item with the WHOLE list as ref; one search returned six vodkas, presented as
    // "options for vodka x3, St-Germain x1, ..." — the customer rightly asked why she was
    // being asked item by item. Two or more quantity tokens or lines -> custom_list path.
    const qtyTokens = (message.match(/\b\d+\s*(?:x\b|bottles?|cases?|packs?|btls?)\b|\b\d+x\b/gi) || []).length;
    const listLines = message.split(/\n/).map(l => l.trim()).filter(Boolean).length;
    // Bare quantities count too, one per comma/"and" part: "5 Bacardi ... 750ml and 4 Patron Silver
    // 750ml" (Sep 29 QA) was added as the Bacardi alone — the Patron was silently dropped.
    const qtyParts = message.split(/\s*(?:,|;|\band\b|\bplus\b|&)\s*/i)
      .filter(pt => /^(?:(?:i\s+)?(?:need|want|add|get|order|take|have|also|plus)\s+)*\d{1,3}\s+(?!(?:ml|l|oz|year|yr|years)\b)[a-z]/i.test(pt.trim())).length;
    const isMultiItem = qtyTokens >= 2 || listLines >= 2 || qtyParts >= 2;
    // Several names in one ref ('Decoy, Louis Jadot, Wolffer') are picks, not one product —
    // real bug: searched as one string, 0 matches, "couldn't find" after Rachel had just
    // listed all three. Defer to the multi-pick resolver / LLM.
    // The take-out clause is not part of the product ("Tito's 750ml instead of the Grey Goose" -> search "Tito's 750ml");
    // add-replace.js reads the full message for the line to replace (Nov 20).
    if (clsIntent === 'add_item' && clsRef) { const sr = AR.searchRef(clsRef); if (sr.cut && sr.ref) { console.log('[add-item] search text cut to ' + JSON.stringify(sr.ref) + ' (named line clause removed: ' + sr.form + ') from ' + JSON.stringify(clsRef)); clsRef = sr.ref; } }
    const multiName = clsRef && clsRef.split(/\s*(?:,|;|\band\b|\bplus\b|&)\s*/i).filter(x => x.trim().length > 1).length >= 2;
    // A count-less second item: "Add 3 Tito's 750ml and a case of Stella" (one number) -> ref "Tito's 750ml"; added 1
    // Tito's and dropped the Stella silently (Oct 9, staging). classify-intent.js namesAnotherItem.
    const anotherItem = clsIntent === 'add_item' && clsRef ? require('./classify-intent.js').namesAnotherItem(message, clsRef) : '';
    // The model reads how many products the message names (fact reader adds), not the "&" / "and" in a name: "add the 2 bottles of
    // Bread & Butter Pinot Grigio" was two names to multiName, the turn went to the LLM and it SWAPPED a line instead of adding 2
    // (Dec 4 smoke, slack-list-picks-dec4, ~half the runs; found by the turn reader shadow). One add read = one product.
    let oneAddRead = null;
    // THE MODEL DECIDES (rule 11, turn reader): ONE named product = add-item (its name is the search, its count the qty, its
    // "replaces" the add-vs-replace decision); 2+ products / a list / other changes = the model's turn. The count / name /
    // "another item" patterns below are the fallback with no reading.
    const trAdd = clsIntent === 'add_item' ? await readTurn(sessionKey, message) : null;
    let addIntentM = null;
    // The add-vs-replace decision: the model's; the patterns' only with no reading or a swap whose line the model left unclear.
    // Where both agree the patterns' intent (and its log wording) is used.
    const addIntentFor = (items) => {
      const p = AR.intentFor(message, items, basketLineFor);
      if (!addIntentM || addIntentM.kind === 'unclear') return p;
      const same = p.kind === addIntentM.kind && (p.kind !== 'replace_named' || String(p.line) === String(addIntentM.line));
      const sameNew = p.kind === 'replace_by_type' && addIntentM.kind === 'replace_named';   // the patterns' by-type pick decides the same line below
      if (same) return p;
      if (sameNew) { const ap = AR.applyIntent(p, { name: clsRef }, items); if (ap.action === 'replace' && ap.line && String(ap.line.name || ap.line.label) === String(addIntentM.line)) return p; }
      console.log('[add-item] add vs replace: the model read ' + AR.intentLabel(addIntentM) + ', the patterns ' + AR.intentLabel(p) + ' — the model decides');
      return addIntentM;
    };
    let packNamedAdd = false;
    if (trAdd) {
      const addsM = trAdd.ops.filter(o => o.op === 'add_new'), othersM = trAdd.ops.filter(o => o.op !== 'add_new' && o.op !== 'remove');
      const removesM = trAdd.ops.filter(o => o.op === 'remove');
      // A product named WITH a pack size ("2 x Stella ... 24 x 12 oz Cans") on an empty cart goes to the list builder: it covers
      // a pack the store doesn't carry with more of a smaller one (size cover, Dec 3). The pack size is mechanical parsing.
      const packNamed = addsM.length === 1 && cartEmpty(state) && /\b\d+\s*[x×]\s*\d+(?:\.\d+)?\s*(?:oz|ml)\b|\b\d+[- ]?pack\b/i.test(String(addsM[0].name || message));
      packNamedAdd = packNamed;
      if (packNamed) console.log('[add-item] one product with a pack size on an empty cart — the list builder sizes it (pack cover): ' + JSON.stringify(String(addsM[0].name || '').slice(0, 80)));
      if (!packNamed && addsM.length === 1 && !othersM.length && removesM.length <= 1 && !readsIntent(trAdd, 'product_list', 'event_request', 'new_order')) {
        let itM = []; try { itM = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
        const a = addsM[0];
        if (removesM.length && !(a.replaces > 0)) a.replaces = removesM[0].line;   // "remove X and add Y" = Y in X's place
        addIntentM = require('./turn-reader.js').addIntent(trAdd, itM);
        const nmM = String(a.name || '').trim();
        if (nmM && nmM.toLowerCase() !== String(clsRef || '').toLowerCase()) { console.log('[add-item] the model read the product ' + JSON.stringify(nmM) + ' (classifier ref ' + JSON.stringify(clsRef) + ') — searched'); clsRef = nmM; }
        if (a.qty > 0 && a.qty <= 2000 && new RegExp('\\b' + a.qty + '\\b').test(message) && a.qty !== clsQty) { console.log('[add-item] the model read the count ' + a.qty + ' (classifier ' + (clsQty || 0) + ')'); clsQty = a.qty; }
        oneAddRead = { product: nmM, qty: a.qty };
        console.log('[add-item] the model read ONE product to add: ' + JSON.stringify(nmM) + (a.qty ? ' x' + a.qty : '') + ' — ' + (addIntentM ? AR.intentLabel(addIntentM) + ' (' + addIntentM.reason + ')' : 'new line'));
      } else if (!addsM.length && othersM.length === 1 && (othersM[0].op === 'add' || othersM[0].op === 'replace') && othersM[0].product > 0 && !removesM.length && !readsIntent(trAdd, 'product_list', 'event_request', 'new_order')) {
        // ONE pick of a product Rachel listed, named by (part of) its name: the classifier's ref was resolved against the listed options
        const pk = othersM[0];
        if (pk.qty > 0 && pk.qty <= 2000 && new RegExp('\\b' + pk.qty + '\\b').test(message) && pk.qty !== clsQty) { console.log('[add-item] the model read the count ' + pk.qty + ' (classifier ' + (clsQty || 0) + ')'); clsQty = pk.qty; }
        oneAddRead = { product: clsRef, qty: clsQty || 0 };
        console.log('[add-item] the model read ONE pick of listed product P' + pk.product + (pk.op === 'replace' ? ' replacing L' + pk.line : '') + ' — add-item takes it');
      } else if (addsM.length || othersM.length || removesM.length || readsIntent(trAdd, 'product_list', 'event_request', 'new_order')) {
        console.log('[add-item] NOT routed — the model read ' + trAdd.intents.join('+') + ' with ' + addsM.length + ' product(s) to add and ' + (othersM.length + removesM.length) + ' other change(s) — the model handles the message');
        clsIntent = null;
      } else {
        oneAddRead = { product: clsRef, qty: clsQty || 0 };   // one product asked for / looked up (the model read ' + search, no change): the classifier's ref is searched
        console.log('[add-item] the model read ' + trAdd.intents.join('+') + ' for one product — the add-item search shows it / its options');
      }
    }
    if (clsIntent === 'add_item' && !trAdd && !isMultiItem && (multiName || anotherItem)) {
      try { const fA = await FR.factsFor(message, { qa: isQA }), adA = (fA && Array.isArray(fA.adds)) ? fA.adds : null;
        if (adA && adA.length === 1) { oneAddRead = adA[0]; console.log('[add-item] the model read ONE product (' + JSON.stringify(adA[0].product) + ') — not deferred for ' + (multiName ? 'the "&"/"and" in the name' : 'another item ' + JSON.stringify(anotherItem)));
          FR.gap('add_item_count', 'disagree', { products: multiName ? 'several names' : 'another item: ' + anotherItem }, { products: 1, product: adA[0].product }, frCtx); } } catch (e) {}
    }
    if (clsIntent === 'add_item' && (packNamedAdd || (!trAdd && (isMultiItem || ((multiName || anotherItem) && !oneAddRead))))) { console.log('[add-item] multi-item/multi-name — deferring' + (anotherItem ? ' (names another item: ' + JSON.stringify(anotherItem) + ')' : '')); clsIntent = null; }
    // A bare CATEGORY ("Add beers as well", "add some wine", "add seltzers") is not one product to look up: the model adds it
    // (sized for the event when there is one). Dec 3, DC's email (Foodie For All, 10012): "I dont see any beers. Add beers as
    // well" -> add-item searched "beers" (0 rows) -> "I couldn't find beers at the store" while the store has dozens.
    if (clsIntent === 'add_item' && clsRef && /^\s*(?:(?:some|more|a\s+few|few|any|a|the|other|real|proper|regular|cold)\s+)*(?:(?:red|white|ros[eé]|sparkling|light|craft|domestic|imported)\s+)?(?:beers?|wines?|hard\s+seltzers?|seltzers?|spirits?|liquors?|booze|alcohol|drinks?|cocktails?|mixers?|lagers?|ipas?|ales?|bubbl(?:y|es))\s*(?:as\s+well|too|also)?\s*[.!?]*\s*$/i.test(clsRef)) {
      console.log('[add-item] ref ' + JSON.stringify(clsRef) + ' is a category, not a product — deferring to the model'); clsIntent = null;
    }
    if (clsIntent === 'add_item' && clsRef && !state.orderStep && !state.proposalStep) {
      // The count the customer gave ("add the 2 bottles of J. Lohr ...") — the classifier read none, the fact reader did (Dec 4,
      // DC on Slack: added 1, the reply said nothing of the 2).
      if (!(clsQty > 1)) { try { const adF = (((await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {}).adds) || [];
        if (adF.length === 1 && Number(adF[0].qty) > 1 && Number(adF[0].qty) <= 500 && new RegExp('\\b' + Number(adF[0].qty) + '\\b').test(message) && !/\b(?:case|cases|pack|packs)\b/i.test(String(adF[0].unit || ''))) { clsQty = Number(adF[0].qty); console.log('[add-item] count ' + clsQty + ' from the fact reader'); } } catch (e) {} }
      try {
        // A name from Rachel's own recent option list is that product — never re-searched
        // (multipick.js matchListedByName). Several listed fits -> ask among THOSE only.
        const listedM = require('./multipick.js').matchListedByName(require('./classify-intent.js').groundedRef(clsRef, message) || clsRef, (lastRepliesBySession[sessionKey] || []).slice(-3), message);
        const listed = listedM && listedM.matches.length ? listedM.matches.map(o => ({ name: o.name, price: o.price, salePrice: o.price, sizeStr: o.size })) : null;
        if (listedM) console.log('[add-item] listed-name ' + JSON.stringify(clsRef) + ': ' + listedM.matches.length + ' of ' + listedM.listSize + ' listed options fit' + (listed ? ' -> ' + JSON.stringify(listed.map(p => p.name)) : ' — searching the catalog'));
        let prods = listed, stockQ = null, namedNotFound = false;
        if (!prods) {
          const rr = await fetch(STAGING.SA_URL, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'product_query', arguments: { queries: [{ name: clsRef.replace(/[()]/g, ' ').replace(/\b(?:the\s+)?(?:regular|normal|plain|standard|usual)\b/gi, ' ').replace(/\s+/g, ' ').trim(), limit: 8, quantity: clsQty > 1 ? clsQty : undefined }], zip: state.zip || '', email: email } } })
          });
          const rt = await rr.text(); const rl = rt.split('\n').find(l => l.startsWith('data:'));
          const rd = rl ? JSON.parse(rl.replace('data:', '').trim()) : null;
          const rres = rd ? JSON.parse(rd.result.content[0].text) : null;
          prods = (rres && rres.results && rres.results[0] && rres.results[0].products) || [];
          stockQ = (rres && rres.results && rres.results[0] && rres.results[0].stock) || null;   // stock.js: the named product is short
          namedNotFound = !prods.length && !!(rres && rres.results && rres.results[0] && rres.results[0].found === false);
        }
        // Relevance on DESCRIPTIVE requests. Real case: 'Red Wine (French Burgundy) 750ml'
        // matched the generic words and returned Chiantis and Merlots, presented as if they
        // fit. Keep only products whose names carry the request's distinctive terms (with
        // synonyms: Burgundy<->Bourgogne); if none do, say so and show the closest.
        const WINE_SYN = { burgundy: ['bourgogne','burgundy'], bourgogne: ['bourgogne','burgundy'], bordeaux: ['bordeaux','medoc','pauillac','margaux','st julien','saint julien','pomerol','st emilion','saint emilion'], chianti: ['chianti'], rioja: ['rioja'], champagne: ['champagne'], prosecco: ['prosecco'], cava: ['cava'], sancerre: ['sancerre'], chablis: ['chablis'], barolo: ['barolo'], brunello: ['brunello'], napa: ['napa'], sonoma: ['sonoma'], provence: ['provence'], tuscan: ['tuscan','toscana'], rhone: ['rhone','rhône','cotes du rhone'], malbec: ['malbec'], pinot: ['pinot'], cabernet: ['cabernet'], chardonnay: ['chardonnay'], sauvignon: ['sauvignon'], riesling: ['riesling'], syrah: ['syrah','shiraz'], zinfandel: ['zinfandel'], merlot: ['merlot'], tempranillo: ['tempranillo'], sangiovese: ['sangiovese'], nebbiolo: ['nebbiolo'] };
        const GENERIC = new Set(['red','white','rose','rosé','wine','wines','bottle','bottles','ml','l','oz','x','french','italian','spanish','californian','american','dry','sweet','sparkling','still','of','the','a','an','nice','good','some','case','pack']);
        const cleanRef = clsRef.replace(/[()]/g, ' ').toLowerCase();
        const distinct = cleanRef.split(/[^a-zà-ÿ]+/).filter(w => w.length > 2 && !GENERIC.has(w) && !/^\d+$/.test(w));
        const regionTerms = distinct.filter(w => WINE_SYN[w]);
        if (regionTerms.length && !listed) {
          const syns = [].concat(...regionTerms.map(w => WINE_SYN[w]));
          const nzr = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          // Search the synonyms themselves: 'french burgundy' matched 'I Love French' and
          // champagnes while the Louis Jadot BOURGOGNE never came back. Query each synonym
          // and merge before filtering.
          try {
            const seen = new Set(prods.map(pr => pr.product_id || pr.id || pr.name));
            const rrS = await fetch(STAGING.SA_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'product_query', arguments: { queries: syns.slice(0, 3).map(sy => ({ name: sy, limit: 6 })), zip: state.zip || '', email: email } } }) });
            const rtS = await rrS.text(); const rlS = rtS.split('\n').find(l => l.startsWith('data:'));
            const rdS = rlS ? JSON.parse(rlS.replace('data:', '').trim()) : null;
            const rresS = rdS ? JSON.parse(rdS.result.content[0].text) : null;
            for (const q of ((rresS && rresS.results) || [])) for (const pr of (q.products || [])) { const k = pr.product_id || pr.id || pr.name; if (!seen.has(k)) { seen.add(k); prods.push(pr); } }
          } catch (e) { console.log('[add-item] synonym search error:', e.message); }
          // ALL region/varietal terms must appear ('napa cabernet' must not pass a Napa Merlot or a
          // Bonterra Cabernet); cap the list so 13 options never happen.
          const relevant = prods.filter(pr => regionTerms.every(t => WINE_SYN[t].some(sy => nzr(pr.name).indexOf(nzr(sy)) >= 0))).slice(0, 6);
          // The customer named a PRODUCER the store doesn't carry ("Nicolas Idiart Sancerre": product_query NOT FOUND, so only
          // the "sancerre" synonym search found anything). Those are other producers' wines — offered as options, never added
          // as if they were the one named (Nov 30, DC on Slack: "I want Nicolas Idiart Sancerre" -> "Added Marie du Lac
          // Sancerre", and "no Nicolas Idiart Sancerre" removed it and added it again).
          const producerWords = distinct.filter(w => !WINE_SYN[w] && !regionTerms.includes(w));
          if (relevant.length && namedNotFound && producerWords.length) {
            const linesNF = relevant.map((pr, i) => (i + 1) + '. ' + pr.name + (pr.sizeStr && pr.name.indexOf(pr.sizeStr) < 0 ? ' — ' + pr.sizeStr : '') + ' — $' + (parseFloat(pr.salePrice || pr.price) || 0).toFixed(2));
            { let itN = []; try { itN = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
              const intN = addIntentFor(itN);
              state.pendingAddIntent = { intent: intN, options: relevant.map(pr => pr.name), at: Date.now() }; }
            state.notFoundAsk = { message, at: Date.now() }; saveFlowState();
            console.log('[add-item] NOT FOUND ' + JSON.stringify(clsRef) + ' (producer words ' + JSON.stringify(producerWords) + ' on no product) — ' + relevant.length + ' other ' + regionTerms.join(' ') + ' wine(s) offered, nothing added');
            const rNF = 'I couldn\'t find ' + clsRef + ' at the store that delivers to ' + (state.address || 'your address') + '. The ' + regionTerms.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') + ' this store has:\n\n' + linesNF.join('\n') + '\n\nWant one of these instead?';
            return res.json({ text: rNF, response: rNF });
          }
          if (relevant.length) prods = relevant;
          else {
            const closest = prods.slice(0, 4).map((pr, i) => (i + 1) + '. ' + pr.name + ' — $' + (parseFloat(pr.salePrice || pr.price) || 0).toFixed(2)).join('\n');
            const rNR = 'I don\'t have a ' + regionTerms.join(' ') + ' wine in this store\'s catalog right now. The closest matches I found:\n\n' + closest + '\n\nWant one of these, or should I look for something else?';
            return res.json({ text: rNR, response: rNR });
          }
        }
        // Honor a stated size ("vodka 750ml" must not offer 1 L / 375 mL).
        const sizeM = clsRef.match(/(\d+(?:\.\d+)?)\s*(ml|l|oz)\b/i);
        if (sizeM && prods.length > 1) {
          const want = (sizeM[1] + sizeM[2]).toLowerCase();
          const nz = x => String(x || '').toLowerCase().replace(/\s+/g, '');
          const bySize = prods.filter(pr => nz(pr.sizeStr || pr.size).indexOf(want) >= 0 || nz(pr.name).indexOf(want) >= 0);
          if (bySize.length) prods = bySize;
        }
        // A swap with no size stated keeps the size of the line it replaces (Dec 10, DC on Slack: "how about Martini Rossi" for the
        // 1 L Noilly Prat line came back 750 mL; "do they have the 1 L" was needed). The model reads which line is replaced
        // (addIntentFor, replace_named); the size is the line's catalog size. None carried in that size = the usual pick.
        if (!sizeM && prods.length > 1) {
          let itS = []; try { itS = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          const intS = addIntentFor(itS), nkS = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const lnS = intS && intS.kind === 'replace_named' ? itS.find(x => nkS(x.name || x.label) === nkS(intS.line)) : null;
          const szS = lnS ? (String(lnS.name || lnS.label || '').match(/(\d+(?:\.\d+)?)\s*(ml|l)\b(?!.*\d\s*(?:ml|l)\b)/i) || null) : null;
          if (szS && !/^750ml$/i.test(szS[1] + szS[2])) {
            const wantS = (szS[1] + szS[2]).toLowerCase(), nzS = x => String(x || '').toLowerCase().replace(/\s+/g, '');
            const sameS = prods.filter(pr => nzS(pr.sizeStr || pr.size).indexOf(wantS) >= 0 || nzS(pr.name).indexOf(wantS) >= 0);
            if (sameS.length) { prods = sameS; console.log('[add-item] swap keeps the replaced line\'s size ' + wantS + ' (' + JSON.stringify(lnS.name) + '): ' + sameS.length + ' option(s)'); }
            else console.log('[add-item] swap: no ' + wantS + ' option for ' + JSON.stringify(clsRef) + ' — the usual pick (the replaced line was ' + wantS + ')');
          }
        }
        // The one product whose name carries every word the customer wrote IS the one asked for — added, never offered among
        // others (Dec 4, DC on Slack: "add 10 Kendall-Jackson Vintner’s Reserve Chardonnay" listed it with 5 other Chardonnays).
        let addExactFit = false;
        if (prods.length > 1 && !listed) {
          const fw = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’'`]/g, '').replace(/-/g, ' ');
          const SIZEW = /^(?:\d+(?:\.\d+)?(?:ml|l|oz|lt|liter|litre)?|ml|l|oz|bottles?|btls?|cans?|of|the|a|an|and|please)$/;
          const want = fw(clsRef).split(/[^a-z0-9.]+/).filter(w => w && !SIZEW.test(w));
          const fits = want.length >= 2 ? prods.filter(pr => { const nw = new Set(fw(pr.name).split(/[^a-z0-9.]+/)); return want.every(w => nw.has(w) || nw.has(w.replace(/s$/, ''))); }) : [];
          let pick = fits.length === 1 ? fits[0] : null;
          if (!pick && fits.length > 1) { const f750 = fits.filter(pr => /\b750\s*ml\b/i.test(String(pr.sizeStr || pr.size || '') + ' ' + pr.name)); if (f750.length === 1 && !sizeM) pick = f750[0]; }
          if (pick) { addExactFit = true; console.log('[add-item] exact fit ' + JSON.stringify(pick.name) + ' for ' + JSON.stringify(clsRef) + ' — added, the other ' + (prods.length - 1) + ' not offered'); prods = [pick]; }
        }
        console.log('[add-item] ref=' + JSON.stringify(clsRef) + ' matches=' + prods.length);
        events.note({ path: 'add_item' });
        if (prods.length === 1) {
          const pr = prods[0]; const price = parseFloat(pr.salePrice || pr.price) || 0; const size = pr.sizeStr || pr.size || '';
          const nz = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          let itemsA = []; try { itemsA = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
          // Already in the basket: say so, don't add a duplicate line.
          const same = itemsA.find(it => nz(it.name) === nz(pr.name) || nz(it.name).indexOf(nz(pr.name).slice(0, 14)) === 0);
          if (same) {
            const q0 = same.qty || same.quantity || 1;
            const bl = n => n + ' bottle' + (n === 1 ? '' : 's');
            // A stated quantity with set-wording IS the change. Real bug (Sep 29, Slack): "no make it to 5
            // bottles of Mount Gay Black Barrel" got "already in your order (4 bottles). Want to change the
            // quantity?", and the answer "change the quantity" then lost the 5 entirely.
            const setWords = await modelDecides('add-item', sessionKey, message, c => c.ops.some(o => o.op === 'set_qty'), () => /\b(make|change|chnage|update|set|bump|increase|decrease|reduce|instead|total|should be)\b|\bto\s+\d/i.test(message));   // a new total, not more (the model reads it)
            if (clsQty > 0 && clsQty !== q0 && setWords) {
              try { const it = JSON.parse(state.lastLineItems || '[]'); const row = it.find(x => nz(x.name) === nz(same.name)); if (row) { row.qty = clsQty; row.quantity = clsQty; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {}
              saveFlowState();
              console.log('[add-item] already in basket + stated qty with set-wording -> ' + same.name + ' ' + q0 + ' -> ' + clsQty);
              const rQ = 'Done — ' + same.name + ' updated from ' + bl(q0) + ' to ' + bl(clsQty) + '. Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
              return res.json({ text: rQ, response: rQ });
            }
            if (clsQty > 0 && clsQty !== q0) {
              state.pendingQtyChange = { name: same.name, qty: clsQty, from: q0 }; saveFlowState();
              console.log('[add-item] already in basket, qty ' + clsQty + ' stated without set-wording -> asking change vs add more');
              const rC = same.name + ' is already in your order (' + bl(q0) + '). Change it to ' + clsQty + ', or add ' + clsQty + ' more (' + (q0 + clsQty) + ' total)?';
              return res.json({ text: rC, response: rC });
            }
            state.pendingQtyFor = same.name; saveFlowState();
            const rS = pr.name + ' is already in your order (' + bl(q0) + '). How many would you like in total? (Or tell me what else to add.)';
            return res.json({ text: rS, response: rS });
          }
          // Replace or add (add-replace.js, DC Nov 20): "let's go with Tito's for vodka" with ONE other vodka in the basket
          // replaces it at its quantity; an add word ("add", "also", "too" ...), no switch phrase, no line of the PRODUCT's own
          // type, or 2+ such lines (asked which) never replace. Was: type words read from the customer's message too, first
          // line that shared one (Nov 17: "can you add Oyster Bay Sauvignon Blanc" replaced Josh Sauvignon Blanc with a Rosé).
          const decA = AR.applyIntent(addIntentFor(itemsA), pr, itemsA);   // the model's add-vs-replace (rule 11); the patterns' only with no reading
          if (decA.notFound) { state.replyNote = 'I didn\'t find ' + decA.notFound + ' in your basket, so ' + pr.name + ' went in as a new line.'; saveFlowState(); }
          if (decA.action === 'ask') {
            state.pendingAddReplace = { product: { name: pr.name, price, size }, qty: clsQty > 1 ? clsQty : 0, lines: decA.lines.map(l => l.name || l.label), at: Date.now() };
            saveFlowState();
            console.log('[add-item] not replaced - ' + decA.reason + ' ' + JSON.stringify(decA.lines.map(l => l.name)) + ': asked which one');
            const rW = AR.askText(pr.name, decA.lines, decA.type);
            return res.json({ text: rW, response: rW });
          }
          const targetA = decA.action === 'replace' ? decA.line : null;
          const labelR = pr.name + (size && nz(pr.name).indexOf(nz(size)) < 0 ? ' — ' + size : '') + ' — $' + price.toFixed(2);
          // A pick that stands in for an item that isn't carried (still pending): REPLACE it, with the quantity the
          // customer asked for it. Real bug (Sep 30, DC): "Which one would you like to swap in for the La Crema?" ->
          // "Decoy by Duckhorn Pinot Noir" -> "Added ... How many bottles?" (La Crema was 3 in his list).
          {
            const subA = targetA ? null : pendingSubFor(state, sessionKey, pr.name, String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''));
            const pend = subA ? [subA.name] : [];
            if (pend.length === 1 && !targetA) {
              const rq = subA.qty;
              const rrP = await applyBasketSubstitute(sessionKey, email, pend[0], pr.name, price, size, rq ? { qty: rq } : undefined);
              if (!(rrP && rrP.success === false)) {
                state.pendingSubstitutes = (state.pendingSubstitutes || []).filter(x => x !== pend[0]); saveFlowState();
                console.log('[add-item] pick replaces the not-carried ' + JSON.stringify(pend[0]) + ' -> ' + pr.name + ' x' + (rq || 1));
                if (rq) {
                  const rP = 'Got it — ' + rq + 'x ' + labelR + ' in place of ' + pend[0] + '.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
                  return res.json({ text: rP, response: rP });
                }
                state.pendingQtyFor = pr.name; saveFlowState();
                const rP1 = 'Got it — ' + labelR + ' in place of ' + pend[0] + '. How many bottles would you like?';
                return res.json({ text: rP1, response: rP1 });
              }
            }
          }
          if (targetA) {
            const rr2 = await applyBasketSubstitute(sessionKey, email, targetA.name, pr.name, price, size);
            if (!(rr2 && rr2.success === false)) {
              retirePendingFor(state, pr.name);
              const kq = (rr2 && Number(rr2.qty) > 0 ? Number(rr2.qty) : 0) || targetA.qty || targetA.quantity || 1;
              console.log('[add-item] replaced ' + JSON.stringify(targetA.name) + ' with ' + JSON.stringify(pr.name) + ' qty ' + kq + ' - reason: ' + decA.reason);
              const rT = 'Got it — ' + kq + 'x ' + labelR + ' (replacing ' + targetA.name + ').' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
              return res.json({ text: rT, response: rT });
            }
          }
          // STOCK (stock.js, DC Nov 14: "i need 50 bottles of Titos - 750 ML"): the store has fewer than asked -> what it has goes
          // in the cart (none: nothing), the reply says so and offers similar products that cover the rest (a number adds one).
          // OVER STOCK (Dec 8, DC): the customer insists on the count after the in-stock note (turn reader asks.over_stock) -> the
          // whole count goes in, the reply says what the store shows. Never inferred from wording in code (rule 11).
          const shortHere = clsQty > 1 && pr.in_stock !== null && pr.in_stock !== undefined && Number(pr.in_stock) < clsQty;
          const trOS = shortHere ? await readTurn(sessionKey, message) : null;
          if (shortHere && trOS && trOS.asks.over_stock) {
            const have = Number(pr.in_stock);
            const rrO = await applyBasketSubstitute(sessionKey, email, '', pr.name, price, size, { qty: clsQty, add: true });
            if (!(rrO && rrO.success === false)) {
              retirePendingFor(state, pr.name); state.pendingStock = null;
              try { const it = JSON.parse(state.lastLineItems || '[]'); const row = it.find(x => nz(x.name) === nz(pr.name)); if (row) { row.qty = clsQty; row.quantity = clsQty; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {}
              saveFlowState();
              console.log('[stock] OVERRIDE add-item ' + pr.name + ': asked ' + clsQty + ', the store shows ' + have + ' -> ' + clsQty + ' added (the model read the customer insisting)');
              const rO = 'Done — ' + clsQty + 'x ' + pr.name + (size && nz(pr.name).indexOf(nz(size)) < 0 ? ' — ' + size : '') + ' in your cart, as you asked. Heads-up: the store shows only ' + have + ' in stock right now.' + basketAfterChange(state)
                + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
              recordTurn(sessionKey, message, rO, false);
              return res.json({ text: rO, response: rO });
            }
            console.log('[stock] OVERRIDE add-item ' + pr.name + ': the add failed — falling back to what the store has');
          }
          if (shortHere) {
            const have = Number(pr.in_stock), need = clsQty - have;
            const sim = stockQ && nz(stockQ.product) === nz(pr.name) ? (stockQ.similar || []) : [];
            let added = false;
            if (have > 0) {
              const rrS = await applyBasketSubstitute(sessionKey, email, '', pr.name, price, size, { qty: have, add: true });
              if (!(rrS && rrS.success === false)) {
                added = true; retirePendingFor(state, pr.name);
                console.log('[add-item] added as new line - ' + decA.reason + ' (' + pr.name + ' x' + have + ', what the store has)');
                try { const it = JSON.parse(state.lastLineItems || '[]'); const row = it.find(x => nz(x.name) === nz(pr.name)); if (row) { row.qty = have; row.quantity = have; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {}
              }
            }
            state.pendingStock = sim.length ? { offers: [{ for: pr.name, need, options: sim }], at: Date.now() } : null; saveFlowState();
            console.log('[stock] add-item ' + pr.name + ': asked ' + clsQty + ', the store has ' + have + (added ? ' -> ' + have + ' added' : '') + '; ' + sim.length + ' similar offered for the other ' + need);
            let rSk = require('./stock.js').noteFor([{ name: pr.name, size, asked: clsQty, available: added ? have : 0, need: added ? need : clsQty, similar: sim }]);
            if (have > 0 && !added) rSk = 'Sorry — I couldn\'t add ' + pr.name + ' just now (the store didn\'t answer). ' + rSk.replace(/so I put \d+ in your cart\./, '');
            if (added) rSk += basketAfterChange(state);
            recordTurn(sessionKey, message, rSk, false);
            return res.json({ text: rSk, response: rSk });
          }
          // CONFIRM BEFORE ADDING a costly or vintage-specific bottle the customer didn't name exactly.
          // Real bug (DC, Sep 29, Slack): "I need an opus" put Opus One 2017 at $1,099.99 straight into
          // the cart. Search picked it, not the customer — so it is offered, and added only on a yes or
          // a number (pendingAddOffer.confirm, answered before the classifier).
          if (!listed) {
            const vintage = (pr.name.match(/\b(19[5-9]\d|20[0-4]\d)\b/) || [])[1];
            const why = price >= CONFIRM_ADD_PRICE ? 'price $' + price.toFixed(2) + ' >= $' + CONFIRM_ADD_PRICE
              : (vintage && message.indexOf(vintage) < 0 && !addExactFit ? 'vintage ' + vintage + ' not in the request' : '');   // the one bottling of the name asked (exact fit) is it, whatever the vintage
            if (why) {
              state.pendingAddOffer = { name: pr.name, price, size, qty: clsQty > 1 ? clsQty : 0, confirm: true };
              saveFlowState();
              console.log('[add-item] single match NOT added — confirming first (' + why + '): ' + pr.name);
              const lbl = pr.name + (size && nz(pr.name).indexOf(nz(size)) < 0 ? ' — ' + size : '') + ' — ' + usd(price) + ' a bottle';
              const rF = 'I found ' + lbl + '. ' + (clsQty > 1 ? 'Add ' + clsQty + ' bottles (' + usd(price * clsQty) + ')?' : 'Want me to add it? If so, how many bottles?');
              return res.json({ text: rF, response: rF });
            }
          }
          const rrAdd = await applyBasketSubstitute(sessionKey, email, '', pr.name, price, size, { newLine: true, addWord: AR.ADD_RE.test(message) });   // no same-type line inferred: decided above
            retirePendingFor(state, pr.name);
          if (rrAdd && rrAdd.success && rrAdd.replaced) console.log('[add-item] replaced ' + JSON.stringify(rrAdd.replaced) + ' with ' + JSON.stringify(pr.name) + ' qty ' + rrAdd.qty + ' - reason: ' + (itemsA.some(it => nz(it.name) === nz(rrAdd.replaced)) ? 'Rachel\'s own question offered it in place of that line' : 'stands in for that not-carried line'));
          else if (rrAdd && rrAdd.success) console.log('[add-item] added as new line - ' + decA.reason + ' (' + pr.name + ')');
          const label = pr.name + (size && nz(pr.name).indexOf(nz(size)) < 0 ? ' — ' + size : '') + ' — $' + price.toFixed(2);
          // The quantity is already known (the not-carried line it stands in for, or the customer's own list): say it,
          // never ask. Real (Oct 5, DC, Slack): Fever Tree went in at 3x for the not-carried Fever-Tree line, and the
          // reply still asked "How many bottles would you like?".
          if (clsQty <= 1 && rrAdd && rrAdd.success && rrAdd.qty_known) {
            console.log('[add-item] quantity known (' + rrAdd.qty + ') — not asked' + (rrAdd.replaced ? ' (stands in for ' + JSON.stringify(rrAdd.replaced) + ')' : ' (from the customer\'s list)'));
            const rK = 'Got it — ' + rrAdd.qty + 'x ' + label + (rrAdd.replaced ? ' in place of ' + rrAdd.replaced : '') + '.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
            return res.json({ text: rK, response: rK });
          }
          if (clsQty > 1) {
            try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = x => String(x||'').toLowerCase().replace(/[^a-z0-9]/g,''); const row = it.find(x => nk(x.name) === nk(pr.name)); if (row) { row.qty = clsQty; row.quantity = clsQty; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); saveFlowState(); } } catch (e) {}
            const rA = 'Added ' + clsQty + 'x ' + label + ' to your order. Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
            return res.json({ text: rA, response: rA });
          }
          state.pendingQtyFor = pr.name; saveFlowState();
          const rB = 'Added ' + label + '. How many bottles would you like?';
          return res.json({ text: rB, response: rB });
        }
        if (prods.length > 1) {
          const lines = prods.map((pr, i) => (i + 1) + '. ' + pr.name + (pr.sizeStr && pr.name.indexOf(pr.sizeStr) < 0 ? ' — ' + pr.sizeStr : '') + ' — $' + (parseFloat(pr.salePrice || pr.price) || 0).toFixed(2));
          // The add-item rules' decision for THIS message, applied to whichever option is picked next (add-replace.js, Nov 20:
          // "can you add Oyster Bay Sauvignon Blanc" -> 6 options -> "1" replaced the Josh Sauvignon Blanc by the pick path's own rule).
          { let itI = []; try { itI = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
            const intI = addIntentFor(itI);
            state.pendingAddIntent = { intent: intI, options: prods.map(pr => pr.name), qty: clsQty > 1 ? clsQty : 0, at: Date.now() };
            // what Rachel shows here is what a pick by name / pasted line points at (the edit reader's P list) — Dec 4: the pick
            // "Kendall-Jackson ... — $16.38" resolved against an older list and added Zaccagnini Pinot Grigio
            state.lastShownProducts = JSON.stringify(prods.map(pr => ({ name: pr.name, price: parseFloat(pr.salePrice || pr.price) || 0, size: pr.sizeStr || pr.size || '', product_id: pr.product_id || pr.id || '', upc: pr.upc || '' })));
            state.lastShownAt = Date.now(); saveFlowState();
            console.log('[add-item] options listed - stored decision ' + AR.intentLabel(intI) + ' (' + intI.reason + ') for the next pick'); }
          const rC = 'I found a few options for ' + (SN.aliasFor(message) ? String(message).trim() : clsRef) + ':\n\n' + lines.join('\n') + '\n\nWhich one would you like to add?';
          return res.json({ text: rC, response: rC });
        }
        state.notFoundAsk = { message, at: Date.now() }; saveFlowState();   // a new address re-runs it there (DC, Oct 28)
        const rD = 'I couldn\'t find ' + (SN.aliasFor(message) ? String(message).trim() : clsRef) + ' at the store that delivers to ' + (state.address || 'your address') + '. Want me to look for something similar — or if it\'s for another address, send it and I\'ll check that store.';
        return res.json({ text: rD, response: rD });
      } catch (e) { console.log('[add-item] error, falling through:', e.message); }
    }
    // The company the order is for, at ANY checkout step (createCorpOrder customerData.companyName; DC, Dec 10): the fact reader's
    // reading of this message (client — memoized, already read for this turn); nothing stated = no company on the order.
    if (state.orderStep && state.orderData && !/^__/.test(message)) {
      const fCo = (await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {};
      const co = String(fCo.client || '').trim();
      if (co && !/bevvi/i.test(co) && co !== state.orderData.company_name) { state.orderData.company_name = co; console.log('[order] company read by the model: ' + JSON.stringify(co) + ' (step ' + state.orderStep + ')'); saveFlowState(); }
    }
    // change_instructions outside confirm: update the saved instructions (used at the next
    // summary) in one step, from the classifier's extracted ref.
    // Only with delivery-instruction words in the message. Real bug (Sep 29 QA, swap-to-category-and-brands):
    // the classifier's network call failed, the retry labeled "Instead of Bacardi – replace with a higher
    // end whiskey / Don Julio and Casamigos" change_instructions (0.75) and the basket's product names were
    // saved as the driver instructions. A label the message doesn't support is dropped, not acted on.
    if (clsIntent === 'change_instructions' && !(await modelDecides('order', sessionKey, message, c => c.details_kind === 'instructions' && !readsIntent(c, 'proposal'), () => /\b(instructions?|notes?|driver|deliver(?:y|ing)?|door(?:man)?|buzz(?:er)?|lobby|concierge|front desk|reception|leave (?:it|them|the)|gate|code|floor|suite|apt|apartment|unit|loading dock|call (?:me|when|on arrival)|text (?:me|when)|ring|knock|security|mailroom)\b/i.test(message)))) {
      console.log('[order] change_instructions label ignored — no delivery-instruction words in the message: ' + JSON.stringify(message.slice(0, 80)));
      clsIntent = null;
    }
    // The word fallback ("notes" + "use") never takes a message the classifier confidently filed as something else,
    // nor an event brief of "Field: value" lines. Real (Nov 10, DC on claude.ai): a brief with "Notes: If tequila is
    // included, use Mi Campo" (classifier: build_package 0.97) was saved whole as the delivery instructions, no menu.
    const briefFields = String(message).split('\n').filter(l => /^\s*(?:[-•*]\s*)?[A-Za-z][\w /&'()-]{1,30}:\s*\S/.test(l)).length;
    // Nor a drinks list / basket edit that merely mentions a note (Nov 13, DC on Slack: "2 x Red wine around $30 ...\n1 x Corona
    // ... Change Corona Light to 1 case ... Add the note '40 guests ...'" was saved whole as the driver's instructions, twice).
    const instrListEdit = isCountedList(message) || require('./proposal-edits.js').editsIn(message.replace(/\badd (?:the |a )?notes?\b[^.\n]*/gi, '')).length > 0;
    const instrFallback = !instrListEdit && (await modelDecides('order', sessionKey, message, c => c.details_kind === 'instructions' && !readsIntent(c, 'proposal'), () => /\b(instruction|instructions|note|notes|tell the driver|for the driver)\b/i.test(message) && /\b(change|update|set|add|make it|use)\b/i.test(message)));
    if (instrListEdit && /\b(instruction|instructions|note|notes)\b/i.test(message) && clsIntent !== 'change_instructions') console.log('[order] instructions word fallback NOT applied — the message is a drinks list / basket change: ' + JSON.stringify(message.slice(0, 80)));
    if (instrFallback && clsIntent !== 'change_instructions' && ((clsSeen && clsSeen.intent !== 'change_instructions' && clsSeen.confidence >= 0.8) || briefFields >= 3)) {
      console.log('[order] instructions word fallback NOT applied — ' + (briefFields >= 3 ? 'an event brief (' + briefFields + ' field lines)' : 'classifier says ' + clsSeen.intent + ' ' + clsSeen.confidence.toFixed(2)) + ': ' + JSON.stringify(message.slice(0, 80)));
    }
    if (!state.orderStep && !state.proposalStep && (clsIntent === 'change_instructions' || (instrFallback && !(clsSeen && clsSeen.intent !== 'change_instructions' && clsSeen.confidence >= 0.8) && briefFields < 3))) {
      const txt = (clsRef || message.replace(/^.*?\b(instructions?|notes?|driver)\b\s*(to|:|-|—|should|is|are)?\s*/i, '')).trim();
      state.savedInstructions = /^(none|no|nothing|remove|clear)\b/i.test(txt) ? '' : txt;
      if (state.orderData) state.orderData.delivery_instructions = state.savedInstructions;
      saveFlowState();
      console.log('[order] instructions change outside confirm ->', JSON.stringify(state.savedInstructions));
      const r1 = state.savedInstructions ? ('Got it — delivery instructions set to "' + state.savedInstructions + '". They\'ll be on the order when you place it.') : 'Got it — delivery instructions cleared.';
      return res.json({ text: r1, response: r1 });
    }
    // change_contact outside confirm: update the saved name/phone/email in one step.
    // The word fallback needs the change verb NEXT TO the contact word ("update the email to x@y", "change my phone"), and the
    // value is read from the customer's own words only — never a forwarded message's From / To / Cc lines (Nov 16, DC email:
    // "can you review the EMAIL below and UPDATE the original proposal" + a forward from bella@ -> "updated email
    // bella@eterrakitchen.com"; the forward's revised quantities were never applied).
    const ownContactText = String(message).split(/^\s*-{2,}\s*Forwarded message\s*-{2,}|^\s*On .{5,120}wrote:\s*$/im)[0]
      .split('\n').filter(l => !/^\s*\*?(?:from|to|cc|bcc|date|sent|subject)\s*:/i.test(l)).join('\n');
    const contactWords = await modelDecides('order', sessionKey, message, c => c.details_kind === 'contact' && !readsIntent(c, 'product_list', 'event_request', 'proposal'), () => /\b(?:change|update|use|switch|correct|fix|set)\b[^.?!\n]{0,25}\b(?:phone|number|email|e-mail|name)\b|\b(?:phone|number|email|e-mail|name)\b[^.?!\n]{0,25}\b(?:should be|is now|to|instead)\b/i.test(ownContactText));   // the model reads a contact change (rule 11)
    if (!state.orderStep && !state.proposalStep && (clsIntent === 'change_contact' || contactWords)) {
      const cm = ownContactText.replace(/<tel:[^|>]*\|([^>]*)>/g, '$1').replace(/<mailto:[^|>]*\|([^>]*)>/g, '$1').replace(/<([^>]+)>/g, '$1');
      const sc = Object.assign({}, state.savedCustomer || {});
      const ph = cm.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/), em = cm.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      const nm = /\bname\b/i.test(cm) ? cm.match(/\bname\b\s*(?:to|is|:)?\s*([A-Z][a-zA-Z'-]+(?:\s+[A-Z][a-zA-Z'-]+)+)/) : null;
      const changed = [];
      // The new name / phone / email = the model's reading (fact reader contact; rule 11), checked: a phone has 10+ digits, an
      // email is an address, both appear in the customer's text. The patterns only with no reading.
      const rCt = await MF.factsOf(message, { qa: isQA }), ctM = rCt && rCt.contact;
      if (rCt) {
        const dg = String((ctM && ctM.phone) || '').replace(/\D/g, ''), emM = String((ctM && ctM.email) || '').trim(), nmM = String((ctM && ctM.name) || '').trim();
        if (dg.length >= 10 && cm.replace(/\D/g, '').includes(dg.slice(-10))) { sc.phone = dg; changed.push('phone ' + sc.phone); }
        if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(emM) && cm.toLowerCase().includes(emM.toLowerCase())) { sc.email = emM; changed.push('email ' + sc.email); }
        if (nmM && cm.toLowerCase().includes(nmM.toLowerCase())) { sc.name = nmM; changed.push('name ' + sc.name); }
        if (!changed.length && (ph || em || nm)) console.log('[order] contact change: the model read ' + JSON.stringify(ctM || null) + ' — nothing applied from the patterns (the model decides)');
      } else {
        if (ph && /\b(phone|number|cell|mobile|contact)\b/i.test(cm)) { sc.phone = ph[0].replace(/\D/g, ''); changed.push('phone ' + sc.phone); }
        if (em && /\b(email|e-mail|mail)\b/i.test(cm)) { sc.email = em[0]; changed.push('email ' + sc.email); }
        if (nm) { sc.name = nm[1].trim(); changed.push('name ' + sc.name); }
      }
      if (changed.length) {
        state.savedCustomer = sc; saveFlowState();
        console.log('[order] contact change outside confirm ->', changed.join(', '));
        const r2 = 'Got it — updated ' + changed.join(', ') + '. I\'ll use that on the order.';
        return res.json({ text: r2, response: r2 });
      }
    }
    // time change outside confirm: with a basket and saved contact details, "change the
    // delivery time" is an order-flow request even when not at the summary. Enter at
    // the date step (contact skipped) instead of letting the LLM say "no time saved".
    if (!state.orderStep && !state.proposalStep && (state.savedCustomer || {}).name &&
        (clsIntent === 'change_time' ||
        (await modelDecides('order', sessionKey, message, c => c.details_kind === 'time' && !readsIntent(c, 'fees'), () => /\b(time|date|slot|window|\d{1,2}\s*(am|pm))\b/i.test(message) && /\b(change|different|instead|move|make it|update|reschedule|switch)\b/i.test(message) && !/\b(instruction|note|address)\b/i.test(message))))) {
      let bcT = 0; try { bcT = (JSON.parse(state.lastLineItems || '[]') || []).length; } catch (e) {}
      if (bcT >= 1) {
        const sc = state.savedCustomer;
        state.orderData = { qty: null, name: sc.name, phone: sc.phone, email: sc.email || email || '', account_email: email || '' };
        state.orderStep = 'details';
        state.savedDeliveryIso = null; state.savedDeliveryWindow = null; state.savedDeliveryLabel = null;
        saveFlowState();
        console.log('[order] time change outside confirm — entering at the date step');
        if (/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\bnoon\b|\bmidnight\b/i.test(message)) {
          const stripped = message.replace(/\b(change|update|move|switch|reschedule)\b\s*(the|my)?\s*(delivery\s+)?(time|date|slot|window)?\s*(to|for)?\s*/i, '').trim();
          const askResp = await validateDeliveryTime(state, stripped, email, format, res);
          if (askResp) return askResp;
          state.orderData.instructions_asked = true; state.orderData.delivery_instructions = state.savedInstructions || '';
          return renderOrderSummary(state, email, format, res);
        }
        const askT = 'Sure — what delivery date and time would you like instead?';
        return res.json({ text: askT, response: askT });
      }
    }
    if ((hasOrderIntent || (isDirectOrderRequest && !orderNegated && ownListN < 2)) && !state.orderStep && !state.proposalStep) {
      const caps = getCapabilities(format);
      if (!caps.can_place_order) {
        // Capability disabled — never start the real order state machine. Let Rachel
        // respond naturally instead of a canned message (channel restriction is in her prompt).
        let gbrainContextOB = '';
        if (email && !skip_gbrain) {
          gbrainContextOB = await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '');
        }
        const addressRuleOB = `\n\n## DELIVERY ADDRESS\nZip: ${state.zip}. Address: ${state.address}. Use this zip for ALL ShoppingAgent calls. NEVER ask about address or age — both are already confirmed.\n\n## AGE\nCustomer is verified 21+. Never ask for age.`;
        const outputOB = await callRachel({ sessionKey, message, context, format, gbrainContext: gbrainContextOB, addressRule: addressRuleOB, email });
        return res.json({ text: outputOB, response: outputOB });
      }
      // Nothing in the cart (cleared after an hour idle, a new address or a new order — DC, Oct 28): no checkout of
      // nothing — it asked "How many bottles?" and then name / email / phone for an empty order.
      if (!isDirectOrderRequest && !(clsIntent === 'place_order' && clsRef)) {
        if (email && !state.lastLineItems) {
          try { const bE = await require('./gbrain.js').getPackage(email, format || 'slack', /^email-/.test(sessionKey) ? 0 : BASKET_IDLE_HOURS); if (bE) state.lastLineItems = typeof bE === 'string' ? bE : JSON.stringify(bE); } catch (e) {}
        }
        let nE = 0; try { nE = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
        if (!nE) {
          console.log('[order] checkout asked on an EMPTY cart — not started: ' + JSON.stringify(message).slice(0, 60));
          const rE = 'Your cart is empty right now — what would you like to order?';
          return res.json({ text: rE, response: rE });
        }
      }
      state.orderData = {};
      // FAST-PATH re-entry: if the customer's details AND a validated delivery instant
      // are already known (saved when they changed course at the confirm step, or from a
      // prior order this session), don't walk the five questions again. Real bug: after
      // 'add a red wine' at confirm, 'place the order' re-asked name, email, phone, and
      // date — everything given two minutes earlier — because the pre-fill only existed
      // in one of the three entry branches. This runs before all of them.
      {
        const sc = state.savedCustomer || {};
        let bc = 0; try { bc = (JSON.parse(state.lastLineItems || '[]') || []).length; } catch (e) {}
        if (bc >= 1 && sc.name && sc.phone && state.savedDeliveryIso) {
          state.orderData = { qty: null, name: sc.name, phone: sc.phone, email: sc.email || email || '', account_email: email || '',
            delivery_datetime: state.savedDeliveryWindow || '', delivery_window_display: state.savedDeliveryWindow || '',
            delivery_date_label: state.savedDeliveryLabel || '', delivery_datetime_iso: state.savedDeliveryIso,
            delivery_instructions: state.savedInstructions || '', instructions_asked: true, datetime_validated: true };
          state.orderStep = 'confirm';
          saveFlowState();
          console.log('[order] FAST-PATH re-entry — all details known, going straight to summary');
          return renderOrderSummary(state, email, format, res);
        }
      }
      // fast-path must not fall through: the entry branches below each return their own
      // prompt (or crashed, stranding orderStep='confirm'). Skip them when the fast path
      // has already set the state; execution continues to the __show_summary__ hook.
      if (message !== '__show_summary__') {
      // Hydrate basket up front so we know if this is a multi-item package order
      if (email && !state.lastLineItems) {
        try {
          const { getPackage } = require('./gbrain.js');
          const basket = await getPackage(email, format || 'slack', /^email-/.test(sessionKey) ? 0 : BASKET_IDLE_HOURS);
          if (basket) { state.lastLineItems = typeof basket === 'string' ? basket : JSON.stringify(basket); }
        } catch(e) {}
      }
      let basketItemCount = 0;
      try {
        const bi = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems) : state.lastLineItems;
        basketItemCount = (bi && bi.length) || 0;
      } catch(e) {}
      if (basketItemCount > 1) {
        // Multi-item package: quantities are already per-line in the basket. Skip qty.
        state.orderData.qty = null;
        { const skipped = contactKnownSkip(); if (skipped) return skipped; }
        return askNameStep();
      }
      // Check whether the customer already specified a quantity in the message that
      // triggered this order (e.g. "order a bottle of opus", "get me 2 bottles") —
      // no need to ask again if we can already parse it.
      const wordToNum = { 'a': 1, 'an': 1, 'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5,
        'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10 };
      let preParsedQty = null;
      const digitMatch = message.match(/\b(\d+)\s*(bottle|bottles|case|cases|pack|packs)?\b/i);
      if (digitMatch) {
        preParsedQty = parseInt(digitMatch[1]);
      } else {
        const wordMatch = message.toLowerCase().match(/\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+bottle/);
        if (wordMatch) preParsedQty = wordToNum[wordMatch[1]];
      }
      // The cart line's confirmed quantity beats a count read from an OLDER message (Nov 30, DC on Slack: "need 1 bottle of
      // rufino prosecco" at the address step left lastDetectedQty 1; he then picked Ruffino and answered "2" — the order was
      // placed for 1). Only a count in THIS message overrides the line.
      let lineConfirmedQty = null;
      { try { const itQ = JSON.parse(state.lastLineItems || '[]'); if (itQ.length === 1 && itQ[0].qty_confirmed) lineConfirmedQty = Number(itQ[0].qty || itQ[0].quantity) || null; } catch (e) {} }
      if (!preParsedQty && lineConfirmedQty && state.lastDetectedQty && state.lastDetectedQty !== lineConfirmedQty) console.log('[order] quantity ' + lineConfirmedQty + ' from the cart line — the earlier message\'s ' + state.lastDetectedQty + ' NOT used');
      const finalQtyForOrder = preParsedQty || (lineConfirmedQty ? null : state.lastDetectedQty) || null;   // a confirmed line goes on to the qty_confirmed branch below
      if (finalQtyForOrder && finalQtyForOrder > 0) {
        state.orderData.qty = finalQtyForOrder;
        // Pre-fill from what we already know: name/phone from the previous successful
        // order, email from the profile, delivery date from the event/proposal date.
        // Then ask ONLY for what's genuinely missing, in one message — previously every
        // order was 4 sequential questions even for a repeat customer with a known date.
        {
          const sc = knownContact();
          const knownDate = state.savedEventDate || (state.eventParams && state.eventParams.event_date) || '';
          state.orderData.name = sc.name || contacts.profileName(context && context.user_name);
          if (!sc.name && state.orderData.name) { state.orderData.namePrefilled = (format || 'channel') + ' profile'; console.log('[order] name prefilled from ' + state.orderData.namePrefilled + ': ' + JSON.stringify(state.orderData.name) + ' — not asked'); }
          state.orderData.phone = sc.phone || '';
          state.orderData.email = email || sc.email || '';
          state.orderData.known_date = knownDate;
          const missing = [];
          if (!state.orderData.name) missing.push('your full name (first and last)');
          if (!state.orderData.phone) missing.push('your phone number');
          if (missing.length === 0) {
            // Everything known -> one confirmation turn that doubles as the correction point.
            state.orderStep = 'confirm_known';
            saveFlowState();
            const dateBit = knownDate ? (' delivering on ' + knownDate) : '';
            const askK = 'I\'ll place this as ' + state.orderData.name + ', ' + state.orderData.phone + ', ' + state.orderData.email + dateBit + '.\n' +
              (knownDate ? 'What delivery time works, and any delivery instructions for the driver (buzzer/door code, loading dock, floor/suite, on-site contact)? If any of those details should change, just tell me.'
                         : 'What delivery date and time works? If any of those details should change, just tell me.');
            return res.json({ text: askK, response: askK });
          }
          state.orderStep = 'name';
          saveFlowState();
          const askM = (state.orderData.namePrefilled ? 'I\'ll put the order under *' + state.orderData.name + '* (tell me if it should be someone else). ' : '') + 'Almost there — I just need ' + missing.join(' and ') + ' for the person placing the order. (An on-site contact for the driver can go in the delivery instructions.)';
          return res.json({ text: askM, response: askM });
        }
      }
      // Skip the quantity question if it was already set at pick time (or stated).
      // Real bug: the customer answered "how many bottles?" when picking, then
      // "lets order" asked it AGAIN — the entry branch didn't know it was confirmed.
      { let one = null; try { const it = JSON.parse(state.lastLineItems || '[]'); if (it.length === 1) one = it[0]; } catch (e) {}
        if (one && one.qty_confirmed) {
          state.orderData.qty = one.qty || 1;
          { const skipped = contactKnownSkip(); if (skipped) return skipped; }
          return askNameStep();
        } }
      state.orderStep = 'qty';
      saveFlowState();
      const ask = 'How many bottles would you like to order?';
      return res.json({ text: ask, response: ask });
      } // end fast-path guard
    }
    if (state.orderStep === 'qty') {
      const qtyMatch = message.match(/\b(\d+)\b/);
      state.orderData.qty = qtyMatch ? parseInt(qtyMatch[1]) : 1;
      { const skipped = contactKnownSkip(); if (skipped) return skipped; }
      // Load basket to get product info
      if (email && !state.lastLineItems) {
        try {
          const { getPackage } = require('./gbrain.js');
          const basket = await getPackage(email, format || 'slack', /^email-/.test(sessionKey) ? 0 : BASKET_IDLE_HOURS);
          if (basket) { state.lastLineItems = typeof basket === 'string' ? basket : JSON.stringify(basket); saveFlowState(); }
        } catch(e) {}
      }
      return askNameStep();
    }

    // Strip Slack markup before any order-step parsing. Slack delivers phone links as
    // <tel:3475702280|347-570-2280> (the number twice -> digit-stripping produced
    // "34757022803475702280"), blockquotes as &gt;, bold as *...*. Real order state had
    // name "&gt; *Shaminka Smith*" and a 20-digit phone from one instructions message.
    const cleanSlackText = (s) => String(s || '')
      .replace(/<tel:[^|>]*\|([^>]*)>/g, '$1').replace(/<mailto:[^|>]*\|([^>]*)>/g, '$1')
      .replace(/<(https?:[^|>]*)\|[^>]*>/g, '$1').replace(/<([^>]+)>/g, '$1')
      .replace(/&gt;/g, '').replace(/&lt;/g, '').replace(/&amp;/g, '&')
      .replace(/\*([^*]+)\*/g, '$1').replace(/_([^_]+)_/g, '$1')
      .replace(/^\s*>\s*/gm, '').replace(/\s+/g, ' ').trim();
    if (state.orderStep) message = cleanSlackText(message);
    // ORDER READER on chat checkout (order-reader.js, chat mode; Nov 30, DC: "build it"): the model fills the order form from the
    // answer to Rachel's checkout question; check() keeps only values whose quote is in the message. null = no reading (the
    // patterns decide). Used by confirm_known and the "Ordering as ... — tell me if any of that should change" details step.
    async function readChatOrder(text) {
      try {
        const rd = await OR.read(text, { chat: true, lastReply: String((lastRepliesBySession[sessionKey] || []).slice(-1)[0] || ''), needs: ['delivery date and time', 'driver instructions'], qa: isQA });
        if (!rd) return null;
        const ck = OR.check(rd, { newText: text, earlierTexts: [], staffNames: [], rachelTexts: (lastRepliesBySession[sessionKey] || []).slice(-3), zoneOf: z => explicitZoneIn(z) || zoneStatedIn(z), zone: state.custZone || zoneForAddress(state.address) });
        console.log('[order-reader] chat checkout: ' + JSON.stringify(Object.fromEntries(Object.entries(ck.fields.new).map(([k, v]) => [k, v.value]))) + (ck.rejected.length ? ' | DROPPED ' + JSON.stringify(ck.rejected) : ''));
        // The company the order is for, when the customer states it (createCorpOrder customerData.companyName; DC, Dec 10).
        if (ck.fields.new.company && state.orderData) { state.orderData.company_name = ck.fields.new.company.value; console.log('[order] company read by the model: ' + JSON.stringify(state.orderData.company_name)); }
        return ck.fields.new;
      } catch (e) { console.log('[order-reader] chat checkout error (' + e.message + ') — the patterns decide'); return null; }
    }
    // The driver's note from the form: the instructions + the on-site contact (never the customer's own contact).
    function chatOrderNote(f) {
      const parts = [];
      if (f.instructions && f.instructions.value) parts.push(f.instructions.value.replace(/[.\s]+$/, ''));
      if (f.onsite_name || f.onsite_phone) {
        const os = [f.onsite_name && f.onsite_name.value, f.onsite_phone && f.onsite_phone.value].filter(Boolean).join(', ');
        if (!parts.some(p => (f.onsite_name && p.includes(f.onsite_name.value)) || (f.onsite_phone && p.replace(/\D/g, '').includes(f.onsite_phone.value.replace(/\D/g, ''))))) parts.push('On-site contact: ' + os);
      }
      return parts.join('. ');
    }
    // The delivery date / time / zone the form read, as one phrase for validateDeliveryTime ('' = none read).
    function chatOrderWhen(f) {
      if (!f || !(f.time || f.date)) return '';
      return [f.date && f.date.value, f.time && ('at ' + f.time.value), f.zone && f.zone.value].filter(Boolean).join(' ');
    }
    if (state.orderStep === 'confirm_known') {
      const t = message.trim();
      // ORDER READER on chat (Nov 30, DC: "build it"): the model reads the answer to "I'll place this as ... What delivery date
      // and time?" into the order form (contact changes, driver note); the code checks every value against the message
      // (order-reader.js check) and acts. The patterns below are the fallback when there is no reading; where they read
      // differently the model's value is used and a reader_gap is recorded. ("tomorrow at 4 pm est" saved "est" as the note.)
      const fk = await readChatOrder(t);
      // Inline corrections override the pre-filled values.
      const emP = (t.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/) || [])[0] || '';
      const phP = ((t.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/) || [])[0] || '').replace(/\D/g, '');
      const nmP = (t.match(/(?:name is|i'?m|it'?s)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)/) || [])[1] || '';
      const pickK = (field, code, model, same) => {
        if (!fk) return code;
        if (model && code && !same(code, model)) FR.gap('order_' + field, 'disagree', code, model, frCtx);
        else if (code && !model) FR.gap('order_' + field, 'model_missed', code, null, frCtx);
        else if (model && !code) FR.gap('order_' + field, 'missed', null, model, frCtx);
        return model || '';
      };
      const emK = pickK('email', emP, fk && fk.email && fk.email.value, (a, b) => a.toLowerCase() === b.toLowerCase());
      const phK = pickK('phone', phP, fk && fk.phone && fk.phone.value.replace(/\D/g, '').slice(-10), (a, b) => a.slice(-10) === b.slice(-10));
      const nmK = pickK('name', nmP, fk && fk.name && fk.name.value.split(/\s+/).length >= 2 ? fk.name.value : '', (a, b) => a.toLowerCase() === b.toLowerCase());
      if (emK) state.orderData.email = emK;
      if (phK) state.orderData.phone = phK;
      if (nmK) state.orderData.name = nmK;
      // Route the rest (time and/or instructions) into the existing details handler.
      // If we know the date, combine it with the stated time so validation sees a full datetime.
      const timeOnly = t.match(/\b(\d{1,2}(?::\d{2})?\s*(?:am|pm)|noon|midnight)\b/i);
      const kd = state.orderData.known_date;
      if (kd && timeOnly && !/\d{1,2}\/\d{1,2}|january|february|march|april|may|june|july|august|september|october|november|december|tomorrow|today/i.test(t)) {
        message = kd + ' at ' + timeOnly[1];
      } else {
        message = t;
      }
      // Anything after the time phrase is treated as instructions (customers often say
      // "5pm, buzzer 4B"). If none, the details step will ask.
      {
        const codeNote = timeOnly ? require('./time-tail.js').noteAfterTime(t.slice(t.toLowerCase().indexOf(timeOnly[1].toLowerCase()) + timeOnly[1].length)) : '';
        const modelNote = fk ? chatOrderNote(fk) : null;
        const note = modelNote !== null ? modelNote : codeNote;
        if (modelNote !== null && modelNote !== codeNote) {
          FR.gap('driver_note', codeNote ? (modelNote ? 'disagree' : 'model_missed') : 'missed', codeNote || null, modelNote || null, frCtx);
          console.log('[order] driver note: the model read ' + JSON.stringify(modelNote) + ', the pattern ' + JSON.stringify(codeNote) + ' — the model\'s reading is used');
        }
        if (note && !/^(none|no|nothing)$/i.test(note)) { setDriverNote(state.orderData, note); state.orderData.instructions_asked = true; console.log('[order] driver note from the time answer: ' + JSON.stringify(note)); }
        else if (timeOnly) console.log('[order] no driver note in the time answer — asked next: ' + JSON.stringify(t).slice(0, 60));
      }
      state.orderStep = 'details';
      saveFlowState();
    }
    // ── ORDER STEP: tip ─────────────────────────────────────────────────────
    if (state.orderStep === 'tip') {
      let tc = parseTip(message);
      const amb = state.orderData.tipAmbiguous;
      if (!tc && amb != null && /\b(percent|%|pct)\b/i.test(message)) tc = { pct: amb };
      if (!tc && amb != null && /\b(dollars?|bucks|\$)/i.test(message)) tc = { amount: amb };
      if (tc && tc.ambiguous != null) {
        state.orderData.tipAmbiguous = tc.ambiguous; saveFlowState();
        const rA = 'Is that ' + tc.ambiguous + '% or $' + tc.ambiguous + '?';
        return res.json({ text: rA, response: rA });
      }
      if (tc) {
        state.orderData.tipChoice = tc; state.savedTipChoice = tc; state.orderData.tipAmbiguous = null; saveFlowState();
        console.log('[tip] customer chose ' + tipText(tc) + ': ' + JSON.stringify(message).slice(0, 50));
        return renderOrderSummary(state, email, format, res);
      }
      const trTip = await readTurn(sessionKey, message);   // the model decides whether this is a command, not a tip answer (rule 11)
      const isCmdP = /\b(add|remove|swap|replace|change|cancel|stop|basket|cart|show|proposal)\b/i.test(message) && !/\btip\b/i.test(message);
      const isCmd = trTip ? (!readsIntent(trTip, 'answer', 'fees') && readsIntent(trTip, 'edit_basket', 'pick_option', 'product_list', 'cancel', 'new_order', 'proposal', 'search', 'saved_basket', 'event_request', 'address')) : isCmdP;   // a question here is about the tip: the tip step answers it
      if (trTip && isCmd !== isCmdP) console.log('[tip] the model read ' + trTip.intents.join('+') + ' = ' + (isCmd ? 'a command' : 'not a command') + ' — the model decides');
      if (!isCmd) {
        const base = state.orderData.tipBase || 0; const a = p => '$' + (Math.round(base * p) / 100).toFixed(2);
        console.log('[tip] no tip amount in reply — asking again: ' + JSON.stringify(message).slice(0, 50));
        const rR = (/\?\s*$/.test(message) ? 'The tip goes to your delivery driver, and it\'s up to you. ' : '') + 'How much would you like to tip? 10% (' + a(10) + '), 15% (' + a(15) + '), 20% (' + a(20) + '), a custom amount like "$8", or "no tip".';
        return res.json({ text: rR, response: rR });
      }
      // a real command (add/remove/cancel...) falls through to the non-answer exit below
    }
    // A question ABOUT the step being asked ("why do you need my name?", "I'd rather not give
    // my phone") is answered in place and the same question re-asked — the order flow stays.
    // Real bug: it was treated as a command, the flow was dropped, the LLM said "I don't need
    // your name at all!", and every later answer (name, "same", phone) was misread.
    if (['name', 'recipient_email', 'phone'].includes(state.orderStep)) {
      const FIELD = { name: /\b(name|who)\b/i, recipient_email: /\b(e-?mail|address)\b/i, phone: /\b(phone|number|cell|mobile|call|text)\b/i }[state.orderStep];
      const aboutStep = await modelDecides('order', sessionKey, message, c => c.asks.why_info || c.asks.declines, () => /\b(why|what for|what'?s (it|that|this) for|how come|do you (really )?need|do i (have|need) to|necessary|required|mandatory|rather not|prefer not|don'?t want|do not want|won'?t give|skip|privacy|private)\b/i.test(message));   // the model reads it (rule 11)
      const trWhy = aboutStep ? await readTurn(sessionKey, message) : null;
      if (aboutStep && (trWhy ? (trWhy.asks.why_info || trWhy.asks.declines) : (FIELD.test(message) || /\b(rather not|prefer not|skip|don'?t want|do not want)\b/i.test(message)))) {
        const refusing = trWhy ? trWhy.asks.declines : /\b(rather not|prefer not|don'?t want|do not want|won'?t give|skip|no thanks)\b/i.test(message);
        const who = email || 'your account email';
        const A = {
          name: 'The store needs the name of the person placing the order — it goes on the order and your receipt, and it\'s how the driver checks the delivery. ' + (refusing ? 'I can\'t place the order without it. ' : '') + 'What\'s your full name (first and last)?',
          recipient_email: 'That\'s where the order confirmation and delivery updates go. Reply "same" to use ' + who + ', or give me another email.',
          phone: 'The driver uses it to reach the recipient when they arrive — Bevvi requires a phone number to place a delivery order. ' + (refusing ? 'Without one I can\'t place the order, but I can still make you a PDF proposal of this basket. ' : '') + 'What\'s the best number?'
        }[state.orderStep];
        console.log('[order] question about the ' + state.orderStep + ' step — answered, staying in the order flow: ' + JSON.stringify(message).slice(0, 70));
        return res.json({ text: A, response: A });
      }
    }
    // A command or question at a contact-detail step is NOT the answer. Real bug: at
    // "What is your full name?", "Show me the basket" was stored as the customer's name
    // and the flow moved on to email. Recognize it, exit the order flow (details kept),
    // and let the command run normally; the customer says 'place the order' to resume.
    const isOrderStepNonAnswerP = /^\s*(show|what|where|how|can you|could you|do you|is there|list|display|view|cancel|stop|never ?mind|forget it|go back|help|reset)\b/i.test(message) || /\?\s*$/.test(message)
      || /\b(estimated?|price|pricing|basket|cart|total|cost|quote|proposal|recommend|add|remove|swap|change)\b/i.test(message);   // 'estimated price' at the name step is not a name
    // THE MODEL DECIDES (rule 11) whether a message at a contact / tip step answers it; the patterns above are the fallback.
    let isOrderStepNonAnswer = isOrderStepNonAnswerP;
    if (['name', 'recipient_email', 'phone', 'tip'].includes(state.orderStep)) {
      const trNA = await readTurn(sessionKey, message);
      if (trNA) {
        isOrderStepNonAnswer = !readsIntent(trNA, 'answer', 'order_details', 'fees', 'confirm_yes') && trNA.intents.some(i => !['chit_chat', 'other'].includes(i));
        if (isOrderStepNonAnswer !== isOrderStepNonAnswerP) console.log('[order] at the ' + state.orderStep + ' step the model read ' + trNA.intents.join('+') + ' = ' + (isOrderStepNonAnswer ? 'not an answer' : 'an answer') + ', the patterns the other — the model decides');
      }
    }
    if ((state.orderStep === 'name' || state.orderStep === 'recipient_email' || state.orderStep === 'phone' || state.orderStep === 'tip') && isOrderStepNonAnswer) {
      const od0 = state.orderData || {};
      if (od0.name || od0.phone) state.savedCustomer = { name: od0.name || (state.savedCustomer || {}).name || '', phone: od0.phone || (state.savedCustomer || {}).phone || '', email: od0.email || (state.savedCustomer || {}).email || '' };
      state.orderStep = null; state.orderData = null;
      saveFlowState();
      console.log('[order] non-answer at contact step — exiting order flow, handling as a normal request');
      // fall through: the message is handled below as a normal request
    }
    if (state.orderStep === 'name') {
      // The "missing info" reply may contain name AND phone in one message.
      const t = message.trim();
      const ph = t.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
      if (ph) { state.orderData.phone = ph[0].replace(/\D/g, ''); }
      let nameOnly = ph ? t.replace(ph[0], '').replace(/[,;]+/g, ' ').trim() : t;
      // The model reads the name (rule 11): "Jordan Smith. Company: Acme Corp" saved the whole line as the name (Dec 10, staging).
      // The fact reader's contact name, when it is in the message, is the name; the rest (company, phone) is read on its own.
      { const fN = String((((await FR.factsFor(t, { qa: isQA }).catch(() => null)) || {}).contact || {}).name || '').trim();
        if (fN && !/[@\d]/.test(fN) && t.toLowerCase().includes(fN.toLowerCase())) { if (fN !== nameOnly) console.log('[order] name read by the model: ' + JSON.stringify(fN) + ' (the message: ' + JSON.stringify(nameOnly.slice(0, 60)) + ')'); nameOnly = fN; }
        else if (fN) console.log('[order] the model\'s name ' + JSON.stringify(fN) + ' NOT used — not in the message'); }
      if (!state.orderData.name && nameOnly) state.orderData.name = nameOnly;
      else if (state.orderData.namePrefilled && nameOnly) {   // "I'll put the order under X" was stated with this ask
        const fix = contacts.nameCorrection(nameOnly);
        if (fix) { console.log('[order] prefilled name ' + JSON.stringify(state.orderData.name) + ' corrected -> ' + JSON.stringify(fix)); state.orderData.name = fix; state.orderData.namePrefilled = null; }
        else if (contacts.refusesName(nameOnly)) {
          state.orderData.name = ''; state.orderData.namePrefilled = null; saveFlowState();
          console.log('[order] prefilled name refused — asking for it');
          const rN = 'Who should the order be under? (first and last name)';
          return res.json({ text: rN, response: rN });
        }
      }
      // Recipient email is a required step (business decision): asked right after the
      // name; if the customer skips it, it falls back to the account email. This
      // replaces the old 'email_confirm' step (which asked a weaker version later).
      state.orderStep = 'recipient_email';
      saveFlowState();
      const askE = 'What email should we use for the delivery recipient? (Reply "same" to use ' + (email || 'your account email') + '.)';
      return res.json({ text: askE, response: askE });
    }
    if (state.orderStep === 'recipient_email') {
      const em = message.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      const rcpt = contacts.recipientNameIn(message);
      if (rcpt && rcpt !== state.orderData.name) {
        console.log('[order] recipient named with the email: ' + JSON.stringify(rcpt) + ' (was ' + JSON.stringify(state.orderData.name || '') + ')');
        state.orderData.name = rcpt; state.orderData.namePrefilled = null; state.orderData.recipientNamed = true; saveFlowState();
      }
      // The name was prefilled (askNameStep) and stated with this question: a reply that corrects or
      // refuses it is about the NAME, not the email — never fall back to the account email on it.
      if (state.orderData.namePrefilled && !em) {
        const fix = contacts.nameCorrection(message);
        if (fix || contacts.refusesName(message)) {
          state.orderData.namePrefilled = null;
          if (!fix) {
            state.orderData.name = ''; state.orderStep = 'name'; saveFlowState();
            console.log('[order] prefilled name refused — asking for it');
            const rN = 'Who should the order be under? (first and last name)';
            return res.json({ text: rN, response: rN });
          }
          console.log('[order] prefilled name ' + JSON.stringify(state.orderData.name) + ' corrected -> ' + JSON.stringify(fix));
          state.orderData.name = fix; saveFlowState();
          const rE = 'Got it — the order will be under *' + fix + '*. What email should we use for the delivery recipient? (Reply "same" to use ' + (email || 'your account email') + '.)';
          return res.json({ text: rE, response: rE });
        }
      }
      // Fallback to the account email on "same"/skip/no email found. Lowercased: phone
      // keyboards capitalize the first letter and Bevvi's account lookup is case-sensitive
      // (real failure: 'Dipanjan@getbevvi.com' -> 'Invalid accountId').
      state.orderData.email = (em ? em[0] : (email || '')).toLowerCase();
      state.orderData.account_email = email || '';
      if (!em) console.log('[order] recipient email not given — falling back to account email');
      const rcptNote = state.orderData.recipientNamed ? 'Got it — the order is for *' + state.orderData.name + '*' + (state.orderData.email ? ' (' + state.orderData.email + ')' : '') + '. ' : '';
      if (state.orderData.phone) {
        state.orderStep = 'details';
        saveFlowState();
        const kd = state.orderData.known_date;
        const ask = rcptNote + (kd ? ('Delivering on ' + kd + ' — what time works, and any delivery instructions for the driver?') : (rcptNote ? 'What delivery date and time would you like?' : 'Thanks! What delivery date and time would you like?'));
        return res.json({ text: ask, response: ask });
      }
      state.orderStep = 'phone';
      saveFlowState();
      const ask = rcptNote + (rcptNote ? 'And a phone number for the delivery?' : 'And your phone number (for the person placing the order)?');
      return res.json({ text: ask, response: ask });
    }
    if (state.orderStep === 'phone') {
      state.orderData.phone = message.replace(/\D/g, '');
      if (!state.orderData.email) state.orderData.email = email || '';
      state.orderData.account_email = state.orderData.account_email || email || '';
      state.orderStep = 'details';
      saveFlowState();
      const kd = state.orderData.known_date;
      const askD = kd ? ('Thanks! Delivering on ' + kd + ' — what time works, and any delivery instructions for the driver?') : 'Thanks! What delivery date and time would you like?';
      return res.json({ text: askD, response: askD });
    }
    if (state.orderStep === 'email_confirm') {
      // If yes or empty, use existing email. Otherwise use provided email
      if (yesWords.some(w => msgLower.includes(w))) {
        state.orderData.email = email;
      } else {
        const emailMatch = message.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        state.orderData.email = emailMatch ? emailMatch[0] : email;
      }
      state.orderStep = 'details';
      saveFlowState();
      const ask = 'What delivery date and time would you like?';
      return res.json({ text: ask, response: ask });
    }
    if (state.orderStep === 'instructions') {
      const raw = message.trim();
      // A misspelt "none" (Nov 10 connector: "Nine" went to the driver as the instructions) — one word, one letter off.
      const NONE_RE = /^(?:none|no|nope|n\/a|na|nothing|skip|nine|nonw|nome|noen|nnone|non|nopne|none needed|no instructions|not needed|no thanks|nothing needed)[.!]?$/i;
      const noneAns = NONE_RE.test(raw);
      if (noneAns && !/^(?:none|no|nope|n\/a|na|nothing|skip)\.?$/i.test(raw)) console.log('[order] delivery instructions ' + JSON.stringify(raw) + ' read as "none"');
      setDriverNote(state.orderData, noneAns ? '' : raw);
      // The datetime was already validated and stored as the matched window text
      // (e.g. "02:00 PM - 03:00 PM EST"). Replaying THAT into the details handler
      // made chrono re-parse the window string and land on the wrong hour (real
      // bug: customer said 2 PM, summary showed 7-8 PM). Skip re-validation.
      state.orderData.datetime_validated = true;
      state.orderStep = 'details';
      saveFlowState();
      message = state.orderData.delivery_datetime;
    }
    if (state.orderStep === 'details') {
     // The answer to "Ordering as <name>, <phone>, <email> — tell me if any of that should change. What delivery date and
     // time?" may change the contact too (Nov 16, DC on Slack: "Frank Acosta, 6466103382, <email>, tomorrow 3 pm EST" —
     // only the time was read; the order went out under the prefilled name + phone). Code first, then the fact reader.
     if (state.orderData.contactOffered && !state.orderData.datetime_validated) {
      state.orderData.contactOffered = false;
      // Fees in the same answer ("Tip: $0 / Delivery Fees: $125" with the contact and the time; Dec 8, DC on Slack): the fee block
      // does not run inside checkout, so they were dropped and the tip was asked again. The model's reading first (fact reader).
      try {
        const fsD = FR.feesShape(((await FR.factsFor(message, { qa: isQA })) || {}).fees);
        const saidD = applyFeeCommands(state, message, fsD || null);
        if (saidD) { { const tcD = orderFeesFor(state).tipChoice; if (tcD) { state.orderData.tipChoice = tcD; state.savedTipChoice = null; } } saveFlowState(); console.log('[order] fees given with the delivery time (' + (fsD ? 'the model' : 'the patterns') + '): ' + saidD); }
      } catch (e) { console.log('[order] fee reading with the delivery time failed: ' + e.message); }
      let cc = null; try { cc = contacts.contactChangeIn(message); } catch (e) {}
      // The model's form first (Nov 30: "tomorrow 5pm ET, buzzer 4B and call Diana 212-555-0100" — the pattern took Diana's
      // on-site phone as the CUSTOMER's phone and dropped the note; "..., it's Jordan Smith" took the name and lost the time).
      const fkD = await readChatOrder(message);
      if (fkD) {
        const ccM = {};
        if (fkD.name && fkD.name.value.split(/\s+/).length >= 2) ccM.name = fkD.name.value;
        if (fkD.phone) ccM.phone = fkD.phone.value;
        if (fkD.email) ccM.email = fkD.email.value;
        const codeC = cc ? JSON.stringify({ name: cc.name, phone: cc.phone, email: cc.email }) : null;
        if (codeC !== (Object.keys(ccM).length ? JSON.stringify({ name: ccM.name, phone: ccM.phone, email: ccM.email }) : null)) FR.gap('order_contact', cc ? (Object.keys(ccM).length ? 'disagree' : 'model_missed') : 'missed', cc ? { name: cc.name, phone: cc.phone, email: cc.email } : null, ccM, frCtx);
        const whenM = chatOrderWhen(fkD), noteM = chatOrderNote(fkD);
        if (noteM) { setDriverNote(state.orderData, noteM); state.orderData.instructions_asked = true; console.log('[order] driver note from the time answer (model): ' + JSON.stringify(noteM)); }
        cc = Object.keys(ccM).length ? Object.assign(ccM, { rest: whenM || '' }) : null;
        if (!cc && whenM) { message = whenM; msgLower = message.toLowerCase(); console.log('[order] delivery time read by the model: ' + JSON.stringify(whenM)); }
        else if (!cc && !whenM) console.log('[order] the model read no contact change and no time in ' + JSON.stringify(message).slice(0, 60));
      }
      if (!cc && !fkD) {
        try {
          const fc = ((await FR.factsFor(message, { qa: isQA })) || {}).contact || null;
          const nmOk = fc && fc.name && fc.name.trim().split(/\s+/).length >= 2 && message.includes(fc.name);
          const phOk = fc && fc.phone && String(fc.phone).replace(/\D/g, '').length >= 10 && message.replace(/\D/g, '').includes(String(fc.phone).replace(/\D/g, '').slice(-10));
          if (nmOk || phOk) { cc = { name: nmOk ? fc.name.trim() : undefined, phone: phOk ? String(fc.phone) : undefined }; FR.gap('order_contact', 'missed', null, cc, frCtx); }
        } catch (e) {}
      }
      if (cc) {
        const was = { name: state.orderData.name, phone: state.orderData.phone, email: state.orderData.email };
        if (cc.name) state.orderData.name = cc.name;
        if (cc.phone) state.orderData.phone = cc.phone;
        if (cc.email) state.orderData.email = cc.email;
        state.savedCustomer = { name: state.orderData.name, phone: state.orderData.phone, email: state.orderData.email };
        saveFlowState();
        console.log('[order] contact changed with the delivery time: ' + JSON.stringify(was) + ' -> ' + JSON.stringify({ name: state.orderData.name, phone: state.orderData.phone, email: state.orderData.email }));
        if (cc.rest && cc.rest !== message) { message = cc.rest; msgLower = message.toLowerCase(); }
        if (!cc.rest || !/\d|\b(?:today|tomorrow|tonight|mon|tue|wed|thu|fri|sat|sun|noon|asap)/i.test(cc.rest)) {
          saveFlowState();
          const aC = 'Got it — ordering as ' + state.orderData.name + ', ' + state.orderData.phone + ', ' + state.orderData.email + '. What delivery date and time would you like?';
          return res.json({ text: aC, response: aC });
        }
      }
     } else if (!state.orderData.datetime_validated && !isInternalMsg) {
      // Every later answer to the date / time question is read by the model too (Dec 10, DC on Slack: only the first answer was;
      // "December 12th between 12-4p est" then went to the patterns alone and was re-asked four times).
      const fkT = await readChatOrder(message);
      const whenT = fkT ? chatOrderWhen(fkT) : '';
      if (fkT && fkT.instructions) { const noteT = chatOrderNote(fkT); if (noteT) { setDriverNote(state.orderData, noteT); state.orderData.instructions_asked = true; } }
      if (whenT) { console.log('[order] delivery time read by the model: ' + JSON.stringify(whenT) + ' (from ' + JSON.stringify(message.slice(0, 60)) + ')'); message = whenT; msgLower = message.toLowerCase(); }
     }
     if (!state.orderData.datetime_validated) {
      const askResp = await validateDeliveryTime(state, message, email, format, res);
      if (askResp) return askResp;
     } // end !datetime_validated — a validated replay skips parse+availability, keeps the stored window
      // New step: delivery instructions (buzzer/door code, loading dock, on-site contact).
      // agent.js already accepts delivery_instructions and sends it to the Bevvi API as
      // deliveryInstructions — the flow just never collected it.
      if (!state.orderData.instructions_asked) {
        state.orderData.instructions_asked = true;
        state.orderStep = 'instructions';
        saveFlowState();
        const askI = takeDeliveryConfirm(state) + 'Any delivery instructions for the driver? (e.g. buzzer or door code, loading dock, floor/suite, or an on-site contact) — or say "none".';
        return res.json({ text: askI, response: askI });
      }
      // Never present an unvalidated delivery time. If no ISO instant was produced (no
      // establishment to validate against, or validation skipped), do not fall through
      // to a summary that echoes the customer's raw words as if confirmed.
      if (!state.orderData.delivery_datetime_iso) {
        state.orderStep = 'details';
        saveFlowState();
        const askV = 'I couldn\'t confirm a delivery window for that time yet. Could you give me a specific date and time (e.g. "Sept 16 at 5pm")?';
        return res.json({ text: askV, response: askV });
      }
      return renderOrderSummary(state, email, format, res);
    }
    // Contact details already given this order (saved when the customer changed course
    // at confirm, or from the previous order): skip name/email/phone and go straight to
    // the date question. Used by every entry branch so no path re-asks.
    // `function`, not `const` arrow: it's called from order-entry branches ABOVE this
    // point, and a const isn't hoisted — real crash: "Cannot access 'contactKnownSkip'
    // before initialization" on "place the order" with a 2-item basket.
    // Contact from this conversation, else from the customer's last placed order (customer-contacts.js)
    // — savedCustomer alone was wiped by reset / idle expiry, so every order re-asked the name.
    function knownContact() {
      const sc = state.savedCustomer || {};
      if (sc.name && sc.phone) return sc;
      const stc = contacts.get(email);
      if (stc && stc.name && stc.phone) {
        state.savedCustomer = { name: stc.name, phone: stc.phone, email: stc.email || '' };
        console.log('[order] contact from the last placed order (saved ' + stc.savedAt + ')');
        return state.savedCustomer;
      }
      return sc;
    }
    // The name question. When a name is already known — this conversation, the last placed order, or
    // the channel profile's real name (Slack) — state it instead of asking; the customer can correct it
    // at the next step (recipient_email handles "no" / a different name). DC, Sep 29.
    function askNameStep() {
      const sc = state.savedCustomer || {}, stc = contacts.get(email) || {};
      const hit = [[sc.name, 'this conversation'], [stc.name, 'the last placed order'], [contacts.profileName(context && context.user_name), (format || 'channel') + ' profile']].find(c => c[0]);
      if (hit) {
        state.orderData.name = hit[0]; state.orderData.namePrefilled = hit[1];
        state.orderStep = 'recipient_email'; saveFlowState();
        console.log('[order] name prefilled from ' + hit[1] + ': ' + JSON.stringify(hit[0]) + ' — not asked');
        const a = 'I\'ll put the order under *' + hit[0] + '* (tell me if it should be someone else). What email should we use for the delivery recipient? (Reply "same" to use ' + (email || 'your account email') + '.)';
        return res.json({ text: a, response: a });
      }
      state.orderStep = 'name'; saveFlowState();
      const ask = 'What is your full name — the person placing the order? (first and last). If someone else will receive the delivery, you can give their contact in the delivery instructions later.';
      return res.json({ text: ask, response: ask });
    }
    function contactKnownSkip() {
      const sc = knownContact();
      if (!(sc.name && sc.phone)) return null;
      state.orderData.name = sc.name; state.orderData.phone = sc.phone;
      state.orderData.email = sc.email || email || ''; state.orderData.account_email = email || '';
      state.orderStep = 'details'; state.orderData.contactOffered = true;
      saveFlowState();
      console.log('[order] contact known — skipping name/email/phone');
      const a = 'Ordering as ' + sc.name + ', ' + sc.phone + ', ' + state.orderData.email + ' — tell me if any of that should change. What delivery date and time would you like?';
      return res.json({ text: a, response: a });
    }
    if (state.orderStep === 'confirm' && message === '__show_summary__') {
      // Re-entry summary: rebuild from the saved details so the customer can confirm or change.
      state.orderStep = 'details';            // the details block below builds the summary
      state.orderData.datetime_validated = true;
      message = state.orderData.delivery_datetime || 'x';
    }
    if (state.orderStep === 'confirm') {
      // CHANGE REQUEST at confirm: "add a red wine", "remove X", "swap", "change the
      // date". Real bug: any non-yes/no reply got a rigid 'shall I place the order?
      // (yes/no)' re-ask — a dead end at exactly the moment a customer notices something
      // missing. Exit the order flow (keeping name/phone/email/date so they're
      // pre-filled next time), acknowledge, and let the request go through normally.
      // classifier-assisted confirm: await the label at this decision point (~1s) and let it
      // steer which handler runs; the regexes remain as fallback.
      let cls = null;
      try {
        const { classifyIntent } = require('./classify-intent.js');
        const lastRc = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';
        const cr = await classifyIntent(message, { lastKind: 'yes_no', orderStep: 'confirm', basketSize: 0, lastQuestion: lastRc.slice(0, 160) });
        if (/^(llm|rule)/.test(cr.source) && cr.confidence >= 0.7) cls = cr.intent;
        console.log('[classify@confirm]', cls || ('none — ' + cr.intent + ' ' + cr.confidence.toFixed(2)), '[' + cr.source + ']');
      } catch (e) {}
      // CONTACT CHANGE at confirm: "use the phone number at X", "change my email to Y".
      // Real bug: there was NO handler for this — the classifier labeled it change_contact
      // (0.82) but the message fell to the generic re-confirm and nothing changed.
      const cleanMsgC = message.replace(/<tel:[^|>]*\|([^>]*)>/g, '$1').replace(/<mailto:[^|>]*\|([^>]*)>/g, '$1').replace(/<([^>]+)>/g, '$1');
      const wantsContactChange = /\b(change|update|use|switch|different|instead|correct|fix|make it|set)\b/i.test(cleanMsgC) && /\b(phone|number|cell|mobile|email|e-mail|name)\b/i.test(cleanMsgC);
      // THE MODEL DECIDES (rule 11; Dec 8, DC on Slack): "Name: Bill Zacchi / Phone: 914-262-5520 / email: kristi@..." at the
      // summary has no change verb, so the word pattern never fired and the order stayed under the saved contact. The turn
      // reader decides it is order details; the order reader reads the customer's name / phone / email (not an on-site contact).
      const detailsC = !yesWords.some(w => msgLower === w) && await modelDecides('order', sessionKey, message, c => readsIntent(c, 'order_details'), () => cls === 'change_contact' || wantsContactChange);
      const fkC = detailsC ? await readChatOrder(cleanMsgC) : null;
      if (fkC) {
        const changed = [], od = state.orderData, d10 = x => String(x || '').replace(/\D/g, '').slice(-10);
        if (fkC.name && fkC.name.value.split(/\s+/).length >= 2 && fkC.name.value.toLowerCase() !== String(od.name || '').toLowerCase()) { od.name = fkC.name.value; changed.push('name'); }
        if (fkC.phone && d10(fkC.phone.value) !== d10(od.phone)) { od.phone = d10(fkC.phone.value); changed.push('phone'); }
        if (fkC.email && fkC.email.value.toLowerCase() !== String(od.email || '').toLowerCase()) { od.email = fkC.email.value; changed.push('email'); }
        if (changed.length) {
          state.savedCustomer = { name: od.name, phone: od.phone, email: od.email };
          saveFlowState();
          let feesToo = false; try { feesToo = !!(TAXCMD.fees(message) || TAXCMD.read(message) || FR.feesShape(((await FR.factsFor(message, { qa: isQA })) || {}).fees)); } catch (e) {}
          console.log('[order] contact change at confirm (the model) -> ' + changed.join(',') + (feesToo ? ' — fees in the same message: the fee block shows the summary' : ''));
          if (!feesToo) return renderOrderSummary(state, email, format, res);
        } else console.log('[order] details at confirm — the model read no contact change');
      } else if ((cls === 'change_contact' || wantsContactChange) && !yesWords.some(w => msgLower === w) && !detailsC) {
        const phoneM = cleanMsgC.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
        const emailM = cleanMsgC.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        const nameM  = /\bname\b/i.test(cleanMsgC) ? cleanMsgC.match(/\bname\b\s*(?:to|is|:)?\s*([A-Z][a-zA-Z'-]+(?:\s+[A-Z][a-zA-Z'-]+)+)/) : null;
        const changed = [];
        if (phoneM && /\b(phone|number|cell|mobile|contact)\b/i.test(cleanMsgC)) { state.orderData.phone = phoneM[0].replace(/\D/g, ''); changed.push('phone'); }
        if (emailM && /\b(email|e-mail|mail)\b/i.test(cleanMsgC)) { state.orderData.email = emailM[0]; changed.push('email'); }
        if (nameM) { state.orderData.name = nameM[1].trim(); changed.push('name'); }
        if (changed.length) {
          state.savedCustomer = { name: state.orderData.name, phone: state.orderData.phone, email: state.orderData.email };
          saveFlowState();
          console.log('[order] contact change at confirm ->', changed.join(','));
          return renderOrderSummary(state, email, format, res);
        }
      }
      // TIME CHANGE at confirm — handled in-flow, not exited to the LLM. Real bug:
      // "change the delivery time to 3 pm tomorrow" exited the order flow and the LLM
      // replied "there's no delivery time set to change" — nothing re-asked the time.
      // Keep the order, keep contact details, re-validate the new time, re-render.
      // ADDRESS CHANGE at confirm. Real bug: with no change_address label the classifier
      // picked change_instructions and the whole sentence was STORED as the driver
      // instructions. An address change can mean a different store (different client and
      // catalog), so: re-check coverage, clear the delivery time (windows are per store),
      // and if the serving client changed, the basket must be rebuilt — say so honestly.
      const isAddrChange = cls === 'change_address' || (/\b\d{5}\b/.test(message) && (await modelDecides('order', sessionKey, message, c => readsIntent(c, 'address'), () => /\b(address|deliver to|delivery location|ship to)\b/i.test(message) && /\b(change|update|different|instead|use|switch|move)\b/i.test(message))));
      if (isAddrChange && !yesWords.some(w => msgLower === w)) {
        const newAddr = message.replace(/^.*?\b(address|deliver to|delivery location|ship to)\b\s*(to|is|:)?\s*/i, '').trim();
        const zm = (z => z ? [z, z] : null)(require('./address-extract.js').zipOf(newAddr));   // never a house number
        if (zm) {
          const prevCov = await checkStoreCoverage(state.zip);
          const cov = await checkStoreCoverage(zm[1]);
          if (!cov || !cov.store_count) {
            const rNo = 'I can\'t deliver to ' + zm[1] + ' yet — no store serves that zip. Keep the current address, or try a different one?';
            return res.json({ text: rNo, response: rNo });
          }
          const sameStore = prevCov && cov && prevCov.client === cov.client;
          const prevWhenA = { iso: state.orderData.delivery_datetime_iso, dt: state.orderData.delivery_datetime, win: state.orderData.delivery_window_display };
          state.address = newAddr; state.zip = zm[1]; state.addrConfirmed = true;
          state.orderData.delivery_datetime_iso = null; state.orderData.delivery_datetime = null; state.orderData.delivery_window_display = null; state.orderData.datetime_validated = false;
          state.savedDeliveryIso = null; state.savedDeliveryWindow = null; state.savedDeliveryLabel = null;
          const od0 = state.orderData;
          state.savedCustomer = { name: od0.name, phone: od0.phone, email: od0.email };
          if (od0.delivery_instructions && !/\b\d{5}\b/.test(od0.delivery_instructions)) state.savedInstructions = od0.delivery_instructions;
          console.log('[order] address change at confirm ->', newAddr, '| same store:', sameStore);
          // The SAME store (establishment) delivers to the new address: its windows are the same, so the time stays and the
          // summary is shown again (Nov 16, DC: the corrected address for a placed order re-asked the time).
          let estA = ''; try { estA = (JSON.parse(state.lastLineItems || '[]').find(li => li && li.establishmentId) || {}).establishmentId || ''; } catch (e) {}
          if (sameStore && prevWhenA.iso && cov.establishmentId && estA && cov.establishmentId === estA) {
            Object.assign(state.orderData, { delivery_datetime_iso: prevWhenA.iso, delivery_datetime: prevWhenA.dt, delivery_window_display: prevWhenA.win, datetime_validated: true, instructions_asked: true });
            state.orderStep = 'confirm'; saveFlowState();
            console.log('[order] address change at confirm — same store ' + estA + ', delivery time kept: ' + (prevWhenA.win || prevWhenA.dt));
            return renderOrderSummary(state, email, format, res);
          }
          if (sameStore) {
            state.orderStep = 'details'; saveFlowState();
            const rA = 'Delivery address updated to ' + newAddr + '. Delivery windows differ by address — what delivery date and time would you like?';
            return res.json({ text: rA, response: rA });
          }
          // Different store: the basket was built for the old one. Clear the order flow
          // and ask to rebuild rather than ship items the new store may not carry.
          state.orderStep = null; state.orderData = null; state.lastLineItems = '[]'; saveFlowState();
          const rB = 'Delivery address updated to ' + newAddr + '. That\'s served by a different store, so your basket needs to be rebuilt for it — tell me what you\'d like and I\'ll put it together again.';
          return res.json({ text: rB, response: rB });
        }
      }
      // INSTRUCTIONS CHANGE at confirm: "change the delivery instructions to X", "add a note:
      // X", "tell the driver X". Real bug: this matched the TIME-change pattern (it contains
      // "delivery" + "change") and asked for a time. Parse the new text, update, re-render.
      const isInstrChange = !yesWords.some(w => msgLower === w) && (await modelDecides('order', sessionKey, message, c => c.details_kind === 'instructions' && !readsIntent(c, 'proposal'), () => /\b(instruction|instructions|note|notes|tell the driver|driver should|for the driver)\b/i.test(message)));
      if (cls === 'change_instructions' || isInstrChange) {
        const newInstr = message.replace(/^.*?\b(instructions?|notes?|driver)\b\s*(to|:|-|—|should|is|are)?\s*/i, '').trim();
        setDriverNote(state.orderData, /^(none|no|nothing|remove|clear)\b/i.test(newInstr) ? '' : newInstr);
        state.savedInstructions = state.orderData.delivery_instructions;
        saveFlowState();
        console.log('[order] instructions change at confirm ->', JSON.stringify(state.orderData.delivery_instructions));
        return renderOrderSummary(state, email, format, res);
      }
      // Time change: require an explicit time/date word — "delivery" alone is not enough
      // (it also appears in "delivery instructions" / "delivery address").
      const isTimeChangeC = await modelDecides('order', sessionKey, message, c => c.details_kind === 'time' && !readsIntent(c, 'fees'), () => /\b(time|date|slot|window|when|\d{1,2}\s*(am|pm))\b/i.test(message) && /\b(change|different|instead|move|make it|update|reschedule|switch)\b/i.test(message) && !/\b(instruction|note|address)\b/i.test(message));
      if ((cls === 'change_time' || isTimeChangeC) && !yesWords.some(w => msgLower === w)) {
        const hasTime = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\bnoon\b|\bmidnight\b/i.test(message);
        state.orderData.delivery_datetime_iso = null; state.orderData.delivery_datetime = null;
        state.orderData.delivery_window_display = null; state.orderData.datetime_validated = false;
        state.orderStep = 'details';
        saveFlowState();
        console.log('[order] time change at confirm — re-validating in-flow; time in message:', hasTime);
        if (hasTime) {
          const stripped = message.replace(/\b(change|update|move|switch|reschedule)\b\s*(the|my)?\s*(delivery\s+)?(time|date|slot|window)?\s*(to|for)?\s*/i, '').trim();
          const askResp = await validateDeliveryTime(state, stripped, email, format, res);
          if (askResp) return askResp;
          state.orderData.instructions_asked = true;   // keep existing instructions
          return renderOrderSummary(state, email, format, res);
        }
        const askT = 'Sure — what delivery date and time would you like instead?';
        return res.json({ text: askT, response: askT });
      } else {
      // A FEE change at the confirm step ("change the service to 8 pct", "make delivery 0") stays in checkout: the fee block
      // below applies it and shows the order summary again (Nov 10, DC on Claude Code: the checkout was left and the reply
      // said "service charge 8% on the proposal").
      let feeAtConfirm = false; try { feeAtConfirm = !!(TAXCMD.fees(message) || TAXCMD.read(message)); } catch (e) {}
      // The model's reading counts too, as in the fee block below (Nov 16, DC on Slack: "make the delivery to 0" twice at the
      // summary — the fact reader read delivery_fee 0, the patterns didn't, the reply was "Please confirm" and the order went
      // out with $25 delivery). The fee block applies it (same FR reading, memoized).
      if (!feeAtConfirm && /\b(?:tax|tip|gratuity|service|delivery)\b/i.test(message)) {
        try { const fsC = FR.feesShape(((await FR.factsFor(message, { qa: isQA })) || {}).fees); if (fsC) { feeAtConfirm = true; console.log('[order] fee change at confirm read by the fact reader: ' + JSON.stringify(fsC)); } } catch (e) {}
      }
      if (feeAtConfirm) console.log('[order] fee change at confirm — checkout kept, the summary is shown again with it');
      let isChange0 = !feeAtConfirm && /\b(add|also|remove|drop|take out|swap|replace|change|instead|different|another|more|less|fewer|update|edit)\b/i.test(message) && !yesWords.some(w => msgLower === w);
      // Yes / no as WHOLE words (Nov 11, DC on Claude Code: "Can you find a cheaper la crema Pinot" contained "no" — pi-NO-t
      // — and was taken as a no; with a placed order being replaced, the summary was put straight back, so the question was
      // never answered. A substring "sure" in "I'm not sure" would have been a YES that places the order.)
      const wordIn = (list) => list.some(w => new RegExp('(?:^|[^a-z\']){1}' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z])', 'i').test(msgLower));
      // THE MODEL DECIDES (rule 11; turn-reader.js atConfirm): yes / no / a change / a question at the order summary. The word
      // patterns below are used only when there is no reading (timeout, switched off), and that is logged.
      const trC = feeAtConfirm ? null : await turnReading(sessionKey, message);
      const decC = trC ? require('./turn-reader.js').atConfirm(trC) : null;
      let saysNoC, saysYesC, isAskC;
      if (decC) {
        saysYesC = decC === 'yes'; saysNoC = decC === 'no'; isAskC = decC === 'question';
        if (decC === 'change') isChange0 = true; else isChange0 = false;
        console.log('[order] at the order summary the model read: ' + decC + ' (' + trC.intents.join('+') + (trC.ops.length ? ', ' + trC.ops.length + ' cart op(s)' : '') + ')');
      } else {
        if (!feeAtConfirm) console.log('[order] at the order summary — no model decision (' + (trC ? trC.intents.join('+') : 'no reading') + '), the word patterns decide');
        saysNoC = wordIn(noWords) || /\b(?:don'?t|do not|cancel|hold off|stop)\b/i.test(msgLower) || cls === 'confirm_no';
        saysYesC = !saysNoC && !/\bnot\s+(?:sure|ok|okay|yet)\b/i.test(msgLower) && (wordIn(yesWords) || /\b(?:place it|place the order|do it|yes please)\b/i.test(msgLower));
        // A question or a search at confirm leaves checkout like a change, so it gets answered (details kept for re-entry).
        isAskC = !feeAtConfirm && !isChange0 && !saysYesC && !saysNoC
          && (/\?\s*$/.test(message) || /^\s*(?:can|could|would|will|do|does|is|are|what|which|how|why|show|find|any|search|look)\b/i.test(message)
            || /\b(?:cheaper|less expensive|pricier|alternatives?|options?|recommend|suggest|instead)\b/i.test(message) || cls === 'recommend' || cls === 'product_query');
      }
      if (isAskC) { askAtConfirmTurn = true; console.log('[order] question at confirm — leaving checkout so it is answered: ' + JSON.stringify(message).slice(0, 80)); }
      const isChange = isChange0 || isAskC;
      if (feeAtConfirm) {
        // handled by the fee block below (orderStep stays 'confirm'; it re-renders the summary) — never a yes / no / reconfirm
      } else if (isChange) {
        const od0 = state.orderData || {};
        state.savedCustomer = { name: od0.name || (state.savedCustomer || {}).name || '', phone: od0.phone || (state.savedCustomer || {}).phone || '', email: od0.email || (state.savedCustomer || {}).email || '' };
        // A time-change at confirm ("change the delivery time", "make it 3 pm") must NOT
        // carry the old delivery instant into the fast-path; keep contact details, drop
        // the time so it's re-asked. An item change keeps everything.
        const isTimeChange = await modelDecides('order', sessionKey, message, c => c.details_kind === 'time' && !readsIntent(c, 'fees'), () => /\b(time|date|deliver(?:y)?\s+(?:time|date|slot|window)|when|earlier|later|tomorrow|today|am|pm)\b/i.test(message) && /\b(change|different|instead|move|make it|update)\b/i.test(message));
        if (od0.delivery_datetime_iso && !isTimeChange) { state.savedDeliveryIso = od0.delivery_datetime_iso; state.savedDeliveryWindow = od0.delivery_window_display || od0.delivery_datetime; state.savedDeliveryLabel = od0.delivery_date_label || ''; }
        else if (isTimeChange) { state.savedDeliveryIso = null; state.savedDeliveryWindow = null; state.savedDeliveryLabel = null; console.log('[order] time-change at confirm — contact kept, delivery time will be re-asked'); }
        if (od0.delivery_instructions) state.savedInstructions = od0.delivery_instructions;
        state.orderStep = null; state.orderData = null;
        saveFlowState();
        console.log('[order] change request at confirm — exiting order flow, details saved for re-entry');
        // Fall through: the message is handled as a normal request below (add/swap/etc.),
        // and the LLM is told to prompt for 'place the order' once done.
        context.order_change_note = isAskC
          ? 'The customer was at the order-confirmation step and asked a question instead of yes / no. Answer it now (search the catalog if it is about products or prices). Do not change the basket unless they ask. End with: "Say \'place the order\' when you\'re ready and I\'ll show the summary again."'
          : state.replacingOrder
          ? 'The customer asked to change their placed order #' + state.replacingOrder + ' (its items are back in the basket). Make exactly that change and list the basket. The updated order summary is added after your reply in code — do not ask them to say "place the order", and do not write a summary or totals of your own.'
          : 'The customer was at the order-confirmation step and asked for a change. Make the change, then say: "Done — say \'place the order\' when you\'re ready and I\'ll show the updated summary."';
      } else
      if (saysYesC) {
        state.orderStep = 'placing';
        saveFlowState();
        // Build place_order message for Rachel with all details
        const od = state.orderData;
        const nameParts = (od.name || '').split(' ');
        const firstName = nameParts[0] || '';
        const lastName = nameParts.slice(1).join(' ') || '';
        // Update line_items with correct qty
        let updatedLineItems = state.lastLineItems;
        if (updatedLineItems) {
          try {
            const items = typeof updatedLineItems === 'string' ? JSON.parse(updatedLineItems) : updatedLineItems;
            // Only overwrite qty for single-item orders where the customer was asked "how many".
            // Multi-item packages already carry per-line quantities — leave them untouched.
            if (od.qty && items.length === 1) {
              items.forEach(item => { item.qty = od.qty; item.quantity = od.qty; });
            } else {
              items.forEach(item => { item.qty = item.qty || item.quantity || 1; item.quantity = item.quantity || item.qty || 1; });
            }
            updatedLineItems = JSON.stringify(items);
          } catch(e) {}
        }
        // Lines with no catalog link (a hand-built quote given on any channel) are linked before placing — exact
        // matches only (line-resolve.js). Anything unmatched is asked about instead of sent: Bevvi refuses the
        // order otherwise, naming items the customer can't act on (Sep 29, Gen II Fund).
        try {
          const itemsR = JSON.parse(updatedLineItems || '[]');
          if (itemsR.some(LR.needsLink) && state.zip) {
            const rr = await LR.resolveLines(itemsR, (n, c) => catalogSearch(state.zip, n, c));
            if (rr.linked.length) { updatedLineItems = JSON.stringify(rr.items); state.lastLineItems = updatedLineItems; saveFlowState(); }
            if (rr.unresolved.length) {
              state.orderStep = 'confirm'; saveFlowState();
              console.log('[order] NOT placed — ' + rr.unresolved.length + ' line(s) not linked to the catalog, customer asked: ' + JSON.stringify(rr.unresolved.map(u => u.name)));
              const tU = 'Before I place this order I need you to confirm ' + (rr.unresolved.length === 1 ? 'one item' : rr.unresolved.length + ' items') + " I can't match exactly in this store's catalog:\n" +
                rr.unresolved.map(u => '• ' + u.name + ' — ' + u.reason + (u.options.length ? '. Closest: ' + u.options.join('; ') : '')).join('\n') +
                '\n\nWhich product should I use for ' + (rr.unresolved.length === 1 ? 'it' : 'each') + ' — or should I remove ' + (rr.unresolved.length === 1 ? 'it' : 'them') + '?';
              return res.json({ text: tU, response: tU });
            }
          }
        } catch (e) { console.log('[order] line linking failed (placing as is; Bevvi names any unlinked item): ' + e.message); }
        // Parse the address robustly. Real bug: a two-line address ("101 E 150th St" /
        // "Bronx, NY 10451") was stored with the line break collapsed to a space, so the
        // old comma-split produced city="NY 10451" and no state — Bevvi rejected it
        // ("should be street address, city, state zip"). State was also hardcoded 'NY',
        // which would break every Boston/Dallas/Scottsdale/Miami order.
        // Strip a conversational prefix here too — an address saved BEFORE the entry-time
        // strip existed still carried it ("streetAddress: 'address is 425 west 53rd st'").
        const addrRaw = String(state.address || '').replace(/\s+/g, ' ').replace(/^\s*(?:my |the |our )?(?:new |delivery |shipping )?address(?: is|:)?\s*/i, '').trim();
        let street = addrRaw, city = '', stateCode = '', zipc = state.zip || '';
        {
          // Comma before the city: unambiguous.
          let m = addrRaw.match(/^(.*?),\s*([A-Za-z .'-]+?)[,\s]+([A-Z]{2})[,\s]+(\d{5})(?:-\d{4})?\s*$/);
          if (m) { street = m[1].trim(); city = m[2].trim(); stateCode = m[3]; zipc = m[4]; }
          // "425 W 53rd St, NY, NY 10019": the comma-anchored city is the state code. Map
          // the common abbreviations to their city; otherwise leave it for the fallback.
          if (m && /^[A-Za-z]{2,3}$/.test(city)) { city = ({ NY: 'New York', NYC: 'New York', LA: 'Los Angeles', SF: 'San Francisco', DC: 'Washington' })[city.toUpperCase()] || ''; }
          if (!m || !city) {
            // No comma between street and city (a two-line address collapsed to one line):
            // split on the LAST street-suffix word, so "101 E 150th St Bronx" -> St | Bronx
            // and "1250 Broadway 2nd Floor New York" -> Floor | New York.
            m = addrRaw.match(/^(.*?)[,\s]+([A-Z]{2})[,\s]+(\d{5})(?:-\d{4})?\s*$/);
            if (m) {
              const pre = m[1].replace(/,\s*$/, ''); stateCode = m[2]; zipc = m[3];
              const SUFFIX = /\b(street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr|lane|ln|way|place|pl|court|ct|terrace|ter|parkway|pkwy|highway|hwy|broadway|floor|fl|suite|ste|apt|unit|#\d+)\.?\b/i;
              const words = pre.split(' '); let cut = -1;
              for (let i = words.length - 1; i >= 0; i--) { if (SUFFIX.test(words[i])) { cut = i; break; } }
              if (cut >= 0 && cut < words.length - 1) { street = words.slice(0, cut + 1).join(' '); city = words.slice(cut + 1).join(' '); }
              else { street = pre; }
            } else {
              const m2 = addrRaw.match(/^(.*?),\s*([^,]+?)\s*$/);
              if (m2) { street = m2[1].trim(); city = m2[2].trim(); }
            }
          }
        }
        const customerObj = {
          firstName: firstName,
          lastName: lastName,
          email: od.email || email,
          phone: od.phone,
          address: [street, city, [stateCode, zipc].filter(Boolean).join(' ')].filter(Boolean).join(', '),
          streetAddress: street,
          city: city,
          state: stateCode || 'NY',
          zipcode: zipc
        };
        console.log('[order] parsed address ->', JSON.stringify({ street, city, state: stateCode, zip: zipc }));
        const placeMsg = JSON.stringify({
          _system: 'place_order',
          line_items: updatedLineItems || '[]',
          customer: customerObj,
          account_email: od.account_email || email || '',   // top-level createCorpOrder email = the logged-in user
          tip_amount: typeof od.tip === 'number' ? od.tip : undefined,   // the customer's chosen tip (enforced in rachel.js)
          delivery_charge: typeof od.deliveryCharge === 'number' ? od.deliveryCharge : orderFeesFor(state).delivery,   // enforced in rachel.js
          service_charge_pct: typeof od.servicePct === 'number' ? od.servicePct : orderFeesFor(state).servicePct,
          delivery_datetime: od.delivery_datetime_iso || od.delivery_datetime,
          // The window as the customer approved it (real zone). Bevvi's raw window says "EST" even for SF — the LLM
          // quoted it in the "order placed" reply (Oct 5, DC: "2:00 PM - 3:00 PM EST" for a Pacific window).
          delivery_window: [od.delivery_date_label, od.delivery_window_display].filter(Boolean).join(', ') || od.delivery_datetime,
          delivery_instructions: od.delivery_instructions || '',
          company_name: od.company_name || '',   // only when the customer stated it (customerData.companyName; enforced in rachel.js)
          zip: state.zip,
          // The exact figures the customer just approved in the summary. The post-order
          // confirmation must quote THESE — the createCorpOrder response carries no tip
          // field, and the LLM was narrating "Tip: $0.00" against an approved $113.91.
          approved_totals: {
            product_total: od.productTotal, tax: od.tax, service: od.service, tip: od.tip,
            delivery: typeof od.deliveryCharge === 'number' ? od.deliveryCharge : orderFeesFor(state).delivery,   // the summary's figure (orderFeesFor). Real bug: a second `delivery: 0` key once overrode it
            grand_total: Math.round(((od.productTotal || 0) + (od.tax || 0) + (od.service || 0) + (od.tip || 0) + (typeof od.deliveryCharge === 'number' ? od.deliveryCharge : orderFeesFor(state).delivery)) * 100) / 100
          }
        });
        // Full, untruncated log of exactly what we hand to the LLM for placement — the
        // tool-call log is sliced and orderData is cleared on success, which left no way
        // to tell whether a field (e.g. delivery_instructions) was dropped or never given.
        console.log('[order] place_order payload:', JSON.stringify({ delivery_datetime: od.delivery_datetime, delivery_datetime_iso: od.delivery_datetime_iso, delivery_instructions: od.delivery_instructions, name: od.name, phone: od.phone, items: (JSON.parse(updatedLineItems || '[]')).length }));
        const fp2 = fingerprint(placeMsg);
        state.lastFingerprint = fp2;
        const gbrainCtx = email ? await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '') : '';
        context.saved_zip = state.zip;
        const addrRule2 = '\n\n## DELIVERY\nZip: ' + state.zip + '. Address: ' + state.address + '. Age and address verified.\n\n## ORDER INSTRUCTION\nThe user message contains a JSON system instruction. Parse it and immediately call ShoppingAgent with intent=place_order using the line_items, customer, delivery_datetime, delivery_instructions and zip from the JSON (pass delivery_instructions through verbatim, even if empty). Do not ask for any more information. In your confirmation reply, state the delivery time exactly as delivery_window (with its time zone) — never convert or relabel it. In your confirmation reply, quote the amounts from approved_totals EXACTLY (product total, tax, service charge, tip, grand total) — never recompute them; the tip is the customer\'s choice and may be $0.00. Label the delivery line "Estimated delivery: $' + (typeof state.orderData.deliveryCharge === 'number' ? state.orderData.deliveryCharge : orderFeesFor(state).delivery).toFixed(2) + '" and the service line with approved_totals.service (the customer approved these); the API response does not include these figures and the customer already approved them.';
        const orderOutput = await callRachel({ sessionKey, message: placeMsg, context, format, gbrainContext: gbrainCtx, addressRule: addrRule2, email, alreadyConfirmed: true });
        // Persist the customer's contact details for repeat orders. GBrain stores no
        // name/phone, so the previous successful order is the only source — without
        // this every order re-asked name and phone from scratch.
        if (od.name || od.phone) {
          state.savedCustomer = { name: od.name || '', phone: od.phone || '', email: od.email || email || '' };
        }
        state.orderStep = null;
        state.orderData = null;
        saveFlowState();
        // A reopened order was placed again: the earlier one can't be cancelled via the API,
        // so say plainly which payment link to use (in code — not left to the LLM).
        const poR = state.placedOrder;
        if (poR && poR.replaces && Date.now() - poR.placedAt < 5 * 60 * 1000 && !poR.replaceNoted) {
          poR.replaceNoted = true; saveFlowState();
          const note = poR.replaces_paid ? '\n\nThis updated order replaces your earlier order #' + poR.replaces + '.'
            : '\n\nThis updated order replaces your earlier order #' + poR.replaces + ' — please pay only the new link above, not the earlier one.';
          return res.json({ text: orderOutput + note, response: orderOutput + note });
        }
        return res.json({ text: orderOutput, response: orderOutput });
      } else if (saysNoC) {
        state.orderStep = null;
        state.orderData = null;
        // A "no" to a replacement order: nothing is placed and the placed order stays as it was — the replace summary is
        // never put back on this or a later reply (Nov 11: DC's "No" re-showed the same summary).
        const wasReplacing = state.replacingOrder;
        if (wasReplacing) { state.replacingOrder = null; state.replaceSnap = null; console.log('[order-change] replacement of ' + wasReplacing + ' declined — nothing placed, the order stays as it was'); }
        saveFlowState();
        const cancel = wasReplacing ? 'No problem — I won\'t place it, and order #' + wasReplacing + ' stays as it was. Your cart is still here: tell me what to change, or ask for a proposal.'
          : 'No problem! Would you like to make any changes, or is there anything else I can help with?';
        return res.json({ text: cancel, response: cancel });
      } else {
        // Re-show confirmation
        const od = state.orderData;
        if (!od.grandTotal) {
          // No computed total means the summary never rendered; render it now instead of
          // asking the customer to confirm '$0.00'.
          return renderOrderSummary(state, email, format, res);
        }
        let itemCountRC = 1; try { itemCountRC = JSON.parse(state.lastLineItems || '[]').length || 1; } catch (e) {}
        const reconfirm = 'Please confirm — shall I place this order (' + itemCountRC + ' item' + (itemCountRC === 1 ? '' : 's') + ', $' + (od.grandTotal || 0).toFixed(2) + ' estimated)? Reply yes to place it, no to cancel, or tell me what to change.';
        return res.json({ text: reconfirm, response: reconfirm });
      }
      } // end non-time-change branch
    }

    // ── Order state machine ────────────────────────────────────────────────────
    // ── Proposal state machine ──────────────────────────────────────────────
    const proposalTriggers = ['generate a pdf', 'generate the pdf', 'generate proposal', 'generate a proposal',
      'generate the proposal', 'pdf proposal', 'create a proposal', 'create the proposal', 'make a proposal',
      'make the proposal', 'send a proposal', 'send the proposal', 'build a proposal', 'get me a proposal',
      'want a proposal', 'want the proposal'];
    // Also any "<verb> ... proposal/pdf" within a few words ("no.. send ME the proposal first", "can you prepare a
    // proposal", "email me the pdf"), unless negated. Real bug (Sep 30, DC): "send me the proposal" matched no
    // phrase; the LLM generated it with an invented client name and replied "<url|Download proposal>" (no link).
    // "porposal" / "propsal" / "proposl" are the same word (Nov 11, DC: "create a porposal with a 8% service charge" missed
    // the in-code flow; the model made a PDF with no client and the default fees).
    const PROPOSAL_ASK = /\b(?:generate|create|make|send|build|get|want|need|prepare|draft|give|share|email|do)\b[^.?!\n]{0,24}?\b(?:proposal|porposal|propsal|proposl|propasal|prposal|pdf)\b|^\W*(?:the\s+|a\s+)?(?:proposal|pdf)(?:\s+please)?\W*$/i;
    const PROPOSAL_NOT = /\b(?:don'?t|do not|no need|not yet|without|skip)\b[^.?!\n]{0,20}\b(?:proposal|pdf)\b/i;
    // the wording here only proposes; the model's reading just below decides both ways (no ask -> off; an ask -> on unless the
    // message carries its own item list) — rule 11
    let isProposalTrigger = proposalTriggers.some(t => msgLower.includes(t)) || (PROPOSAL_ASK.test(message) && !PROPOSAL_NOT.test(message) && !/\?\s*$/.test(message.replace(/\b(?:can|could|would) you\b.*$/i, '')));
    // An EMAIL that carries its own item list ("send a revised proposal with what you can cover" under 10+ lines) is a
    // quote request: the list is built and the PDF made in code with the client from the subject and the date from the
    // email (the [quote-pdf] path) — never the step-by-step flow. Real bug (Oct 2, DC's Goody thread, after the age
    // gate): the flow reloaded an older saved basket from gbrain and asked "client?" then "date?", both in the email.
    // QA never hit it: QA identities have no saved basket, so they always took the list path.
    const emailListAsk = (/^email-/.test(sessionKey) || !!(context && context.email_subject))
      && String(message).split(/\n/).filter(l => /^\s*(?:[-•*·]|\d+\s*(?:x|×)\s+\S)/i.test(l) || /\S.*\s[–—-]\s*\d{1,4}\s*(?:x\s*)?(?:bottles?|btls?|cans?|cases?|packs?)\b/i.test(l)).length >= 3;   // "Sauvignon Blanc – 10 bottles" too (Nov 14, Eterra)
    // A complaint that mentions the proposal is not a proposal ask (Nov 25, DC on Slack: "you read wrong from the pdf proposal
    // attached" got "What is the client or company name?"). feedback.js unhappyIn = the complaint wording.
    // The model reads whether this is a complaint / a proposal ask (fact reader, Nov 25 — DC: "move all the command parsing to
    // LLM"); the patterns decide only when the model gave no reading.
    { const frP = (await FR.factsFor(message, { qa: isQA }).catch(() => null)) || null;
      const complaintP = frP ? !!frP.complaint : !!require('./feedback.js').unhappyIn(message);
      const askP = frP ? !!frP.proposal_request : isProposalTrigger;
      if (isProposalTrigger && !state.proposalStep && complaintP && !askP) { console.log('[proposal] NOT a proposal ask — the message is a complaint' + (frP ? ' (model)' : '') + ': ' + JSON.stringify(String(message).slice(0, 100))); isProposalTrigger = false; }
      else if (frP && isProposalTrigger && !askP && !state.proposalStep) { console.log('[proposal] NOT a proposal ask — the model read no request for a proposal: ' + JSON.stringify(String(message).slice(0, 100))); FR.gap('proposal_request', 'disagree', true, false, frCtx); isProposalTrigger = false; }
      // A model-only reading starts the step-by-step flow only when the message names a proposal / quote / PDF and carries
      // no item list of its own (Nov 27 nightly, 12 scenarios): "Please send a quote for the items below" + lines (email: the
      // [quote-pdf] path builds + attaches it), "Rebuild it with only: ..." (the list builder; the model read complaint +
      // proposal), "create a beverage menu/package" + a brief (the build) all got "How many bottles?" / "client name?".
      else if (frP && !isProposalTrigger && askP && !state.proposalStep && !state.orderStep
        && (!(await modelDecides('proposal', sessionKey, message, c => readsIntent(c, 'proposal') && !readsIntent(c, 'product_list', 'event_request'), () => /\b(?:propos\w*|porposal|propsal|proposl|pdf|quote|quotation)\b/i.test(message))) || OW.ownListCount(message) >= 2 || (frP.adds || []).length >= 2
            // bare product lines too (Sean's "Menu:" list of ALL-CAPS lines, no bullets or counts): 4+ short lines that are
            // not a question, a greeting / sign-off or a "Label: value" field
            || String(message).split(/\r?\n/).map(l => l.trim()).filter(l => l && l.split(/\s+/).length <= 9 && !/[?:]\s*$|^\S[^:]{0,30}:\s|^(?:hi|hello|hey|dear|thanks|thank you|best|regards|cheers)\b/i.test(l) && /[a-z]{3}/i.test(l)).length >= 4)) {
        console.log('[proposal] model read a proposal ask — NOT started in code: ' + (/\b(?:propos\w*|porposal|propsal|proposl|pdf|quote|quotation)\b/i.test(message) ? 'the message carries its own item list (built first)' : 'no proposal / quote / PDF word in the message') + ': ' + JSON.stringify(String(message).slice(0, 100)));
      }
      else if (frP && !isProposalTrigger && askP && !state.proposalStep && !state.orderStep) { console.log('[proposal] proposal ask read by the model: ' + JSON.stringify(String(message).slice(0, 100))); FR.gap('proposal_request', 'missed', false, true, frCtx); isProposalTrigger = true; }
    }
    if (isProposalTrigger && editReaderPdf) { console.log('[proposal] the edit reader already regenerated the PDF this turn — no second proposal flow'); isProposalTrigger = false; }
    // A list request that ALSO asks for the PDF is built first, on every channel (rule 11: the model reads product_list). Dec 11
    // (staging, email "Please quote: 5 bottles Haku Vodka 750ml, 5 bottles Mi Campo ..., Client is Foodie For All ... Please send a
    // PDF proposal."): one line, no bullets -> the line pattern missed the list, the proposal step took the turn on an empty basket
    // and asked "How many bottles would you like on the proposal?", then "What is the client or company name?".
    const listFirst = isProposalTrigger && !emailListAsk && !state.proposalStep && !state.orderStep
      && (await modelDecides('proposal-list-first', sessionKey, message, c => readsIntent(c, 'product_list'), () => false));
    // set when this message's items are built / picked first: a fee in it is kept, it never makes the PDF from the old basket
    let proposalBuildFirst = false;
    if (isProposalTrigger && (emailListAsk || listFirst) && !state.proposalStep) { console.log('[proposal] ' + (emailListAsk ? 'email' : 'message') + ' with its own item list — ' + 'the list is built first' + ' (no step-by-step flow)'); isProposalTrigger = false; proposalBuildFirst = true; }
    // A proposal ask that PICKS / ADDS a product ("can you create a proposal for Mionetto Prosecco — 750 mL?" right after
    // Rachel listed Proseccos) goes to the model first: it adds the product, then makes the PDF from the live basket. Dec 16
    // (DC's Liquid Lab forward, email): the in-code flow asked "client name?" with the pick dropped, the next reply's product
    // ("Santa Margherita ...") was taken as the client, and the PDF printed a bottle the customer never chose. Also when
    // Rachel is waiting on the client / date: a product pick there is not the answer. The edit reader's own change wins.
    if (isProposalTrigger && !emailListAsk && !listFirst && !editReaderDone && !state.orderStep
        && (await modelDecides('proposal-pick-first', sessionKey, message,
          c => readsIntent(c, 'pick_option') || (c.ops || []).some(o => ['add', 'add_new', 'replace'].includes(o.op)), () => false))) {
      console.log('[proposal] the message picks / adds a product — the model adds it first, then the PDF' + (state.proposalStep ? ' (was waiting on ' + state.proposalStep + ')' : ''));
      isProposalTrigger = false; proposalBuildFirst = true;
      if (state.proposalStep) { state.proposalStep = null; state.proposalData = null; saveFlowState(); }
    }
    // A proposal ask that also changes the basket ("Change Corona Light to 1 case ... then regenerate the KPMG proposal") or
    // that accepts changes Rachel just offered ("Yes sounds good with the choices and create a proposal" after "Shall I go
    // with Kendall-Jackson ...?") goes to the model: it makes the changes, then the PDF from the live basket. The in-code
    // path printed the unchanged basket (Nov 13, DC: connector KPMG x2, email Eterra quote) — proposal-edits.js.
    let proposalEditsFirst = false;
    // (the edit reader already made this message's basket changes: the proposal flow takes the live basket)
    if (!editReaderDone && !state.proposalStep && !state.orderStep && (isProposalTrigger || state.lastProposalUrl)) {
      let lnPE = 0; try { lnPE = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      if (lnPE) {
        const PE = require('./proposal-edits.js');
        const edPE = PE.editsIn(message), accPE = PE.acceptsOffer(message, (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '');
        if (edPE.length || accPE) {
          proposalEditsFirst = true;
          if (isProposalTrigger) { isProposalTrigger = false; console.log('[proposal] in-code PDF NOT made — ' + (edPE.length ? 'the request also changes the basket: ' + JSON.stringify(edPE) : 'it accepts the changes Rachel offered') + ' — the model makes them, then the PDF'); }
        }
      }
    }
    // An EVENT BRIEF that also asks for the proposal ("I need an event proposal/menu ... 15 people, 2 hours, $27 a person"),
    // with no package in this conversation yet: the package is built FIRST, then the proposal flow asks the client (Nov 9,
    // DC: the flow went straight to "client name?" and made the PDF from an earlier chat's saved basket).
    if (isProposalTrigger && !state.proposalStep && !state.lastProposalUrl) {
      let linesNow = 0; try { linesNow = JSON.parse(state.lastLineItems || '[]').length; } catch (e) {}
      const BRIEF_GUESTS = /\b\d+\s*(?:people|guests|ppl|persons|attendees|pax|heads?)\b|\bheadcount\s*[:\-]?\s*\d+/i;
      const guestsIn = t => MF.flag('guest count stated', t, x => +x.guests > 0, () => BRIEF_GUESTS.test(t), { qa: isQA });   // the model reads it (rule 11)
      let briefCats = await MF.eventDrinkCats(message, { qa: isQA }), briefGuests = await guestsIn(message);
      // "send the new proposal" with an empty cart and the event brief given earlier in THIS conversation
      // (state.originalRequest): that brief is built first, then the proposal (Nov 10, DC: "How many bottles would you
      // like on the proposal?" right after the brief).
      if (!linesNow && !(briefCats && briefGuests) && state.originalRequest && !state.pendingAddOffer
          && (await MF.eventDrinkCats(state.originalRequest, { qa: isQA })) && (await guestsIn(state.originalRequest))) {
        console.log('[proposal] empty cart — building the event brief from earlier in this conversation first: ' + JSON.stringify(state.originalRequest.slice(0, 80)));
        message = state.originalRequest.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); msgLower = message.toLowerCase();
        briefCats = await MF.eventDrinkCats(message, { qa: isQA }); briefGuests = true;
      }
      if (!linesNow && briefCats && briefGuests) {
        isProposalTrigger = false;
        const dB = (require('./event-date.js').proposalRequestFields(message) || {}).date || require('./event-date.js').findEventDateIn(message) || '';
        state.proposalAfterBuild = { date: dB, at: Date.now() }; saveFlowState();
        console.log('[proposal] event brief with no package yet — building the package first, then the proposal' + (dB ? ' (event date ' + dB + ')' : ''));
      }
    }
    if (isProposalTrigger && !proposalTriggers.some(t => msgLower.includes(t))) console.log('[proposal] request recognised: ' + JSON.stringify(message).slice(0, 80));
    // An explicit proposal request ALWAYS restarts the flow. Previously it was ignored
    // whenever a step was already in progress (`&& !state.proposalStep`), so a request
    // that crashed mid-flow left proposalStep stuck (e.g. 'qty') and the customer's next
    // "generate a proposal" fell into the stale handler and asked "how many bottles?".
    // An unambiguous re-request should never be swallowed by leftover state.
    // A change to the client or event date of a proposal the customer already has: applied in code and the PDF
    // regenerated through the date step below (event-date.js parseProposalFieldEdit). Real bug (Oct 1, Sean):
    // "remove the 'thanks Rache' from the date and send back an updated PDF" went to the LLM, which replied that no
    // PDF had been generated and asked for the client and date again.
    // Options in the PDF (proposal-options.js): a proposal request that asks for them sets the flag for this session;
    // "without the options" clears it. On a proposal already sent, "include the options in the pdf" regenerates it.
    const PO = require('./proposal-options.js');
    // "take out the alternatives" right after a proposal counts without the word "proposal" (Nov 13, connector: it went to
    // quote-edits as a product, "Not in the quote, so nothing to change: alternatives"). "Do not show any options EVER in a
    // proposal" is also kept as the customer's preference (customer-prefs.js) and holds for every later proposal.
    const optMsg = message.replace(/^Options listed in the PDF:.*$/gim, '');
    const noOptPref = require('./customer-prefs.js').saysNoOptions({ email, client: state.savedClientName || '' });
    let asksOptions = (isProposalTrigger || /\b(?:proposal|pdf|quote)\b/i.test(optMsg)) && PO.wantsOptions(optMsg);
    if (asksOptions && noOptPref && !/\b(?:include|add|show|list)\b[^.?!\n]{0,20}\b(?:options|alternatives)\b/i.test(optMsg)) { console.log('[options] NOT added — the customer\'s preference is no options in a proposal'); asksOptions = false; }
    const dropOptions = (state.proposalWithOptions || state.lastProposalUrl || noOptPref) && (/\b(?:proposal|pdf|quote)\b/i.test(optMsg) || state.lastProposalUrl) && PO.dropsOptions(optMsg)
      && /\b(?:options?|alternatives?|choices)\b/i.test(optMsg);
    if (noOptPref && state.proposalWithOptions && !asksOptions) { state.proposalWithOptions = false; console.log('[options] off — the customer\'s preference is no options in a proposal'); }
    if (asksOptions && !state.proposalWithOptions) { state.proposalWithOptions = true; console.log('[options] the proposal will list the options shown' + (state.shownOptions ? ': ' + state.shownOptions.groups.map(g => g.label).join(', ') : ' (none shown yet)')); }
    if (dropOptions) { const had = state.proposalWithOptions; state.proposalWithOptions = false; console.log('[options] options left out of the proposal (customer asked' + (had ? '' : '; none were on') + ')'); }
    let pfHandled = false;   // the request words ("send back an updated PDF") must not restart the flow below
    if (state.lastProposalUrl && !state.proposalStep && !state.orderStep && !proposalEditsFirst) {
      let pfLines = []; try { pfLines = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      let pf = pfLines.length >= 1 ? require('./event-date.js').parseProposalFieldEdit(message, state.savedEventDate) : null;
      // The CLIENT is the model's reading (fact reader "client"; rule 11). Dec 11 (DC's email): "Change the company name is the proposal
      // to Foodie For All" -> the pattern took "the proposal to Foodie For All" and the PDF was billed to it. The pattern's client is
      // used only when the model gave no reading (logged); a client the model reads with no pattern match is the edit too.
      if (pfLines.length >= 1 && !isInternalMsg) {
        const frPF = await FR.factsFor(message, { qa: isQA, force: true }).catch(() => null);
        const mC = frPF ? String(frPF.client || '').trim() : null;
        const pC = pf && pf.client ? pf.client : '';
        if (frPF === null) { if (pC) console.log('[proposal] client edit: no model reading — the pattern\'s ' + JSON.stringify(pC) + ' (fallback)'); }
        else if (mC && mC.length <= 80 && mC !== String(state.savedClientName || '')) {
          const trPF = await readTurn(sessionKey, message);
          if (pC || !trPF || readsIntent(trPF, 'proposal', 'order_details')) {
            if (pC && pC !== mC) console.log('[proposal] client edit: the model read ' + JSON.stringify(mC) + ', the pattern ' + JSON.stringify(pC) + ' — the model decides');
            pf = Object.assign(pf || {}, { client: mC });
          }
        } else if (pC) {
          console.log('[proposal] client edit: the pattern read ' + JSON.stringify(pC) + ', the model read ' + (mC ? 'the same client' : 'no client') + ' — the model decides');
          delete pf.client; if (pf.date === undefined) pf = null;
        }
      }
      // A message carrying its own drinks list (a new brief: "Client: Acme / Event Date: ... / Menu: - 2 btls of ...") is a
      // new request, never a client / date edit of the sent PDF (Nov 11: the old proposal came back renamed, menu ignored).
      if (pf && (isCountedList(message) || String(message).split('\n').filter(l => /^\s*(?:[-•*·]|\d+\s*(?:x|×)\s+\S)/i.test(l)).length >= 2)) { console.log('[proposal] field edit NOT applied — the message carries its own drinks list (a new request): ' + JSON.stringify(pf)); pf = null; }
      if (!pf && pfLines.length >= 1 && (asksOptions || dropOptions)) pf = {};   // same client + date, options added/removed
      if (pf) {
        console.log('[proposal] field edit on the sent proposal: ' + JSON.stringify(pf) + ' (was client ' + JSON.stringify(state.savedClientName || '') + ', date ' + JSON.stringify(state.savedEventDate || '') + ') — regenerating in code');
        if (pf.client) state.savedClientName = pf.client;
        if (pf.date !== undefined) state.savedEventDate = pf.date;
        state.proposalData = { qty: null, client_name: state.savedClientName || '', event_date: state.savedEventDate || '' };
        state.proposalStep = 'date';
        message = state.savedEventDate || 'skip';
        pfHandled = true;
      }
    }
    // BUDGET CHANGE on a built package = the package re-priced to it, in code, every channel; a proposal already sent is remade.
    // Real (Dec 11, DC's email "Last Minute Request"): "change the budget to 15 a person and change the service charge to 8% and
    // delivery is free" took the fee step below and the budget was dropped; "Change the budget to $15 a person, not $20" went to
    // the model, which printed the same $2,402.53 basket on a new PDF (generate_proposal) and said it was over. The model reads
    // the budget (fact reader) and what the message is (turn reader); the code fits the current basket to it (budget-fit.js: counts
    // and the customer's own products kept). New guests / hours in the same message change the counts: the package is rebuilt.
    if (!isInternalMsg && !pfHandled && !state.proposalStep && !state.orderStep && state.step === 'ready' && state.zip && !cartEmpty(state) && state.eventParams) {
      const epB = state.eventParams, fB = (await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {};
      const ppB = +((fB.budget || {}).per_person) || 0, gB = +fB.guests || +epB.guests || +((state.eventMemo || {}).guests) || 0;
      const totB = ppB ? Math.round(ppB * gB) : (+((fB.budget || {}).total) || 0);
      if (ppB || (fB.budget && fB.budget.total)) {
        const trB = await readTurn(sessionKey, message);
        let namedB = []; try { namedB = JSON.parse(epB.named_products || '[]') || []; } catch (e) {}
        const resizeB = (+fB.guests > 0 && +fB.guests !== +epB.guests) || (+fB.hours > 0 && +fB.hours !== +epB.hours);
        const ownBrief = (fB.drink_types || []).length || (fB.cocktails || []).length || fB.serving_mix || fB.quantity_order;
        const no = !trB ? 'no turn reading' : !(totB >= 150) ? (ppB && !gB ? 'no guest count for a per-person budget' : 'under the $150 minimum')
          : fB.item_changes || (fB.adds || []).length || trB.ops.length ? 'the message also changes products'
          : ownBrief ? 'the message describes its own event / order'
          : !fB.budget_change ? 'the model read no budget change'
          : readsIntent(trB, 'product_list', 'new_order', 'saved_basket', 'place_order', 'pick_option', 'cancel', 'address') ? 'the model read ' + trB.intents.join('+')
          : readsIntent(trB, 'order_details') && ((trB.facts || {}).date || (trB.facts || {}).time) ? 'the message also gives delivery details'
          : resizeB && !(namedB.length || epB.intent === 'menu_build') ? 'no event request to rebuild from' : '';
        if (no) console.log('[budget-change] NOT applied in code — ' + no + ' (budget read: ' + JSON.stringify(fB.budget) + ')');
        else {
          const feeSaidB = applyFeeCommands(state, message, FR.feesShape(fB.fees));
          const hB = +fB.hours || 0, sumB = () => { let l = []; try { l = JSON.parse(state.lastLineItems || '[]') || []; } catch (e) {} return Math.round(l.reduce((t, li) => t + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0) * 100) / 100; };
          const before = sumB(), usdB = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
          console.log('[budget-change] ' + (ppB ? '$' + ppB + ' per person x ' + gB + ' guests = ' : '') + '$' + totB + ' — the ' + (resizeB ? 'package is rebuilt (new guests / hours)' : 'basket is fitted to it') + ' in code (product total was $' + before.toFixed(2) + ', fees ' + JSON.stringify(state.proposalOpts || {}) + ')');
          state.composedReplyTurn = true;
          let okB = false, urlB = '', pdfFail = false, swapsB = [];
          try {
            if (resizeB) {
              const inpB = { intent: epB.intent || 'custom_list', zip: state.zip, email: email || '', budget: totB, _paramChange: { budget: totB, guests: +fB.guests || null, hours: hB || null } };
              if (gB) inpB.guests = gB;
              if (hB || epB.hours) inpB.hours = hB || epB.hours; else if (epB.drinks_per_person) inpB.drinks_per_person = epB.drinks_per_person;
              if (epB.categories) inpB.categories = epB.categories;
              if (namedB.length) inpB.named_products = namedB;
              state.builtTotals = null;
              await callRachel({ sessionKey, message, context, format, gbrainContext: '', addressRule: '', email, scripted: { name: 'ShoppingAgent', input: inpB } });
              okB = !!state.builtTotals && !cartEmpty(state);
            } else {
              const targetB = require('./budget-fees.js').productBudget(totB, Object.assign({ client_name: clientOfState(state) }, state.proposalOpts || {}, state.taxExempt ? { tax_exempt: true } : {}));
              const bk0 = JSON.parse(state.lastLineItems || '[]');
              const ft = await require('./budget-fit.js').fit(bk0, targetB, async (words, category, min, max) => {
                const r = await callShoppingTool('product_query', { queries: [{ name: words, category: category === 'spirits' ? 'liquor' : category, limit: 40, min_price: Math.round(min * 100) / 100, max_price: Math.round(max * 100) / 100 }], zip: state.zip, email: 'line-resolve@getbevvi.com' });
                return ((r && r.results) || []).flatMap(x => x.products || []);
              }, { mixed: bk0.some(li => li && (li.category === 'mixer' || li.role === 'modifier')) });
              swapsB = ft.swaps; okB = true;
              if (swapsB.length) {
                state.lastLineItems = JSON.stringify(ft.items);
                packageCache[makeCacheKey(email, state.zip, state.lastFingerprint)] = state.lastLineItems;
                state.shownOptions = null; events.action('updated_basket');
                try { saveBasket(email, state.lastLineItems, '', format || 'slack').catch(() => {}); } catch (e) {}
              }
              state.eventParams = Object.assign({}, state.eventParams, { budget: totB });
              saveFlowState();
            }
          } catch (e) { okB = false; console.log('[budget-change] error: ' + e.message); }
          const itB = JSON.parse(state.lastLineItems || '[]');
          if ((okB || feeSaidB) && state.lastProposalUrl) {
            try { urlB = await quotePdf(state, itB, String(state.savedClientName || '').trim(), state.savedEventDate || '', 0); } catch (e) { pdfFail = true; console.log('[budget-change] PDF FAILED (basket kept, customer told): ' + e.message); }
          }
          const grandB = estimateFor(state, sumB()).grand, budB = ppB ? usdB(ppB) + ' a person (' + usdB(totB) + ' for ' + gB + ' guests)' : usdB(totB);
          const over = Math.round((grandB - totB) * 100) / 100;
          console.log('[budget-change] ' + (okB ? (resizeB ? 'rebuilt' : 'fitted, ' + swapsB.length + ' line(s) changed') : 'FAILED — basket unchanged') + ': product total $' + before.toFixed(2) + ' -> $' + sumB().toFixed(2) + ', grand total $' + grandB.toFixed(2) + ' vs budget $' + totB + (over > 0 ? ' — OVER by $' + over.toFixed(2) : ''));
          const missB = okB && resizeB ? ((events.ctx() || {}).unmatched || []) : [];
          const leadB = (okB ? (resizeB || swapsB.length ? 'Done — I re-priced the package to your budget of ' : 'Your budget is now ') + budB + (feeSaidB ? ', with ' + feeSaidB : '') + '.'
              : (feeSaidB ? 'Done — ' + feeSaidB + '. ' : '') + 'I couldn\'t re-price the drinks to ' + budB + ' just now, so they are unchanged — please send the budget again in a moment.')
            + (okB && gB ? ' The estimated total is ' + usdB(grandB) + ', about ' + usdB(Math.round(grandB / gB * 100) / 100) + ' a person with tax, service, tip and delivery.' : '')
            + (okB && !resizeB && over < -Math.max(100, totB * 0.1) ? ' It comes in under the budget on purpose: every bottle is already at the top of what suits an event, and the remaining ~' + usdB(Math.round(-over)) + ' would only buy luxury bottles.' : '')
            + (okB && over > 0 ? ' That is still ' + usdB(over) + ' over the budget — tell me if you\'d like fewer bottles or a line taken out.' : '')
            + (missB.length ? ' Not available at this store right now: ' + missB.join(', ') + '.' : '')
            + (swapsB.length ? '\n\nSwapped (same quantities):\n' + swapsB.map(w => '• ' + w.from.name + ' ($' + (parseFloat(w.from.price) || 0).toFixed(2) + ') → ' + w.qty + 'x ' + w.to.name + ' ($' + (parseFloat(w.to.price) || 0).toFixed(2) + ')').join('\n') : okB && !resizeB ? ' I left the drinks as they are.' : '');
          if (okB && !urlB && !pdfFail && isProposalTrigger) {   // a first proposal asked for with the budget: the flow below makes it from the new basket
            state.composedReplyTurn = false; state.proposalPrefix = leadB; saveFlowState();
          } else {
            saveFlowState();
            const rB = leadB + '\n\n' + basketTotalsText(state, itB, format) + (urlB ? '\n\nYour updated PDF proposal is attached: ' + urlB : '')
              + (pdfFail ? '\n\nI couldn\'t regenerate the PDF just now — reply "send the proposal" and I\'ll try again.' : '')
              + (urlB ? '' : '\n\nWould you like to place the order, get a PDF proposal, or make any changes?');
            return res.json({ text: rB, response: rB });
          }
        }
      }
    }
    // Tax set to $0 ("the tax should be 0", "Estimated tax (10%): $79.16 is 0", "tax exempt") and the delivery address
    // left off the proposal ("take out the delivery address from the proposal"): kept for the session and applied in
    // code — every estimate, the order summary and the PDF (regenerated when one was sent). Real (Oct 5, DC): the LLM
    // zeroed the tax on one PDF only, the next estimate and PDF had 10% again; "take out the address" was refused.
    let taxCmd = TAXCMD.read(message);
    const addrCmd = await MF.decide('proposal address', await MF.factsOf(message, { qa: isQA }), x => (x.proposal_options && ['hide', 'show'].includes(x.proposal_options.address)) ? x.proposal_options.address : null, () => TAXCMD.proposalAddress(message));
    let feeCmd = TAXCMD.fees(message);   // "tax to 8.8875%", "tip $50 flat", "delivery $0" (Oct 13, Sean)
    // The model's reading of the fees when the code's patterns found none (fact-reader.js): same path from here on.
    if (!taxCmd && !feeCmd && !isInternalMsg) {   // the model's fee reading, whatever the wording (rule 11)
      const fsM = FR.feesShape(((await FR.factsFor(message, { qa: isQA })) || {}).fees);
      if (fsM) {
        FR.gap('fees', 'missed', null, fsM, frCtx);
        if (fsM.tax_rate === 0) { taxCmd = 'zero'; delete fsM.tax_rate; }
        feeCmd = Object.keys(fsM).length ? fsM : null;
      }
    } else if (feeCmd) {
      const fsM = FR.feesShape(((await FR.factsFor(message, { qa: isQA })) || {}).fees);
      const diff = fsM ? Object.keys(feeCmd).filter(k => fsM[k] != null && Math.abs(fsM[k] - feeCmd[k]) > 1e-9) : [];
      if (diff.length) { FR.gap('fees', 'disagree', feeCmd, fsM, frCtx); for (const k of diff) feeCmd[k] = fsM[k]; console.log('[fact-reader] fees: the model\'s reading is used for ' + diff.join(', ')); }
      // Part of the fees read by the code, the rest only by the model ("service 8% and no gratuity"): the rest is added.
      const extra = fsM ? Object.keys(fsM).filter(k => feeCmd[k] == null && !(k === 'tip_rate' && feeCmd.tip_amount != null) && !(k === 'tip_amount' && feeCmd.tip_rate != null) && !(k === 'tax_rate' && taxCmd)) : [];
      if (extra.length) { const add = {}; for (const k of extra) add[k] = fsM[k]; FR.gap('fees', 'missed', feeCmd, add, frCtx); Object.assign(feeCmd, add); }
    }
    // A fee inside a build request (an event brief's "Delivery charge: $0" line, or a message the classifier filed as a
    // build) is kept for the session and the request goes on to be built — the fee never takes the turn. Real (Nov 10,
    // DC on claude.ai): the replayed brief got "Noted — delivery $0.00 ... Your cart is empty right now" and no menu.
    // Lines that only SET a fee ("Adjust the tax to: 8.8875%", "Tip: $50") are the fee command, not an event brief's fields
    // (proposal-fee-adjustments failed nightly Nov 10-14: three "Adjust the X to:" lines read as a brief, fees kept quietly).
    const feeBriefLines = String(message).split('\n').filter(l => /^\s*(?:[-•*]\s*)?[A-Za-z][\w /&'()-]{1,30}:\s*\S/.test(l)
      && !/^\s*(?:[-•*]\s*)?(?:(?:adjust|change|set|make|update)\s+(?:the\s+)?)?(?:sales\s+)?(?:tax|tip|gratuity|service(?:\s+(?:charge|fee))?|delivery(?:\s+(?:fee|charge|cost))?)(?:\s+(?:rate|amount))?(?:\s+to)?\s*:/i.test(l)).length;
    // proposalBuildFirst: the message's own list / pick is built first (Dec 16, DC: "a proposal for 36 bottles of Mionetto ...
    // make the delivery charge as free" -> the fee step remade the PDF from the old Santa Margherita basket and took the turn).
    const feeInBuild = (taxCmd || feeCmd) && !addrCmd && !pfHandled && !state.proposalStep && !state.orderStep
      && (proposalBuildFirst || feeBriefLines >= 3 || (clsSeen && /^(build_package|custom_list|menu_build|event|recommend)/.test(clsSeen.intent) && clsSeen.confidence >= 0.8));
    if (feeInBuild) {
      if (taxCmd) { state.taxExempt = taxCmd === 'zero'; state.proposalOpts = Object.assign({}, state.proposalOpts || {}, { tax_exempt: state.taxExempt }); }
      if (feeCmd) {
        const po3 = Object.assign({}, state.proposalOpts || {});
        if (feeCmd.tip_amount != null) delete po3.tip_rate; if (feeCmd.tip_rate != null) delete po3.tip_amount;
        if (feeCmd.tax_rate != null) { po3.tax_exempt = feeCmd.tax_rate === 0; state.taxExempt = feeCmd.tax_rate === 0; }
        state.proposalOpts = Object.assign(po3, feeCmd);
      }
      state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: state.proposalOpts });
      saveFlowState();
      console.log('[fees] set from a build request (' + (proposalBuildFirst ? 'its items are built first' : feeBriefLines >= 3 ? feeBriefLines + ' field lines' : 'classifier ' + clsSeen.intent) + ') — the request is built, the fee does not take the turn: ' + (feeCmd ? TAXCMD.feesText(feeCmd) : 'tax ' + taxCmd));
    }
    if ((taxCmd || addrCmd || feeCmd) && !feeInBuild && !pfHandled && !state.proposalStep && (!state.orderStep || state.orderStep === 'confirm')) {
      if (taxCmd) {
        state.taxExempt = taxCmd === 'zero';
        state.proposalOpts = Object.assign({}, state.proposalOpts || {}, { tax_exempt: state.taxExempt });
        state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: state.proposalOpts });
      }
      if (addrCmd) state.proposalHideAddress = addrCmd === 'hide';
      if (feeCmd) {
        const po2 = Object.assign({}, state.proposalOpts || {});
        if (feeCmd.tip_amount != null) delete po2.tip_rate; if (feeCmd.tip_rate != null) delete po2.tip_amount;
        if (feeCmd.tax_rate != null) { po2.tax_exempt = feeCmd.tax_rate === 0; state.taxExempt = feeCmd.tax_rate === 0; }
        state.proposalOpts = Object.assign(po2, feeCmd);
        state.eventParams = Object.assign({}, state.eventParams || {}, { proposalOpts: state.proposalOpts });
        console.log('[fees] proposal fees set: ' + TAXCMD.feesText(feeCmd) + ' -> ' + JSON.stringify(feeArgs(state.proposalOpts)));
      }
      saveFlowState();
      const said = [taxCmd ? (taxCmd === 'zero' ? 'tax is set to $0' : 'the estimated 10% tax is back') : '', feeCmd ? TAXCMD.feesText(feeCmd) + ' on the proposal' : '', addrCmd ? (addrCmd === 'hide' ? 'the delivery address is left off the proposal' : 'the delivery address is back on the proposal') : ''].filter(Boolean).join(' and ');
      console.log('[tax/address] ' + said + ' (' + JSON.stringify(message).slice(0, 60) + ')' + (state.lastProposalUrl ? ' — proposal regenerated' : ''));
      if (state.orderStep === 'confirm' && (taxCmd || feeCmd)) {
        // The order summary reads the session fees (orderFeesFor); a tip set here replaces the tip chosen at checkout.
        if (feeCmd && state.orderData && feeCmd.tip_amount != null) state.orderData.tipChoice = { amount: feeCmd.tip_amount };
        else if (feeCmd && state.orderData && feeCmd.tip_rate != null) state.orderData.tipChoice = { pct: Math.round(feeCmd.tip_rate * 10000) / 100 };
        saveFlowState();
        const preC = 'Done — ' + said.replace(/ on the proposal/g, '') + ' on your order.';
        const _jC = res.json.bind(res);
        res.json = (payload) => { try { if (payload && typeof payload.text === 'string') { payload.text = preC + '\n\n' + payload.text; if (typeof payload.response === 'string') payload.response = payload.text; } } catch (e) {} return _jC(payload); };
        return renderOrderSummary(state, email, format, res);
      }
      let tl = []; try { tl = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
      if (state.lastProposalUrl && tl.length) {
        state.proposalPrefix = 'Done — ' + said + '.';
        state.proposalData = { qty: null, client_name: state.savedClientName || '', event_date: state.savedEventDate || '' };
        state.proposalStep = 'date';
        message = state.savedEventDate || 'skip';
        pfHandled = true;
      } else if (isProposalTrigger) {
        // A fee in the proposal ask itself ("create a proposal with a 8% service charge"): kept, and the proposal flow
        // goes on — the PDF reply opens with what was set (Nov 11, DC on Claude Code: three PDFs at 10% for one request).
        state.proposalPrefix = 'Done — ' + said + '.';
        console.log('[fees] set with a proposal request — the proposal flow continues (' + said + ')');
      } else if (!tl.length) {
        // Nothing to apply it to yet (Nov 10, DC: "Done — delivery $0.00 on the proposal" on a fresh conversation with no
        // cart and no proposal). The setting is kept for this conversation's proposal; the reply says so plainly.
        console.log('[tax/address] no cart and no proposal in this conversation — setting kept for the next proposal (' + said + ')');
        const rNo = 'Noted — ' + said.replace(/ on the proposal/g, '') + ' will be used on your proposal. Your cart is empty right now, so there\'s no proposal to update yet. What would you like — the drinks, or the event details?';
        return res.json({ text: rNo, response: rNo });
      } else {
        const rTx = 'Done — ' + said + '.' + (tl.length ? '\n\n' + basketTotalsText(state, tl, format) : '') + '\n\nWould you like to place the order, or get a PDF proposal?';
        return res.json({ text: rTx, response: rTx });
      }
    }
    if (isProposalTrigger && !pfHandled && state.proposalStep) {
      console.log('[proposal] explicit re-request while proposalStep=' + state.proposalStep + ' — resetting stale flow');
      state.proposalStep = null;
      state.proposalData = null;
      saveFlowState();
    }
    if (isProposalTrigger && !pfHandled) {
      const caps = getCapabilities(format);
      if (!caps.can_generate_proposal) {
        // Capability disabled — never start the real proposal state machine. Let Rachel
        // respond naturally instead of a canned message (channel restriction is in her prompt).
        let gbrainContextPB = '';
        if (email && !skip_gbrain) {
          gbrainContextPB = await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '');
        }
        const addressRulePB = `\n\n## DELIVERY ADDRESS\nZip: ${state.zip}. Address: ${state.address}. Use this zip for ALL ShoppingAgent calls. NEVER ask about address or age — both are already confirmed.\n\n## AGE\nCustomer is verified 21+. Never ask for age.`;
        const outputPB = await callRachel({ sessionKey, message, context, format, gbrainContext: gbrainContextPB, addressRule: addressRulePB, email });
        return res.json({ text: outputPB, response: outputPB });
      }
      // Skip the quantity question when a real basket already exists — each item already
      // has its own specified quantity, so a single "how many bottles" number doesn't apply
      // and would incorrectly overwrite per-item quantities in a multi-item order.
      // state.lastLineItems may have been cleared by cache invalidation since it was last set,
      // so reload it from the persisted GBrain basket first if it's currently empty.
      if (!state.lastLineItems && email) {
        try {
          const { getPackage } = require('./gbrain.js');
          const reloadedBasket = await getPackage(email, format || 'slack', /^email-/.test(sessionKey) ? 0 : BASKET_IDLE_HOURS);
          if (reloadedBasket) {
            state.lastLineItems = typeof reloadedBasket === 'string' ? reloadedBasket : JSON.stringify(reloadedBasket);
          }
        } catch(e) {}
      }
      let existingItemCount = 0;
      if (state.lastLineItems) {
        try {
          const existingItems = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems) : state.lastLineItems;
          existingItemCount = Array.isArray(existingItems) ? existingItems.length : 0;
        } catch(e) {}
      }
      if (existingItemCount >= 1) {   // a one-line basket too (Oct 5, DC: 44 prosecco -> the LLM said "ready" with no PDF)
        // Issue C fix: if client name AND event date were already collected for an
        // earlier proposal in this session, don't re-ask — reuse them and go straight
        // to generating. The customer can still say "change the client/date" to update.
        // Fill what the customer already gave before asking (Oct 2, DC: "Goody alcohol order" + "ideally by Tue 10/6"
        // in the first email, and Rachel asked "What is the client or company name?" then "What is the event date?").
        // The client / date stated in this very request win ("a proposal for Liquid Labs, event date December 5" —
        // F-0034: Rachel asked "What is the client or company name?" with both in the message).
        let reqF = require('./event-date.js').proposalRequestFields(message);
        // The client / date this message states, as the model read them, when the code's patterns missed (fact-reader.js).
        {
          const lfP = (await FR.factsFor(message, { qa: isQA })) || {};
          const dM = lfP.event_date ? require('./event-date.js').normalizeEventDate(String(lfP.event_date), new Date()) : null;
          // the model's reading wins where both read one (Nov 25, DC: "move all the command parsing to LLM"); disagreements logged
          if (lfP.client && String(lfP.client).trim() !== String((reqF && reqF.client) || '').trim()) { FR.gap('client', reqF && reqF.client ? 'disagree' : 'missed', reqF && reqF.client || null, String(lfP.client).trim(), frCtx); reqF = Object.assign({}, reqF || {}, { client: String(lfP.client).trim() }); }
          if (dM && dM.date && dM.text !== ((reqF && reqF.date) || '')) { FR.gap('event_date', reqF && reqF.date ? 'disagree' : 'missed', reqF && reqF.date || null, dM.text, frCtx); reqF = Object.assign({}, reqF || {}, { date: dM.text }); }
        }
        if (reqF) {
          if (reqF.client) state.savedClientName = reqF.client;
          if (reqF.date) { state.savedEventDate = reqF.date; state.eventDateNone = false; }
          console.log('[proposal] from the request: ' + JSON.stringify(reqF));
        }
        // The model's reading of the EARLIER messages (state.eventMemo, fact reader) before any pattern: Dec 15, DC's ezCater
        // forward said "*Date:* 12/16" and named "Google/Alphabet Inc." — the model read both on the first email, the
        // patterns missed the date and guessed "Last Minute" from the subject, and Rachel asked "What is the event date?".
        {
          const emP = state.eventMemo || {}, tpP = state.threadPrefill || {};
          if (emP.client && (!state.savedClientName || (state.savedClientName === tpP.client && state.savedClientName !== emP.client))) {
            console.log('[proposal] client from the model\'s reading of the conversation: ' + JSON.stringify(emP.client) + (state.savedClientName ? ' (the code guessed ' + JSON.stringify(state.savedClientName) + ' — the model decides)' : ''));
            state.savedClientName = tpP.modelClient = emP.client;
          }
          if (emP.event_date && !state.savedEventDate && !state.eventDateNone) {
            state.savedEventDate = emP.event_date; console.log('[proposal] event date from the model\'s reading of the conversation: ' + JSON.stringify(emP.event_date));
          }
        }
        if (!state.savedClientName) {   // an explicit "Client:" line beats a guess from the subject
          const labC = require('./email-subject.js').clientLabeledIn(message) || require('./email-subject.js').clientLabeledIn(state.originalRequest || '');
          if (labC) { state.savedClientName = labC; console.log('[proposal] client from a "Client:" line: ' + JSON.stringify(labC)); }
        }
        if (!state.savedClientName) {
          const subjC = require('./email-subject.js').clientFromSubject(state.emailSubject || (context && context.email_subject) || '');
          if (subjC) { state.savedClientName = subjC; console.log('[proposal] client from the email subject: ' + JSON.stringify(subjC)); }
        }
        if (!state.savedClientName) {
          const fwC = require('./email-subject.js').clientFromForward(state.originalRequest || '') || require('./email-subject.js').clientFromForward(message);
          if (fwC) { state.savedClientName = fwC; console.log('[proposal] client from the forwarded email\'s company: ' + JSON.stringify(fwC)); }
        }
        if (!state.savedEventDate && /^email-/.test(String(sessionKey))) {   // the newest date the customer's emails give (whole thread)
          const tD = threadEventDate(sessionKey);
          if (tD) { state.savedEventDate = tD.date; state.eventDateNone = false; console.log('[proposal] event date from the email thread (' + (tD.emailsBack ? tD.emailsBack + ' email(s) back' : 'this email') + '): ' + JSON.stringify(tD.date)); }
        }
        if (!state.savedEventDate && state.originalRequest) {
          const dO = require('./event-date.js').findEventDateIn(state.originalRequest);
          if (dO) { state.savedEventDate = dO; console.log('[proposal] event date from the original request: ' + JSON.stringify(dO)); }
        }
        if (state.savedClientName && (state.savedEventDate || state.eventDateNone)) {
          // Falls through to the 'date' handler below. Real bug (Oct 1, DC): this fell into the single-item
          // path after the if-block, which reset proposalStep to 'qty' and asked "How many bottles?" for a
          // 15-line basket — every second proposal in a session.
          console.log('[proposal] ' + existingItemCount + '-line basket, reusing client ' + JSON.stringify(state.savedClientName) + ' + date ' + JSON.stringify(state.savedEventDate));
          state.proposalData = { qty: null, client_name: state.savedClientName, event_date: state.savedEventDate || '' };
          state.proposalStep = 'date';
          message = state.savedEventDate || 'none';
        } else {
          state.proposalStep = 'client';
          state.proposalData = { qty: null };
          saveFlowState();
          const ask = state.savedClientName
            ? 'What is the event date?'
            : 'What is the client or company name?';
          if (state.savedClientName) { state.proposalData.client_name = state.savedClientName; state.proposalStep = 'date'; }
          return res.json({ text: ask, response: ask });
        }
      } else {
        if (state.lastDetectedQty && state.lastDetectedQty > 0) {
          state.proposalStep = 'client';
          state.proposalData = { qty: state.lastDetectedQty };
          saveFlowState();
          const ask = 'What is the client or company name?';
          return res.json({ text: ask, response: ask });
        }
        // An empty cart and a bare proposal ask ("send the new proposal") names no product to count: say there's nothing
        // to put on it (Nov 10, DC: "How many bottles would you like on the proposal?" on an empty cart).
        const BARE_PROPOSAL_ASK = /^\W*(?:(?:can|could|would) you\s+|please\s+|ok(?:ay)?[,\s]+)?(?:send|generate|create|make|build|get|give|share|email|do|prepare|draft|redo)?\s*(?:me|us)?\s*(?:the|a|an|my|our)?\s*(?:new|updated|revised|another|fresh)?\s*(?:pdf\s+)?(?:proposal|pdf|quote)(?:\s+(?:again|now|please|pdf))?\W*$/i;
        let shownBP = []; try { shownBP = JSON.parse(state.lastShownProducts || '[]'); } catch (e) {}
        if (!existingItemCount && !state.pendingAddOffer && !shownBP.length && (await modelDecides('proposal', sessionKey, message, c => readsIntent(c, 'proposal') && !c.ops.length && !readsIntent(c, 'product_list', 'event_request', 'search', 'edit_basket'), () => BARE_PROPOSAL_ASK.test(String(message).trim())))) {
          console.log('[proposal] empty cart, bare proposal ask — nothing to put on a proposal: ' + JSON.stringify(String(message).slice(0, 60)));
          state.proposalStep = null; state.proposalData = null; saveFlowState();
          const rE = "Your cart is empty right now, so there's nothing to put on a proposal yet. Tell me what you'd like — the drinks, or the event details (guests, hours, budget) — and I'll build it and make the PDF.";
          return res.json({ text: rE, response: rE });
        }
        console.log('[proposal] ' + existingItemCount + '-line basket — asking the bottle count');
        state.proposalStep = 'qty';
        state.proposalData = {};
        saveFlowState();
        const ask = 'How many bottles would you like on the proposal?';
        return res.json({ text: ask, response: ask });
      }
    }
    if (state.proposalStep === 'qty') {
      const qtyMatch = message.match(/\b(\d+)\b/);
      state.proposalData.qty = qtyMatch ? parseInt(qtyMatch[1]) : 1;
      state.proposalStep = 'client';
      saveFlowState();
      const ask = 'What is the client or company name?';
      return res.json({ text: ask, response: ask });
    }

    // A re-issued command ("generate the pdf", "proposal") or an explicit skip is NOT an
    // answer to the client/date question. Real bug: the customer replied "generate the
    // pdf" to both prompts and the state machine stored that literal text as the client
    // name and event date (PDF showed "—"), and would have remembered it for the rest of
    // the session. Treat it as "proceed with this field blank" and never persist it.
    // An answer typed with its label ("Event Date: TBD", "Client: Premier 360") is the value after the label; TBD is
    // no date. Real (Oct 30, Sean): the PDF printed "Event date: Event Date: TBD".
    if (state.proposalStep === 'client' || state.proposalStep === 'date') {
      // A fee given with the answer ("12th Nov 2026, The Service charge is 8%" — Nov 11, DC: the PDF printed 10%) is kept
      // for this proposal and every later one; the answer itself (the date / the client) is still read from the message.
      const saidPF = applyFeeCommands(state, message);
      if (saidPF) {
        state.proposalPrefix = (state.proposalPrefix ? state.proposalPrefix + ' ' : '') + 'Done — ' + saidPF + ' on the proposal.';
        message = String(message).replace(/[,;.]?\s*(?:and\s+)?(?:with\s+)?(?:a\s+)?\d+(?:\.\d+)?\s*%\s*(?:service(?:\s+(?:charge|fee))?|tax|tip)\b[^,;\n]*$/i, '').replace(/[,;.]?\s*(?:and\s+)?(?:the\s+|a\s+|with\s+(?:a\s+)?)?(?:service(?:\s+(?:charge|fee))?|sales\s+tax|tax|tip|gratuity|delivery(?:\s+(?:fee|charge|cost))?)\b[^,;\n]*$/i, '').trim() || message;
        console.log('[proposal] fee in the ' + state.proposalStep + ' answer (' + saidPF + ') — the answer read as ' + JSON.stringify(message));
      }
      // Slack bold and a note after an arrow are not the answer (Nov 25, DC on Slack: "Compass Group → you should have read it
      // from the pdf" was billed as the client, and "*Client:* Compass Group" printed "* Compass Group")
      { const cutA = String(message || '').replace(/[*_~`]/g, '').replace(/\s*(?:→|->|-&gt;|=>|—>)\s*.*$/s, '').trim();
        if (cutA && cutA !== String(message).trim()) { console.log('[proposal] answer cleaned: ' + JSON.stringify(String(message).trim().slice(0, 80)) + ' -> ' + JSON.stringify(cutA)); message = cutA; } }
      const unl = String(message || '').replace(/^\s*(?:(?:the\s+)?(?:event\s+)?date|client(?:\s+name)?|company(?:\s+name)?)\s*(?:is\s*:?|:|-|–)\s*/i, '');
      if (unl !== message && unl.trim()) { console.log('[proposal] answer label removed: ' + JSON.stringify(message.trim()) + ' -> ' + JSON.stringify(unl.trim())); message = unl; }
    }
    const isNonAnswer = (m) => /^\s*(generate|create|make|build)\b.*(pdf|proposal|quote)|^\s*(proposal|pdf|quote|skip|none|n\/a|na|no|-|tbd|tba|to be (?:determined|decided|confirmed)|not (?:sure|decided|set) yet|unknown)\s*\.?\s*$/i.test(m || '');
    // A basket change typed at the client question is not a client name. Real (Nov 13, DC on Claude Code): "Make it 3 x 12
    // blue moon" became the client — the PDF was billed to "Make it 3 x 12 blue moon" and the Blue Moon stayed at 1. The
    // flow steps aside; the change is made as usual, and the next proposal ask starts at the client again.
    if (state.proposalStep === 'client' && !isNonAnswer(message) && !proposalTriggers.some(t => msgLower.includes(t))) {
      const edC = require('./proposal-edits.js').editsIn(message);
      if (edC.length || (await modelDecides('proposal', sessionKey, message, c => c.ops.length > 0 || readsIntent(c, 'edit_basket', 'product_list'), () => /^\W*(?:make (?:it|them|that)|change|add|remove|replace|swap|switch|update|increase|reduce|drop|take out)\b/i.test(message)
          || /\b\d+\s*(?:x|×)\s*\d+\b|\b\d+\s*(?:x|×)\s+[a-z]|\b\d+\s+(?:cases?|bottles?|btls?|packs?)\b/i.test(message)))) {
        console.log('[proposal] client answer NOT taken — it changes the basket: ' + JSON.stringify(message.slice(0, 80)) + ' — the proposal flow steps aside');
        state.proposalStep = null; state.proposalData = null; saveFlowState();
      }
    }
    if (state.proposalStep === 'client') {
      if (isNonAnswer(message)) {
        state.proposalData.client_name = '';
      } else {
        // Strip any date that might be in the client name
        state.proposalData.client_name = message.split(',')[0].trim();
        // Persist durably so later proposals in this session don't re-ask (Issue C).
        state.savedClientName = state.proposalData.client_name;
      }
      // A date the email thread / the original request gives is known too — never asked (Nov 14, DC's HI USA forward: the
      // email said "the requested delivery date is Thursday, November 19th" and Rachel asked "What is the event date?").
      if (!state.savedEventDate && !state.eventDateNone) {
        const tDc = threadEventDate(sessionKey), oDc = !tDc && state.originalRequest ? require('./event-date.js').findEventDateIn(state.originalRequest) : '';
        if (tDc || oDc) { state.savedEventDate = tDc ? tDc.date : oDc; console.log('[proposal] event date from ' + (tDc ? 'the email thread' : 'the original request') + ': ' + JSON.stringify(state.savedEventDate) + ' — not asked'); }
      }
      // If the event date is already known from an earlier proposal, skip asking again.
      if (state.savedEventDate || state.eventDateNone) {   // "none" is an answer too: never asked again (Oct 5, DC)
        state.proposalData.event_date = state.savedEventDate || '';
        state.proposalStep = 'date';
        // Re-dispatch into the date handler with the remembered value.
        message = state.savedEventDate || 'none';
      } else {
        state.proposalStep = 'date';
        saveFlowState();
        const ask = 'What is the event date?';
        return res.json({ text: ask, response: ask });
      }
    }
    if (state.proposalStep === 'date') {
      if (isNonAnswer(message)) {
        state.proposalData.event_date = ''; state.eventDateNone = true;
      } else {
        state.eventDateNone = false;
        const ed = require('./event-date.js').normalizeEventDate(message);
        if (ed.changed) console.log('[proposal] event date ' + JSON.stringify(message.trim()) + ' -> ' + JSON.stringify(ed.text) + ' (' + ed.why + ')');
        state.proposalData.event_date = ed.text;
        state.savedEventDate = state.proposalData.event_date;
      }
      state.proposalStep = 'generating';
      // Load basket now before building summary
      if (email && !state.lastLineItems) {
        try {
          const { getPackage } = require('./gbrain.js');
          const basket = await getPackage(email, format || 'slack', /^email-/.test(sessionKey) ? 0 : BASKET_IDLE_HOURS);
          if (basket) {
            state.lastLineItems = typeof basket === 'string' ? basket : JSON.stringify(basket);
            console.log('[proposal] basket loaded:', state.lastLineItems.slice(0,80));
          }
        } catch(e) {}
      }
      saveFlowState();
      const pd = state.proposalData;
      let existingItemsForProposal = [];
      if (state.lastLineItems) {
        try {
          existingItemsForProposal = typeof state.lastLineItems === 'string' ? JSON.parse(state.lastLineItems) : state.lastLineItems;
          if (!Array.isArray(existingItemsForProposal)) existingItemsForProposal = [];
        } catch(e) {}
      }
      const isMultiItemProposal = existingItemsForProposal.length >= 1;   // any basket: built in code (one line too)
      // A basket proposal is generated IN CODE from the basket (generate_proposal, no LLM) and the reply, with the
      // real link, is written here. Real bug (Sep 30, DC): the LLM, handed "generate a proposal", stopped to ask about
      // La Crema — already replaced two turns earlier — and before that replied "<url|Download proposal>" with no URL.
      if (isMultiItemProposal) {
        try {
          const po = (state.eventParams && state.eventParams.proposalOpts) || {};
          if (Object.keys(po).length) console.log('[proposal] options injected into generate_proposal (in code):', JSON.stringify(po));
          const altOpts = state.proposalWithOptions ? PO.buildOptions(state.shownOptions, existingItemsForProposal, basketLineFor) : [];
          if (state.proposalWithOptions) console.log('[options] ' + (altOpts.length ? 'listed in the PDF: ' + altOpts.map(o => o.label + ' -> ' + o.alternatives.map(a => a.name).join(' / ')).join(' | ') : 'asked for, but none were shown in this session — the reply says so'));
          const reqP = { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_proposal', arguments: Object.assign({
              line_items: JSON.stringify(existingItemsForProposal), client_name: pd.client_name || '', event_date: pd.event_date || '', email, channel: format || 'slack',
              notes: state.address && !state.proposalHideAddress ? 'Delivery: ' + state.address + '.' : '' }, altOpts.length ? { options: JSON.stringify(altOpts) } : {}, po.tax_exempt ? { tax_exempt: true } : {}, feeArgs(po), po.totals_only ? { totals_only: true } : {}, po.hide_subtotals ? { hide_subtotals: true } : {}) } }) };
          // A dropped connection ("fetch failed") is retried once before the LLM fallback (F-0021: the fallback's
          // reply had no basket lines and no in-code PDF checks).
          let rrP;
          try { rrP = await fetch(STAGING.SA_URL, reqP); } catch (e) {
            console.log('[proposal] in-code generation: ' + e.message + ' — retrying once');
            rrP = await fetch(STAGING.SA_URL, reqP);
          }
          const rtP = await rrP.text(); const rlP = rtP.split('\n').find(l => l.startsWith('data:'));
          const rP = rlP ? JSON.parse(JSON.parse(rlP.replace('data:', '').trim()).result.content[0].text) : null;
          if (rP && rP.success && rP.download_url) {
            state.lastProposalUrl = rP.download_url; state.proposalStep = null; state.proposalData = null;
            if (pd.client_name) state.savedClientName = pd.client_name;
            saveFlowState(); events.action('generated_proposal');
            const total = existingItemsForProposal.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
            console.log('[proposal] generated in code from the basket for ' + JSON.stringify(pd.client_name) + ' (' + existingItemsForProposal.length + ' lines, event ' + (pd.event_date || 'none') + '): ' + rP.download_url);
            const link = format === 'slack' ? '<' + rP.download_url + '|Download proposal>' : 'Download proposal: ' + rP.download_url;
            const preP = state.proposalPrefix || ''; if (preP) { state.proposalPrefix = ''; saveFlowState(); }
            const sumP = (preP ? preP + '\n\n' : '') + 'Your proposal is ready!\n\n' + (format === 'slack' ? '*Client:* ' : 'Client: ') + (require('./saved-baskets.js').cleanClient(pd.client_name) || '—') + '\n' + (format === 'slack' ? '*Event Date:* ' : 'Event date: ') + (pd.event_date || '—') + '\n\n' +
              existingItemsForProposal.map(li => { const q = li.qty || li.quantity || 1, pr = parseFloat(li.price) || 0; return q + 'x ' + String(li.name || li.label || '').replace(/ \*$/, '') + ' — $' + pr.toFixed(2) + ' ea = $' + (q * pr).toFixed(2); }).join('\n') +
              '\n\nProduct total: $' + total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' (tax, service, tip and delivery are itemized in the PDF)' +
              (altOpts.length ? '\n\n' + PO.describe(altOpts) + ' The total is for the items above; each option shows how it changes it.'
                : state.proposalWithOptions ? "\n\nI haven't shown you any options yet, so none are in the PDF — tell me which items you'd like options for and I'll add them." : '') +
              '\n\n' + link +
              '\n\nWould you like me to email this to anyone, place the order, or make any changes?';
            return res.json({ text: sumP, response: sumP });
          }
          console.log('[proposal] in-code generation failed (' + ((rP && rP.error) || 'no result') + ') — falling back to the LLM');
        } catch (e) { console.log('[proposal] in-code generation error: ' + e.message + ' — falling back to the LLM'); }
      }
      const proposalMsg = isMultiItemProposal
        ? `Generate a PDF proposal for client "${pd.client_name}" event date "${pd.event_date}" using the existing line items from the last product search results exactly as-is — do NOT change any quantities.`
        : `Generate a PDF proposal for client "${pd.client_name}" event date "${pd.event_date}" quantity ${pd.qty} bottles using the last product search results. Pass line_items with qty updated to ${pd.qty}.`;
      const fp2 = fingerprint(proposalMsg);
      state.lastFingerprint = fp2;
      const gbrainContext2 = email ? await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '') : '';
      context.saved_zip = state.zip;
      const addrRule2 = '\n\n## DELIVERY\nZip: ' + state.zip + '. Address: ' + state.address + '. Never ask about address or age.';
      let capturedProposalUrl = '';
      const proposalOutput = await callRachel({ sessionKey, message: proposalMsg, context, format, gbrainContext: gbrainContext2, addressRule: addrRule2, email, onProposalGenerated: (url) => { capturedProposalUrl = url; } });
      state.proposalStep = null;
      state.proposalData = null;
      state.packageShown = false;
      state.mixerAsked = false;
      state.mixerAnswered = false;
      saveFlowState();

      // Prefer the URL captured directly from the Shopping Agent's tool result — reliable regardless
      // of whether the LLM happened to restate it in its own text. Regex extraction is kept only as a fallback.
      const urlMatch = proposalOutput.match(/http[^\s)|>]+\.pdf/) || proposalOutput.match(/<(http[^|>]+\.pdf)/);
      const downloadUrl = capturedProposalUrl || (urlMatch ? urlMatch[0] : '');
      if (downloadUrl) {
        state.lastProposalUrl = downloadUrl;
        saveFlowState();
      }

      let summary;
      if (isMultiItemProposal) {
        // Multi-item basket — use Rachel's own comprehensive summary (which correctly lists every
        // item with its real quantity) rather than the single-product template below, which only
        // ever shows one item. Still guarantee the download link is present either way.
        summary = (downloadUrl && !proposalOutput.includes(downloadUrl))
          ? proposalOutput + (format === 'slack' ? '\n\n<' + downloadUrl + '|Download proposal>' : '\n\nDownload proposal: ' + downloadUrl)
          : proposalOutput;
      } else {
        // Build deterministic summary with full fee breakdown
        console.log('[proposal-debug] lastLineItems:', JSON.stringify(state.lastLineItems || 'null').slice(0,100), 'pd:', JSON.stringify(pd));
        const qty = pd.qty || 1;
        let productName = 'Products';
        let unitPrice = 0;
        if (existingItemsForProposal.length > 0) {
          productName = existingItemsForProposal[0].name || existingItemsForProposal[0].label || 'Products';
          unitPrice = parseFloat(existingItemsForProposal[0].price || existingItemsForProposal[0].unit_price || 0);
        }
        const productTotal = Math.round(unitPrice * qty * 100) / 100;
        const tax = Math.round(productTotal * 0.10 * 100) / 100;
        const service = Math.round(productTotal * 0.10 * 100) / 100;
        const tip = Math.round(productTotal * 0.05 * 100) / 100;
        const delivery = 25.00; // the same $25 is sent on the order as createCorpOrder deliveryCharge (shopping-agent place_order; DC, Nov 10)
        const grandTotal = Math.round((productTotal + tax + service + tip + delivery) * 100) / 100;

        summary = format === 'slack'
          ? 'Your proposal is ready!\n\n' +
            '*Client:* ' + require('./saved-baskets.js').cleanClient(pd.client_name) + '\n' +
            '*Event Date:* ' + pd.event_date + '\n\n' +
            productName + ' x' + qty + ' — $' + unitPrice.toFixed(2) + ' ea = $' + productTotal.toFixed(2) + '\n\n' +
            'Product total: $' + productTotal.toFixed(2) + '\n' +
            'Estimated tax (10%): $' + tax.toFixed(2) + '\n' +
            'Service charge (10%): $' + service.toFixed(2) + '\n' +
            'Tip (5%): $' + tip.toFixed(2) + '\n' +
            'Estimated delivery: $' + delivery.toFixed(2) + '\n' +
            '*Estimated grand total: $' + grandTotal.toFixed(2) + '*' +
            (downloadUrl ? '\n\n<' + downloadUrl + '|Download proposal>' : '') +
            '\n\nWould you like me to email this to anyone, place the order, or make any changes?'
          : (downloadUrl && !proposalOutput.includes(downloadUrl)
              ? proposalOutput + '\n\nDownload proposal: ' + downloadUrl
              : proposalOutput);
      }

      return res.json({ text: summary, response: summary });
    }

    // ── Deterministic mixer yes/no interception ──────────────────────────
    // Previously a plain "no" here went straight to the LLM with no structured
    // package context (cache invalidation below wipes lastLineItems on every new
    // message), so the LLM would improvise — sometimes re-narrating the whole
    // package and mixer question from scratch instead of just moving on. Handle
    // a clear yes/no answer here, deterministically, without an LLM call at all.
    // Gate on mixerAsked only: if the question was asked, the answer applies. packageShown
    // was merely a proxy for "a package exists" and its detection has been fragile.
    if (state.mixerAsked && !state.mixerAnswered) {
      const mixerNoWords = ['no', 'nope', 'no thanks', 'no worries', "that's all", 'thats all', "i'm good", 'im good', 'nothing else', 'none'];
      const mixerMsgLower = message.toLowerCase().trim().replace(/\*/g, '');
      // Real bug found tonight: a message like "no find a 750 ML gin around $25" was
      // being swallowed here — it starts with "no" but is clearly a substantial,
      // unrelated follow-up request (about a gin substitute, not mixers), not a mixer
      // decline. Only treat "no ..." as a mixer decline if what follows is SHORT (a
      // brief trailing phrase like "no thanks" or "no, that's it") — a longer message
      // means the customer is answering something else entirely and should fall
      // through to normal processing instead of being cut off here.
      const mixerMsgWordCount = mixerMsgLower.split(/\s+/).filter(Boolean).length;
      // The words after the "no" must only be filler ("no thanks", "no, that's it", "nope all good"). Nov 9 (DC, Claude
      // Code): "no champagne needed" was read as declining mixers — "No problem!" and the champagne stayed in the basket.
      const MIXER_NO_FILLER = /^(?:thanks?|thank|you|thx|ty|that'?s|thats|it|all|good|fine|great|i'?m|im|we'?re|were|are|ok|okay|for|now|need|needed|mixers?|nothing|else|worries|we|i|just|the|package|is|looks|perfect|please|pls)$/;
      const mixerRestOk = (w) => mixerMsgLower.slice(w.length).replace(/[,.!?;:—–-]/g, ' ').split(/\s+/).filter(Boolean).every(x => MIXER_NO_FILLER.test(x));
      if (/^(no|none|nope)\b/.test(mixerMsgLower) && !mixerNoWords.some(w => mixerMsgLower === w || mixerRestOk(w) && mixerMsgLower.startsWith(w))) console.log('[mixers] "' + mixerMsgLower.slice(0, 60) + '" is not a mixer decline (it names something) — handled as a request');
      if (mixerNoWords.some(w => mixerMsgLower === w || ((mixerMsgLower.startsWith(w + ' ') || mixerMsgLower.startsWith(w + ',')) && mixerMsgWordCount <= 4 && mixerRestOk(w)))) {
        state.mixerAnswered = true;
        saveFlowState();
        const ctaCapsM = getCapabilities(format);
        const ctaActionsM = [format === 'slack' ? 'see the estimated full price' : 'see the estimated full price'];
        if (ctaCapsM.can_place_order) ctaActionsM.push(format === 'slack' ? '*place the order*' : 'place the order');
        if (ctaCapsM.can_generate_proposal) ctaActionsM.push(format === 'slack' ? '*generate a PDF proposal*' : 'generate a PDF proposal');
        const mixerNoReply = 'No problem! Would you like to ' + ctaActionsM.join(', ') + ', or make any changes?';
        return res.json({ text: mixerNoReply, response: mixerNoReply });
      }
      // A clear "yes" still needs a real product search (mixers/water/soda/ice), so
      // that case intentionally falls through to the normal LLM path below.
    }

    // ── Deterministic substitute-confirmation interception ──────────────────
    // A plain "yes"/"yes find a substitute" here previously went straight to the
    // LLM with lastLineItems about to be wiped (cache invalidation just below),
    // causing it to hallucinate an answer from unrelated earlier conversation
    // history instead of actually searching — confirmed via logs: iteration 1
    // stop_reason: end_turn, zero tool calls, and it answered about a completely
    // different item discussed several turns earlier. Perform the real search
    // here deterministically instead of trusting the LLM's judgment on whether/
    // what to search for. Guarded by requiring Rachel's own last message to have
    // actually mentioned "substitute", so a stray unrelated "yes" (answering some
    // other pending question) doesn't misfire this.
    if (state.pendingSubstitutes && state.pendingSubstitutes.length > 0) {
      // Use the actual last outgoing reply (tracked via lastRepliesBySession), not
      // sessions[sessionKey] — confirmed via direct diagnostic logging tonight that the
      // raw API conversation history does not reliably contain the real reply text.
      const lastAssistantText = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';
      const lastMentionedSubstitute = lastAssistantText.toLowerCase().includes('substitute');
      const subConfirmWords = ['yes', 'yeah', 'yep', 'sure', 'please', 'ok', 'okay'];
      const subMsgLower = message.toLowerCase().trim().replace(/\*/g, '');
      // Real bug found tonight: now that confirm_substitute exists as an explicit LLM
      // tool call, a bare "yes" replying to "I found a substitute... would you like to
      // add this instead?" should reach the LLM (which correctly calls confirm_substitute)
      // — not re-trigger THIS search block, which was only meant to handle the initial
      // "yes, find a substitute" request. Without this guard, a bare "yes" after a
      // candidate was already found kept re-searching and re-presenting the same
      // candidate forever, never letting the LLM actually confirm it.
      const alreadyFoundCandidate = /i found a substitute|here.s (a|the) substitute/i.test(lastAssistantText);
      const isSubConfirm = lastMentionedSubstitute && !alreadyFoundCandidate && (subMsgLower.includes('substitut') || subConfirmWords.some(w => subMsgLower === w || subMsgLower.startsWith(w + ' ') || subMsgLower.startsWith(w + ',')));
      if (isSubConfirm) {
        const itemToSubstitute = state.pendingSubstitutes[0];
        // Real bug found tonight: searching for the ORIGINAL unavailable item's exact
        // name (e.g. "DeKuyper Triple Sec 30 proof 1 L") often finds nothing, since
        // that specific brand genuinely isn't in the catalog — but plenty of OTHER
        // triple secs are, just under different names. This search path (shopping-
        // agent.js's product_query) doesn't have the same category-broadening fuzzy
        // fallback built into functions.js's doSearch earlier tonight, so it correctly
        // (but unhelpfully) reports "not found" instead of surfacing real alternatives.
        // Extract a broader category/type term (e.g. "Triple Sec", "Gin") to search
        // with instead of the specific unavailable brand — this is what we actually
        // want for a substitute search anyway.
        const SUBSTITUTE_TYPE_KEYWORDS = ['triple sec', 'vodka', 'gin', 'rum', 'tequila', 'whiskey', 'whisky', 'bourbon', 'scotch', 'cognac', 'brandy', 'liqueur', 'wine', 'beer', 'seltzer', 'champagne', 'cider'];
        const itemLower = itemToSubstitute.toLowerCase();
        const matchedType = SUBSTITUTE_TYPE_KEYWORDS.find(t => itemLower.includes(t));
        const substituteSearchTerm = matchedType || itemToSubstitute;
        console.log('[substitute-deterministic] searching real replacement for:', itemToSubstitute, '| search term:', substituteSearchTerm);
        try {
          const subRes = await fetch(STAGING.SA_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'product_query', arguments: { queries: [{ name: substituteSearchTerm, limit: 5 }], zip: state.zip || '', email: email } } })
          });
          const subText = await subRes.text();
          const subLine = subText.split('\n').find(l => l.startsWith('data:'));
          const subData = subLine ? JSON.parse(subLine.replace('data:', '').trim()) : null;
          const subResult = subData ? JSON.parse(subData.result.content[0].text) : null;
          // Real bug found tonight: this used to remove the item from pendingSubstitutes
          // immediately upon FINDING a candidate, before the customer confirmed it —
          // meaning a customer who rejected the first suggestion and asked for something
          // else left tracking permanently broken for that item. Only remove it once the
          // customer actually confirms a specific candidate — the substitute-merge block
          // handles that removal correctly; this search step should only ever look.
          const foundProducts = subResult && subResult.results && subResult.results[0] && subResult.results[0].products;
          if (foundProducts && foundProducts.length > 0) {
            // Real regression found tonight: this used to always show just the single
            // first result, even when several good options exist — a worse experience
            // than the LLM's own free-form searches, which naturally present multiple
            // options as a numbered list. Show up to 3 options here too when available.
            const topOptions = foundProducts.slice(0, 3);
            let subReply;
            if (topOptions.length === 1) {
              const p = topOptions[0];
              subReply = 'I found a substitute for ' + itemToSubstitute + ': ' + p.name + ' — ' + (p.size || '') + ' — $' + (p.price || p.salePrice || 0) + '. Would you like to add this instead?';
            } else {
              const optionLines = topOptions.map((p, i) => (i + 1) + '. ' + p.name + ' — ' + (p.size || '') + ' — $' + (p.price || p.salePrice || 0)).join('\n');
              subReply = 'Here are some options for ' + itemToSubstitute + ':\n\n' + optionLines + '\n\nWhich would you like to go with?';
            }
            return res.json({ text: subReply, response: subReply });
          } else {
            const noSubReply = "Unfortunately I couldn't find a substitute for " + itemToSubstitute + ' either. Would you like to skip it, or try something else?';
            return res.json({ text: noSubReply, response: noSubReply });
          }
        } catch (e) {
          console.error('[substitute-deterministic] search error:', e.message);
          // Fall through to the normal LLM path on error rather than failing the turn.
        }
      }
    }

    // ── Deterministic substitute-SELECTION merge ─────────────────────────────
    // Real, severe bug found tonight via a live conversation: after a customer picks
    // one of several presented substitute options (e.g. "lets go with bombay"), NOTHING
    // ever actually wrote that choice into state.lastLineItems — the LLM's own narrated
    // "here's your updated order with the substitution" text looked completely correct,
    // but the real saved basket still held the ORIGINAL unavailable item. This surfaced
    // downstream as an infinite place_order confirmation loop: the deterministic
    // order-confirm step built its place_order payload from the stale real basket, which
    // didn't match what had just been narrated, and the LLM kept re-presenting/re-asking
    // instead of ever calling the tool. This block performs the real merge deterministically
    // — parsing the candidate options from Rachel's own last message, matching the
    // customer's pick, and actually rewriting state.lastLineItems — rather than relying on
    // the LLM to both pick correctly AND remember to persist it, which it wasn't doing.
    // Real gap found tonight: an AD-HOC single-item substitution (not part of a full
    // custom_list order — e.g. a standalone "do you have X" -> unavailable -> "here are
    // 2 options" flow) never populates pendingSubstitutes at all (that's specific to
    // custom_list's unavailable tracking), so a customer picking one of the presented
    // options had NO deterministic backstop — confirmed via direct trace logging that
    // the LLM was stuck looping, re-presenting the same 2 options forever instead of
    // recognizing the customer's clear selection. Broaden the gate: also enter when
    // Rachel's most recent message clearly asked the customer to pick from options,
    // even with no pendingSubstitutes entry — in that case we ADD the matched item
    // directly rather than replacing anything (there's no "original" to remove).
    // Use the actual last outgoing reply (tracked via lastRepliesBySession), not
    // sessions[sessionKey] — confirmed via direct diagnostic logging tonight that the
    // raw API conversation history does not reliably contain the real reply text.
    const lastAssistantTextGate = (lastRepliesBySession[sessionKey] || []).slice(-1)[0] || '';

    // Affirmative to a deterministic add offer ('Want me to add it?' -> 'yes do that').
    // Real bug: the 'yes' went to the LLM, which didn't know what was offered and
    // re-searched instead of adding. Any offer our code makes, our code must answer.
    if (state.pendingAddOffer && !state.orderStep && !state.proposalStep) {
      const off = state.pendingAddOffer; state.pendingAddOffer = null; saveFlowState();
      if (await modelDecides('add-offer', sessionKey, message, READ_YES, () => /^\s*(yes|yes please|yeah|yep|sure|ok|okay|please|do it|do that|yes do that|add it|go ahead|absolutely)\b/i.test(message))) {
        const rrOffY = await applyBasketSubstitute(sessionKey, email, '', off.name + (off.size ? ' - ' + off.size : ''), off.price, off.size);
        if (rrOffY && rrOffY.success === false) {   // never "Added" for a refused line (F-0036)
          state.pendingAddOffer = off; saveFlowState();
          console.log('[add-offer] NOT added — ' + off.name + ' could not be added (' + (rrOffY.error || 'unresolved') + '); offer kept for a retry');
          const rX = 'Sorry — I couldn\'t add ' + off.name + (off.size ? ' — ' + off.size : '') + ' just now (the store didn\'t answer). Reply "yes" and I\'ll try again.';
          return res.json({ text: rX, response: rX });
        }
            retirePendingFor(state, off.name);
        if (rrOffY && rrOffY.replaced && rrOffY.qty_known) {   // a swap Rachel offered (swap-target.js): quantity known
          console.log('[add-offer] yes replaces ' + JSON.stringify(rrOffY.replaced) + ' — quantity ' + rrOffY.qty + ' known, not asked');
          const rYs = 'Got it — ' + (rrOffY.qty || 1) + 'x ' + off.name + (off.size ? ' — ' + off.size : '') + ' — $' + off.price.toFixed(2) + ' in place of ' + rrOffY.replaced + '.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
          return res.json({ text: rYs, response: rYs });
        }
        state.pendingQtyFor = off.name; saveFlowState();
        const rY = 'Added ' + off.name + (off.size ? ' — ' + off.size : '') + ' — $' + off.price.toFixed(2) + '. How many bottles would you like?';
        return res.json({ text: rY, response: rY });
      }
      // any other message: the offer lapses and the message is handled normally
    }
    // Off-script quantity answers at "How many bottles?". Real bug: "enough for 20 people"
    // was taken as an EVENT (asked hours and budget) and "make it a dozen" re-showed the pick
    // list. Number words are a quantity; a head count gets a suggested quantity with the
    // arithmetic shown, which the customer confirms (or replaces with a number).
    if (state.pendingQtyFor && !state.orderStep && !state.proposalStep) {
      const QW = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, 'a dozen': 12, 'half a dozen': 6, 'half dozen': 6, 'two dozen': 24, 'a case': 12, 'one case': 12 };
      const mw = msgLower.replace(/[.!]+$/, '').match(/^(?:ok(?:ay)?,?\s+)?(?:make it |just |i'?ll take |give me |i want |let'?s do |lets do |how about )?(half a dozen|half dozen|two dozen|a dozen|a case|one case|dozen|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,3})(?:\s+(?:bottles?|of them|please))?$/);
      const mp = msgLower.match(/\b(\d{1,4})\s*(people|guests|persons|ppl|folks|attendees)\b/);
      if (state.qtySuggest && (await modelDecides('qty', sessionKey, message, READ_YES, () => /^(yes|yeah|yep|sure|ok|okay|sounds good|perfect|that works|do it|go with that)\b/.test(msgLower)))) {
        message = String(state.qtySuggest); msgLower = message; console.log('[qty] suggested quantity accepted: ' + state.qtySuggest);
      } else if (mw) {
        message = String(QW[mw[1]] || parseInt(mw[1])); msgLower = message;
        console.log('[qty] quantity from wording ' + JSON.stringify(mw[0]) + ' -> ' + message);
      } else if (mp) {
        const n = parseInt(mp[1]); let cat = '';
        try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''); const row = it.find(x => nk(x.name).indexOf(nk(state.pendingQtyFor).slice(0, 12)) >= 0); cat = String((row && row.category) || '').toLowerCase(); } catch (e) {}
        const spirits = /liquor|spirit|vodka|tequila|whisk|gin|rum|bourbon|scotch/.test(cat + ' ' + state.pendingQtyFor.toLowerCase());
        const q = Math.max(1, spirits ? Math.ceil(n * 2 / 16) : Math.ceil(n * 2 / 5));
        state.qtySuggest = q; saveFlowState();
        console.log('[qty] head count ' + n + ' -> suggested ' + q + ' (' + (spirits ? 'spirits: 2 drinks each, 16 per bottle' : 'wine: 2 glasses each, 5 per bottle') + ')');
        const rS = 'For ' + n + ' people I\'d suggest *' + q + ' bottle' + (q > 1 ? 's' : '') + '* of ' + state.pendingQtyFor + ' — ' + (spirits ? 'about 2 drinks each, ~16 per 750 mL bottle' : 'about 2 glasses each, 5 per 750 mL bottle') + '. Want ' + q + ', or a different number?';
        return res.json({ text: rS, response: rS });
      }
    }
    // Answer to "Change it to N, or add N more?" (add-item on a product already in the basket).
    if (state.pendingQtyChange && !state.orderStep && !state.proposalStep) {
      const pc = state.pendingQtyChange; state.pendingQtyChange = null; saveFlowState();
      const m = String(message || '').toLowerCase();
      // more on top vs the new total: the model's reading (rule 11)
      const addMore = await modelDecides('qty-change', sessionKey, message, c => c.ops.some(o => o.op === 'add' || o.op === 'add_new'), () => /\b(add|more|extra|another|on top|plus)\b/.test(m));
      const setTot = !addMore && (await modelDecides('qty-change', sessionKey, message, c => READ_YES(c) || c.ops.some(o => o.op === 'set_qty' || o.op === 'replace'), () => /\b(change|chnage|yes|yeah|yep|sure|ok|okay|make|set|update|replace|that)\b/.test(m)));
      const n = addMore ? pc.from + pc.qty : setTot ? pc.qty : 0;
      if (n) {
        try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = s => String(s||'').toLowerCase().replace(/[^a-z0-9]/g,''); const row = it.find(x => nk(x.name) === nk(pc.name)); if (row) { row.qty = n; row.quantity = n; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); } } catch (e) {}
        saveFlowState();
        console.log('[qty-change] ' + pc.name + ' ' + pc.from + ' -> ' + n + ' (answer: ' + JSON.stringify(message.slice(0, 40)) + ')');
        const reply = 'Done — ' + pc.name + ' is now ' + n + ' bottle' + (n === 1 ? '' : 's') + '. Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
        return res.json({ text: reply, response: reply });
      }
      console.log('[qty-change] pending change for ' + pc.name + ' dropped — reply is neither change nor add: ' + JSON.stringify(message.slice(0, 60)));
    }
    // "change the quantity" after "already in your order ... how many in total?" — ask the number
    // for THAT product, never start over (Sep 29: Rachel asked which rum and offered Bacardi back).
    if (state.pendingQtyFor && !state.orderStep && !state.proposalStep && !/\d/.test(message) && (await modelDecides('qty', sessionKey, message, c => readsIntent(c, 'edit_basket') && !c.ops.length, () => /^\s*(?:(?:i\s+)?(?:want|would like|like)\s+to\s+)?(?:change|chnage|update|adjust|edit)\s+(?:the\s+)?(?:quantity|qty|amount|count|number)\b[\s.!]*$/i.test(message)))) {
      const rH = 'How many bottles of ' + state.pendingQtyFor + ' would you like in total?';
      console.log('[qty-change] "change the quantity" -> asking the number for ' + state.pendingQtyFor);
      return res.json({ text: rH, response: rH });
    }
    // Quantity answer for the item just picked (see pendingQtyFor below).
    if (state.pendingQtyFor && /^\s*(\d{1,3})\s*(?:x|bottles?|cases?|packs?)?\s*\.?\s*$/i.test(message) && !state.orderStep && !state.proposalStep) {
      state.qtySuggest = null;
      const q = parseInt(message.match(/\d{1,3}/)[0]);
      const nm = state.pendingQtyFor; state.pendingQtyFor = null;
      let qtySet = false;
      try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = s => String(s||'').toLowerCase().replace(/[^a-z0-9]/g,''); const row = it.find(x => nk(x.name).indexOf(nk(nm).slice(0,12)) >= 0); if (row) { row.qty = q; row.quantity = q; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); qtySet = true; } } catch (e) {}
      state.lastDetectedQty = null;   // an older message's count never overrides this answer at checkout (Nov 30)
      saveFlowState();
      if (qtySet) { try { if (email) saveBasket(email, state.lastLineItems, '', format || 'slack').catch(() => {}); } catch (e) {} }
      console.log('[qty] ' + nm + ' set to ' + q + (qtySet ? '' : ' — NOT set: no cart line matches'));
      const reply = 'Got it — ' + q + 'x ' + nm + ' in your order. Would you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
      return res.json({ text: reply, response: reply });
    }
    // DETERMINISTIC PICK-LIST selection. Prompt guidance alone kept failing: after a
    // numbered option list, the customer's "1" or a restated option name produced no
    // confirm_substitute call — the LLM just re-searched and re-listed forever. Resolve
    // the choice here, without the LLM: parse "N. Name — size — $price" lines from the
    // last reply, match the message by number or name, and add via the same real-product
    // resolution path (onSubstituteConfirmed). Skipped if the basket already has it.
    try {
      // ── MULTI-PICK RESOLVER ────────────────────────────────────────────────────
      // Handles what the flat parser can't: several picks in one message ('give me decoy,
      // louis jadot and wolffer'; 'Sauv Blanc 1, Pinot noir 2, rose 4') and GROUPED option
      // lists (a heading per varietal, each numbered from 1). Names are resolved against
      // what Rachel just listed — never re-searched. A pick whose varietal is already in
      // the basket REPLACES that item (a re-price), keeping its quantity.
      try {
        // Parsing + pick resolution live in multipick.js (pure, unit-tested on real replies:
        // qa/unit/multipick.test.js). Real bug fixed there: headings that carried a price
        // ("Sauvignon Blanc alternatives (~$20):") were not recognised, so grouped picks all
        // took global option #1 and a replacement was added as a new line.
        const MP = require('./multipick.js');
        const groups = MP.parseOptionGroups(lastAssistantTextGate);
        const realGroups = groups.filter(g => g.options.length);
        const allOpts = realGroups.flatMap(g => g.options.map(o => Object.assign({ heading: g.heading }, o)));
        const partsRaw = MP.splitSelection(message);
        const isGrouped = realGroups.length >= 2;
        // GUARDS (real failure: 'is it possible to have two brands of vodka, tequila, and rum?'
        // was split on commas and matched against the BASKET listing in the previous reply).
        const lastRTxt = String(lastAssistantTextGate || '');
        const looksLikeOptionList = /\b(which (one|ones|would you)|options?|alternatives?|choose|pick one|would you like to add)\b/i.test(lastRTxt) && /^\s*\d{1,2}[.)]\s/m.test(lastRTxt);
        // THE MODEL DECIDES (rule 11) whether the message is several picks and nothing else; the shape patterns are the fallback.
        const trMP = await readTurn(sessionKey, message);
        const looksLikeSelectionP = !/\?/.test(message) && message.length <= 120 && partsRaw.every(pt => pt.split(/\s+/).length <= 6)
          && !/\b(is it possible|can (we|you)|could (we|you)|sounds like|prefer|would like|i think|maybe|instead of|what about|how about|let'?s have|two brands|more of|less of)\b/i.test(message)
          && !(clsIntent && !['select_option', 'add_item'].includes(clsIntent));
        const mpOps = trMP ? trMP.ops.filter(o => o.op === 'add' || o.op === 'replace') : [];
        const looksLikeSelection = trMP ? (readsIntent(trMP, 'pick_option') && mpOps.length >= 2 && mpOps.length === trMP.ops.length && trMP.intents.every(i => ['pick_option', 'confirm_yes', 'answer', 'edit_basket'].includes(i))) : looksLikeSelectionP;
        if (trMP && looksLikeSelection !== looksLikeSelectionP && allOpts.length && looksLikeOptionList) console.log('[multi-pick] the model read ' + trMP.intents.join('+') + ' with ' + mpOps.length + ' pick(s) = ' + (looksLikeSelection ? 'several picks' : 'not several picks') + ', the patterns ' + (looksLikeSelectionP ? 'a selection' : 'none') + ' — the model decides');
        if (allOpts.length && looksLikeOptionList && looksLikeSelection && (partsRaw.length >= 2 || isGrouped) && !state.orderStep && !state.proposalStep) {
          const rp = MP.resolvePicks(message, groups);
          const picks = rp.picks; const done = rp.notes.slice();
          const resolvedParts = new Set(partsRaw.filter(p => !rp.unmatched.includes(p)));
          if (rp.notes.length) console.log('[multi-pick] notes:', JSON.stringify(rp.notes));
          if (picks.length && (partsRaw.length >= 2 || picks.length >= 2 || isGrouped)) {
            let items = []; try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
            for (const pk of picks) {
              // The group heading names what is replaced ("Sauvignon Blanc alternatives" -> the
              // Sauvignon Blanc line), even when the pick is another varietal.
              const target = MP.replacementTarget(pk, items);
              // Catalog lookup needs a clean name: drop emoji/markers ('⭐', '✓') and fold
              // accents ('Rosé' -> 'Rose'; Bevvi's search doesn't fold diacritics).
              const cleanName = pk.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();
              const repl = cleanName + (pk.size && cleanName.indexOf(pk.size) < 0 ? ' - ' + pk.size : '');
              const r = await applyBasketSubstitute(sessionKey, email, target ? target.name : '', repl, pk.price, pk.size);
              if (r && r.success === false) { done.push('could not resolve ' + pk.name); continue; }
              retirePendingFor(state, pk.name);
              done.push((target ? (target.qty || target.quantity || 1) + 'x ' + pk.name + ' (replacing ' + target.name + ')' : '1x ' + pk.name) + ' — $' + pk.price.toFixed(2));
              try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
            }
            // Never silently drop a pick: say which names didn't match anything listed.
            const unmatched = partsRaw.filter(part => !resolvedParts.has(part));
            if (unmatched.length) done.push('couldn\'t match ' + unmatched.join(', ') + ' to anything I listed — tell me the exact name or number and I\'ll add it');
            console.log('[multi-pick]', JSON.stringify(partsRaw), '->', JSON.stringify(done));
            events.note({ path: 'multi_pick' });
            const lines2 = items.map(li => (li.qty || li.quantity || 1) + 'x ' + li.name + ' — $' + (parseFloat(li.price) || 0).toFixed(2) + ' ea = $' + ((li.qty || li.quantity || 1) * (parseFloat(li.price) || 0)).toFixed(2));
            const tot2 = items.reduce((a, li) => a + (li.qty || li.quantity || 1) * (parseFloat(li.price) || 0), 0);
            const rMP = 'Got it:\n' + done.map(d => '• ' + d).join('\n') + '\n\nUpdated basket:\n' + lines2.join('\n') + '\n\nProduct total: $' + tot2.toFixed(2) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
            return res.json({ text: rMP, response: rMP });
          }
        }
      } catch (e) { console.log('[multi-pick] error, falling through:', e.message); }
      const pickLines = [];
      const reLine = /^\s*(\d{1,2})[\.\)]\s*\*?([^\n*—$]+?)\*?\s*(?:—\s*([^—$\n]*?))?\s*—?\s*\$([\d.]+)/gm;
      let pm;
      while ((pm = reLine.exec(lastAssistantTextGate)) !== null) {
        // Strip Slack bold markers that can cling to the edges ("750 ML*" showed in a reply).
        pickLines.push({ n: parseInt(pm[1]), name: pm[2].replace(/\*/g, '').trim(), size: (pm[3] || '').replace(/\*/g, '').trim(), price: parseFloat(pm[4]) });
      }
      // A PASTED option line ("*Ruffino Prosecco* — 750 mL — $16.49") answering a list Rachel showed a reply or two earlier
      // (her latest reply only talked about it: "it's option 5 from the list I just showed you") picks from that list.
      // Dec 3 nightly (F-0351, slack-nov30-qty-zone-standin): the latest reply had no numbered list -> lines: 0 -> the model
      // answered "Ruffino Prosecco is available for $16.49" and nothing was added. Only a short pasted line with a price.
      if (!pickLines.length && /\$\s?\d/.test(message) && !/\?/.test(message) && message.split(/\s+/).length <= 14 && !state.orderStep && !state.proposalStep) {
        const earlier = (lastRepliesBySession[sessionKey] || []).slice(-3, -1).reverse();
        for (const txt of earlier) {
          const found = [];
          const re2 = new RegExp(reLine.source, 'gm');
          let m2;
          while ((m2 = re2.exec(String(txt || ''))) !== null) found.push({ n: parseInt(m2[1]), name: m2[2].replace(/\*/g, '').trim(), size: (m2[3] || '').replace(/\*/g, '').trim(), price: parseFloat(m2[4]) });
          if (found.length >= 2) { pickLines.push(...found); console.log('[pick-list] pasted option line - using the numbered list from an earlier reply (' + found.length + ' options)'); break; }
        }
      }
      console.log('[pick-list] gate — lines:', pickLines.length, '| orderStep:', state.orderStep, '| proposalStep:', state.proposalStep, '| msg:', JSON.stringify(message).slice(0, 30));
      if (pickLines.length >= 2 && !state.orderStep && !state.proposalStep) {
        const msgClean = message.replace(/\*/g, '').trim();
        const norm = s => String(s || '').toLowerCase().replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l|oz)\b.*$/i, '').replace(/[^a-z0-9]/g, '');
        let picked = null;
        const numM = msgClean.match(/^(?:option\s*|#\s*)?(\d{1,2})\s*\.?$/i);
        if (numM) picked = pickLines.find(l => l.n === parseInt(numM[1])) || null;
        // The name the customer typed, as the search would read it ("vueve" -> Veuve Clicquot, "cakebread chard" ->
        // "cakebread chardonnay"); matching only — the reply still quotes the product picked.
        const msgPick = (() => { const al = SN.aliasFor(msgClean); if (al) { console.log('[search-normalize] ' + JSON.stringify(msgClean) + ' -> ' + JSON.stringify(al.to) + ' (alias, pick by name)'); return al.to; } return SN.expandAbbreviations(msgClean); })();
        if (!picked) {
          const mN = norm(msgPick);
          // Tolerant match — fuzzy prefix/overlap, not exact. Real bug: the customer typed
          // "La Crema Chardonnay Sonoma Coas" (one letter short) and the exact-name check
          // failed, so the options were re-listed. Accept if the message is a prefix of
          // the option (>= 8 chars), the option is a prefix of the message, or they share
          // >= 70% of meaningful words.
          const words = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !/^\d+$/.test(w) && !/^(the|and|with|ml|oz|bottle|can|pack)$/.test(w));
          const mW = words(msgPick);
          const scored = pickLines.map(l => {
            const lN = norm(l.name), lW = words(l.name);
            const prefix = (mN.length >= 8 && lN.indexOf(mN) === 0) || (lN.length >= 8 && mN.indexOf(lN) === 0);
            const overlap = lW.length ? lW.filter(w => mW.includes(w)).length / lW.length : 0;
            return { l, s: prefix ? 1 : overlap };
          }).filter(x => x.s >= 0.7).sort((a, b) => b.s - a.s);
          const exact = scored.length && (scored.length === 1 || scored[0].s > scored[1].s) ? [scored[0].l] : scored.map(x => x.l);
          if (exact.length === 1) picked = exact[0];
          else if (exact.length > 1) { // prefer size match when several share a name
            const sz = (msgClean.match(/\d+(\.\d+)?\s*(mL|ML|L|oz|OZ)\b/) || [''])[0].toLowerCase().replace(/\s+/g, '');
            picked = exact.find(l => l.size.toLowerCase().replace(/\s+/g, '') === sz) || exact[0];
          }
        }
        // THE MODEL DECIDES THE PICK (rule 11; turn reader, step 2): which listed option, whether the message is only a pick,
        // replace (which cart line) or add, and the count. The number / name patterns above are the fallback with no reading.
        let modelPick = null;
        try {
          const trP = await readTurn(sessionKey, message);
          const tP = TURN_READING.get(String(sessionKey));
          if (trP && tP) {
            const pickOps = trP.ops.filter(o => o.op === 'add' || o.op === 'replace');
            const other = trP.intents.filter(i => !['pick_option', 'confirm_yes', 'answer', 'edit_basket'].includes(i));
            if (trP.intents.includes('pick_option') && pickOps.length === 1 && trP.ops.length === 1 && !other.length) {
              const o = pickOps[0], P = tP.ctx.shown[o.product - 1] || {};
              const szN = x => String(x || '').toLowerCase().replace(/\s+/g, '');
              const cand = pickLines.filter(l => norm(l.name) === norm(P.name) || norm(l.name + ' ' + (l.size || '')) === norm(P.name));
              const PL = cand.find(l => !l.size || !P.size || szN(l.size) === szN(P.size)) || cand[0] || pickLines.find(l => Math.abs((l.price || 0) - (+P.price || 0)) < 0.005 && norm(P.name).indexOf(norm(l.name)) === 0);
              if (PL) {
                if (picked && picked !== PL) console.log('[pick-list] the patterns read #' + picked.n + ', the model read #' + PL.n + ' — the model\'s pick is used');
                picked = PL;
                modelPick = { op: o.op, line: o.op === 'replace' ? tP.ctx.basket[o.line - 1] : null, qty: +o.qty > 0 ? +o.qty : 0 };
                console.log('[pick-list] the model read a pick: ' + o.op + ' #' + PL.n + ' ' + JSON.stringify(PL.name) + (modelPick.line ? ' in place of ' + JSON.stringify(modelPick.line.name) : '') + (modelPick.qty ? ' x' + modelPick.qty : ''));
              } else console.log('[pick-list] the model read P' + o.product + ' (' + JSON.stringify(P.name || '') + ') — not on the numbered list, the patterns decide');
            } else if (trP.intents.includes('pick_option') && (other.length || pickOps.length > 1 || trP.ops.length > 1)) {
              if (picked) console.log('[pick-list] DEFERRED — the model read more than one pick (' + trP.intents.join('+') + ', ' + trP.ops.length + ' op(s)): ' + JSON.stringify(message).slice(0, 60));
              picked = null;
            } else if (picked && !trP.intents.includes('pick_option')) {
              console.log('[pick-list] the patterns read #' + picked.n + ' but the model read ' + trP.intents.join('+') + ' — not a pick, the message goes on');
              picked = null;
            }
          }
        } catch (e) { console.log('[pick-list] model pick not used (' + e.message + ')'); }
        if (picked && /^\d+(\.\d+)?\s*(ml|l|oz)$/i.test(picked.name)) {
          // Size-only option lines ("1. 50 mL — $4.39"): the product name is in the heading
          // ("Tito's Handmade Vodka is available in several sizes:"). Recover it, or hand
          // off to the LLM rather than add a bare "750 mL".
          const head = lastAssistantTextGate.replace(/\*/g, '').match(/([A-Z][^\n:]{2,60}?)\s+(?:is available|comes in|is offered|options|sizes)/);
          if (head) { picked = Object.assign({}, picked, { size: picked.name, name: head[1].trim() }); }
          else { console.log('[pick-list] size-only option with no product heading — deferring to LLM'); picked = null; }
        }
        if (picked) {
          // Only a message that is JUST this pick is resolved here; anything more (a question,
          // a second pick, a swap instruction) goes to the LLM whole. Real bug (Sep 28): a pick +
          // "Do you have regular Don Julio blanco?" + "Casamigos look good" lost the last two.
          const leftover = modelPick ? [] : require('./multipick.js').pickLeftover(msgPick, picked);   // the model already read it as only a pick
          // ...and the substitute merge below must not take it back. Real (Oct 5 nightly, F-0016): Bacardi 750 not
          // carried (pending) -> "Buffalo Trace Bourbon looks good. Do you have Casamigos Blanco?" was merged at 1x,
          // the Casamigos question dropped.
          if (leftover.length) { console.log('[pick-list] DEFERRED to LLM — message is more than a pick of #' + picked.n + ' (leftover: ' + JSON.stringify(leftover.slice(0, 12)) + ')'); picked = null; pickDeferredToLLM = true; }
        }
        if (picked) {
          let already = false;
          try { already = JSON.parse(state.lastLineItems || '[]').some(it => norm(it.name) === norm(picked.name)); } catch (e) {}
          if (!already) {
            console.log('[pick-list] deterministic selection:', JSON.stringify(picked));
            events.note({ path: 'pick_list' });
            state.lastPickResolved = { name: picked.name, size: picked.size, at: Date.now() };
            // Replace-in-varietal (same rule as the multi-pick resolver): if the basket already
            // holds a wine/spirit of this varietal, the pick REPLACES it and keeps the quantity.
            // Real bug: Whispering Angel 2x -> Wölffer picked via this path -> added at 1x.
            let replTarget = null;
            // A pick from an options list the ADD-ITEM route showed: that message's decision (new line / the named line / by
            // type), never this path's own same-type rule (add-replace.js, Nov 20). Other lists: unchanged.
            let fromAddList = null;
            if (pendAddI && !pendAddI.used) {
              const nkI = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
              if (Date.now() - (pendAddI.at || 0) > 30 * 60 * 1000) pendAddI.why = 'the options list is over 30 minutes old';
              else if (!(pendAddI.options || []).some(o => nkI(o) === nkI(picked.name))) pendAddI.why = 'the pick ' + JSON.stringify(picked.name) + ' is not on that list';
              else {
                pendAddI.used = true;
                let itP = []; try { itP = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
                fromAddList = AR.applyIntent(pendAddI.intent, picked, itP);
                console.log('[pick] from add-item list - applying ' + AR.intentLabel(pendAddI.intent) + ' -> ' + fromAddList.action + (fromAddList.line ? ' ' + JSON.stringify(fromAddList.line.name) : '') + ' (' + fromAddList.reason + ')');
                if (fromAddList.action === 'ask') {
                  state.pendingAddReplace = { product: { name: picked.name, price: picked.price, size: picked.size }, qty: 0, lines: fromAddList.lines.map(l => l.name || l.label), at: Date.now() }; saveFlowState();
                  const rWp = AR.askText(picked.name, fromAddList.lines, fromAddList.type);
                  return res.json({ text: rWp, response: rWp });
                }
                if (fromAddList.notFound) { state.replyNote = 'I didn\'t find ' + fromAddList.notFound + ' in your basket, so ' + picked.name + ' went in as a new line.'; saveFlowState(); }
                if (fromAddList.action === 'replace') replTarget = fromAddList.line;
              }
            }
            if (!fromAddList && modelPick) {
              replTarget = modelPick.line || null;
              console.log('[pick-list] ' + (replTarget ? 'replaces ' + JSON.stringify(replTarget.name) : 'added') + ' — the model\'s reading');
            }
            if (!fromAddList && !modelPick) try {
              const VARS = ['sauvignon','blanc','pinot','noir','grigio','gris','chardonnay','cabernet','merlot','rose','riesling','malbec','syrah','shiraz','zinfandel','champagne','prosecco','cava','tequila','vodka','gin','rum','bourbon','whiskey','whisky','scotch','mezcal','sparkling'];
              // Grapes of two words are ONE varietal (Nov 25, DC on Slack: DAOU Sauvignon Blanc, offered for the Kim Crawford Sauvignon
              // Blanc, replaced the 50x Josh Cellars CABERNET Sauvignon — the single word "sauvignon" matched it first).
              const PHR = /\b(sauvignon blanc|cabernet sauvignon|cabernet franc|pinot noir|pinot grigio|pinot gris|pinot blanc|chenin blanc|blanc de blancs|blanc de noirs|petite sirah|sauv blanc|cab sauv)\b/g;
              const nv = x => { let t = String(x||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,''); const out = new Set();
                t = t.replace(PHR, m0 => { out.add(m0.replace('sauv blanc', 'sauvignon blanc').replace('cab sauv', 'cabernet sauvignon').replace(' ', '_')); return ' '; });
                for (const w of t.split(/[^a-z]+/)) if (VARS.includes(w) && !['blanc', 'noir', 'sauvignon'].includes(w)) out.add(w);
                return out; };
              const heading = (lastAssistantTextGate.replace(/\*/g,'').match(/([A-Z][^\n:]{2,60}?)\s+(?:options|alternatives|is available|comes in)/) || [])[1] || '';
              const pv = nv(heading + ' ' + picked.name);
              const items0 = JSON.parse(state.lastLineItems || '[]');
              const nk0 = x => String(x||'').toLowerCase().replace(/[^a-z0-9]/g,'');
              const cands = pv.size ? items0.filter(it => { const iv = nv(it.name); return [...pv].some(v => iv.has(v)) && nk0(it.name) !== nk0(picked.name); }) : [];
              // several lines of that varietal: the one Rachel's last message named ("alternatives to the Kim Crawford"), else the first
              const lastN = nk0(lastAssistantTextGate);
              replTarget = cands.find(it => { const w = String(it.name || '').toLowerCase().split(/[^a-z0-9]+/).filter(x => x.length >= 4).slice(0, 2); return w.length && w.every(x => lastN.includes(x)); }) || cands[0] || null;
              if (cands.length > 1) console.log('[pick-list] ' + cands.length + ' basket lines share the varietal — replacing ' + JSON.stringify(replTarget.name));
            } catch (e) {}
            const subFor = replTarget ? null : pendingSubFor(state, sessionKey, picked.name, lastAssistantTextGate);
            if (subFor) {
              const rS = await applyBasketSubstitute(sessionKey, email, subFor.name, picked.name + (picked.size ? ' - ' + picked.size : ''), picked.price, picked.size, subFor.qty ? { qty: subFor.qty } : undefined);
              if (!(rS && rS.success === false)) {
                state.pendingSubstitutes = (state.pendingSubstitutes || []).filter(x => x !== subFor.name); saveFlowState();
                console.log('[pick-list] pick replaces the not-carried ' + JSON.stringify(subFor.name) + ' -> ' + picked.name + ' x' + (subFor.qty || 1));
                const lbl = picked.name + (picked.size ? ' — ' + picked.size : '') + ' — $' + picked.price.toFixed(2);
                if (subFor.qty) {
                  const rP = 'Got it — ' + subFor.qty + 'x ' + lbl + ' in place of ' + subFor.name + '.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
                  return res.json({ text: rP, response: rP });
                }
                state.pendingQtyFor = picked.name; saveFlowState();
                const rP1 = 'Got it — ' + lbl + ' in place of ' + subFor.name + '. How many bottles would you like?';
                return res.json({ text: rP1, response: rP1 });
              }
            }
            const r = await applyBasketSubstitute(sessionKey, email, replTarget ? replTarget.name : '', picked.name + (picked.size ? ' - ' + picked.size : ''), picked.price, picked.size,
              fromAddList && !replTarget ? { newLine: true, addWord: pendAddI.intent.kind === 'new_line' }
                : modelPick ? Object.assign(modelPick.op === 'add' ? { newLine: true } : {}, modelPick.qty ? { qty: modelPick.qty } : {}) : undefined);   // add-item list: no same-type line inferred
            retirePendingFor(state, picked.name);
            if (fromAddList && replTarget && !(r && r.success === false)) console.log('[add-item] replaced ' + JSON.stringify(replTarget.name) + ' with ' + JSON.stringify(picked.name) + ' qty ' + (replTarget.qty || replTarget.quantity || 1) + ' - reason: ' + fromAddList.reason + ' (picked from the add-item list)');
            else if (fromAddList && r && r.success !== false && !r.replaced) console.log('[add-item] added as new line - ' + fromAddList.reason + ' (picked from the add-item list: ' + picked.name + ')');
            if (replTarget && !(r && r.success === false)) {
              const keptQty = (r && Number(r.qty) > 0 ? Number(r.qty) : 0) || replTarget.qty || replTarget.quantity || 1;   // the qty actually set (a bigger bottle keeps the volume: 100 x 375 -> 50 x 750)
              const rR = 'Got it — ' + keptQty + 'x ' + picked.name + (picked.size ? ' — ' + picked.size : '') + ' — $' + picked.price.toFixed(2) + ' (replacing ' + replTarget.name + ').' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
              return res.json({ text: rR, response: rR });
            }
            const added = picked.name + (picked.size ? ' — ' + picked.size : '') + ' — $' + picked.price.toFixed(2);
            // The pick replaced the line Rachel's question offered it for (swap-target.js in applyBasketSubstitute): its
            // quantity is known — said, never asked (Nov 10: "Robert Mondavi ... this one" -> "How many bottles?").
            if (!replTarget && r && r.success !== false && r.replaced && r.qty_known) {
              console.log('[pick-list] pick replaces ' + JSON.stringify(r.replaced) + ' — quantity ' + r.qty + ' known, not asked');
              const rRp = 'Got it — ' + (r.qty || 1) + 'x ' + added + ' in place of ' + r.replaced + '.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
              return res.json({ text: rRp, response: rRp });
            }
            // Ask quantity ONCE, at pick time — never silently default to 1 (real
            // complaint: a red wine was added at 1x with no question, while the white
            // got asked at order time). If the customer stated a number, use it.
            // A number inside the product's own name ("Knob Creek 12 Year") is not a quantity.
            let statedQty = modelPick ? modelPick.qty : (/^\d{1,2}$/.test(msgClean.trim()) ? 0 : require('./multipick.js').statedPickQty(msgClean, picked));
            if (statedQty <= 1 && fromAddList && pendAddI && pendAddI.qty > 1) { statedQty = pendAddI.qty; console.log('[pick] count ' + statedQty + ' from the add-item ask'); }
            if (statedQty > 1) {
              try { const it = JSON.parse(state.lastLineItems || '[]'); const nk = s => String(s||'').toLowerCase().replace(/[^a-z0-9]/g,''); const row = it.find(x => nk(x.name).indexOf(nk(picked.name).slice(0,12)) >= 0); if (row) { row.qty = statedQty; row.quantity = statedQty; row.qty_confirmed = true; state.lastLineItems = JSON.stringify(it); saveFlowState(); } } catch (e) {}
              const reply = 'Got it — ' + statedQty + 'x ' + added + ' added to your order.' + basketAfterChange(state) + '\n\nWould you like to see the estimated full price, place the order, generate a PDF proposal, or make any changes?';
              return res.json({ text: reply, response: reply });
            }
            state.pendingQtyFor = picked.name;
            saveFlowState();
            const reply = 'Got it — ' + added + '. How many bottles would you like?';
            return res.json({ text: reply, response: reply });
          }
        }
      }
    } catch (e) { console.log('[pick-list] error:', e.message); }
    // Loop fix: once a selection has been resolved (a merge succeeded), the same
    // "which would you like?" prompt must not keep re-opening the gate on every later
    // message — that caused the LLM to re-present the already-chosen options forever.
    const alreadyResolved = state.resolvedSelectionPrompt && state.resolvedSelectionPrompt === lastAssistantTextGate;
    const looksLikeSelectionPrompt = !alreadyResolved && /which (one|option|would)|would you like to (go with|choose|add)|works for you/i.test(lastAssistantTextGate);
    const hasPendingSub = state.pendingSubstitutes && state.pendingSubstitutes.length > 0;
    // Gate narrowed to genuine unavailable-item substitution ONLY. This block used to
    // also fire on any "which would you like?" reply (looksLikeSelectionPrompt), but
    // with no pending item it can't know what's being replaced, so it just ADDED qty 1
    // of whatever name it matched — the source of every stray 1x entry and duplicate
    // (real session: "Alamos Malbec" -> stray 1x; "replace Yellow Tail with Alamos" ->
    // added the item being REMOVED). Voluntary swaps and list selections now go to the
    // LLM's confirm_substitute, which resolves the real product and the right quantity.
    if (hasPendingSub && skipSubMerge) console.log('[substitute-merge] skipped — the annotated reply was read pair by pair this turn');
    if (hasPendingSub && !skipSubMerge && pickDeferredToLLM) console.log('[substitute-merge] skipped — the pick resolver handed this message to the LLM (more than a pick)');
    if (hasPendingSub && !skipSubMerge && !pickDeferredToLLM) {
      console.log('[substitute-merge] gate: hasPendingSub:', hasPendingSub, '| looksLikeSelectionPrompt:', looksLikeSelectionPrompt, '| message:', JSON.stringify(message).slice(0, 100));
      // Real gap found tonight: options are sometimes offered several turns apart
      // (e.g. gin options in one turn, triple sec options several turns earlier),
      // and the customer can confirm both together later — scanning only the single
      // most recent assistant message misses anything presented earlier. Scan the
      // last several assistant turns instead, so an option is still matchable even
      // if it wasn't the very last thing said.
      // Real root cause found tonight: sessions[sessionKey] stores each step of the
      // LLM's multi-step tool-use loop as a SEPARATE assistant message — including
      // trivial filler text like "Let me search for both simultaneously!" emitted
      // before a tool call. Scanning the last N raw assistant messages was picking up
      // these filler turns instead of the actual substantive reply (the one with real
      // candidate options and prices) that the customer saw in Slack — confirmed via
      // direct diagnostic logging showing recentAssistantTextSel as just filler text
      // with zero candidates ever extractable from it. Fix: extract text from EVERY
      // assistant message first, then filter to only those containing a "$" (any
      // genuine candidate-presenting reply will have a price; filler/procedural text
      // won't) before taking the last few for candidate extraction.
      // Use the ACTUAL outgoing reply texts tracked via lastRepliesBySession (see
      // definition near the top of the file) — NOT sessions[sessionKey], which does not
      // reliably contain the real formatted reply text (confirmed via direct diagnostic
      // logging: most "assistant" entries there are empty strings or filler, since a
      // turn's only model output can be a tool_use block with no accompanying text).
      const substantiveAssistantTexts = (lastRepliesBySession[sessionKey] || []).slice().reverse().filter(t => t.includes('$')).slice(0, 4);
      const recentAssistantTextSel = substantiveAssistantTexts.join(String.fromCharCode(10));

      // Extract candidate options Rachel presented, across two formats:
      // 1) Line-based "Name — Size — $Price" (bullets/numbered lists)
      // 2) Free-flowing prose "Name at $Price" or "Name — $Price" inline mentions
      // (real bug found tonight: prose like "Bombay Gin — 750 mL — $27.49. ... or
      // stick with Plymouth at $37.39, Drumshanbo at $43.99" mixes both styles in
      // one paragraph — a pure line-split regex misses the inline mentions entirely).
      const candidateLines = recentAssistantTextSel.split(String.fromCharCode(10));
      let candidates = []; // let: reassigned by the fragment filter below
      for (const line of candidateLines) {
        // Format 1: dash-separated, one option per visual line
        const priceMatch = line.match(/\$([\d.]+)/);
        if (priceMatch) {
          const beforePrice = line.slice(0, priceMatch.index);
          const dashSplit = beforePrice.split(/[—-](?!\s*\$)/);
          if (dashSplit.length >= 2) {
            let namePart = dashSplit[0];
            // Trim to only the text after the LAST sentence-boundary punctuation
            // (. ! ? :) — otherwise a preceding sentence like "Here's a more
            // affordable option: Bombay Gin" gets captured as the whole "name",
            // breaking brand-word matching entirely (confirmed a real bug tonight).
            const sentenceBoundary = namePart.match(/.*[.!?:]\s*/);
            if (sentenceBoundary) namePart = namePart.slice(sentenceBoundary[0].length);
            let name = namePart.replace(/^\s*\d+[\.\)]\s*/, '').replace(/\*/g, '').trim();
            if (name && name.split(' ').length <= 8) {
              const sizeMatch = beforePrice.match(/\d+(\.\d+)?\s*(mL|ML|L|oz|OZ)\b/);
              candidates.push({ name, price: parseFloat(priceMatch[1]), size: sizeMatch ? sizeMatch[0] : '' });
            }
          }
        }
        // Format 2: inline "Name at $Price" or "Name (— )?$Price" mentions, possibly
        // several per line/sentence — global match to catch all of them.
        const inlineRe = /([A-Za-z][A-Za-z0-9'’.\s]{2,40}?)\s*(?:—\s*)?(?:at\s+)?\$([\d.]+)/g;
        let m;
        while ((m = inlineRe.exec(line)) !== null) {
          let name = m[1].replace(/^\s*\d+[\.\)]\s*/, '').replace(/\*/g, '').trim();
          // Skip if this looks like a duplicate of something format-1 already caught,
          // or if the "name" is just leftover connector words with nothing brand-like.
          if (!name || name.split(' ').length > 8) continue;
          const alreadyHave = candidates.some(c => c.name.toLowerCase() === name.toLowerCase());
          if (alreadyHave) continue;
          candidates.push({ name, price: parseFloat(m[2]), size: '' });
        }
      }

      // Reject fragment "candidates". The inline regex can start matching mid-token,
      // producing junk like "x12 Oz", "ML", "OZ", "Got it", "Well within your" — and
      // one of those junk fragments once WON a merge and replaced real Stella Artois
      // with a phantom "x12 Oz" item. A real product name starts with a letter that
      // isn't glued to a preceding digit, is not just a size unit, and isn't filler.
      function isPlausibleProductName(n) {
        const s = String(n || '').trim();
        if (!s) return false;
        if (/^(x\d|ML|L|OZ|mL|oz)\b/i.test(s)) return false;              // "x12 Oz", "ML", "OZ"
        if (/^(got it|well within|of your|at|hmm|keep as|is and|for the|within|here's|spirits bumped)/i.test(s)) return false; // filler
        if (!/[A-Za-z]{3,}/.test(s)) return false;                           // needs a real word
        if (/^\d/.test(s)) return true;                                     // "3x Rittenhouse..." is fine
        return true;
      }
      candidates = candidates.filter(c => isPlausibleProductName(c.name));
      if (candidates.length > 0) {
        const msgLowerSel = message.toLowerCase().replace(/\*/g, '');
        // Real false-positive risk found tonight: a compound message like "Hiram Walker
        // is good, but I need a gin same price as New Amsterdam" mentions "New Amsterdam"
        // (a REJECTED option) alongside confirming a different one — matching on "does
        // the candidate's first word appear ANYWHERE in the message" would incorrectly
        // treat the rejected option as the customer's pick. Now require a genuine
        // confirmation phrase to appear NEAR the candidate's mention (within ~40 chars
        // after it), not just anywhere in the message — "New Amsterdam" appearing in a
        // "same price as X" clause, far from any confirmation language, correctly won't
        // match; "Hiram Walker ... is good" (confirmation immediately after) will.
        // Real, definitive root cause found tonight (traced through every single failed
        // test): requiring an explicit confirmation phrase near the candidate mention was
        // TOO STRICT — it silently blocked the single most common way customers actually
        // confirm a choice: simply restating the option verbatim (e.g. "Bombay Original —
        // 750 mL — $27.49"), with no "is good"/"works"/etc at all. Two-tier matching now:
        // Tier 1 — if the customer's message is short and dominated by ONE candidate's
        // name (no confirmation phrase required — restating the option IS the
        // confirmation). Tier 2 — for longer/compound messages that mention a candidate's
        // brand word alongside other content, still require nearby confirmation language,
        // since that's exactly the scenario that caused a real false positive earlier
        // tonight ("...same price as New Amsterdam" incorrectly matching the rejected item).
        const wordsInMsg = msgLowerSel.replace(/[^a-z0-9\s]/gi, ' ').split(/\s+/).filter(Boolean);
        const isShortMsg = wordsInMsg.length <= 10;
        const confirmPhrases = ['is good', 'sounds good', 'i like', 'works', "let's go", 'lets go', "i'll take", 'ill take', 'yes', 'good choice', 'perfect', 'great'];

        // Match on the first TWO words when available, not just one — real ambiguity
        // found tonight: two candidates sharing a brand ("Bombay Original" vs "Bombay
        // Sapphire") both matched on "bombay" alone, leaving Tier 1 unable to pick either.
        function candidateWordMatch(c) {
          const nameWords = c.name.split(' ').filter(w => w.length > 2);
          const phrase = nameWords.slice(0, 2).join(' ').toLowerCase();
          if (!phrase) return null;
          const phraseRe = new RegExp(phrase.replace(/[^a-z0-9\s]/gi, '').split(/\s+/).join('\\s+'), 'i');
          const twoWordMatch = phraseRe.exec(msgLowerSel);
          if (twoWordMatch) return twoWordMatch;
          // Fall back to single-word match only if there's just one word to work with
          // (e.g. a one-word product name) — otherwise require the fuller phrase above.
          if (nameWords.length === 1) {
            const wordRe = new RegExp('\\b' + nameWords[0].toLowerCase().replace(/[^a-z0-9]/gi, '') + '\\b', 'i');
            return wordRe.exec(msgLowerSel);
          }
          return null;
        }

        let matched = null;

        // Tier 0.5 — EXACT full-name match, checked before every heuristic. The 2-word
        // heuristic below is still ambiguous when candidates share their first two
        // words ("Angostura Bitters" vs "Angostura Bitters Cocoa"): "swap with Angostura
        // Bitters" matched both, so Rachel re-asked three times. If the message contains
        // a candidate's complete name as a whole phrase, that candidate wins outright.
        // Where one name is a prefix of another, prefer the LONGEST name the message
        // actually contains — so "Angostura Bitters" (no "Cocoa" in the message) picks
        // the plain bitters, while "Angostura Bitters Cocoa" picks the cocoa one.
        {
          const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
          const msgN = ' ' + norm(msgLowerSel) + ' ';
          let exact = candidates
            .filter(c => { const n = norm(c.name.replace(/^\d+x\s*/i, '')); return n.length >= 4 && msgN.indexOf(' ' + n + ' ') >= 0; })
            .sort((a, b) => b.name.length - a.name.length);
          // "replace X with Y" / "swap X for Y" / "Y instead of X": the message contains
          // BOTH names; longest-wins picked X (the item being removed). Prefer the
          // candidate positioned as the replacement.
          if (exact.length > 1) {
            const withM = msgN.match(/\b(?:replace|swap|change|switch)\b.*?\b(?:with|for|to)\b(.*)$/);
            const insteadM = msgN.match(/^(.*?)\binstead of\b/);
            const tail = withM ? withM[1] : (insteadM ? insteadM[1] : null);
            if (tail) {
              const inTail = exact.filter(c => (' ' + tail + ' ').indexOf(' ' + norm(c.name.replace(/^\d+x\s*/i, '')) + ' ') >= 0);
              if (inTail.length) exact = inTail;
            }
          }
          if (exact.length > 0) {
            matched = exact[0];
            console.log('[substitute-merge] Tier 0.5 exact full-name match:', JSON.stringify(matched.name));
          }
        }

        // Tier 0: bare affirmative with NO item name at all (e.g. "sounds good", "yes")
        // replying to a single-candidate proposal question (e.g. "Bombay London Dry
        // Gin — 750 mL — $27.49. Works for you?") — real gap found tonight: this is a
        // completely normal way to confirm, but neither Tier 1 nor Tier 2 can match it
        // since both require the candidate's name to appear in the CUSTOMER's own
        // message, and here it doesn't at all — the item is identified purely by
        // Rachel's immediately preceding question. Only look at Rachel's SINGLE most
        // recent message (not the wider multi-turn scan) so a bare "yes" doesn't
        // accidentally confirm some OLDER option from several turns back.
        const bareAffirmatives = ['yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'good', 'fine'];
        const isBareAffirmative = !isShortMsg ? false : (
          confirmPhrases.some(p => msgLowerSel.trim() === p || msgLowerSel.trim().startsWith(p + ' ') || msgLowerSel.trim().startsWith(p + '.') || msgLowerSel.trim().startsWith(p + '!')) ||
          bareAffirmatives.some(w => msgLowerSel.trim() === w)
        );
        if (isBareAffirmative && substantiveAssistantTexts.length > 0) {
          const singleMsgText = substantiveAssistantTexts[0];
          const singleMsgPriceMatches = [...singleMsgText.matchAll(/\$([\d.]+)/g)];
          if (singleMsgPriceMatches.length === 1) {
            const onlyPriceMatch = singleMsgPriceMatches[0];
            const beforeOnlyPrice = singleMsgText.slice(0, onlyPriceMatch.index);
            const dashSplitSingle = beforeOnlyPrice.split(/[—-](?!\s*\$)/);
            if (dashSplitSingle.length >= 2) {
              let namePartSingle = dashSplitSingle[0];
              const sentenceBoundarySingle = namePartSingle.match(/.*[.!?:]\s*/);
              if (sentenceBoundarySingle) namePartSingle = namePartSingle.slice(sentenceBoundarySingle[0].length);
              const nameSingle = namePartSingle.replace(/^\s*\d+[\.\)]\s*/, '').replace(/\*/g, '').trim();
              // Real bug: 'Yes' to Rachel's clarifying question "To clarify — ... around
              // $20/bottle ...?" was read as accepting a product named "To clarify" at $20.
              // Require an offer shape: no question/clarifier lead-in, and a price that is
              // a line/list price (not "around $20", "$20/bottle", "$20 per bottle").
              const lastTxtT0 = substantiveAssistantTexts[substantiveAssistantTexts.length - 1] || '';
              const looksLikeQuestionName = /^(to clarify|just to (confirm|clarify)|do you|would you|should i|shall i|which|can i|could i|are you|is that|so you)/i.test(nameSingle);
              const priceIsRate = /(around|about|approx\.?|roughly|under|over|up to|~)\s*\$\s*[\d.,]+/i.test(lastTxtT0) || /\$\s*[\d.,]+\s*(\/|per\b|a bottle|each bottle|apiece)/i.test(lastTxtT0);
              const looksLikeOffer = !looksLikeQuestionName && !priceIsRate;
              if (!looksLikeOffer) console.log('[substitute-merge] Tier 0 skipped — last reply is a question/rate, not a product offer:', JSON.stringify(nameSingle));
              if (looksLikeOffer && nameSingle && nameSingle.split(' ').length <= 8) {
                const sizeMatchSingle = beforeOnlyPrice.match(/\d+(\.\d+)?\s*(mL|ML|L|oz|OZ)\b/);
                if (!matched) matched = { name: nameSingle, price: parseFloat(onlyPriceMatch[1]), size: sizeMatchSingle ? sizeMatchSingle[0] : '' };
                console.log('[substitute-merge] Tier 0 (bare affirmative to single-candidate question) matched:', nameSingle);
              }
            }
          }
        }

        if (!matched && isShortMsg) {
          // Tier 1: short message — a single matching candidate is treated as a direct
          // restatement/confirmation, no extra phrase needed.
          const tier1Matches = candidates.filter(c => candidateWordMatch(c) !== null);
          if (!matched && tier1Matches.length === 1) matched = tier1Matches[0];
        }
        if (!matched) {
          // Tier 2: longer/compound message — require genuine confirmation language
          // near the mention, to avoid matching a candidate referenced only in passing
          // or in a rejecting/comparative context.
          matched = candidates.find(c => {
            const wordMatch = candidateWordMatch(c);
            if (!wordMatch) return false;
            const windowAfter = msgLowerSel.slice(wordMatch.index, wordMatch.index + 60);
            return confirmPhrases.some(p => windowAfter.includes(p));
          }) || null;
        }

        if (matched) {
          try {
            // Real bug found tonight: with multiple items pending substitution
            // simultaneously (e.g. both a Gin AND a Triple Sec), blindly using
            // pendingSubstitutes[0] as "the original item this replaces" credited the
            // WRONG item — a chosen Triple Sec candidate was reported as replacing the
            // Gin, just because Gin happened to be first in the array. Match the
            // candidate's own category/type (vodka, gin, triple sec, etc.) against each
            // pending item to find the one it actually corresponds to, falling back to
            // index 0 only if no type-based match is found.
            const TYPE_MATCH_KEYWORDS = ['triple sec', 'vodka', 'gin', 'rum', 'tequila', 'whiskey', 'whisky', 'bourbon', 'scotch', 'cognac', 'brandy', 'liqueur', 'wine', 'beer', 'seltzer', 'champagne', 'cider'];
            const matchedNameLower = matched.name.toLowerCase();
            const matchedCandidateType = TYPE_MATCH_KEYWORDS.find(t => matchedNameLower.includes(t));
            const hasOriginalToReplace = state.pendingSubstitutes && state.pendingSubstitutes.length > 0;
            let originalItemName = null;
            if (hasOriginalToReplace) {
              originalItemName = (matchedCandidateType && state.pendingSubstitutes.find(p => p.toLowerCase().includes(matchedCandidateType))) || pendingOriginalByType(state.pendingSubstitutes, matched.name);
              if (!originalItemName) console.log('[substitute-merge] ' + JSON.stringify(matched.name) + ' is not the same kind as any pending item ' + JSON.stringify(state.pendingSubstitutes) + ' — added, nothing replaced');
            }
            let items = [];
            try { items = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
            // Already a basket line: the message is about that line (a quantity, "update for Fiji water"), not a pick.
            // Real bug (Oct 1, DC): it answered "I couldn't find FIJI water in the catalog, so nothing was changed".
            if (basketLineFor(items, matched.name) >= 0) {
              console.log('[substitute-merge] SKIPPED — ' + JSON.stringify(matched.name) + ' is already a basket line; left to the LLM');
              throw { skipMerge: true };
            }
            // A message that is more than this pick (a question, a second product) goes to the LLM whole, as in the pick
            // resolver above. Real (Oct 15 nightly, F-0045): the options list had "Michter's US*1" (catalog name), the pick
            // resolver didn't see a numbered pick, and "Michter's US1 ... looks good. Do you have Casamigos Blanco?" was
            // merged here — the Casamigos question dropped.
            const mLeft = require('./multipick.js').pickLeftover(message.replace(/\*/g, ''), { name: matched.name.replace(/\*/g, ''), size: matched.size });
            if (mLeft.length) {
              console.log('[substitute-merge] SKIPPED — message is more than a pick of ' + JSON.stringify(matched.name) + ' (leftover: ' + JSON.stringify(mLeft.slice(0, 12)) + '); left to the LLM');
              throw { skipMerge: true };
            }
            let qtyToUse = 1;
            // Route through applyBasketSubstitute so the item is RESOLVED to a real catalog
            // product (productId/upc/establishmentId). This block used to hand-build the
            // line item with product_id:'', upc:'', establishmentId:'' — real bug: a
            // "yes" to a Tito's substitute pushed a bare name, and createCorpOrder failed
            // on a product with no identifiers ("system error placing the order").
            if (originalItemName) {
              const removeIdx = basketLineFor(items, originalItemName);   // whole words: "La" never matches "Blanc"
              if (removeIdx >= 0) qtyToUse = items[removeIdx].qty || items[removeIdx].quantity || 1;
              else qtyToUse = (state.unavailableQty || {})[originalItemName] || requestedQtyFor(sessionKey, originalItemName) || 1;   // never in the basket (not carried)
            }
            // A count the customer put right before the product ("so 4 The Prisoner Red Blend") — never a price ("$53.54").
            // Real (Oct 2, DC): "I did ask for 4 reds.. so 4 The Prisoner Red Blend" added 1x.
            if (!originalItemName) {
              const lead = (String(matched.name).toLowerCase().replace(/^the\s+/, '').match(/[a-z0-9']{3,}/) || [''])[0];
              const qm = lead && String(message || '').match(new RegExp('(?:^|[^$.\\d])\\b(\\d{1,3})\\s*(?:x\\s*)?(?:bottles?\\s+(?:of\\s+)?|cases?\\s+(?:of\\s+)?)?(?:the\\s+)?' + lead.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'));
              if (qm && +qm[1] > 0) { qtyToUse = +qm[1]; console.log('[substitute-merge] quantity stated with the product: ' + qtyToUse); }
            }
            const subRes = await applyBasketSubstitute(sessionKey, email, originalItemName || '', matched.name + (matched.size ? ' - ' + matched.size : ''), matched.price, matched.size);
            if (subRes && subRes.success === false) {
              // Never claim a replacement that was refused (unresolved product, or no quantity known: ask it).
              const rRef = subRes.needs_quantity ? subRes.ask_customer : 'I couldn\'t find "' + matched.name + '" in the catalog, so nothing was changed. Tell me the product you\'d like and I\'ll look it up.';
              return res.json({ text: rRef, response: rRef });
            }
            // applyBasketSubstitute adds at qty 1 (or the replaced item's qty when it finds
            // the original); enforce the intended qty explicitly.
            try {
              const itemsAfter = JSON.parse(state.lastLineItems || '[]');
              const normQ = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
              const added = itemsAfter.find(it => normQ(it.name).indexOf(normQ(matched.name).slice(0, 12)) >= 0);
              if (added && qtyToUse > 1) { added.qty = qtyToUse; added.quantity = qtyToUse; state.lastLineItems = JSON.stringify(itemsAfter); }
              // The reply states the line's real qty: applyBasketSubstitute may have given it a not-carried line's qty
              // (Oct 15: basket 5x Michter's, reply "1x ... has been added").
              else if (added && (added.qty || added.quantity) > qtyToUse) qtyToUse = added.qty || added.quantity;
            } catch (e) {}
            const newLineItems = state.lastLineItems;
            const replacing = !!(hasOriginalToReplace && originalItemName);   // never "has replaced null" (Oct 2, DC)
            if (replacing) state.pendingSubstitutes = state.pendingSubstitutes.filter(p => p !== originalItemName);
            saveFlowState();
            try { saveBasket(email, newLineItems, '', format).catch(() => {}); } catch (e) {}
            // Mark this selection prompt as resolved so the gate won't re-open on it.
            state.resolvedSelectionPrompt = lastAssistantTextGate;
            saveFlowState();
            console.log('[substitute-merge]', replacing ? 'replaced' : 'added (no original to replace)', replacing ? JSON.stringify(originalItemName) + ' with' : '', JSON.stringify(matched.name), 'qty', qtyToUse);

            const stillPending = replacing && state.pendingSubstitutes.length > 0;
            const confirmReply = 'Got it — ' + qtyToUse + 'x ' + matched.name + (matched.size ? ' (' + matched.size + ')' : '') +
              ' at $' + matched.price.toFixed(2) + ' ea ' + (replacing ? 'has replaced ' + originalItemName + ' in your order.' : 'has been added to your order.') +
              basketAfterChange(state) +
              (stillPending ? ' Still need a substitute for: ' + state.pendingSubstitutes.join(', ') + '.' : ' Would you like to place the order, generate a PDF proposal, or make any changes?');
            return res.json({ text: confirmReply, response: confirmReply });
          } catch (e) {
            if (!(e && e.skipMerge)) console.error('[substitute-merge] error:', e.message);
            // Fall through to the normal LLM path on error rather than failing the turn.
          }
        }
      }
    }

    // Search-result cache invalidation check — this clears the L1/L2 SEARCH-RESULT
    // caches only, NOT the active order (state.lastLineItems). A genuine, severe bug
    // found and fixed tonight: fingerprint(message) hashes the raw message TEXT, so it
    // changes on virtually every single turn (customers essentially never repeat the
    // exact same message) — the previous code nulled state.lastLineItems here too,
    // meaning the customer's ENTIRE active order was silently wiped on almost every
    // turn, "masked" only when that same turn's tool call happened to rebuild the
    // basket from scratch (e.g. custom_list/menu_build) — but permanently destroyed on
    // any turn that didn't (e.g. a plain product_query while resolving a substitution),
    // which is exactly what caused a real ~20-item order to collapse down to just 2
    // leftover search-result items. The active order must persist across turns
    // regardless of what the customer's raw message text was — only explicit actions
    // (a fresh custom_list/menu_build build, a zip change, an explicit reset) should
    // ever clear it, never an incidental hash-of-the-message-text change.
    const fp = fingerprint(message);
    if (fp !== state.lastFingerprint || state.zip !== state.lastZip) {
      if (state.lastFingerprint && state.lastZip) {
        clearCache(email, format);
        console.log('[cache] search-result cache invalidated: new request or zip changed (active order preserved)');
      }
      state.lastFingerprint = fp;
      state.lastZip = state.zip;
      saveFlowState();
    }

    // Load GBrain context
    let gbrainContext = '';
    if (email && !skip_gbrain) {
      gbrainContext = await getCustomerContext('', '', context?.client_id || 'airculinaire', email).catch(() => '');
    } else if (skip_gbrain && gbrain_context) {
      gbrainContext = gbrain_context;
    }

    // Load cached package if available
    const cacheKey = makeCacheKey(email, state.zip, fp);
    // Only into a session that has a basket of its own. The key is sender+zip+request, not the session: a NEW email
    // thread with the same list got another thread's (edited) basket as its ACTIVE PACKAGE (Oct 2, QA email-which-
    // proposal) — the LLM skipped the build, billed client "fooda", called SendEmail, and the quote reply wasn't built in code.
    let ownBasket = []; try { ownBasket = JSON.parse(state.lastLineItems || '[]'); } catch (e) {}
    if (packageCache[cacheKey] && ownBasket.length) {
      context.saved_package = packageCache[cacheKey];
      console.log('[package] L1 cache hit:', cacheKey);
    } else if (packageCache[cacheKey]) console.log('[package] L1 cache NOT used — this session has no basket of its own (a new session builds fresh): ' + cacheKey);

    // Build address rule for Rachel
    context.saved_zip = state.zip;
    const addressRule = `\n\n## DELIVERY ADDRESS\nZip: ${state.zip}. Address: ${state.address}. Use this zip for ALL ShoppingAgent calls. NEVER ask about address or age — both are already confirmed.\n\n## AGE\nCustomer is verified 21+. Never ask for age.`;

    // Append saved package rule if exists
    let fullAddrRule = addressRule;
    if (context.saved_package) {
      fullAddrRule += `\n\n## ACTIVE PACKAGE\nline_items: ${context.saved_package}\nFor brand swaps: keep quantities, swap only requested item. Call ShoppingAgent intent=custom_list with updated named_products.`;
    }
    // Once the customer has answered the mixers question, say so explicitly — otherwise
    // the LLM re-asks "would you also like to add mixers...?" on every later turn.
    try {
      const stMx = getState(sessionKey);
      // After a deterministic pick-list add, the LLM's context still holds the option
      // list with no sign it was answered, so it re-presents the options on every later
      // request (real loop: "add a grey goose" re-listed the Kendall Jackson options;
      // "estimated full price" re-listed BOTH lists). Tell it the pick is resolved and
      // show the live basket so additions are treated as additions.
      if (stMx.lastPickResolved && Date.now() - stMx.lastPickResolved.at < 30 * 60 * 1000) {
        fullAddrRule += `\n\n## PICK LIST RESOLVED\nThe customer already chose "${stMx.lastPickResolved.name}${stMx.lastPickResolved.size ? ' ' + stMx.lastPickResolved.size : ''}" from the options you presented; it is IN the basket. Do NOT re-present those options or ask which one they want again. Treat any new product request as an ADDITION to the basket.`;
      }
      try {
        const liveItems = JSON.parse(stMx.lastLineItems || '[]');
        if (liveItems.length) fullAddrRule += `\n\n## CURRENT BASKET (authoritative)\n` + liveItems.map(li => `${li.qty || li.quantity || 1}x ${li.name} — $${(parseFloat(li.price) || 0).toFixed(2)}`).join('\n') + `\nWhen the customer asks for the estimate, price, or to place the order, use THESE items — never re-list options for items already here.`;
      } catch (e) {}
      if (stMx.mixerAnswered) fullAddrRule += `\n\n## MIXERS ALREADY ANSWERED\nThe customer has already answered the mixers/water/soda/ice/cups question for this package. Do NOT ask it again. End replies with the place-order / proposal / changes options instead.`;
    } catch (e) {}
      // Inject the persisted event parameters (OUTSIDE the saved_package branch: that
      // branch depends on an in-memory cache that is empty after every restart, which
      // is exactly when these persisted params are needed). Fires whenever they exist.
      // Inject the persisted event parameters so a single-parameter change (new budget,
      // new headcount) can rebuild using everything else already known — even after a
      // restart wiped the LLM's conversation memory.
      // The customer's drink rate (drink-rate.js): drinks per person for the WHOLE event, kept for the conversation (Nov 25, DC)
      try {
        const stDR = getState(sessionKey), frDR = ((await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {}).drink_rate;
        // the model reads the rate (whole event vs per hour); the pattern only when the model gave none (logged)
        let rNow = frDR && +frDR.per_person > 0 && !frDR.per_hour ? { dpp: +frDR.per_person, said: 'model' } : null;
        if (!rNow && !(frDR && frDR.per_hour)) { rNow = require('./drink-rate.js').rateIn(message); if (rNow) FR.gap('drink_rate', 'missed', rNow, null, { session: sessionKey, said: message, qa: isQA }); }
        if (rNow && (!stDR.drinkRate || stDR.drinkRate.dpp !== rNow.dpp)) { stDR.drinkRate = rNow; console.log('[drink-rate] ' + rNow.dpp + ' drinks per person for the whole event (not per hour), kept: ' + JSON.stringify(rNow.said)); }
        if (stDR.drinkRate) fullAddrRule += '\n\n' + require('./drink-rate.js').note(stDR.drinkRate);
        // stock they already have (the fact reader's on_hand): counted toward the drinks, never ordered (Nov 25, DC)
        const ohN = (((await FR.factsFor(message, { qa: isQA }).catch(() => null)) || {}).on_hand) || null;
        if (Array.isArray(ohN) && ohN.length) stDR.onHandModel = ohN;
        if (Array.isArray(stDR.onHandModel) && stDR.onHandModel.length) fullAddrRule += '\n\n## STOCK THE CUSTOMER ALREADY HAS (read in code)\n' + stDR.onHandModel.map(o => '- ' + (o.qty ? o.qty + ' ' + (o.unit || 'cases') + ' of ' : '') + o.name).join('\n') + '\nNever add these to the order. They count toward the drinks needed (a case of beer / seltzer = 24 drinks): drinks still needed = total drinks - these.';
      } catch (e) { console.log('[drink-rate] error: ' + e.message); }
      try {
        const stEP = getState(sessionKey);
        if (stEP.eventParams) {
          const ep = stEP.eventParams;
          fullAddrRule += `\n\n## EVENT PARAMETERS (already established — REUSE these, do not re-ask)\nguests: ${ep.guests || 'unknown'} | hours: ${ep.hours || (ep.drinks_per_person ? ep.drinks_per_person + ' drinks/person' : 'unknown')} | budget: ${ep.budget ? '$' + ep.budget : 'unknown'}` + (ep.categories ? ` | categories: ${JSON.stringify(ep.categories)}` : '') + (ep.named_products ? `\nnamed_products: ${ep.named_products}` : '') + `\nIf the customer changes ONE of these (e.g. a new budget), rebuild with the SAME intent (${ep.intent || 'custom_list'}) using all the other values above unchanged.`;
        }
      } catch (e) {}


    // Call Rachel
    try { getState(sessionKey).builtTotals = null; } catch (e) {}
    let output = await callRachel({ sessionKey, message, context, format, gbrainContext, addressRule: fullAddrRule, email });
    // EVERY CLEAR SWAP NOW (Dec 11, DC's email "Grey Goose for the vodka and Casamigos for tequila, and Coronas for beer and Kim
    // Crawford Sauv blanc for white wine"): the model asked which Corona / Kim Crawford and left the vodka + tequila swaps for later,
    // then forgot them. The turn reader's swaps (add_new replacing a basket line) that the model did not make are made in code when
    // the products it searched this turn hold exactly ONE match for the named product; the rest wait on the customer's pick.
    try {
      const stS = getState(sessionKey), swS = stS.editTurnOnly ? (stS.turnSwaps || []) : [];
      if (swS.length) {
        let bS = []; try { bS = JSON.parse(stS.lastLineItems || '[]') || []; } catch (e) {}
        let shS = []; try { if (stS.lastShownAt && Date.now() - stS.lastShownAt < 15 * 60000) shS = JSON.parse(stS.lastShownProducts || '[]') || []; } catch (e) {}
        const wd = t => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 2);
        const doneS = [];
        for (const t of swS) {
          if (!bS.some(li => li.name === t.out)) continue;   // already swapped (by the model) or gone
          const want = wd(t.name);
          const hits = shS.filter(p => want.length && want.every(w => wd(p.name).some(x => x === w || x === w.replace(/s$/, ''))));
          const uniq = [...new Map(hits.map(p => [String(p.product_id || p.name), p])).values()];
          if (uniq.length !== 1) { console.log('[swap-now] ' + JSON.stringify(t.name) + ' for ' + t.out + ': ' + uniq.length + ' matching product(s) shown — left for the customer\'s pick'); continue; }
          const p = uniq[0], r = await applyBasketSubstitute(sessionKey, email, t.out, p.name, p.price, p.size || '');
          if (r && r.success !== false) { doneS.push(t.out + ' \u2192 ' + p.name); console.log('[swap-now] made in code: ' + t.out + ' -> ' + p.name + ' (the model read the swap, the reply left it for later)'); }
          else console.log('[swap-now] NOT made: ' + t.out + ' -> ' + p.name + ' — ' + ((r && r.error) || 'no result'));
        }
        if (doneS.length) {
          let bN = []; try { bN = JSON.parse(stS.lastLineItems || '[]') || []; } catch (e) {}
          const left = swS.filter(t => bN.some(li => li.name === t.out));
          output = String(output || '').trimEnd() + '\n\nAlready swapped (same quantities):\n' + doneS.map(d => '\u2022 ' + d).join('\n');
          if (!left.length && stS.lastProposalUrl) {
            try { const url = await quotePdf(stS, bN, String(stS.savedClientName || '').trim(), stS.savedEventDate || '', 0); output += '\n\nYour updated PDF proposal is attached: ' + url; console.log('[swap-now] proposal regenerated: ' + url); } catch (e) { console.log('[swap-now] proposal regeneration FAILED: ' + e.message); }
          }
          saveFlowState();
        }
      }
    } catch (e) { console.log('[swap-now] error: ' + e.message); }
    // A package built this turn is always shown with its totals — in code, not left to the LLM.
    // Real bug (event-serving-mix, Sep 27 nightly): the custom_list build succeeded but ginger
    // beer and lime juice were unavailable; the LLM narrated the gap, listed the items and
    // dropped the Product total / grand total block entirely.
    try {
      const bt = getState(sessionKey).builtTotals;
      if (bt && getState(sessionKey).taxExempt) { const g0 = parseFloat(bt.grand) - (parseFloat(bt.tax) || 0); bt.grand = (Math.round(g0 * 100) / 100).toFixed(2); bt.tax = '0.00'; bt.taxExempt = true; }
      // Only when the reply presents the package ("8x Name — $x" lines, also "Red: 8x ..."); an options list after a
      // build (reprice: "1. Name — $24.19") is not a package and gets no totals.
      const pkgLines = (output.match(/(?:^|[\s:])[*_]?\d{1,3}x\s[^\n]*\$\d/gm) || []).length;
      if (bt && pkgLines >= 2 && !/product total/i.test(output)) {
        const b = format === 'slack' ? '*' : '';
        const block = 'Product total: $' + bt.pt + '\n' + (bt.taxExempt ? 'Estimated Tax (exempt)' : 'Estimated Tax (10%)') + ': $' + bt.tax + '\nEstimated Delivery: $' + bt.del + '\nService Charge (10%): $' + bt.svc + '\nTip (5%): $' + bt.tip + '\n' + b + 'Estimated grand total: $' + bt.grand + (bt.budget ? ' of your $' + bt.budget + ' budget' : '') + b;
        const paras = output.trimEnd().split(/\n\s*\n/);
        if (paras.length > 1 && /\?\s*\**\s*$/.test(paras[paras.length - 1])) paras.splice(paras.length - 1, 0, block); else paras.push(block);
        output = paras.join('\n\n');
        console.log('[reply] totals added in code — the LLM omitted them for this turn\'s build (product total $' + bt.pt + ')');
      }
    } catch (e) { console.error('[reply] totals insert failed:', e.message); }
    // Tax set to $0 this session: an estimate the LLM wrote with tax is corrected in code (the tax line to $0.00, the
    // grand total down by that amount). Real (Oct 5, DC): "Estimated tax (10%): $79.16" right after "the tax should be 0".
    if (getState(sessionKey).taxExempt) {
      const tm = output.match(/^([*_]*Estimated tax[^\n$]*?):?\s*\$([\d,]+\.\d{2})[*_]*\s*$/im);
      const oldTax = tm ? parseFloat(tm[2].replace(/,/g, '')) : 0;
      if (tm && oldTax > 0) {
        output = output.replace(tm[0], 'Estimated tax (exempt): $0.00');
        output = output.replace(/(Estimated grand total:?\s*\$)([\d,]+\.\d{2})/i, (m0, a, g) => a + (Math.round((parseFloat(g.replace(/,/g, '')) - oldTax) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
        console.log('[tax] the reply showed tax $' + oldTax.toFixed(2) + ' — set to $0 in code (tax-exempt this session)');
      }
    }
    try { output = rewriteEstimateLines(output, getState(sessionKey)); } catch (e) { console.error('[fees] estimate rewrite failed:', e.message); }
    // A per-person figure is the reply's own grand total / guests, in code (Nov 10, DC on Claude Code: "~$31.84" for
    // $470.41 / 15 = $31.36, "~$33.67" for $33.16). Guests = the line's "(15 guests)", else the event's guest count.
    try {
      const gm = output.match(/(?:Estimated )?grand total:?\**\s*\$([\d,]+\.\d{2})/i);
      if (gm) {
        const grandPP = parseFloat(gm[1].replace(/,/g, ''));
        output = output.replace(/^([^\n]*\bper[- ](?:person|guest|head)\b[^\n$]*?)(~?\s*\$)([\d,]+(?:\.\d{1,2})?)/gim, (m0, pre, dol, amt) => {
          const gN = (pre.match(/\b(\d{1,4})\s+(?:guests|people|persons)\b/i) || [])[1] || (getState(sessionKey).eventParams || {}).guests;
          const g = parseInt(gN, 10);
          if (!(g > 0)) return m0;
          const pp = Math.round(grandPP / g * 100) / 100, old = parseFloat(amt.replace(/,/g, ''));
          if (Math.abs(pp - old) < 0.01) return m0;
          console.log('[per-person] the reply said $' + old.toFixed(2) + ' — set to $' + pp.toFixed(2) + ' in code (grand total $' + grandPP.toFixed(2) + ' / ' + g + ' guests)');
          return pre + dol + pp.toFixed(2);
        });
      }
    } catch (e) { console.error('[per-person] rewrite failed:', e.message); }
    // Category subtotals ("Wine total: $X") on every package reply — computed from the build, not left to
    // the LLM (it wrote them in about half the Sep 27-28 QA runs). See package-subtotals.js.
    try {
      const bt = getState(sessionKey).builtTotals;
      const pkgLines = (output.match(/(?:^|[\s:])[*_]?\d{1,3}x\s[^\n]*\$\d/gm) || []).length;
      if (bt && bt.lineItems && pkgLines >= 2) {
        const subs = categorySubtotals(bt.lineItems, bt.pt);
        if (subs.skip) console.log('[reply] subtotals SKIPPED (' + subs.skip + ')');
        else if (subs.length) {
          const r = applySubtotals(output, subs, format === 'slack');
          output = r.text;
          console.log('[reply] subtotals in code: ' + subs.map(c => c.label + ' $' + c.total.toFixed(2)).join(', ') + (r.fallback.length ? ' | no section header for ' + r.fallback.join(', ') + ' — placed before Product total' : ''));
        }
      }
    } catch (e) { console.error('[reply] subtotals insert failed:', e.message); }

    // ── Post-process: mixer/CTA using explicit state ─────────────────────
    const noKw = ['no', 'nope', 'no thanks', 'no worries', "that's all", 'thats all', "i'm good", 'im good', 'nothing else'];
    const hasProposal = output.toLowerCase().includes('your proposal') || output.includes('proposals/bevvi-proposal') || output.includes('download proposal');
    const isEventPackage = output.includes('Product total') || output.includes('Estimated grand total') || output.includes('grand total');
    const isSingleProduct = !isEventPackage && output.includes('$') && (output.match(/\d+ML/i) !== null || output.match(/\d+L\b/) !== null) && output.split('$').length <= 3;
    // Real bug: replies said "Estimated Grand Total", which does NOT contain the
    // substring 'Estimated total', so packageShown never got set, the deterministic
    // mixer-decline handler stayed gated off, and "no" to mixers looped forever.
    const packageJustShown = isEventPackage || /estimated (grand )?total|product total/i.test(output);
    // A keyword list can never keep up with the LLM's open-ended phrasing (it improvises
    // freely — "want me to go ahead?", "shall I get this started?", "ready to order?", etc.
    // are all valid ways to ask the same thing, and new phrasings appear constantly). The
    // robust, general signal: if the LLM's reply already ends with a question mark, it
    // already asked the customer something — never append a second question on top of it.
    const trimmedOutputForCTA = output.trim();
    const endsWithQuestion = trimmedOutputForCTA.endsWith('?');
    const ctaPatterns = [
      'place the order', 'place an order', 'placing the order', 'placing an order',
      'pdf proposal', 'generate a proposal', 'generate the proposal',
      'make any changes', 'any changes', 'anything else', 'would you like to',
      'shall i', 'let me know if'
    ];
    const outputLowerForCTA = trimmedOutputForCTA.toLowerCase();
    const hasCTA = endsWithQuestion || ctaPatterns.some(p => outputLowerForCTA.includes(p));

    // Update state based on output
    if (packageJustShown) state.packageShown = true;
    if (isSingleProduct) state.packageShown = true;
    if (hasProposal) { state.packageShown = false; state.mixerAsked = false; state.mixerAnswered = false; }

    // Detect if customer just answered mixer question
    if (state.mixerAsked && !state.mixerAnswered) {
      if (noKw.some(w => msgLower.includes(w)) || yesWords.some(w => msgLower.includes(w))) {
        state.mixerAnswered = true;
      }
    }
    if (output.includes('mixer') || output.includes('water, soda') || output.includes('ice, or cups')) {
      state.mixerAsked = true;
    }
    saveFlowState();

    let finalOutput = output;

    const packageWasShown = isEventPackage || output.includes('Estimated total') || output.includes('estimated total') || (output.includes('$') && !hasCTA && !hasProposal);
    if (!hasCTA && !hasProposal && (state.packageShown || packageWasShown)) {
      if (isEventPackage && !state.mixerAsked) {
        // Event package — ask about mixers first
        finalOutput += format === 'slack'
          ? '\n\nWould you also like to add mixers, water, soda, ice, or cups?'
          : '\n\nWould you also like to add mixers, water, soda, ice, or cups?';
        state.mixerAsked = true;
        saveFlowState();
      } else if (!isEventPackage || state.mixerAnswered || state.mixerAsked) {
        // Single product or mixer already handled — show CTA (capability-aware)
        const ctaCaps = getCapabilities(format);
        const ctaActions = [];
        if (ctaCaps.can_place_order) ctaActions.push(format === 'slack' ? '*place the order*' : 'place the order');
        if (ctaCaps.can_generate_proposal) ctaActions.push(format === 'slack' ? '*generate a PDF proposal*' : 'generate a PDF proposal');
        if (ctaActions.length > 0) {
          finalOutput += '\n\nWould you like to ' + ctaActions.join(' or ') + ', or make any changes?';
        } else {
          finalOutput += '\n\nWould you like to make any changes, or is there anything else I can help with?';
        }
      }
    }

    // Log complete session on successful outcome
    if (finalOutput.includes('BEV-') || finalOutput.includes('seaforth.getbevvi.com') ||
        finalOutput.includes('Download proposal') || finalOutput.includes('bevvi-proposal')) {
      try {
        const fs2 = require('fs');
        const convLog = {
          ts: new Date().toISOString(),
          session_id: sessionKey,
          email: email,
          channel: format,
          outcome: finalOutput.includes('BEV-') || finalOutput.includes('seaforth') ? 'order_placed' : 'proposal_generated',
          messages: (sessions[sessionKey] || []).map(function(m) {
            return {
              role: m.role,
              content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
            };
          }),
          final_response: finalOutput.slice(0, 500)
        };
        fs2.appendFileSync(dataDir.file('conversations.jsonl'), JSON.stringify(convLog) + '\n');
        console.log('[conv] logged', convLog.outcome, 'for', email);
      } catch(e) { console.error('[conv] log error:', e.message); }
    }

    return res.json({ text: finalOutput, response: finalOutput });

  } catch(e) {
    console.error('[rachel] error:', e.message, '\n', e.stack);
    return res.json({ text: 'Sorry, I hit a snag — try again in a second.', response: 'Sorry, I hit a snag — try again in a second.' });
  }
});

// ── POST /reset ────────────────────────────────────────────────────────────
app.post('/reset', (req, res) => {
  const { session_id, email } = req.body;
  if (session_id) resetState(session_id, email);
  res.json({ success: true });
});

// ── GET /health ────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', port: PORT }));
// Operator correction (localhost only — the server binds 127.0.0.1): replace a session's basket with what was
// actually sent to the customer, and record that message in the conversation, so their next reply starts from
// it. Used when a person answered for Rachel (Sep 29: Sean's quote was sent by hand after Rachel's wrong list).
// Which earlier email session a NEW thread continues (email-agent.py asks before starting a fresh session).
// Localhost only, like session-basket. Decided in email-link.js; the decision and reason are logged.
// A continuation email that is a fresh forward of a new request -> the email agent starts a new session for it (email-link.js
// freshForward; DC, Nov 14). Logged either way.
app.post('/internal/email-fresh', (req, res) => {
  const { subject, body, session_id } = req.body || {};
  const r = require('./email-link.js').freshForward({ subject, body });
  console.log('[email-fresh] ' + JSON.stringify(String(subject || '').slice(0, 60)) + ' in ' + (session_id || '?') + ' -> ' + (r.fresh ? 'NEW conversation' : 'continues') + ' — ' + r.reason);
  res.json(r);
});
app.post('/internal/email-link', (req, res) => {
  const { sender_email, subject, body } = req.body || {};
  if (!sender_email) return res.status(400).json({ session_id: null, reason: 'sender_email required' });
  const local = String(sender_email).toLowerCase().split('@')[0];
  const candidates = [];
  for (const [k, st] of Object.entries(flowState)) {
    if (!/^email-/.test(k) || !st) continue;
    // Sessions from before userEmail was recorded: the sender's local part is in the id (email-<thread>-<local>).
    const who = st.userEmail || (k.split('-').slice(2).join('-') === local ? String(sender_email).toLowerCase() : '');
    if (!who) continue;
    // The quote: the basket, else the order placed from it (the cart moved to placedOrder), else a proposal PDF.
    let items = [];
    try { items = JSON.parse(st.lastLineItems || '[]'); } catch (e) {}
    if (!items.length && st.placedOrder) try { items = JSON.parse(st.placedOrder.line_items || '[]'); } catch (e) {}
    const total = items.reduce((a, li) => a + (Number(li.price) || 0) * (Number(li.qty) || 1), 0);
    const pdfs = [...new Set([...(st.proposalPdfs || []), st.lastProposalUrl ? String(st.lastProposalUrl).split('/').pop() : ''].filter(Boolean))];
    candidates.push({ session_id: k, sender_email: who, client: st.savedClientName || '', subject: st.emailSubject || '', last_active: st.lastActive || 0,
      has_quote: items.length > 0 || pdfs.length > 0, event_date: st.savedEventDate || (st.eventParams && st.eventParams.event_date) || '',
      address: st.address || '', zip: st.zip || '', total: Math.round(total * 100) / 100, items: items.length, pdfs });
  }
  const EL = require('./email-link.js');
  const latest = require('./email-body.js').latest(body).text;
  const r = EL.pick({ sender_email, subject, body: latest, body_full: body, pdfs: req.body.attachments || [] }, candidates);
  console.log('[email-link] ' + JSON.stringify(String(subject || '').slice(0, 60)) + ' from ' + sender_email + ' -> ' + (r.session_id || (r.ask ? 'ASK which of ' + r.ask.map(c => c.session_id).join(', ') : 'new session')) + ' — ' + r.reason);
  // Several quotes could be the one being changed: the new thread's session asks "which proposal?" on its first
  // turn (the email is held and replayed on the chosen quote — /chat PENDING LINK).
  if (r.ask && req.body.new_session_id) {
    const stN = getState(String(req.body.new_session_id));
    stN.pendingLink = { choices: r.ask.map(c => ({ session_id: c.session_id, label: EL.label(c), client: c.client || EL.clientFromSubject(c.subject), event_date: c.event_date, address: c.address, zip: c.zip, total: c.total, pdfs: c.pdfs })), held: latest, asked: false };
    saveFlowState();
    return res.json({ session_id: String(req.body.new_session_id), asking: true, reason: r.reason });
  }
  res.json({ session_id: r.session_id, reason: r.reason });
});

// Order preview for the Rachel MCP connector's two-step order (rachel-mcp.js rachel_place_order -> rachel_confirm_order;
// DC, Oct 3): the SAME checks as the email/Slack order paths, in code — basket lines linked to catalog products (exact
// only, line-resolve.js), the delivery time checked against the store's real windows (validateDeliveryTime), totals.
// Places nothing. Local only (this server listens on 127.0.0.1).
app.post('/internal/order-preview', async (req, res) => {
  const b = req.body || {};
  let items = b.line_items;
  if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { items = null; } }
  if (!Array.isArray(items) || !items.length) return res.json({ ok: false, problems: ['line_items must be a non-empty list from rachel_search / rachel_build_package'] });
  const zip = String(b.zip || '').trim(), address = String(b.address || '').trim();
  const problems = [];
  if (!/^\d{5}$/.test(zip)) problems.push('zip must be a 5-digit zip code');
  if (!address) problems.push('address is required');
  let unresolved = [];
  if (zip && items.some(LR.needsLink)) {
    try { const rr = await LR.resolveLines(items, (n, c) => catalogSearch(zip, n, c)); items = rr.items; unresolved = rr.unresolved; }
    catch (e) { problems.push('could not check the items against the catalog (' + e.message + ')'); }
  }
  for (const u of unresolved) problems.push('"' + u.name + '" is not an exact catalog match' + (u.options && u.options.length ? ' — closest: ' + u.options.join('; ') : '') + ' (search it with rachel_search and use that line)');
  let delivery = null;
  if (!b.delivery_datetime) problems.push('delivery_datetime is required (e.g. "2026-10-05 17:00" or "Monday Oct 5 at 5pm")');
  else {
    const st = { lastLineItems: JSON.stringify(items), address, orderData: {} };
    let asked = null;
    await validateDeliveryTime(st, String(b.delivery_datetime), '', 'plain', { json: pl => { asked = pl && (pl.text || pl.response); return null; } }); st.orderData.delivery_confirm_note = '';   // email / connector replies show the delivery themselves
    if (asked) problems.push(asked);
    else delivery = { window: st.orderData.delivery_window_display || st.orderData.delivery_datetime || '', date: st.orderData.delivery_date_label || '', iso: st.orderData.delivery_datetime_iso || '', raw: st.orderData.delivery_datetime || '' };
  }
  const pt = Math.round(items.reduce((a, li) => a + (parseFloat(li.price) || 0) * (li.qty || li.quantity || 1), 0) * 100) / 100;
  const tip = typeof b.tip_amount === 'number' && b.tip_amount >= 0 ? b.tip_amount : Math.round(pt * 5) / 100;
  // Fees the caller passes (rachel_place_order delivery_fee / service_percent; DC, Nov 10), else $25 / 10%.
  const okF = v => typeof v === 'number' && isFinite(v) && v >= 0;
  const delP = okF(b.delivery_fee) ? Math.round(b.delivery_fee * 100) / 100 : 25, svcPct = okF(b.service_percent) ? b.service_percent : 10;
  const tax = Math.round(pt * 10) / 100, svc = Math.round(pt * svcPct) / 100;
  const totals = { product_total: pt, estimated_tax: tax, service_charge: svc, service_percent: svcPct, tip, estimated_delivery: delP, estimated_total: Math.round((pt + tax + svc + tip + delP) * 100) / 100 };
  console.log('[order-preview] ' + items.length + ' line(s), ' + (problems.length ? problems.length + ' problem(s): ' + JSON.stringify(problems).slice(0, 300) : 'ready') + ' | delivery ' + JSON.stringify(delivery));
  res.json({ ok: !problems.length, problems, line_items: items, delivery, totals });
});

// A NEW claude.ai / Claude Code chat starts a new Rachel conversation (DC, Oct 28: "when a new chat session starts it
// should never use the old address, it should ask for the address"). Every chat of one caller shares the session
// mcp-<email>, so a new chat continued the old one — its Mountain View address, cart and history. rachel-mcp calls this
// on the first rachel_chat after the client's initialize. Internal only. The placed order is kept so "change my last
// order" still works; age follows the connector's rules (refusals survive resetState).
app.post('/internal/new-conversation', (req, res) => {
  const { session_id } = req.body || {};
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) { console.log('[session] /internal/new-conversation REFUSED: proxied request'); return res.status(403).json({ ok: false }); }
  if (!session_id || !/^mcp-/.test(String(session_id))) return res.status(400).json({ ok: false, error: 'an mcp- session_id is required' });
  const old = flowState[session_id];
  const po = old && old.placedOrder;
  console.log('[session] new chat on the connector — fresh conversation for ' + session_id + (old && old.address ? ' (old address ' + JSON.stringify(old.address) + ' not reused)' : ''));
  // The caller's saved last basket (baskets.json) goes too — else the next proposal / checkout reloads the previous chat's
  // cart (Nov 9, DC: a new Claude Code chat's proposal came out as the earlier chat's basket, 375 mL Chandon and all).
  const emNC = (String(session_id).match(/^mcp-(.+?@[^-\s]+?\.[a-z]{2,})(?:-|$)/i) || [])[1] || '';
  const fnNC = freshStartNote(old);
  resetState(session_id, emNC);
  if (emNC) { try { clearBasket(emNC, 'plain'); } catch (e) {} }
  if (po) { po.carriedOver = true; getState(session_id).placedOrder = po; }   // a change must name it from now on ([order-change] NOT reopened)
  if (fnNC) { getState(session_id).freshNote = fnNC; console.log('[session] ' + session_id + ' was quiet ' + ((Date.now() - old.lastActive) / 3600000).toFixed(1) + 'h — the next reply says the conversation started fresh'); }
  saveFlowState();
  res.json({ ok: true });
});

// The Rachel connector (rachel-mcp.js) confirmed age on its connection: this ONE conversation skips Rachel's own age
// question (DC, Oct 3). Never written to the customer's profile (rule 4); a refusal in the last 24h still stands.
// Internal only: the server binds 127.0.0.1 and a proxied request (nginx's public /chat) carries X-Forwarded-For.
app.post('/internal/age-verified', (req, res) => {
  const { session_id, via } = req.body || {};
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) { console.log('[age] /internal/age-verified REFUSED: proxied request'); return res.status(403).json({ ok: false }); }
  if (!session_id || via !== 'rachel-mcp') return res.status(400).json({ ok: false, error: 'session_id and via=rachel-mcp required' });
  // An idle conversation is expired HERE, before the check is applied — else /chat's idle expiry right after wiped it
  // and Rachel asked the age again (Oct 4 nightly: connector test "chat after age -> ASKED AGAIN", 6.3h idle).
  const stI = flowState[session_id];
  if (stI && !/^email-/.test(session_id) && stI.lastActive && (Date.now() - stI.lastActive) / 3600000 > IDLE_HOURS) {
    console.log('[session] idle ' + ((Date.now() - stI.lastActive) / 3600000).toFixed(1) + 'h > ' + IDLE_HOURS + 'h — fresh conversation for ' + session_id + ' (before the connector age check)');
    const fnA = freshStartNote(stI);
    resetState(session_id, '');
    if (fnA) flowState[session_id].freshNote = fnA;
  }
  const st = getState(session_id);
  st.lastActive = Date.now();
  if (st.ageRefusedAt && Date.now() - st.ageRefusedAt < 24 * 3600 * 1000) { console.log('[age] connector check NOT applied to ' + session_id + ': refused in this session within 24h'); return res.status(409).json({ ok: false, refused: true }); }
  if (!st.ageVerified) {
    st.ageVerified = true; st.ageVia = 'rachel-mcp';
    if (st.step === 'age') st.step = st.address ? 'ready' : 'addr_new';
    saveFlowState();
    console.log('[age] verified by the Rachel connector for this conversation only (' + session_id + ') — not saved to the profile');
  }
  res.json({ ok: true });
});

// Did the customer answer Rachel's own age question in this conversation? (DC, Oct 23.) claude.ai's safety check blocked
// rachel_verify_age as the assistant vouching for the customer's age, so the connector relays the customer's reply through
// rachel_chat and reads the result here: via 'rachel' = the customer answered Rachel (parseAgeAnswer), 'rachel-mcp' = the
// connector's earlier check. Internal only, like /internal/age-verified.
app.post('/internal/age-status', (req, res) => {
  const { session_id } = req.body || {};
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) { console.log('[age] /internal/age-status REFUSED: proxied request'); return res.status(403).json({ ok: false }); }
  if (!session_id) return res.status(400).json({ ok: false, error: 'session_id required' });
  const st = flowState[session_id];
  if (!st) return res.json({ ok: true, verified: false, refused: false });
  const idle = !/^email-/.test(session_id) && st.lastActive && (Date.now() - st.lastActive) / 3600000 > IDLE_HOURS;
  res.json({ ok: true, verified: !!st.ageVerified && !idle, via: st.ageVia || 'rachel',
    refused: !!(st.ageRefusedAt && Date.now() - st.ageRefusedAt < 24 * 3600 * 1000) });
});

// A proposal PDF's saved lines (+ its fees, client, date, link) become the session's quote.
function loadProposalInto(st, prop, line_items, session_id) {
  // The fees saved with that PDF (tax / service / tip / delivery the customer set) hold for the session's next proposals.
  if (prop && prop.fees) {
    const fa = feeArgs(prop.fees);
    if (Object.keys(fa).length || prop.fees.tax_exempt) {
      st.proposalOpts = Object.assign({}, st.proposalOpts || {}, fa, { tax_exempt: !!prop.fees.tax_exempt }); st.taxExempt = !!prop.fees.tax_exempt;
      st.eventParams = Object.assign({}, st.eventParams || {}, { proposalOpts: st.proposalOpts });
      console.log('[internal] session-basket: ' + session_id + ' proposal fees from ' + prop.pdf + ': ' + JSON.stringify(fa));
    }
  }
  if (prop) { st.lastProposalUrl = require('./generate-proposal.js').proposalUrl(prop.pdf); if (prop.client_name) st.savedClientName = prop.client_name; if (prop.event_date) st.savedEventDate = prop.event_date; }
  st.lastLineItems = JSON.stringify(line_items); st.pendingSubstitutes = []; st.pendingAddOffer = null; st.pendingQtyFor = null; st.lastCta = null;
}

// rachel-mcp: a proposal the connector EMAILED (send_to) -> proposal-threads.js, so a reply to it finds its quote (F-0122).
app.post('/internal/proposal-emailed', (req, res) => {
  try {
    const row = require('./proposal-threads.js').record(req.body || {});
    if (!row) return res.status(400).json({ ok: false, error: 'pdf required' });
    console.log('[proposal-thread] recorded ' + row.pdf + ' | ' + JSON.stringify(row.subject) + ' to ' + row.to.join(', ') + (row.thread_id ? ' | thread ' + row.thread_id : ''));
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/internal/session-basket', async (req, res) => {
  const { session_id, sent_text, from_proposal } = req.body || {};
  let line_items = req.body && req.body.line_items, prop = null;
  // from_proposal: a proposal PDF's file name -> the line items it was generated from (generate-proposal.js).
  if (from_proposal) {
    try { prop = JSON.parse(fs.readFileSync(path.join('/home/ubuntu/logs/proposal-items', path.basename(String(from_proposal)) + '.json'), 'utf8')); line_items = prop.line_items; }
    catch (e) { return res.status(404).json({ ok: false, error: 'no saved line items for ' + from_proposal }); }
  }
  if (!session_id || !Array.isArray(line_items) || !line_items.length) return res.status(400).json({ ok: false, error: 'session_id and line_items (or from_proposal) required' });
  const st = getState(session_id);
  // Lines with no catalog link (a hand-built quote) are linked now, exact matches only, so the session can be
  // ORDERED on any channel (Sep 29: the Gen II basket loaded from its PDF had 0 of 19 orderable lines).
  const zipR = st.zip || (req.body && req.body.zip) || '';
  let resolveNote = '';
  if (zipR && line_items.some(LR.needsLink)) {
    const rr = await LR.resolveLines(line_items, (n, c) => catalogSearch(zipR, n, c));
    line_items = rr.items;
    resolveNote = rr.linked.length + ' line(s) linked to the catalog' + (rr.unresolved.length ? ', NOT linked: ' + rr.unresolved.map(u => u.name + ' (' + u.reason + ')').join('; ') : '');
  }
  // address + zip: a corrected delivery address (Oct 13: Sean's NYC quote sat in a session with his Boston address).
  const addrIn = req.body && req.body.address, zipIn = req.body && req.body.zip;
  if (addrIn && /^\d{5}$/.test(String(zipIn || ''))) { console.log('[internal] session-basket: ' + session_id + ' address ' + JSON.stringify(st.address) + ' -> ' + JSON.stringify(addrIn)); st.address = String(addrIn); st.zip = String(zipIn); st.addrConfirmed = true; st.geocoded = null; }
  loadProposalInto(st, prop, line_items, session_id);
  if (!sessions[session_id]) sessions[session_id] = [];
  if (sent_text) sessions[session_id].push({ role: 'assistant', content: String(sent_text) });
  saveFlowState();
  console.log('[internal] session-basket: ' + session_id + ' basket replaced with ' + line_items.length + ' line(s)' + (prop ? ' from proposal ' + prop.pdf : '') + (sent_text ? ', sent message recorded' : '') + (resolveNote ? ' | ' + resolveNote : ''));
  res.json({ ok: true, lines: line_items.length, orderable: line_items.filter(li => !LR.needsLink(li)).length, resolve: resolveNote });
});

HTTP_SERVER = app.listen(PORT, '127.0.0.1', () => {
  console.log(`[rachel] Server running on http://127.0.0.1:${PORT}`);
  console.log(`[rachel] Health: http://127.0.0.1:${PORT}/health`);
  console.log(`[rachel] Chat:   http://127.0.0.1:${PORT}/chat`);
});
