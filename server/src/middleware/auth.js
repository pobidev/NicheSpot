import jwt from 'jsonwebtoken';

const INSECURE_DEFAULTS = new Set(['', 'change-me', 'any_tring', 'nichospot-dev-secret', 'nichespot-dev-secret-key']);

export function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || '').trim();
  if (process.env.NODE_ENV === 'production' && (!secret || INSECURE_DEFAULTS.has(secret))) {
    throw new Error('JWT_SECRET must be set to a strong non-default secret in production');
  }
  return secret || 'nichespot-dev-secret-key';
}

export function generateToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username },
    getJwtSecret(),
    { expiresIn: '30d' }
  );
}

export function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, getJwtSecret(), (err, decoded) => {
    if (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    req.user = decoded;
    next();
  });
}
