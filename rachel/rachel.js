/**
 * Rachel Service — Bevvi AI Beverage Specialist
 * Express API wrapping Claude Sonnet with tool use
 */

const STAGING = require('./staging.js');   // QA_MODE (staging) guards; the shopping-agent URL
const Anthropic = require('@anthropic-ai/sdk');
const { addToCart } = require('./functions.js');
const fetch = (url, opts) => import('node-fetch').then(({default: f}) => f(url, require('./log-tag.js').withQAHeader(url, opts)));   // QA turns tag shopping-agent's log lines too

// A hard limit per call (F-0061/F-0074): the SDK default is 10 minutes x 3 attempts, so a connection that stalled right
// after a restart left the turn silent. 90s covers a full 4096-token reply; one retry, then the turn's error reply.
const RACHEL_LLM_TIMEOUT_MS = Number(process.env.RACHEL_LLM_TIMEOUT_MS) || 90000;
const client = new Anthropic.Anthropic({
  timeout: RACHEL_LLM_TIMEOUT_MS,
  maxRetries: 1,
  apiKey:process.env.ANTHROPIC_API_KEY
});

// ─── TOOL DEFINITIONS ─────────────────────────────────────────────────────────

const ALL_TOOLS = [
  {
    name: "AddToCart",
    description: "Add a product to the customer's Voiceflow cart. Only use when account_id is set (B2B Voiceflow sessions). Use product_id from ShoppingAgent results.",
    input_schema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Voiceflow account ID" },
        client:    { type: "string", description: "Client name e.g. airculinaire" },
        location:  { type: "string", description: "Kitchen location e.g. San Diego - CA" },
        quantity:  { type: "number", description: "Quantity to add" },
        product_id:{ type: "string", description: "Product ID from ShoppingAgent" }
      },
      required: ["accountId", "client", "location", "quantity", "product_id"]
    }
  },
  {
    name: "SendEmail",
    description: "Send an email. Use when the customer asks to email a proposal, package, or any other information to one or more recipients. If a proposal was just generated, include its download link in the body — use {last_proposal_url} in the body text and it will be substituted automatically. ONLY claim the email was sent after this tool returns success=true; if it returns success=false, tell the customer the email failed and share the link directly instead.",
    input_schema: {
      type: "object",
      properties: {
        to:      { type: "array", items: { type: "string" }, description: "Recipient email addresses" },
        subject: { type: "string", description: "Email subject line" },
        body:    { type: "string", description: "Plain text email body. Use {last_proposal_url} as a placeholder for the most recently generated proposal's download link if relevant." }
      },
      required: ["to", "subject", "body"]
    }
  },
  {
    name: "ShoppingAgent",
    description: "THE single interface for ALL product and order operations. Use for: product search (do you have X), menu building (event packages), custom lists (named products with qty), recommendations (suggest something), placing orders, and generating proposals. Pass intent + customer context. Never use BuildPackage or CreateOrder directly.\n\nintents:\nintent=\"product_query\" → search for specific products (do you have X, show me X)\nintent=\"recommendation\" → use when customer asks for suggestions (show me some nice tequila, recommend a wine) — uses purchase history\nintent=\"alternatives\" → USE THIS for alternatives/similar/substitutes to SPECIFIC products the store does not carry (\"not available — show me alternatives\"). Pass originals=[{name, category}] with the ORIGINAL product names exactly as the customer gave them. Results are ranked by price tier (anchored to the original's market price) and region, each tagged with the original it replaces — present them grouped per original, in the given order, with honest tier labels.\nintent=\"menu_build\" → build standard event package when customer says generic categories\nintent=\"custom_list\" → USE THIS when customer names specific products OR specific spirits (bourbon not just spirits)\nintent=\"place_order\" → place order after customer confirms\nintent=\"order_history\" → use when customer asks what they bought before, their past orders, order history, or wants to reorder something from a previous order. Returns itemized past orders with dates, products, and totals.\nintent=\"confirm_substitute\" → MANDATORY for ANY replacement of an existing basket item — BOTH (a) confirming a substitute for a previously-flagged unavailable item, AND (b) a voluntary swap between available products ('use X instead of Y', 'swap Y for X', 'replace Y with X', 'switch to X', 'I'd rather have X'). This is the ONLY way to actually change the basket; narrating a swap in text does NOT change it (a real customer asked to swap Angostura Bitters Cocoa for plain Angostura Bitters three times and Rachel just re-displayed the product each time because this tool was never called). Applies IN ANY PHRASING WHATSOEVER (a bare yes, restating the product name, looks good, sounds good, that works, anything at all indicating they want that specific option). PICK-LIST SELECTION: when you have shown the customer several options (sizes, variants, brands) and they choose one or more — e.g. '2. KJ Chardonnay 375 mL and Corona Extra 12x12' — call this ONCE PER CHOSEN ITEM with NO original_item (the basket is empty or the item is new), passing replacement_name/price/size from the option they picked. This ADDS the chosen items to the basket. Real bug: a customer picked 2 of 5 options, Rachel narrated the 2 but never called this, and the order went out with all 5. Selections are never just narrated. Call this IMMEDIATELY in the SAME turn, alongside or instead of narrating the change in text — never just describe the substitution without also calling this tool. Pass original_item (the exact unavailable item being replaced), replacement_name, replacement_price, and replacement_size if known.\nintent=\"update_quantity\" → MANDATORY whenever the customer changes the QUANTITY of an existing basket item ('reduce the beers to 6 cases', 'make it 3 cases each', 'double the wine', 'only 2 bottles of tequila', 'remove the bitters'). Pass quantity_updates with EVERY affected item in ONE call. Once the customer has stated the change clearly, CALL THIS — do not ask for confirmation again (a real customer said 'reduce to 6 cases total, 3 each', confirmed 'yes' THREE times, and Rachel kept re-asking because she never called a tool). This is the ONLY way to change a quantity; narrating it does nothing. Then present the updated basket.\nintent=\"show_basket\" → MANDATORY whenever the customer asks to see their current basket/order/items/package (show me the basket, what's in my order, show me all the items, what do I have so far, recap). Returns the AUTHORITATIVE current basket as line_items_display — present it verbatim. NEVER say you can't see the basket, NEVER fall back to order_history, and NEVER reconstruct the basket from memory (your memory goes stale after swaps).\nintent=\"generate_proposal\" → generate PDF proposal — call when customer asks for a proposal/PDF/quote. If the customer states the order is tax-exempt (e.g. \"no tax on alcohol in this state\", \"set tax to 0\", \"no sales tax\") pass tax_exempt=true on the ShoppingAgent call — this actually zeroes the tax on the generated PDF. Do NOT just say $0 tax in your reply without also passing tax_exempt=true; the PDF is built by a separate template and won't reflect a change you only mention in text. If the customer wants a proposal with JUST the grand total and no fee breakdown ('just the total', 'no breakdown', 'don't show tax/tip/service', 'totals only'), pass totals_only=true — again, the PDF template decides this, so saying it in text does nothing. If the customer says 'without the subtotals' / 'no subtotals' / 'no category totals', pass hide_subtotals=true (that removes the Wine Total / Spirits Total rows; it is different from totals_only).",
    input_schema: {
      type: "object",
      properties: {
        intent:    { type: "string", enum: ["product_query","menu_build","custom_list","recommendation","alternatives","place_order","generate_proposal","order_history","confirm_substitute","show_basket","update_quantity"] },
        zip:       { type: "string", description: "Delivery zip code" },
        email:     { type: "string", description: "Customer email" },
        queries:   { type: "array",  description: "For product_query: [{name, category, limit, quantity, producer, still, sparkling, cheapest}] — quantity = how many the customer said they need (\"50 bottles of vodka\"); results then fit the store's stock. name = only the words to search for (the product, kind, grape, size) — never describing words like still / cheap / decent / good. producer = the producer or brand the customer named (\"Gerard Bertrand\", \"Tito's\"); \"\" when they named none (a kind or style ask: \"still rosé\", \"a cheap tequila\", \"IPA\"). still = true when they want non-sparkling wine; sparkling = true when they want sparkling; cheapest = true when they want the cheapest / cheaper ones first." },
        originals: { type: "array",  description: "For alternatives: the products the customer asked for that this store does not carry — [{name, category}], names exactly as the customer gave them. Alternatives are the SAME TYPE as the original (an aperitif for an aperitif, sparkling for sparkling). Only when the customer explicitly asks for another type (\"a sparkling wine close to Lillet's price\") add type: aperitif | fortified | sparkling | rose | red | white." },
        guests:    { type: "number", description: "For menu_build/custom_list" },
        hours:     { type: "number", description: "For menu_build/custom_list — event duration in hours. Use this OR drinks_per_person, not both; if the customer gives drinks-per-person directly, omit hours entirely." },
        drinks_per_person: { type: "number", description: "For menu_build/custom_list — alternative to hours: use when the customer specifies how many drinks each person will have directly (e.g. 'each person will have about 2 drinks') instead of the event duration. Takes priority over hours if both are somehow present." },
        category_splits: { type: "string", description: "For menu_build ONLY, use when the customer gives explicit percentages for each category (e.g. 'wine 20%, beer 30%, hard seltzer 50%'). JSON string, keys must be among wine/beer/hard_seltzer/spirits, values are decimals that should sum to 1.0 (e.g. '{\"wine\":0.2,\"beer\":0.3,\"hard_seltzer\":0.5}'). Setting this switches menu_build into a fundamentally different allocation mode driven entirely by these percentages instead of the usual fixed category logic — do NOT set this unless the customer actually stated explicit percentages themselves." },
        category_brands: { type: "string", description: "Use alongside category_splits when the customer restricts a category to specific named brands/varietals (e.g. 'red wine should be Cabernet or Pinot Noir', 'beer brands are Michelob Ultra, Bud Light, Miller Lite'). JSON string with keys red/white/beer/seltzer/spirits, each an array of allowed name keywords (e.g. '{\"red\":[\"cabernet\",\"pinot noir\"],\"beer\":[\"michelob ultra\",\"bud light\",\"miller lite\"]}'). Omit a category's key entirely to allow any product in that category." },
        wine_price_target: { type: "number", description: "Use alongside category_splits when the customer states a target/around price per wine bottle (e.g. 'wine budget is around $10 per bottle')." },
        seltzer_max_price: { type: "number", description: "Use alongside category_splits when the customer states a max price per case for hard seltzer specifically." },
        beer_pack_size: { type: "number", description: "Use when the customer specifies the case/pack size directly (e.g. 'case is 24 x 12 Oz' means beer_pack_size=24). Applies to both beer and hard seltzer case-size calculations." },
        beer_max_price: { type: "number", description: "Use when the customer states a max price per case for beer (also applies as the default seltzer cap if seltzer_max_price isn't separately given)." },
        budget:    { type: "number", description: "Total budget" },
        categories:{ type: "array",  description: "For menu_build: [beer, wine, spirits]" },
        named_products: { type: "array", description: "For custom_list: [{name, category, qty, qty_from_customer}]. IMPORTANT: only include qty when the customer EXPLICITLY stated a number for that item (e.g. '3 bottles of Grey Goose'), and in that case ALSO set qty_from_customer: true. If the customer named a product for an event WITHOUT stating a quantity, OMIT qty entirely so the system's calculator sizes it correctly from guests/hours. NEVER invent a qty — an invented qty bypasses the calculator and produces badly undersized packages (a real bug shipped 14 wine bottles for 150 guests when the calculator would have sized 54)." },
        occasion:  { type: "string", description: "For recommendation" },
        category:  { type: "string", description: "For recommendation" },
        budget_per_bottle: { type: "number", description: "For recommendation" },
        line_items:{ type: "string", description: "For place_order: JSON string from previous result" },
        customer:  { type: "object", description: "For place_order: {firstName, lastName, email, address, city, state, zipcode, phone}" },
        tip_amount:{ type: "number", description: "For place_order; for generate_proposal: a flat tip in USD when the customer sets one ($50)" },
        delivery_datetime: { type: "string", description: "For place_order: ISO datetime" },
        delivery_instructions: { type: "string" },
        client_name: { type: "string", description: "For generate_proposal: client/company name" },
        event_date:  { type: "string", description: "For generate_proposal: event date" },
        notes:       { type: "string", description: "For generate_proposal: additional notes" },
        tax_exempt:  { type: "boolean", description: "For generate_proposal: set true if the customer states the order/location is tax-exempt (e.g. no state tax on alcohol) — this sets tax to $0 on the actual PDF, not just in your reply text" },
        tax_rate:    { type: "number", description: "For generate_proposal: override the tax rate as a decimal (e.g. 0.0625 for 6.25%). Only use if the customer specifies an exact rate; use tax_exempt instead for a flat $0." },
        service_rate: { type: "number", description: "For generate_proposal: the service charge as a decimal (0.08 for 8%) when the customer sets one. The PDF prints exactly this — never say the service charge can't be changed." },
        tip_rate:    { type: "number", description: "For generate_proposal: the tip as a decimal (0.15 for 15%) when the customer sets a tip percent." },
        delivery_fee: { type: "number", description: "For generate_proposal: the delivery fee in USD when the customer sets one (0 = free delivery)." },
        hide_subtotals: { type: "boolean", description: "For generate_proposal: set true when the customer does not want the per-category subtotal rows (Wine Total / Spirits Total / Beer Total) — 'without the subtotals', 'no subtotals', 'no category totals', 'drop the section totals'. Line items and the fee breakdown still appear. Real bug: the customer said 'without the subtotals' and the PDF still had them because this was never passed." },
        totals_only: { type: "boolean", description: "For generate_proposal: set true when the customer wants a proposal showing ONLY the grand total — no breakdown of product total, tax, service charge, tip, or delivery (e.g. 'just the total', 'no breakdown', 'don't show the fees', 'totals only', 'hide the tax/tip'). Line items and category subtotals still appear; only the fee breakdown is hidden." },
        min_price: { type: "number" },
        max_price:  { type: "number" },
        original_item: { type: "string", description: "For confirm_substitute ONLY: the exact name of the basket item being replaced — either a previously-flagged unavailable item OR any currently-available item the customer wants swapped out (e.g. 'New Amsterdam Gin 750 mL', 'Angostura Bitters Cocoa')." },
        replacement_name: { type: "string", description: "For confirm_substitute ONLY: the exact name of the product the customer confirmed as the replacement (e.g. 'Bombay London Dry Gin')." },
        replacement_price: { type: "number", description: "For confirm_substitute ONLY: the per-unit price of the confirmed replacement, as already shown to the customer." },
        replacement_size: { type: "string", description: "For confirm_substitute ONLY: the size of the confirmed replacement (e.g. '750 mL'), if known." },
        replacement_quantity: { type: "integer", description: "For confirm_substitute ONLY: how many the customer said they want, when a confirm_substitute result asked for the quantity (QUANTITY_UNKNOWN)." },
        quantity_updates: { type: "array", description: "For update_quantity ONLY: list of {item, qty} — item is the basket item's name (or a distinctive part of it, e.g. 'Stella Artois'), qty is the new quantity (0 removes the item). Send ALL items being changed in ONE call, e.g. a split: [{\"item\":\"Stella Artois\",\"qty\":3},{\"item\":\"Corona Extra\",\"qty\":3}].", items: { type: "object", properties: { item: { type: "string" }, qty: { type: "number" } } } }
      },
      required: ["intent", "zip"]
    }
  },
  {
    name: "GetZipCode",
    description: "Extract a 5-digit zip code from a street address string.",
    input_schema: {
      type: "object",
      properties: { address: { type: "string", description: "Full street address" } },
      required: ["address"]
    }
  },
  {
    name: "GetD2CSession",
    description: "Load saved customer session (delivery address, zip, age verification) from GBrain.",
    input_schema: {
      type: "object",
      properties: { email: { type: "string" } },
      required: ["email"]
    }
  },
  {
    name: "SaveD2CSession",
    description: "Save customer delivery address and zip to GBrain for future sessions.",
    input_schema: {
      type: "object",
      properties: {
        email:   { type: "string" },
        zip:     { type: "string" },
        address: { type: "string" }
      },
      required: ["email", "zip"]
    }
  }
];

// ─── TOOL EXECUTOR ────────────────────────────────────────────────────────────

const ORDER_CONFIRMATION_WORDS = ['yes', 'yeah', 'yep', 'yup', 'confirm', 'confirmed', 'go ahead', 'place it', 'place the order', 'sounds good', 'that works', 'correct', 'do it', 'please place', 'looks good', 'lgtm', 'proceed', 'ok place', 'okay place'];

const MF = require('./model-facts.js');   // rule 11: the model reads every wording (Dec 5)
async function executeTool(toolName, toolInput, onPackageBuilt, channelFormat, onProposalGenerated, customerMessage, alreadyConfirmed, requesterEmail, sendEmailFn, lastProposalUrl, onUnavailableItems, onProductDiscussed, onSubstituteConfirmed, currentLineItems, onShowBasket, eventParams, onUpdateQuantity, onOrderPlaced, sessionState, customerSaid = '') {
  console.log(`[tool] ${toolName}`, JSON.stringify(toolInput).slice(0, 500));
  try {
    switch (toolName) {
      case 'AddToCart':
        return await addToCart(toolInput);

      case 'SendEmail': {
        // In an email thread the reply already goes to the sender (with the PDF): a SendEmail only to them is a second,
        // duplicate email. Real (Oct 2, QA email-which-proposal): "please send a quote" -> the LLM emailed the sender.
        const toS = [].concat(toolInput.to || []).map(x => String(x).trim().toLowerCase()).filter(Boolean);
        if (sessionState && sessionState.emailSubject && requesterEmail && toS.length && toS.every(x => x === String(requesterEmail).toLowerCase())) {
          console.log('[SendEmail] REFUSED — email thread, recipient is only the sender (the reply goes to them): ' + JSON.stringify(toS));
          return { success: false, error: 'Not sent: this conversation IS an email thread with this customer — your reply is emailed to them automatically (with the PDF attached). Do not say an email was sent; just write the reply.' };
        }
        if (eventParams && eventParams.qa) { console.log('[QA] SendEmail simulated:', JSON.stringify(toolInput.to), toolInput.subject); return { success: true, simulated: true, message: 'Email sent to ' + [].concat(toolInput.to).join(', ') + ' (QA simulated)' }; }
        if (!sendEmailFn) return { success: false, error: 'Email sending is not configured.' };
        const to = Array.isArray(toolInput.to) ? toolInput.to : [toolInput.to].filter(Boolean);
        if (to.length === 0) return { success: false, error: 'No recipient email address provided.' };
        let body = toolInput.body || '';
        if (lastProposalUrl) body = body.replace(/\{last_proposal_url\}/g, lastProposalUrl);
        try {
          await sendEmailFn(to, toolInput.subject || '(no subject)', body);
          return { success: true, sent_to: to };
        } catch (e) {
          console.error('[SendEmail] error:', e.message);
          return { success: false, error: 'Email send failed: ' + e.message };
        }
      }

      case 'ShoppingAgent': {
        if (eventParams && eventParams.qa) toolInput.dry_run = true;   // QA: no real placement
        // Fee names the model invents for generate_proposal are the builder's own (Nov 11: it sent service_charge_rate 0.08;
        // the builder reads service_rate, so the PDF printed 10%). A percent given as 8 is 0.08.
        if (toolInput.intent === 'generate_proposal') {
          const ALIAS = { service_charge_rate: 'service_rate', service_charge: 'service_rate', service_charge_pct: 'service_rate', service_percent: 'service_rate', service_pct: 'service_rate',
            tax_percent: 'tax_rate', tax_pct: 'tax_rate', tip_percent: 'tip_rate', tip_pct: 'tip_rate', delivery_charge: 'delivery_fee', delivery: 'delivery_fee' };
          for (const [a, k] of Object.entries(ALIAS)) if (toolInput[a] != null && toolInput[k] == null) { const v = parseFloat(toolInput[a]); if (isFinite(v)) { toolInput[k] = v; console.log('[proposal] generate_proposal ' + a + ' ' + toolInput[a] + ' read as ' + k); } delete toolInput[a]; }
          for (const k of ['tax_rate', 'service_rate', 'tip_rate']) if (typeof toolInput[k] === 'string') toolInput[k] = parseFloat(toolInput[k]);
          for (const k of ['tax_rate', 'service_rate', 'tip_rate']) if (typeof toolInput[k] === 'number' && toolInput[k] > 1 && toolInput[k] <= 100) toolInput[k] = Math.round(toolInput[k] * 10000) / 1000000;
          // A fee the model set (the customer's words weren't read in code) is kept for the session's later proposals and estimates.
          if (sessionState) for (const k of ['service_rate', 'tip_rate', 'tip_amount', 'delivery_fee']) if (typeof toolInput[k] === 'number' && isFinite(toolInput[k]) && !(sessionState.proposalOpts && typeof sessionState.proposalOpts[k] === 'number')) {
            sessionState.proposalOpts = Object.assign({}, sessionState.proposalOpts || {}, { [k]: toolInput[k] });
            console.log('[proposal] ' + k + ' ' + toolInput[k] + ' from the model kept for the session');
          }
        }
        if (toolInput.intent === 'generate_proposal' && eventParams && eventParams.proposalOpts) {
          for (const k of ['hide_subtotals', 'totals_only', 'tax_exempt']) if (eventParams.proposalOpts[k] && toolInput[k] === undefined) toolInput[k] = true;
          // Fees the customer set win over the LLM's (Oct 13: it passed tip_amount, the PDF ignored it and printed 5%).
          for (const k of ['tax_rate', 'service_rate', 'tip_rate', 'tip_amount', 'delivery_fee']) if (typeof eventParams.proposalOpts[k] === 'number') toolInput[k] = eventParams.proposalOpts[k];
          if (typeof eventParams.proposalOpts.tip_amount === 'number') delete toolInput.tip_rate;
          if (typeof eventParams.proposalOpts.tip_rate === 'number') delete toolInput.tip_amount;
          console.log('[proposal] options injected into generate_proposal:', JSON.stringify(eventParams.proposalOpts));
        }
        const saInput = Object.assign({}, toolInput, { channel: (sessionState && sessionState.basketChannel) || channelFormat || toolInput.channel || 'slack' });   // an email thread's own basket key (gbrain.js basketKey)
        // The customer insisted on their count after an in-stock note (turn reader asks.over_stock, set by server.js callRachel for
        // THIS message): a product they named keeps the whole count (stock.js enforce keepNamed; Dec 8, DC). Never the model's call.
        if (sessionState && sessionState.keepNamedQtyFor && sessionState.keepNamedQtyFor === customerMessage) { saInput.keep_named_qty = true; console.log('[stock] keep_named_qty sent — the customer insisted on the count (turn reader)'); }
        else delete saInput.keep_named_qty;
        // The customer's WHOLE message is a product alias ("vueve", "dom p"): the model's search for that same text searches
        // the alias's product instead (search-normalize.js aliasTerm; never part of a longer request). Nov 20.
        if (require('./search-normalize.js').aliasFor(customerMessage)) {
          const SNa = require('./search-normalize.js');
          for (const q of (Array.isArray(saInput.queries) ? saInput.queries : [])) { if (q && q.name) q.name = SNa.aliasTerm(q.name, customerMessage); if (q && q.term) q.term = SNa.aliasTerm(q.term, customerMessage); }
          for (const np of (Array.isArray(saInput.named_products) ? saInput.named_products : [])) if (np && np.name) np.name = SNa.aliasTerm(np.name, customerMessage);
        }
        if (requesterEmail) {
          if (saInput.email && saInput.email !== requesterEmail) {
            console.log('[ShoppingAgent] overriding LLM-supplied email', saInput.email, '->', requesterEmail);
          }
          saInput.email = requesterEmail;
        }
        // Real safety gap found tonight: place_order's line_items comes from the LLM's
        // own manual reconstruction of the order as a JSON string parameter — but the
        // LLM's "memory" of the order can drift from the ACTUAL current basket (e.g.
        // after several turns and substitutions), especially since confirm_substitute
        // updates are tracked in server.js's session state, not automatically reflected
        // back into the LLM's own working notion of the order. Never trust the LLM's
        // self-constructed line_items for an actual placement — always override with our
        // own authoritative, reliably-tracked current basket when we have one.
        // Same authoritative-basket override for BOTH place_order AND generate_proposal.
        // Real, severe bug found tonight from a live event-planning session: the customer's
        // proposal quantities kept drifting between regenerations (wine went 8 -> 12 -> 16
        // -> 8 across consecutive proposals the customer never approved). Root cause: the
        // LLM hand-types the entire line_items JSON from its own conversation memory each
        // time, so any wavering in its recollection of quantities gets faithfully rendered
        // onto the PDF. A proposal (like an order) must reflect the actual saved basket,
        // never the LLM's from-memory reconstruction. Override with the authoritative
        // state.lastLineItems whenever we have one — the only time we fall through to the
        // LLM's supplied line_items is when there's genuinely no saved basket yet.
        // Sanitize named_products: the LLM sometimes merges several products into ONE
        // entry when reconstructing a list from memory — real bug on a budget-change
        // rebuild: "Stella Artois 24x12 Oz Bottle + Corona Extra 24x12 Oz Bottle (3 cases
        // each)" was sent as a single product name, matched nothing, and both beers came
        // back "unavailable". Split such entries on " + " / " & " / " and ", strip any
        // trailing "(N cases each)" parenthetical, and carry the per-item qty through.
        // Fill missing event parameters from the persisted eventParams (authoritative).
        // Real bug: on a budget-change rebuild the LLM sent budget=2500 but OMITTED
        // guests and hours (and dropped the beer), so the calculator defaulted to 10
        // guests and sized everything at 1 unit. A prompt rule asks the LLM to reuse
        // them; this guarantees it. Only fills what's missing — never overrides a value
        // the LLM did supply (the customer may genuinely be changing it).
        // ALTERNATIVES ROUTING (deterministic). After a search found that named products aren't
        // carried here (sessionState.lastNotFound), "show me alternatives / something similar" goes
        // to the alternatives intent with those originals — anchored to their price and region.
        // Real complaint (DC, Sep 27): the LLM sent "yes show some altenatives" to recommendation
        // with occasion "Sonoma California Chardonnay premium" and no price; it led with La Crema
        // $21 for a ~$85 Paul Hobbs single-vineyard while Far Niente / Flowers were in stock.
        {
          const nf = sessionState && sessionState.lastNotFound;
          const normNF = x => String(x || '').toLowerCase().replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l)\b.*$/i, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
          const fresh = nf && Array.isArray(nf.items) && nf.items.length && (Date.now() - (nf.at || 0)) < 60 * 60 * 1000;
          // "use another pinot noir" while "La Crema Pinot Noir" is pending as not carried: alternatives for THAT item
          // (same varietal, anchored to its price), not a plain search. Real bug (Sep 30, DC): product_query "Pinot Noir
          // 750 mL" led with Goldeneye at $73.49 for a ~$25 La Crema.
          {
            const pendAll = [].concat((sessionState && sessionState.pendingSubstitutes) || [], fresh ? nf.items.map(x => x.name) : []);
            const qs = Array.isArray(saInput.queries) ? saInput.queries : [];
            if (['product_query', 'recommendation'].includes(saInput.intent) && pendAll.length && qs.length <= 1 && (await MF.flag('another product for a pending one', customerMessage, x => x.alternatives || x.replace_with_other || x.item_changes, () => /\b(another|other|different|use|swap|replace|instead)\b/i.test(String(customerMessage || ''))))) {
              const { varietalOf: vOf } = (() => { try { return require('/home/ubuntu/store-agent/alternatives.js'); } catch (e) { return { varietalOf: () => '' }; } })();
              const qv = vOf((qs[0] && (qs[0].name || qs[0].term)) || saInput.occasion || '') || vOf(customerMessage);
              const hit = qv ? [...new Set(pendAll)].filter(pn => vOf(pn) === qv) : [];
              if (hit.length === 1) {
                console.log('[ShoppingAgent] ALTERNATIVES ROUTING: ' + saInput.intent + ' for ' + qv + ' -> alternatives for the not-carried ' + JSON.stringify(hit[0]));
                ['queries', 'occasion', 'category', 'budget_per_bottle', 'min_price', 'max_price'].forEach(k => delete saInput[k]);
                saInput.intent = 'alternatives';
                saInput.originals = [{ name: hit[0], category: /^(bourbon|rye|scotch|tequila|mezcal|vodka|gin|rum|cognac|brandy)$/.test(qv) ? 'spirits' : 'wine' }];
              }
            }
          }
          const ALT_RE = /\balt\w{0,3}nativ|\bsimilar\b|\bsubstitut|\bcomparable\b|\bequivalent|\bsomething (?:else )?like\b|\bclose to\b|\binstead\b|\blike (?:those|these|them|that|it)\b|\bnot even close\b|\bcloser\b/i;
          const altAsk = fresh ? await MF.flag('alternatives ask', customerMessage, 'alternatives', () => ALT_RE.test(String(customerMessage || ''))) : false;   // the model reads it (rule 11)
          // A reprice of wines already in the basket ("find alternative wines around $20") is not an
          // alternatives search: those products ARE carried. Real bug (smoke, Sep 27): the LLM sent the
          // 3 basket wines to alternatives; Domaines Ott had no market price and got Dom Perignon Rosé
          // at $659. Every original in the basket -> a varietal product_query in the stated price range.
          let basketNow = [];
          try { basketNow = JSON.parse(currentLineItems || '[]') || []; } catch (e) {}
          const inBasket = o => basketNow.find(li => { const a = String(li.name || '').toLowerCase(), b = String((o && o.name) || '').toLowerCase().replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l)\b.*$/i, '').trim(); return b.length > 3 && (a.includes(b) || b.includes(a.replace(/\s*[-—]?\s*\d+(\.\d+)?\s*(ml|l)\b.*$/i, '').trim())); });
          // "show cheaper tequila" with a tequila in the basket (Dec 3, DC on Slack, Miami 33136: Don Julio $56.99 in the cart; the
          // model searched "Tequila Blanco" under a $40 it invented, then "Tequila" was routed to a recommendation that searched the
          // word "spirits" (0 rows), then alternatives became that same recommendation — "not finding other tequila options",
          // while Teremana Blanco $43.99 was on the shelf and found by name minutes later). In code: the basket line of that type
          // -> a product_query for the type under THAT line's price.
          if (basketNow.length && ['product_query', 'recommendation', 'alternatives'].includes(saInput.intent) && (await MF.flag('cheaper ask', customerMessage, x => !!x.cheaper, () => /\b(?:cheaper|cheapest|less expensive|more affordable|lower[- ]?pric\w*|less pricey|inexpensive|lower cost|budget(?:-| )friendly|value)\b/i.test(String(customerMessage || ''))))) {
            const { spiritType: stC } = require('./spirit-type.js');
            const { varietalOf: vC } = (() => { try { return require('/home/ubuntu/store-agent/alternatives.js'); } catch (e) { return { varietalOf: () => '' }; } })();
            const typeOfC = t => stC(String(t || '')) || vC(String(t || '')) || '';
            const asked = [].concat((saInput.queries || []).map(q => q && (q.name || q.term || q.label)), saInput.category, saInput.occasion, (saInput.originals || []).map(o => o && o.name), customerMessage).map(typeOfC).filter(Boolean);
            const tC = asked[0] || '';
            const lines = tC ? basketNow.filter(li => typeOfC(li.name) === tC && parseFloat(li.price) > 0) : [];
            if (lines.length) {
              const ref = lines.reduce((a, li) => (parseFloat(li.price) < parseFloat(a.price) ? li : a));
              const isSpirit = !!stC(ref.name);
              ['occasion', 'originals', 'budget_per_bottle', 'min_price'].forEach(k => delete saInput[k]);
              saInput.intent = 'product_query';
              saInput.queries = [{ name: tC, producer: '', cheapest: true, category: isSpirit ? 'spirits' : 'wine', limit: 6 }];
              saInput.max_price = Math.round((parseFloat(ref.price) - 0.01) * 100) / 100;
              saInput._cheaperThan = ref.name;
              console.log('[cheaper] "' + String(customerMessage).slice(0, 60) + '" -> ' + tC + ' under the basket\'s ' + ref.name + ' ($' + Number(ref.price).toFixed(2) + ') — product_query, max $' + saInput.max_price);
            } else if (tC) console.log('[cheaper] no basket line of type ' + tC + ' — the model\'s search kept');
          }
          // "replace the Bacardi with a higher end whiskey" (Sep 29 DC session; Dec 5 full suite: the search came back up to $224
          // High West Midwinter Night's Dram). The model reads the step-up and the basket line it is from (fact reader upgrade);
          // the code sets the band from THAT line's price: above it, up to about 4x (at least $60). Mirror of [cheaper].
          if (basketNow.length && ['product_query', 'recommendation'].includes(saInput.intent)) {
            const fU = (await MF.factsOf(customerMessage)) || {}, up = fU.upgrade;
            if (up && typeof up === 'object') {
              const fromW = String(up.from || '').toLowerCase().split(/\s+/).filter(w => w.length > 2);
              const ref = fromW.length ? basketNow.find(li => parseFloat(li.price) > 0 && fromW.every(w => String(li.name || '').toLowerCase().includes(w))) : null;
              if (ref) {
                const p0 = parseFloat(ref.price);
                saInput.min_price = Math.round(p0 * 1.25 * 100) / 100;
                saInput.max_price = Math.max(60, Math.round(p0 * 4));
                (saInput.queries || []).forEach(q => { if (q) { q.min_price = saInput.min_price; q.max_price = saInput.max_price; } });
                console.log('[upgrade] "' + String(customerMessage).slice(0, 60) + '" -> ' + (up.kind || 'the kind asked') + ' above the basket\'s ' + ref.name + ' ($' + p0.toFixed(2) + '): $' + saInput.min_price + '-$' + saInput.max_price);
              } else console.log('[upgrade] the model read a step-up from ' + JSON.stringify(up.from || '') + ' — no basket line by that name, the search kept');
            }
          }
          // ...but never when the customer wants the line REPLACED by something else, nor for a product with no varietal to search
          // (Dec 3, DC's email: "Switch the bud light 6 pack to something else" -> product_query "Bud Light 6 x 12 OZ Bottles" ->
          // only Bud Light Lime offered, "the closest available alternative at this store").
          const wantsOther = await MF.flag('replace with something else', customerMessage, 'replace_with_other', () => /\b(?:something|anything)\s+else\b|\b(?:an)?other\s+(?:one|brand|beer|wine|option|type|kind|style)\b|\bdifferent\b|\b(?:switch|swap|replace|change)\b[^.?!\n]{0,60}\b(?:to|for|with)\b/i.test(String(customerMessage || '')));
          const noVarietal = Array.isArray(saInput.originals) && saInput.originals.some(o => { try { return !require('/home/ubuntu/store-agent/alternatives.js').varietalOf(o.name); } catch (e) { return false; } });
          if (saInput.intent === 'alternatives' && Array.isArray(saInput.originals) && saInput.originals.length && (wantsOther || noVarietal)) console.log('[ShoppingAgent] alternatives kept (not a reprice): ' + (wantsOther ? 'the customer wants the line replaced' : 'no varietal to search') + ' — ' + saInput.originals.map(o => o.name).join(', ')),
            saInput.originals = saInput.originals.map(o => { const li = inBasket(o); return li ? Object.assign({}, o, { basket_price: parseFloat(li.price) || 0, exclude: [].concat(o.exclude || [], [li.name]) }) : o; });
          else if (saInput.intent === 'alternatives' && Array.isArray(saInput.originals) && saInput.originals.length && basketNow.length && saInput.originals.every(inBasket) && !(fresh && saInput.originals.some(o => nf.items.some(x => x.name === o.name)))) {
            const { varietalOf } = (() => { try { return require('/home/ubuntu/store-agent/alternatives.js'); } catch (e) { return { varietalOf: () => '' }; } })();
            const m = String(customerMessage || '').match(/\$\s*(\d+(?:\.\d+)?)/);
            const target = m ? parseFloat(m[1]) : 0;
            saInput.queries = saInput.originals.map(o => ({ name: varietalOf(o.name) || o.name, category: o.category || 'wine', limit: 3 }));
            if (target && !saInput.min_price && !saInput.max_price) { saInput.min_price = Math.round(target * 0.75); saInput.max_price = Math.round(target * 1.25); }
            console.log('[ShoppingAgent] alternatives -> product_query: every original is in the basket (a reprice) — queries ' + saInput.queries.map(q => q.name).join(', ') + (target ? ' $' + saInput.min_price + '-' + saInput.max_price : ''));
            saInput.intent = 'product_query'; delete saInput.originals;
          } else if (saInput.intent === 'alternatives' && Array.isArray(saInput.originals)) {
            // Carry the basket price as a fallback anchor when the web has no market price.
            saInput.originals = saInput.originals.map(o => { const li = inBasket(o); return li ? Object.assign({}, o, { basket_price: parseFloat(li.price) || 0 }) : o; });
          }
          if (saInput.intent === 'alternatives' && !(Array.isArray(saInput.originals) && saInput.originals.length) && fresh) {
            saInput.originals = nf.items;
            console.log('[ShoppingAgent] alternatives: originals filled from the last not-found search: ' + nf.items.map(x => x.name).join(' | '));
          } else if (fresh && saInput.intent === 'product_query' && altAsk && (saInput.queries || []).some(q => !nf.items.some(x => normNF(x.name).includes(normNF(q.name || q.term || '').split(' ').slice(0, 2).join(' '))))) {
            // A search naming OTHER products is not a request for alternatives to the not-found ones.
            // Real bug (Sep 29, Slack): "Instead of Bacardi ..." + a not-found "high end whiskey"
            // rerouted Rachel's Macallan / Johnnie Walker / Woodford searches to alternatives for
            // "high end whiskey" (0 picks, 4 times) and she told DC search was broken.
            console.log('[ShoppingAgent] ALTERNATIVES ROUTING skipped — product_query names other products: ' + saInput.queries.map(q => q.name || q.term).join(' | '));
          } else if (fresh && ['product_query', 'recommendation'].includes(saInput.intent) && altAsk) {
            console.log('[ShoppingAgent] ALTERNATIVES ROUTING: ' + saInput.intent + ' -> alternatives for ' + nf.items.map(x => x.name).join(' | '));
            ['queries', 'occasion', 'category', 'budget_per_bottle', 'min_price', 'max_price'].forEach(k => delete saInput[k]);
            saInput.intent = 'alternatives';
            saInput.originals = nf.items;
          }
        }
        // RECOMMENDATION ROUTING (deterministic). The LLM routed "recommend a white wine"
        // to product_query, so only the customer's price tier was applied — their actual
        // top_products (the history that surfaces "Kendall Jackson", which they've bought
        // repeatedly) were never consulted. If the customer is asking for a suggestion,
        // force the recommendation intent and carry the category over.
        // A query the model named "term" / "label" instead of "name" (Nov 18 plain replay: {"label":"Gin 750 mL","term":"Gin
        // 750 mL"}) read as an empty query: routed to a generic recommendation, never to alternatives for the basket line.
        if (saInput.intent === 'product_query' && Array.isArray(saInput.queries)) {
          for (const q of saInput.queries) if (q && !q.name && (q.term || q.label)) { q.name = q.term || q.label; console.log('[product_query] query name taken from ' + (q.term ? 'term' : 'label') + ': ' + JSON.stringify(q.name)); }
        }
        if (saInput.intent === 'product_query') {
          const m = String(customerMessage || '').toLowerCase();
          const wantsRec = await MF.flag('recommendation ask', customerMessage, 'recommendation', () => /\b(recommend|recommendation|suggest|suggestion|what(?:'s| is) good|what do you (?:recommend|suggest|think)|pick (?:something|one|a)|any (?:good|nice)|your (?:pick|favorite)|something (?:nice|good))\b/.test(m));
          // Classifier label first ('show me a nice white wine' is a recommend ask with no
          // keyword); the regex remains the fallback when the classifier didn't run.
          const clsRec = eventParams && eventParams.classified_intent === 'recommend';
          // Only a GENERIC ask ("recommend a white wine") becomes a recommendation. Several
          // queries, or a query naming a varietal/brand, stay product_query. Real bug
          // (reprice-multipick, Sep 27): "find alternative wines around $20" sent Sauvignon Blanc,
          // Pinot Noir and Rosé queries with a $15-25 range; routing kept only "Sauvignon Blanc"
          // as a loose occasion and returned one generic wine list, so Rachel told the customer
          // no Sauvignon Blanc or rosé existed near $20 — the store has dozens.
          const qs = Array.isArray(saInput.queries) ? saInput.queries : [];
          const GENERIC_Q = /^\s*(?:(?:a|an|some|nice|good)\s+)*(?:(?:red|white|ros[eé]|sparkling|dry|sweet)\s+)?(?:wine|wines|beer|beers|spirits?|liquor|vodka|gin|rum|tequila|whiske?y|bourbon|scotch|seltzer|hard seltzer|champagne|prosecco|lager|ipa)\s*$/i;
          const specific = qs.length > 1 || qs.some(q => q && q.name && !GENERIC_Q.test(String(q.name)));
          // A price limit on the search (the model's max_price / min_price) keeps it a product_query: the recommendation
          // path searched bare "wine" from the customer's history price tier and dropped both the limit and the colour.
          // Dec 9 (DC on Slack, 32246): "need white wines less than $15" -> recommendation -> 8 reds / port / plum wine
          // at $13-$95, "couldn't find"; "search again" (product_query, $15 cap) listed 20+ whites at $7-$15.
          const priced = qs.some(q => q && (parseFloat(q.max_price) > 0 || parseFloat(q.min_price) > 0)) || parseFloat(saInput.max_price) > 0 || parseFloat(saInput.min_price) > 0;
          if ((clsRec || wantsRec) && specific) console.log('[ShoppingAgent] RECOMMENDATION ROUTING skipped — specific product_query kept (' + qs.map(q => q && q.name).join(', ') + ')');
          if ((clsRec || wantsRec) && !specific && saInput._cheaperThan) console.log('[ShoppingAgent] RECOMMENDATION ROUTING skipped — a cheaper search under the basket line ' + saInput._cheaperThan);
          if ((clsRec || wantsRec) && !specific && !saInput._cheaperThan && priced) console.log('[ShoppingAgent] RECOMMENDATION ROUTING skipped — the search carries a price limit (' + qs.map(q => q && (q.name + ' $' + (q.min_price || saInput.min_price || 0) + '-' + (q.max_price || saInput.max_price || ''))).join(', ') + ')');
          if ((clsRec || wantsRec) && !specific && !saInput._cheaperThan && !priced) {
            const q = qs[0] || {};
            const rCat = q.category ? null : await MF.factsOf(customerMessage);   // the kind asked for: the model's drink_types (rule 11)
            const dCat = rCat ? (rCat.drink_types || []) : null;
            const cat = q.category || (dCat ? (dCat.includes('wine') ? 'wine' : dCat.some(t => t === 'spirits' || t === 'cocktails') ? 'spirits' : dCat.some(t => t === 'beer' || t === 'seltzer') ? 'beer' : '')
              : (/\bwine\b/.test(m) ? 'wine' : /\b(vodka|gin|rum|tequila|whisk|bourbon|scotch|spirit)/.test(m) ? 'spirits' : /\b(beer|lager|ipa|seltzer)\b/.test(m) ? 'beer' : ''));
            const occ = q.name || '';
            console.log('[ShoppingAgent] RECOMMENDATION ROUTING: product_query ->', 'recommendation', '| category:', cat, '| occasion:', occ);
            saInput.intent = 'recommendation';
            if (cat) saInput.category = cat;
            if (occ) saInput.occasion = occ;
            delete saInput.queries;
          }
        }
        // The wine KIND for a recommendation comes from the model's reading of the message (fact reader: drink_types +
        // no_wine_types — "white wines" leaves out red / rose / sparkling), never from wording (rule 11). The shopping-agent
        // searches that kind and keeps only it (Dec 9, DC on Slack: a "white wine" recommendation came back reds and port).
        if (saInput.intent === 'recommendation' && !saInput.wine_kind) {
          const fW = await MF.factsOf(customerMessage).catch(() => null);
          const outW = (fW && fW.no_wine_types) || [];
          if (fW && outW.length && (!(fW.drink_types || []).length || fW.drink_types.includes('wine'))) {   // wine kinds left out = a wine ask
            const leftW = ['red', 'white', 'rose'].filter(k => !outW.includes(k));
            if (leftW.length === 1) { saInput.wine_kind = leftW[0]; console.log('[recommendation] wine kind ' + leftW[0] + ' — the model left out ' + outW.join(', ')); }
            else console.log('[recommendation] no single wine kind — the model left out ' + outW.join(', '));
          }
        }
        // Beer STYLES the customer named ("lagers/pilsners, IPAs, wheat beers or Kölsches, and a stout or porter"): a beer
        // recommendation with no occasion/query gets the customer's words, so the shopping-agent searches each style; a
        // product_query of only beer-style phrases becomes that recommendation (Nov 27 nightly, slack-bellevue: the model sent
        // {category:"beer"} alone, then product_query "wheat beer kolsch" found nothing and the customer heard "no Kölsch").
        try {
          const BSr = require('./beer-styles.js');
          const stylesR = (await MF.beerStylesRec(customerMessage)).filter(x => x.key !== 'na');
          if (stylesR.length && saInput.intent === 'recommendation' && !saInput.occasion && !saInput.query && (!saInput.category || /beer/i.test(saInput.category))) {
            saInput.query = String(customerMessage || '').slice(0, 400); saInput.category = 'beer';
            console.log('[recommendation] beer styles from the customer\'s words: ' + stylesR.map(x => x.label).join(', '));
          } else if (stylesR.length && saInput.intent === 'product_query' && Array.isArray(saInput.queries) && saInput.queries.length
              && saInput.queries.every(q => q && q.name && BSr.stylesIn(q.name).length && !/\b(?:[A-Z][a-z]+'s|brewing|brewery|co\.)\b/.test(String(q.name)) && String(q.name).replace(/\b(?:beers?|ales?|and|or|\/|,)\b/gi, ' ').split(/\s+/).filter(Boolean).length <= 4)) {
            console.log('[recommendation] product_query of beer styles only -> recommendation: ' + saInput.queries.map(q => q.name).join(' | '));
            saInput.intent = 'recommendation'; saInput.category = 'beer'; saInput.query = saInput.queries.map(q => q.name).join(', '); delete saInput.queries;
          }
        } catch (e) { console.log('[recommendation] beer-style routing failed: ' + e.message); }
        // The customer's per-bottle price (bottle-price.js, server.js state.bottlePrice): every build picks generic lines
        // inside it and every wine search stays under it (Nov 13, DC's Eterra emails: "$15 a bottle" got $37 and $71 wines).
        if (sessionState && sessionState.bottlePrice && sessionState.bottlePrice.max) {
          const bp = sessionState.bottlePrice, k = bp.category === 'spirits' ? 'spirit' : 'wine';
          if ((saInput.intent === 'custom_list' || saInput.intent === 'menu_build') && !saInput[k + '_max_price']) {
            saInput[k + '_max_price'] = bp.max; if (bp.min) saInput[k + '_min_price'] = bp.min;
            console.log('[bottle-price] ' + saInput.intent + ' gets ' + k + ' $' + (bp.min || 0) + '-$' + bp.max + ' a bottle (customer: ' + JSON.stringify(bp.said) + ')');
          }
          if (saInput.intent === 'product_query' && Array.isArray(saInput.queries)) {
            const isK = q => k === 'wine' ? !/\b(?:beer|lager|ipa|ale|seltzer|cider|vodka|tequila|whiske?y|bourbon|rum|gin|mixer|soda|water|juice)\b/i.test(String(q.name || q.term || q.label || '') + ' ' + String(q.category || ''))
              : /\b(?:spirits?|liquor|vodka|tequila|whiske?y|bourbon|rum|gin|scotch|mezcal)\b/i.test(String(q.name || q.term || q.label || '') + ' ' + String(q.category || ''));
            let n = 0;
            for (const q of saInput.queries) if (isK(q) && !(q.max_price && q.max_price <= bp.max) && !(saInput.max_price && saInput.max_price <= bp.max)) { q.max_price = bp.max; n++; }
            if (n) console.log('[bottle-price] product_query: ' + n + ' ' + k + ' search(es) capped at $' + bp.max + ' a bottle');
          }
        }
        // EDIT-ONLY TURN (server.js editTurnOnly; Dec 11): a rebuild never stands in for the edits the customer asked for.
        if ((saInput.intent === 'custom_list' || saInput.intent === 'menu_build') && sessionState && sessionState.editTurnOnly && !saInput._paramChange) {
          let bE = []; try { bE = JSON.parse(currentLineItems || '[]') || []; } catch (e) {}
          if (bE.length) {
            console.log('[edit-turn] REFUSED ' + saInput.intent + ' — the model read basket edits only; ' + bE.length + ' line(s) kept (no rebuild)');
            return { success: false, error: 'NOT rebuilt: the customer asked only to change lines of the current basket. Make each change with confirm_substitute (original_item = the basket line, replacement_name = the product they named), remove / quantity changes for the others; every other line stays exactly as it is.' };
          }
        }
        // The fees the customer set ("service 8%, delivery free") size the product budget (budget-fees.js, Dec 11).
        if (saInput.intent === 'custom_list' || saInput.intent === 'menu_build') {
          delete saInput.fees;
          if (sessionState && sessionState.proposalOpts && Object.keys(sessionState.proposalOpts).length) saInput.fees = sessionState.proposalOpts;
          const cnF = sessionState && (sessionState.savedClientName || (sessionState.orderData && sessionState.orderData.company_name));
          if (cnF && require('./client-fee-rules.js').ruleFor(cnF)) saInput.fees = Object.assign({}, saInput.fees || {}, { client_name: cnF });   // client-fee-rules.js
        }
        // PARAM-CHANGE OVERRIDE: when the customer's message only changes ONE parameter
        // (budget / guests / hours), rebuild from the persisted eventParams VERBATIM and
        // apply just that change. The LLM only relays the new value. Real bug: on
        // "the budget is now 2500" the LLM chose intent=menu_build (discarding the
        // customer's whole custom cocktail package) and INVENTED guests=50 — a 5-spirit
        // bar for 50 people replaced a 150-guest Margarita/Old Fashioned package. A
        // fill-only override can't catch a wrong-but-present value; this one can.
        if ((saInput.intent === 'custom_list' || saInput.intent === 'menu_build') && eventParams && eventParams.named_products) {
          const m = String(customerMessage || '').toLowerCase();
          const numIn = (re) => { const x = m.match(re); return x ? parseFloat(String(x[1]).replace(/,/g, '')) : null; };
          // the model reads the changed budget / guests / hours (rule 11); the number patterns only with no reading
          const pcM = await MF.paramChange(customerMessage, () => { let b = numIn(/budget[^0-9$]*\$?\s*([\d,]+(?:\.\d+)?)\s*k?/i); if (b && /\d\s*k\b/i.test(m)) b = b * 1000;
            return { budget: b, guests: numIn(/(\d+)\s*(?:people|guests|ppl|attendees|heads?)\b/i), hours: numIn(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i) }; });
          let newBudget = pcM.budget;
          const newGuests = pcM.guests;
          // "the budget is 6 per person" = $6 x guests, never a $6 total (per-person-budget.js; Nov 20, DC on Slack).
          const ppB = await MF.perPerson(customerMessage);
          const gPP = newGuests || eventParams.guests || saInput.guests;
          if (ppB && gPP && (newBudget === ppB || newBudget == null)) { newBudget = Math.round(ppB * gPP); console.log('[per-person-budget] override: $' + ppB + ' per person x ' + gPP + ' guests = $' + newBudget + ' budget'); }
          const newHours  = pcM.hours;
          const mentionsItems = await MF.flag('also changes products', customerMessage, x => x.item_changes || (x.adds || []).length > 0, () => /\b(add|remove|swap|replace|instead|also|plus|drop|without)\b/i.test(m));
          const changes = [newBudget, newGuests, newHours].filter(v => v !== null).length;
          if (changes >= 1 && !mentionsItems) {
            try {
              saInput.intent = eventParams.intent || 'custom_list';
              saInput.named_products = JSON.parse(eventParams.named_products);
              saInput.guests = newGuests || eventParams.guests || saInput.guests;
              saInput.hours = newHours || eventParams.hours || saInput.hours;
              if (eventParams.drinks_per_person && !newHours && !(ppB && Number(eventParams.drinks_per_person) === ppB)) saInput.drinks_per_person = eventParams.drinks_per_person;
              else if (ppB && Number(eventParams.drinks_per_person) === ppB) { delete saInput.drinks_per_person; console.log('[per-person-budget] override: the earlier ' + ppB + ' "drinks per person" was this per-person budget — not carried'); }
              saInput.budget = newBudget || eventParams.budget || saInput.budget;
              if (eventParams.categories && !saInput.categories) saInput.categories = eventParams.categories;
              // Tag which fields the CUSTOMER changed, so the capture only updates those.
              saInput._paramChange = { budget: newBudget, guests: newGuests, hours: newHours };
              console.log('[ShoppingAgent] PARAM-CHANGE OVERRIDE: rebuilt call from persisted eventParams; changes ->', JSON.stringify({ budget: newBudget, guests: newGuests, hours: newHours }), '| intent:', saInput.intent, '| guests:', saInput.guests, '| hours:', saInput.hours, '| budget:', saInput.budget);
            } catch (e) { console.log('[ShoppingAgent] PARAM-CHANGE OVERRIDE failed:', e.message); }
          }
        }
        // A per-person BUDGET the model read as drinks per person, or left out ("100, 3 hours, 6 per person" answering
        // guests / hours / total budget — Nov 20, DC on Slack: built 6 drinks a person, no budget, $1,756 for 100 guests).
        if ((saInput.intent === 'custom_list' || saInput.intent === 'menu_build') && !saInput._paramChange) {
          const ppB2 = await MF.perPerson(customerMessage);
          const g2 = Number(saInput.guests) || (eventParams && Number(eventParams.guests)) || 0;
          if (ppB2 && g2) {
            const tot = Math.round(ppB2 * g2);
            if (Number(saInput.drinks_per_person) === ppB2) { delete saInput.drinks_per_person; console.log('[per-person-budget] ' + ppB2 + ' per person is the budget, not drinks per person — drinks_per_person removed'); }
            if (Number(saInput.budget) !== tot) { console.log('[per-person-budget] $' + ppB2 + ' per person x ' + g2 + ' guests = $' + tot + ' budget (model sent ' + (saInput.budget || 'none') + ')'); saInput.budget = tot; }
          }
        }
        if ((saInput.intent === 'custom_list' || saInput.intent === 'menu_build') && eventParams) {
          const filled = [];
          if (!saInput.guests && eventParams.guests) { saInput.guests = eventParams.guests; filled.push('guests=' + eventParams.guests); }
          // The customer's answer to "what will your guests drink most?" (server.js) — applied in
          // code on every menu_build for this event, rebuilds included; the LLM never sets it.
          // menu_build, and custom_list for EVENTS (guests set) — cocktail events are built as custom_list.
          if ((saInput.intent === 'menu_build' || (saInput.intent === 'custom_list' && saInput.guests)) && eventParams.serving_mix && !saInput.serving_mix) { saInput.serving_mix = eventParams.serving_mix; filled.push('serving_mix=' + eventParams.serving_mix); }
          // The mix is applied inside the standard package builder. An LLM-set category_splits
          // would switch to SPLIT mode instead (real: spirits dropped, far too few bottles).
          if (saInput.intent === 'menu_build' && saInput.serving_mix && saInput.category_splits) { console.log('[ShoppingAgent] dropped LLM category_splits ' + saInput.category_splits + ' — the customer\'s serving mix is applied instead'); delete saInput.category_splits; }
          if (!saInput.hours && !saInput.drinks_per_person) {
            if (eventParams.hours) { saInput.hours = eventParams.hours; filled.push('hours=' + eventParams.hours); }
            else if (eventParams.drinks_per_person) { saInput.drinks_per_person = eventParams.drinks_per_person; filled.push('dpp=' + eventParams.drinks_per_person); }
          }
          if (!saInput.budget && eventParams.budget) { saInput.budget = eventParams.budget; filled.push('budget=' + eventParams.budget); }
          // Restore whole categories the LLM dropped (e.g. the beer vanished from the
          // rebuild). Only adds items whose category is entirely absent from the new list.
          if (saInput.intent === 'custom_list' && Array.isArray(saInput.named_products) && eventParams.named_products) {
            try {
              const prev = JSON.parse(eventParams.named_products) || [];
              const haveCats = new Set(saInput.named_products.map(n => String(n.category || '').toLowerCase()));
              let mixR = {}; try { mixR = JSON.parse(eventParams.serving_mix || '{}') || {}; } catch (e) {}
              for (const pn of prev) {
                const cat = String(pn.category || '').toLowerCase();
                if (cat && mixR[cat] === 0) continue;   // the customer left that category out ("just beer + wine")
                if (cat && !haveCats.has(cat)) { saInput.named_products.push(pn); filled.push('restored ' + cat + ':' + pn.name); }
              }
            } catch (e) {}
          }
          if (filled.length) console.log('[ShoppingAgent] filled missing params from persisted eventParams:', filled.join(', '));
        }
        // "3 reds and 3 whites, all unique bottles" (Dec 10, DC on Slack: built 3x one Caymus + 3x one Gavi). The model reads the
        // wish (fact reader distinct_bottles); the code splits each counted KIND line ("red wine" x3) into one line per bottle —
        // buildPackage's DUPLICATE check then gives every line a different product. A named product line is never split.
        if (saInput.intent === 'custom_list' && Array.isArray(saInput.named_products) && saInput.named_products.some(np => np && +np.qty > 1)) {
          const distinct = await MF.flag('distinct bottles', customerMessage, 'distinct_bottles', () => false);
          if (distinct) {
            const KIND = /^\s*(?:(?:red|white|ros[eé]|sparkling|dry)\s+)?wines?\s*$|^\s*(?:vodka|gin|rum|tequila|bourbon|whiske?y|scotch|mezcal|brandy|cognac)\s*$/i;   // catalog kind names (functions.js GENERIC_LINE), not wording
            const out = [], split = [];
            for (const np of saInput.named_products) {
              const q = parseInt(np && np.qty, 10) || 1;
              if (q > 1 && q <= 24 && KIND.test(String(np.name || ''))) { for (let i = 0; i < q; i++) out.push(Object.assign({}, np, { qty: 1 })); split.push(np.name + ' x' + q); }
              else out.push(np);
            }
            if (split.length) { saInput.named_products = out; console.log('[distinct] the customer wants every bottle different — split into one line per bottle: ' + split.join(', ')); }
            else console.log('[distinct] the customer wants every bottle different — no counted kind line to split (named products kept)');
          }
        }
        // GENERIC EVENT LIST -> menu_build (rule 6; Nov 9, staging replay of DC's Claude Code brief "Open bar with mixed drinks
        // (spirits + mixers), beer, and wine for 15 people ... use Mi Campo for any tequila"): the LLM sometimes sent a
        // custom_list of category words ("Vodka", "Gin", "Rum", "Red Wine") plus cocktail ingredients nobody asked for
        // (Triple Sec, bitters) instead of the event package. A list made only of category words, with no spirit types /
        // cocktails the customer named, is the standard package: menu_build, with the brand lines (Mi Campo) kept.
        if (saInput.intent === 'custom_list' && saInput.guests && Array.isArray(saInput.named_products) && saInput.named_products.length) {
          try {
            const said = (String(customerSaid || '') + '\n' + String(customerMessage || '') + '\n' + String((sessionState && sessionState.originalRequest) || '') + '\n' + String((eventParams && eventParams.serving_mix_text) || '')).toLowerCase();
            const core = n => String(n || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\(.*?\)/g, ' ').replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|oz|cl|liters?)\b/g, ' ').replace(/[-–—,]/g, ' ').replace(/\s+/g, ' ').trim();
            const GENERIC = /^(?:(?:a|an|some|assorted|house|premium|mixing|classic)\s+)?(?:mi campo\s+)?(?:tequila|vodka|gin|rum|bourbon|whiske?y|scotch|rye|mezcal|red(?: wine)?|white(?: wine)?|wine|beer|lager|ipa|sparkling(?: wine)?|champagne|prosecco|rose(?: wine)?|hard seltzer|seltzer)(?:\s+(?:blanco|silver|reposado|white|light|dark|london dry|tequila|blanco tequila|bottles?|cases?|case))*$/;
            const MOD = /^(?:triple sec|cointreau|orange liqueur|(?:angostura\s+)?(?:\w+\s+)?bitters|lime juice|lemon juice|simple syrup|ginger beer|tonic(?: water)?|club soda|soda water|cranberry juice|orange juice|(?:sweet|dry)\s+vermouth|margarita mix|sour mix|limes?|lemons?)$/;
            const names = saInput.named_products.map(np => core(np && np.name));
            const invented = names.filter(c => MOD.test(c) && said.indexOf(c.split(' ')[0]) < 0);
            const allGeneric = names.every(c => GENERIC.test(c) || invented.indexOf(c) >= 0);
            const EPg = require('./event-prefs.js'), SMg = require('./serving-mix.js');
            const ownSpirits = await MF.spiritTypes(said), cocktailNamed = await MF.cocktailNamed(said);   // the model reads them (rule 11)
            const listLines = String((sessionState && sessionState.originalRequest) || '').split('\n').filter(l => /^\s*[-•*]?\s*\d+\s*(?:x|×)\s*\S/i.test(l)).length;
            // The customer's own spirit types ("bourbon, vodka, gin, tequila, rum") are no reason to skip the package: menu_build
            // takes them as spirit_types below (never trimmed). Nov 10 (DC on Claude Code): that brief went out as a plain
            // custom_list -> "Here's your list:" with only a Spirits heading, no estimate and a dangling "Which one would you like?".
            if (allGeneric && !cocktailNamed && !listLines) {
              const cats = [...new Set(saInput.named_products.map(np => String(np.category || '').toLowerCase()).filter(c => ['wine', 'beer', 'spirits'].includes(c)))];
              const brands = saInput.named_products.filter(np => /\bmi campo\b/i.test(np.name || ''));
              console.log('[event-reroute] custom_list of category words ' + JSON.stringify(names) + (invented.length ? ' (cocktail ingredients the customer never named: ' + invented.join(', ') + ')' : '') + ' -> menu_build, categories ' + cats.join(', '));
              saInput.intent = 'menu_build';
              if (cats.length) saInput.categories = cats;
              if (brands.length) saInput.named_products = brands; else delete saInput.named_products;
              if (ownSpirits) console.log('[event-reroute] the customer\'s spirits ' + JSON.stringify(ownSpirits) + ' go to menu_build as spirit_types');
            } else console.log('[event-reroute] custom_list kept (' + [!allGeneric ? 'named products: ' + JSON.stringify(names.filter(c => !GENERIC.test(c) && invented.indexOf(c) < 0).slice(0, 4)) : '', cocktailNamed ? 'cocktails named' : '', listLines ? listLines + ' counted list line(s)' : ''].filter(Boolean).join('; ') + ')');
          } catch (e) { console.log('[event-reroute] error: ' + e.message); }
        }
        // MIXERS + MIXED DRINKS (mixers.js, DC Oct 7) for Slack / email / WhatsApp event builds — read in code from what the
        // customer said ("mixed with coke and oj"): menu_build adds those mixers and keeps the spirits at mixing quality. The
        // connector does the same in rachel-mcp.js. Never from the LLM's own wording.
        // "only suggest 750 mL or above for wines" on a product LIST too (Nov 25, DC on Slack: the list kept 100 x Kim Crawford 375 mL)
        if (saInput.intent === 'custom_list' || saInput.intent === 'alternatives' || saInput.intent === 'product_query') {
          try {
            const saidL = String(customerSaid || '') + '\n' + String(customerMessage || '');
            const mbL = (await MF.minBottleMl(saidL)) || (sessionState && sessionState.minBottleMl) || 0;
            if (mbL) { saInput.min_bottle_ml = mbL; if (sessionState && !sessionState.minBottleMl) sessionState.minBottleMl = mbL; console.log('[bottle-size] ' + saInput.intent + ': wine / spirit bottles of ' + mbL + ' mL or larger (the customer asked)'); }
          } catch (e) { console.log('[bottle-size] error: ' + e.message); }
        }
        // the customer's drink rate = drinks per person for the whole event (drink-rate.js, Nov 25 DC: "its the total drinks.. not by hour")
        if ((saInput.intent === 'menu_build' || (saInput.intent === 'custom_list' && saInput.guests)) && sessionState && sessionState.drinkRate && !(+saInput.drinks_per_person > 0)) {
          saInput.drinks_per_person = sessionState.drinkRate.dpp; console.log('[drink-rate] ' + saInput.intent + ': drinks_per_person ' + saInput.drinks_per_person + ' (the customer\'s rate for the whole event)');
        }
        if (saInput.intent === 'menu_build') {
          try {
            const MX = require('./mixers.js');
            const said = String(customerSaid || '') + '\n' + String(customerMessage || '') + '\n' + String((sessionState && sessionState.originalRequest) || '') + '\n' + String((eventParams && eventParams.serving_mix_text) || '');   // the serving-mix answer is handled in code (server.js), not in the LLM's history
            const mxF = await MF.mixersFor(said), mx = mxF.keys;   // the model reads the mixers (rule 11)
            saInput.mixers = mx; saInput.mixed_drinks = await MF.mixedDrinks(said);
            if (mxF.defaulted) { saInput.mixers_default = true; console.log('[mixers] "mixers" asked for, none named — the standard set: ' + mx.join(', ')); }
            { const mb = (await MF.minBottleMl(said)) || (sessionState && sessionState.minBottleMl) || 0; if (mb) { saInput.min_bottle_ml = mb; console.log('[bottle-size] the customer asked for ' + mb + ' mL or larger wine / spirit bottles'); } }
            { const xb = (await MF.exactBottleMl(said)) || (sessionState && sessionState.bottleSizeOnly) || 0; if (xb) { saInput.exact_bottle_ml = xb; console.log('[bottle-only] wine / spirit slots in ' + xb + ' mL bottles (the customer asked for that size only)'); } }
            { const nw = [...new Set([].concat(await MF.noWineTypes(said), (eventParams && eventParams.no_wine_types) || []))]; if (nw.length) { saInput.no_wine_types = nw; console.log('[wine-coverage] wine kinds left out of this build (the customer\'s words / an earlier removal): ' + nw.join(', ')); } }
            if (mx.length || saInput.mixed_drinks) console.log('[mixers] from the customer\'s words: ' + (mx.join(', ') || 'none named') + (saInput.mixed_drinks ? ' — mixed drinks (mixing-grade spirits)' : ''));
          } catch (e) { console.log('[mixers] error: ' + e.message); }
          // Which spirits / which beer the customer asked for (event-prefs.js, Oct 9) — from this message, the original request
          // and the serving-mix answer (not the whole history: an earlier "3 bottles of vodka" order is not an event brief).
          try {
            const EP = require('./event-prefs.js'), cats = (saInput.categories || []).map(c => String(c).toLowerCase()).join(' ');
            const brief = String(customerMessage || '') + '\n' + String((sessionState && sessionState.originalRequest) || '') + '\n' + String((eventParams && eventParams.serving_mix_text) || '');
            const sp = !cats || /spirit|liquor/.test(cats) ? await MF.spiritTypes(brief) : null, bs = !cats || /beer/.test(cats) ? await MF.beerStyle(brief) : null;   // the model reads them (rule 11)
            if (sp) saInput.spirit_types = sp.types;
            if (bs) saInput.beer_style = bs;
            // "more white than red", "more beer than wine", "heavy on the spirits" (event-wishes.js, Oct 21 — the Voiceflow
            // agent's ParseRequest rules): read in code, never the LLM's call.
            const wl = await MF.wineLean(brief), mb = await MF.mixBias(brief);
            if (wl) saInput.wine_lean = wl;
            if (mb) saInput.mix_bias = mb;
            if (wl || mb) console.log('[event-wishes] from the customer\'s words:' + (wl ? ' wine lean ' + wl : '') + (mb ? ' mix bias ' + mb : ''));
            // The brand chosen for a spirit type, anywhere in the conversation ("use high west for bourbon"; F-0288: a
            // rebuild put Woodford back). Tequila stays with the Mi Campo rule (mi-campo.js).
            const sbr = await MF.spiritBrands(String(customerSaid || '') + '\n' + String(customerMessage || ''));
            delete sbr.tequila;
            if (Object.keys(sbr).length) { saInput.spirit_brands = sbr; console.log('[spirit-brands] menu_build: ' + Object.keys(sbr).map(k => k + ' = ' + sbr[k]).join(', ') + ' (the customer chose it)'); }
            if (sp || bs) console.log('[event-prefs] from the customer\'s words: ' + (sp ? 'spirits ' + sp.types.join(', ') + ' (' + sp.why + ')' : '') + (sp && bs ? ' · ' : '') + (bs ? 'beer ' + bs.label : ''));
          } catch (e) { console.log('[event-prefs] error: ' + e.message); }
        }
        // DURATION IS NEVER ASSUMED. Real bug (Sep 29, QA replay of DC's Slack event): "event for 50 people for
        // $5000, liquor beer and wine" -> the LLM built with hours=5 the customer never gave (the prompt says
        // never default; it did anyway), then misread the customer's "2 hours" as a question. An event build's
        // hours must come from the customer — a message in this conversation, or a persisted earlier build.
        if ((saInput.intent === 'menu_build' || (saInput.intent === 'custom_list' && saInput.guests)) && saInput.hours && !saInput.drinks_per_person && !(eventParams && eventParams.hours) && !saInput._paramChange) {
          const said = String(customerSaid || '') + '\n' + String(customerMessage || '');
          const HOURS_RE = /\b\d+(?:\.\d+)?\s*(?:-|to)?\s*(?:\d+(?:\.\d+)?\s*)?(?:hours?|hrs?|hr)\b|\b(?:an?|one|two|three|four|five|six|seven|eight|half)[\s-]+(?:an?\s+)?(?:hours?|hrs?|day)\b|\ball[- ](?:day|night|evening)\b|\b\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*(?:-|to|until|till|–)\s*\d{1,2}(?::\d\d)?\s*(?:am|pm)\b|\bdrinks?\s+(?:per|a|each)\s+(?:person|head|guest)/i;
          if (!(await MF.flag('event length stated', said, x => +x.hours > 0 || !!x.event_time || +(x.drink_rate && x.drink_rate.per_person) > 0, () => HOURS_RE.test(said)))) {
            console.log('[ShoppingAgent] REFUSED ' + saInput.intent + ': hours=' + saInput.hours + ' was never stated by the customer — the LLM must ask the event length');
            return { success: false, error: 'NEED_DURATION: the customer has not said how long the event is. Do NOT assume or default the hours. Ask exactly one question: "How long is the event? (e.g. 3 hours)" — then build with their answer.' };
          }
        }
        // Stock the customer already has is not ordered (on-hand.js; DC, Oct 2) — the LLM put DC's on-hand wine in the list.
        if ((saInput.intent === 'custom_list' || saInput.intent === 'menu_build') && Array.isArray(saInput.named_products) && sessionState && sessionState.onHand && sessionState.onHand.length) {
          const OH = require('./on-hand.js');
          const left = [];
          saInput.named_products = saInput.named_products.filter(np => {
            const o = OH.isOnHand(np && np.name, sessionState.onHand);
            if (o) { left.push((o.qty ? o.qty + 'x ' : '') + o.name); console.log('[on-hand] DROPPED ' + JSON.stringify(np.name) + ' (customer already has ' + JSON.stringify(o.name) + ')'); }
            return !o;
          });
          if (left.length) sessionState.replyNote = (sessionState.replyNote ? sessionState.replyNote + ' ' : '') + 'Not ordered — you already have: ' + left.join(', ') + '.';
          // A generic line ("4 white") must not land on the on-hand product either (nightly Oct 3: "White Wine" was filled
          // with Conundrum White, the 2 bottles DC already has). Products the customer chose later (onHandReleased) stay pickable.
          const relN = new Set((sessionState.onHandReleased || []).map(x => String(x).toLowerCase()));
          const avoid = sessionState.onHand.filter(o => !relN.has(String(o.name).toLowerCase())).map(o => ({ name: o.name }));
          if (avoid.length) { saInput.named_products.forEach(np => { if (np) np.avoid = avoid; }); saInput._ohAvoid = avoid; }
        }
        if (saInput.intent === 'custom_list' && Array.isArray(saInput.named_products)) {
          const splitMergedNamedProducts = (list) => {
            const out = [];
            for (const np of list) {
              const rawName = String((np && np.name) || '');
              const eachMatch = rawName.match(/\((\d+)\s*(?:cases?|bottles?|packs?)?\s*each\)/i);
              const cleaned = rawName.replace(/\s*\([^)]*each\)\s*$/i, '').trim();
              // Split ONLY on " + " — real product names use "&" and "and" ("Bread & Butter
              // Chardonnay", "Martini & Rossi") and would be wrongly split on those.
              const parts = cleaned.split(/\s+\+\s+/).map(s => s.trim()).filter(Boolean);
              if (parts.length > 1) {
                console.log('[ShoppingAgent] splitting merged named_product', JSON.stringify(rawName), '->', JSON.stringify(parts));
                for (const p of parts) {
                  const item = Object.assign({}, np, { name: p });
                  if (eachMatch && !item.qty) { item.qty = parseInt(eachMatch[1]); item.qty_from_customer = true; }
                  out.push(item);
                }
              } else {
                out.push(np);
              }
            }
            return out;
          };
          saInput.named_products = splitMergedNamedProducts(saInput.named_products);
          try { for (const l of require('./original-compare.js').reconcileNamed(saInput.named_products, customerMessage)) console.log('[list-reconcile] ' + l); } catch (e) { console.log('[list-reconcile] error: ' + e.message); }
          // "Bourbon (Woodford / Makers Mark)" = ONE line, the first brand carried (brand-choice.js, Nov 25) — never every brand at the full count
          try {
            const bcModel = ((await require('./fact-reader.js').factsFor(customerMessage).catch(() => null)) || {}).brand_choices || null;
            for (const l of require('./brand-choice.js').collapse(saInput.named_products, [customerMessage, customerSaid, sessionState && sessionState.originalRequest], bcModel)) console.log('[brand-choice] ' + l);
          } catch (e) { console.log('[brand-choice] error: ' + e.message); }
          if (saInput._ohAvoid) saInput.named_products.forEach(np => { if (np && !np.avoid) np.avoid = saInput._ohAvoid; });   // lines added by the reconcile too
          // Beer counted in single bottles / cans ("IPA – 48 bottles/cans", "48 cans of Stella"): the count is UNITS, and the
          // builder turns it into packs (np.unit_count). Real (Nov 14, Eterra Kitchen): the model sent {IPA, qty 48} and the
          // proposal had 48 x Goose Island IPA 12-packs (576 bottles, $1,535.52).
          try {
            const txtU = String(customerMessage || '') + '\n' + String((sessionState && sessionState.originalRequest) || '');
            for (const np of saInput.named_products) {
              const q = parseInt(np && np.qty, 10);
              if (!np || !(q > 1) || np.unit_count) continue;
              const words = String(np.name || '').toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !/^(beers?|bottles?|cans?|cases?|packs?|the|and|of)$/.test(w));
              if (!words.length) continue;
              const unitRe = new RegExp('\\b' + q + '\\s*(?:x\\s*)?(?:bottles?|cans?|btls?)(?:\\s*/\\s*(?:bottles?|cans?))?\\b', 'i');
              const lineU = txtU.split(/\n/).find(l => { const ll = l.toLowerCase().replace(/['’]/g, ''); return words.every(w => new RegExp('\\b' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(ll)) && unitRe.test(ll) && !/\b(?:cases?|packs?|\d+\s*-?\s*pk|\d+\s*x\s*\d+\s*(?:oz|ml))\b/i.test(ll); });
              if (lineU && (np.category === 'beer' || /\b(?:ipa|lager|ale|pilsner|pils|stout|porter|beer|seltzer|cider|kolsch|hefeweizen)\b/i.test(np.name + ' ' + lineU))) {
                np.unit_count = true;
                console.log('[list-units] ' + JSON.stringify(np.name) + ' x' + q + ' counts single bottles/cans (' + JSON.stringify(lineU.trim().slice(0, 60)) + ') — the builder sizes packs from it');
              }
            }
          } catch (e) { console.log('[list-units] not checked: ' + e.message); }
          // A quantity the customer SAID in words is theirs, not the calculator's. Real bug:
          // "2 bottles of Tito's 750ml and a Whispering Angel" — the LLM omitted qty for the
          // rosé and the system sized it to 3. Only for non-event lists (no guests), and only
          // when the number word sits right before a distinctive word of that product's name.
          if (!saInput.guests && customerMessage) {
            const WORDS = { a: 1, an: 1, one: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, 'a dozen': 12, 'half a dozen': 6, 'half dozen': 6 };
            const GENERIC_W = /^(wine|vodka|tequila|gin|rum|whiskey|whisky|bourbon|scotch|beer|rose|rosé|red|white|brut|champagne|bottle|bottles|the|and|of|750ml|ml)$/i;
            const msgQ = String(customerMessage).toLowerCase().replace(/[’']/g, '');
            for (const np of saInput.named_products) {
              if (!np || np.qty) continue;
              const key = String(np.name || '').toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9éè]+/).filter(w => w.length >= 4 && !GENERIC_W.test(w))[0];
              if (!key) continue;
              const re = new RegExp('\\b(half a dozen|half dozen|a dozen|a|an|one|single|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen)\\s+(?:bottles?\\s+of\\s+|btls?\\s+of\\s+|cases?\\s+of\\s+)?(?:the\\s+)?(?:[a-z0-9éè]+\\s+){0,2}?' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
              const mq = msgQ.match(re);
              if (mq && WORDS[mq[1]]) {
                np.qty = WORDS[mq[1]]; np.qty_from_customer = true;
                console.log('[ShoppingAgent] qty from customer wording: ' + JSON.stringify(mq[0]) + ' -> ' + np.qty + 'x ' + np.name);
              }
            }
          }
        }
        // LISTED PRODUCTS SIZED FOR AN EVENT (server.js: the answer to "what will your guests drink most?" for a held
        // product list + guest count). Real case (Sep 30, DC): a photo of 10 products + "create a menu for 100 people
        // for a 3 hour event", then "take the same ones listed but change the quantities, the guests just want beer +
        // wine" — the LLM rebuilt the photo's own quantities (qty_from_customer) with the vodka and gin still in.
        // Here, in code: every listed line is sized by the event calculator, and lines of a category the customer
        // left out are dropped (logged, and listed in the reply).
        const ls = eventParams && eventParams.list_scale;
        if (ls && saInput.intent === 'menu_build') {
          console.log('[list-scale] REFUSED menu_build — the customer\'s listed products are sized with custom_list');
          return { success: false, error: 'NOT_NEEDED: the customer wants THEIR LISTED products sized for the event. Build them with intent=custom_list (one call, every listed product, no qty) — the system sizes the quantities.' };
        }
        // The list was just built for the event: left-out lines stay out and stand-ins are already chosen. Real bug
        // (QA replay of DC's case): after the build the LLM called confirm_substitute for the dropped vodka and gin
        // and the not-carried Lillet, putting them back at 1 each.
        if (ls && ls.built && (saInput.intent === 'confirm_substitute' || saInput.intent === 'update_quantity' || saInput.intent === 'custom_list')) {
          console.log('[list-scale] REFUSED ' + saInput.intent + ' after the event build this turn' + (saInput.original_item ? ' (' + JSON.stringify(saInput.original_item) + ')' : ''));
          return { success: false, error: 'NOT_NEEDED: the listed products were just sized for the event. Items of a category the customer left out stay out, and not-carried items already have a stand-in. Do not add, swap or re-size anything now — present the list as built and let the customer ask for changes.' };
        }
        if (ls && saInput.intent === 'custom_list' && Array.isArray(saInput.named_products)) {
          if (!saInput.guests && ls.guests) saInput.guests = ls.guests;
          if (!saInput.hours && !saInput.drinks_per_person && ls.hours) saInput.hours = ls.hours;
          if (!saInput.serving_mix && eventParams.serving_mix) saInput.serving_mix = eventParams.serving_mix;
          let mixL = {}; try { mixL = JSON.parse(eventParams.serving_mix || '{}') || {}; } catch (e) {}
          const kept = [], dropped = [];
          const DTl = require('./drink-type.js');
          for (const np of saInput.named_products) {
            // An aperitif (Lillet, vermouth, Aperol) counts as LIQUOR for the serving mix, whatever the LLM called it.
            // DC (Sep 30): "just beer + wine" still listed 3x Lillet Blanc (the LLM filed it as wine; Bevvi as Liquor/Aperitif).
            const cat0 = String((np && np.category) || '').toLowerCase();
            const cat = DTl.typeOf({ name: np && np.name }) === 'aperitif' ? 'spirits' : cat0;
            if (cat !== cat0) console.log('[list-scale] ' + JSON.stringify(np.name) + ' is an aperitif: counted as liquor, not ' + cat0);
            // "just beer and wine" leaves hard seltzer out too (DC, Sep 30), though it sits in the beer category.
            if (ls.no_seltzer && /\b(?:hard\s+)?seltzers?\b|white claw|\btruly\b|high noon|vizzy|bon\s*&\s*viv/i.test(String((np && np.name) || ''))) {
              dropped.push(np.name); console.log('[list-scale] DROPPED ' + JSON.stringify(np.name) + ' (hard seltzer — the customer said just ' + Object.keys(mixL).filter(k => mixL[k] > 0).join(' and ') + ')'); continue;
            }
            if (mixL[cat] === 0) { dropped.push(np.name); console.log('[list-scale] DROPPED ' + JSON.stringify(np.name) + ' (' + cat + ' — left out of the customer\'s serving mix)'); continue; }
            if (np.qty) console.log('[list-scale] qty ' + np.qty + ' for ' + JSON.stringify(np.name) + ' -> sized by the event calculator (' + saInput.guests + ' guests)');
            np.qty_from_customer = false; delete np.qty;
            kept.push(np);
          }
          saInput.named_products = kept;
          const inCats = Object.keys(mixL).filter(k => mixL[k] > 0).map(k => k === 'spirits' ? 'liquor' : k);
          if (dropped.length && sessionState) sessionState.replyNote = (sessionState.replyNote ? sessionState.replyNote + ' ' : '') + 'Left out, since your guests will drink ' + inCats.join(' and ') + ' only: ' + dropped.join(', ') + '.';
          console.log('[list-scale] custom_list: ' + kept.length + ' listed line(s) sized for ' + saInput.guests + ' guests / ' + (saInput.hours || '?') + 'h, mix ' + eventParams.serving_mix + (dropped.length ? ', ' + dropped.length + ' dropped' : ''));
        }
        // The LIVE basket, not the one this turn started with. Real bug (Oct 1, DC's Goody quote): one LLM
        // turn added lemon juice + simple syrup, then generated the proposal — the PDF had the turn-start
        // basket (14 lines, $1,056.50) while the reply listed 16 lines, $1,123.22.
        if (sessionState && sessionState.lastLineItems && sessionState.lastLineItems !== currentLineItems) {
          console.log('[ShoppingAgent] basket changed earlier this turn — ' + saInput.intent + ' uses the live basket');
          currentLineItems = sessionState.lastLineItems;
        }
        // "use another pinot noir" / "a different prosecco instead" with ONE basket line of that kind = alternatives TO that
        // line (anchored to its price), never a plain search. Real (Oct 3 full suite, event-list-swap-by-number): the LLM
        // sometimes sent product_query "Pinot Noir 750 mL" — Goldeneye $73 listed first as the stand-in for La Crema ~$25.
        if (saInput.intent === 'product_query' && Array.isArray(saInput.queries) && saInput.queries.length === 1
            && (await MF.flag('another one of a basket line', customerMessage, x => !!(x.replace_with_other || x.alternatives) && !(x.adds || []).length,
              () => /\b(instead|swap|replace|switch|different)\b|\b(use|try|get|pick|choose|want|need)\s+(an)?other\b/i.test(customerMessage || '') && !/\b(add|more|extra)\b/i.test(customerMessage || '')))) {
          let bkS = []; try { bkS = JSON.parse(currentLineItems || '[]') || []; } catch (e) {}
          const q = saInput.queries[0] || {};
          let hits = bkS.filter(it => require('./basket-line.js')([it], q.name) === 0);
          // the exact line named wins over its brand's other packs ("Bud Light 6 x 12 OZ Bottles" vs the 36-pack, Dec 3)
          { const nzH = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); const ex = hits.filter(it => nzH(it.name) === nzH(q.name)); if (hits.length > 1 && ex.length === 1) hits = ex; }
          if (hits.length === 1) {
            console.log('[swap-to-alternatives] "' + q.name + '" for "' + String(customerMessage).slice(0, 80) + '" -> alternatives to basket line "' + hits[0].name + '"');
            const qMl = (() => { const m = String(q.name || '').match(/(\d+(?:\.\d+)?)\s*(ml|l|lt|liters?|litres?)\b/i); return m ? (/^m/i.test(m[2]) ? +m[1] : +m[1] * 1000) : 0; })();
            const sizeMl = qMl || (sessionState && sessionState.bottleSizeOnly) || 0;   // the size asked ("Gin 750 mL" / "only 750 ml bottles")
            saInput.intent = 'alternatives'; saInput.originals = [{ name: hits[0].name, category: q.category || hits[0].category || 'wine', exclude: [hits[0].name], basket_price: hits[0].price, size_ml: sizeMl || undefined }]; delete saInput.queries;
            if (sizeMl) console.log('[swap-to-alternatives] in the ' + sizeMl + ' mL the customer asked for');
          } else if (hits.length > 1) console.log('[swap-to-alternatives] not rerouted: "' + q.name + '" matches ' + hits.length + ' basket lines');
        }
        // A replacement the customer wrote as "A -> B" must replace A's line — the LLM's original_item is checked against the
        // arrow in code. Real (Oct 3 full suite, arrow-swap-applied): "Rose from Provence -> whispering angel / Remy Cointreau
        // -> Cointreau 750 ML" — the LLM sent original_item = the Provence ROSE line with Cointreau as its replacement: the
        // rosé vanished and Cointreau became 3x.
        // A swap the LLM runs BACKWARDS is refused (Dec 5 full suite, email-goody-changes: "can we swap the ketel one for titos?"
        // with Tito's already in the basket -> the LLM replaced Tito's WITH Ketel One). The model's reading of the swap (fact
        // reader swaps: from = out, to = in) is checked against the tool call: putting in what the customer asked to take out,
        // in place of what they asked for, never runs.
        if (saInput.intent === 'confirm_substitute' && saInput.original_item && saInput.replacement_name) {
          const wordsOf = t => String(t || '').toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 2);
          const has = (name, phrase) => { const n = wordsOf(name).join(' '), w = wordsOf(phrase); return w.length > 0 && w.every(x => n.includes(x)); };
          const swF = ((await MF.factsOf(customerMessage)) || {}).swaps || [];
          let back = swF.find(sw => sw && has(saInput.replacement_name, sw.from) && has(saInput.original_item, sw.to));
          // The turn reader saw the basket: when it reads THIS swap (the named product takes this line's place), the call is the
          // customer's direction (Dec 11, DC's email: "switch Grey Goose for the vodka" — the fact reader read Grey Goose OUT, the
          // swap was refused four times and the model rebuilt the basket instead).
          const trSw = ((sessionState && sessionState.turnSwaps) || []).find(t => has(saInput.replacement_name, t.name) && String(t.out || '').toLowerCase() === String(saInput.original_item || '').toLowerCase());
          if (back && trSw) { console.log('[swap] the fact reader read ' + JSON.stringify(back.from) + ' -> ' + JSON.stringify(back.to) + ', the turn reader (with the basket) reads ' + JSON.stringify(trSw.name) + ' in place of ' + JSON.stringify(trSw.out) + ' — the call stands'); back = null; }
          if (back) {
            console.log('[swap] REFUSED backwards swap: the customer asked ' + JSON.stringify(back.from) + ' -> ' + JSON.stringify(back.to) + ', the call put ' + JSON.stringify(saInput.replacement_name) + ' in place of ' + JSON.stringify(saInput.original_item));
            return { success: false, error: 'NOT swapped: the basket already has ' + saInput.original_item + ', which is what the customer asked for (' + back.from + ' -> ' + back.to + '). Tell them it is already ' + saInput.original_item + ' — nothing to swap. Do not call confirm_substitute for this again.' };
          }
        }
        if (saInput.intent === 'confirm_substitute' && saInput.original_item && saInput.replacement_name) {
          const bl = require('./basket-line.js');
          const pairs = String(customerMessage || '').split(/\r?\n/).map(l => l.match(/^\s*(.+?)\s*(?:->|-&gt;|→)\s*(.+?)\s*$/)).filter(Boolean).map(m => ({ a: m[1], b: m[2] }));
          const pair = pairs.find(pp => bl([{ name: saInput.replacement_name }], pp.b) === 0);
          if (pair && bl([{ name: saInput.original_item }], pair.a) !== 0 && bl([{ name: pair.a }], saInput.original_item) !== 0) {
            let bkA = []; try { bkA = JSON.parse(currentLineItems || '[]') || []; } catch (e) {}
            // the line by its name, or by what the customer first asked for ("Remy Cointreau" -> the Cointreau line)
            let ia = bl(bkA, pair.a);
            if (ia < 0) ia = bkA.findIndex(it => [it.label, it.match && it.match.asked].some(x => x && bl([{ name: x }], pair.a) === 0));
            if (ia >= 0 && bl([bkA[ia]], saInput.replacement_name) === 0) {
              console.log('[arrow-original] "' + pair.a + ' -> ' + pair.b + '": "' + bkA[ia].name + '" is already that product — the LLM\'s swap of "' + saInput.original_item + '" REFUSED');
              return { success: true, already_in_basket: true, message: '"' + bkA[ia].name + '" is already in the basket for "' + pair.a + '" — nothing was replaced. "' + saInput.original_item + '" was NOT touched.' };
            }
            if (ia >= 0) {
              console.log('[arrow-original] "' + pair.a + ' -> ' + pair.b + '": original_item "' + saInput.original_item + '" corrected to "' + bkA[ia].name + '"');
              saInput.original_item = bkA[ia].name;
            } else {
              console.log('[arrow-original] "' + pair.a + ' -> ' + pair.b + '": no basket line for "' + pair.a + '" — the LLM\'s swap of "' + saInput.original_item + '" REFUSED');
              return { success: false, error: 'The customer asked to replace "' + pair.a + '", which is not a basket line — "' + saInput.original_item + '" was NOT replaced. Ask the customer which line they mean.' };
            }
          }
        }
        // The saved event date / client, as the in-code proposal reuses them. Same session: the LLM's
        // generate_proposal sent no event_date and the PDF said "Event Date(s): —".
        if (saInput.intent === 'generate_proposal' && sessionState) {
          if (!saInput.event_date && sessionState.savedEventDate) { saInput.event_date = sessionState.savedEventDate; console.log('[proposal] saved event date added to the LLM proposal: ' + JSON.stringify(saInput.event_date)); }
          // The saved client wins over the LLM's, unless this message names the LLM's. Real (Oct 13, Sean): with "Liquid
          // Labs" saved, the LLM billed "Sean Fitzgibbons" (the sender).
          if (sessionState.savedClientName && saInput.client_name && saInput.client_name !== sessionState.savedClientName
              && !String(sessionState.currentUserMessage || '').toLowerCase().includes(String(saInput.client_name).toLowerCase())) {
            console.log('[proposal] saved client ' + JSON.stringify(sessionState.savedClientName) + ' kept, not the LLM\'s ' + JSON.stringify(saInput.client_name));
            saInput.client_name = sessionState.savedClientName;
          }
          if (!saInput.client_name && sessionState.savedClientName) saInput.client_name = sessionState.savedClientName;
          // No saved client: the one the email subject names beats the LLM's guess (unless the customer's own message names
          // the LLM's). Real bug (Oct 2, QA email-which-proposal): "Drinks quote - Northwind QA" — the LLM billed "Bevvi"
          // (the sender's domain), it was saved, and every later PDF and the "which proposal?" list said "Bevvi".
          if (!sessionState.savedClientName) {
            const subjC = require('./email-subject.js').clientFromSubject(sessionState.emailSubject || '');
            const llmC = String(saInput.client_name || '').trim();
            const ownWords = llmC && String(sessionState.currentUserMessage || '').toLowerCase().includes(llmC.toLowerCase());
            if (subjC && llmC !== subjC && !ownWords) { console.log('[proposal] client from the email subject, not the LLM\'s ' + JSON.stringify(llmC) + ': ' + JSON.stringify(subjC)); saInput.client_name = subjC; }
            // No client anywhere (an email whose subject names none): the model's client must come from the customer's own
            // words, and never be the Bevvi forwarder. Real (Nov 14, "Bevvi - Nov 14th Delivery"): the model billed
            // "Sean Fitzgibbons / Air Culinaire" — Sean forwarded it, "Air Culinaire" is in no email of the thread.
            else if (!subjC && llmC && sessionState.emailSubject) {
              const fold = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
              // the body's words only: a forward's From / To / Subject / Date lines name no client ("Bevvi - Nov 14th Delivery")
              const said = fold((String(sessionState.currentUserMessage || '') + '\n' + String(sessionState.originalRequest || ''))
                .split('\n').filter(l => !/^\W*(?:from|to|cc|bcc|subject|date|sent)\s*:/i.test(l)).join('\n'));
              const staff = (String(sessionState.currentUserMessage || '') + '\n' + String(sessionState.originalRequest || ''))
                .split('\n').map(l => (l.match(/^\s*(?:from|to|cc)\s*:\s*([^<\n]+?)\s*<[^>@]+@getbevvi\.com>/i) || [])[1]).filter(Boolean).map(fold);
              const parts = llmC.split(/\s*(?:\/|\||&|,|\s[-–—]\s|\bfor\b)\s*/i).map(x => x.trim()).filter(Boolean);
              const keep = parts.filter(pt => !/^bevvi$/i.test(pt) && said.includes(fold(pt)) && !staff.some(n => n === fold(pt) || n.split(' ')[0] === fold(pt).split(' ')[0] && fold(pt).split(' ').length <= 2));
              const out = keep.join(' / ');
              if (out !== llmC) { console.log('[proposal] client ' + JSON.stringify(llmC) + ' NOT taken as written — ' + (out ? 'kept only the customer\'s words: ' + JSON.stringify(out) : 'no email of the thread names it (or it is the Bevvi forwarder) — left blank')); saInput.client_name = out; }
            }
          }
        }
        if ((saInput.intent === 'place_order' || saInput.intent === 'generate_proposal') && currentLineItems) {
          if (saInput.line_items && saInput.line_items !== currentLineItems) {
            console.log('[ShoppingAgent] overriding LLM-supplied line_items with authoritative current basket for', saInput.intent);
          }
          saInput.line_items = currentLineItems;
          // Same delivery line as the in-code proposal. Real bug (Oct 1, Sean): the LLM-built PDF had no "Delivery:" line.
          if (saInput.intent === 'generate_proposal' && sessionState && sessionState.proposalHideAddress) {
            saInput.notes = String(saInput.notes || '').replace(/[^.]*\b(deliver|address)[^.]*\.?/gi, '').trim();
            console.log('[proposal] delivery address left off the LLM proposal (customer asked)');
          } else if (saInput.intent === 'generate_proposal' && sessionState && sessionState.address && !/\bdeliver(?:y|ed)?\s*(?:to|address|at)?\s*:?\s*\d/i.test(saInput.notes || '')) {   // "Delivery fee: $0" is not an address (Oct 13)
            saInput.notes = 'Delivery: ' + sessionState.address + '.' + (saInput.notes ? ' ' + saInput.notes : '');
            console.log('[proposal] delivery address added to the LLM proposal notes');
          }
          // Options the customer asked to have in the PDF (proposal-options.js) — same as the in-code proposal.
          if (saInput.intent === 'generate_proposal' && sessionState && sessionState.proposalWithOptions && !saInput.options) {
            let bkO = []; try { bkO = JSON.parse(currentLineItems || '[]'); } catch (e) {}
            const oO = require('./proposal-options.js').buildOptions(sessionState.shownOptions, bkO);
            if (oO.length) { saInput.options = JSON.stringify(oO); console.log('[options] listed in the LLM proposal PDF: ' + oO.map(o => o.label).join(', ')); }
          }
          // The customer-chosen tip rides in the server's place_order instruction; the LLM
          // may drop or change it (it used to be told never to show $0). Enforce it here.
          if (saInput.intent === 'place_order') {
            try { const sys = JSON.parse(customerMessage); if (sys && sys._system === 'place_order' && typeof sys.tip_amount === 'number') { console.log('[ShoppingAgent] place_order tip_amount ' + sys.tip_amount + ' from the approved summary' + (saInput.tip_amount !== sys.tip_amount ? ' (LLM passed ' + saInput.tip_amount + ')' : '')); saInput.tip_amount = sys.tip_amount; } } catch (e) {}
            // The delivery date + window as the customer approved it in the summary -> createCorpOrder deliveryDateTimeToDisplay (DC, Dec 10).
            try { const sys4 = JSON.parse(customerMessage); if (sys4 && sys4._system === 'place_order' && sys4.delivery_window) saInput.delivery_display = String(sys4.delivery_window); } catch (e) {}
            // The company only as the customer stated it (server's place_order message; customerData.companyName, DC Dec 10) —
            // never one the model supplies.
            try { const sys3 = JSON.parse(customerMessage); if (sys3 && sys3._system === 'place_order') { const cS = String(sys3.company_name || '').trim(); if ((saInput.company_name || '') !== cS) console.log('[ShoppingAgent] place_order company ' + (cS ? JSON.stringify(cS) + ' from the order details' : 'left off — the customer gave none') + (saInput.company_name ? ' (LLM passed ' + JSON.stringify(saInput.company_name) + ')' : '')); if (cS) saInput.company_name = cS; else delete saInput.company_name; } } catch (e) {}
            // The delivery charge / service % the customer approved in the summary (server.js orderFeesFor; DC, Nov 10).
            try { const sys2 = JSON.parse(customerMessage); if (sys2 && sys2._system === 'place_order') { for (const k of ['delivery_charge', 'service_charge_pct']) if (typeof sys2[k] === 'number') { if (saInput[k] !== sys2[k]) console.log('[ShoppingAgent] place_order ' + k + ' ' + sys2[k] + ' from the approved summary' + (saInput[k] != null ? ' (LLM passed ' + saInput[k] + ')' : '')); saInput[k] = sys2[k]; } } } catch (e) {}
          }
        }
        // confirm_substitute is handled entirely in-process, not via the shopping-agent
        // HTTP service — it needs access to this session's pendingSubstitutes/
        // lastLineItems state, which lives only in server.js, not shopping-agent.js.
        // This replaces an earlier approach of trying to detect substitute confirmations
        // by regex-matching the customer's raw text after the fact — that missed many
        // real phrasings and was fundamentally fragile. Now the LLM itself (which
        // already understands intent correctly) explicitly calls this tool whenever it
        // recognizes a confirmation, and the actual state mutation happens reliably here.
        // show_basket: read the authoritative basket in-process (see server.js onShowBasket).
        if (saInput.intent === 'update_quantity') {
          if (!onUpdateQuantity) return { success: false, error: 'update_quantity not available in this context' };
          // A removal (qty 0) of a line the message neither names nor says the customer already has is not made (Nov 25, DC on
          // Slack: "they already have 7 cases of White Claw + 15 cases of Yuengling, so remove these" -> all four beer lines 0).
          const OHq = require('./on-hand.js'), kept = [];
          const ohModel = ((await require('./fact-reader.js').factsFor(customerMessage).catch(() => null)) || {}).on_hand || null;   // the model's reading first
          const ups = (saInput.quantity_updates || []).filter(u => {
            if (!u || Number(u.qty) !== 0) return true;
            const ra = OHq.removalAllowed(customerMessage, u.item, ohModel);
            if (ra.ok) return true;
            console.log('[update_quantity] remove "' + u.item + '" NOT applied - ' + ra.why); kept.push(u.item); return false;
          });
          if (kept.length && !ups.length) return { success: false, not_removed: kept, note: 'Nothing was removed: the customer said they already HAVE ' + ((ohModel && ohModel.length) ? ohModel : OHq.inlineOnHand(customerMessage)).map(o => o.name).join(' + ') + ', and those products are not in the basket. Tell the customer that, and that the other lines stay as they are. Do not remove lines the customer did not name.' };
          const r0 = (await onUpdateQuantity(ups)) || { success: false };
          if (kept.length && r0 && typeof r0 === 'object') { r0.not_removed = kept; r0.note = 'NOT removed (the customer did not name them; they said they already have ' + ((ohModel && ohModel.length) ? ohModel : OHq.inlineOnHand(customerMessage)).map(o => o.name).join(' + ') + ', which are not basket lines): ' + kept.join(', ') + '. Say so plainly.'; }
          return r0;
        }
        if (saInput.intent === 'show_basket') {
          if (!onShowBasket) return { success: false, error: 'show_basket not available in this context' };
          return onShowBasket() || { success: false };
        }
        if (saInput.intent === 'confirm_substitute') {
          if (!onSubstituteConfirmed) return { success: false, error: 'confirm_substitute not available in this context' };
          // Handler is async now (it resolves the replacement to a real catalog product).
          // replacement_quantity (the customer's answer to the QUANTITY_UNKNOWN question): a whole number >= 1, else ignored
          // and only when that exact number is in the customer's CURRENT message — else the recorded quantity, or ask.
          const RL = require('./removed-lines.js'), qtyIn = saInput.replacement_quantity;
          let qtyOk = RL.validQty(qtyIn);
          if (qtyIn != null && qtyIn !== '') {
            if (!qtyOk) console.log('[confirm-substitute] replacement_quantity ' + JSON.stringify(qtyIn) + ' IGNORED (not a whole number >= 1) — the quantity is asked again if unknown');
            else if (!RL.qtyInMessage(qtyOk, customerMessage) && (() => {
              // the count the customer wrote for this item in their own list ("Prosecco x 24 ..." -> "use ruffino prosecco" = 24)
              const words = (String(saInput.replacement_name || '') + ' ' + String(saInput.original_item || '')).toLowerCase().match(/[a-z]{5,}/g) || [];
              const STOPW = /^(?:bottle|bottles|liter|litre|brut|extra|white|vodka|whiskey|whisky|bourbon|tequila|wines?)$/;
              const keyw = words.filter(w => !STOPW.test(w));
              const ln = String((sessionState && sessionState.originalRequest) || '').split(/\n+/).find(l => keyw.some(w => l.toLowerCase().includes(w)) && RL.qtyInMessage(qtyOk, l));
              if (ln) { console.log('[confirm-substitute] replacement_quantity ' + qtyOk + ' -> used (the customer\'s own list line: ' + JSON.stringify(ln.trim().slice(0, 70)) + ')'); return false; }
              return true;
            })()) { console.log('[confirm-substitute] replacement_quantity ' + qtyOk + ' ignored - not in customer message (' + JSON.stringify(String(customerMessage || '').slice(0, 80)) + ')'); qtyOk = 0; }
            else console.log('[confirm-substitute] replacement_quantity ' + qtyOk + ' -> qty ' + qtyOk + ' used (in the customer message)');
          }
          const result = await onSubstituteConfirmed(saInput.original_item || '', saInput.replacement_name || '', saInput.replacement_price || 0, saInput.replacement_size || '', qtyOk);
          // The model's count was not used: tell it the count the cart really has, so the reply never says another one (Dec 1, DC
          // on Slack: "Swapped in Ruffino Prosecco (24 bottles × $14.96)" while the cart had 1 — and the PDF printed 1).
          if (RL.validQty(qtyIn) && !qtyOk && sessionState) {
            let liA = []; try { liA = JSON.parse(sessionState.lastLineItems || '[]'); } catch (e) {}
            const nzR = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const rn = nzR(saInput.replacement_name);
            const line = rn ? liA.find(l => nzR(l.name) === rn) || liA.find(l => nzR(l.name).indexOf(rn) >= 0 || rn.indexOf(nzR(l.name)) >= 0) : null;
            if (line && Number(line.qty) !== Number(qtyIn)) {
              console.log('[confirm-substitute] the model asked for ' + qtyIn + ', the cart has ' + line.qty + ' x ' + line.name + ' — the model is told the real count');
              const r0 = result && typeof result === 'object' ? result : { success: true };
              return Object.assign({}, r0, { cart_quantity: Number(line.qty), quantity_note: 'IN THE CART: ' + line.qty + ' x ' + line.name + ' (not ' + qtyIn + '). Say ' + line.qty + ' — never ' + qtyIn + '.' });
            }
          }
          return result || { success: true };
        }
        // The edit reader already regenerated the PDF this turn from this same basket: no second PDF (Nov 16, DC email: the reply
        // carried two proposal links after "update the original proposal" + a question in the forward).
        if (saInput.intent === 'generate_proposal' && sessionState && sessionState.editReaderPdf && Date.now() - sessionState.editReaderPdf.at < 180000) {
          const erp = sessionState.editReaderPdf; let liNow = []; try { liNow = JSON.parse(sessionState.lastLineItems || '[]'); } catch (e) {}
          const keyNow = liNow.map(x => String(x.name || '').toLowerCase() + ':' + (x.qty || x.quantity)).sort().join('|');
          if (keyNow === erp.key) {
            console.log('[proposal] the model\'s generate_proposal NOT run — the edit reader regenerated this basket\'s PDF this turn: ' + erp.url);
            return { success: true, download_url: erp.url, note: 'This proposal was already regenerated this turn and its link is already in the reply. Do not show the link again and do not say a new one was made.' };
          }
        }
        // Email orders are placed in code (server.js EMAIL ORDER: contact, real delivery window, payment link). Real (Oct 3,
        // Foodie For All): the LLM tried its own place_order with delivery "2025-10-05", was blocked by the gate below, and
        // then asked "place the order, or send you a PDF proposal?" after the customer had already said place it.
        if (saInput.intent === 'place_order' && sessionState && (sessionState.emailSubject || sessionState.emailOrder)) {
          console.log('[order] REFUSED the LLM\'s place_order in an email thread — email orders are placed in code');
          sessionState.emailOrderRefused = true;
          return { success: false, order_id: '', payment_url: '', error: 'EMAIL_ORDER_IN_CODE: in an email thread the order is placed by the system, not by this tool.', action_required: 'Do not call place_order. Do not ask whether to place the order or send a proposal. Tell the customer, in one short paragraph, which of these are still needed: the customer\'s full name, email, phone, and delivery date + time — and that you will create the order and send the payment link as soon as they reply with them.' };
        }
        if (saInput.intent === 'place_order' && !alreadyConfirmed) {
          const msgLowerForConfirm = (customerMessage || '').toLowerCase();
          const hasExplicitConfirmation = ORDER_CONFIRMATION_WORDS.some(w => msgLowerForConfirm.includes(w));
          if (!hasExplicitConfirmation) {
            console.log('[order-confirm-gate] BLOCKED place_order — no explicit confirmation in customer message:', JSON.stringify(customerMessage || '').slice(0, 100));
            return { success: false, order_id: '', payment_url: '', error: 'Order placement blocked: no explicit customer confirmation detected for this turn.', action_required: 'Ask the customer to explicitly confirm (e.g. "yes, place the order") before calling place_order again.' };
          }
        }
        // A QUESTION never rebuilds the basket (rebuild-guard.js; DC, Nov 18). The model's own menu_build / custom_list on a turn
        // that only asks something would replace the cart and the reply could describe another package. Code-decided builds
        // (scripted calls) are never refused.
        if ((saInput.intent === 'menu_build' || saInput.intent === 'custom_list') && !(sessionState && sessionState.scriptedBuild)) {
          let bkG = []; try { bkG = JSON.parse(currentLineItems || '[]') || []; } catch (e) {}
          const asked = String((sessionState && sessionState.currentUserMessage) || customerMessage || '');
          const why = bkG.length ? require('./rebuild-guard.js').questionOnly(asked, eventParams || {}) : '';
          if (why) {
            console.log('[rebuild-guard] the model\'s ' + saInput.intent + ' REFUSED — ' + why + ', the basket (' + bkG.length + ' line(s)) is kept: ' + JSON.stringify(asked).slice(0, 100));
            return { success: false, basket_kept: true,
              error: 'NOT rebuilt: the customer only asked a question, so the basket was NOT changed.',
              action_required: 'Answer the customer\'s question about the basket below, as it is. Do not describe any other package or say anything was changed. If a change would help, suggest it and ask whether to make it.',
              current_basket: bkG.map(li => (li.qty || li.quantity || 1) + ' x ' + li.name + (li.price ? ' — $' + (+li.price).toFixed(2) : '')) };
          }
        }
        const saRes = await fetch(STAGING.SA_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: saInput.intent, arguments: STAGING.guardTool(saInput.intent, saInput) } })
        });
        const saText = await saRes.text();
        const saLine = saText.split('\n').find(l => l.startsWith('data:'));
        if (!saLine) return { success: false, error: 'No response from shopping agent' };
        const saData = JSON.parse(saLine.replace('data:', '').trim());
        const result = JSON.parse(saData.result.content[0].text);
        console.log('[ShoppingAgent] intent:', saInput.intent, 'channel:', saInput.channel, 'success:', result.success);
        if (ls && saInput.intent === 'custom_list' && (result.success === true || result.success === 'true')) ls.built = true;   // [list-scale]: nothing re-added after this
        // Event log: what this tool call did (events.js keeps the strongest action of the turn).
        try {
          const EV = { product_query: 'searched', recommendation: 'searched', alternatives: 'searched', menu_build: 'built_basket', custom_list: 'built_basket',
            show_basket: 'showed_basket', confirm_substitute: 'updated_basket', update_quantity: 'updated_basket', generate_proposal: 'generated_proposal' };
          if (result.success && EV[saInput.intent]) require('./events.js').action(EV[saInput.intent]);
          if (result.success && saInput.intent === 'custom_list') require('./events.js').note({ list_build: true });
          // A price-tier concern from the critic is a downsell ("leans ultra-premium — rebuild at a moderate tier?")
          // and the goal is to spend the whole budget (DC, Sep 29). Dropped before the LLM sees it; other concerns
          // (wrong category, missing sparkling) stay.
          // The quantities are the code's (rule of thumb, supply check): a critic's "too small / not enough for N guests" with
          // the supply check OK is dropped (Nov 9, DC: "far too small for 15 guests" on 55 drinks for 45 needed became a
          // downsell menu — raise the budget, cheaper wines, drop the spirits).
          if (result.review_note && (saInput.intent === 'menu_build' || saInput.intent === 'custom_list') && /supply check OK/.test(String(result.supply_check || '')) && /\b(too (?:small|few|little|lean|light|thin)|insufficient|not enough|(?:lean|light|thin|tight|sparse) (?:side|coverage)|coverage|under[- ]?(?:supplied|stocked|sized)|more bottles|only \d+ bottles?|run out)\b/i.test(result.review_note)) {
            console.log('[ShoppingAgent] review_note dropped (quantity concern — the supply check passed: ' + String(result.supply_check).slice(0, 90) + '): ' + String(result.review_note).slice(0, 120));
            delete result.review_note; delete result.review_layer;
          }
          if (result.review_note && (saInput.intent === 'menu_build' || saInput.intent === 'custom_list') && /\b(expensive|pricey|premium|luxur\w*|splurg\w*|costly|price|priced|pricing|tier|budget|cheaper|high[- ]end|overspend\w*|extravagan\w*)\b/i.test(result.review_note)) {
            console.log('[ShoppingAgent] review_note dropped (price concern — the budget is meant to be spent): ' + String(result.review_note).slice(0, 120));
            delete result.review_note; delete result.review_layer;
          }   // server.js composes this turn's reply (list-reply.js)
        } catch (e) {}
        // NOT-FOUND detection for named products. The search falls back to broad terms and returns
        // SOMETHING, so found:true can mean "unrelated products". A query naming a producer counts as
        // found only if a result carries that producer's first two distinctive words; otherwise the
        // unrelated results are dropped (never presented as the product) and the original is kept on
        // the session, so "show me alternatives" can anchor to it (ALTERNATIVES ROUTING above).
        if (result.success && saInput.intent === 'product_query' && Array.isArray(result.results)) {
          const SM = require('./search-match.js');   // same match as the shopping-agent's product_query (rule 8)
          const notFound = [], checked = [];
          for (const r of result.results) {
            const qname = (r && (r.query || r.name)) || '';
            // The model's own reading of the query (rule 11, Dec 4): producer "" = a kind / style ask, nothing to verify; a producer
            // = its words must be carried. No producer field = the query's distinctive words, as before.
            const qIn = (Array.isArray(saInput.queries) && saInput.queries.find(q => q && (q.name === qname || q.term === qname))) || {};
            const general = typeof qIn.producer === 'string' && !qIn.producer.trim();
            const key = general ? [] : SM.keyOf(qname);
            if (!key.length) { if (general) console.log('[not-found] ' + JSON.stringify(qname) + ' — the model read no producer: a general ask, nothing to verify'); continue; }
            checked.push(qname);
            // searched_as = the wine's own name, searched alone by product_query when the producer isn't in the store's
            // name ("Orin Swift Prisoner" -> "The Prisoner Napa Valley Red Blend"; F-0089) — rows carrying it are the product.
            const hit = (r.products || []).some(p => SM.isMatch(qname, p.name) || (r.searched_as && SM.distinctiveWords(r.searched_as).every(w => SM.carries(p.name, w))));   // "titos" = "Tito's" (Oct 2)
            if (hit && r.searched_as) console.log('[not-found] ' + JSON.stringify(qname) + ' — found by its own name "' + r.searched_as + '" (the store lists it without the producer)');
            if (!hit) {
              try { require('./events.js').unmatched(qname); } catch (e) {}
              console.log('[not-found] ' + JSON.stringify(qname) + ' — no result carries "' + key.join(' ') + '"; dropped ' + (r.products || []).length + ' unrelated result(s): ' + (r.products || []).map(p => p.name).join(' | '));
              r.found = false; r.products = [];
              r.note = 'NOT carried at this store (the search only returned unrelated products). Tell the customer it is not available here; offer alternatives (intent=alternatives) or to alert our team to source it.';
              notFound.push({ name: qname, category: (Array.isArray(saInput.queries) && (saInput.queries.find(q => q && (q.name === qname || q.term === qname)) || {}).category) || 'wine' });
            }
          }
          if (sessionState && checked.length) {
            sessionState.lastNotFound = notFound.length ? { items: notFound, at: Date.now() } : null;
            // Say WHICH store (DC, Oct 28: "I couldn't find opus" — Rachel was searching the Mountain View address from an
            // earlier order; Opus One is carried in NYC). Appended in code (replyNote); the request is kept so a new address
            // re-runs it at that store (server.js address change).
            if (notFound.length) {
              sessionState.notFoundAsk = { message: String(customerMessage || ''), at: Date.now() };
              if (sessionState.address && !/delivers to/.test(sessionState.replyNote || '')) sessionState.replyNote = (sessionState.replyNote ? sessionState.replyNote + ' ' : '') + '(I searched the store that delivers to ' + sessionState.address + '. Delivering somewhere else? Send that address and I\'ll check that store.)';
            }
          }
        }
        if (result.success && result.line_items && ['menu_build','custom_list'].includes(saInput.intent) && onPackageBuilt) {
          onPackageBuilt(saInput.email || '', result.line_items, saInput.channel, saInput, result);
        }
        // The full-bar note is appended to the reply in code (server.js replyNote). Real bug (Sep 28):
        // the model also read it here and wrote its own "heads-up" paragraph, so the customer got the
        // same trim offer twice. The model no longer sees it.
        if (result.full_bar_note) { console.log('[tool] full_bar_note withheld from the model — appended in code'); delete result.full_bar_note; }
        if (result.beer_note) { console.log('[tool] beer_note withheld from the model — appended in code'); delete result.beer_note; }
        if (result.mixers_note) { console.log('[tool] mixers_note withheld from the model — appended in code'); delete result.mixers_note; }
        // OVER BUDGET at the customer's own quantities (functions.js over_budget_note, Dec 8 — Sean's quote was trimmed to fit
        // instead): said in code under the reply; the model only learns the counts are the customer's and are kept.
        if (result.over_budget_note) {
          if (sessionState && String(sessionState.replyNote || '').indexOf(result.over_budget_note) < 0) { sessionState.replyNote = (sessionState.replyNote ? sessionState.replyNote + '\n\n' : '') + result.over_budget_note; console.log('[budget] over-budget note appended in code (the customer\'s quantities kept)'); }
          result.budget_limits = 'The customer\'s own quantities are over their budget and were KEPT. A note under your reply (added in code) says by how much — do not repeat it, and never lower a count yourself.';
          delete result.over_budget_note;
        }
        // STOCK (stock.js, DC Nov 14): what the store has of a product the customer named + similar products is said in code
        // (server.js replyNote, numbered so "1" adds it — state.pendingStock). The model only learns that a note follows.
        try {
          const shorts = [];
          if (result.stock_short) { try { shorts.push(...JSON.parse(result.stock_short)); } catch (e) {} }
          if (saInput.intent === 'product_query' && Array.isArray(result.results)) for (const r of result.results) if (r && r.stock) shorts.push({ name: r.stock.product, asked: r.stock.asked, available: r.stock.available, need: r.stock.need, similar: r.stock.similar || [] });
          const stNote = result.stock_note || (saInput.intent === 'product_query' && Array.isArray(result.results) ? result.results.map(r => r && r.stock_note).filter(Boolean).join('\n\n') : '');
          if (stNote && sessionState) {
            if (String(sessionState.replyNote || '').indexOf(stNote) < 0) sessionState.replyNote = (sessionState.replyNote ? sessionState.replyNote + '\n\n' : '') + stNote;
            const offers = shorts.filter(x => !x.pick && x.similar && x.similar.length).map(x => ({ for: x.name, need: x.need, options: x.similar }));
            sessionState.pendingStock = offers.length ? { offers, at: Date.now() } : null;
            console.log('[stock] note appended in code' + (offers.length ? ' — ' + offers.length + ' offer(s) held for a numbered pick' : ''));
          }
          if (stNote) {
            delete result.stock_note; delete result.stock_short;
            if (Array.isArray(result.results)) result.results.forEach(r => { if (r) { delete r.stock_note; delete r.stock; } });
            result.stock_limits = shorts.length && shorts.every(x => x.kept) ? 'The customer kept the count they asked for although the store shows fewer in stock — the line items have their full count. A note under your reply (added in code) says what the store shows — do not repeat it and do not lower any count.' : 'Some quantities are limited by what the store has in stock. A note under your reply (added in code) says what the store has and lists similar products with a number to pick — do not repeat it, do not list alternatives yourself and do not claim more than the line items show.';
          }
        } catch (e) { console.log('[stock] note not built: ' + e.message); }
        // The builder's own upgrade log ("Ruffino -> Château Gloria") is how the package was made, not news for the customer
        // (Nov 9: "Note: the Ruffino ... was swapped to Château Gloria" under a package the customer had never seen).
        if ((saInput.intent === 'menu_build' || saInput.intent === 'custom_list') && Array.isArray(result.swaps) && result.swaps.length) { console.log('[tool] ' + result.swaps.length + ' builder upgrade(s) withheld from the model (internal, not a customer change)'); delete result.swaps; }
        // total_drinks / drinks_per_person are the TARGET the builder sized for, not what the package delivers (Nov 9: the
        // model told the customer "about 3 drinks per person (45 total)" for a package that delivers ~6).
        if (result.total_drinks != null || result.drinks_per_person != null) { result.target_drinks_sized_for = { total: result.total_drinks, per_person: result.drinks_per_person, note: 'The planning target, NOT what the package delivers — never quote it to the customer.' }; delete result.total_drinks; delete result.drinks_per_person; }
        // Drinks per person (package-facts.js): the sentence is appended in code with every package and the "why" answer is
        // given in code when asked (server.js) — the model never states its own figure (Voiceflow v2.7.18-19, Oct 21).
        // The model still gets the FIGURE (Nov 9: withheld entirely, it wrote the target "about 3 drinks per person" next to
        // the code's "about 5", kept believing 3, and answered "reduce it to 4" with "did you mean increase?").
        if (result.drinks_statement || result.why_drinks_statement) { console.log('[tool] drinks_statement withheld from the model — appended in code'); result.drinks_fact = (result.drinks_statement ? 'Fact for you (do not repeat it — the reply gets this sentence appended in code): ' + result.drinks_statement : '') + ' Never state a drinks-per-person figure yourself.'; delete result.drinks_statement; delete result.why_drinks_statement; }
        // Track unavailable items via the tool's own structured field, not by
        // trying to parse the LLM's eventual free-text reply — this is what lets
        // a later deterministic "yes, find a substitute" handler in server.js
        // fire a real search for the RIGHT item, instead of the LLM guessing
        // from conversation memory and confusing it with an unrelated item
        // discussed earlier (a real bug this was built to fix).
        if (result.success && onUnavailableItems && ['menu_build','custom_list','product_query'].includes(saInput.intent)) {
          onUnavailableItems(result.unavailable || '', result.unavailable_qty || '');
        }
        // product_query / recommendation return `products` (or `results[].products`), not
        // `line_items`. Report what was just shown via a SEPARATE callback (onProductDiscussed),
        // NOT onPackageBuilt — a real, severe bug found tonight: onPackageBuilt unconditionally
        // overwrites the active saved order, so a narrow "here are 2 gin options to pick from"
        // search during mid-order substitution was silently destroying the customer's entire
        // ~20-item order, leaving only the last-searched options in state — which then became
        // the actual order sent to place_order, while the LLM's own displayed "here's your full
        // updated order" text (pure narration from conversation memory, no real merge ever
        // happened) looked correct to the customer even though the real saved state was wrong.
        // onProductDiscussed lets server.js decide whether it's safe to treat this as the
        // active order (no substantial existing basket) or should be kept separate (an existing
        // multi-item order is in progress, so a narrow options search must never replace it).
        if (result.success && onProductDiscussed && ['product_query','recommendation','alternatives'].includes(saInput.intent)) {
          let flatProducts = [];
          if (Array.isArray(result.products)) {
            flatProducts = result.products;
          } else if (Array.isArray(result.results)) {
            for (const r of result.results) {
              if (r && Array.isArray(r.products)) flatProducts = flatProducts.concat(r.products);
            }
          }
          if (flatProducts.length > 0) {
            const asLineItems = flatProducts.map(p => ({
              label: p.name || p.label || '',
              name: p.name || '',
              qty: 1,
              price: p.salePrice || p.price || 0,
              size: p.size || '',
              url: p.url || '',
              product_id: p.product_id || p.id || '',
              upc: p.upc || '',
              establishmentId: p.establishmentId || '',
              category: p.category || ''
            }));
            // Grouped by query label ("Prosecco", "Sauvignon Blanc") for options listed in a later proposal PDF.
            onProductDiscussed(saInput.email || '', JSON.stringify(asLineItems), saInput.channel, require('./proposal-options.js').groupsFromResult(saInput.queries, result));
          }
        }
        if (result.success && result.download_url && saInput.intent === 'generate_proposal' && sessionState) {
          // The next proposal (in code) reuses what this PDF was billed to and dated.
          if (saInput.client_name) sessionState.savedClientName = saInput.client_name;
          if (result.event_date || saInput.event_date) sessionState.savedEventDate = result.event_date || saInput.event_date;
        }
        if (result.success && result.download_url && saInput.intent === 'generate_proposal' && onProposalGenerated) {
          onProposalGenerated(result.download_url);
        }
        // The order outcome is decided HERE from the API result — never from the LLM's
        // wording. Only a real success (Bevvi created the order / issued a payment link)
        // moves the basket out of the active cart; a failure leaves it for a retry.
        if (result.success && saInput.intent === 'place_order' && onOrderPlaced) {
          onOrderPlaced(result, saInput.line_items || currentLineItems || '[]');
        }
        return result;
      }

      case 'GetZipCode': {
        const addr = toolInput.address || '';
        const zipG = require('./address-extract.js').zipOf(addr);   // never the house number ("10900 NE 8th St ... WA 98004")
        if (zipG) return { zip: zipG, found: true };
        return { zip: '', found: false, error: 'No zip code found in address' };
      }

      case 'GetD2CSession': {
        const { getD2CSession } = require('./gbrain.js');
        const session = await getD2CSession(toolInput.email);
        return session || { onboarded: false, delivery_zip: '', delivery_address: '' };
      }

      case 'SaveD2CSession': {
        const { getD2CSession, saveD2CSession } = require('./gbrain.js');
        const existing = await getD2CSession(toolInput.email) || {};
        await saveD2CSession(toolInput.email, {
          ...existing,
          delivery_zip: toolInput.zip || existing.delivery_zip || '',
          delivery_address: toolInput.address || existing.delivery_address || ''
        });
        return { saved: true };
      }

      default:
        return { error: `Unknown tool: ${toolName}` };
    }
  } catch(e) {
    console.error(`[tool error] ${toolName}:`, e.message);
    return { error: e.message };
  }
}

// ─── TOOL FILTER ──────────────────────────────────────────────────────────────

function getTools(channel_format, context) {
  return ALL_TOOLS.filter(t => {
    // AddToCart only for Voiceflow with account_id
    if (t.name === 'AddToCart' && (!context || !context.account_id)) return false;
    // GetZipCode not needed when kitchen_location is set
    if (t.name === 'GetZipCode' && context && context.kitchen_location) return false;
    return true;
  });
}

// ─── RACHEL CHAT ──────────────────────────────────────────────────────────────

const MAX_ITERATIONS = 10;
// Oct 3 A/B on the staging smoke set (22 conversations): Sonnet 4.6 $0.86 22/22 · Sonnet 5.5 medium $0.90 21/22 · Sonnet 5.5
// low $0.70 19/22 (order placement failed). 5.5's tokenizer uses ~40% more tokens for the same text, cancelling its lower
// price — 4.6 stays. RACHEL_MODEL=claude-sonnet-5-5 (+ RACHEL_EFFORT) re-runs the A/B (ops/staging.sh passes both through).
const RACHEL_MODEL = process.env.RACHEL_MODEL || 'claude-sonnet-4-6';
const RACHEL_EFFORT = process.env.RACHEL_EFFORT || 'medium';

async function rachelChat({ messages, context, rachelPrompt, gbrain_context = '', channel_format = 'voiceflow', address_rule = '', onPackageBuilt = null, onProposalGenerated = null, sendEmailFn = null, lastProposalUrl = '', customerMessage = '', alreadyConfirmed = false, onUnavailableItems = null, onProductDiscussed = null, onSubstituteConfirmed = null, currentLineItems = '', onShowBasket = null, eventParams = null, onUpdateQuantity = null, onOrderPlaced = null, sessionState = null, scriptedToolCall = null }) {
  const channelNotes = {
    html: `

## OUTPUT FORMAT: VOICEFLOW (HTML)
You are in a Voiceflow HTML widget that renders HTML natively.
- Bold: <b>text</b> — NEVER use ** or *
- Links: <a href="url" target="_blank">View</a>
- No markdown, no ---, no bullet dashes
PACKAGE DISPLAY — when ShoppingAgent returns line_items, format grouped by category with bold headers.
SINGLE PRODUCT — <b>Product Name</b> — size — $price | <a href="url" target="_blank">View</a>
IMPORTANT: After a recommendation intent result, present the products directly. Never call ShoppingAgent again with product_query.`,

    slack: `

## OUTPUT FORMAT: SLACK
- Bold: *text* — never use ** or <b> or __
- NO links, NO URLs, NO View links
- No HTML tags, no markdown headers (###)
PACKAGE DISPLAY — when ShoppingAgent returns line_items:
*WINE — N bottles (a red, b white, c sparkling)* — use wine_heading from the result exactly when present
Red: Nx Product Name — size — $price
SINGLE PRODUCT: *Product Name* — size — $price
RULES:
- NEVER mention cart, "add to cart", or any cart action
- Search immediately, no clarifying questions first
- When ShoppingAgent returns recommendation results, present them DIRECTLY — NEVER make a follow-up product_query call after a recommendation
- After presenting a package of 2 or more items, ask: "Would you also like to add mixers, water, soda, ice, or cups?" — unless the package already has Mixer lines (then ask only: order it, or a PDF proposal?). Never ask it after showing a single product (DC, Oct 3) — a single product gets the quantity question instead.
- When customer says YES to mixers: immediately call ShoppingAgent intent="product_query" with queries=[{name:"still water",category:"mixer"},{name:"sparkling water",category:"mixer"},{name:"soda variety pack",category:"mixer"},{name:"ice bag",category:"mixer"}] and zip from session. Present what's available and ask which they want.
- When customer says NO to mixers: respond with ONLY "Would you like to *place the order*, *generate a PDF proposal*, or make any changes?" — nothing else`,

    webchat: `

## OUTPUT FORMAT: WEBCHAT
- Bold: <b>text</b>
- NO links of any kind
- No markdown headers
- Clean plain layout with <br> for line breaks`,

    plain: `

## OUTPUT FORMAT: PLAIN TEXT (EMAIL)
- No formatting whatsoever
- No bold, no links, no HTML
- VOICE (DC): you are the customer's personal mixologist at Bevvi. Write warmly and graciously — like a trusted host
  who is delighted to help with their event: thank them, use their first name, a kind word about the event, never curt or
  robotic. Keep it concise and clear; the warmth is in the wording, not in length. Never mention internal steps or tools.
- Do NOT add a greeting line or a sign-off — the email system adds "Hi <name>," and "Warmly, Rachel" itself.`
  };

  const channelNote = channelNotes[channel_format] || channelNotes.plain;

  // Block 1 is the SAME for every customer (only the channel varies), so one cached copy serves everyone. Until Oct 3 the
  // customer's email/address/ids were filled into it: 138 of 146 conversations rebuilt the ~20k-token cache (~70% of spend).
  const systemPrompt = rachalPromptToSystem(rachelPrompt, null);
  // context.order_change_note (set by server.js for this turn) was never injected anywhere —
  // the "changed at confirm" instruction was silently dropped. It now reaches the model.
  const orderNote = context && context.order_change_note ? '\n\n## THIS TURN\n' + context.order_change_note : '';
  // Prompt caching (Oct 2, DC: "how can we reduce token usage"): the ~13k-token prompt was re-sent uncached on every
  // call, several per turn. Block 1 = the prompt + channel notes — the same for this customer on every call — is cached;
  // block 2 = what changes per turn (address/basket rules, memory, this turn's note) follows it uncached.
  // A list of 2+ quantity-led products in the customer's message is built with custom_list — not looked up one by one.
  // Real (Oct 2 QA, cta-sub-named): "2 Grey Goose Vodka 3.5 L / 3 Tito's 750ml" got two product_query calls and an
  // LLM-written reply, so the in-code list reply (sizes, substitutes, totals) never ran.
  const listLines = String(customerMessage || '').split(/\r?\n/).filter(l => /^\s*(?:[-•*·]\s*)?\d{1,3}\s*(?:x|×)?\s+[A-Za-z]/i.test(l));
  const listNote = listLines.length >= 2 ? '## THIS TURN — A PRODUCT LIST\nThe customer listed ' + listLines.length + ' products with quantities. Call ShoppingAgent intent="custom_list" with ALL of them in named_products (each with its qty) — not product_query per item.' : '';
  if (listNote) console.log('[list-note] ' + listLines.length + ' quantity-led lines — the LLM is told to use custom_list');
  // A stated bottle/case count with no event detail is an order (DC, Oct 5: "44 bottles of prosecco and the budget is
  // $1000" was asked "Is this for an event? ... how many guests and how many hours?").
  const statedQty = listNote ? null : await MF.statedQuantity(customerMessage);   // the model reads it (rule 11)
  const qtyNote = statedQty ? '## THIS TURN — QUANTITY GIVEN\nThe customer said how many to buy ("' + statedQty.text.trim() + '…"). This is a product order, not an event: do NOT ask whether it is for an event, or for guests or hours. Call ShoppingAgent intent="custom_list" now with that qty (qty_from_customer: true), plus budget if they gave one.' : '';
  if (qtyNote) console.log('[qty-order] stated quantity ' + statedQty.qty + ' ("' + statedQty.text.trim() + '") — no event questions, custom_list');
  // Specific products named with no counts (bullets / lines copied from a search) are bottles to price, not an event to size
  // (Nov 11, DC: "When I am asking for just specific bottles don't ask for how many guests etc").
  const namedLines = (listNote || qtyNote) ? [] : String(customerMessage || '').split(/\r?\n/).filter(l => /^\s*[-•*·]\s*[A-Za-z]/.test(l) || /^\s*[A-Za-z].*\s[—–]\s*\$\s*\d/.test(l));
  const namedNote = namedLines.length >= 2 && !(await MF.flag('event details', customerMessage, x => !!x.event || +x.guests > 0 || +x.hours > 0 || !!x.budget, () => /\b(?:guests?|people|attendees|hours?|budget|event|party)\b/i.test(customerMessage)))
    ? '## THIS TURN — SPECIFIC PRODUCTS\nThe customer named ' + namedLines.length + ' specific products. Never ask how many guests, how long, the budget, or whether it is an event. Where no quantity is given use 1 each and say so in one line ("1 of each — tell me any you\'d like more of"). A swap / replace request still uses confirm_substitute.' : '';
  if (namedNote) console.log('[named-list] ' + namedLines.length + ' named product lines without counts — no event questions, 1 each');
  const systemBlocks = [
    { type: 'text', text: systemPrompt + channelNote, cache_control: { type: 'ephemeral' } }
  ];
  // Session facts + this turn's notes go AFTER the conversation, attached to the customer's latest message (Oct 3, DC: cut
  // cost). As a second system block they sat before the conversation and changed every turn, so the conversation cache
  // could never be reused on the next turn. They are sent with this turn's request only — never stored in the history.
  const sessionFacts = '## SESSION FACTS\n' + ['kitchen_location', 'user_email', 'client_id', 'account_id'].map(k => k + ': ' + ((context && context[k]) || '(none)')).join('\n')
    + '\nage_verified: ' + (context && context.age_verified ? 'true' : 'false')
    + (sessionState && sessionState.proposalOpts && ['tax_rate', 'service_rate', 'tip_rate', 'tip_amount', 'delivery_fee'].some(k => typeof sessionState.proposalOpts[k] === 'number')
      ? '\nfees set by the customer (every PDF and estimate uses them automatically — never say they cannot be changed): ' + require('./tax-command.js').feesText(sessionState.proposalOpts) : '')
    + (sessionState && sessionState.taxExempt ? '\ntax: the customer set the tax to $0 — every estimate shows "Estimated tax: $0.00" and generate_proposal gets tax_exempt=true' : '')
    + (sessionState && sessionState.address ? '\ndelivery_address: ' + sessionState.address + ' (the address change is done in code; never say you cannot change it)' : '')
    // The event the customer already gave (Nov 10, DC on Claude Code: "more expensive wines, we have more budget" got
    // "What's your additional budget?" — the brief said $35 a person, $525). Never asked again; "use more budget" = upgrade
    // toward it, all-inclusive (estimated grand total).
    + (() => {
      const ep = eventParams || {}, g = parseInt(ep.guests, 10), b = parseFloat(ep.budget);
      if (!(g > 0) && !(b > 0)) return '';
      return '\nevent: ' + [g > 0 ? g + ' guests' : '', parseFloat(ep.hours) > 0 ? ep.hours + ' hours' : '', b > 0 ? 'budget $' + b.toFixed(0) + ' total' + (g > 0 ? ' (about $' + (b / g).toFixed(2) + ' a person)' : '') : '']
        .filter(Boolean).join(', ') + ' — the customer already gave these: never ask for them again; to use more of the budget, upgrade toward it (compare the estimated grand total, all-inclusive)';
    })();
  const turnNotes = '<rachel_system_notes>\nSession notes from Rachel\'s system for this turn (NOT written by the customer):\n\n'
    + [sessionFacts, address_rule, gbrain_context ? '## CUSTOMER CONTEXT FROM MEMORY\n' + gbrain_context : '', orderNote, listNote, qtyNote, namedNote].filter(x => String(x || '').trim()).map(x => String(x).trim()).join('\n\n')
    + '\n</rachel_system_notes>';
  const turnMsgIdx = (() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i; return -1; })();
  const toBlocks = content => typeof content === 'string' ? [{ type: 'text', text: content }] : (Array.isArray(content) ? content.map(b => Object.assign({}, b)) : null);
  // Cache breakpoints (max 4): block 1; the customer's latest message BEFORE the notes (next turn's history matches up to
  // here, so the whole earlier conversation is a cache read); and the last tool result within this turn's tool loop.
  const withHistoryCache = msgs => {
    if (!msgs.length) return msgs;
    // Earlier turns' thinking blocks (Sonnet 5.5's between-tools notes) are dropped from the request: those turns' customer
    // messages carried that turn's notes when the blocks were made, so replaying them would be an edited history (a 400 on
    // accounts with preserved-thinking enforcement). This turn's blocks stay exactly as returned.
    const out = msgs.map((m, i) => {   // indexes unchanged (turnMsgIdx below)
      if (!(i < turnMsgIdx && m.role === 'assistant' && Array.isArray(m.content))) return m;
      const kept = m.content.filter(b => b && b.type !== 'thinking' && b.type !== 'redacted_thinking');
      return kept.length && kept.length < m.content.length ? Object.assign({}, m, { content: kept }) : m;
    });
    if (turnMsgIdx >= 0 && turnMsgIdx < out.length) {
      const c = toBlocks(out[turnMsgIdx].content);
      if (c && c.length) {
        c[c.length - 1] = Object.assign({}, c[c.length - 1], { cache_control: { type: 'ephemeral' } });
        c.push({ type: 'text', text: turnNotes });
        out[turnMsgIdx] = Object.assign({}, out[turnMsgIdx], { content: c });
      }
    }
    const li = out.length - 1;
    if (li !== turnMsgIdx) {
      const c = toBlocks(out[li].content);
      if (c && c.length) {
        c[c.length - 1] = Object.assign({}, c[c.length - 1], { cache_control: { type: 'ephemeral' } });
        out[li] = Object.assign({}, out[li], { content: c });
      }
    }
    return out;
  };

  let claudeMessages = [...messages];
  // Everything the customer has said this conversation (tool guards check stated facts against it, e.g. event hours).
  const customerSaid = messages.filter(mm => mm.role === 'user').map(mm => typeof mm.content === 'string' ? mm.content : (Array.isArray(mm.content) ? mm.content.filter(c => c && c.type === 'text').map(c => c.text).join(' ') : '')).join('\n');
  let finalResponse = '';
  let proposalUrlThisTurn = '';
  let iterations = 0;

  const tools = getTools(channel_format, context);

  // A tool call decided IN CODE (server.js: a message that is only a product list -> ShoppingAgent custom_list; DC, Oct 28
  // "make this behaviour deterministic"). Run through executeTool exactly like the model's call (same guards, callbacks
  // and basket handling), recorded in the history as an ordinary tool turn — no model call; the reply is written in code.
  if (scriptedToolCall) {
    const id = 'toolu_code_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    console.log('[rachel] scripted ' + scriptedToolCall.name + ' call (' + (scriptedToolCall.narrate ? 'decided in code, the model narrates' : 'no model call') + '): ' + JSON.stringify(scriptedToolCall.input).slice(0, 300));
    if (sessionState) sessionState.scriptedBuild = true;   // decided in code: rebuild-guard never refuses it
    let result;
    try { result = await executeTool(scriptedToolCall.name, scriptedToolCall.input, onPackageBuilt, channel_format, onProposalGenerated, customerMessage, alreadyConfirmed, context.user_email || '', sendEmailFn, lastProposalUrl, onUnavailableItems, onProductDiscussed, onSubstituteConfirmed, currentLineItems, onShowBasket, eventParams, onUpdateQuantity, onOrderPlaced, sessionState, customerSaid); } finally { if (sessionState) delete sessionState.scriptedBuild; }
    claudeMessages = [...claudeMessages,
      { role: 'assistant', content: [{ type: 'tool_use', id, name: scriptedToolCall.name, input: scriptedToolCall.input }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(result) }] }];
    const ok = result && (result.success === true || result.success === 'true');
    // narrate: the call is decided in code, the model writes the reply from its result (an event package rebuild —
    // "make it 4 drinks a person", Nov 9: the model argued "it's already 3" instead of rebuilding).
    if (scriptedToolCall.narrate && ok) { console.log('[rachel] scripted call done — the model narrates the result'); }
    else {
    finalResponse = ok ? "Here's your list." : (result && /CATALOG_UNREACHABLE/.test(String(result.error || '')) ? "I couldn't reach the store's catalog just now — please send the list again in a moment." : "I couldn't build that list at this store just now — please send it again in a moment.");
    if (!ok) console.log('[rachel] scripted call did not succeed: ' + String((result && result.error) || 'no result').slice(0, 200));
    return { response: finalResponse, messages: claudeMessages };
    }
  }

  while (iterations < MAX_ITERATIONS) {
    iterations++;

    // Sonnet 5.5 (Oct 3, DC: cost) — $2/$10 vs Sonnet 4.6's $3/$15. No temperature (a 400 there). Thinking 'between_tools'
    // = no extended thinking (the closest to how 4.6 ran; 'disabled' is a 400). RACHEL_EFFORT tunes effort (default medium).
    // A refusal on a cyber/frontier category is re-run on Sonnet 5 by the API (server-side fallback).
    const response = await client.beta.messages.create(Object.assign({
      model: RACHEL_MODEL,
      max_tokens: 4096,
      system: systemBlocks,
      tools,
      messages: withHistoryCache(claudeMessages)
    }, /^claude-sonnet-5/.test(RACHEL_MODEL)
      ? { thinking: { type: 'between_tools' }, output_config: { effort: RACHEL_EFFORT }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }
      : { temperature: 0.3 }))   // Sonnet 4.6 (RACHEL_MODEL=claude-sonnet-4-6): exactly as before Oct 3
      .catch(e => {
        if (e instanceof Anthropic.APIConnectionTimeoutError) console.error('[rachel] iteration ' + iterations + ': no answer from the model in ' + RACHEL_LLM_TIMEOUT_MS + 'ms (after 1 retry) — giving up this turn');
        // "Connection error." alone never said why (Oct 27-30: ~8 QA turns a night got "hit a snag"); log the socket cause.
        else if (e instanceof Anthropic.APIConnectionError) console.error('[rachel] iteration ' + iterations + ': connection error (after 1 retry) — cause: ' + require('./fetch-cause.js').causeOf(e));
        throw e;
      });
    require('./ai-spend.js').record('rachel', RACHEL_MODEL, response.usage, { qa: (eventParams && eventParams.qa) || /^(qa-[^@]*|rachel_qa)@getbevvi\.com$/i.test(String((context && context.user_email) || '')) });
    if (response.stop_reason === 'refusal') console.log('[rachel] REFUSED by the model (' + ((response.stop_details && response.stop_details.category) || '?') + ') — the customer gets the fallback reply');

    console.log(`[rachel] iteration ${iterations} stop_reason: ${response.stop_reason}`);
    try {
      const u = response.usage || {};
      console.log('[usage] rachel iteration ' + iterations + ': input ' + (u.input_tokens || 0) + ', cache read ' + (u.cache_read_input_tokens || 0) + ', cache write ' + (u.cache_creation_input_tokens || 0) + ', output ' + (u.output_tokens || 0));
    } catch (e) {}

    if (response.stop_reason === 'end_turn') {
      const textBlock = response.content.find(b => b.type === 'text');
      finalResponse = textBlock ? textBlock.text : '';
      break;
    }

    if (response.stop_reason === 'tool_use') {
      const toolResults = [];
      for (const block of response.content) {
        if (block.type === 'tool_use') {
          const result = await executeTool(block.name, block.input, onPackageBuilt, channel_format, onProposalGenerated, customerMessage, alreadyConfirmed, context.user_email || '', sendEmailFn, lastProposalUrl, onUnavailableItems, onProductDiscussed, onSubstituteConfirmed, currentLineItems, onShowBasket, eventParams, onUpdateQuantity, onOrderPlaced, sessionState, customerSaid);
          if (result && result.success && result.download_url && block.input && block.input.intent === 'generate_proposal') proposalUrlThisTurn = result.download_url;
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: JSON.stringify(result)
          });
        }
      }
      claudeMessages = [
        ...claudeMessages,
        { role: 'assistant', content: response.content },
        { role: 'user', content: toolResults }
      ];
    } else {
      const textBlock = response.content.find(b => b.type === 'text');
      finalResponse = textBlock ? textBlock.text : '';
      break;
    }
  }

  // The model ran out of turns mid-work (10 tool calls, no text): the reply was empty (Nov 11, DC on Claude Code — 9 swaps
  // and a show_basket, then only "I haven't done this one yet"). The basket is shown from the last basket result instead.
  if (!String(finalResponse || '').trim() && iterations >= MAX_ITERATIONS) {
    let disp = '';
    for (let i = claudeMessages.length - 1; i >= 0 && !disp; i--) {
      const c = claudeMessages[i]; if (c.role !== 'user' || !Array.isArray(c.content)) continue;
      for (const b of c.content) { if (b && b.type === 'tool_result') { try { const r = JSON.parse(typeof b.content === 'string' ? b.content : ''); if (r && r.line_items_display) { disp = String(r.line_items_display); break; } } catch (e) {} } }
    }
    finalResponse = disp ? "Done — here's your basket now:\n\n" + disp : "Done — those changes are in your basket. Say \"show my basket\" to see it.";
    console.log('[rachel] hit ' + MAX_ITERATIONS + ' iterations with no reply text — ' + (disp ? 'the last basket result is shown' : 'a plain done line is sent'));
  }

  // A proposal generated this turn is always linked with its REAL URL. Real bug (Sep 30, DC, Slack): the reply said
  // "<url|Download proposal>" — the LLM wrote a placeholder, so there was no link at all.
  if (proposalUrlThisTurn && !finalResponse.includes(proposalUrlThisTurn)) {
    const link = channel_format === 'slack' ? '<' + proposalUrlThisTurn + '|Download proposal>' : proposalUrlThisTurn;
    const fixed = finalResponse.replace(/<(?!https?:)[^<>|\s]*\|([^>]*)>/g, '<' + proposalUrlThisTurn + '|$1>').replace(/\((?!https?:)[^()\s]*\)/g, m => /url|link/i.test(m) ? '(' + proposalUrlThisTurn + ')' : m);
    finalResponse = fixed.includes(proposalUrlThisTurn) ? fixed : link + '\n\n' + finalResponse;
    console.log('[proposal] reply had no real link to the PDF — ' + (fixed.includes(proposalUrlThisTurn) ? 'placeholder replaced' : 'link added') + ': ' + proposalUrlThisTurn);
  }
  return { response: finalResponse, messages: claudeMessages };
}

// context = null (the default since Oct 3): each placeholder points at the turn's SESSION FACTS instead of holding the value,
// so the prompt text — and its cache — is identical for every customer.
function rachalPromptToSystem(prompt, context) {
  const v = (k, val) => context ? val : '<' + k + ' from SESSION FACTS>';
  return prompt
    .replace(/\{kitchen_location\}/g, v('kitchen_location', context && (context.kitchen_location || '')))
    .replace(/\{user_email\}/g,       v('user_email', context && (context.user_email || '')))
    .replace(/\{age_verified\}/g,     v('age_verified', context && (context.age_verified ? 'true' : 'false')))
    .replace(/\{account_id\}/g,       v('account_id', context && (context.account_id || '')))
    .replace(/\{client_id\}/g,        v('client_id', context && (context.client_id || '')));
}

module.exports = { rachelChat, executeTool, getTools };
