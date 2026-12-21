// Gmail queries select candidates. Header and label checks decide whether it
// is safe to file a candidate. Uncertain messages stay where they are.
const days = 86400000;
const billing = /\b(?:invoice|receipt|payment (?:due|received|failed)|(?:new|monthly|ready) statement|statement (?:ready|available)|balance due|past due|renewal notice)\b/i;
const sensitive = /\b(?:invoice|receipt|bill(?:ing)?|payment|balance|statement|order|shipping|deliver(?:y|ed)|refund|return|purchase|account|security|verification|password|tax|insurance|medical|health|appointment|action required|renewal|subscription|reservation|travel|ticket|school|document|gift card|reward(?:s)? (?:expir\w+|balance))\b/i;
const offer = /\b(?:sale|clearance|limited.time offer|coupon|promo code|shop now|deals?|special offer|flash sale|last chance to save)\b|\d+%\s+off/i;
const automated = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|noreply|billing|payments?|receipts?|invoices?|notifications?|orders?|statements?|newsletter|marketing|promotions?|offers?)(?:[+_.-][a-z0-9_-]+)?$/i;
const personalDomain = /^(?:gmail\.com|googlemail\.com|outlook\.com|hotmail\.com|icloud\.com|me\.com|mac\.com|yahoo\.com|aol\.com|proton\.me|protonmail\.com)$/i;
const safeSystem = new Set(['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'CATEGORY_UPDATES',
  'CATEGORY_PROMOTIONS', 'CATEGORY_FORUMS', 'CATEGORY_SOCIAL', 'CATEGORY_PERSONAL']);

export const triageHeaders = ['From', 'Subject', 'List-Unsubscribe', 'List-Id', 'In-Reply-To', 'References'];
export const triageQueries = {
  bills: '-in:sent {subject:invoice subject:receipt subject:"payment due" subject:"payment received" subject:"payment failed" subject:statement subject:"balance due" subject:"past due" subject:"renewal notice"}',
  review: 'older_than:30d category:promotions -is:starred -is:important -in:sent -has:attachment',
  flag: 'category:primary -in:sent',
  work: ''
};

const header = (msg, name) => msg.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value?.trim();
export function senderAddress(msg) {
  const from = header(msg, 'from') || '';
  const email = from.match(/<([^<>]+)>\s*$/)?.[1] || from;
  return /^[a-z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email) ? email.toLowerCase() : '';
}

export function triageGroup(msg, now = Date.now(), workDomains = []) {
  const labels = msg.labelIds || [];
  if (!labels.includes('INBOX') || labels.some(label => !safeSystem.has(label))) return;
  const subject = header(msg,'subject');
  const email = senderAddress(msg);
  if (!subject || !email) return;
  const [local,domain] = email.split('@');
  const bulk = header(msg,'list-unsubscribe') || header(msg,'list-id');
  const reply = /^(?:re|fw|fwd)\s*:/i.test(subject) || header(msg,'in-reply-to') || header(msg,'references');
  const protectedMessage = labels.includes('STARRED') || labels.includes('IMPORTANT');
  if (!bulk && labels.includes('CATEGORY_PERSONAL') && personalDomain.test(domain) && !automated.test(local)) return 'flag';
  if (!bulk && !reply && !personalDomain.test(domain) && !labels.includes('CATEGORY_PROMOTIONS') &&
      automated.test(local) && billing.test(subject)) return 'bills';
  if (!bulk && !labels.includes('CATEGORY_PROMOTIONS') && !personalDomain.test(domain) &&
      workDomains.some(work => domain === work || domain.endsWith('.' + work))) return 'work';
  const at = Number(msg.internalDate);
  if (!reply && !protectedMessage && !personalDomain.test(domain) && automated.test(local) &&
      Number.isFinite(at) && at > 0 && at < now - 30 * days && labels.includes('CATEGORY_PROMOTIONS') &&
      header(msg,'list-unsubscribe') && offer.test(subject) && !sensitive.test(subject)) return 'review';
}

export function shouldArchive(msg, group) {
  const labels = msg.labelIds || [];
  if (group === 'flag' || labels.includes('STARRED') || labels.includes('IMPORTANT')) return false;
  return group === 'review' || !labels.includes('UNREAD');
}
