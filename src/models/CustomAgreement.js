const mongoose = require('mongoose');

// An agreement CareerZ wrote for one account. While active it replaces the automatic one for that
// category; its rates (where set) are the ones really charged.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  category: { type: String, required: true },
  title: { type: String, required: true },
  text: { type: String, required: true },
  rates: { type: mongoose.Schema.Types.Mixed, default: {} }, // { rateId: percent }; a missing one follows the automatic rate
  active: { type: Boolean, default: true, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  withdrawnAt: { type: Date, default: null }
}, { timestamps: true, minimize: false });
// One active custom agreement per account and category.
schema.index({ user: 1, category: 1 }, { unique: true, partialFilterExpression: { active: true } });

module.exports = mongoose.model('CustomAgreement', schema);
