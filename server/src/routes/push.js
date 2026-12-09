import { Router } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import {
  getVapidPublicKey,
  saveSubscription,
  deleteSubscription,
  sendPushToUser,
} from '../push.js';

const router = Router();
router.use(authenticateToken);

router.get('/vapid-public-key', (req, res) => {
  try {
    res.json({ publicKey: getVapidPublicKey() });
  } catch (err) {
    console.error('Error getting VAPID public key:', err);
    res.status(500).json({ error: 'Failed to load VAPID public key' });
  }
});

router.post('/subscribe', (req, res) => {
  try {
    const subscription = req.body?.subscription || req.body;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'Invalid push subscription' });
    }
    saveSubscription(req.user.id, subscription, req.get('user-agent') || null);
    res.status(201).json({ success: true });
  } catch (err) {
    console.error('Error saving push subscription:', err);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

router.post('/unsubscribe', (req, res) => {
  try {
    const endpoint = req.body?.endpoint;
    if (!endpoint || typeof endpoint !== 'string') {
      return res.status(400).json({ error: 'endpoint is required' });
    }
    deleteSubscription(req.user.id, endpoint);
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting push subscription:', err);
    res.status(500).json({ error: 'Failed to delete push subscription' });
  }
});

router.post('/test', async (req, res) => {
  try {
    const result = await sendPushToUser(req.user.id, {
      title: 'NichoSpot',
      body: 'Las notificaciones push están activas en este dispositivo.',
      url: '/profile',
      tag: 'push-test',
    });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Error sending test push:', err);
    res.status(500).json({ error: 'Failed to send test push' });
  }
});

export default router;
