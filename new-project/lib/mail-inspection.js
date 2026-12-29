import { gmailEvidence } from './mail.js';
import { secretTopic } from './office.js';
import { mailCandidate, mailExcerpt } from './mail-candidates.js';

// Shared by the interactive reader and the queue. Only eligible messages
// reach the reviewer. Keep skipped secrets separate from provider failures.
export async function inspectPage(config, store, spec, targets) {
  const eligible = targets.filter(row => !secretTopic.test(row.subject));
  const opened = eligible.length ? await gmailEvidence(config, store, eligible, spec.folder) : [];
  const candidates = [], messages = [];
  let truncated = false, failed = 0, protectedCount = targets.length - eligible.length;
  for (const [i, result] of opened.entries()) {
    const value = result.value;
    if (!value) { failed++; continue; }
    if (secretTopic.test(value.text) || value.files.some(name => secretTopic.test(name))) {
      protectedCount++;
      continue;
    }
    const row = eligible[i];
    const item = mailCandidate(row, value, spec);
    if (spec.alternative && spec.senders?.length && spec.terms && !row.exactSender && !item.topicMatch) continue;
    candidates.push(item);
    truncated ||= value.text.length > 10000;
    messages.push({subject:row.subject, from:row.from, received:item.received, files:item.files,
      text:mailExcerpt(value.text, spec.query)});
  }
  return { candidates, messages, truncated, failed, protectedCount,
    bodyError:opened.find(entry => entry.status === 'rejected')?.reason };
}

export function validateAddress(value, messages, road) {
  if (value.length >= 10 && value.length <= 200 && /\d/.test(value) && !/[@/]/.test(value) &&
      (!road || value.split(/\D+/).includes(road)) && messages.some(m => m.text.replace(/\s+/g,' ').trim().includes(value))) {
    return 'I found this address in Gmail — ' + value;
  }
}
