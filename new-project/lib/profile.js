import { randomUUID } from 'node:crypto';
import { change } from './private.js';

// Personal facts are owner-authored. No model or provider output can write here.
const sharing = data => !!(data?.library?.enabled || data?.library?.textOnly);
const standard = () => ({enabled:false, version:null, facts:[]});
const sensitive = /\b(?:bank(?:ing)?|account (?:number|balance)|routing number|bills?|balances?|budget|paycheck|auto[ -]?(?:pay|draft)|credit card|debit card|mortgage|spending|finance|financial|password|passcode|pin|one.time code|verification code|api key|secret|social security|ssn)\b|[$€£]|\d(?:[ -]?\d){6,}/i;
function validate(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 300 || /[\p{Cc}\p{Cf}]/u.test(text)) {
    throw new RangeError('Use a single line of 1–300 characters for each memory.');
  }
  if (sensitive.test(text)) throw new RangeError('Keep financial details and secrets out of shared memory.');
  return text.trim();
}
function snapshot(data) {
  return {...(data?.profile || standard()), sharing:sharing(data), calls:!!(data?.enabled && data?.library?.enabled)};
}

function withProfile(data, enabled, facts) {
  if (enabled && !sharing(data)) throw new RangeError('Enable project memory for texts or PIN calls and texts first.');
  if (facts.length > 30 || Buffer.byteLength(JSON.stringify(facts)) > 6500) {
    throw new RangeError('Shared memory is full. Shorten or remove a few entries.');
  }
  // Appending a fact preserves the current conversation. Retiring a fact
  // invalidates cached replies that might otherwise bring it back.
  const old = data?.profile;
  const reset = old?.enabled && (!enabled || old.facts.some(fact=>!facts.includes(fact)));
  const epoch = reset ? randomUUID() : old?.epoch;
  return {...data,profile:{enabled,version:randomUUID(),epoch,facts}};
}

export async function profilePanel(body, store) {
  if (body.action === 'profile-read') return snapshot((await store.get('consent')).data);
  if (body.action !== 'profile-save' || !Array.isArray(body.facts) || typeof body.enabled !== 'boolean') {
    throw new RangeError('Check the shared memory settings.');
  }
  const facts = [...new Set(body.facts.map(validate))];
  return snapshot(await change(store,'consent',data=>{
    if ((data?.profile?.version ?? null) !== body.version) throw new RangeError('Shared memory changed. Reload it before editing.');
    return withProfile(data,body.enabled,facts);
  }));
}

export function profileVersion(data) {
  return data?.profile?.epoch ? '/profile/' + data.profile.epoch : '';
}

export function sharedFacts(data) {
  if (sharing(data) && data.profile?.enabled && data.profile.facts.length) {
    return {sharedPreferences:data.profile.facts};
  }
  return {};
}

export async function saveSharedText(text, store, enrolled) {
  const match = /^(?:please\s+)?(?:remember|save)\s+(?:this\s+)?(?:across (?:all )?(?:my )?projects|in (?:my )?shared memory)(?:\s+that)?[,: ]+(.+)$/iu.exec(text);
  if (!match || text.includes('?')) return;
  if (!await enrolled()) return;
  try {
    const fact = validate(match[1]);
    const saved = await change(store,'consent',data=>{
      if (!sharing(data) || !data.profile?.enabled) throw new RangeError('Shared memory is paused. Enable it in Calls & chats first.');
      const facts = data.profile.facts;
      if (facts.some(value=>value.toLowerCase() === fact.toLowerCase())) return;
      return withProfile(data,true,[...facts,fact]);
    });
    return saved ? 'Saved in shared memory across projects.' : 'That’s already in shared memory.';
  } catch (error) {
    if (error instanceof RangeError) return error.message;
    throw error;
  }
}
