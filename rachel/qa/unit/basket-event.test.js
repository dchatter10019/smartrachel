// The event kept with a saved basket (basket-event.js; DC, Dec 3: "save with the parameters like number of people
// associated with the event, number of hours, Date and time and the budget").
const assert = require('assert');
const os = require('os'), fs = require('fs'), path = require('path');
process.env.RACHEL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bev-'));
const B = require('../../basket-event.js'), SB = require('../../saved-baskets.js'), ED = require('../../event-date.js');
let n = 0; const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++; };

// eventParams (the build) first, then the fact reader's memo
const st = { eventParams: { guests: 80, hours: 3, budget: 2000 } };
eq(B.remember(st, { guests: 50, event_date: 'December 17, 2026', event_time: '6:00 PM - 9:00 PM' }, ED.normalizeEventDate).sort(), ['event_date', 'event_time', 'guests']);
eq(B.eventOf(st), { guests: 80, hours: 3, budget: 2000, date: 'December 17, 2026', time: '6:00 PM - 9:00 PM' });
eq(B.text(B.eventOf(st)), '80 guests, 3 hours, budget $2,000, December 17, 2026 at 6:00 PM - 9:00 PM');
// a proposal date wins over the memo
eq(B.eventOf(Object.assign({}, st, { savedEventDate: 'January 5, 2027' })).date, 'January 5, 2027');
// per-person budget x guests; nothing known = null
const st2 = {}; B.remember(st2, { guests: 40, budget: { per_person: 35 } });
eq(B.eventOf(st2), { guests: 40, budget: 1400 });
eq(B.eventOf({}), null); eq(B.text(null), '');
eq(B.remember({}, { adds: [{ product: 'X', qty: 2 }] }), []);
// restore: the conversation's own values stay
const st3 = { eventParams: { guests: 100 } };
eq(B.restore(st3, { guests: 80, hours: 3, budget: 2000, date: 'December 17, 2026', time: '6:00 PM' }), ['hours', 'budget', 'date', 'time']);
eq(st3.eventParams, { guests: 100, hours: 3, budget: 2000 }); eq(st3.savedEventDate, 'December 17, 2026');
eq(B.eventOf(st3).time, '6:00 PM');

// saved with the basket; a re-save keeps what the new conversation doesn't give; list shows it
const items = [{ name: "Tito's Handmade Vodka 750 ML", qty: 3, price: 22.99 }];
SB.save('qa-a@getbevvi.com', 'Gala', items, { event: { guests: 80, hours: 3, date: 'December 17, 2026', time: '6:00 PM - 9:00 PM' } });
let r = SB.save('qa-a@getbevvi.com', 'Gala', items, { event: { budget: 2500 } });
eq(r.entry.event, { guests: 80, hours: 3, date: 'December 17, 2026', time: '6:00 PM - 9:00 PM', budget: 2500 });
r = SB.save('qa-a@getbevvi.com', 'Plain', items, { event: null });
eq(r.entry.event, undefined);
const lt = SB.listText('qa-a@getbevvi.com');
assert.ok(/\*Gala\*.*event: 80 guests, 3 hours, budget \$2,500, December 17, 2026 at 6:00 PM - 9:00 PM/.test(lt), lt); n++;
assert.ok(/\*Plain\*(?!.*event:)/.test(lt.split('\n').find(l => /Plain/.test(l))), lt); n++;
assert.ok(/event: 80 guests/.test(SB.choiceText('qa-a@getbevvi.com'))); n++;
// The fact reader's client is kept in the memo (Dec 15: the ezCater forward named "Google/Alphabet Inc."; the subject
// guess "Last Minute" was billed) — never Bevvi, and not part of the saved event.
const stC = {}; eq(B.remember(stC, { client: 'Alphabet Inc', event_date: 'December 16, 2026' }, ED.normalizeEventDate).sort(), ['client', 'event_date']);
eq(stC.eventMemo.client, 'Alphabet Inc'); eq(B.eventOf(stC), { date: 'December 16, 2026' });
eq(B.remember(stC, { client: 'Google' }), ['client']); eq(stC.eventMemo.client, 'Google');
eq(B.remember({}, { client: 'Bevvi' }), []);
console.log('basket-event: ' + n + ' checks passed');
