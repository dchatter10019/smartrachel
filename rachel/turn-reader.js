// TURN READER — step 1 of "the model reads every message, the code acts" (DC, Dec 4: "why can't we rely on the model for
// interpretation of all conversations? We run into these issues constantly using regex" -> "yes" to the plan: one reader per
// message, shadow first, then hand over path by path and delete the regex readers it replaces).
//
// SHADOW ONLY: nothing here changes a reply. server.js starts read() when the event wrapper is installed (every /chat channel:
// Slack, WhatsApp, email, rachel_chat) with the state the turn starts in, and after the reply is sent compares the reading
// with what the code actually did (compare(): basket before/after, checkout step, action). One row per read turn ->
// RACHEL_DATA_DIR/turn-reader-shadow.jsonl ({agree, disagreements[]}); ops/turn-reader-report.py summarizes them.
//
// ONE forced-tool call (RACHEL_TURN_MODEL, Sonnet 4.6; 12s; memoized; ai-spend kind turn-reader). The model sees the step the
// conversation is at, Rachel's last reply, the basket as L1.., the products just shown / offered as P1.., and returns a FORM
// that points at those numbers — never a product name it made up. The code checks it (check(): numbers exist, counts in
// range, the quote is in the message) before comparing; a reading that fails the check is recorded as such.
//
// TURN_READER_SHADOW = customers (default: real customers only — QA turns are skipped, cost) | all | off.

const MODEL = process.env.RACHEL_TURN_MODEL || 'claude-sonnet-4-6';
const INTENTS = ['answer', 'confirm_yes', 'confirm_no', 'place_order', 'edit_basket', 'pick_option', 'product_list', 'event_request',
  'search', 'question', 'proposal', 'order_details', 'fees', 'address', 'saved_basket', 'new_order', 'cancel', 'complaint', 'chit_chat', 'other'];

const SYSTEM = `You read ONE message a customer sent to Rachel, a beverage-ordering assistant (wine, beer, spirits; delivery orders and PDF proposals), and report what it means IN THIS CONVERSATION. You never reply to the customer.
You get: the step the conversation is at, Rachel's last message (read it — most short messages answer it), the basket as numbered lines (L1, L2, ...) and the products Rachel just showed or offered (P1, P2, ...).

intents = every thing the message does, main one first, from:
- answer: answers the question Rachel just asked (a count, a name, a date/time, "none", "same", an email...). Put the answer in answer.
- confirm_yes / confirm_no: yes / no to Rachel's yes-no question or offer ("sounds good", "do that", "not yet"). A message that NAMES a product ("let's go with Tito's 750 ml for vodka", "I'll take the Josh") chooses / adds that product (pick_option, edit_basket or search) — never confirm_yes or place_order.
- place_order: wants to check out / place the order now. At the order summary ("Shall I place this order?") "place the order", "go ahead", "submit it" = place_order AND confirm_yes.
- edit_basket: changes lines already in the basket (remove, change a count, swap one for another product). Report them in ops.
- pick_option: chooses one of the products Rachel listed (by number, by name, by pasting the line). Report it in ops (add or replace), with pick_words = the customer's words that say WHICH product ("2", "the Kendall Pinot", "the cheaper one"). When several products are listed and the message does not say which one ("put it in the cart", "add it", "yes that"), it is NOT a pick: no add / replace op — read it as answer / question (Rachel must ask which).
- product_list: sends a list of products to order / build (2+ items) — also when it is the WHOLE new basket against an existing one ("rebuild it with only: A x2, B x1", "just these:", "here is what I want to order:" + lines). Changing a few existing lines is edit_basket.
- event_request: describes an event to build drinks for (guests, hours, budget, drink types).
- search: wants to see products / alternatives / something cheaper / whether something is carried, WITHOUT asking to buy it. A product the customer wants / needs / asks for ("need a kim crawford", "I want 2 Tito's", "get me a case of Stella") is edit_basket with an add_new (or add, if shown), even when the basket is empty.
- question: asks something (prices, totals, "is this enough?", how delivery works...) without asking for a change.
- proposal: asks for a proposal / quote / PDF (new or regenerated).
- order_details: gives or changes contact name / email / phone, delivery date / time, driver instructions. NOT what a proposal / PDF shows ("take the delivery address off the proposal" is proposal).
- fees: tax, tip, service charge, delivery fee / charge — "make the delivery to 0", "free delivery", "delivery charge $10" are the delivery FEE (fees), never a delivery time.
- address: gives or changes the delivery address (a street, or an airport code + FBO).
- saved_basket: save / list / load / delete a saved basket.
- new_order: wants to start a new / separate order or start over (the words say new / another / separate / fresh / start over). "create / place / submit the order" is place_order, never new_order — also after an order was placed (Rachel then says it is already created). NOT a change to an already-placed order: "redo / resend / re-place the order with this address / time / these items" is that order changed (placed_order.refers + change), never new_order.
- cancel: cancel an order or stop.
- complaint: unhappy with something Rachel did ("that's wrong", "I asked for X", "you forgot").
- chit_chat: thanks, greetings, nothing to do.
- other: anything else.

ops = the basket changes the message asks for or agrees to, pointing at the numbers:
- remove {line}
- set_qty {line, qty}: also a line listed under "remove" WITH a new count ("remove the following: - Whitehaven (I only need 2 bottles)" = set_qty 2, not remove). The line's new TOTAL in its own units (packs for a pack line, bottles otherwise). An answer to "How many X would you like?" is the total even when worded "add 3".
- units {line, qty}: single bottles / cans counted on a PACK line ("24 bottles not 4 cases") — copy their count, never convert.
- replace {line, product, qty?}: swap a basket line for a shown product. A pick Rachel offered "for the X replacement" / "in place of X" replaces X's line. qty only if the customer states one.
- add {product, qty}: a shown product as a NEW line (qty = the count stated, 0 if none).
- add_new {name, qty, replaces}: a product the customer names that is NOT in the P list (name = the product only, in their words — never the "instead of X" / "replace X with" part; qty 0 if none). replaces = the basket line number it takes the place of when the customer wants a swap ("Tito's instead of the Grey Goose", "switch the Josh to Kim Crawford", "go with X for the vodka" when ONE vodka line is in the basket); EVERY product in a list of swaps gets its own replaces ("Grey Goose for the vodka and Casamigos for tequila, and Coronas for beer and Kim Crawford for white wine" = four add_new, each replacing its kind's line; "switch Grey Goose for the vodka" = Grey Goose replaces the vodka line — "<product> for the <kind>" always means the product takes that kind's place); 0 = a new line ("add", "also", "as well", or no swap wording); -1 = a swap is wanted but it is unclear which line.
Never invent a line or product number. A "yes" to a change Rachel offered = that change.
The P list is in the order Rachel's last message shows the products: a bare number ("3") picks Rachel's numbered option 3 — use the P product with that name, size and price.
A change to the event (guests, hours, budget, drink mix, which cocktails) = event_request, never order_details.
answer = the value answering Rachel's question, copied as written ('' if none).
quote = the few words of the customer's message that carry the main intent, copied exactly.
saved_basket (only with the saved_basket intent) = {action: save | list | load | delete, name: the basket's WHOLE name copied exactly as the customer wrote it — every word, address and date in it; a Slack link <url|label> counts as its label; without quotes / formatting ('' if none — "save this basket" with no name, "show my saved baskets")}. When Rachel's last message asks what to call / name the basket ("What would you like to call this basket?"), the reply IS that name: saved_basket {action: save, name: the reply as written} — whatever words it holds ("Kim Crawford reorder", "Holiday Party"); never load. load / delete only name one of "The customer's saved baskets"; a client or proposal name ("add the following to Northwind") is NOT a saved basket. "show me the basket" / "what's in my cart" is the CURRENT cart (question), not saved_basket.
placed_order (ONLY when a "Placed order" is listed in the input) = {refers: the message is about that already-placed order ("my order", "the last order", "order #...", its id, or a change Rachel's last message invites for it), paid: the customer says they paid it, change: "items" (add / remove / swap drinks or counts) | "details" (contact, phone, email, recipient, delivery date / time, address, driver note) | "none", cancel: they want it cancelled}. A brand-new request (a new list, a new event, "a new order") is refers false — also when it says "add the following": an event brief ("Client: ...", "Event Date: ...", "Head Count: ..." lines) or a counted list that does not name the placed order ("my order", "the order", its id) is a NEW request, refers false. "redo / resend the order with <new address / time / items>" names the order: refers true with that change.
asks (true only when the message does it): search_again = asks Rachel to look again for something she just said she could not find ("check again", "it's in stock", "it was just added", "look again") with NO new product words — a message that names the product again, in new or corrected words ("do you have a ruffino prosecco" after "rufino" was not found), is a NEW search (search), search_again false; drinks_enough = asks whether the basket is enough for the guests or how many drinks / servings it makes ("is this enough for 40?", "how many total drinks?"); staff_price = asks the price or a quote for a bartender, sommelier, server or other staff.; compare_original = asks whether the basket matches what they first asked for ("does this match my original request?", "what did I ask for?"); why_drinks = asks WHY the package has that many drinks / servings per person; per_person_cost = asks the cost per person / per guest / per head; basket = asks to see the current basket / cart / order so far; why_age = asks why Rachel needs their age / ID. why_info = asks why Rachel needs the detail she just asked for (name, email, phone, address). declines = says they would rather not give the detail Rachel just asked for ("I'd rather not", "skip that"); order_history = asks about their own PAST orders / purchases ("what did I order last time?", "my order history", "reorder what I got last month", "did I ever buy Tito's?") — a saved-basket name, a product name or a new order that merely contains "reorder" / "order" is NOT order_history.; over_stock = the customer wants the count THEY asked for although Rachel said the store has fewer of it in stock ("I still want 6", "add all 6 anyway", "keep it at 50", "put the full 36 in, I'll take the risk", "yes 6, even if they only show 3") — also when they repeat the same count for that product right after Rachel's in-stock note; false when they take what the store has, pick one of the similar products Rachel offered, or simply change a count with no stock note in Rachel's last message.
details_kind (only with order_details) = which detail the customer gives or changes: instructions (notes for the DRIVER only — never about the proposal / PDF: door, lobby, buzzer, gate code, floor, "call on arrival"), contact (the customer's own name / phone / email — an on-site "Point of Contact" line inside a new event brief or list is part of that request, not a contact change), time (delivery date / time / window — a day or clock time, never an amount); '' if none.
proposal_sets (ONLY when the message asks for TWO OR MORE separate proposals / quotes, or for ANOTHER proposal alongside the one already made so the client can compare — "send me two proposals: one with A and one with B", "now a second, separate proposal with B instead, keep the first", "also do one with B") = one entry per NEW proposal to make: {items: [{name, qty, category}]}. name = the product as the customer wrote it (with its size, e.g. "La Marca Prosecco 750 mL"); qty = the count in bottles / cans / packs (a case of wine / spirits = 12 bottles: "3 cases" = 36; a product named with no count next to counted ones = 1, "Chambord 700 mL + 36 bottles of Mionetto" -> 1 Chambord; 0 when the message states no count at all); category = wine | beer | spirits | mixer. keep_current = true when the basket / the proposal already made stays as one of the proposals ("keep the first one", "a second proposal", "another one to compare" — not when the message lists every proposal itself). NOT for one proposal, a regenerated proposal, or a change to the existing one ("change the proposal to B" = edit_basket + proposal). With proposal_sets the intents are proposal (never new_order, never product_list).
proposal_choice (ONLY when "Proposals sent" are listed in the input) = the number of the listed proposal the message chooses ("go with the La Marca one", "proposal 2", "the client picked the second", "place the Mionetto one") — 0 when it chooses none.
proposal_edit (ONLY when "Proposals sent" are listed in the input) = the number of the listed proposal the message CHANGES — its products, counts or fees ("Proposal 2 should have 36 bottles of B, not 4", "in the Mionetto one make it 24", "add a bottle of X to the second proposal", "proposal 1 without the Chambord") — 0 when it changes none of them. A change to one listed proposal is proposal_edit + edit_basket (+ proposal), never proposal_sets and never proposal_choice.
Facts (only what the message states): count, guests, hours, budget, date, time, zone, client, address. address = the delivery address alone, copied as the customer wrote it, without the words around it ("no, use 11 Broadway, New York, NY" -> "11 Broadway, New York, NY"; "deliver to 350 5th Ave 10118 please" -> "350 5th Ave 10118"); '' if the message gives none.
Answer by calling the read tool once.`;

const TOOL = { name: 'read', description: 'What the customer message means in this conversation.', input_schema: { type: 'object', properties: {
  intents: { type: 'array', items: { type: 'string', enum: INTENTS } },
  ops: { type: 'array', items: { type: 'object', properties: {
    op: { type: 'string', enum: ['remove', 'set_qty', 'units', 'replace', 'add', 'add_new'] },
    line: { type: 'integer' }, product: { type: 'integer' }, name: { type: 'string' }, qty: { type: 'integer' }, replaces: { type: 'integer' } }, required: ['op'] } },
  answer: { type: 'string' },
  saved_basket: { type: 'object', properties: { action: { type: 'string', enum: ['save', 'list', 'load', 'delete'] }, name: { type: 'string' } } },
  quote: { type: 'string' },
  pick_words: { type: 'string' },
  asks: { type: 'object', properties: { search_again: { type: 'boolean' }, drinks_enough: { type: 'boolean' }, staff_price: { type: 'boolean' },
    compare_original: { type: 'boolean' }, why_drinks: { type: 'boolean' }, per_person_cost: { type: 'boolean' }, basket: { type: 'boolean' }, why_age: { type: 'boolean' }, why_info: { type: 'boolean' }, declines: { type: 'boolean' }, order_history: { type: 'boolean' }, over_stock: { type: 'boolean' } } },
  details_kind: { type: 'string', enum: ['instructions', 'contact', 'time', ''] },
  proposal_sets: { type: 'array', items: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: {
    name: { type: 'string' }, qty: { type: 'integer' }, category: { type: 'string', enum: ['wine', 'beer', 'spirits', 'mixer'] } }, required: ['name'] } } }, required: ['items'] } },
  keep_current: { type: 'boolean' },
  proposal_choice: { type: 'integer' },
  proposal_edit: { type: 'integer' },
  placed_order: { type: 'object', properties: { refers: { type: 'boolean' }, paid: { type: 'boolean' }, change: { type: 'string', enum: ['items', 'details', 'none'] }, cancel: { type: 'boolean' } } },
  facts: { type: 'object', properties: { count: { type: 'number' }, guests: { type: 'number' }, hours: { type: 'number' }, budget: { type: 'number' },
    date: { type: 'string' }, time: { type: 'string' }, zone: { type: 'string' }, client: { type: 'string' }, address: { type: 'string' } } } },
  required: ['intents'] } };

function mode() { return String(process.env.TURN_READER_SHADOW || 'customers').toLowerCase(); }
function enabled(isQA) { const m = mode(); return m === 'all' || (m === 'customers' && !isQA); }
// The reading DECIDES on the paths handed over to it (rule 11, Dec 4): it runs for every message (QA too) unless switched off.
function deciding() { return String(process.env.TURN_READER || 'on').toLowerCase() !== 'off'; }

// At the order summary ("Shall I place this order?"): the model's checked reading -> yes | no | change | question | null.
// null = nothing to decide from (no reading / failed the check / details or fees, which their own handlers read).
function atConfirm(chk) {
  if (!chk || !chk.ok) return null;
  const has = i => chk.intents.includes(i);
  if (has('fees') || has('order_details') || has('address')) return null;
  if (chk.ops.length || has('edit_basket') || has('product_list') || has('pick_option') || has('event_request') || has('saved_basket')) return 'change';
  if (has('question') || has('search') || has('complaint')) return 'question';
  if (has('confirm_no') || has('cancel') || has('new_order')) return 'no';
  if (has('confirm_yes') || has('place_order')) return 'yes';
  return null;
}

// The add-vs-replace decision for ONE product the customer names (add_new), as add-replace.js's intent:
// {kind: 'replace_named', line} | {kind: 'new_line'} | {kind: 'unclear'} | null (no single add_new in the reading).
function addIntent(chk, basket) {
  if (!chk || !chk.ok) return null;
  const adds = chk.ops.filter(o => o.op === 'add_new');
  if (adds.length !== 1) return null;
  const o = adds[0], li = o.replaces > 0 ? (basket || [])[o.replaces - 1] : null;
  if (li) return { kind: 'replace_named', line: li.name || li.label, reason: 'the model read a swap for L' + o.replaces };
  if (o.replaces === -1) return { kind: 'unclear', reason: 'the model read a swap, line unclear' };
  return { kind: 'new_line', reason: 'the model read a new line' };
}

const money = n => '$' + (Number(n) || 0).toFixed(2);
const qtyOf = li => Number(li && (li.qty || li.quantity)) || 1;
const nz = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const words = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !/^(?:bottle|bottles|pack|cans|wine|with)$/.test(w));

function prompt(message, ctx) {
  const b = ctx.basket || [], sh = ctx.shown || [];
  return 'Conversation step: ' + (ctx.step || 'ready') + '\n\nRachel\'s last message:\n"""\n' + String(ctx.lastReply || '(none)').slice(-2500) + '\n"""\n\nBasket:\n'
    + (b.length ? b.map((li, i) => 'L' + (i + 1) + ': ' + qtyOf(li) + 'x ' + String(li.name || li.label || '') + ' — ' + money(li.price) + ' ea').join('\n') : '(empty)')
    + '\n\nProducts Rachel just showed or offered:\n' + (sh.length ? sh.map((p, i) => 'P' + (i + 1) + ': ' + p.name + (p.price ? ' — ' + money(p.price) : '')).join('\n') : '(none)')
    + (ctx.saved && ctx.saved.length ? '\n\nThe customer\'s saved baskets: ' + ctx.saved.map(n => '"' + n + '"').join(', ') : '')
    + (ctx.kept ? '\n\nAn earlier proposal for client "' + ctx.kept + '" (not a saved basket)' : '')
    + (ctx.proposals && ctx.proposals.length >= 2 ? '\n\nProposals sent in this conversation (the customer chooses one of these):\n' + ctx.proposals.map((pr, i) => '#' + (i + 1) + ': ' + (pr.items || []).map(li => qtyOf(li) + 'x ' + String(li.name || '')).join('; ') + ' — ' + money(pr.total)).join('\n') : '')
    + (ctx.placed ? '\n\nPlaced order: #' + ctx.placed.id + ' — ' + (ctx.placed.lines || []).map(li => qtyOf(li) + 'x ' + String(li.name || '')).join('; ') : '')
    + '\n\nCustomer message:\n"""\n' + String(message).slice(0, 3000) + '\n"""';
}

const memo = new Map();
async function callModel(user, opts) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), opts.timeoutMs || 12000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 900, temperature: 0, system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
        tools: [TOOL], tool_choice: { type: 'tool', name: 'read' }, messages: [{ role: 'user', content: user }] }),
    });
    const j = await r.json();
    if (!r.ok) { console.log('[turn-reader] model error ' + r.status + ': ' + JSON.stringify(j).slice(0, 160)); return null; }
    try { require('./ai-spend.js').record('turn-reader', MODEL, j.usage, { qa: opts.qa }); } catch (e) {}
    const use = (j.content || []).find(c => c.type === 'tool_use' && c.name === 'read');
    return use && use.input && typeof use.input === 'object' ? use.input : null;
  } catch (e) {
    console.log('[turn-reader] no answer (' + (e.name === 'AbortError' ? 'timeout' : e.message) + ')');
    return null;
  } finally { clearTimeout(timer); }
}

// ctx: { step, lastReply, basket, shown, qa } -> Promise<reading|null>
function read(message, ctx = {}) {
  const m = String(message || '').trim();
  if (!m || /^__/.test(m)) return Promise.resolve(null);
  const user = prompt(m, ctx);
  const now = Date.now();
  for (const [k, v] of memo) if (now - v.at > 10 * 60000) memo.delete(k);
  if (!memo.has(user)) memo.set(user, { at: now, p: callModel(user, ctx).catch(() => null) });
  return memo.get(user).p;
}

// The code's checks on a reading: numbers point at real lines / products, counts in range, the quote is the customer's.
function check(r, message, ctx = {}) {
  const problems = [];
  if (!r || typeof r !== 'object') return { ok: false, problems: ['no reading'] };
  const b = ctx.basket || [], sh = ctx.shown || [];
  const intents = (Array.isArray(r.intents) ? r.intents : []).filter(i => INTENTS.includes(i));
  if (!intents.length) problems.push('no intent');
  const ops = Array.isArray(r.ops) ? r.ops : [];
  for (const o of ops) {
    if (['remove', 'set_qty', 'units', 'replace'].includes(o.op) && !(o.line >= 1 && o.line <= b.length)) problems.push(o.op + ' L' + o.line + ': no such line');
    if (['replace', 'add'].includes(o.op) && !(o.product >= 1 && o.product <= sh.length)) problems.push(o.op + ' P' + o.product + ': no such product');
    if (['set_qty', 'units'].includes(o.op) && !(o.qty >= 1 && o.qty <= 2000)) problems.push(o.op + ' qty ' + o.qty);
    if (o.op === 'add_new' && !String(o.name || '').trim()) problems.push('add_new with no name');
    if (o.op === 'add_new' && o.replaces != null && !(o.replaces >= -1 && o.replaces <= b.length)) problems.push('add_new replaces L' + o.replaces + ': no such line');
    if (o.op === 'add_new' && String(o.name || '').trim() && nz(message).indexOf(nz(String(o.name).replace(/^(?:the|a|an)\s+/i, ''))) < 0 && !words(o.name).some(w => nz(message).includes(w))) problems.push('add_new "' + o.name + '" not in the message');
  }
  if (r.quote && nz(message).indexOf(nz(r.quote)) < 0) problems.push('quote not in the message');
  // A pick of a listed product among several must say which: the words that do are the customer's (rule 11: the model reads, the code checks).
  if ((ctx.shown || []).length > 1 && ops.some(o => (o.op === 'add' || o.op === 'replace') && o.product > 0)) {
    const pw = String(r.pick_words || '').trim();
    // No pick_words, but every picked product's full name (without its size) is in the message: the customer's words say which
    // (Dec 16, DC: "a proposal for 36 bottles of Mionetto Prosecco — 750 mL" — the reading was dropped for a missing pick_words
    // and the fallback asked "client name?"). Mechanical check of the model's choice, not a reading of the wording.
    const named = o => { const p = sh[o.product - 1] || {}; const n = nz(String(p.name || '').replace(/\s+-\s+[\d.,]+\s*(?:ml|l|oz|liter|litre)\b.*$/i, '')); return n.length >= 6 && nz(message).includes(n); };
    if (!pw && ops.filter(o => (o.op === 'add' || o.op === 'replace') && o.product > 0).every(named)) { /* the message names it */ }
    else if (!pw) problems.push('a pick among ' + ctx.shown.length + ' listed products with no words saying which');
    else if (nz(message).indexOf(nz(pw)) < 0) problems.push('pick_words not in the message');
  }
  // proposal_sets (Dec 16, DC: two proposals for different products): every product named in the message, counts in range, two or
  // more proposals in all (the kept one counts). A failing set list is dropped (its reason kept for the log), not the reading.
  let proposal_sets = null, sets_dropped = '';
  if (Array.isArray(r.proposal_sets) && r.proposal_sets.length) {
    const keep = !!r.keep_current && b.length > 0;
    const sets = r.proposal_sets.map(st => ((st && Array.isArray(st.items)) ? st.items : []).filter(it => it && String(it.name || '').trim())
      .map(it => ({ name: String(it.name).trim(), qty: Number(it.qty) > 0 ? Math.round(Number(it.qty)) : 0, category: ['wine', 'beer', 'spirits', 'mixer'].includes(it.category) ? it.category : '' }))).filter(st => st.length);
    const notNamed = [].concat(...sets).filter(it => !(nz(message).includes(nz(it.name.replace(/^(?:the|a|an)\s+/i, ''))) || words(it.name).some(w => nz(message).includes(w))));
    const badQty = [].concat(...sets).filter(it => it.qty > 2000);
    if (sets.length + (keep ? 1 : 0) < 2) sets_dropped = 'fewer than two proposals' + (r.keep_current && !b.length ? ' (keep_current with an empty basket)' : '');
    else if (sets.length > 5) sets_dropped = sets.length + ' proposals (max 5)';
    else if (notNamed.length) sets_dropped = 'not in the message: ' + notNamed.map(it => JSON.stringify(it.name)).join(', ');
    else if (badQty.length) sets_dropped = 'count out of range: ' + badQty.map(it => it.qty + 'x ' + it.name).join(', ');
    else proposal_sets = { sets, keep_current: keep };
  }
  const nProps = (ctx.proposals || []).length;
  const proposal_choice = nProps >= 2 && Number.isInteger(r.proposal_choice) && r.proposal_choice >= 1 && r.proposal_choice <= nProps ? r.proposal_choice : 0;
  // a change to one listed proposal (Dec 16): never also new proposals or a choice
  const proposal_edit = nProps >= 2 && Number.isInteger(r.proposal_edit) && r.proposal_edit >= 1 && r.proposal_edit <= nProps ? r.proposal_edit : 0;
  if (proposal_edit && proposal_sets) { sets_dropped = 'a change to proposal ' + proposal_edit + ', not new proposals'; proposal_sets = null; }
  return { ok: !problems.length, problems, intents, ops, proposal_sets, sets_dropped, proposal_choice: proposal_edit ? 0 : proposal_choice, proposal_edit, placed_order: (ctx.placed && r.placed_order && typeof r.placed_order === 'object') ? { refers: !!r.placed_order.refers, paid: !!r.placed_order.paid, change: ['items', 'details'].includes(r.placed_order.change) ? r.placed_order.change : 'none', cancel: !!r.placed_order.cancel } : null, asks: ['search_again', 'drinks_enough', 'staff_price', 'compare_original', 'why_drinks', 'per_person_cost', 'basket', 'why_age', 'why_info', 'declines', 'order_history', 'over_stock'].reduce((a, k) => (a[k] = !!(r.asks && r.asks[k]), a), {}),
    details_kind: ['instructions', 'contact', 'time'].includes(r.details_kind) ? r.details_kind : '', answer: String(r.answer || ''), quote: String(r.quote || ''), saved_basket: (r.saved_basket && typeof r.saved_basket === 'object' && r.saved_basket.action) ? { action: String(r.saved_basket.action), name: String(r.saved_basket.name || '').trim() } : null, facts: (r.facts && typeof r.facts === 'object') ? r.facts : {} };
}

// What the code did, as basket changes: before/after line lists -> {removed, changed, added}.
function basketDiff(before, after) {
  const key = li => String(li.product_id || '') || nz(li.name);
  const A = new Map(), out = { removed: [], changed: [], added: [] };
  for (const li of after || []) A.set(key(li), li);
  const B = new Map();
  for (const li of before || []) { B.set(key(li), li); const a = A.get(key(li)); if (!a) out.removed.push(li); else if (qtyOf(a) !== qtyOf(li)) out.changed.push({ line: li, from: qtyOf(li), to: qtyOf(a) }); }
  for (const li of after || []) if (!B.has(key(li))) out.added.push(li);
  return out;
}

const sameProduct = (p, li) => !!(p && li) && ((p.product_id && li.product_id && String(p.product_id) === String(li.product_id)) || nz(p.name) === nz(li.name));

// Compare a checked reading with the turn's outcome. out: { basketAfter, stateIn, stateOut, action }.
// -> [{ kind, detail }] — empty = agree.
function compare(chk, ctx, out) {
  const d = [];
  if (!chk || !chk.ok) return d;
  const b = ctx.basket || [], sh = ctx.shown || [], after = out.basketAfter || [];
  const diff = basketDiff(b, after);
  const explained = new Set();   // after/before lines a reader op accounts for
  const has = (pred) => after.find(pred);
  for (const o of chk.ops) {
    const li = b[o.line - 1], p = sh[o.product - 1];
    if (o.op === 'remove') { if (has(a => sameProduct(li, a))) d.push({ kind: 'remove_not_done', detail: li.name }); else explained.add('r:' + nz(li.name)); }
    if (o.op === 'set_qty') { const a = has(x => sameProduct(li, x)); if (!a) d.push({ kind: 'qty_line_gone', detail: li.name + ' -> ' + o.qty }); else if (qtyOf(a) !== o.qty) d.push({ kind: 'qty_differs', detail: li.name + ': reader ' + o.qty + ', code ' + qtyOf(a) }); explained.add('c:' + nz(li.name)); }
    if (o.op === 'units') { explained.add('c:' + nz(li.name)); const a = has(x => sameProduct(li, x)); if (a && qtyOf(a) === qtyOf(li)) d.push({ kind: 'units_not_done', detail: li.name + ' -> ' + o.qty + ' units' }); }
    if (o.op === 'replace') {
      const a = has(x => sameProduct(p, x));
      if (!a) d.push({ kind: 'replace_not_added', detail: li.name + ' -> ' + p.name });
      else if (has(x => sameProduct(li, x)) && !sameProduct(p, li)) d.push({ kind: 'replace_added_beside', detail: p.name + ' added, ' + li.name + ' kept' });
      else if (o.qty && qtyOf(a) !== o.qty) d.push({ kind: 'replace_qty_differs', detail: p.name + ': reader ' + o.qty + ', code ' + qtyOf(a) });
      explained.add('r:' + nz(li.name)); explained.add('a:' + nz(p.name)); explained.add('c:' + nz(p.name));
    }
    if (o.op === 'add') {
      const a = has(x => sameProduct(p, x)), was = b.find(x => sameProduct(p, x));
      if (!a) d.push({ kind: 'add_not_done', detail: p.name + (o.qty ? ' x' + o.qty : '') });
      else if (o.qty && qtyOf(a) - (was ? qtyOf(was) : 0) !== o.qty) d.push({ kind: 'add_qty_differs', detail: p.name + ': reader +' + o.qty + ', code +' + (qtyOf(a) - (was ? qtyOf(was) : 0)) });
      explained.add('a:' + nz(p.name)); explained.add('c:' + nz(p.name));
    }
    if (o.op === 'add_new') {
      const w = words(o.name), hit = diff.added.concat(diff.changed.map(c => c.line)).find(x => w.some(t => words(x.name).includes(t)));
      if (hit) { explained.add('a:' + nz(hit.name)); explained.add('c:' + nz(hit.name)); }
      // not added: a search / options list is a fine outcome for a product not shown yet — not a disagreement
    }
  }
  // Changes the reading does not account for, on a turn the reader says is not a build / list / reset.
  // (placing an order empties the cart: not a removal)
  // A basket built from an empty cart is a build, whatever the message was (an event answer, a cocktail list...).
  const builds = !b.length || chk.intents.some(i => ['product_list', 'event_request', 'new_order', 'saved_basket', 'cancel'].includes(i)) || out.action === 'placed_order';
  if (!builds) {
    for (const x of diff.removed) if (!explained.has('r:' + nz(x.name))) d.push({ kind: 'unexpected_remove', detail: x.name });
    for (const x of diff.added) if (!explained.has('a:' + nz(x.name))) d.push({ kind: 'unexpected_add', detail: x.name + ' x' + qtyOf(x) });
    for (const c of diff.changed) if (!explained.has('c:' + nz(c.line.name))) d.push({ kind: 'unexpected_qty', detail: c.line.name + ' ' + c.from + ' -> ' + c.to });
  }
  // Checkout: yes / place at the order summary must place it.
  if (out.stateIn === 'order:confirm' && chk.intents.some(i => i === 'place_order' || i === 'confirm_yes') && !chk.intents.includes('question') && !chk.ops.length
      && out.action !== 'placed_order') d.push({ kind: 'yes_at_summary_not_placed', detail: 'action ' + out.action + ', state ' + out.stateOut });
  // A question alone never changes the basket.
  if (chk.intents.length && chk.intents.every(i => i === 'question' || i === 'chit_chat') && (diff.removed.length || diff.added.length || diff.changed.length))
    d.push({ kind: 'question_changed_basket', detail: diff.removed.length + ' removed, ' + diff.added.length + ' added, ' + diff.changed.length + ' changed' });
  return d;
}

const fs = require('fs');
const FILE = process.env.TURN_READER_FILE || require('./data-dir.js').file('turn-reader-shadow.jsonl');
function record(row) { try { fs.appendFile(FILE, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, row)) + '\n', () => {}); } catch (e) {} }

// The whole shadow pass for one turn: await the reading, check, compare, log, record. Never throws.
async function shadow(message, ctx, outcomeFn, meta = {}) {
  try {
    const r = await read(message, ctx);
    if (!r) { record(Object.assign({}, meta, { message: String(message).slice(0, 1500), read: false })); return; }
    const chk = check(r, message, ctx);
    const out = outcomeFn();
    const dis = chk.ok ? compare(chk, ctx, out) : [];
    const row = Object.assign({}, meta, { message: String(message).slice(0, 1500), last_reply: String(ctx.lastReply || '').slice(-600), state_in: out.stateIn, state_out: out.stateOut,
      code_intent: out.intent, action: out.action, reading: { intents: chk.intents, ops: (chk.ops || []).map(o => describeOp(o, ctx)), answer: r.answer || '', facts: r.facts || {} },
      checked: chk.ok, problems: chk.problems, agree: chk.ok && !dis.length, disagreements: dis });
    record(row);
    console.log('[turn-reader] shadow: ' + chk.intents.join('+') + (chk.ops.length ? ' | ' + row.reading.ops.join('; ') : '') + ' — '
      + (!chk.ok ? 'reading FAILED the check (' + chk.problems.join('; ') + ')' : dis.length ? 'DISAGREES: ' + dis.map(x => x.kind + ' (' + x.detail + ')').join('; ') : 'agrees with the code'));
  } catch (e) { console.log('[turn-reader] shadow error: ' + e.message); }
}

function describeOp(o, ctx) {
  const li = (ctx.basket || [])[o.line - 1], p = (ctx.shown || [])[o.product - 1];
  const L = li ? li.name : 'L' + o.line, P = p ? p.name : 'P' + o.product;
  switch (o.op) {
    case 'remove': return 'remove ' + L;
    case 'set_qty': return L + ' = ' + o.qty;
    case 'units': return L + ' = ' + o.qty + ' units';
    case 'replace': return L + ' -> ' + P + (o.qty ? ' x' + o.qty : '');
    case 'add': return 'add ' + P + (o.qty ? ' x' + o.qty : '');
    case 'add_new': return 'add new "' + o.name + '"' + (o.qty ? ' x' + o.qty : '');
    default: return JSON.stringify(o);
  }
}

// The shown products in the order Rachel's last reply lists them (by price, else by name), so P numbers follow her numbering.
function orderByReply(shown, lastReply) {
  const r = String(lastReply || ''), rl = r.toLowerCase();
  const pos = p => {
    const pr = Number(p && p.price);
    if (pr) { const i = r.indexOf('$' + pr.toFixed(2)); if (i >= 0) return i; }
    const i = rl.indexOf(String((p && p.name) || '').toLowerCase().split(/\s+[-–—]\s+/)[0]);
    return i >= 0 ? i + 0.5 : Infinity;
  };
  return (shown || []).map((p, k) => ({ p, k, at: pos(p) })).sort((a, b) => (a.at - b.at) || (a.k - b.k)).map(x => x.p);
}

module.exports = { orderByReply, read, check, compare, basketDiff, shadow, enabled, mode, INTENTS, FILE, prompt, deciding, atConfirm, addIntent };
