import { deliverCheckin } from '../lib/checkins.js';
import { deliverResearch } from '../lib/mail-research.js';
import { deliverAlert } from '../lib/mail-alerts.js';
import { Queue, QueueClient } from '@vercel/queue';
import { privateSettings, storage } from '../lib/private.js';
import { deliver } from '../lib/wake.js';

const queue = new Queue();
export default queue.handleNodeCallback(async job => {
  const config = privateSettings();
  if (!config) return;
  try {
    if (job?.kind === 'checkin') return await deliverCheckin(config,()=>storage(config),job);
    if (job?.kind === 'gmail-research') return await deliverResearch(config, () => storage(config), job);
    if (job?.kind === 'gmail-alert') return await deliverAlert(config, () => storage(config), job);
    await deliver(config, () => storage(config), job, Date.now(), job?.attempt === 0 || job?.attempt === -1 ? new QueueClient() : undefined);
  } catch {
    throw new Error('Wake-up delivery unavailable');
  }
}, {
  retry: (_, meta) => meta.deliveryCount >= 6 ? { acknowledge: true } : { afterSeconds: 10 }
});
