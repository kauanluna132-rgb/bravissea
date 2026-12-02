import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizePhone } from './tiktok.mjs';

const pixelId = '618975987909341';
const sha = value => createHash('sha256').update(value).digest('hex');
const validId = value => /^[0-9a-f-]{36}$/i.test(value || '');
const cookie = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,500}$/.test(value) ? value : '';

export function metaWebEvent(input, id, now, userAgent = '', contact = {}, ip = '', eventName = 'Lead') {
 if (input?.allowed !== true || !validId(id) || !['Lead', 'Contact'].includes(eventName)) return null;
 let page;
 try {
  const url = new URL(input.page);
  if (url.origin !== 'https://bravissea.com.br') return null;
  page = url.origin + url.pathname;
 } catch { return null; }
 const user_data = {};
 const ua = String(userAgent).trim().slice(0, 500);
 if (ua) user_data.client_user_agent = ua;
 if (isIP(ip)) user_data.client_ip_address = ip;
 const email = String(contact.email || '').trim().toLowerCase();
 const phone = normalizePhone(contact.phone);
 if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) user_data.em = [sha(email)];
 if (phone) user_data.ph = [sha(phone.replace(/\D/g, ''))];
 if (email && user_data.em || phone) user_data.external_id = [sha('bravissea:' + (user_data.em ? 'email:' + email : 'phone:' + phone))];
 const fbp = cookie(input.fbp);
 const fbc = cookie(input.fbc);
 if (fbp) user_data.fbp = fbp;
 if (fbc) user_data.fbc = fbc;
 return {
  event_name: eventName,
  event_time: Math.floor(now / 1000),
  event_id: id,
  action_source: 'website',
  event_source_url: page,
  user_data,
 };
}

export function startMeta(db, env = process.env, send = fetch) {
 db.exec(`CREATE TABLE IF NOT EXISTS meta_events (
  id TEXT NOT NULL, event_name TEXT NOT NULL, payload TEXT NOT NULL,
  created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY(id, event_name)
 )`);
 let busy = false;
 async function flush() {
  if (busy || env.META_DATASET_ID !== pixelId || !env.META_CAPI_TOKEN) return;
  busy = true;
  try {
   const now = Date.now();
   db.prepare("UPDATE meta_events SET status='expired',payload='{}' WHERE status='pending' AND created<?").run(now - 48 * 3600000);
   for (const row of db.prepare("SELECT * FROM meta_events WHERE status='pending' AND next_attempt<=? ORDER BY created LIMIT 10").all(now)) {
    try {
     const url = `https://graph.facebook.com/v25.0/${pixelId}/events?access_token=${encodeURIComponent(env.META_CAPI_TOKEN)}`;
     const response = await send(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [JSON.parse(row.payload)] }), signal: AbortSignal.timeout(10000),
     });
     const result = await response.json().catch(() => ({}));
     if (!response.ok || result.error || result.events_received !== 1) throw new Error('Meta rejected event');
     db.prepare("UPDATE meta_events SET status='sent',payload='{}' WHERE id=? AND event_name=?").run(row.id, row.event_name);
    } catch {
     db.prepare('UPDATE meta_events SET attempts=attempts+1,next_attempt=? WHERE id=? AND event_name=?')
      .run(now + Math.min(3600000, 15000 * 2 ** Math.min(row.attempts, 8)), row.id, row.event_name);
     console.error('Meta event pending retry');
    }
   }
  } finally { busy = false; }
 }
 const timer = setInterval(() => void flush(), 15000);
 timer.unref();
 void flush();
 return {
  enqueue(input, id, now, userAgent, contact, ip, eventName = 'Lead') {
   const event = metaWebEvent(input, id, now, userAgent, contact, ip, eventName);
   if (event) db.prepare('INSERT OR IGNORE INTO meta_events(id,event_name,payload,created) VALUES (?,?,?,?)')
    .run(id, eventName, JSON.stringify(event), now);
  },
  flush,
 };
}
