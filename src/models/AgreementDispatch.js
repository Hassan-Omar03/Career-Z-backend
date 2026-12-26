const mongoose = require('mongoose');

// Which agreement (and which rates) an account was already told about, so it is sent once.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  category: { type: String, required: true },
  key: { type: String, required: true }
}, { timestamps: true });
schema.index({ user: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('AgreementDispatch', schema);
