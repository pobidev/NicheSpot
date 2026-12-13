import { Router } from 'express';
import bcrypt from 'bcryptjs';
import db from '../db.js';
import { authenticateToken, generateToken } from '../middleware/auth.js';

const router = Router();

const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;
const MIN_PASSWORD_LENGTH = 6;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = Number(process.env.AUTH_RATE_LIMIT_MAX || 30);

const rateLimitStore = new Map();

export function resetAuthRateLimiter() {
  rateLimitStore.clear();
}

function authRateLimit(req, res, next) {
  if (AUTH_MAX_ATTEMPTS <= 0) return next();

  const key = `${req.ip || 'unknown'}:${req.path}`;
  const now = Date.now();
  const entry = rateLimitStore.get(key);

  if (!entry || now - entry.windowStart >= AUTH_WINDOW_MS) {
    rateLimitStore.set(key, { count: 1, windowStart: now });
    return next();
  }

  if (entry.count >= AUTH_MAX_ATTEMPTS) {
    return res.status(429).json({ error: 'Too many authentication attempts. Please try again later.' });
  }

  entry.count += 1;
  return next();
}

router.post('/register', authRateLimit, (req, res) => {
  try {
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const rawDisplayName = typeof req.body?.display_name === 'string' ? req.body.display_name.trim() : '';

    if (!rawUsername || !password || !rawDisplayName) {
      return res.status(400).json({ error: 'username, password, and display_name are required' });
    }

    if (!USERNAME_RE.test(rawUsername)) {
      return res.status(400).json({
        error: 'Username must be 2-32 characters and contain only letters, numbers, dots, underscores, or hyphens',
      });
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long`,
      });
    }

    if (rawDisplayName.length > 64) {
      return res.status(400).json({ error: 'Display name must be 64 characters or fewer' });
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    const result = db
      .prepare('INSERT INTO users (username, password_hash, display_name) VALUES (?, ?, ?)')
      .run(rawUsername, passwordHash, rawDisplayName);

    const user = { id: result.lastInsertRowid, username: rawUsername, display_name: rawDisplayName, avatar_url: null };
    const token = generateToken(user);

    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'Username already taken' });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/login', authRateLimit, (req, res) => {
  try {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      return res.status(400).json({ error: 'username and password are required' });
    }

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = generateToken(user);
    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        display_name: user.display_name,
        lastfm_username: user.lastfm_username,
        avatar_url: user.avatar_url || null,
      },
    });
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/me', authenticateToken, (req, res) => {
  try {
    const user = db
      .prepare('SELECT id, username, display_name, lastfm_username, avatar_url, created_at FROM users WHERE id = ?')
      .get(req.user.id);

    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch {
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
