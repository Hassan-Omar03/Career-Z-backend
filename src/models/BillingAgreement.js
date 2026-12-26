const mongoose = require('mongoose');

// A signed commission agreement. One row per signature, never edited, so the text and rates a
// person accepted can always be shown again.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  category: { type: String, required: true },
  docKey: { type: String, required: true }, // auto:<category>:v<version> or custom:<id>
  title: { type: String, required: true },
  rates: [{ id: String, label: String, rate: Number, _id: false }],
  terms: { dueDays: Number, restrictAfterDays: Number, suspendAfterDays: Number },
  text: { type: String, required: true },
  signedName: { type: String, required: true },
  signedAt: { type: Date, default: Date.now },
  ip: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('BillingAgreement', schema);
