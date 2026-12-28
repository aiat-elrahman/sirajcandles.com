import SiteSettings from '../models/SiteSettings.js';
import { getNotificationSettings } from '../models/NotificationSettings.js';
import { sendPushToAll } from '../routes/pushRoutes.js';

const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Egyptian numbers -> international digits for wa.me links (01001234567 -> 201001234567)
export const waNumber = (raw) => {
  let d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '20' + d.slice(1);
  return d;
};

const shortId = (order) => String(order._id || '').slice(-8).toUpperCase();

export function computeDeposit(total, payment) {
  if (!payment || !payment.depositEnabled) return null;
  const raw = payment.depositType === 'fixed' ? Number(payment.depositValue) : (total * Number(payment.depositValue)) / 100;
  const amount = Math.min(total, Math.max(0, Math.ceil(raw || 0)));
  return { amount, balance: total - amount };
}

function fill(template, vals) {
  return String(template || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (vals[k] !== undefined ? vals[k] : ''));
}

// Resolve the Telegram credentials: admin settings first, Render environment variables as a fallback.
export async function resolveTelegram() {
  const s = await getNotificationSettings(true);
  const token = (s.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (s.telegramChatId || process.env.TELEGRAM_CHAT_ID || '').trim();
  const source = s.telegramBotToken ? 'admin' : (process.env.TELEGRAM_BOT_TOKEN ? 'env' : 'none');
  return { settings: s, token, chatId, source, enabled: s.telegramEnabled !== false };
}

export async function telegramSend({ token, chatId, text, buttons }) {
  const body = { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (buttons && buttons.length) body.reply_markup = { inline_keyboard: buttons };
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.description || `Telegram error ${res.status}`);
  return json;
}

async function buildContext(order) {
  const settings = await getNotificationSettings();
  const site = await SiteSettings.findOne().sort({ updatedAt: -1 }).select('payment');
  const pay = site?.payment || {};
  const total = Number(order.totalAmount || 0);
  const dep = computeDeposit(total, pay);
  const info = order.customerInfo || {};
  const vals = {
    name: info.name || '',
    orderId: shortId(order),
    total: `${total.toFixed(0)} EGP`,
    depositAmount: dep ? `${dep.amount} EGP` : '',
    balanceAmount: dep ? `${dep.balance} EGP` : '',
    instapayNumber: pay.instapayNumber || '',
    instapayName: pay.instapayAccountName || '',
  };
  const wa = waNumber(info.phone);
  const buttons = [];
  if (wa) buttons.push([{ text: '💬 WhatsApp the customer (message ready)', url: `https://wa.me/${wa}?text=${encodeURIComponent(fill(settings.customerMessage, vals))}` }]);
  if (settings.adminUrl) buttons.push([{ text: '📋 Open admin', url: settings.adminUrl }]);
  return { settings, info, total, dep, buttons };
}

function itemsText(order) {
  return (order.items || []).map(i =>
    `  • ${esc(i.name)}${i.variantName ? ` (${esc(i.variantName)})` : ''} × ${i.quantity}`
  ).join('\n');
}

/** New order: Telegram (with the WhatsApp button) + phone push. Never throws. */
export async function notifyNewOrder(order) {
  const result = { telegram: 'skipped', push: 'skipped' };
  try {
    const tg = await resolveTelegram();
    const ctx = await buildContext(order);
    const text =
      `🛍️ <b>NEW ORDER — reply fast!</b>\n\n` +
      `👤 <b>${esc(ctx.info.name || 'Unknown')}</b>\n` +
      `📞 ${esc(ctx.info.phone || '—')}\n` +
      `📍 ${esc(ctx.info.city || '—')}\n\n` +
      `${itemsText(order)}\n\n` +
      `💰 <b>${ctx.total.toFixed(0)} EGP</b>` +
      (ctx.dep ? `  (deposit ${ctx.dep.amount} EGP)` : '') +
      `\n🔖 #${shortId(order)}`;
    if (tg.enabled && tg.token && tg.chatId) {
      try { await telegramSend({ token: tg.token, chatId: tg.chatId, text, buttons: ctx.buttons }); result.telegram = 'sent'; }
      catch (e) { result.telegram = `failed: ${e.message}`; console.error('Telegram alert failed:', e.message); }
    }
    try {
      const n = await sendPushToAll({ title: 'New order 🛍️', body: `${ctx.info.name || 'Someone'} — ${ctx.total.toFixed(0)} EGP`, url: ctx.settings.adminUrl || '/admin-upload' });
      result.push = n > 0 ? 'sent' : 'no devices';
    } catch (e) { result.push = `failed: ${e.message}`; console.error('Push alert failed:', e.message); }
  } catch (e) { console.error('notifyNewOrder error:', e.message); }
  return result;
}

/** Reminder for an order nobody has confirmed yet. Never throws. */
export async function notifyReminder(order, number, minutesWaiting) {
  try {
    const tg = await resolveTelegram();
    const ctx = await buildContext(order);
    const text =
      `⏰ <b>Reminder ${number} — order still NOT confirmed</b>\n` +
      `Waiting ${minutesWaiting} min · every minute you wait, the customer is less likely to pay.\n\n` +
      `👤 <b>${esc(ctx.info.name || 'Unknown')}</b>  📞 ${esc(ctx.info.phone || '—')}\n` +
      `💰 ${ctx.total.toFixed(0)} EGP · #${shortId(order)}`;
    if (tg.enabled && tg.token && tg.chatId) await telegramSend({ token: tg.token, chatId: tg.chatId, text, buttons: ctx.buttons });
    await sendPushToAll({ title: `⏰ Unconfirmed order (${minutesWaiting} min)`, body: `${ctx.info.name || 'Customer'} — ${ctx.total.toFixed(0)} EGP`, url: ctx.settings.adminUrl || '/admin-upload' });
  } catch (e) { console.error('notifyReminder error:', e.message); }
}