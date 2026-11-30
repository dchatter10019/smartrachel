// Nov 30 (DC on Slack: Sancerre at 1076 Madison Ave; Ruffino Prosecco at 11 Madison Ave, order BEVVI-AI-INFO-20261130-141829).
const TT = require('../../time-tail.js');
const MP = require('../../multipick.js');
const INS = require('../../instructions.js');
let failed = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want), ok = g === w; if (!ok) failed++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (ok ? '' : '  got ' + g + ', want ' + w));
}
// "tomorrow at 4 pm est": "est" was saved as the delivery instructions
eq('est is a zone', TT.noteAfterTime(' est'), '');
eq('ET.', TT.noteAfterTime(' ET.'), '');
eq('eastern time tomorrow', TT.noteAfterTime(' eastern time tomorrow'), '');
eq('pst, thanks', TT.noteAfterTime(' pst, thanks'), '');
eq('on friday', TT.noteAfterTime(' on Friday'), '');
eq('a real note stays', TT.noteAfterTime(', buzzer 4B'), 'buzzer 4B');
eq('zone then a note', TT.noteAfterTime(' ET, call Diana at the door'), 'call Diana at the door');
eq('"estate" is not a zone', TT.noteAfterTime(' estate gate code 1234'), 'estate gate code 1234');
// pasted option line matched both Ruffino options
const list = 'Yes! Two Ruffino options:\n\n1. *Ruffino Prosecco* — 750 mL — $14.96\n2. *Ruffino Prosecco Rosé* — 750 mL — $15.37\n\nWhich one catches your eye?';
eq('pasted price picks one', MP.matchListedByName('Ruffino Prosecco', [list], '*Ruffino Prosecco* — 750 mL — $14.96').matches.map(o => o.name), ['Ruffino Prosecco']);
eq('pasted rosé price', MP.matchListedByName('Ruffino Prosecco Rosé', [list], 'Ruffino Prosecco Rosé — 750 mL — $15.37').matches.map(o => o.name), ['Ruffino Prosecco Rosé']);
eq('bare name still asks', MP.matchListedByName('Ruffino Prosecco', [list], 'Ruffino Prosecco').matches.length, 2);
eq('no message arg unchanged', MP.matchListedByName('Ruffino Prosecco', [list]).matches.length, 2);
// "I haven't done these yet: • 15 x Nicolas Idiart Sancerre 750ML • want to order" under a list built with a stand-in
const msg = '15 x Nicolas Idiart Sancerre 750ML\n12 x Château Lamour Saint-Émilion Grand Cru Bordeaux 750ML\nwant to order';
const after = [
  { name: 'Cloudy Bay Sauvignon Blanc - 750 ML', label: 'Nicolas Idiart Sancerre 750ML', qty: 15, match: { asked: 'Nicolas Idiart Sancerre 750ML', note: 'not in stock' } },
  { name: 'Chateau Lamour Saint Emilion Grand Cru - 750 ML', label: 'Château Lamour Saint-Émilion Grand Cru Bordeaux 750ML', qty: 12 }];
eq('stand-in line + order intent are handled', INS.unaddressed(INS.splitInstructions(msg), 'Here is your list.', [], after), []);
eq('a line nothing answers is still flagged', INS.unaddressed(['15 x Nicolas Idiart Sancerre 750ML', '2 x Opus One'], 'Here is your list.', [], after.slice(1)).length, 2);
// Order reader, chat mode (the model fills the form; check() keeps only values quoted from the message)
const OR = require('../../order-reader.js');
eq('chat prompt says chat', /THIS IS A CHAT MESSAGE/.test(OR.prompt('tomorrow at 4 pm est', { chat: true, today: 'Monday' })), true);
eq('email prompt unchanged', /THIS IS A CHAT MESSAGE/.test(OR.prompt('x', { today: 'Monday' })), false);
const ck = OR.check({ intent: 'provide_details', delivery: { date: { value: 'tomorrow', from: 'new', quote: 'tomorrow' }, start_time: { value: '5pm', from: 'new', quote: '5pm' }, zone: { value: 'ET', from: 'new', quote: 'ET' } },
  instructions: { value: 'buzzer 4B', from: 'new', quote: 'buzzer 4B' }, on_site: { name: { value: 'Diana', from: 'new', quote: 'call Diana' }, phone: { value: '212-555-0100', from: 'new', quote: '212-555-0100' } } },
  { newText: 'tomorrow 5pm ET, buzzer 4B and call Diana 212-555-0100', earlierTexts: [], rachelTexts: [] });
eq('on-site phone is not the customer phone', [ck.fields.new.phone, ck.fields.new.onsite_phone && ck.fields.new.onsite_phone.value], [undefined, '(212) 555-0100']);
eq('note kept', ck.fields.new.instructions.value, 'buzzer 4B');
const ck2 = OR.check({ intent: 'none', instructions: { value: 'est', from: 'new', quote: 'leave at door' } }, { newText: 'tomorrow at 4 pm est', earlierTexts: [], rachelTexts: [] });
eq('a note not quoted from the message is dropped', ck2.fields.new.instructions, undefined);
if (failed) { console.log(failed + ' failed'); process.exit(1); } else console.log('all passed');
