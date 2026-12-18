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
  assert.match(brief,/36 minutes.*6:14 AM/);
  assert.equal(await morningBrief(store,now+86400000,'test'),'');
  assert.equal(mock.mock.callCount(),2);
  assert.match(await wakePrompt(config,'morning','test',1,false,brief),/6:14 AM.*Tell me when/);
  assert.doesNotMatch(await wakePrompt(config,'morning','test',2,false,brief),/6:14 AM/);
  assert.doesNotMatch(await wakePrompt(config,'test','test',1,false,brief),/6:14 AM/);
  mock.mock.mockImplementation(async()=>{ throw new Error('offline'); });
  assert.equal(await morningBrief(store,now,'test'),'');
  await commute({action:'commute-clear'},store,now,'test');
  assert.equal((await store.get('commute')).data,null);
});
