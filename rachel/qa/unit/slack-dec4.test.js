// Dec 4 Slack review (DC, Foodie For All list at 300 Park Ave 10022 + the iCapital order).
let failed = 0;
const t = (label, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log((ok ? '  ✓ ' : '  ✗ ') + label + (ok ? '' : '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want))); };
const { swapPhrase, swapTarget } = require('../../swap-target.js');
const basketLineFor = require('../../basket-line.js');
const reply = '✅ *Kendall-Jackson* swapped.\n\nFor the Jermann Pinot Grigio replacement (6x, 750 mL), here are your options at a similar price:\n\n1. *Zaccagnini Pinot Grigio* — $19.79\n2. *Josh Cellars Pinot Grigio - 750 ML* — $15.39\n\nWhich would you like for the 6 bottles?';
const items = [{ name: 'Santa Margherita Pinot Grigio Alto Adige - 750 ML', qty: 10 }, { name: 'Mezzacorona Pinot Grigio - 1.5 L', label: 'Jermann Pinot Grigio', qty: 6 }];
t('"For the X replacement ... Which would you like?" names X', swapPhrase(reply), { oneOf: false, what: 'Jermann Pinot Grigio' });
t('the stand-in line labeled X is the line (not the first Pinot Grigio)', (swapTarget(reply, items, 'Josh Cellars Pinot Grigio - 750 ML') || {}).name, 'Mezzacorona Pinot Grigio - 1.5 L');
t('basketLineFor reads the label', basketLineFor(items, 'Jermann Pinot Grigio'), 1);
t('an options list with no replacement wording names no line', swapPhrase('Here are some Pinot Grigios:\n1. A\n2. B\nWhich one would you like?'), null);
t('a plain name still finds its line', basketLineFor(items, 'Santa Margherita Pinot Grigio'), 0);
const { SHOW_ASK } = require('../../instructions.js');
t('show asks', ['show me these items', 'show me the basket'].map(x => SHOW_ASK.test(x)), [true, true]);
console.log(failed ? '\nslack-dec4: ' + failed + ' FAILED' : '\nslack-dec4: all passed');
process.exit(failed ? 1 : 0);
