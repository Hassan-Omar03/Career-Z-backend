const mongoose = require('mongoose');

// CareerZ's commission ledger: one line per counted transaction (negative for a refund or an
// admin credit). Lines are gathered into a monthly CommissionStatement.
const schema = new mongoose.Schema({
  account: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true }, // who CareerZ bills
  kind: { type: String, required: true },
  title: { type: String, required: true },
  payment: { type: mongoose.Schema.Types.ObjectId, ref: 'ManualPayment', default: null },
  fee: { type: mongoose.Schema.Types.ObjectId, ref: 'Fee', default: null, index: true },
  base: { type: Number, default: 0 },
  rate: { type: Number, default: 0 },
  amount: { type: Number, required: true },
  currency: { type: String, required: true },
  statement: { type: mongoose.Schema.Types.ObjectId, ref: 'CommissionStatement', default: null, index: true },
  note: { type: String, default: '' },
  key: { type: String, required: true, unique: true } // one transaction is counted once
}, { timestamps: true });

module.exports = mongoose.model('CommissionEntry', schema);
