const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const VerificationCode = require('../models/VerificationCode');
const { sendEmail, otpEmailTemplate } = require('./email.service');

const OTP_TTL_MINUTES = 15;
const MAX_ATTEMPTS = 5;

function generateOtp() {
  return crypto.randomInt(100000, 999999).toString();
}

async function issueOtp(user, purpose) {
  const code = generateOtp();
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

  // Invalidate previous unconsumed codes for the same purpose.
  await VerificationCode.updateMany({ user: user._id, purpose, consumed: false }, { consumed: true });

  await VerificationCode.create({ user: user._id, purpose, codeHash, expiresAt });

  const COPY = {
    email_verify: { subject: 'Verify your CareerZ.pk email', heading: 'Verify your email address', intro: `Hi ${user.fullName || 'there'}, use the code below to verify your CareerZ.pk account.` },
    password_reset: { subject: 'Your CareerZ.pk password reset code', heading: 'Reset your password', intro: `Hi ${user.fullName || 'there'}, use the code below to reset your CareerZ.pk password.` },
    login_2fa: { subject: 'Your CareerZ.pk login code', heading: 'Confirm it\'s you', intro: `Hi ${user.fullName || 'there'}, someone is signing in to your CareerZ.pk account. Use the code below to complete login.` }
  };
  const { subject, heading, intro } = COPY[purpose] || COPY.password_reset;

  await sendEmail({
    to: user.email,
    subject,
    text: `Your CareerZ.pk verification code is: ${code}. It expires in ${OTP_TTL_MINUTES} minutes.`,
    html: otpEmailTemplate({ heading, intro, code, minutes: OTP_TTL_MINUTES })
  });

  return { expiresAt };
}

async function verifyOtp(user, purpose, code) {
  const record = await VerificationCode.findOne({
    user: user._id,
    purpose,
    consumed: false
  }).sort({ createdAt: -1 });

  if (!record) return false;
  if (record.expiresAt < new Date()) return false;

  // Each guess is counted before it is checked, so parallel requests cannot get extra tries.
  const counted = await VerificationCode.findOneAndUpdate({ _id: record._id, consumed: false, attempts: { $not: { $gte: MAX_ATTEMPTS } } }, { $inc: { attempts: 1 } });
  if (!counted) return false;

  const match = await bcrypt.compare(code, record.codeHash);
  if (!match) return false;

  // Two requests with the same code: only the one that flips consumed from false wins.
  const claimed = await VerificationCode.findOneAndUpdate({ _id: record._id, consumed: false }, { $set: { consumed: true } }, { new: true });
  return Boolean(claimed);
}

module.exports = { issueOtp, verifyOtp };
