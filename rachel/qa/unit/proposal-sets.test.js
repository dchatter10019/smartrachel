// proposal-sets.js + turn-reader.js proposal_sets / proposal_choice checks (Dec 16, DC: two proposals for different products). No model call.
const PS = require('../../proposal-sets.js');
const TR = require('../../turn-reader.js');
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? '  ✓ ' : '  ✗ ') + label); };

const MIO = { name: 'Mionetto Prosecco - 750 ML', qty: 36, price: 17.04 }, LM = { name: 'La Marca Prosecco - 750 ML', qty: 36, price: 20.89 };
const props = [{ items: [MIO], total: PS.total([MIO]), url: 'https://x/a.pdf', kept: true }, { items: [LM], total: PS.total([LM]), url: 'https://x/b.pdf' }];
const t = PS.replyText(props, { client: 'Liquid Lab NYC', date: 'December 19, 2026', format: 'plain' });
ok('reply: both proposals, totals and links', /Proposal 1 \(the current one\)/.test(t) && /Proposal 2/.test(t) && t.includes('$613.44') && t.includes('$752.04') && t.includes('Download proposal: https://x/b.pdf'));
ok('reply: slack links', PS.replyText(props, { format: 'slack' }).includes('<https://x/a.pdf|Download proposal>'));
ok('choice ask lists both', /Which proposal/.test(PS.choiceAsk(props)) && PS.choiceAsk(props).includes('2. 36x La Marca'));

const b = [MIO];
const m1 = 'Now create a second, separate proposal with 36 bottles of La Marca Prosecco 750 mL instead, so the client can compare. Keep the Mionetto one too.';
const c1 = TR.check({ intents: ['proposal'], proposal_sets: [{ items: [{ name: 'La Marca Prosecco 750 mL', qty: 36, category: 'wine' }] }], keep_current: true }, m1, { basket: b, shown: [] });
ok('check: one new + the kept basket = two proposals', c1.ok && c1.proposal_sets && c1.proposal_sets.sets.length === 1 && c1.proposal_sets.keep_current);
ok('check: a product not in the message is dropped', !TR.check({ intents: ['proposal'], proposal_sets: [{ items: [{ name: 'Veuve Clicquot', qty: 36 }] }], keep_current: true }, m1, { basket: b, shown: [] }).proposal_sets);
ok('check: one proposal alone is not several', /fewer than two/.test(TR.check({ intents: ['proposal'], proposal_sets: [{ items: [{ name: 'La Marca Prosecco', qty: 36 }] }] }, m1, { basket: b, shown: [] }).sets_dropped));
ok('check: keep_current with an empty basket does not count', !TR.check({ intents: ['proposal'], proposal_sets: [{ items: [{ name: 'La Marca Prosecco', qty: 36 }] }], keep_current: true }, m1, { basket: [], shown: [] }).proposal_sets);
ok('check: proposal_choice in range', TR.check({ intents: ['place_order'], proposal_choice: 2 }, 'go with the la marca one', { basket: b, shown: [], proposals: [{}, {}] }).proposal_choice === 2);
ok('check: proposal_choice out of range = 0', TR.check({ intents: ['place_order'], proposal_choice: 3 }, 'the third', { basket: b, shown: [], proposals: [{}, {}] }).proposal_choice === 0);
ok('prompt lists the proposals sent', TR.prompt('x', { proposals: [{ items: [MIO], total: 613.44 }, { items: [LM], total: 752.04 }] }).includes('#2: 36x La Marca Prosecco - 750 ML — $752.04'));

console.log(failed ? failed + ' FAILED' : 'all passed');
process.exit(failed ? 1 : 0);
