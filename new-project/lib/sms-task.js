import { alarmReport, interpretOffice, reviewTask } from './assistant.js';
import { commuteText } from './commute.js';
import { readAgenda, secretTopic } from './office.js';

const compact = value => value.replace(/\s+/g, ' ').trim();
const plain = value => compact(value.replace(/https?:\/\/\S+/gi, '[link omitted]'));

// Bind capabilities to the owner's request before seeing any untrusted results.
// An email or calendar title cannot authorize a new provider, query the public
// web, supply a destination, or reach any handler that changes an account.
export function readTools(plan, text, env, web) {
  const { store, config, settings } = env;
  const tools = new Map();
  for (const name of plan.checks) {
    if (name === 'alarm_status' && /\b(?:alarm|morning call|wake[ -]?up)s?\b/i.test(text)) {
      tools.set(name, () => alarmReport(store, config, Date.now(), /\bnext week\b/i.test(text)));
    }
    if (name === 'commute' && /\b(?:traffic|commute|drive|route|leave|work trip)\b/i.test(text)) {
      tools.set(name, async () => (await commuteText(plan, store)).split('\nGoogle Maps ')[0]);
    }
    if (name === 'agenda' && /\b(?:agenda|calendar|meetings?|appointments?|availability|free|events?)\b/i.test(text)) {
      tools.set(name, async () => {
        const request = await interpretOffice(text, settings, Date.now());
        if (request.action !== 'agenda') return;
        return readAgenda(request, settings, config, store);
      });
    }
    if (name === 'web' && /\b(?:web|online|internet|public|google)\b/i.test(text) && web) tools.set(name, web);
  }
  return tools;
}

export function supported(step, messages, observations) {
  // A citation must literally occur in the result it supports. For combined
  // answers require evidence from each successful check, including Gmail.
  const sources = observations.filter(o => o.result).map(o => [o.result]);
  if (messages.length) sources.push(messages.flatMap(m => [m.subject, m.from, m.text, m.received || '', ...(m.files || [])]));
  const covers = (source, quote) => source.some(value => compact(value).includes(quote));
  const quotes = step.support.map(compact);
  if (!sources.length || !quotes.length ||
      !quotes.every(q => q.length >= 3 && sources.some(source => covers(source,q))) ||
      !sources.every(source => quotes.some(q => covers(source,q)))) return false;
  const values = new Set(sources.flat().join(' ').match(/\d+/g));
  return (step.answer.match(/\d+/g) || []).every(digit => values.has(digit));
}

// All observations are per-request. Only the outer conversation saves a
// bounded SMS reply and short-lived mail references. No provider IDs here.
export async function runTask({ question, text, tools, permitted, mail, deadline }) {
  const observations = [], messages = [], attempts = [];
  let failed = false, answer, clarification, command = mail ? 'search' : 'check', argument;
  if (!mail && !tools.size) return 'Which account or saved schedule should I check?';
  for (let round = 0; round < 7; round++) {
    if (!await permitted()) return;
    if (Date.now() >= deadline) { failed = true; break; }
    if (command === 'check') {
      const name = tools.has(argument) ? argument : tools.keys().next().value;
      if (!name) break;
      const read = tools.get(name);
      tools.delete(name);
      let result;
      try { result = await read(); } catch { /* Report missing evidence separately. */ }
      observations.push({ name, result:result && !secretTopic.test(result) ? result.slice(0, 1000) : '' });
    } else {
      let page;
      try { page = await mail.read(command, argument); }
      catch (error) {
        if (!attempts.length) throw error;
        await mail.failure?.('lookup',error);
        failed = true;
        break;
      }
      if (!page) break;
      if (page.reply) return page.reply;
      attempts.push(page.report);
      messages.push(...page.messages);
      if (mail.list && (page.report.found || (!mail.canPage() && !mail.canRevise()))) break;
    }
    if (!await permitted()) return;
    if (Date.now() >= deadline) { failed = true; break; }
    const current = attempts.at(-1);
    // A failed read or an empty page with a cursor is not a negative result.
    if (current?.more && !messages.length && mail.canPage()) {
      command = 'next';
      continue;
    }
    if (tools.size && !mail && !observations.some(o => o.result)) continue;
    let step;
    try {
      step = await reviewTask({ question, ownerRequest:text, messages, attempts, observations,
        streetAddress:!!mail?.address, remainingChecks:[...tools.keys()],
        canPage:!!mail?.canPage(), canRevise:!!mail?.canRevise() });
    } catch (error) {
      await mail?.failure?.('review',error);
      failed = true;
      break;
    }
    if (!await permitted()) return;
    command = step.action;
    if (command === 'check' && tools.has(step.check)) { argument = step.check; continue; }
    if (tools.size) { command = 'check'; argument = undefined; continue; }
    if (command === 'clarify' && step.answer.trim().endsWith('?') && !secretTopic.test(step.answer)) {
      clarification = plain(step.answer);
      break;
    }
    if (command === 'answer' && step.answer.trim() && !secretTopic.test(step.answer) &&
        supported(step, messages, observations) && (!mail || messages.length && !mail.list)) {
      answer = plain(step.answer);
      if (mail?.address) answer = mail.validateAddress(answer, messages);
      if (answer) break;
    }
    if (command === 'answer' && !mail?.canPage()) { failed = true; break; }
    if (command === 'revise' && mail?.canRevise(step.query)) { argument = step.query; continue; }
    if (mail?.canPage()) { command = 'next'; continue; }
    break;
  }
  if (!await permitted()) return;
  const missing = [...tools.keys(), ...observations.filter(o => !o.result).map(o => o.name)];
  const parts = [];
  if (mail) parts.push(await mail.finish({answer, clarification, failed, messages, attempts}));
  else parts.push(answer || clarification);
  for (const { name, result } of observations) {
    if (!result) continue;
    if (!answer || mail?.address) parts.push(result);
    else if (name === 'web' && result.includes('\nSource ')) parts.push('Source ' + result.split('\nSource ')[1]);
  }
  if (missing.length) parts.push('I couldn’t verify ' + missing.map(name => name.replace('_',' ')).join(', ') + '.');
  return parts.filter(Boolean).join('\n').slice(0, 1450) || 'I couldn’t verify that from the available sources.';
}
