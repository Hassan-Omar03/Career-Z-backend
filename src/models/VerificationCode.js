const mongoose = require('mongoose');

// Used for email verification OTP, password-reset OTP, and login 2FA OTP.
const verificationCodeSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    purpose: { type: String, enum: ['email_verify', 'password_reset', 'login_2fa'], required: true },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    consumed: { type: Boolean, default: false },
    attempts: { type: Number, default: 0 } // guesses tried against this code
  },
  { timestamps: true }
);

module.exports = mongoose.model('VerificationCode', verificationCodeSchema);
