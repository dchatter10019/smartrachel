// "Check again" after a not-found search (Nov 30, DC on Slack: "check again" for Kin Euphorics got "I've already searched
// twice" with no new search; the product had been added to the catalog minutes before). True for a short message that
// only asks to look again / says it is in stock now.
'use strict';

const RECHECK = /^(?:(?:can you|could you|pls|please|ok|okay|hmm|no|nope)[,\s]+)*(?:(?:check|search|look|try)(?:\s+(?:it|that|for it|the catalog|the store))?\s+(?:again|once more)|re-?check|re-?search|(?:it|that|they)\s*(?:'s|’s|is|are|was|were|has|have)?\s*(?:just\s+)?(?:been\s+|got\s+|gotten\s+)?(?:added|in stock|back in stock|restocked|available now|there now|on the shelf)|its\s+(?:just\s+)?(?:added|in stock|back in stock|available))\b/i;

function isRecheck(message) {
  const t = String(message || '').replace(/[*_~`]/g, '').trim();
  if (!t || t.split(/\s+/).length > 14 || /\b(?:cart|basket|order|proposal|pdf)\b/i.test(t)) return false;
  return RECHECK.test(t);
}

module.exports = { isRecheck };
