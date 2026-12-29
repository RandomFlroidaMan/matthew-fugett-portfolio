// Keep potentially useful words near the end of long threads in the excerpt.
// Untrusted markup and file data never enter the presentation layer.
const words = text => (text || '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [];
const date = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',year:'numeric'});

export function mailExcerpt(text, topic) {
  if (text.length <= 10000) return text;
  const keys = new Set(words(topic));
  const chunks = text.match(/[\s\S]{1,2400}/gu) || [];
  const ranked = chunks.map((chunk,index) => ({
    index, score:[...new Set(words(chunk))].filter(word => keys.has(word)).length
  })).sort((a,b) => b.score - a.score);
  const chosen = new Set([0]);
  for (const {index} of ranked) {
    chosen.add(index);
    if (chosen.size === 4) break;
  }
  return [...chosen].sort((a,b)=>a-b).map(index => chunks[index]).join('\n[…]\n').slice(0,10000);
}

export function mailCandidate(row, evidence, spec) {
  const files = evidence.files || [];
  const received = Number.isFinite(evidence.at) && Math.abs(evidence.at) <= 8640000000000000 ? date.format(evidence.at) : '';
  const terms = new Set(words(spec.query));
  const matches = text => [...new Set(words(text))].filter(word => terms.has(word)).length;
  // A common word in an ad is weak evidence. Outside the requested sender
  // group, require the topic together in one field, including joined spelling.
  const topicMatch = !!spec.terms && [row.subject,...files,evidence.text].some(field => {
    const phrase = ' ' + words(field).join(' ') + ' ';
    const has = value => phrase.includes(' ' + words(value).join(' ') + ' ');
    return spec.terms.variants.some(variant => has(variant.join(' '))) && spec.terms.extra.every(has);
  });
  const sender = row.exactSender;
  const score = (sender ? 3 : 0) + matches(row.subject) * 2 + matches(files.join(' ')) * 3 + (files.length ? 1 : 0);
  return {row, received, files, score, topicMatch};
}

export function candidateList(items) {
  return items.map(({row,received,files},i) => {
    const line = [received, row.from.slice(0,48), row.subject.slice(0,70)].filter(Boolean).join(' · ');
    const file = files.length ? ' — ' + files[0].slice(0,75) + (files.length > 1 ? ' +' + (files.length-1) : '') : '';
    return (i+1) + '. ' + line + file;
  }).join('\n');
}
