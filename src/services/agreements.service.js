const mongoose = require('mongoose');
const Setting = require('../models/Setting');
const User = require('../models/User');
const BillingAgreement = require('../models/BillingAgreement');
const CustomAgreement = require('../models/CustomAgreement');
const AgreementDispatch = require('../models/AgreementDispatch');
const AppError = require('../utils/AppError');
const { commissionRate } = require('../utils/receiptCalc');
const { notify } = require('./notification.service');

// CareerZ commission agreements. Every account that earns through CareerZ gets the agreement of
// its own category, worked out from what the account is and does. The Super Admin can rewrite a
// category's agreement and rates, or send one account its own agreement instead.

const fail = (m, c = 422) => new AppError(m, c);

const COMMON = (first, last) => `${first}
2. CareerZ records every payment confirmed on the platform and charges the commission shown in this agreement on it.
3. A statement is issued every month. It must be paid to CareerZ's account by its due date, with the receipt uploaded on CareerZ.
4. When a payment is sent to you, you must confirm on CareerZ whether it arrived. Payments you do not answer are checked and decided by CareerZ.
5. If a statement is not paid in time, CareerZ may first stop new business on your account and then suspend the account until it is paid.
6. Taking payments outside CareerZ to avoid commission, or recording false information, is a breach of this agreement. CareerZ may examine records, charge the unpaid commission and close the account.
7. Refunds you make through CareerZ are credited against a later statement.
${last}`;

// rates: [id, setting key, label]. The id is shared between categories; the percentage need not be.
const CATEGORIES = {
  institute: {
    label: 'Institute', title: 'Institute Commission Agreement',
    rates: [['fee', 'fee_commission_percent', 'Institute fees'], ['course', 'course_commission_percent', 'Course sales'], ['recruitment', 'recruitment_platform_fee_percent', 'Recruitment invoices']],
    text: COMMON('1. Students and parents pay fees and courses straight to the account of the institute. CareerZ does not hold this money. Cash and bank payments received at the counter are recorded on CareerZ too.', '8. The institute gives correct fee, admission and course information, and its students keep access to their own records at all times.')
  },
  teacher: {
    label: 'Teacher', title: 'Teacher Commission Agreement',
    rates: [['course', 'course_commission_percent', 'Course sales'], ['tutoring', 'tutoring_commission_percent', 'Tuition fees']],
    text: COMMON('1. Students and parents pay courses and tuition straight to the account of the teacher. CareerZ does not hold this money.', '8. The teacher delivers the lessons that were paid for, and refunds the student when they cannot be delivered.')
  },
  employer: {
    label: 'Employer', title: 'Employer Commission Agreement',
    rates: [['recruitment', 'recruitment_platform_fee_percent', 'On each agent commission you pay']],
    text: COMMON('1. When you hire through an agent, you pay the agent\'s commission straight to the agent. CareerZ\'s commission on it is billed to you.', '8. The employer posts only real jobs and never asks a candidate for money.')
  },
  agent: {
    label: 'Agent', title: 'Agent Agreement',
    rates: [['recruitment', 'recruitment_platform_fee_percent', 'CareerZ fee on each agent commission (billed to the employer or institute)']],
    text: `1. The employer or institute pays your commission straight to your account. CareerZ does not hold this money.
2. CareerZ's own commission on each hire is the percentage shown in this agreement. It is billed to the employer or institute, not taken from your share.
3. When a payment is sent to you, you must confirm on CareerZ whether it arrived. Payments you do not answer are checked and decided by CareerZ.
4. Taking or arranging payments outside CareerZ, or recording false information, is a breach of this agreement. CareerZ may examine records and close the account.
5. The agent posts only real jobs and scholarships and never asks a candidate or student for money.`
  },
  seller: {
    label: 'Marketplace seller', title: 'Marketplace Seller Agreement',
    rates: [['marketplace', 'marketplace_commission_percent', 'Marketplace sales']],
    text: COMMON('1. Buyers pay marketplace orders straight to the account of the seller. CareerZ does not hold this money.', '8. The seller delivers what was ordered, and refunds the buyer when an order is cancelled, returned or a dispute is decided for the buyer. The commission is credited once the refund is confirmed.')
  },
  freelancer: {
    label: 'Freelancer', title: 'Freelancer Agreement',
    rates: [['freelance', 'freelance_commission_percent', 'Freelance services']],
    text: `1. The client pays each milestone to CareerZ, which holds it until the client approves the work.
2. CareerZ's commission is the percentage shown in this agreement. It is added on top of the milestone and paid by the client.
3. The freelancer delivers the agreed work on time and answers the client on CareerZ.
4. Taking payments outside CareerZ to avoid commission, or recording false information, is a breach of this agreement. CareerZ may close the account.
5. If there is a dispute, CareerZ checks both sides and decides whether the money goes to the freelancer or back to the client.`
  },
  donor: {
    label: 'Donor', title: 'Donor Agreement',
    rates: [['donation', 'donation_commission_percent', 'Donations'], ['scholarship', 'scholarship_commission_percent', 'Scholarship payments']],
    text: `1. The donor pays the student or the person asking for help straight to their account, after CareerZ has verified the request.
2. CareerZ's processing commission is the percentage shown in this agreement. It is added on top of the amount given and paid to CareerZ.
3. The donor gives only lawful money and says where a large amount comes from when CareerZ asks.
4. The donor never asks the student for anything in return, and contacts them only through CareerZ.
5. CareerZ shows the donor how each payment was used and keeps a receipt for it.`
  }
};
// Which agreement covers a payment, and which of its rates applies.
const KIND_RATE = { fee: 'fee', course: 'course', tutoring: 'tutoring', marketplace_order: 'marketplace', agent_commission: 'recruitment', recruitment_invoice: 'recruitment', donation: 'donation', sponsorship_payment: 'scholarship', freelance_milestone: 'freelance' };
function categoryFor(kind, { institution } = {}) {
  if (kind === 'fee' || kind === 'recruitment_invoice') return 'institute';
  if (kind === 'course') return institution ? 'institute' : 'teacher';
  return { tutoring: 'teacher', marketplace_order: 'seller', agent_commission: 'employer', donation: 'donor', sponsorship_payment: 'donor', freelance_milestone: 'freelancer' }[kind] || null;
}

const KEY = 'agreement_templates';
async function templates() {
  const saved = (await Setting.findOne({ key: KEY }).lean())?.value || {};
  return Object.fromEntries(Object.entries(CATEGORIES).map(([id, c]) => {
    const s = saved[id] || {};
    return [id, { title: s.title || c.title, text: s.text || c.text, version: s.version || 1, rates: s.rates || {} }];
  }));
}

// What the account is and does decides which agreements it gets.
async function categoriesOf(user) {
  const roles = user.roles || [];
  const id = user._id;
  const M = (n) => require(`../models/${n}`);
  const out = [];
  if (roles.includes('institution_owner') || roles.includes('academy_owner')) out.push('institute');
  if (roles.includes('teacher')) {
    // A teacher who only works for an institute earns nothing through CareerZ directly.
    const p = await M('TeacherProfile').findOne({ user: id }).select('institutions independent').lean();
    const employedOnly = p && !p.independent && p.institutions?.length;
    if (!employedOnly || await M('Course').exists({ teacher: id, institution: null })) out.push('teacher');
  }
  if (roles.includes('employer')) out.push('employer');
  if (roles.includes('education_agent')) out.push('agent');
  if (roles.includes('marketplace_seller') || await M('Product').exists({ seller: id, status: { $ne: 'removed' } })) out.push('seller');
  if (await M('FreelanceService').exists({ seller: id })) out.push('freelancer');
  if (roles.includes('donor')) out.push('donor');
  return out;
}

// A private CareerZ message: only the two accounts can open it.
async function postMessage(from, to, text, attachments = []) {
  const Message = require('../models/Message');
  const row = await Message.create({ from, to, text, attachments });
  const live = await Message.findById(row._id).populate('from', 'fullName email roles profilePhoto').populate('to', 'fullName email roles profilePhoto');
  for (const side of [to, from]) require('../realtime/socket').emitToUser?.(side, 'message:new', live);
}
const careerzAdmin = () => User.findOne({ roles: 'super_admin', status: 'active' }).sort({ createdAt: 1 }).select('_id').lean();
const rateLine = (rates) => rates.map((r) => `${r.label} ${r.rate}%`).join(', ');

// Notification, email and a message with a "read and sign" button.
async function deliver(userId, a, from) {
  const title = `Please read and sign: ${a.title}`;
  await notify(userId, { title, body: `CareerZ commission: ${rateLine(a.rates)}. Open the CareerZ message, read the agreement and sign it.`, link: '/dashboard?tab=messages' }, { email: true }).catch(() => {});
  const sender = from || (await careerzAdmin())?._id;
  if (sender && String(sender) !== String(userId)) await postMessage(sender, userId, `${title}. CareerZ commission: ${rateLine(a.rates)}.`, [{ name: a.title, url: `agreement:sign:${a.category}`, type: 'agreement' }]);
}
// The signed copy goes to CareerZ by itself, as a file in the same conversation.
async function deliverSigned(user, row) {
  const admin = await careerzAdmin();
  if (!admin || String(admin._id) === String(user._id)) return;
  await postMessage(user._id, admin._id, `I have signed the ${row.title}. CareerZ commission: ${rateLine(row.rates)}.`, [{ name: `${row.title} - signed by ${row.signedName}.pdf`, url: `agreement:${row._id}`, type: 'application/pdf' }]);
  await notify(admin._id, { title: `${user.fullName} signed the ${row.title}`, body: 'The signed agreement is in your messages.', link: '/dashboard?tab=messages', sentBy: user._id }).catch(() => {});
}

const isRate = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
// Manual rate for this account, then for its category; null = automatic (Commission settings).
async function manualRate(userId, category, rateId) {
  if (!category || !rateId) return null;
  const own = await CustomAgreement.findOne({ user: userId, category, active: true }).select('rates').lean();
  if (isRate(own?.rates?.[rateId])) return Number(own.rates[rateId]);
  const t = (await templates())[category]?.rates?.[rateId];
  return isRate(t) ? Number(t) : null;
}
// The percentage really charged on a payment: the same one the agreement shows.
async function rateFor({ user, kind, rateKey, context = {}, session = null }) {
  const manual = await manualRate(user, categoryFor(kind, context), KIND_RATE[kind]);
  return manual === null ? commissionRate(rateKey, session, context) : manual;
}

// Marketplace categories (books, notes…) may have their own automatic rate: the agreement lists them.
async function productRates() {
  const rows = await Setting.find({ key: { $regex: '^marketplace_commission_percent:' } }).sort({ key: 1 }).lean();
  return rows.filter((r) => isRate(r.value)).map((r) => { const name = r.key.split(':')[1]; return { id: `marketplace:${name}`, label: `Marketplace sales: ${name}`, rate: Number(r.value) }; });
}

async function documentFor(userId, category, { all = null } = {}) {
  const c = CATEGORIES[category];
  const t = (all || await templates())[category];
  const own = await CustomAgreement.findOne({ user: userId, category, active: true }).lean();
  let context = {};
  if (category === 'institute') {
    const school = await require('../models/Institution').findOne({ owner: userId }).select('country').lean();
    if (school) context = { institution: school._id, country: school.country };
  }
  const rates = [];
  for (const [id, key, label] of c.rates) {
    const manual = isRate(own?.rates?.[id]) ? Number(own.rates[id]) : isRate(t.rates[id]) ? Number(t.rates[id]) : null;
    rates.push({ id, label, rate: manual === null ? await commissionRate(key, null, context) : manual, manual: manual !== null });
    if (id === 'marketplace' && manual === null) rates.push(...await productRates());
  }
  return { category, label: c.label, custom: Boolean(own), customId: own?._id || null, title: own?.title || t.title, text: own?.text || t.text, docKey: own ? `custom:${own._id}` : `auto:${category}:v${t.version}`, rates };
}

const rateMark = (rates) => rates.map((r) => `${r.id}=${r.rate}`).join(',');
// Signed = the latest signature is for today's document and today's percentages.
async function stateFor(userId, category, opts) {
  const doc = await documentFor(userId, category, opts);
  const last = await BillingAgreement.findOne({ user: userId, category }).sort({ createdAt: -1 }).lean();
  const signed = Boolean(last && last.docKey === doc.docKey && rateMark(last.rates) === rateMark(doc.rates));
  return { ...doc, signed, signedAt: signed ? last.signedAt : null, signedName: signed ? last.signedName : '', signatureId: signed ? last._id : null };
}

async function agreementsOf(user) {
  const sent = await CustomAgreement.find({ user: user._id, active: true }).distinct('category');
  const all = await templates();
  const out = [];
  for (const category of new Set([...await categoriesOf(user), ...sent])) out.push(await stateFor(user._id, category, { all }));
  return out;
}

async function sign(user, { category, docKey, name, rates }, terms, ip = '') {
  if (!CATEGORIES[category]) throw fail('Agreement not found.', 404);
  const signedName = String(name || '').trim();
  if (signedName.length < 3 || signedName.length > 120) throw fail('Type your full name as your signature.');
  const state = (await agreementsOf(user)).find((a) => a.category === category) || await stateFor(user._id, category);
  // The person must have seen exactly this text and these percentages.
  if (docKey !== state.docKey || (rates !== undefined && rates !== rateMark(state.rates))) throw fail('The agreement changed. Reload and read it again.', 409);
  if (state.signed) return BillingAgreement.findById(state.signatureId).lean();
  const row = await BillingAgreement.create({ user: user._id, category, docKey: state.docKey, title: state.title, rates: state.rates.map(({ id, label, rate }) => ({ id, label, rate })), terms, text: state.text, signedName, ip: String(ip).slice(0, 60) });
  await deliverSigned(user, row).catch((e) => console.error('[AGREEMENTS]', e.message)); // the signature stands either way
  return row;
}

// Sends every approved account the agreement(s) of its category, once per document and rates.
// Runs right after an approval and with the regular job, so nobody is missed.
// ponytail: reads each approved account in turn; batch the lookups if there are many thousands.
async function dispatch({ userId = null } = {}) {
  const approved = await require('../models/RoleRequest').find({ status: 'approved', ...(userId ? { user: userId } : {}) }).distinct('user');
  let sent = 0;
  for (const user of await User.find({ _id: { $in: approved }, status: 'active' }).select('roles').lean()) {
    for (const a of await agreementsOf(user)) {
      if (a.signed) continue;
      try { await AgreementDispatch.create({ user: user._id, category: a.category, key: `${a.docKey}|${rateMark(a.rates)}` }); } catch (e) { if (e?.code === 11000) continue; throw e; }
      sent += 1;
      await deliver(user._id, a);
    }
  }
  return sent;
}

// ---------------------------------------------------------------- Super Admin
const assertSuper = (admin) => { if (!(admin.roles || []).includes('super_admin')) throw fail('Only the Super Admin changes agreements and percentages.', 403); };
function cleanRates(category, input = {}) {
  const out = {};
  for (const [id, , label] of CATEGORIES[category].rates) {
    if (!isRate(input?.[id])) continue; // automatic
    const n = Number(input[id]);
    if (n < 0 || n > 100) throw fail(`${label}: the percentage must be from 0 to 100.`);
    out[id] = Math.round(n * 100) / 100;
  }
  return out;
}
function cleanText(value) {
  const text = String(value || '').replace(/\r\n/g, '\n').trim();
  if (text.length < 50 || text.length > 20000) throw fail('The agreement text must be 50 to 20,000 characters.');
  return text;
}
async function categoryList() {
  const all = await templates();
  const auto = {};
  for (const c of Object.values(CATEGORIES)) for (const [id, key] of c.rates) auto[id] = auto[id] ?? await commissionRate(key);
  return Object.entries(CATEGORIES).map(([id, c]) => ({ id, label: c.label, title: all[id].title, text: all[id].text, version: all[id].version, standardTitle: c.title, standardText: c.text, rates: c.rates.map(([r, , label]) => ({ id: r, label, auto: auto[r], manual: isRate(all[id].rates[r]) ? Number(all[id].rates[r]) : null })) }));
}
async function saveTemplate(admin, category, body = {}) {
  assertSuper(admin);
  if (!CATEGORIES[category]) throw fail('Unknown category.', 404);
  const current = (await templates())[category];
  const title = String(body.title || '').trim().slice(0, 120) || CATEGORIES[category].title;
  const text = cleanText(body.text);
  const next = { title, text, rates: cleanRates(category, body.rates), version: current.version + (text !== current.text || title !== current.title ? 1 : 0) };
  await Setting.findOneAndUpdate({ key: KEY }, { $set: { [`value.${category}`]: next } }, { upsert: true });
  return next;
}
// Everyone who can be sent an agreement, with what they have signed.
async function people(admin, { q = '', role = '', page = 1 } = {}) {
  assertSuper(admin);
  const filter = { roles: { $nin: ['super_admin', 'admin', 'platform_staff'] }, status: { $in: ['active', 'suspended'] } };
  if (role) filter.$and = [{ roles: String(role) }];
  const text = String(q).trim().slice(0, 100);
  if (text) { const rx = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); filter.$or = [{ fullName: rx }, { email: rx }, { phone: rx }]; }
  const limit = 20, at = Math.max(1, Number(page) || 1);
  const [rows, total] = await Promise.all([User.find(filter).select('fullName email phone roles').sort({ createdAt: -1 }).skip((at - 1) * limit).limit(limit).lean(), User.countDocuments(filter)]);
  const users = await Promise.all(rows.map(async (u) => ({ ...u, agreements: (await agreementsOf(u)).map(({ category, label, title, signed, custom }) => ({ category, label, title, signed, custom })) })));
  return { users, total, page: at, pages: Math.ceil(total / limit) || 1 };
}
// What the "send custom agreement" form starts from.
async function customForm(admin, id) {
  assertSuper(admin);
  const user = mongoose.isValidObjectId(id) ? await User.findById(id).select('fullName email roles').lean() : null;
  if (!user) throw fail('Account not found.', 404);
  return { user, agreements: await agreementsOf(user), categories: await categoryList() };
}
async function sendCustom(admin, body = {}) {
  assertSuper(admin);
  const { category } = body;
  if (!CATEGORIES[category]) throw fail('Choose the category.');
  if (!mongoose.isValidObjectId(body.user)) throw fail('Choose the account.');
  const user = await User.findById(body.user).select('_id roles');
  if (!user) throw fail('Account not found.', 404);
  const doc = { user: user._id, category, title: String(body.title || '').trim().slice(0, 120) || CATEGORIES[category].title, text: cleanText(body.text), rates: cleanRates(category, body.rates), createdBy: admin._id };
  await CustomAgreement.updateMany({ user: user._id, category, active: true }, { $set: { active: false, withdrawnAt: new Date() } });
  const row = await CustomAgreement.create(doc);
  const a = await stateFor(user._id, category);
  await AgreementDispatch.create({ user: user._id, category, key: `${a.docKey}|${rateMark(a.rates)}` });
  await deliver(user._id, a, admin._id);
  return row;
}
async function withdrawCustom(admin, id) {
  assertSuper(admin);
  const row = mongoose.isValidObjectId(id) ? await CustomAgreement.findOneAndUpdate({ _id: id, active: true }, { $set: { active: false, withdrawnAt: new Date() } }, { new: true }) : null;
  if (!row) throw fail('Agreement not found.', 404);
  await dispatch({ userId: row.user });
  return row;
}
const customList = () => CustomAgreement.find({ active: true }).populate('user', 'fullName email').sort({ createdAt: -1 }).limit(300).select('-text').lean();

module.exports = { CATEGORIES, postMessage, categoryFor, categoriesOf, rateFor, manualRate, stateFor, agreementsOf, rateMark, sign, dispatch, categoryList, saveTemplate, people, customForm, sendCustom, withdrawCustom, customList };
