import express from 'express';
import PushSubscription from '../models/PushSubscription.js';
import Order from '../models/Order.js';
import NotificationSettings, { getNotificationSettings, NOTIFICATION_SETTINGS_ID } from '../models/NotificationSettings.js';
import { authenticateToken, requireAdmin } from '../middleware/authMiddleware.js';
import { resolveTelegram, telegramSend, notifyNewOrder } from '../services/notifier.js';
import { sendPushToAll } from './pushRoutes.js';

const router = express.Router();
router.use(authenticateToken, requireAdmin);

const mask = (t) => (t ? `…${String(t).slice(-4)}` : '');

// GET /api/notifications/status — what is connected right now
router.get('/status', async (req, res) => {
  try {
    const tg = await resolveTelegram();
    const devices = await PushSubscription.countDocuments();
    res.json({
      telegram: { configured: !!(tg.token && tg.chatId), tokenSet: !!tg.token, chatIdSet: !!tg.chatId, source: tg.source, enabled: tg.enabled },
      push: { devices, vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '' },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/notifications/settings — never returns the bot token
router.get('/settings', async (req, res) => {
  try {
    const s = await getNotificationSettings(true);
    const o = s.toObject();
    const tokenSet = !!o.telegramBotToken;
    const tokenMasked = mask(o.telegramBotToken);
    delete o.telegramBotToken;
    res.json({ ...o, telegramTokenSet: tokenSet, telegramTokenMasked: tokenMasked });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const FIELDS = ['telegramEnabled', 'telegramChatId', 'adminUrl', 'customerMessage', 'reminderEnabled', 'reminderFirstMin', 'reminderRepeatMin', 'reminderMax', 'quietEnabled', 'quietStart', 'quietEnd'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// PUT /api/notifications/settings
router.put('/settings', async (req, res) => {
  try {
    const b = req.body || {};
    const set = {};
    for (const k of FIELDS) if (b[k] !== undefined) set[k] = b[k];
    for (const k of ['reminderFirstMin', 'reminderRepeatMin', 'reminderMax']) if (set[k] !== undefined) set[k] = Math.max(1, Math.round(Number(set[k]) || 1));
    if (set.reminderMax !== undefined) set.reminderMax = Math.min(20, set.reminderMax);
    for (const k of ['quietStart', 'quietEnd']) if (set[k] !== undefined && !HHMM.test(set[k])) delete set[k];
    for (const k of ['telegramChatId', 'adminUrl']) if (set[k] !== undefined) set[k] = String(set[k]).trim();
    // Token: only changed when a real new value is sent (empty/masked is ignored), or explicitly cleared.
    if (b.clearTelegramToken === true) set.telegramBotToken = '';
    else if (typeof b.telegramBotToken === 'string' && b.telegramBotToken.trim() && !b.telegramBotToken.includes('…')) set.telegramBotToken = b.telegramBotToken.trim();
    await getNotificationSettings();
    await NotificationSettings.updateOne({ _id: NOTIFICATION_SETTINGS_ID }, { $set: set });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/notifications/telegram-chats — after you send any message to the bot, find the chat id
router.post('/telegram-chats', async (req, res) => {
  try {
    const tg = await resolveTelegram();
    const token = (typeof req.body?.token === 'string' && req.body.token.trim() && !req.body.token.includes('…')) ? req.body.token.trim() : tg.token;
    if (!token) return res.status(400).json({ error: 'Paste the bot token first.' });
    const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) return res.status(400).json({ error: j.description || 'Telegram rejected this token.' });
    const seen = new Map();
    for (const u of j.result || []) {
      const c = (u.message || u.channel_post || u.my_chat_member || {}).chat;
      if (c && !seen.has(c.id)) seen.set(c.id, { id: String(c.id), name: c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || String(c.id), type: c.type });
    }
    res.json({ chats: [...seen.values()] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/notifications/test/:channel  (telegram | push | order)
router.post('/test/:channel', async (req, res) => {
  try {
    const ch = req.params.channel;
    if (ch === 'telegram') {
      const tg = await resolveTelegram();
      if (!tg.token || !tg.chatId) return res.status(400).json({ error: 'Save the bot token and chat ID first.' });
      await telegramSend({ token: tg.token, chatId: tg.chatId, text: '✅ <b>Siraj alerts are connected.</b>\nYou will get new-order alerts here.' });
      return res.json({ success: true });
    }
    if (ch === 'push') {
      const sent = await sendPushToAll({ title: 'Siraj Candles', body: 'Test — this phone will get order alerts 🎉', url: '/admin-upload' });
      return res.json({ success: sent > 0, sent, error: sent > 0 ? undefined : 'No phone is registered yet. Press "Enable on this phone" first.' });
    }
    if (ch === 'order') {
      const fake = { _id: new (await import('mongoose')).default.Types.ObjectId(), totalAmount: 650, customerInfo: { name: 'Test Customer', phone: '01001234567', city: 'Cairo' }, items: [{ name: 'Test candle', quantity: 1 }] };
      return res.json({ success: true, result: await notifyNewOrder(fake) });
    }
    res.status(404).json({ error: 'Unknown channel' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/notifications/pending-count — unconfirmed orders (for the badge)
router.get('/pending-count', async (req, res) => {
  try { res.json({ count: await Order.countDocuments({ status: 'Pending' }) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;