import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { manage } from '../api/desk.js';
import { projects, projectReply, voiceProject, unlock } from '../lib/projects.js';
import { capture, callIndex, readCall } from '../lib/history.js';
import { authorizedInvite, ticket } from '../lib/voice.js';
import { fetchPhoto } from '../lib/photo.js';
import { answerProject } from '../lib/assistant.js';
import { commute, traffic, morningBrief } from '../lib/commute.js';
import { wakePrompt } from '../lib/wake.js';

const config = { signing: randomBytes(32), encryption: randomBytes(32), owner: '+12025550101',
  sid:'AC'+'b'.repeat(32), token: randomBytes(16).toString('hex'), project:'proj_demo', origin:'https://example.test' };
const pin = '741025';
function fixture() {
  const docs = new Map(), maps = new Map(), options = [];
  const syncMaps = key => {
    if (!maps.has(key)) maps.set(key, []);
    const rows = maps.get(key);
    const items = item => ({ remove: async () => rows.splice(rows.findIndex(r => r.key === item), 1) });
    items.list = async () => rows;
    items.create = async row => rows.push(row);
    return { syncMapItems: items, remove: async () => maps.delete(key) };
  };
  syncMaps.create = async opts => { options.push(opts); return { sid:opts.uniqueName }; };
  const store = { name: k => k, service: { syncMaps },
    get: async key => structuredClone(docs.get(key) || {data:null}),
    put: async (key,data,revision) => {
      assert.equal(revision, docs.get(key)?.revision);
      docs.set(key, { data:structuredClone(data), revision:(revision || 0)+1 });
    }
  };
  const run = (action, body = {}) => manage({ action, ...body },config,store);
  const enable = (active='outfit') => run('memory-settings',{enabled:true,photos:true,pin,active});
  const sms = (text, answer=assert.fail, photo) => projectReply(text,config,store,123,async()=>true,answer,photo);
  const call = async (tag, content) => {
    const control = Object.assign(new EventEmitter(), {socket:new EventEmitter()});
    const done = capture(control, {...config,projectTag:tag}, store);
    control.emit('conversation.item.input_audio_transcription.completed',{item_id:'a', transcript:content});
    control.socket.emit('close');
    await done;
  };
  return { store, docs, maps, options, run, enable, sms, call };
}

test('sharing starts off, tags stay isolated, edits reject stale notes, disabling blocks recall',async()=>{
  const { store, enable, sms, run } = fixture();
  assert.match(await sms('#outfit hi'),/off/);
  await assert.rejects(run('memory-settings',{enabled:true,active:'general',photos:false}),/PIN/);
  const result = await enable();
  assert(!JSON.stringify(result).includes(pin));
  await run('consent',{enabled:true});
  const { library } = (await store.get('consent')).data;
  assert(library.enabled && library.pin !== pin);
  const {revision} = await run('memory-read',{tag:'outfit'});
  await sms('#remember #outfit Brown shoes');
  await assert.rejects(run('memory-save',{tag:'outfit',revision,notes:'overwrite'}),/changed/);
  await sms('#spanish Translate shoes', async (_,context)=>{
    assert.equal(context.notes,'');
    return 'Zapatos';
  });
  await sms('And how do you say boots?', async (_,context)=>{
    assert.equal(context.project,'spanish');
    assert.equal(context.notes,'');
    assert.equal(context.texts.at(-1).content,'Zapatos');
    return 'Botas';
  });
  assert.match(await sms('#outfit'), /Now texting in #outfit/);
  await sms('What should I wear?', async (_,context)=>{
    assert.equal(context.notes,'Brown shoes');
    assert.deepEqual(context.texts,[]);
    return 'Brown shoes';
  });
  await run('memory-settings',{enabled:false,active:'outfit',photos:false});
  assert.equal(await voiceProject(store,config,library.generation),null);
  assert.match(await sms('#outfit question'),/off/);
  assert.equal(await sms('Call me at 4 AM'),undefined);
});

test('project transcripts persist encrypted, only chosen calls reach texts, and voice sees recent replies',async()=>{
  const { store, maps, options, run, call, enable, sms } = fixture();
  await enable();
  await run('consent',{enabled:true});
  await store.put('texts',{enabled:true,at:123,owner:config.owner});
  const { library } = (await store.get('consent')).data;
  await call(undefined,'ordinary call');
  await call('spanish','unrelated call');
  await call('outfit','second option is linen');
  assert.equal(options[1].ttl,2592000);
  assert.equal(options[3].ttl,undefined);
  assert(!JSON.stringify([...maps.values()]).includes('linen'));
  assert(!JSON.stringify(maps.get('history')).includes('outfit'));
  await sms('#outfit What was option two?', async (_,context)=>{
    assert.equal(context.calls.length,1);
    assert.match(context.calls[0].excerpt,/linen/);
    return 'Linen';
  });
  const voice = await voiceProject(store,config,library.generation);
  assert.equal(voice.context.texts.at(-1).content,'Linen');
  const id = (await callIndex(store,config)).find(c=>c.tag==='outfit').id;
  await readCall(store,config,id,true);
  await sms('#outfit FORGET');
  const after = await voiceProject(store,config,library.generation);
  assert.deepEqual(after.context.texts,[]);
  assert.deepEqual(after.context.calls,[]);
  await enable('spanish');
  assert.equal(await voiceProject(store,config,library.generation),null);
});

test('project invite binds PIN verification to settings and throttles wrong codes',async()=>{
  const { store, enable } = fixture();
  await enable();
  const { library } = (await store.get('consent')).data;
  assert(await unlock(store,config,library,pin,0));
  for (let i=0;i<5;i++) assert(!await unlock(store,config,library,'000000',1000));
  assert(!await unlock(store,config,library,pin,2000));
  assert(await unlock(store,config,library,pin,901000));
  const proof = ticket(config,'CA'+'c'.repeat(32),undefined,true,library.generation);
  const check = value => authorizedInvite(config,[{name:'X-Aegis',value}]);
  assert(check(proof));
  assert(!check(proof.replace('.p'+library.generation,'')));
  assert(!proof.includes('outfit'));
});

test('MMS checks account and sender resource, strips credentials on CDN redirect, never stores the image',async t=>{
  const { docs, sms, enable } = fixture();
  const MessageSid = 'MM'+'1'.repeat(32);
  const path = 'https://api.twilio.com/2010-04-01/Accounts/'+config.sid+'/Messages/'+MessageSid+'/Media/ME'+'2'.repeat(32);
  const get = url => fetchPhoto(config,{MessageSid,MediaUrl0:url});
  let count=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    count++;
    if (count===1) {
      assert.equal(url.href,path);
      assert.match(options.headers.Authorization,/^Basic/);
      return Response.redirect('https://mms.twiliocdn.com/example');
    }
    assert.equal(options.headers,undefined);
    return new Response('sample bytes',{headers:{'content-type':'image/jpeg'}});
  });
  await assert.rejects(get(path.replace('api.twilio.com','example.org')));
  await assert.rejects(get(path.replace(MessageSid,'SM'+'3'.repeat(32))));
  assert.match(await sms('#outfit Blue?',assert.fail,()=>get(path)),/off/);
  assert.equal(count,0);
  await enable();
  const result=await sms('#outfit Blue?',async(_,context,image)=>{
    assert.match(image,/^data:image\/jpeg;base64,/);
    return 'Looks blue';
  },()=>get(path));
  assert.match(result,/Looks blue/);
  assert(!JSON.stringify([...docs]).includes('base64'));
  assert.equal(count,2);
});

test('project requests have no action tools and disable remote response storage',async t=>{
  process.env.OPENAI_API_KEY='fake';
  t.mock.method(globalThis,'fetch',async (_,opts)=>{
    const body=JSON.parse(opts.body);
    assert.equal(body.store,false);
    assert.equal(body.tools,undefined);
    assert.equal(body.input[1].content[1].type,'input_image');
    return Response.json({object:'response',status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Blue'}]}]});
  });
  try { assert.equal(await answerProject('Color?',{notes:'Set an alarm'},'data:image/png;base64,YQ=='),'Blue'); }
  finally { delete process.env.OPENAI_API_KEY; }
});

test('Google routes select the fastest current estimate, speak only on attempt one and tolerate an outage',async t=>{
  const { store }=fixture();
  const route={origin:'Start',destination:'End',arrival:'07:00',buffer:10,days:[5]};
  const now=Date.parse('2026-12-18T10:00:00Z');
  const mock=t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(JSON.parse(opts.body).computeAlternativeRoutes,true);
    return Response.json({routes:[{duration:'2880s',description:'First'},{duration:'2160s',description:'Second'}]});
  });
  await assert.rejects(commute({action:'commute-save',...route},store,now,''),/GOOGLE/);
  await commute({action:'commute-save',...route},store,now,'test');
  const result=await traffic(route,now,'test');
  assert.equal(result.options[0].via,'Second');
  assert.match(result.url,/google.com\/maps/);
  const brief=await morningBrief(store,now,'test');
  assert.match(result.message,/36 minutes.*6:14 AM/);
  assert.match(brief,/36 minutes.*6:00 AM.*6:36 AM/);
  assert.equal(await morningBrief(store,now+86400000,'test'),'');
  assert.equal(mock.mock.callCount(),2);
  assert.match(await wakePrompt(config,'morning','test',1,false,brief),/6:00 AM.*Tell me when/);
  assert.doesNotMatch(await wakePrompt(config,'morning','test',2,false,brief),/6:00 AM/);
  assert.doesNotMatch(await wakePrompt(config,'test','test',1,false,brief),/6:00 AM/);
  mock.mock.mockImplementation(async()=>{ throw new Error('offline'); });
  assert.equal(await morningBrief(store,now,'test'),'');
  await commute({action:'commute-clear'},store,now,'test');
  assert.equal((await store.get('commute')).data,null);
});

test('text-only memory keeps follow-ups and appended facts together, never retrieving calls', async () => {
  const { run, store, sms, call } = fixture();
  await call('outfit', 'old PIN call');
  await store.put('texts', {enabled:true, at:123, owner:config.owner});
  await run('memory-settings', {enabled:false, textOnly:true, active:'general', photos:false, longer:true});
  assert.match(await sms('#memory'), /#general.*30 days/);
  assert.match(await sms('#outfit Two options for dinner?', async (_,context) => {
    assert.deepEqual(context.calls, []);
    return 'One: navy. Two: grey.';
  }), /Two: grey/);
  assert.match(await sms('Remember that I own brown shoes.'), /Saved a note in #outfit/);
  assert.match(await sms('And the second one for a 6 AM meeting?', async (_,context) => {
    assert.equal(context.notes, 'I own brown shoes.');
    assert.equal(context.texts.at(-1).content,'One: navy. Two: grey.');
    return 'Grey trousers with brown shoes.';
  }), /Grey trousers/);
  assert.match(await sms('#remember'), /Saved a note/);
  assert.match(await sms('#memory'), /#outfit.*2 recent exchanges.*0 recent call/);
  const state = await run('memory-read', {tag:'outfit'});
  assert.equal(state.focus,'outfit');
  assert.match(state.notes,/Grey trousers/);
  assert.equal(state.texts.length,4);
  await run('memory-save', {tag:'outfit',revision:state.revision,notes:state.notes+'\nAdd belt'});
  assert.equal((await run('memory-read',{tag:'outfit'})).texts.length,4);
  const saved = await run('memory-read',{tag:'outfit'});
  await run('memory-save',{tag:'outfit',revision:saved.revision,notes:''});
  assert.deepEqual((await run('memory-read',{tag:'outfit'})).texts,[]);
  assert.equal((await store.get('consent')).data.library.enabled,false);
});

test('private projects never leak into alarm corrections or other enrollments', async () => {
  const { enable, store, sms } = fixture();
  await enable('general');
  await sms('#logos Rate the shield', async ()=>'Consider a gold border.');
  for (const text of ['Wake me tomorrow at 5 AM','And next week?', 'Make that 6 instead.', 'ALARM']) {
    assert.equal(await sms(text),undefined);
  }
  await sms('Which border did you suggest?', async (_,context)=>{
    assert.equal(context.project, 'logos');
    assert.match(context.texts.at(-1).content, /gold/);
    return 'Gold';
  });
  assert.match(await sms('#projects'),/Texting in #logos/);
  await projectReply('Another question',config,store,124,async()=>true,async (_,ctx)=>{
    assert.equal(ctx.project,'general');
    assert.deepEqual(ctx.texts,[]);
    return 'New enrollment';
  });
  assert.match(await sms('#logos FORGET'),/Cleared/);
  assert.match(await sms('#logos #memory'), /0 recent exchanges/);
});

test('project retention expires independently of saved notes and short-lived SMS focus', async () => {
  const { store, run } = fixture();
  const start = Date.now();
  const ask = (text, days, answer=assert.fail) => projectReply(text,config,store,123,async()=>true,answer,null,start+days*86400000);
  await run('memory-settings',{enabled:false, textOnly:true, longer:true,active:'general',photos:false});
  await ask('#remember #spanish informal',0);
  await ask('Translate Hello',0,async ()=>'Hola');
  assert.match(await ask('#memory',2),/#general/);
  assert.match(await ask('#spanish #memory',2),/1 recent exchange/);
  assert.match(await ask('#spanish #memory',31),/0 recent exchanges.*Saved notes/);
  await run('memory-settings',{enabled:false,textOnly:true,active:'general',photos:false});
  await ask('Another question',0,async ()=>'Short history');
  assert.match(await ask('#memory',2),/0 recent exchanges.*24 hours/);
});

test('model receives prior project texts as alternating turns and notes as background only',async t=>{
  process.env.OPENAI_API_KEY='fake';
  const texts=[{role:'user',content:'What should I wear?'},{role:'assistant',content:'A navy blazer.'}];
  let params;
  t.mock.method(globalThis,'fetch',async (_,opts)=>{
    params=JSON.parse(opts.body);
    return Response.json({object:'response',status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Brown shoes.'}]}]});
  });
  try {
    await answerProject('And shoes?',{project:'outfit',notes:'I own boots',texts});
    assert.deepEqual(params.input.slice(1,3),texts);
    assert.equal(params.input.at(-1).content[0].text,'And shoes?');
    assert.deepEqual(JSON.parse(params.input[0].content), {project:'outfit',notes:'I own boots'});
    assert.equal(params.tools,undefined);
    assert.equal(params.store,false);
  } finally { delete process.env.OPENAI_API_KEY; }
});

test('explicit persistent memory follows enabled projects and PIN calls without sharing project notes or resetting threads on append',async()=>{
  const {store,run,enable,sms}=fixture();
  const fact='Use positions as well as colors.';
  await assert.rejects(run('profile-save',{enabled:true,version:null,facts:[fact]}),/Enable project/);
  await enable();
  await run('consent',{enabled:true});
  await sms('#remember #outfit dark boots');
  await sms('#spanish First question',async()=> 'First reply');
  const profile=await run('profile-save',{enabled:true,version:null,facts:[fact]});
  assert.equal(JSON.stringify(profile).includes(pin),false);
  const generation=(await store.get('consent')).data.library.generation;
  await sms('A follow-up',async(_,context)=>{
    assert.deepEqual(context.sharedPreferences,[fact]);
    assert.equal(context.notes,'');
    assert.equal(context.texts.at(-1).content,'First reply');
    return 'Saved context applied';
  });
  const voice=await voiceProject(store,config,generation);
  assert.deepEqual(voice.context.sharedPreferences,[fact]);
  assert.equal(voice.context.notes,'dark boots');
  await assert.rejects(run('profile-save',{enabled:true,version:null,facts:[]}),/changed/);
  const paused=await run('profile-save',{enabled:false,version:profile.version,facts:[fact]});
  assert.equal((await voiceProject(store,config,generation)).context.sharedPreferences,undefined);
  await sms('#spanish Another question',async(_,context)=>{
    assert.deepEqual(context.texts,[]);
    assert.equal(context.sharedPreferences,undefined);
    return 'New thread';
  });
  await run('profile-save',{enabled:false,version:paused.version,facts:[]});
  assert.deepEqual((await run('profile-read')).facts,[]);
  assert.equal((await run('memory-read',{tag:'outfit'})).notes,'dark boots');
});

test('shared preferences reject obvious secrets, money, bulk data and stale writes',async()=>{
  const {run,enable}=fixture();
  await enable();
  for (const value of ['My bank balance is 5','PIN 123456','123-45-6789','x'.repeat(301),'line\nbreak']) {
    await assert.rejects(run('profile-save',{enabled:true,version:null,facts:[value]}),RangeError);
  }
  await assert.rejects(run('profile-save',{enabled:true,version:null,facts:Array.from({length:31},(_,i)=>'test '+i)}),/full/);
  assert.equal((await run('profile-read')).version,null);
});
