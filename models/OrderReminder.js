import mongoose from 'mongoose';

// Remembers how many reminders were sent for an order, so each is sent once.
const schema = new mongoose.Schema({
  orderId: { type: String, required: true, unique: true },
  count:   { type: Number, default: 0 },
  lastAt:  { type: Date, default: null },
}, { timestamps: true });

export default mongoose.models.OrderReminder || mongoose.model('OrderReminder', schema);