const mongoose = require('mongoose');

// The signed commission agreement (monthly billing). One row per signature, never edited, so the
// text and rates a person accepted can always be shown again.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  version: { type: Number, required: true },
  rates: { type: mongoose.Schema.Types.Mixed, required: true },
  terms: { dueDays: Number, restrictAfterDays: Number, suspendAfterDays: Number },
  text: { type: String, required: true },
  signedName: { type: String, required: true },
  signedAt: { type: Date, default: Date.now },
  ip: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('BillingAgreement', schema);
