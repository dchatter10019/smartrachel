// The client (company) an email subject names. Real miss (Oct 2, DC's "Goody alcohol order"): only "... - Client"
// subjects were read, so Rachel asked "What is the client or company name?" with the name in the subject.
//   "Drinks quote - Gen II Fund"  -> "Gen II Fund"      (after a separator)
//   "Goody alcohol order"         -> "Goody"            (before an order/request word)
//   "Bar order for Acme Corp"     -> "Acme Corp"        (after "for")
// Returns '' when the subject names no one (e.g. "Drinks order", "Quote request").
const ORDER_WORDS = '(?:alcohol|drinks?|beverages?|bar|wine|liquor|beer|booze|cocktails?|party|event|holiday|office|team|menu)?\\s*(?:order|request|quote|proposal|estimate|needs|list|delivery)';
const GENERIC = /^(?:new|menu|drinks?|beverages?|bar|alcohol|wine|liquor|beer|order|quote|proposal|request|estimate|event|party|our|my|the|a|an|urgent|updated|revised|final|re|fwd?|question|delivery|deliveries|pickup|pick-up|shipment|for|of|to|please|pls|pricing|prices?|info|information|inquiry|enquiry|rfq|quotation|quotes|help|needed|asap)$/i;   // + filler (Dec 3: "Request for a Quote" billed client "Request for a")

function clientFromSubject(subject) {
  // A trailing long number (a ticket / run id: "Menu Request - Liquid Labs QA 12/5 1792052356") is not the client.
  let s = String(subject || '').replace(/^\s*(?:(?:re|fwd?|fw)\s*:\s*)+/i, '').replace(/[\[\]"]/g, '').trim().replace(/\s+#?\d{7,}$/, '');
  if (!s) return '';
  const clean = c => {
    c = String(c || '').replace(/[\s,;:.!?–—-]+$/, '').replace(/^[\s,;:–—-]+/, '').trim();
    const w = c.split(/\s+/).filter(Boolean);
    if (!w.length || w.length > 5 || w.every(x => GENERIC.test(x))) return '';
    if (/^bevvi$/i.test(c)) return '';   // Bevvi is us, never the client
    return c;
  };
  // The last " - " part that is not a date: "Menu Request - Foodie For All Event - Oct 6th" -> Foodie For All (Oct 3: the
  // payment-link email said "your order for Oct 6th"). A trailing "Event" is not part of the client's name.
  const DATEISH = /^(?:(?:mon|tue|wed|thu|fri|sat|sun)\w*,?\s*)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|(?:mon|tue|wed|thu|fri|sat|sun)\w*)$/i;
  const parts = s.split(/\s[-–—|:]\s*/);
  for (let i = parts.length - 1; i >= 1; i--) {
    const p = parts[i].trim();
    if (!p || p.length > 60 || DATEISH.test(p)) continue;
    // A date at the end is not part of the name: "Menu Request - Liquid Labs 12/5" -> Liquid Labs (Oct 13).
    // A leading date is not part of it either: "Bevvi - Nov 14th Delivery" named client "Nov 14th Delivery" (Nov 14, DC email).
    const c = clean(p.replace(/^(?:(?:mon|tue|wed|thu|fri|sat|sun)\w*,?\s+)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s+/i, '').replace(/\s+event$/i, '').replace(/\s+(?:on\s+)?(?:\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?)$/i, '').replace(/\s+event$/i, ''));
    if (c) return c;
    break;
  }
  let m;
  m = s.match(new RegExp('\\bfor\\s+(?:the\\s+)?([A-Z][\\w&\'.]*(?:\\s+[A-Z0-9][\\w&\'.]*){0,4})', ''));
  if (m && clean(m[1])) return clean(m[1]);
  m = s.match(new RegExp('^(.{2,40}?)\\s+' + ORDER_WORDS + '\\b', 'i'));
  // never across a " - " separator or over a date ("Bevvi - Nov 14th Delivery" -> "Bevvi - Nov 14th", Nov 14)
  if (m && /^[A-Z0-9]/.test(m[1]) && !/\s[-–—|:]\s|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\.?\s+\d|\d{1,2}\/\d{1,2}/i.test(m[1]) && clean(m[1])) return clean(m[1]);
  return '';
}

// The client a message body states on its own labeled line: "Client is: Premier 360", "Client: Acme", "Company name - X".
// Real (Oct 29, Sean): the email said "Client is: Premier 360" and the proposal step still asked for the client.
function clientLabeledIn(text) {
  const m = String(text || '').match(/^[ \t>*•-]*(?:client|company|customer|account)(?:\s+name)?\s*(?:is\s*:?|:|-|–)\s*([^\n]{1,60})$/im);
  if (!m) return '';
  const c = m[1].replace(/[\s,;:.!?]+$/, '').trim();
  if (!c || /@|\d{3}[\s.-]?\d{4}/.test(c) || c.split(/\s+/).length > 6 || GENERIC.test(c) || /^(?:tbd|tba|n\/?a|none)$/i.test(c)) return '';
  return c;
}

// The client a FORWARDED customer email names: the forwarded sender's company, from their signature — a line whose words
// spell the sender's email domain ("Eterra Kitchen <https://www.eterrakitchen.com/>" for esthefany@eterrakitchen.com).
// Real (Nov 13, DC forwarding Eterra Kitchen's "New Beverage Order – November 17"): the subject names no client and the
// PDF was billed to "Dipanjan Chatterjee" — the Bevvi forwarder. Free mail and getbevvi.com senders name no company.
function clientFromForward(text) {
  const t = String(text || '').replace(/\r/g, '');
  const fm = t.match(/^\s*\*?From:\*?\s*[^<\n]*<[^@>\s]+@([a-z0-9.-]+\.[a-z]{2,})>/im);
  if (!fm) return '';
  const dom = fm[1].toLowerCase();
  if (/(?:^|\.)getbevvi\.com$/.test(dom)) return '';
  try { if (require('./proposal-email.js').isFreeMail && require('./proposal-email.js').isFreeMail(dom)) return ''; } catch (e) {}
  if (/^(?:gmail|googlemail|yahoo|ymail|outlook|hotmail|live|icloud|me|aol|msn|comcast|proton(?:mail)?)\./.test(dom)) return '';
  const label = dom.split('.').slice(-2, -1)[0];
  for (const raw of t.split('\n')) {
    const l = raw.replace(/<[^>]*>/g, ' ').replace(/[*_]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!l || l.length > 60 || /@|:/.test(l)) continue;
    const compact = l.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (compact === label || (compact.length >= 5 && (label.startsWith(compact) || compact === label.replace(/(?:inc|llc|co|corp|group|hq)$/, '')))) return l.replace(/[.,;]+$/, '');
  }
  return '';
}

module.exports = { clientFromSubject, clientLabeledIn, clientFromForward };
