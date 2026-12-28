import mongoose from 'mongoose';

// One document holds every alert setting. Fixed _id => it can never be duplicated.
export const NOTIFICATION_SETTINGS_ID = new mongoose.Types.ObjectId('000000000000000000000002');

const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, default: NOTIFICATION_SETTINGS_ID },

  // Telegram (the main phone alert)
  telegramEnabled: { type: Boolean, default: true },
  telegramBotToken: { type: String, default: '', select: false },   // SECRET: never returned by normal queries
  telegramChatId:   { type: String, default: '' },

  // Where the "open admin" button points
  adminUrl: { type: String, default: '' },

  // The ready-to-send WhatsApp message behind the one-tap button in each alert.
  // Tokens: {{name}} {{orderId}} {{total}} {{depositAmount}} {{balanceAmount}} {{instapayNumber}} {{instapayName}}
  customerMessage: {
    type: String,
    default: 'أهلاً {{name}} 🤍 شكراً لطلبك من سراج كاندلز (طلب #{{orderId}}).\nلتأكيد الطلب برجاء تحويل العربون {{depositAmount}} على إنستاباي: {{instapayNumber}} ({{instapayName}}) وإرسال صورة التحويل هنا.'
  },

  // Repeat reminders for orders still "Pending"
  reminderEnabled:   { type: Boolean, default: true },
  reminderFirstMin:  { type: Number, default: 10, min: 1 },   // first reminder after this many minutes
  reminderRepeatMin: { type: Number, default: 20, min: 1 },   // then every this many minutes
  reminderMax:       { type: Number, default: 4, min: 1, max: 20 },

  // Optional quiet hours for reminders only (new-order alerts always come through). Cairo time.
  quietEnabled: { type: Boolean, default: false },
  quietStart:   { type: String, default: '00:00' },
  quietEnd:     { type: String, default: '08:00' },
}, { timestamps: true });

const NotificationSettings = mongoose.models.NotificationSettings || mongoose.model('NotificationSettings', schema);
export default NotificationSettings;

// Fetch (or create) the single settings document. Pass true to also load the secret token.
export async function getNotificationSettings(withToken = false) {
  let q = NotificationSettings.findById(NOTIFICATION_SETTINGS_ID);
  if (withToken) q = q.select('+telegramBotToken');
  let doc = await q;
  if (!doc) {
    try { doc = await NotificationSettings.create({ _id: NOTIFICATION_SETTINGS_ID }); }
    catch (e) { if (e.code !== 11000) throw e; }
    q = NotificationSettings.findById(NOTIFICATION_SETTINGS_ID);
    if (withToken) q = q.select('+telegramBotToken');
    doc = await q;
  }
  return doc;
}