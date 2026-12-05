// Web push to linked phones. VAPID keys are generated once and kept in the
// local config; each subscription belongs to a device and dies with it.
import * as webpush from 'web-push';
import { loadConfig, updateConfig } from './config.js';

export function vapidPublicKey() {
  let cfg = loadConfig();
  if (!cfg.push.publicKey) {
    const keys = webpush.generateVAPIDKeys();
    cfg = updateConfig((c) => { c.push.publicKey = keys.publicKey; c.push.privateKey = keys.privateKey; });
  }
  return cfg.push.publicKey;
}

export function saveSubscription(deviceId, sub) {
  if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw Object.assign(new Error('Invalid push subscription'), { status: 400 });
  }
  updateConfig((c) => {
    const d = c.remote.devices.find((x) => x.id === deviceId);
    if (d) d.push = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  });
}

export async function pushAll({ title, body, url = '/', tag }) {
  const cfg = loadConfig();
  const targets = cfg.remote.devices.filter((d) => d.push);
  if (!cfg.remote.enabled || !targets.length || !cfg.push.privateKey) return;
  webpush.setVapidDetails(cfg.push.subject, cfg.push.publicKey, cfg.push.privateKey);
  const payload = JSON.stringify({ title, body, url, tag });
  const dead = [];
  await Promise.all(targets.map((d) => webpush.sendNotification(d.push, payload, { TTL: 3600 }).catch((e) => {
    if (e.statusCode === 404 || e.statusCode === 410) dead.push(d.id);
    else console.error('[push]', d.name, e.statusCode || e.message);
  })));
  if (dead.length) updateConfig((c) => { for (const d of c.remote.devices) if (dead.includes(d.id)) d.push = null; });
}
