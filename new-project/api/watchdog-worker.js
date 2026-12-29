import { Queue } from '@vercel/queue';
import { privateSettings, storage } from '../lib/private.js';
import { deliverWatch, healthCode } from '../lib/watchdog.js';

const callback = new Queue().handleNodeCallback(async job=>{
  const config = privateSettings();
  if (!config) throw new Error('Monitoring configuration missing');
  await deliverWatch(config,()=>storage(config),job);
},{retry:(_,meta)=>meta.deliveryCount>=8 ? {acknowledge:true} : {afterSeconds:30}});

export default async function handler(req,res) {
  if (req.method !== 'GET') return callback(req,res);
  res.setHeader('Cache-Control','no-store');
  if (!/^Bearer [a-f0-9]{64}$/.test(req.headers.authorization || '')) return res.writeHead(401).end();
  try {
    const config=privateSettings();
    return res.writeHead(await healthCode(config,await storage(config),req.headers.authorization)).end();
  } catch { return res.writeHead(503).end(); }
}
