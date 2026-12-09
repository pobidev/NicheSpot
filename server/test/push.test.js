import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichospot-push-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const { default: db, createRecommendationNotification } = await import('../src/db.js');
const {
  getVapidPublicKey,
  getVapidSubject,
  resetVapidCacheForTests,
  saveSubscription,
  deleteSubscription,
  sendPushToUser,
} = await import('../src/push.js');
const { generateRequestDetails } = await import('web-push');

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUser(username, displayName) {
  const info = db
    .prepare('INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)')
    .run(username, displayName, 'hash');
  return Number(info.lastInsertRowid);
}

test('auto-generates and persists VAPID keys in app_settings with valid Mozilla AutoPush subject', () => {
  const firstKey = getVapidPublicKey();
  assert.ok(typeof firstKey === 'string' && firstKey.length > 20);
  const subject = getVapidSubject();
  assert.ok(!subject.endsWith('.local'), 'VAPID subject must not use .local TLD');

  const reqDetails = generateRequestDetails(
    {
      endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/test-endpoint',
      keys: {
        p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    },
    JSON.stringify({ title: 'Test', body: 'Hello' })
  );
  assert.ok(reqDetails.headers.Authorization.startsWith('vapid '));

  resetVapidCacheForTests();
  const secondKey = getVapidPublicKey();
  assert.equal(secondKey, firstKey);
});

test('saves, reassigns across users, and deletes push subscriptions', () => {
  const alice = createUser('alice', 'Alice');
  const bob = createUser('bob', 'Bob');
  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/device-1',
    keys: { p256dh: 'p256dh-key-1', auth: 'auth-key-1' },
  };

  saveSubscription(alice, sub, 'Android Chrome');
  let row = db.prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint);
  assert.equal(row.user_id, alice);

  // Same device logs in as Bob -> endpoint reassigned
  saveSubscription(bob, sub, 'Android Chrome');
  row = db.prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint);
  assert.equal(row.user_id, bob);

  assert.equal(deleteSubscription(alice, sub.endpoint), 0);
  assert.equal(deleteSubscription(bob, sub.endpoint), 1);
});

test('sendPushToUser delivers payload and cleans up 410/404 subscriptions', async () => {
  const userId = createUser('carol', 'Carol');
  saveSubscription(userId, {
    endpoint: 'https://push.example/ok',
    keys: { p256dh: 'k1', auth: 'a1' },
  });
  saveSubscription(userId, {
    endpoint: 'https://push.example/gone',
    keys: { p256dh: 'k2', auth: 'a2' },
  });
  saveSubscription(userId, {
    endpoint: 'https://push.example/missing',
    keys: { p256dh: 'k3', auth: 'a3' },
  });

  const delivered = [];
  const mockSender = async (sub, body) => {
    if (sub.endpoint.endsWith('/gone')) {
      const err = new Error('Gone');
      err.statusCode = 410;
      throw err;
    }
    if (sub.endpoint.endsWith('/missing')) {
      const err = new Error('Not Found');
      err.statusCode = 404;
      throw err;
    }
    delivered.push({ sub, body: JSON.parse(body) });
  };

  const res = await sendPushToUser(
    userId,
    { title: 'Nueva recomendación', body: 'Test album', url: '/friends', tag: 'rec-1' },
    { sender: mockSender }
  );

  assert.equal(res.sent, 1);
  assert.equal(res.total, 3);
  assert.equal(res.errors.length, 2);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].body.title, 'Nueva recomendación');
  assert.equal(delivered[0].body.url, '/friends');

  const remaining = db
    .prepare('SELECT endpoint FROM push_subscriptions WHERE user_id = ?')
    .all(userId)
    .map((r) => r.endpoint);
  assert.deepEqual(remaining, ['https://push.example/ok']);
});

test('createRecommendationNotification returns true once and false on 2h duplicate', () => {
  const recommender = createUser('dave', 'Dave');
  const listener = createUser('eve', 'Eve');
  const albumId = Number(
    db
      .prepare("INSERT INTO albums (external_id, source, title, artist) VALUES ('ext-1', 'musicbrainz', 'Kid A', 'Radiohead')")
      .run().lastInsertRowid
  );

  const first = createRecommendationNotification({
    recommenderId: recommender,
    listenerId: listener,
    albumId,
    rating: 9,
  });
  const second = createRecommendationNotification({
    recommenderId: recommender,
    listenerId: listener,
    albumId,
    rating: 9,
  });

  assert.equal(first, true);
  assert.equal(second, false);
});
