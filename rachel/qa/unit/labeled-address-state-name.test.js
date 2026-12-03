// F-0348 (Dec 2, DC on Claude Code): "Address: 2551 Welaunee Blvd. Tallahassee Florida" (no zip, no commas, state written
// out) was read only by the fact reader's model. address-extract.js streetCityState / addressAfterLabel.
const { addressAfterLabel, streetCityState } = require('../../address-extract.js');
let failed = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (ok ? '' : '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)));
}
const brief = 'can you create a menu?\nName of Event: Williams Holiday Party\nContact: Connie Williams (850) 509-8102 cw@hcs.net\n'
  + 'Address: 2551 Welaunee Blvd. Tallahassee Florida\nDate: 12/5/26\nHours: 3.5hr (event starts at 4pm)\nGuests: 90';
eq('labeled brief line, full state name', addressAfterLabel(brief), '2551 Welaunee Blvd, Tallahassee, FL');
eq('two-word state', streetCityState('10 Main Street Albany New York'), '10 Main Street, Albany, NY');
eq('state code, no commas', streetCityState('375 Revere St Revere MA'), '375 Revere St, Revere, MA');
eq('not an address', streetCityState('2 bottles of Tito Nice ok'), null);
eq('unknown state code', streetCityState('5 Broadway Ave Sometown XX'), null);
if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('labeled-address-state-name: all passed');
