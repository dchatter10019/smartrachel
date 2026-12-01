// Dec 1 (DC on Slack): Slack formatting around an address answer. address-extract.js slackPlain / cleanTyped.
const { slackPlain, cleanTyped, findAddress } = require('../../address-extract.js');
let failed = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (ok ? '' : '\n      got:  ' + JSON.stringify(got) + '\n      want: ' + JSON.stringify(want)));
}
const linked = '<https://www.google.com/maps/search/700+NW+1?entry=gmail&amp;source=g|700 NW 1>st ave, suite 1400, Miami, FL, 33136';
eq('maps link around part of the street keeps its label', slackPlain(linked), '700 NW 1st ave, suite 1400, Miami, FL, 33136');
eq('cleanTyped at the address step keeps the street', cleanTyped(linked, { fromStreet: true }), '700 NW 1st ave, suite 1400, Miami, FL, 33136');
eq('findAddress reads it', findAddress(linked), '700 NW 1st ave, suite 1400, Miami, FL, 33136');
eq('italic address', slackPlain('_380 W 33rd St, New York, NY_'), '380 W 33rd St, New York, NY');
eq('bold street', slackPlain('*425 W 53rd St*, New York, NY 10019'), '425 W 53rd St, New York, NY 10019');
eq('underscore inside an email kept', slackPlain('john_doe@x.com'), 'john_doe@x.com');
eq('plain text unchanged', slackPlain('11 Madison Ave, New York, NY 10010'), '11 Madison Ave, New York, NY 10010');
if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('slack-address-dec1: all passed');
