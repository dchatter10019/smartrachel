// SEVERAL PROPOSALS IN ONE CONVERSATION (Dec 16, DC: "if a customer asks me to provide proposals like the email thread where
// I asked for two proposals but for different products, will it support it" — it did not: "a second, separate proposal with
// La Marca ... keep the Mionetto one" was read as a NEW ORDER (cart cleared, "should it go to ... again?"), and "two separate
// proposals: one with Mionetto and one with La Marca" made only the Mionetto PDF, La Marca dropped without a word).
//
// The model reads the request (turn-reader.js proposal_sets / keep_current / proposal_choice, rule 11); this module ACTS:
//   build(set, opts)        -> { lines, unavailable, error }   one proposal's products via the list builder (custom_list,
//                              no email: the customer's saved basket is never touched)
//   pdf(lines, opts)        -> url                              one PDF (generate_proposal, the session's fees / tax)
//   replyText(props, opts)  -> text                             every proposal: lines, product total, link; how to choose
//   choiceAsk(props)        -> text                             "Which proposal should I place?"
//   total(lines)            -> product total
// server.js keeps state.proposalSets = [{ items, total, url, at }] (the customer picks one at checkout: proposal_choice).

const money = n => '$' + (Number(n) || 0).toFixed(2);
const qtyOf = li => Number(li && (li.qty || li.quantity)) || 1;
const priceOf = li => Number(li && (li.price || li.unit_price)) || 0;
const total = lines => (lines || []).reduce((a, li) => a + qtyOf(li) * priceOf(li), 0);

async function callSA(saUrl, name, args) {
  const r = await fetch(saUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const t = await r.text(); const l = t.split('\n').find(x => x.startsWith('data:'));
  return l ? JSON.parse(JSON.parse(l.replace('data:', '').trim()).result.content[0].text) : null;
}

// One proposal's products. A count of 0 (none stated) takes opts.defaultQty (the kept basket's count when it has one line).
async function build(set, opts) {
  // The kept basket's count is the default only for a one-product alternative to it ("a second proposal with La Marca"); in a
  // list of several a product with no count is one bottle (Dec 16: "Chambord 700 mL + 36 bottles of Mionetto" quoted 36 Chambord).
  const dq = set.length === 1 ? (opts.defaultQty || 1) : 1;
  const named = set.map(it => ({ name: it.name, category: it.category || 'wine', qty: it.qty > 0 ? it.qty : dq, qty_from_customer: true }));
  let r;
  // keep_named_qty: a proposal is a quote for the counts the customer named — a named product short of stock keeps its count
  // and the reply says what the store shows (Dec 16, DC: "Proposal 2 should have 36 bottles of Santa Margherita ... not 4" —
  // the stock check had cut it to the 4 in stock without a word).
  try { r = await callSA(opts.saUrl, 'custom_list', { zip: opts.zip, guests: 1, named_products: named, keep_named_qty: true }); } catch (e) { return { lines: [], unavailable: '', error: e.message }; }
  if (!r || !r.success) return { lines: [], unavailable: '', error: (r && r.error) || 'no result' };
  let lines = []; try { lines = JSON.parse(r.line_items || '[]'); } catch (e) {}
  let short = []; try { short = JSON.parse(r.stock_short || '[]') || []; } catch (e) {}
  return { lines, unavailable: String(r.unavailable || '').trim(), stock: stockNote(short), error: lines.length ? '' : 'nothing found' };
}

async function pdf(lines, opts) {
  const r = await callSA(opts.saUrl, 'generate_proposal', Object.assign({
    line_items: JSON.stringify(lines), client_name: opts.client || '', event_date: opts.date || '', channel: opts.channel || 'plain',
    tax_exempt: !!opts.taxExempt, notes: opts.notes || '' }, opts.fees || {}));
  if (!r || !r.success || !r.download_url) throw new Error((r && r.error) || 'no result');
  return r.download_url;
}

// "Stock: the store shows 4 of Santa Margherita ... (36 quoted)" — said for every named product short of stock.
function stockNote(short) {
  const k = (short || []).filter(x => x && x.name && Number(x.asked) > Number(x.available));
  return k.length ? 'Stock: the store shows ' + k.map(x => (Number(x.available) || 0) + ' of ' + x.name + ' (' + x.asked + ' quoted)').join('; ') + ' — I\'ll confirm availability before placing.' : '';
}

function link(url, format) { return format === 'slack' ? '<' + url + '|Download proposal>' : 'Download proposal: ' + url; }

function replyText(props, opts = {}) {
  const head = 'Here are your ' + props.length + ' proposals' + (opts.client ? ' for ' + opts.client : '') + (opts.date ? ' (event ' + opts.date + ')' : '') + ':';
  const body = props.map((p, i) => 'Proposal ' + (i + 1) + (p.kept ? ' (the current one)' : '') + ':\n'
    + p.items.map(li => qtyOf(li) + 'x ' + String(li.name || li.label || '') + ' — ' + money(priceOf(li)) + ' ea = ' + money(qtyOf(li) * priceOf(li))).join('\n')
    + '\nProduct total: ' + money(p.total) + (p.note ? '\n' + p.note : '') + '\n' + link(p.url, opts.format)).join('\n\n');
  return head + '\n\n' + body + '\n\nTax, service, tip and delivery are itemized in each PDF. When the client picks one, tell me which (e.g. "go with proposal 2") and I\'ll place it.';
}

function choiceAsk(props) {
  return 'Which proposal should I place?\n\n' + props.map((p, i) => (i + 1) + '. ' + p.items.map(li => qtyOf(li) + 'x ' + String(li.name || li.label || '')).join('; ') + ' — ' + money(p.total)).join('\n')
    + '\n\nReply with its number or name.';
}

module.exports = { build, pdf, replyText, choiceAsk, total, callSA, stockNote };
