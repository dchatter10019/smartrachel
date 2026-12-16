// FACT READER — the model UNDERSTANDS the customer's wording, the code ENFORCES (DC, Nov 14: "are the wording being checked
// by the LLM and then interpreted? ... yes do that, but it should be more than just the bottle price"). Real misses the same
// day, all from wordings the code's patterns didn't know: "The wines should not BE more than $15" (Cloudy Bay $37 on the PDF),
// "48 bottles not 48 cases" (same PDF re-sent), "the requested delivery date is* Thursday, November 19th*".
//
// Nov 25 (DC: "can we move all the command parsing to LLM? ... lets make the changes"): this reader runs on EVERY message of real
// content and its reading comes first — bottle price, fees, the proposal client / date, drink rate, guests / hours, drink kinds,
// stock already on hand, brand choices, counted adds, complaint / proposal ask; the code validates and acts, the patterns below
// are the fallback when the model gives no reading, and every disagreement is recorded. (Before Nov 25:)
// The code's own readers stay first (bottle-price.js, tax-command.js, event-date.js, email-subject.js, address-extract.js,
// quote-edits.js): deterministic, tested, logged. This reader runs ONLY when a message plausibly states one of these facts
// (wants()), once per message text (memoized), with a small cached prompt. Where the code found nothing and the model did,
// the model's value is applied through the same code path and the miss is recorded (gap(): [fact-reader] + RACHEL_DATA_DIR/
// self-corrections.jsonl kind reader_gap -> monitor -> nightly fixer adds the wording to the code's reader). Where both found
// a value and they differ, the code's value stands and the disagreement is recorded.
//
// factsFor(text, { qa }) -> Promise<{ bottle_price?, event_date?, client?, delivery_address?, fees?, unit_corrections? } | null>

const fs = require('fs');
const MODEL = process.env.RACHEL_FACT_MODEL || 'claude-sonnet-4-6';

function system(today) {
  return `You read ONE message a customer sent to a beverage-ordering assistant and report the facts the message STATES. Omit every key the message does not state. Never guess, never infer from general knowledge, never fill in defaults.
Keys:
"bottle_price": {"category":"wine"|"spirits","max":number,"min":number} — a price limit or target PER BOTTLE ("the wines should not be more than $15" -> {"category":"wine","max":15,"min":0}; "around $20 a bottle" -> {"max":20,"min":12}; "keep the vodka under $30" -> {"category":"spirits","max":30,"min":0}). NOT a total budget, NOT per person, NOT per case. NOT a product's own price the customer mentions ("I see you have Dark Horse at $10.77 and La Vieille Ferme at $10.99", "the Kim Crawford is $18") — only a LIMIT / target they set (under, up to, no more than, around, max, budget per bottle).
"event_date": "Month D, YYYY" — the date of the event or of the delivery the customer states ("delivery date is Thursday, November 19th"). A date with no year = the next one on or after TODAY. Never an email's sent date (lines like "Date: ..." or "On ... wrote:").
"client": string — the client / company the order or proposal is FOR, only when the message names it as such ("the client is Acme", "this is for Goldman", "bill it to KPMG", "change the company name in the proposal to Foodie For All" -> "Foodie For All", "Change the company name is the proposal to Foodie For All" -> "Foodie For All"). The name ONLY — never the words around it ("the proposal to ...", "should be ..."). Never the sender's own name or signature. Never a drink, brand, winery or producer the message names as the product: "create a proposal for Santa Margherita Prosecco Superiore DOCG Brut — 750 mL?" and "a proposal for Mionetto Prosecco" name the DRINK (no client); "a proposal for Liquid Lab NYC" names the client.
"delivery_address": string — a street address to deliver to, as written (street, city, state, zip if given).
"fees": {"tax_percent":number,"tax_exempt":true,"service_percent":number,"tip_percent":number,"tip_amount":number,"delivery_fee":number} — ONLY fees the customer SETS or changes ("no tax", "service charge 8%", "tip $50", "free delivery" -> delivery_fee 0). Omit fees they only ask about.
"contact": {"name":string,"phone":string,"email":string} — the person the ORDER is for / the on-site or delivery contact, ONLY as the message gives them as such ("First and last Name: Diana Maranzano", "Contact: Jo Lee 212-555-0100", "on-site contact is Mara (862) 252-5077", "the email is x@y.com"). Never the sender's own signature block.
"unit_corrections": [{"product":string,"count":number,"unit":"bottles"|"cans"}] — ONLY a CORRECTION: the customer says a count means single bottles/cans and NOT cases/packs ("we need 48 bottles not 48 cases" -> [{"product":"beer","count":48,"unit":"bottles"}]). An ordinary order line ("Prosecco – 24 bottles") is never one. Nor is a plain count change or keep ("keep the Woodford and LALO at 3", "bump them all to 3", "3x the Ketel One") — only a message that contrasts single bottles / cans with cases / packs.
"guests": number — the head count the message states ("1000 ppl", "for 80 people", "35-40 guests" -> 40).
"hours": number — how long the event runs ("2 hours", "4-7 pm" -> 3).
"event_time": string — the time the EVENT starts, or its start-end range, as clock times ("6-9pm" -> "6:00 PM - 9:00 PM", "starts at 7" -> "7:00 PM", "3 PM-6 PM" -> "3:00 PM - 6:00 PM"); add the time zone only if written. Not a delivery window the customer asks for ("deliver between 1-3pm").
"cheaper": {"kind":string} — the customer asks for a cheaper / less expensive / more affordable option of a kind of drink ("do you have cheaper rose?" -> {"kind":"rose"}; "anything less pricey in tequila?" -> {"kind":"tequila"}). kind = one of: rose, red, white, sparkling, tequila, vodka, gin, rum, whiskey, bourbon, scotch, mezcal, cognac, brandy, beer, seltzer, other. Only a request for a LOWER PRICE: "a different gin", "another option", "something else" with no price wish is NOT cheaper — omit the key. A price LIMIT goes in bottle_price, not here.
"upgrade": {"kind":string,"from":string} — the customer asks for a HIGHER-END / nicer / premium / step-up bottle in place of one they have ("replace the Bacardi with a higher end whiskey" -> {"kind":"whiskey","from":"Bacardi"}; "something nicer than the Josh" -> {"kind":"","from":"Josh"}). from = the product it replaces, in the customer's words.
"budget": {"total":number,"per_person":number} — the event's / order's drinks budget the customer states: a total ("budget is $1,500") or per person ("$35 a person", "6 per person" next to a head count, or answering Rachel's question about the budget). Never a per-bottle price. A bare "N per person" answering a question that asked for the budget is budget.per_person, never drink_rate. The budget is the amount the customer asks to CHANGE TO or wants to spend — never the amount they say it costs or totals at the moment ("now the total is ...", "it is ... now", "not ..."), whichever is higher: "change the budget to $12 a person.. now the total is $18 a person" -> {"per_person":12}; "raise the budget to $40 a person, right now it is $31 a person" -> {"per_person":40}; "make it $25 a head, not $30" -> {"per_person":25}.
"drink_rate": {"per_person":number,"per_hour":boolean} — a drinks-per-person rate the customer states. A "consumption rate" or "N drinks per person" with no hour word is for the WHOLE event (per_hour false): "Your consumption rate was approx 1.5 drinks" -> {"per_person":1.5,"per_hour":false}. per_hour true ONLY when the customer says per hour / an hour / hourly.
"drink_types": ["wine"|"beer"|"seltzer"|"spirits"|"cocktails"|"non_alcoholic"|"mixers"] — the kinds of drinks the customer ASKS to serve or buy in this message. A brand counts as its kind: White Claw / High Noon / Truly = seltzer (never wine), Stella / Yuengling = beer. Stock they already HAVE is not asked for.
"on_hand": [{"name":string,"qty":number,"unit":string}] — products the customer says they (or their client) ALREADY HAVE and do not need to buy ("they already have 7 cases of White Claw + 15 cases of Yuengling" -> [{"name":"White Claw","qty":7,"unit":"cases"},{"name":"Yuengling","qty":15,"unit":"cases"}]).
"brand_choices": [{"type":string,"brands":[string],"qty":number,"size":string}] — ONE list line that offers a choice of brands for one product ("3 1L btls of Bourbon (Woodford / Makers Mark)" -> {"type":"Bourbon","brands":["Woodford","Makers Mark"],"qty":3,"size":"1L"}). The customer wants ONE of them (the first carried), never all.
"adds": [{"product":string,"qty":number,"unit":"bottles"|"cases"|"packs"|"cans"}] — products the customer asks to ADD with a count ("Add 25 bottles of Banshee Cabernet" -> [{"product":"Banshee Cabernet","qty":25,"unit":"bottles"}]). Not a full product list, not a swap.
"complaint": true — the customer says Rachel got something wrong or is unhappy ("you read wrong from the pdf", "that's not what I asked"). Omit otherwise.
"proposal_request": true — the customer asks Rachel to make / send / regenerate a proposal or PDF now. Omit when the message only mentions a proposal. A price question ("estimated price", "what's the total?", "how much is it all?") is NOT a proposal ask.
EVENT BUILD and SEARCH wishes (Dec 5, DC: the model reads every wording; the code only checks and acts):
"event": true — the message describes an event / party / gathering to supply (a head count, "party", "wedding", "happy hour", "open bar", "reception").
"min_bottle_ml": number — the SMALLEST wine / spirit bottle accepted ("750 mL or larger", "at least 1 L", "no 375s", "no half bottles", "full-size bottles only" -> 750).
"exact_bottle_ml": number — ONE bottle size only for the wine / spirits ("use only 750 ml bottles", "1.75 L only", "everything in 750s"). A floor ("or larger") is min_bottle_ml, not this. NOT the size of one named product ("Tito's 750 ml", "let's go with Tito's 750 ml for vodka") — that is that product's size: omit.
"no_wine_types": ["red"|"white"|"rose"|"sparkling"] — wine kinds left OUT ("no sparkling", "skip the bubbly", "don't need champagne" -> sparkling; "only red and white wine" -> rose + sparkling; a drinks list naming only "white wines" with no plain "wine" -> red, rose, sparkling).
"wine_lean": "white"|"red" — more of one wine colour ("more white than red", "mostly white", "white-heavy", "less red" -> white).
"mix_bias": "beer"|"wine"|"spirits"|"beer>wine"|"beer>spirits"|"wine>beer"|"wine>spirits"|"spirits>beer"|"spirits>wine" — a relative wish between drink kinds ("more beer than wine" -> "beer>wine"; "heavy on the spirits", "add more liquor" -> "spirits"). Also the answer to Rachel's "what will your guests drink most?" ("mostly wine" -> "wine", "mostly spirits, then wine" -> "spirits>wine"). Omit when percentages are given (serving_mix).
"serving_mix": {"wine":number,"beer":number,"spirits":number} — what the guests will drink most, as percentages of the kinds in play (seltzer / cider count as beer; cocktails / liquor / mixed drinks as spirits). Stated numbers as given ("60/40 wine to beer", "70% wine"). Words: "even" / "equal" / "no preference" -> equal shares; a kind left out ("no beer", "just wine and spirits") -> 0. A lean with no numbers ("mostly wine", "mostly wine, then beer", "more beer than wine") is NOT serving_mix: put it in mix_bias ("wine", "wine>beer"), the code knows which kinds are in play — never set a kind the customer still wants to 0. Only when the message states a preference.
"excluded_drink_types": ["wine"|"beer"|"spirits"] — kinds of drinks the customer says to leave out ("only beer and wine" -> ["spirits"], "no liquor").
"distinct_bottles": true — the customer wants every bottle of a counted kind to be a DIFFERENT product ("3 reds and 3 whites, all unique bottles", "6 different wines", "no repeats", "each one different", "a variety, no duplicates"). Omit when they only name products or counts.
"size_list_for_event": true — the customer asks to size / scale the listed products for the event (a guest count) instead of keeping the listed quantities ("create a menu for 100 people from this list", "change the quantities", "scale it to 80 guests"). NOT when the customer states the counts they need ("need the following wines: 3x Kendall-Jackson ...", "3 x Tito's") — those quantities are kept: omit.
"beer_styles": ["na"|"pilsner"|"lager"|"ipa"|"pale"|"wheat"|"kolsch"|"stout"|"porter"|"sour"|"amber"|"oktoberfest"|"german"|"mexican"|"light"] — beer styles the customer asks for, in the order written ("a mix of lagers, IPAs and a stout" -> ["lager","ipa","stout"]; "NA beers" -> "na"; "Mexican beers" -> "mexican"; "light beer" -> "light"). A brand alone is not a style.
"spirit_types": ["vodka"|"rum"|"bourbon"|"gin"|"tequila"] — the spirits to serve when the customer names or excludes some (whiskey / rye -> bourbon, mezcal -> tequila; "no vodka" -> the other four; "a bourbon and tequila bar" -> ["bourbon","tequila"]). Omit when they name none.
"spirit_brands": [{"type":"vodka"|"gin"|"rum"|"tequila"|"mezcal"|"bourbon"|"whiskey"|"scotch"|"rye"|"cognac","brand":string}] — a brand chosen FOR a spirit type ("use High West for bourbon" -> {"type":"bourbon","brand":"high west"}).
"mixers": ["cola"|"diet_cola"|"orange"|"cranberry"|"pineapple"|"grapefruit"|"tonic"|"soda_water"|"ginger_ale"|"ginger_beer"|"lemon_lime"|"lemonade"] — mixers asked for ("mixed with coke and oj" -> ["cola","orange"]; "vodka sodas" -> soda_water; Sprite / 7up -> lemon_lime).
"mixers_unnamed": true — mixers / mixed drinks asked for without naming which mixers (not when they say no mixers / they have their own).
"mixed_drinks": true — the guests will drink mixed drinks / highballs / spirits with mixers.
"cocktails": [string] — cocktails named ("Margaritas and Moscow Mules" -> ["Margarita","Moscow Mule"]).
"cocktails_unnamed": true — cocktails asked for without naming any ("we want wine, beer and cocktails", "some cocktails").
"quantity_order": {"qty":number,"text":string} — the customer states HOW MANY bottles / cases / packs to BUY and nothing makes it an event ("44 bottles of prosecco and the budget is $1000" -> {"qty":44,"text":"44 bottles of prosecco"}). A pack size ("the bud light 6 pack") is not a count to buy; "a 12 pack" = qty 1. A list item's NUMBER ("1. Paul Hobbs ...", "2. Ramey ...") is never a count; a list of several products is not quantity_order (omit).
"swaps": [{"from":string,"to":string}] — each swap / replace the customer asks for, in their words ("can we swap the ketel one for titos?" -> [{"from":"ketel one","to":"titos"}]; "replace the Bacardi with Mount Gay" -> [{"from":"Bacardi","to":"Mount Gay"}]). from = what goes OUT, to = what comes IN. "<product> for the <kind>" names the kind's ROLE: the product comes IN in place of the basket's <kind> ("Grey Goose for the vodka and Casamigos for tequila, and Coronas for beer" -> [{"from":"vodka","to":"Grey Goose"},{"from":"tequila","to":"Casamigos"},{"from":"beer","to":"Coronas"}]; "switch Grey Goose for the vodka" -> [{"from":"vodka","to":"Grey Goose"}]). A product already in the order is never "to".
"budget_change": true — the message asks to set, change, raise or lower the total / per-person BUDGET of what is already being quoted or ordered ("change the budget to $15 a person", "increase the budget to $600", "keep it under $2,000 in total"), also next to other changes such as fees. Not a first event brief that states its budget, not a question about what a budget would buy ("what could we get for $15 a person?"), not a per-bottle price.
"item_changes": true — the message also asks to add / remove / swap / replace products (not only a budget / guests / hours change).
"alternatives": true — asks for something similar / comparable / an alternative / a substitute / instead of a product ("something like the La Crema", "use another pinot noir", "not even close").
"replace_with_other": true — wants a product REPLACED by something different, not a cheaper or same-kind reprice ("switch the bud light to something else", "a different brand", "another beer").
"recommendation": true — asks Rachel to recommend / suggest / pick something ("what's good?", "recommend a white wine", "your favorite"). NOT a question about a product the customer names ("do you have Macallan 18?", "is Tito's in stock?", "how much is Veuve?") — that is a search, recommendation omitted.
"place_order": true — asks to place / submit the order or send a payment link now. "let's go with <a product>" chooses that product, not place_order.
"proposal_options": {"hide_subtotals":true,"totals_only":true,"address":"hide"|"show"} — how the proposal / PDF should look. address = "hide" to leave the delivery address off it ("take the delivery address off the proposal"), "show" to put it back. Prices: hide_subtotals = no subtotals ("without subtotals", "hide the subtotal"); totals_only = only the grand total, no fee breakdown ("just the total", "no breakdown", "don't show tax and tip"). ONLY about how a proposal / PDF shows prices — "estimated price" or "what's the total?" asks for a price, omit.
TEXT may be several of the customer's messages joined, oldest first: report what holds now (a later message overrides an earlier one).
TODAY is ${today}. Answer by calling the facts tool once, with only the keys the message states (no keys when it states none).`;
}

// Does this message plausibly state one of the facts? (No call otherwise: "yes", "2", "place the order".)
const MONTHS = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight)\b/i;
// DC, Nov 25 ("can we move all the command parsing to LLM? ... lets make the changes"): every customer message of real content is
// read (not only ones the patterns flag) — a bare pick / yes / number keeps its deterministic path.
function wants(text) {
  const t = String(text || '');
  if (t.replace(/\s+/g, ' ').trim().length < 12) return false;
  if (!/^__/.test(t) && !/^[\d\s,.#&+-]*$/.test(t)) return true;
  return /\$\s?\d/.test(t) || MONTHS.test(t) || /\b(?:bucks|dollars|usd|percent|pct)\b|\d\s*%/i.test(t) || /\b\d{1,2}\/\d{1,2}\b/.test(t)
    || /\b(?:client|company|bill (?:it )?to|address|deliver(?:y|ed)? to|tax|tip|gratuity|service (?:charge|fee)|delivery (?:fee|charge))\b/i.test(t)
    || /\b(?:name|phone|contact|e-?mail|cell|mobile)\b/i.test(t) || /\d{3}\D{0,3}\d{3}\D?\d{4}/.test(t)
    || (/\b(?:bottles?|cans?)\b/i.test(t) && /\b(?:not|instead of|rather than)\b/i.test(t) && /\b(?:cases?|packs?)\b/i.test(t));
}

const num = { type: 'number' };
const TOOL = { name: 'facts', description: 'The facts the customer message states (omit what it does not state).', input_schema: { type: 'object', properties: {
  bottle_price: { type: 'object', properties: { category: { type: 'string', enum: ['wine', 'spirits'] }, max: num, min: num }, required: ['category', 'max'] },
  event_date: { type: 'string', description: 'Month D, YYYY' }, client: { type: 'string' }, delivery_address: { type: 'string' },
  fees: { type: 'object', properties: { tax_percent: num, tax_exempt: { type: 'boolean' }, service_percent: num, tip_percent: num, tip_amount: num, delivery_fee: num } },
  contact: { type: 'object', properties: { name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' } } },
  unit_corrections: { type: 'array', items: { type: 'object', properties: { product: { type: 'string' }, count: num, unit: { type: 'string', enum: ['bottles', 'cans'] } }, required: ['product', 'count', 'unit'] } },
  guests: num, hours: num, event_time: { type: 'string' },
  budget: { type: 'object', properties: { total: num, per_person: num } },
  drink_rate: { type: 'object', properties: { per_person: num, per_hour: { type: 'boolean' } }, required: ['per_person', 'per_hour'] },
  drink_types: { type: 'array', items: { type: 'string', enum: ['wine', 'beer', 'seltzer', 'spirits', 'cocktails', 'non_alcoholic', 'mixers'] } },
  on_hand: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, qty: num, unit: { type: 'string' } }, required: ['name'] } },
  brand_choices: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, brands: { type: 'array', items: { type: 'string' } }, qty: num, size: { type: 'string' } }, required: ['type', 'brands'] } },
  adds: { type: 'array', items: { type: 'object', properties: { product: { type: 'string' }, qty: num, unit: { type: 'string', enum: ['bottles', 'cases', 'packs', 'cans'] } }, required: ['product', 'qty'] } },
  swaps: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } }, upgrade: { type: 'object', properties: { kind: { type: 'string' }, from: { type: 'string' } } }, cheaper: { type: 'object', properties: { kind: { type: 'string', enum: ['rose', 'red', 'white', 'sparkling', 'tequila', 'vodka', 'gin', 'rum', 'whiskey', 'bourbon', 'scotch', 'mezcal', 'cognac', 'brandy', 'beer', 'seltzer', 'other'] } }, required: ['kind'] },
  complaint: { type: 'boolean' }, proposal_request: { type: 'boolean' },
  event: { type: 'boolean' }, min_bottle_ml: num, exact_bottle_ml: num,
  no_wine_types: { type: 'array', items: { type: 'string', enum: ['red', 'white', 'rose', 'sparkling'] } },
  wine_lean: { type: 'string', enum: ['white', 'red'] },
  mix_bias: { type: 'string', enum: ['beer', 'wine', 'spirits', 'beer>wine', 'beer>spirits', 'wine>beer', 'wine>spirits', 'spirits>beer', 'spirits>wine'] },
  serving_mix: { type: 'object', properties: { wine: num, beer: num, spirits: num } },
  excluded_drink_types: { type: 'array', items: { type: 'string', enum: ['wine', 'beer', 'spirits'] } },
  size_list_for_event: { type: 'boolean' }, distinct_bottles: { type: 'boolean' },
  beer_styles: { type: 'array', items: { type: 'string', enum: ['na', 'pilsner', 'lager', 'ipa', 'pale', 'wheat', 'kolsch', 'stout', 'porter', 'sour', 'amber', 'oktoberfest', 'german', 'mexican', 'light'] } },
  spirit_types: { type: 'array', items: { type: 'string', enum: ['vodka', 'rum', 'bourbon', 'gin', 'tequila'] } },
  spirit_brands: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['vodka', 'gin', 'rum', 'tequila', 'mezcal', 'bourbon', 'whiskey', 'scotch', 'rye', 'cognac'] }, brand: { type: 'string' } }, required: ['type', 'brand'] } },
  mixers: { type: 'array', items: { type: 'string', enum: ['cola', 'diet_cola', 'orange', 'cranberry', 'pineapple', 'grapefruit', 'tonic', 'soda_water', 'ginger_ale', 'ginger_beer', 'lemon_lime', 'lemonade'] } },
  mixers_unnamed: { type: 'boolean' }, mixed_drinks: { type: 'boolean' },
  cocktails: { type: 'array', items: { type: 'string' } }, cocktails_unnamed: { type: 'boolean' },
  quantity_order: { type: 'object', properties: { qty: num, text: { type: 'string' } }, required: ['qty', 'text'] },
  place_order: { type: 'boolean' }, proposal_options: { type: 'object', properties: { hide_subtotals: { type: 'boolean' }, totals_only: { type: 'boolean' }, address: { type: 'string', enum: ['hide', 'show'] } } },
  budget_change: { type: 'boolean' }, item_changes: { type: 'boolean' }, alternatives: { type: 'boolean' }, replace_with_other: { type: 'boolean' }, recommendation: { type: 'boolean' } } } };
const memo = new Map();   // text -> { at, p }
async function callModel(text, opts) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const today = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1400, temperature: 0, system: [{ type: 'text', text: system(today), cache_control: { type: 'ephemeral' } }],
        // One forced tool call = one structured answer (free text gave "{}" then "wait, let me reconsider" on "The wines
        // should not be more than $15").
        tools: [TOOL], tool_choice: { type: 'tool', name: 'facts' },
        messages: [{ role: 'user', content: (opts && opts.context ? 'Rachel just asked the customer:\n"""\n' + String(opts.context).slice(0, 600) + '\n"""\nThe customer message answers it.\n\n' : '') + 'Customer message:\n"""\n' + String(text).slice(0, 6000) + '\n"""' }] }),
    });
    const j = await r.json();
    if (!r.ok) { console.log('[fact-reader] model error ' + r.status + ': ' + JSON.stringify(j).slice(0, 160)); return null; }
    try { require('./ai-spend.js').record('fact-reader', MODEL, j.usage, { qa: opts && opts.qa }); } catch (e) {}
    const use = (j.content || []).find(c => c.type === 'tool_use' && c.name === 'facts');
    const facts = use && use.input;
    return facts && typeof facts === 'object' ? facts : null;
  } catch (e) {
    console.log('[fact-reader] no answer (' + (e.name === 'AbortError' ? 'timeout' : e.message) + ') — the code\'s readers alone decide');
    return null;
  } finally { clearTimeout(timer); }
}
// Rachel's message each customer message answers (server.js sets it at the start of every /chat turn, every channel): "6 per
// person" answering "guests, hours and total budget?" is a budget; "mostly wine" answering "what will they drink most?" is the
// mix (Dec 5 staging). Every reader of that message gets it, whoever calls factsFor.
const answering = new Map();
function setContext(text, rachelAsked) {
  const k = String(text || '').trim(), q = String(rachelAsked || '').trim();
  if (!k) return;
  for (const [kk, v] of answering) if (Date.now() - v.at > 15 * 60000) answering.delete(kk);
  if (q) answering.set(k, { q: q.slice(-600), at: Date.now() }); else answering.delete(k);
}
function factsFor(text, opts = {}) {
  const k = String(text || '').trim();
  if (!opts.context && answering.has(k)) opts = Object.assign({}, opts, { context: answering.get(k).q });
  if (!k || (!opts.force && !wants(k))) return Promise.resolve(null);   // force: a short answer the code must read ("even", "2 hours")
  const now = Date.now();
  for (const [kk, v] of memo) if (now - v.at > 15 * 60000) memo.delete(kk);
  const mk = opts.context ? String(opts.context).slice(0, 600) + '\u0000' + k : k;   // the same words answering a question are read with it
  if (!memo.has(mk)) {
    const p = callModel(k, opts).then(f => { if (f && Object.keys(f).length) console.log('[fact-reader] ' + JSON.stringify(f).slice(0, 300)); return f; });
    memo.set(mk, { at: now, p });
  }
  return memo.get(mk).p;
}

// The model's fees in tax-command.js fees() shape (+ tax_exempt).
function feesShape(f) {
  if (!f || typeof f !== 'object') return null;
  const o = {};
  const n = v => (typeof v === 'number' && isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(+v) ? +v : null));
  if (f.tax_exempt === true) o.tax_rate = 0;
  else if (n(f.tax_percent) != null) o.tax_rate = n(f.tax_percent) / 100;
  if (n(f.service_percent) != null) o.service_rate = n(f.service_percent) / 100;
  if (n(f.tip_amount) != null) o.tip_amount = n(f.tip_amount);
  else if (n(f.tip_percent) != null) o.tip_rate = n(f.tip_percent) / 100;
  if (n(f.delivery_fee) != null) o.delivery_fee = n(f.delivery_fee);
  return Object.keys(o).length ? o : null;
}
// The model's bottle price in bottle-price.js read() shape.
// A line that only carries a product's own price — a pasted basket / option line ("3x KJ Chardonnay — $15.74 ea = $47.22",
// "Gaffel Kölsch — 4x 16 OZ — $18.99"). Its price is never a per-bottle limit.
const PRICED_LINE = /\$\s?\d[\d,]*(?:\.\d+)?\s*(?:ea|each|\/(?:bottle|btl|case|pack))\b|=\s*\$\s?\d|^\s*[•*\-]?\s*\d+\s*x\s|\s[—–-]\s*\$\s?\d[\d,]*(?:\.\d+)?\s*\**\s*$/i;
function bottleShape(b, said) {
  if (!b || typeof b !== 'object' || !(+b.max > 0)) return null;
  // Nov 21 (DC, Slack): a brief pasting "3x Le Grand Courtage ... — $23.09 ea" was read as "wine up to $23.09 a bottle" and
  // capped the build. A max that appears ONLY inside such lines is a product's price, not a limit.
  if (said) {
    const v = +b.max, hasV = t => (String(t).match(/\$\s?\d[\d,]*(?:\.\d+)?/g) || []).some(x => Math.abs(parseFloat(x.replace(/[$,\s]/g, '')) - v) < 0.005);
    const lines = String(said).split(/\n/), rest = lines.filter(l => !PRICED_LINE.test(l)).join('\n');
    if (lines.some(l => PRICED_LINE.test(l) && hasV(l)) && !hasV(rest)) { console.log('[fact-reader] bottle_price $' + v + ' NOT used — it is a pasted line\'s own price'); return null; }
  }
  return { category: b.category === 'spirits' ? 'spirits' : 'wine', max: +b.max, min: +b.min > 0 && +b.min < +b.max ? +b.min : 0, said: String(said || '').replace(/\s+/g, ' ').slice(0, 100), via: 'model' };
}

// The code missed (or disagreed with) what the model read: logged and recorded for the nightly fixer.
function gap(field, kind, codeVal, modelVal, ctx = {}) {
  console.log('[fact-reader] ' + (kind === 'missed' ? 'code MISSED ' + field + ' — using the model\'s reading: ' : 'code and model DISAGREE on ' + field + ' — code read ' + JSON.stringify(codeVal) + ', model read: ') + JSON.stringify(modelVal) + ' | ' + JSON.stringify(String(ctx.said || '').slice(0, 120)));
  try {
    const file = require('./data-dir.js').file('self-corrections.jsonl');
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), kind: 'reader_gap', gap: kind, session: ctx.session || '', channel: ctx.channel || '', qa: !!ctx.qa,
      customer_said: String(ctx.said || '').slice(0, 600), issues: [{ field, expected: modelVal, printed: codeVal == null ? null : codeVal, why: kind === 'missed' ? 'the code\'s reader found nothing; the model read it' : 'the code and the model read different values' }], corrected: kind === 'missed' ? ['model reading used'] : [] }) + '\n');
  } catch (e) {}
}

module.exports = { factsFor, setContext, wants, feesShape, bottleShape, gap, system };
