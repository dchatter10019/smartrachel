// What a customer typed AFTER the delivery time at the "I'll place this as ..." step is a driver note ("5pm, buzzer 4B") —
// unless it is only the time zone or the date ("tomorrow at 4 pm est" saved "est" as the delivery instructions and skipped
// the driver question; Nov 30, DC on Slack, order BEVVI-AI-INFO-20261130-141829). Returns the note, or '' when nothing is left.
'use strict';

const ZONE = /^(?:e|p|c|m|ak|h)(?:s|d)?t\b|^(?:eastern|pacific|central|mountain|alaska|hawaii)(?:\s+(?:standard|daylight))?(?:\s+time)?\b|^(?:est|edt|pst|pdt|cst|cdt|mst|mdt)\b|^(?:ny|nyc|east coast|west coast)\s+time\b|^(?:local\s+time|time)\b/i;
const DATE = /^(?:today|tomorrow|tonight|on\s+\w+day|this\s+\w+day|next\s+\w+day|\w+day|(?:on\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|(?:on\s+)?\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\b/i;
const FILLER = /^(?:please|pls|thanks|thank you|thx|works|is fine|is good|ok|okay)\b[.!]*$/i;

function noteAfterTime(tail) {
  let s = String(tail || '').replace(/^[\s,;.\-—()]+/, '').trim();
  for (let i = 0; i < 6 && s; i++) {
    const m = s.match(ZONE) || s.match(DATE);
    if (!m) break;
    s = s.slice(m[0].length).replace(/^[\s,;.\-—()]+/, '').trim();
  }
  if (!s || FILLER.test(s) || !/[a-z]{2}/i.test(s)) return '';
  return s;
}

module.exports = { noteAfterTime };
