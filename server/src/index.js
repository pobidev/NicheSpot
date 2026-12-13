import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

import db from './db.js';
import { getJwtSecret } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import albumRoutes from './routes/albums.js';
import friendRoutes from './routes/friends.js';
import profileRoutes from './routes/profile.js';
import pushRoutes from './routes/push.js';
import scrobbleRoutes from './routes/scrobble.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function buildCorsOptions() {
  const raw = String(process.env.CORS_ORIGIN || '').trim();
  if (!raw || raw === '*') return {};
  const allowed = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return {
    origin(origin, callback) {
      if (!origin || allowed.includes(origin)) return callback(null, true);
      return callback(new Error('CORS origin not allowed'));
    },
  };
}

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(cors(buildCorsOptions()));
  app.use('/api/profile/import-history', express.json({ limit: '5mb' }));
  app.use('/api/scrobble', express.json({ limit: '2mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'error', error: 'Database unavailable' });
    }
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/albums', albumRoutes);
  app.use('/api/friends', friendRoutes);
  app.use('/api/profile', profileRoutes);
  app.use('/api/push', pushRoutes);
  app.use('/api/scrobble', scrobbleRoutes);

  if (process.env.NODE_ENV === 'production') {
    const localDist = path.join(__dirname, '../../client/dist');
    const dockerDist = path.join(__dirname, '../client/dist');
    const clientDist = fs.existsSync(dockerDist) ? dockerDist : localDist;

    app.use(express.static(clientDist));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    console.error('Unhandled request error:', err?.message || err);
    return res.status(err?.status || 500).json({ error: err?.message || 'Internal server error' });
  });

  return app;
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  // Fail fast in production if JWT_SECRET is missing or insecure
  getJwtSecret();

  const PORT = process.env.PORT || 3000;
  const app = createApp();
  const server = app.listen(PORT, () => {
    console.log(`NicheSpot server running on port ${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down NicheSpot server...`);
    server.close(() => {
      try {
        db.close();
      } catch {
        // DB already closed
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

