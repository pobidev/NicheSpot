import { generateVAPIDKeys, setVapidDetails, sendNotification } from 'web-push';
import db from './db.js';

let cachedVapid = null;

function getOrCreateVapidKeys() {
  if (cachedVapid) return cachedVapid;

  const envPublic = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPrivate = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:noreply@nichospot.app';

  let publicKey = envPublic;
  let privateKey = envPrivate;

  if (!publicKey || !privateKey) {
    const storedPublic = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('vapid_public_key')?.value;
    const storedPrivate = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('vapid_private_key')?.value;

    if (storedPublic && storedPrivate) {
      publicKey = storedPublic;
      privateKey = storedPrivate;
    } else {
      const generated = generateVAPIDKeys();
      publicKey = generated.publicKey;
      privateKey = generated.privateKey;
      const upsert = db.prepare(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      );
      upsert.run('vapid_public_key', publicKey);
      upsert.run('vapid_private_key', privateKey);
    }
  }

  setVapidDetails(subject, publicKey, privateKey);
  cachedVapid = { publicKey, privateKey, subject };
  return cachedVapid;
}

export function resetVapidCacheForTests() {
  cachedVapid = null;
}

export function getVapidPublicKey() {
  return getOrCreateVapidKeys().publicKey;
}

export function getVapidSubject() {
  return getOrCreateVapidKeys().subject;
}

export function saveSubscription(userId, subscription, userAgent = null) {
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;

  if (!endpoint || typeof endpoint !== 'string' || !p256dh || !auth) {
    throw new Error('Invalid push subscription payload');
  }

  db.prepare(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = excluded.user_id,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_agent = excluded.user_agent,
       updated_at = datetime('now')`
  ).run(userId, endpoint, p256dh, auth, userAgent || null);
}

export function deleteSubscription(userId, endpoint) {
  if (!endpoint || typeof endpoint !== 'string') return 0;
  const info = db
    .prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?')
    .run(userId, endpoint);
  return info.changes;
}

export async function sendPushToUser(userId, payload, { sender = null } = {}) {
  try {
    const subs = db
      .prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?')
      .all(userId);

    if (subs.length === 0) return { sent: 0, total: 0, errors: [] };

    getOrCreateVapidKeys();
    const sendFn = sender || ((sub, body) => sendNotification(sub, body));
    const serialized = JSON.stringify({
      title: payload.title || 'NichoSpot',
      body: payload.body || '',
      url: payload.url || '/',
      tag: payload.tag || undefined,
      icon: payload.icon || '/icon-192.png',
    });

    const errors = [];
    const results = await Promise.allSettled(
      subs.map(async (row) => {
        try {
          await sendFn(
            {
              endpoint: row.endpoint,
              keys: { p256dh: row.p256dh, auth: row.auth },
            },
            serialized
          );
          return true;
        } catch (err) {
          const status = err?.statusCode || null;
          const detail = String(err?.body || err?.message || err).trim().slice(0, 180);
          if (status === 404 || status === 410) {
            db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(row.id);
          } else {
            console.warn(`Push send failed for user ${userId} (sub ${row.id}, status ${status}):`, detail);
          }
          errors.push({ statusCode: status, message: detail });
          return false;
        }
      })
    );

    const sent = results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
    return { sent, total: subs.length, errors };
  } catch (err) {
    console.warn(`sendPushToUser error for user ${userId}:`, err?.message || err);
    return { sent: 0, total: 0, errors: [{ statusCode: null, message: String(err?.message || err) }] };
  }
}

export function getUserDisplayName(userId) {
  const row = db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(userId);
  return row?.display_name || row?.username || 'Un amigo';
}
