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
if (failed) { console.log(failed + ' failed'); process.exit(1); } else console.log('all passed');
