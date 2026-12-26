const mongoose = require('mongoose');

// The monthly bill. "Receipt sent, being checked" is not a status here: it is the open
// ManualPayment of kind commission_statement.
const schema = new mongoose.Schema({
  number: { type: String, required: true, unique: true },
  account: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  period: { type: String, required: true }, // e.g. 2026-12
  currency: { type: String, required: true },
  base: { type: Number, required: true },
  amount: { type: Number, required: true },
  count: { type: Number, required: true },
  dueDate: { type: Date, required: true },
  status: { type: String, enum: ['unpaid', 'paid', 'waived'], default: 'unpaid', index: true },
  paidAt: { type: Date, default: null },
  payment: { type: mongoose.Schema.Types.ObjectId, ref: 'ManualPayment', default: null },
  noticed: { type: [String], default: [] }, // reminders already sent: due_soon, overdue
  history: [{ action: String, by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, note: String, at: { type: Date, default: Date.now }, _id: false }]
}, { timestamps: true });

module.exports = mongoose.model('CommissionStatement', schema);
