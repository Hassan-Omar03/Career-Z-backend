const mongoose = require('mongoose');

// Warnings CareerZ sent to an account about its bills or suspicious payments, kept as a record.
const schema = new mongoose.Schema({
  account: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  text: { type: String, required: true }
}, { timestamps: true });

module.exports = mongoose.model('BillingWarning', schema);
