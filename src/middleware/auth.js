const jwt = require('jsonwebtoken');
const env = require('../config/env');
const User = require('../models/User');
const AppError = require('../utils/AppError');
const asyncHandler = require('../utils/asyncHandler');
const { getPermissionsForRoles } = require('../config/rbac');
const { gateFor, isOpenPath, GATE_MESSAGES } = require('../services/accountGate.service');

// Verifies the access token and attaches req.user (Mongoose doc) + req.permissions.
const protect = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    throw new AppError('Authentication required.', 401);
  }

  let payload;
  try {
    payload = jwt.verify(token, env.jwt.accessSecret);
  } catch (err) {
    throw new AppError('Invalid or expired token.', 401);
  }

  const user = await User.findById(payload.sub);
  if (!user) throw new AppError('User no longer exists.', 401);
  if (user.status !== 'active') throw new AppError('Account is not active.', 403);

  req.user = user;
  await applyAccountGate(req);
  await applyBillingHold(req);
  next();
});

// Verification + profile-completion gate, enforced on the server for every protected API:
// only roles that are admin-approved AND have a complete profile grant permissions; an account
// with no such role may only call onboarding/auth/notification endpoints.
async function applyAccountGate(req, { enforce = true } = {}) {
  const gate = await gateFor(req.user);
  req.accountGate = gate;
  req.accessibleRoles = gate.accessibleRoles;
  req.permissions = gate.exempt ? req.user.permissions() : getPermissionsForRoles(gate.accessibleRoles);
  if (enforce && gate.state !== 'ok' && !isOpenPath(req.originalUrl)) {
    throw new AppError(GATE_MESSAGES[gate.state] || 'Account verification required.', 403, { code: 'ACCOUNT_GATE', state: gate.state, role: gate.role || null });
  }
}

// Unpaid CareerZ statement: 'restricted' stops new business, 'suspended' stops every change except
// signing in, messages and paying the bill. Reading stays open, so nothing disappears from view.
const NEW_BUSINESS = [
  /^\/api\/courses\/?$/, /^\/api\/institutions\/[^/]+\/(courses|fees|teacher-offers)\/?$/, /^\/api\/institution-fees\/[^/]+\/(schedules\/[^/]+\/generate|generate-all)\/?$/,
  /^\/api\/jobs\/?$/, /^\/api\/jobs\/[^/]+\/feature\/?$/, /^\/api\/teacher-students\/invite\/?$/, /^\/api\/academy\/institutions\/[^/]+\/batches\/?$/,
  /^\/api\/institution-applications\/[^/]+\/accept\/?$/, /^\/api\/recruitment\/requests(\/[^/]+\/agreements)?\/?$/, /^\/api\/recruitment\/agreements\/[^/]+\/accept\/?$/,
  /^\/api\/marketplace\/products\/?$/
];
const ALWAYS_OPEN = /^\/api\/(auth|billing|manual-payments|notifications|messages|users\/me|wallet\/payout-account|onboarding|complaints|translate|config)(\/|$)/;
const INSTITUTION_AREA = /^\/api\/(institutions|institution-fees|institution-ops|institution-applications|academy|recruitment)(\/|$)/;

async function applyBillingHold(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const url = String(req.originalUrl || '').split('?')[0];
  if (ALWAYS_OPEN.test(url)) return;
  let hold = req.user.billingHold || '';
  // Staff of an institute that owes money work under the same hold on institute pages.
  if (hold !== 'suspended' && INSTITUTION_AREA.test(url)) {
    const owners = await require('../models/Institution').find({ 'staff.user': req.user._id }).distinct('owner');
    if (owners.length) {
      const held = await User.find({ _id: { $in: owners }, billingHold: { $in: ['restricted', 'suspended'] } }).select('billingHold').lean();
      if (held.some((u) => u.billingHold === 'suspended')) hold = 'suspended';
      else if (held.length) hold = 'restricted';
    }
  }
  if (hold === 'suspended') throw new AppError('This account is suspended until the overdue CareerZ statement is paid (Wallet, CareerZ commission).', 403, { code: 'BILLING_HOLD', state: hold });
  if (hold === 'restricted' && req.method === 'POST' && NEW_BUSINESS.some((re) => re.test(url))) throw new AppError('A CareerZ statement is overdue. Pay it (Wallet, CareerZ commission) to add new courses, invoices, jobs, students or listings.', 403, { code: 'BILLING_HOLD', state: hold });
}

// Optional auth: attaches user if a valid token is present, otherwise continues anonymously.
const optionalAuth = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next();

  try {
    const payload = jwt.verify(token, env.jwt.accessSecret);
    const user = await User.findById(payload.sub);
    if (user && user.status === 'active') {
      req.user = user;
      await applyAccountGate(req, { enforce: false });
    }
  } catch (err) {
    // ignore invalid token for optional auth
  }
  next();
});

module.exports = { protect, optionalAuth, applyAccountGate };
