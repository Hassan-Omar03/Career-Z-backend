const crypto = require('crypto');
const mongoose = require('mongoose');
const Setting = require('../models/Setting');
const User = require('../models/User');
const BillingAgreement = require('../models/BillingAgreement');
const CommissionEntry = require('../models/CommissionEntry');
const CommissionStatement = require('../models/CommissionStatement');
const BillingWarning = require('../models/BillingWarning');
const AppError = require('../utils/AppError');
const { commissionRate } = require('../utils/receiptCalc');
const { assertPlatformFinance, isPlatformFinance } = require('../utils/platformFinance');
const { notify, notifyAdmins } = require('./notification.service');

// Monthly billing (no aggregator): the buyer pays the receiver directly, CareerZ counts each
// confirmed transaction and bills its commission once a month. Off until the Super Admin turns it
// on. Freelance, donations and sponsorships are not part of it.

const fail = (m, c = 422) => new AppError(m, c);
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const DAY = 864e5;
const KEY = 'billing_settings';
const PKT = 5 * 60 * 60 * 1000; // bills follow the Pakistan calendar month
const PHONE = /^\+?\d[\d\s-]{8,16}\d$/;
const REPEAT_OVERDUE_DAYS = 3;

const DIRECT_KINDS = ['fee', 'course', 'tutoring', 'marketplace_order', 'agent_commission', 'recruitment_invoice'];
// Here the payer is billed (they hired through an agent); everywhere else the receiver is.
const PAYER_BILLED = ['agent_commission', 'recruitment_invoice'];
const SELLING_ROLES = ['institution_owner', 'teacher', 'employer', 'marketplace_seller'];

const RATE_KEYS = [
  ['fee', 'fee_commission_percent', 'Institute fees'],
  ['course', 'course_commission_percent', 'Course sales'],
  ['tutoring', 'tutoring_commission_percent', 'Tuition fees'],
  ['recruitment', 'recruitment_platform_fee_percent', 'Agent commission and recruitment invoices'],
  ['marketplace', 'marketplace_commission_percent', 'Marketplace sales (a category may have its own rate)']
];

const DEFAULT_TEXT = `CareerZ commission agreement

1. Payments for fees, courses, tuition, marketplace orders and agent services are sent directly to the account of the person or institution receiving them. CareerZ does not hold this money.
2. CareerZ records every payment confirmed on the platform, including counter or cash payments you record, and charges the commission shown below on it.
3. A statement is issued every month. It must be paid to CareerZ's account by its due date, with the receipt uploaded on CareerZ.
4. When a payment is sent to you, you must confirm on CareerZ whether it arrived. Payments you do not answer are checked and decided by CareerZ.
5. If a statement is not paid in time, CareerZ may first stop new business on your account (new courses, invoices, job posts and students) and then suspend the account until it is paid. Students keep access to their own records.
6. Taking payments outside CareerZ to avoid commission, or recording false information, is a breach of this agreement. CareerZ may examine records, charge the unpaid commission and close the account.
7. Refunds you make through CareerZ are credited against a later statement.
8. Marketplace sellers deliver what was ordered and refund the buyer themselves when an order is cancelled, returned or a dispute is decided for the buyer. The commission is credited once the refund is confirmed.`;

const DEFAULTS = { enabled: false, dueDays: 7, restrictAfterDays: 3, suspendAfterDays: 15, confirmDays: 5, countCash: true, version: 1, text: DEFAULT_TEXT };

async function settings() {
  const row = await Setting.findOne({ key: KEY }).lean();
  return { ...DEFAULTS, ...(row?.value || {}) };
}
const isEnabled = async () => (await settings()).enabled === true;

async function currentRates() {
  const out = {};
  for (const [id, key] of RATE_KEYS) out[id] = await commissionRate(key);
  return out;
}
const rateList = (rates) => RATE_KEYS.map(([id, , label]) => ({ id, label, rate: rates?.[id] || 0 }));

// Signed = the latest signature matches today's text version and today's rates.
async function agreementState(userId, s = null) {
  const cfg = s || await settings();
  const [last, rates] = await Promise.all([BillingAgreement.findOne({ user: userId }).sort({ createdAt: -1 }).lean(), currentRates()]);
  const signed = Boolean(last && last.version === cfg.version && RATE_KEYS.every(([id]) => (last.rates?.[id] || 0) === rates[id]));
  return { signed, last, rates, version: cfg.version, text: cfg.text };
}

async function sign(user, { name, accept, version, phone, whatsapp }, ip = '') {
  const cfg = await settings();
  if (!cfg.enabled) throw fail('Monthly billing is not switched on.', 409);
  if (accept !== true) throw fail('Tick the box to accept the agreement.');
  const signedName = String(name || '').trim();
  if (signedName.length < 3 || signedName.length > 120) throw fail('Type your full name as your signature.');
  if (Number(version) !== cfg.version) throw fail('The agreement changed. Reload and read it again.', 409);
  // CareerZ confirms payments by hand, so it must be able to call or WhatsApp every account.
  const callOn = String(phone || user.phone || '').trim();
  const chatOn = String(whatsapp || user.whatsapp || '').trim();
  if (!PHONE.test(callOn)) throw fail('Enter your phone number.');
  if (!PHONE.test(chatOn)) throw fail('Enter your WhatsApp number.');
  await User.updateOne({ _id: user._id }, { $set: { phone: callOn, whatsapp: chatOn } });
  const state = await agreementState(user._id, cfg);
  if (state.signed) return state.last;
  return BillingAgreement.create({ user: user._id, version: cfg.version, rates: state.rates, terms: { dueDays: cfg.dueDays, restrictAfterDays: cfg.restrictAfterDays, suspendAfterDays: cfg.suspendAfterDays }, text: cfg.text, signedName, ip: String(ip).slice(0, 60) });
}

// Stops a payment (or a counter record) until the billed account has signed, and stops new course
// or tuition sales by a suspended account. Fee payments stay open so students are not punished.
async function assertCanTransact({ kind, billedUser, actingUser }) {
  const cfg = await settings();
  const account = await User.findById(billedUser).select('fullName billingHold');
  if (!account) throw fail('The account for this payment no longer exists.', 409);
  const own = String(billedUser) === String(actingUser);
  if (!(await agreementState(billedUser, cfg)).signed) {
    if (own) throw fail('Sign the CareerZ commission agreement first. It is in your Wallet, under CareerZ commission.', 403);
    throw fail(`${account.fullName} has not signed the CareerZ agreement yet, so this payment cannot be taken. They have been told.`, 409);
  }
  if (['course', 'tutoring', 'marketplace_order'].includes(kind) && account.billingHold === 'suspended') throw fail(`${account.fullName} cannot take new payments at the moment.`, 409);
}
// Called when a buyer is turned away, so the receiver finds out.
async function remindToSign(userId) {
  if ((await agreementState(userId)).signed) return;
  await notify(userId, { title: 'Sign the CareerZ agreement to receive payments', body: 'Someone tried to pay you. Open Wallet, then CareerZ commission, and sign the agreement.', link: '/dashboard?tab=wallet' }, { email: true }).catch(() => {});
}

// ---------------------------------------------------------------- ledger
async function addEntry(entry, session) {
  if (!entry.amount) return null;
  const [row] = await CommissionEntry.create([entry], { session });
  return row;
}
const entryForPayment = (mp, session) => (mp.direct && mp.billedTo && mp.billedCommission > 0
  ? addEntry({ account: mp.billedTo, kind: mp.kind, title: mp.title, payment: mp._id, fee: mp.fee || null, base: mp.price, rate: mp.billedRate, amount: mp.billedCommission, currency: mp.currency, key: `mp:${mp._id}` }, session)
  : null);

// A refunded marketplace order that the buyer paid to the seller gives its commission back.
async function reverseForOrder(order) {
  const paid = await require('../models/ManualPayment').find({ order: order._id, direct: true, status: 'approved' }).distinct('_id');
  const rows = await CommissionEntry.find({ payment: { $in: paid } });
  const total = round2(rows.reduce((s, r) => s + r.amount, 0));
  if (!(total > 0)) return null;
  const first = rows[0];
  return CommissionEntry.create({ account: first.account, kind: 'refund', title: `Refund: ${first.title}`, base: -round2(rows.reduce((s, r) => s + r.base, 0)), rate: first.rate, amount: -total, currency: first.currency, key: `refund:order:${order._id}` })
    .catch((e) => { if (e?.code !== 11000) throw e; return null; });
}

// A refunded fee gives its commission back on the next statement.
async function reverseForFee(fee) {
  const rows = await CommissionEntry.find({ fee: fee._id });
  const total = round2(rows.reduce((s, r) => s + r.amount, 0));
  if (!(total > 0)) return null;
  const first = rows[0];
  return CommissionEntry.create({ account: first.account, kind: 'refund', title: `Refund: ${fee.title}`, fee: fee._id, base: -round2(rows.reduce((s, r) => s + r.base, 0)), rate: first.rate, amount: -total, currency: first.currency, key: `refund:${fee._id}:${rows.length}` })
    .catch((e) => { if (e?.code !== 11000) throw e; return null; });
}

// Cash or bank money the institute received at its own counter.
async function recordCounterPayment(fee, institution, actor, { paidVia, reference }) {
  const cfg = await settings();
  const via = String(paidVia || '').trim().slice(0, 60);
  const ref = String(reference || '').trim().slice(0, 80);
  if (!via || /card|stripe|paddle|jazzcash|safepay|nowpayments|gateway/i.test(via)) throw fail('Choose how the money was received (cash, bank transfer or wallet).');
  if (!ref) throw fail('Enter the receipt or reference number.');
  await assertCanTransact({ kind: 'fee', billedUser: institution.owner, actingUser: actor._id });
  if (await require('../models/ManualPayment').exists({ openKey: `fee:${fee._id}` })) throw fail('A payment receipt for this fee is already waiting. Confirm or reject that one first.', 409);
  const settlement = require('./feeSettlement.service');
  let saved;
  await mongoose.connection.transaction(async (session) => {
    const Fee = require('../models/Fee');
    const fresh = await Fee.findById(fee._id).session(session);
    const owed = settlement.assertPayableOnline(fresh);
    const method = /cash/i.test(via) ? 'cash' : /bank/i.test(via) ? 'bank_transfer' : /wallet|easypaisa|jazz/i.test(via) ? 'mobile_wallet' : 'other';
    settlement.applyOnlinePayment(fresh, { amount: owed, method, paidVia: via, transactionId: ref, payerId: null });
    fresh.paymentHistory[fresh.paymentHistory.length - 1].recordedBy = actor._id;
    fresh.receiptNumber = fresh.receiptNumber || `RCPT-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    fresh.verifyCode = fresh.verifyCode || crypto.randomBytes(10).toString('hex');
    await fresh.save({ session });
    if (cfg.countCash) {
      const rate = await commissionRate('fee_commission_percent', session, { amount: owed, institution: institution._id, country: institution.country });
      await addEntry({ account: institution.owner, kind: 'counter_fee', title: `${fresh.title} (received at the institute, ${via}, ${ref})`, fee: fresh._id, base: owed, rate, amount: round2((owed * rate) / 100), currency: fresh.currency || 'PKR', key: `counter:${fresh._id}:${fresh.paymentHistory.length}` }, session);
    }
    saved = fresh;
  });
  await notify(saved.student, { title: `Fee received: ${saved.title}`, body: `${institution.name} recorded ${saved.currency} ${saved.paidAmount} received (${via}, ${ref}). Receipt ${saved.receiptNumber}.` }, { email: true }).catch(() => {});
  return saved;
}

// ---------------------------------------------------------------- statements
function monthStart(now) {
  const p = new Date(now.getTime() + PKT);
  return new Date(Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), 1) - PKT);
}
const periodOf = (date) => new Date(date.getTime() + PKT).toISOString().slice(0, 7);

// Bills every line from before this month (or every line, when an admin asks for it now).
async function generateStatements({ now = new Date(), includeCurrent = false, by = null } = {}) {
  const cfg = await settings();
  if (!cfg.enabled) return [];
  const match = { statement: null, ...(includeCurrent ? {} : { createdAt: { $lt: monthStart(now) } }) };
  const groups = await CommissionEntry.aggregate([{ $match: match }, { $group: { _id: { account: '$account', currency: '$currency' } } }]);
  const period = periodOf(includeCurrent ? now : new Date(monthStart(now).getTime() - DAY));
  const made = [];
  for (const { _id } of groups) {
    let statement = null;
    await mongoose.connection.transaction(async (session) => {
      statement = null;
      const lines = await CommissionEntry.find({ ...match, account: _id.account, currency: _id.currency }).session(session);
      const amount = round2(lines.reduce((s, l) => s + l.amount, 0));
      if (!(amount > 0)) return; // credits bigger than charges: carried to the next month
      [statement] = await CommissionStatement.create([{ number: `CZB-${period.replace('-', '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`, account: _id.account, currency: _id.currency, period, base: round2(lines.reduce((s, l) => s + l.base, 0)), amount, count: lines.length, dueDate: new Date(now.getTime() + cfg.dueDays * DAY), history: [{ action: 'issued', by }] }], { session });
      const claimed = await CommissionEntry.updateMany({ _id: { $in: lines.map((l) => l._id) }, statement: null }, { $set: { statement: statement._id } }, { session });
      if (claimed.modifiedCount !== lines.length) throw fail('These transactions were billed a moment ago.', 409);
    });
    if (!statement) continue;
    made.push(statement);
    await notify(statement.account, { title: `CareerZ statement ${statement.number}: ${statement.currency} ${statement.amount}`, body: `Commission on ${statement.count} transaction(s) for ${period}. Pay by ${statement.dueDate.toLocaleDateString('en-GB')} from Wallet, CareerZ commission.`, link: '/dashboard?tab=wallet' }, { email: true }).catch(() => {});
  }
  return made;
}

const HOLD_TEXT = {
  restricted: ['New business is paused on your account', 'A CareerZ statement is overdue. You cannot add courses, invoices, job posts or students until it is paid.'],
  suspended: ['Your account is suspended for non-payment', 'A CareerZ statement is long overdue. Pay it from Wallet, CareerZ commission, to use your account again.'],
  '': ['Your account is open again', 'Thank you. There is no overdue CareerZ statement on your account.']
};

// Works out the hold from the unpaid statements. A receipt that CareerZ is still checking pauses it.
async function refreshHold(accountId, { now = new Date() } = {}) {
  const cfg = await settings();
  let hold = '';
  if (cfg.enabled) {
    const ManualPayment = require('../models/ManualPayment');
    for (const s of await CommissionStatement.find({ account: accountId, status: 'unpaid' })) {
      if (await ManualPayment.exists({ openKey: `commission_statement:${s._id}` })) continue;
      const late = Math.floor((now - s.dueDate) / DAY);
      if (late >= cfg.suspendAfterDays) hold = 'suspended';
      else if (late >= cfg.restrictAfterDays && !hold) hold = 'restricted';
    }
  }
  const before = await User.findById(accountId).select('billingHold');
  if (!before || (before.billingHold || '') === hold) return hold;
  await User.updateOne({ _id: accountId }, { $set: { billingHold: hold } });
  await notify(accountId, { title: HOLD_TEXT[hold][0], body: HOLD_TEXT[hold][1], link: '/dashboard?tab=wallet' }, { email: true }).catch(() => {});
  if (hold) {
    const who = await User.findById(accountId).select('fullName phone whatsapp email');
    await notifyAdmins({ title: `Unpaid commission: ${who.fullName} is now ${hold}`, body: `Phone ${who.phone || '-'}, WhatsApp ${who.whatsapp || '-'}, ${who.email}. See Financial Management.` }).catch(() => {});
  }
  return hold;
}

async function sendReminders(now) {
  for (const s of await CommissionStatement.find({ status: 'unpaid' })) {
    const left = (s.dueDate - now) / DAY;
    const stage = left < 0 ? 'overdue' : left <= 2 ? 'due_soon' : '';
    // "Due soon" once; "overdue" again every few days until it is paid.
    const mark = stage === 'overdue' ? `overdue:${Math.floor(-left / REPEAT_OVERDUE_DAYS)}` : stage;
    if (!stage || s.noticed.includes(mark)) continue;
    if (await require('../models/ManualPayment').exists({ openKey: `commission_statement:${s._id}` })) continue;
    const claimed = await CommissionStatement.updateOne({ _id: s._id, noticed: { $ne: mark } }, { $push: { noticed: mark } });
    if (!claimed.modifiedCount) continue;
    await notify(s.account, { title: stage === 'overdue' ? `Overdue: CareerZ statement ${s.number}` : `Due soon: CareerZ statement ${s.number}`, body: `${s.currency} ${s.amount}, due ${s.dueDate.toLocaleDateString('en-GB')}.`, link: '/dashboard?tab=wallet' }, { email: true }).catch(() => {});
  }
}

// A receiver who does not answer: CareerZ's finance team takes the payment over.
async function escalateUnanswered(now, cfg) {
  const ManualPayment = require('../models/ManualPayment');
  const stale = await ManualPayment.find({ direct: true, status: 'submitted', escalatedAt: null, 'recipientConfirmation.received': null, createdAt: { $lte: new Date(now.getTime() - cfg.confirmDays * DAY) } });
  for (const mp of stale) {
    const claimed = await ManualPayment.updateOne({ _id: mp._id, escalatedAt: null, status: 'submitted' }, { $set: { escalatedAt: now } });
    if (!claimed.modifiedCount) continue;
    await notifyAdmins({ title: `Receiver did not answer: ${mp.number}`, body: `${mp.title}. Call both sides and decide.` }).catch(() => {});
    await notify(mp.recipient, { title: `CareerZ is checking a payment to you: ${mp.number}`, body: 'You did not confirm whether it arrived. Please confirm it now.', link: '/dashboard?tab=wallet' }, { email: true }).catch(() => {});
  }
}

async function runBilling({ now = new Date() } = {}) {
  const cfg = await settings();
  if (!cfg.enabled) return;
  await generateStatements({ now });
  await sendReminders(now);
  await escalateUnanswered(now, cfg);
  const accounts = new Set([
    ...(await CommissionStatement.find({ status: 'unpaid' }).distinct('account')).map(String),
    ...(await User.find({ billingHold: { $in: ['restricted', 'suspended'] } }).distinct('_id')).map(String)
  ]);
  for (const id of accounts) await refreshHold(id, { now });
}

// ---------------------------------------------------------------- screens
async function mine(user) {
  const cfg = await settings();
  const roles = user.roles || [];
  const [state, unbilled, statements] = await Promise.all([
    agreementState(user._id, cfg),
    CommissionEntry.find({ account: user._id, statement: null }).sort({ createdAt: -1 }).limit(200).lean(),
    CommissionStatement.find({ account: user._id }).sort({ createdAt: -1 }).limit(60).lean()
  ]);
  const applies = statements.length > 0 || unbilled.length > 0 || roles.some((r) => SELLING_ROLES.includes(r))
    || Boolean(await require('../models/Product').exists({ seller: user._id, status: { $ne: 'removed' } }));
  const open = await require('../models/ManualPayment').find({ openKey: { $in: statements.map((s) => `commission_statement:${s._id}`) } }).select('statement').lean();
  const checking = new Set(open.map((p) => String(p.statement)));
  const totals = {};
  unbilled.forEach((l) => { totals[l.currency] = round2((totals[l.currency] || 0) + l.amount); });
  const contact = await User.findById(user._id).select('phone whatsapp');
  return {
    enabled: cfg.enabled, applies, contact: { phone: contact?.phone || '', whatsapp: contact?.whatsapp || '' },
    hold: cfg.enabled ? (await User.findById(user._id).select('billingHold'))?.billingHold || '' : '',
    agreement: { signed: state.signed, signedAt: state.signed ? state.last.signedAt : null, signedName: state.signed ? state.last.signedName : '', version: state.version, text: state.text, rates: rateList(state.rates), dueDays: cfg.dueDays, restrictAfterDays: cfg.restrictAfterDays, suspendAfterDays: cfg.suspendAfterDays },
    unbilled: { totals, lines: unbilled },
    statements: statements.map((s) => ({ ...s, checking: checking.has(String(s._id)) }))
  };
}

async function statementDetail(user, id) {
  if (!mongoose.isValidObjectId(id)) throw fail('Statement not found.', 404);
  const statement = await CommissionStatement.findById(id).populate('account', 'fullName email phone').lean();
  if (!statement || (String(statement.account?._id) !== String(user._id) && !(await isPlatformFinance(user)))) throw fail('Statement not found.', 404);
  return { statement, lines: await CommissionEntry.find({ statement: statement._id }).sort({ createdAt: 1 }).lean() };
}

async function adminOverview(admin) {
  await assertPlatformFinance(admin);
  const [cfg, statements, unbilled, agreements, rates] = await Promise.all([
    settings(),
    CommissionStatement.find({}).populate('account', 'fullName email phone whatsapp billingHold').sort({ createdAt: -1 }).limit(300).lean(),
    CommissionEntry.aggregate([{ $match: { statement: null } }, { $group: { _id: '$currency', total: { $sum: '$amount' }, count: { $sum: 1 } } }]),
    BillingAgreement.find({}).populate('user', 'fullName email').sort({ createdAt: -1 }).limit(300).select('-text').lean(),
    currentRates()
  ]);
  const totals = {};
  statements.forEach((s) => {
    const t = totals[s.currency] || (totals[s.currency] = { billed: 0, collected: 0, outstanding: 0 });
    if (s.status !== 'waived') t.billed = round2(t.billed + s.amount);
    if (s.status === 'paid') t.collected = round2(t.collected + s.amount);
    if (s.status === 'unpaid') t.outstanding = round2(t.outstanding + s.amount);
  });
  return { settings: cfg, rates: rateList(rates), totals, unbilled: unbilled.map((u) => ({ currency: u._id, total: round2(u.total), count: u.count })), statements, agreements };
}

async function saveSettings(admin, body = {}) {
  if (!(admin.roles || []).includes('super_admin')) throw fail('Only the Super Admin changes billing settings.', 403);
  const before = await settings();
  const next = { ...before };
  const days = (name, min, max) => {
    if (body[name] === undefined || body[name] === '') return;
    const n = Number(body[name]);
    if (!Number.isInteger(n) || n < min || n > max) throw fail(`${name} must be a whole number from ${min} to ${max}.`);
    next[name] = n;
  };
  days('dueDays', 1, 60); days('restrictAfterDays', 1, 60); days('suspendAfterDays', 2, 120); days('confirmDays', 1, 30);
  if (next.suspendAfterDays <= next.restrictAfterDays) throw fail('Suspension must come later than the restriction.');
  if (body.countCash !== undefined) next.countCash = body.countCash === true;
  if (body.enabled !== undefined) next.enabled = body.enabled === true;
  if (body.text !== undefined) {
    const text = String(body.text).replace(/\r\n/g, '\n').trim();
    if (text.length < 100 || text.length > 20000) throw fail('The agreement text must be 100 to 20,000 characters.');
    if (text !== before.text) { next.text = text; next.version = before.version + 1; }
  }
  if (next.enabled && !before.enabled && !(await require('./manualPayment.service').platformAccount()).accountTitle) throw fail('Save the CareerZ payment account first: bills are paid into it.', 409);
  await Setting.findOneAndUpdate({ key: KEY }, { key: KEY, value: next }, { upsert: true });
  if (!next.enabled) await User.updateMany({ billingHold: { $in: ['restricted', 'suspended'] } }, { $set: { billingHold: '' } });
  // Everyone who receives money is asked to sign when billing starts or the text changes.
  if (next.enabled && (!before.enabled || next.version !== before.version)) {
    const listed = await require('../models/Product').find({ status: { $ne: 'removed' } }).distinct('seller');
    const people = await User.find({ status: 'active', $or: [{ roles: { $in: SELLING_ROLES } }, { _id: { $in: listed } }] }).distinct('_id');
    for (const id of people) await notify(id, { title: 'Please sign the CareerZ commission agreement', body: 'Open Wallet, then CareerZ commission. Payments involving your account work after you sign.', link: '/dashboard?tab=wallet' }).catch(() => {});
  }
  return next;
}

async function changeStatement(admin, id, { action, note, days }) {
  await assertPlatformFinance(admin);
  if (!mongoose.isValidObjectId(id)) throw fail('Statement not found.', 404);
  const text = String(note || '').trim().slice(0, 500);
  if (!['waive', 'extend'].includes(action)) throw fail('action must be waive or extend.');
  if (!text) throw fail('Write the reason.');
  const s = await CommissionStatement.findById(id);
  if (!s) throw fail('Statement not found.', 404);
  if (s.status !== 'unpaid') throw fail(`This statement is already ${s.status}.`, 409);
  if (await require('../models/ManualPayment').exists({ openKey: `commission_statement:${s._id}` })) throw fail('A receipt for this statement is waiting. Approve or reject it first.', 409);
  if (action === 'waive') s.status = 'waived';
  else {
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 90) throw fail('Give 1 to 90 more days.');
    s.dueDate = new Date(Math.max(Date.now(), s.dueDate.getTime()) + n * DAY);
    s.noticed = [];
  }
  s.history.push({ action: action === 'waive' ? 'waived' : `extended ${days} days`, by: admin._id, note: text });
  await s.save();
  await refreshHold(s.account);
  await notify(s.account, { title: action === 'waive' ? `Statement ${s.number} cancelled by CareerZ` : `More time for statement ${s.number}`, body: text }, { email: true }).catch(() => {});
  return s;
}

// Everything CareerZ needs to chase one account: how to reach it, where its money goes, what it
// owes, what it signed and what it was already warned about.
async function accountDetail(admin, id) {
  await assertPlatformFinance(admin);
  if (!mongoose.isValidObjectId(id)) throw fail('Account not found.', 404);
  const account = await User.findById(id).select('fullName email phone whatsapp roles status billingHold country city createdAt +payoutAccount').lean();
  if (!account) throw fail('Account not found.', 404);
  const ManualPayment = require('../models/ManualPayment');
  const [institutions, agreement, statements, unbilled, warnings, payments] = await Promise.all([
    require('../models/Institution').find({ owner: id }).select('name city country contactEmail contactPhone address').lean(),
    BillingAgreement.findOne({ user: id }).sort({ createdAt: -1 }).select('-text').lean(),
    CommissionStatement.find({ account: id }).sort({ createdAt: -1 }).limit(60).lean(),
    CommissionEntry.find({ account: id, statement: null }).lean(),
    BillingWarning.find({ account: id }).populate('by', 'fullName').sort({ createdAt: -1 }).limit(50).lean(),
    ManualPayment.find({ $or: [{ payer: id }, { recipient: id }] }).select('number kind title currency price status direct recipientConfirmation.received createdAt recipient').sort({ createdAt: -1 }).limit(20).lean()
  ]);
  const owed = {};
  const add = (c, n) => { owed[c] = round2((owed[c] || 0) + n); };
  statements.filter((s) => s.status === 'unpaid').forEach((s) => add(s.currency, s.amount));
  const notBilled = {};
  unbilled.forEach((l) => { notBilled[l.currency] = round2((notBilled[l.currency] || 0) + l.amount); });
  return { account, institutions, agreement, statements, owed, notBilled, warnings, payments };
}

// A warning reaches the account three ways: notification, email and a CareerZ message.
async function warn(admin, id, { message }) {
  await assertPlatformFinance(admin);
  if (!mongoose.isValidObjectId(id)) throw fail('Account not found.', 404);
  const account = await User.findById(id).select('_id');
  if (!account) throw fail('Account not found.', 404);
  if (String(account._id) === String(admin._id)) throw fail('You cannot warn yourself.');
  const text = String(message || '').trim().slice(0, 1500);
  if (text.length < 10) throw fail('Write the warning (at least 10 characters).');
  const row = await BillingWarning.create({ account: account._id, by: admin._id, text });
  await require('../models/Message').create({ from: admin._id, to: account._id, text: `Warning from CareerZ: ${text}` });
  await notify(account._id, { title: 'Warning from CareerZ', body: text, link: '/dashboard?tab=messages', sentBy: admin._id }, { email: true }).catch(() => {});
  return row;
}

// A manual correction on a later statement: positive charges, negative credits.
async function adjust(admin, { email, amount, note, currency }) {
  await assertPlatformFinance(admin);
  const account = await User.findOne({ email: String(email || '').trim().toLowerCase() }).select('_id');
  if (!account) throw fail('No account with that email.', 404);
  const value = round2(amount);
  if (!value || Math.abs(value) > 1e8) throw fail('Enter the amount: positive to charge, negative to give credit.');
  const text = String(note || '').trim().slice(0, 300);
  if (text.length < 5) throw fail('Write the reason.');
  return CommissionEntry.create({ account: account._id, kind: 'adjustment', title: `Adjustment: ${text}`, amount: value, currency: require('../utils/walletInput').normalizeCurrency(currency || 'PKR'), note: `by ${admin.email}`, key: `adj:${crypto.randomUUID()}` });
}

module.exports = { DIRECT_KINDS, PAYER_BILLED, settings, isEnabled, agreementState, sign, assertCanTransact, remindToSign, entryForPayment, reverseForFee, reverseForOrder, recordCounterPayment, generateStatements, refreshHold, runBilling, mine, statementDetail, adminOverview, saveSettings, changeStatement, adjust, accountDetail, warn };
