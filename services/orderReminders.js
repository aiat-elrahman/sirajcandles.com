import mongoose from 'mongoose';
import Order from '../models/Order.js';
import OrderReminder from '../models/OrderReminder.js';
import { getNotificationSettings } from '../models/NotificationSettings.js';
import { notifyReminder } from './notifier.js';

// "HH:MM" in Cairo time
function cairoNow() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const h = parts.find(p => p.type === 'hour').value;
  const m = parts.find(p => p.type === 'minute').value;
  return `${h === '24' ? '00' : h}:${m}`;
}
export function inQuietHours(start, end) {
  const now = cairoNow();
  if (start === end) return false;
  return start < end ? (now >= start && now < end) : (now >= start || now < end); // handles ranges across midnight
}

let running = false;

export async function checkOrderReminders() {
  if (running) return;
  running = true;
  try {
    const s = await getNotificationSettings();
    if (!s.reminderEnabled) return;
    if (s.quietEnabled && inQuietHours(s.quietStart, s.quietEnd)) return;

    const now = Date.now();
    const firstMs = s.reminderFirstMin * 60000;
    const repeatMs = s.reminderRepeatMin * 60000;
    // The order id contains its creation time, so we don't depend on a createdAt field existing.
    const newest = mongoose.Types.ObjectId.createFromTime(Math.floor((now - firstMs) / 1000));
    const oldest = mongoose.Types.ObjectId.createFromTime(Math.floor((now - 48 * 3600000) / 1000));

    const pending = await Order.find({ status: 'Pending', _id: { $gte: oldest, $lte: newest } }).limit(50);
    for (const order of pending) {
      const id = order._id.toString();
      const rem = await OrderReminder.findOne({ orderId: id });
      const count = rem ? rem.count : 0;
      if (count >= s.reminderMax) continue;
      if (rem && rem.lastAt && now - rem.lastAt.getTime() < repeatMs) continue;
      try {
        // Claim this reminder atomically so it can never be sent twice, even across restarts.
        await OrderReminder.findOneAndUpdate(
          { orderId: id, count },
          { $set: { lastAt: new Date() }, $inc: { count: 1 } },
          { upsert: true }
        );
      } catch (e) { if (e.code === 11000) continue; throw e; }
      const waiting = Math.round((now - order._id.getTimestamp().getTime()) / 60000);
      await notifyReminder(order, count + 1, waiting);
    }
  } catch (e) {
    console.error('Order reminder check failed:', e.message);
  } finally { running = false; }
}

export function startOrderReminders() {
  setTimeout(checkOrderReminders, 20000);          // soon after the server (re)starts or wakes up
  setInterval(checkOrderReminders, 60000);          // then every minute
  console.log('⏰ Order reminders running');
}