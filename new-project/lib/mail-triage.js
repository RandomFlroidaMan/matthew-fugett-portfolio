// Gmail search finds candidates. These rules independently require multiple
// signals before an inbox message can be changed.
export const promotionAge = 30;
const days = 86400000;
const transactional = /\b(?:invoice|receipt|order confirmation|payment (?:due|received|failed)|(?:new|monthly|ready) statement|statement (?:ready|available)|balance due|past due|appointment (?:reminder|confirmation)|action required|renewal notice)\b/i;
const sensitive = /\b(?:invoice|receipt|bill(?:ing)?|payment|balance|statement|order|shipping|deliver(?:y|ed)|refund|return|purchase|account|security|verification|password|tax|insurance|medical|health|appointment|action required|renewal|subscription|reservation|travel|ticket|school|document|gift card|reward(?:s)? (?:expir\w+|balance))\b/i;
const offer = /\b(?:sale|clearance|limited.time offer|coupon|promo code|shop now|deals?|special offer|flash sale|last chance to save)\b|\d+%\s+off/i;
const automated = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|noreply|billing|payments?|receipts?|invoices?|notifications?|orders?|statements?|newsletter|marketing|promotions?|offers?)(?:[+_.-][a-z0-9_-]+)?$/i;
const safeSystem = new Set(['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'CATEGORY_UPDATES',
  'CATEGORY_PROMOTIONS', 'CATEGORY_FORUMS', 'CATEGORY_SOCIAL', 'CATEGORY_PERSONAL']);

export const triageHeaders = ['From', 'Subject', 'List-Unsubscribe', 'List-Id', 'In-Reply-To', 'References'];
export const triageQueries = {
  check: '-in:sent {subject:invoice subject:receipt subject:"order confirmation" subject:"payment due" subject:"payment received" subject:"payment failed" subject:statement subject:"balance due" subject:"past due" subject:"appointment reminder" subject:"appointment confirmation" subject:"action required" subject:"renewal notice"}',
  trash: 'older_than:' + promotionAge + 'd category:promotions is:unread -is:starred -is:important -in:sent -has:attachment'
};

export function triageGroup(msg, now = Date.now()) {
  const labels = msg.labelIds || [];
  if (!labels.includes('INBOX') || labels.some(label => !safeSystem.has(label))) return;
  const header = name => msg.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value?.trim();
  const subject = header('subject');
  const from = header('from') || '';
  const address = (from.match(/<([^<>]+)>\s*$/)?.[1] || from).match(/^([^@\s]+)@([^@\s]+\.[^@\s]+)$/);
  if (!subject || /^(?:re|fw|fwd)\s*:/i.test(subject) || header('in-reply-to') || header('references') ||
      !address || !automated.test(address[1]) || /^(?:gmail\.com|googlemail\.com|outlook\.com|hotmail\.com|icloud\.com|me\.com|mac\.com|yahoo\.com|aol\.com|proton\.me|protonmail\.com)$/i.test(address[2])) return;

  // A list item categorized as a promotion is a shaky source for billing.
  const bulk = header('list-unsubscribe') || header('list-id');
  if (transactional.test(subject) && !bulk && !labels.includes('CATEGORY_PROMOTIONS')) return 'check';

  const at = Number(msg.internalDate);
  if (Number.isFinite(at) && at > 0 && at < now - promotionAge * days &&
      labels.includes('CATEGORY_PROMOTIONS') && labels.includes('UNREAD') &&
      !labels.includes('STARRED') && !labels.includes('IMPORTANT') &&
      header('list-unsubscribe') && offer.test(subject) && !sensitive.test(subject)) return 'trash';
}
