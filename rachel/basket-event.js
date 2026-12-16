// The event a basket was built for, kept WITH a saved basket (DC, Dec 3: "when we are saving the basket, can you save with
// the parameters like number of people associated with the event, number of hours, Date and time and the budget").
// Every /chat channel (Slack, WhatsApp, email, rachel_chat): server.js SAVED BASKETS saves eventOf(state) with the lines,
// shows it in the save / list / load replies, and a load puts it back on the conversation (restore) so a rebuild, the
// drinks check and the proposal use it without asking again.
//
// Where each value comes from (first found wins):
//   guests / hours / budget: state.eventParams (the customer's build, rachel.js / server.js onPackageBuilt) ->
//     state.eventFacts (the last package's facts) -> state.eventMemo (the fact reader's reading of this conversation's
//     messages, server.js; budget per person x guests when no total).
//   date: state.savedEventDate (proposal date / thread) -> eventParams.event_date -> eventMemo.event_date.
//   time: eventMemo.event_time (the fact reader: "6-9pm" -> "6:00 PM - 9:00 PM").
//   eventMemo.client (the fact reader's client) is not part of the saved event; server.js uses it for the proposal / thread facts.
const pos = v => { const n = parseFloat(String(v == null ? '' : v).replace(/[$,]/g, '')); return isFinite(n) && n > 0 ? n : 0; };

function eventOf(state) {
  const st = state || {}, ep = st.eventParams || {}, ef = st.eventFacts || {}, em = st.eventMemo || {};
  const guests = Math.round(pos(ep.guests) || pos(ef.guests) || pos(em.guests)) || 0;
  const hours = pos(ep.hours) || pos(ef.hours) || pos(em.hours) || 0;
  let budget = pos(ep.budget) || pos(em.budget_total) || 0;
  if (!budget && pos(em.budget_per_person) && guests) budget = Math.round(pos(em.budget_per_person) * guests * 100) / 100;
  const date = String(st.savedEventDate || ep.event_date || em.event_date || '').trim();
  const time = String(em.event_time || '').trim();
  const e = {};
  if (guests) e.guests = guests;
  if (hours) e.hours = hours;
  if (budget) e.budget = budget;
  if (date) e.date = date;
  if (time) e.time = time;
  return Object.keys(e).length ? e : null;
}

// A re-save keeps what the new conversation doesn't say (a basket saved with 80 guests, re-saved after a fresh start).
function merge(prev, next) {
  if (!prev && !next) return null;
  const e = Object.assign({}, prev || {}, next || {});
  return Object.keys(e).length ? e : null;
}

const money = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
// "80 guests, 3 hours, budget $2,000, December 17, 2026 at 6:00 PM - 9:00 PM" ('' when nothing is known)
function text(e) {
  if (!e) return '';
  const parts = [];
  if (e.guests) parts.push(e.guests + ' guest' + (e.guests === 1 ? '' : 's'));
  if (e.hours) parts.push(e.hours + ' hour' + (+e.hours === 1 ? '' : 's'));
  if (e.budget) parts.push('budget ' + money(e.budget));
  if (e.date || e.time) parts.push((e.date || '') + (e.date && e.time ? ' at ' : '') + (e.time || ''));
  return parts.join(', ');
}

// Puts a saved basket's event back on the conversation. Values the conversation already has stay (the customer said them
// in THIS conversation). Returns the fields set.
function restore(state, e) {
  if (!state || !e) return [];
  const set = [];
  const ep = Object.assign({}, state.eventParams || {});
  if (e.guests && !pos(ep.guests)) { ep.guests = e.guests; set.push('guests'); }
  if (e.hours && !pos(ep.hours)) { ep.hours = e.hours; set.push('hours'); }
  if (e.budget && !pos(ep.budget)) { ep.budget = e.budget; set.push('budget'); }
  state.eventParams = ep;
  if (e.date && !state.savedEventDate) { state.savedEventDate = e.date; state.eventDateNone = false; set.push('date'); }
  const em = Object.assign({}, state.eventMemo || {});
  if (e.time && !em.event_time) { em.event_time = e.time; set.push('time'); }
  if (e.guests && !pos(em.guests)) em.guests = e.guests;
  if (e.hours && !pos(em.hours)) em.hours = e.hours;
  state.eventMemo = em;
  return set;
}

// The fact reader's reading of one message -> state.eventMemo (the latest statement of each value wins). Returns the
// fields changed.
function remember(state, f, eventDateNorm) {
  if (!state || !f || typeof f !== 'object') return [];
  const em = Object.assign({}, state.eventMemo || {}), ch = [];
  const put = (k, v) => { if (v && em[k] !== v) { em[k] = v; ch.push(k); } };
  put('guests', Math.round(pos(f.guests)) || 0);
  put('hours', pos(f.hours));
  if (f.budget && typeof f.budget === 'object') {
    if (pos(f.budget.total)) { put('budget_total', pos(f.budget.total)); delete em.budget_per_person; }
    else if (pos(f.budget.per_person)) { put('budget_per_person', pos(f.budget.per_person)); delete em.budget_total; }
  }
  if (typeof f.event_date === 'string' && f.event_date.trim()) {
    let d = f.event_date.trim();
    try { if (eventDateNorm) { const n = eventDateNorm(d); if (n && n.date && n.text) d = n.text; } } catch (e) {}
    put('event_date', d);
  }
  if (typeof f.event_time === 'string' && f.event_time.trim()) put('event_time', f.event_time.trim().slice(0, 40));
  // The client the model read (Dec 15, DC's ezCater forward "Last Minute Request-Alphabet Inc-Concierge Request": the
  // subject guess "Last Minute" was billed while the model had read "Alphabet Inc"). server.js lets it beat a subject guess.
  if (typeof f.client === 'string' && f.client.trim() && !/^bevvi$/i.test(f.client.trim())) put('client', f.client.trim().slice(0, 80));
  if (ch.length) { em.at = Date.now(); state.eventMemo = em; }
  return ch;
}

module.exports = { eventOf, merge, text, restore, remember };
