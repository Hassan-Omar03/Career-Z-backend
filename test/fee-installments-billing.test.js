const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

// The amount an institution types is the amount its student is billed: a 10,000 programme with one
// installment is one 10,000 bill (it was silently split over 12 months), and the commission and
// the monthly statement are counted on that same amount.
process.env.NODE_ENV = 'test';
process.env.DISABLE_SUBSCRIPTION_LIMITS = 'true';
const notifications = require('../src/services/notification.service');
mock.method(notifications, 'notify', async () => ({}));
mock.method(notifications, 'notifyAdmins', async () => {});
mock.method(notifications, 'notifyParentsOfStudent', async () => {});
const app = require('../src/app');
const env = require('../src/config/env');
const { buildPeriodPlan } = require('../src/utils/feeSchedule');
const model = (n) => require(`../src/models/${n}`);

let mongo, server, base, school, section;
const u = {};
async function account(name, role, extra = {}) {
  u[name] = await model('User').create({ fullName: name, email: `${name.toLowerCase()}@inst.test`, passwordHash: 'x', emailVerified: true, roles: [role], phone: '03001112233', ...extra });
  await model('RoleRequest').create({ user: u[name]._id, requestedRole: role, status: 'approved' });
  await model('UserProfile').create({ user: u[name]._id, role, completed: true, percent: 100 });
}
async function data(who, method, path, body, code = 200) {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${jwt.sign({ sub: String(u[who]._id) }, env.jwt.accessSecret, { expiresIn: '30m' })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  assert.equal(res.status, code, `${who} ${method} ${path} → ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.data;
}
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
let seq = 0;
async function admit(who, name, extra) {
  await account(who, 'student');
  await data('Owner', 'POST', `/institutions/${school._id}/programs`, { name, department: 'General', classSection: section._id, durationTerms: 1, admissionFee: 1000, totalTuitionFee: 10000, currency: 'PKR', ...extra }, 201);
  const application = await model('InstitutionApplication').create({ institution: school._id, applicant: u[who]._id, program: name, status: 'submitted', submittedAt: new Date() });
  await data('Owner', 'POST', `/institution-applications/${application._id}/accept`, {});
  return model('Fee').find({ student: u[who]._id, feeType: 'tuition' }).lean();
}

before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all(['ManualPayment', 'CommissionEntry', 'CommissionStatement'].map((m) => model(m).init()));
  await account('CareerZ', 'super_admin');
  await account('Owner', 'institution_owner', { payoutAccount: { method: 'bank_transfer', bankName: 'HBL', accountTitle: 'School', accountNumber: 'PK13HABB0000001123456702' } });
  school = await model('Institution').create({ name: 'Split School', slug: 'split-school', type: 'school', country: 'PK', owner: u.Owner._id, verificationStatus: 'approved', status: 'active' });
  section = await model('ClassSection').create({ institution: school._id, name: 'A' });
  await model('Setting').create({ key: 'institution_fee_commission_percent', value: 7 });
  await model('Setting').create({ key: 'platform_payment_account', value: { accountTitle: 'CareerZ', bankName: 'UBL', accountNumber: '0833272270819' } });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { await new Promise((r) => server.close(r)); await mongoose.disconnect(); await mongo.stop(); });

test('10,000 with one installment (or none given) is one bill of 10,000', async () => {
  for (const [who, extra] of [['One', { installments: 1 }], ['Blank', {}]]) {
    assert.deepEqual((await admit(who, `Programme ${who}`, extra)).map((f) => f.amount), [10000]);
  }
});

test('4 installments are 4 monthly bills that add up to the total; year dates and old schedules split as before', async () => {
  assert.deepEqual((await admit('Four', 'Programme Four', { installments: 4 })).map((f) => f.amount), [2500], 'only the current month is billed now');
  const plan = (extra) => buildPeriodPlan({ totalProgramFee: 10000, billingFrequency: 'monthly', firstDueDate: new Date(2026, 0, 10), ...extra }).map((p) => p.amount);
  assert.deepEqual(plan({ installments: 4 }), [2500, 2500, 2500, 2500]);
  assert.equal(Math.round(plan({ installments: 3 }).reduce((a, b) => a + b, 0) * 100) / 100, 10000, 'nothing lost in rounding');
  assert.equal(plan({ installments: 1, academicYearStart: new Date(2026, 0, 1), academicYearEnd: new Date(2026, 10, 1) }).length, 10, 'an academic year end decides');
  assert.equal(plan({}).length, 12, 'an older schedule keeps its split');
});

test('paying the 10,000: 7% = 700 is counted for CareerZ, billed on the statement, and marked paid', async () => {
  const me = await data('Owner', 'GET', '/billing/me');
  assert.deepEqual([me.enabled, me.applies, me.agreements[0].signed], [true, true, false], 'the agreement is on screen');
  await data('Owner', 'POST', '/billing/agreement', { name: 'Owner Sign', accept: true, category: 'institute', docKey: me.agreements[0].docKey, phone: '03001112233', whatsapp: '03001112233' }, 201);
  const [fee] = await model('Fee').find({ student: u.One._id, feeType: 'tuition' });
  const q = await data('One', 'GET', `/manual-payments/quote/fee/${fee._id}`);
  assert.deepEqual([q.currency, q.price, q.commission, q.total], ['PKR', 10000, 0, 10000], 'the student pays exactly 10,000');
  const leg = () => ({ amount: 10000, transactionId: `TXN${Date.now()}${++seq}`, paidOn: new Date().toISOString(), file: { name: 'r.png', data: PNG } });
  const mp = await data('One', 'POST', `/manual-payments/fee/${fee._id}`, { phone: '03001234567', seller: leg() }, 201);
  await data('Owner', 'PATCH', `/manual-payments/${mp._id}/confirm`, { received: true });
  assert.equal((await model('Fee').findById(fee._id)).status, 'paid');
  assert.deepEqual((await data('Owner', 'GET', '/billing/me')).unbilled.totals, { PKR: 700 });
  await data('CareerZ', 'POST', '/billing/admin/run', {});
  const [s] = (await data('Owner', 'GET', '/billing/me')).statements;
  assert.deepEqual([s.base, s.amount, s.status], [10000, 700, 'unpaid']);
  const pay = await data('Owner', 'POST', `/manual-payments/commission_statement/${s._id}`, { phone: '03001112233', commission: { ...leg(), amount: 700 } }, 201);
  await data('CareerZ', 'PATCH', `/manual-payments/${pay._id}/decide`, { decision: 'approve' });
  assert.equal((await data('Owner', 'GET', '/billing/me')).statements[0].status, 'paid');
});

test('billing set to One-time: unpaid monthly bills of admitted students become one bill; a student who paid keeps the old plan', async () => {
  const [first] = await admit('Monthly', 'Programme Switch', { installments: 12, additionalFees: { transport: { enabled: true, amount: 500, recurrence: 'every_cycle' } } });
  assert.equal(first.amount, 833.33);
  const program = await model('InstitutionProgram').findOne({ name: 'Programme Switch' });
  await account('Payer', 'student');
  const application = await model('InstitutionApplication').create({ institution: school._id, applicant: u.Payer._id, program: 'Programme Switch', status: 'submitted', submittedAt: new Date() });
  await data('Owner', 'POST', `/institution-applications/${application._id}/accept`, {});
  await model('Fee').updateOne({ student: u.Payer._id, feeType: 'tuition' }, { status: 'partially_paid', paidAmount: 100, outstandingAmount: 733.33 });
  const url = `/institution-fees/${school._id}/programs/${program._id}/billing`;
  const live = (who) => model('Fee').find({ student: u[who]._id, status: { $ne: 'cancelled' } }).sort({ feeType: 1 }).lean();

  await data('Owner', 'PATCH', url, { billingFrequency: 'one_time' });
  assert.equal((await live('Monthly')).find((f) => f.feeType === 'tuition').amount, 833.33, 'not asked: the agreed plan stays');

  assert.deepEqual((await data('Owner', 'PATCH', url, { billingFrequency: 'one_time', applyToStudents: true })).students, { changed: 1, kept: 1 });
  assert.deepEqual((await live('Monthly')).map((f) => [f.feeType, f.amount]), [['admission', 1000], ['transport', 500], ['tuition', 10000]], 'one bill, admission and transport not billed twice');
  assert.equal((await live('Payer')).find((f) => f.feeType === 'tuition').amount, 833.33);
  assert.equal((await model('InstitutionProgram').findById(program._id)).billingFrequency, 'one_time', 'the setting stays saved');

  assert.deepEqual((await data('Owner', 'PATCH', url, { billingFrequency: 'one_time', applyToStudents: true })).students, { changed: 0, kept: 1 }, 'saving again bills nothing twice');
  assert.equal(await require('../src/utils/feeSchedule').autoGenerateDueInvoices(school._id), 0);
  await data('Owner', 'PATCH', url, { billingFrequency: 'monthly', installments: 4, applyToStudents: true });
  assert.deepEqual((await live('Monthly')).map((f) => f.amount), [1000, 500, 2500], 'and back to monthly works too');
});

test('a wrong, dummy or other-bank account number is refused; a real IBAN is saved', async () => {
  const save = (body, code) => data('Owner', 'PUT', '/wallet/payout-account', { method: 'bank_transfer', bankName: 'HBL', accountTitle: 'Split School', ...body }, code);
  for (const accountNumber of ['12345678', '00000000000', 'PK36HABB0000001123456702', 'PK13HABB000000112345670', 'PK78UNIL0109000272270819']) await save({ accountNumber }, 422);
  await save({ method: 'mobile_wallet', bankName: 'JazzCash', accountNumber: '03001234567' }, 422);
  await save({ method: 'mobile_wallet', bankName: 'JazzCash', accountNumber: '03000000000' }, 422);
  await save({ accountNumber: 'pk13 habb 0000 0011 2345 6702' }, 200);
  assert.equal((await data('Owner', 'GET', '/wallet/payout-account')).problem, '');
  await model('User').updateOne({ _id: u.Owner._id }, { 'payoutAccount.accountNumber': '123456789' });
  assert.match((await data('Owner', 'GET', '/wallet/payout-account')).problem, /IBAN/, 'an old wrong account is pointed out');
});

test('admin hides a test institute and course: gone from public lists, dashboard keeps working, restorable', async () => {
  const names = async () => [(await data('One', 'GET', '/institutions')).length, (await data('One', 'GET', '/public/institutes')).total];
  const before = await names();
  assert.equal(before[0], 1);
  await data('CareerZ', 'POST', `/admin/moderation/institution/${school._id}/remove`, { reason: 'Test institute' });
  assert.deepEqual(await names(), [0, 0]);
  await fetch(`${base}/public/institutes/${school._id}`).then((r) => assert.equal(r.status, 404));
  assert.ok((await data('Owner', 'GET', `/institutions/${school._id}/programs`)).length > 0);
  assert.equal((await data('CareerZ', 'GET', '/admin/moderation/listings?kind=institution&status=removed'))[0].title, 'Split School');
  await data('CareerZ', 'POST', `/admin/moderation/institution/${school._id}/restore`, {});
  assert.deepEqual(await names(), before);

  await account('Teach', 'teacher');
  const course = await model('Course').create({ title: 'testing course', teacher: u.Teach._id, published: true });
  assert.equal((await data('One', 'GET', '/courses')).length, 1);
  await data('CareerZ', 'POST', `/admin/moderation/course/${course._id}/remove`, { reason: 'Test course' });
  assert.equal((await data('One', 'GET', '/courses')).length, 0);
  await data('Owner', 'POST', `/admin/moderation/course/${course._id}/restore`, {}, 403);
});
