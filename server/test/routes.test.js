import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichespot-routes-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.JWT_SECRET = 'test-secret-for-routes-suite';
process.env.AUTH_RATE_LIMIT_MAX = '10';

const { default: db } = await import('../src/db.js');
const { createApp } = await import('../src/index.js');
const { resetAuthRateLimiter } = await import('../src/routes/auth.js');

const app = createApp();
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

test.after(() => {
  server.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function registerUser(username, password, displayName = username) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, display_name: displayName }),
  });
  return { status: res.status, body: await res.json() };
}

test('GET /api/health returns 200 ok with security headers', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const body = await res.json();
  assert.equal(body.status, 'ok');
});

test('POST /api/auth/register validates username and password strength', async () => {
  resetAuthRateLimiter();

  const badUser = await registerUser('a', 'secret123', 'Short');
  assert.equal(badUser.status, 400);

  const badChars = await registerUser('bad user!', 'secret123', 'Invalid');
  assert.equal(badChars.status, 400);

  const shortPass = await registerUser('valid_user', '12345', 'Valid');
  assert.equal(shortPass.status, 400);

  const ok = await registerUser('alice_ok', 'secret123', 'Alice');
  assert.equal(ok.status, 201);
  assert.ok(ok.body.token);
  assert.equal(ok.body.user.username, 'alice_ok');
});

test('GET /api/albums/feed returns 200 and respects friend privacy settings', async () => {
  resetAuthRateLimiter();

  const u1 = await registerUser('feed_viewer', 'secret123', 'Viewer');
  const u2 = await registerUser('feed_friend', 'secret123', 'Friend');
  const u3 = await registerUser('feed_private', 'secret123', 'PrivateFriend');

  assert.equal(u1.status, 201);
  assert.equal(u2.status, 201);
  assert.equal(u3.status, 201);

  db.prepare("INSERT INTO friendships (user_id, friend_id, status) VALUES (?, ?, 'accepted')").run(
    u1.body.user.id,
    u2.body.user.id
  );
  db.prepare("INSERT INTO friendships (user_id, friend_id, status) VALUES (?, ?, 'accepted')").run(
    u1.body.user.id,
    u3.body.user.id
  );

  // u3 hides recent activity; u2 hides ratings
  db.prepare('UPDATE users SET privacy_settings = ? WHERE id = ?').run(
    JSON.stringify({ show_recent_activity: false }),
    u3.body.user.id
  );
  db.prepare('UPDATE users SET privacy_settings = ? WHERE id = ?').run(
    JSON.stringify({ show_recent_activity: true, show_ratings: false }),
    u2.body.user.id
  );

  const albumId = Number(
    db
      .prepare(
        "INSERT INTO albums (external_id, source, title, artist, year) VALUES ('mb-feed-1', 'musicbrainz', 'OK Computer', 'Radiohead', '1997')"
      )
      .run().lastInsertRowid
  );

  db.prepare(
    "INSERT INTO user_albums (user_id, album_id, status, rating, note) VALUES (?, ?, 'listened', 10, 'Masterpiece')"
  ).run(u2.body.user.id, albumId);
  db.prepare(
    "INSERT INTO user_albums (user_id, album_id, status, rating, note) VALUES (?, ?, 'listened', 9, 'Secret')"
  ).run(u3.body.user.id, albumId);

  const feedRes = await fetch(`${baseUrl}/api/albums/feed`, {
    headers: { Authorization: `Bearer ${u1.body.token}` },
  });
  assert.equal(feedRes.status, 200);
  const items = await feedRes.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].username, 'feed_friend');
  assert.equal(items[0].title, 'OK Computer');
  assert.equal(items[0].rating, null);
  assert.equal(items[0].note, null);
});

test('scrobble read endpoints respect show_recent_activity privacy unless owner token is sent', async () => {
  resetAuthRateLimiter();
  const privToken = 'owner-scrobble-token-privacy';
  const u = await registerUser('private_scrobbler', 'secret123', 'Private');
  assert.equal(u.status, 201);

  db.prepare('UPDATE users SET scrobble_token = ?, privacy_settings = ? WHERE id = ?').run(
    privToken,
    JSON.stringify({ show_recent_activity: false }),
    u.body.user.id
  );

  const anonRes = await fetch(`${baseUrl}/api/scrobble/1/user/private_scrobbler/listens`);
  assert.equal(anonRes.status, 403);

  const ownerRes = await fetch(`${baseUrl}/api/scrobble/1/user/private_scrobbler/listens`, {
    headers: { Authorization: `Token ${privToken}` },
  });
  assert.equal(ownerRes.status, 200);
});

test('auth rate limiter returns 429 after exceeding max attempts', async () => {
  resetAuthRateLimiter();
  let lastStatus = 0;
  for (let i = 0; i < 11; i++) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nobody', password: 'wrongpassword' }),
    });
    lastStatus = res.status;
  }
  assert.equal(lastStatus, 429);
  resetAuthRateLimiter();
});
