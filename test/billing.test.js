const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

// Monthly billing over real HTTP: direct payments, the receiver's confirmation, the commission
// ledger, monthly statements, paying them, and what happens when they are not paid.
process.env.NODE_ENV = 'test';
process.env.DISABLE_SUBSCRIPTION_LIMITS = 'true';
const notifications = require('../src/services/notification.service');
mock.method(notifications, 'notify', async () => ({}));
mock.method(notifications, 'notifyAdmins', async () => {});
mock.method(notifications, 'notifyParentsOfStudent', async () => {});
const app = require('../src/app');
const env = require('../src/config/env');
const billing = require('../src/services/billing.service');
const model = (n) => require(`../src/models/${n}`);

let mongo, server, base, school;
const u = {};
async function account(name, roles, extra = {}) {
  roles = [].concat(roles);
  u[name] = await model('User').create({ fullName: name, email: `${name.toLowerCase()}@bill.test`, passwordHash: 'x', emailVerified: true, roles, ...extra });
  for (const role of roles) {
    await model('RoleRequest').create({ user: u[name]._id, requestedRole: role, status: 'approved' });
    await model('UserProfile').create({ user: u[name]._id, role, completed: true, percent: 100 });
  }
}
async function api(who, method, path, body) {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${jwt.sign({ sub: String(u[who]._id) }, env.jwt.accessSecret, { expiresIn: '30m' })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const is = (r, code, msg) => assert.equal(r.status, code, `${msg} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
const data = async (who, method, path, body, code = 200) => { const r = await api(who, method, path, body); is(r, code, `${who} ${method} ${path}`); return r.body.data; };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
let seq = 0;
const leg = (amount) => ({ amount, transactionId: `TXN${Date.now()}${++seq}`, paidOn: new Date().toISOString(), file: { name: 'receipt.png', data: PNG } });
const bank = { method: 'bank_transfer', bankName: 'HBL', accountTitle: 'Owner Account', accountNumber: 'PK36HABB0000001123456702' };
const newFee = (amount) => model('Fee').create({ institution: school._id, student: u.Kid._id, recordedBy: u.Owner._id, title: `Fee ${amount}`, amount, currency: 'PKR', status: 'pending', dueDate: new Date(Date.now() + 864e5) });
const quote = (who, kind, id, query = '') => api(who, 'GET', `/manual-payments/quote/${kind}/${id}${query}`);
const payDirect = (who, kind, id, amount) => api(who, 'POST', `/manual-payments/${kind}/${id}`, { phone: '03001234567', seller: leg(amount) });
const confirm = (who, id, received = true, note = '') => api(who, 'PATCH', `/manual-payments/${id}/confirm`, { received, note });
const signAs = async (who) => { const me = await data(who, 'GET', '/billing/me'); return api(who, 'POST', '/billing/agreement', { name: `${who} Signature`, accept: true, version: me.agreement.version, phone: '03001112233', whatsapp: '03001112233' }); };
const entries = (who) => model('CommissionEntry').find({ account: u[who]._id }).sort({ createdAt: 1 }).lean();
const hold = async (who) => (await model('User').findById(u[who]._id)).billingHold;
const later = (days) => new Date(Date.now() + days * 864e5);

before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all(['ManualPayment', 'CommissionEntry', 'CommissionStatement'].map((m) => model(m).init()));
  await account('CareerZ', 'super_admin');
  await account('FinanceStaff', 'platform_staff');
  await model('StaffProfile').create({ user: u.FinanceStaff._id, departments: ['finance'], active: true, addedBy: u.CareerZ._id });
  await account('Owner', 'institution_owner', { phone: '03001112233', payoutAccount: bank });
  await account('Clerk', 'institution_staff');
  await account('Kid', 'student', { phone: '03002223344' });
  await account('Tutor', 'teacher', { phone: '03004445566', payoutAccount: bank });
  await account('Agent', 'education_agent', { phone: '03005556677', payoutAccount: bank });
  await account('Boss', 'employer', { phone: '03006667788' });
  school = await model('Institution').create({ name: 'Bill School', slug: 'bill-school', type: 'school', country: 'PK', owner: u.Owner._id, verificationStatus: 'approved', status: 'active', staff: [{ user: u.Clerk._id, permissions: ['fee:manage'] }] });
  for (const [key, value] of [['institution_fee_commission_percent', 10], ['course_commission_percent', 20], ['tutoring_commission_percent', 5], ['recruitment_platform_fee_percent', 15], ['marketplace_commission_percent', 8]]) await model('Setting').create({ key, value });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { await new Promise((r) => server.close(r)); await mongoose.disconnect(); await mongo.stop(); });

test('switched off: nothing changes; only the Super Admin switches it on, and only with a CareerZ account saved', async () => {
  assert.equal((await data('Owner', 'GET', '/billing/me')).enabled, false);
  is(await api('FinanceStaff', 'PUT', '/billing/admin/settings', { enabled: true }), 403, 'finance staff');
  is(await api('Owner', 'GET', '/billing/admin'), 403, 'institute owner');
  is(await api('CareerZ', 'PUT', '/billing/admin/settings', { enabled: true }), 409, 'no CareerZ account yet');
  is(await api('CareerZ', 'PUT', '/manual-payments/platform-account', { accountTitle: 'CareerZ', bankName: 'UBL', accountNumber: '0833272270819' }), 200, 'account');
  is(await api('CareerZ', 'PUT', '/billing/admin/settings', { suspendAfterDays: 3, restrictAfterDays: 5 }), 422, 'order of stages');
  const fee = await newFee(700);
  const q = (await quote('Kid', 'fee', fee._id)).body.data;
  assert.deepEqual([q.direct, q.commission, q.total], [false, 70, 770], 'old two-receipt flow while off');
  is(await api('CareerZ', 'PUT', '/billing/admin/settings', { enabled: true }), 200, 'switch on');
});

test('agreement: no payment until the receiver signs; signature, name and version are checked', async () => {
  const fee = await newFee(1000);
  is(await quote('Kid', 'fee', fee._id), 409, 'institute has not signed');
  const me = await data('Owner', 'GET', '/billing/me');
  assert.equal(me.agreement.signed, false);
  assert.deepEqual(me.agreement.rates.map((r) => r.rate), [10, 20, 5, 15, 8]);
  is(await api('Owner', 'POST', '/billing/agreement', { name: 'Owner', version: me.agreement.version }), 422, 'not accepted');
  is(await api('Owner', 'POST', '/billing/agreement', { name: '', accept: true, version: me.agreement.version }), 422, 'no name');
  is(await api('Owner', 'POST', '/billing/agreement', { name: 'Owner Sign', accept: true, version: 99 }), 409, 'wrong version');
  await model('User').updateOne({ _id: u.Owner._id }, { $unset: { phone: 1 } });
  is(await api('Owner', 'POST', '/billing/agreement', { name: 'Owner Sign', accept: true, version: me.agreement.version, whatsapp: '03001112233' }), 422, 'no phone');
  is(await api('Owner', 'POST', '/billing/agreement', { name: 'Owner Sign', accept: true, version: me.agreement.version, phone: '03001112233' }), 422, 'no WhatsApp');
  is(await signAs('Owner'), 201, 'sign');
  assert.equal((await data('Owner', 'GET', '/billing/me')).agreement.signed, true);
  const q = (await quote('Kid', 'fee', fee._id)).body.data;
  assert.deepEqual([q.direct, q.commission, q.sellerAmount, q.total, q.stage, q.yourCommission], [true, 0, 1000, 1000, 'seller', 0], 'the student pays only the fee');
  assert.equal(q.seller.account.accountNumber, bank.accountNumber, 'the institute account is shown at once');
  assert.equal(q.billed, undefined);
});

test('fee: one receipt to the institute, its confirmation grants the fee and counts the commission once', async () => {
  const fee = await newFee(2000);
  const sent = await payDirect('Kid', 'fee', fee._id, 2000); is(sent, 201, 'receipt');
  const id = sent.body.data._id;
  assert.equal(sent.body.data.direct, true);
  assert.equal((await model('Fee').findById(fee._id)).status, 'pending', 'nothing granted before confirmation');
  assert.equal((await data('CareerZ', 'GET', '/manual-payments/admin')).some((m) => m._id === id), false, 'not in the admin queue');
  assert.equal((await data('CareerZ', 'GET', '/manual-payments/admin?status=waiting_receiver')).some((m) => m._id === id), true);
  is(await confirm('Kid', id), 404, 'payer cannot confirm');
  const [a, b] = await Promise.all([confirm('Owner', id), confirm('Owner', id)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], 'double click counts once');
  assert.equal((await model('Fee').findById(fee._id)).status, 'paid');
  const rows = (await entries('Owner')).filter((e) => String(e.fee) === String(fee._id));
  assert.deepEqual(rows.map((e) => [e.base, e.rate, e.amount]), [[2000, 10, 200]]);
});

test('receiver says it did not arrive, or stays silent: CareerZ decides; rejection counts nothing', async () => {
  const fee = await newFee(500);
  const sent = (await payDirect('Kid', 'fee', fee._id, 500)).body.data;
  is(await confirm('Owner', sent._id, false, 'Nothing in the statement'), 200, 'denied');
  assert.ok((await data('CareerZ', 'GET', '/manual-payments/admin')).some((m) => m._id === sent._id), 'in the admin queue');
  is(await api('CareerZ', 'PATCH', `/manual-payments/${sent._id}/decide`, { decision: 'reject', note: 'Fake receipt' }), 200, 'reject');
  assert.equal((await model('Fee').findById(fee._id)).status, 'pending');

  const silent = (await payDirect('Kid', 'fee', fee._id, 500)).body.data;
  // Sent six days ago (a clock moved forward could cross into next month and issue the bills).
  await model('ManualPayment').collection.updateOne({ _id: new mongoose.Types.ObjectId(silent._id) }, { $set: { createdAt: later(-6) } });
  await billing.runBilling();
  assert.ok((await model('ManualPayment').findById(silent._id)).escalatedAt, 'escalated after 5 days');
  assert.equal((await model('Fee').findById(fee._id)).status, 'pending', 'never approved by itself');
  is(await api('FinanceStaff', 'PATCH', `/manual-payments/${silent._id}/decide`, { decision: 'approve', note: 'Called the institute' }), 200, 'admin approves');
  assert.equal((await entries('Owner')).filter((e) => String(e.fee) === String(fee._id)).length, 1);
});

test('counter cash is recorded by the institute and counted', async () => {
  const fee = await newFee(3000);
  is(await api('Kid', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash', reference: 'R-1' }), 403, 'student');
  is(await api('Clerk', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash' }), 422, 'no reference');
  is(await api('Clerk', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash', reference: 'R-1' }), 200, 'fee staff records');
  assert.equal((await model('Fee').findById(fee._id)).status, 'paid');
  is(await api('Clerk', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash', reference: 'R-2' }), 400, 'already paid');
  assert.deepEqual((await entries('Owner')).filter((e) => String(e.fee) === String(fee._id)).map((e) => e.amount), [300]);
});

test('course and tuition: the teacher signs, the buyer pays the teacher, the teacher is billed', async () => {
  const course = await model('Course').create({ title: 'Maths', teacher: u.Tutor._id, price: 4000, isFree: false, currency: 'PKR', published: true });
  is(await quote('Kid', 'course', course._id), 409, 'teacher has not signed');
  is(await signAs('Tutor'), 201, 'sign');
  const sent = await payDirect('Kid', 'course', course._id, 4000); is(sent, 201, 'course receipt');
  is(await confirm('Tutor', sent.body.data._id), 200, 'confirm');
  assert.ok(await model('Enrollment').exists({ student: u.Kid._id, course: course._id }));
  const link = await model('TeacherStudentLink').create({ teacher: u.Tutor._id, student: u.Kid._id, status: 'active', feeAmount: 6000, feeCurrency: 'PKR', invitedBy: u.Tutor._id, subject: 'Physics', course: course._id });
  const t = await payDirect('Kid', 'tutoring', link._id, 6000); is(t, 201, 'tuition receipt');
  is(await confirm('Tutor', t.body.data._id), 200, 'confirm');
  assert.ok((await model('TeacherStudentLink').findById(link._id)).feePaidAt);
  assert.deepEqual((await entries('Tutor')).map((e) => [e.kind, e.amount]), [['course', 800], ['tutoring', 300]]);
});

test('agent commission and recruitment invoice: the employer / institute is billed, the agent gets the full share', async () => {
  const job = await model('Job').create({ title: 'Clerk', company: 'Boss Co', postedBy: u.Boss._id, country: 'PK', description: 'x'.repeat(40), status: 'active' });
  const commission = await model('Commission').create({ agent: u.Agent._id, employer: u.Boss._id, job: job._id, application: new mongoose.Types.ObjectId(), amount: 8000, currency: 'PKR' });
  is(await quote('Boss', 'agent_commission', commission._id), 403, 'employer must sign first');
  is(await signAs('Boss'), 201, 'sign');
  const q = (await quote('Boss', 'agent_commission', commission._id)).body.data;
  assert.deepEqual([q.total, q.yourCommission], [8000, 1200]);
  const sent = await payDirect('Boss', 'agent_commission', commission._id, 8000); is(sent, 201, 'receipt');
  is(await confirm('Agent', sent.body.data._id), 200, 'agent confirms');
  assert.equal((await model('Commission').findById(commission._id)).status, 'paid');
  assert.deepEqual((await entries('Boss')).map((e) => e.amount), [1200]);
  assert.equal((await entries('Agent')).length, 0);

  const invoice = await model('RecruitmentInvoice').create({ number: 'RI-1', agreement: new mongoose.Types.ObjectId(), institution: school._id, agent: u.Agent._id, commission: new mongoose.Types.ObjectId(), currency: 'PKR', grossFee: 11000, platformFee: 1000, processingCharges: 0, agentEarning: 10000, dueDate: later(10) });
  const inv = await payDirect('Owner', 'recruitment_invoice', invoice._id, 10000); is(inv, 201, 'invoice receipt');
  is(await confirm('Agent', inv.body.data._id), 200, 'agent confirms');
  assert.equal((await model('RecruitmentInvoice').findById(invoice._id)).status, 'paid');
  assert.deepEqual((await entries('Owner')).filter((e) => e.kind === 'recruitment_invoice').map((e) => e.amount), [1000]);
});

test('statements: nothing before the month ends; one bill per account after it, never twice', async () => {
  await billing.runBilling();
  assert.equal(await model('CommissionStatement').countDocuments(), 0, 'this month is not billed yet');
  const nextMonth = later(32);
  await billing.generateStatements({ now: nextMonth });
  await billing.generateStatements({ now: nextMonth });
  const all = await model('CommissionStatement').find().lean();
  assert.equal(all.length, 3, 'owner, tutor, employer');
  const of = (who) => all.find((s) => String(s.account) === String(u[who]._id));
  assert.deepEqual([of('Owner').amount, of('Owner').count, of('Tutor').amount, of('Boss').amount], [200 + 50 + 300 + 1000, 4, 1100, 1200]);
  const detail = await data('Owner', 'GET', `/billing/statements/${of('Owner')._id}`);
  assert.equal(detail.lines.length, 4);
  is(await api('Tutor', 'GET', `/billing/statements/${of('Owner')._id}`), 404, 'another account');
  assert.equal((await data('Owner', 'GET', '/billing/me')).statements.length, 1);
});

test('unpaid statement: restricted, then suspended; a receipt pauses it; approval opens the account', async () => {
  const s = await model('CommissionStatement').findOne({ account: u.Owner._id });
  await model('CommissionStatement').updateMany({ account: { $ne: u.Owner._id } }, { $set: { dueDate: later(365) } });
  const overdueBy = async (days) => { await model('CommissionStatement').updateOne({ _id: s._id }, { $set: { dueDate: later(-days) } }); await billing.runBilling(); };
  const newInvoice = (who) => api(who, 'POST', `/institutions/${school._id}/fees`, { studentId: String(u.Kid._id), title: 'New', amount: 10 });

  await overdueBy(1); assert.equal(await hold('Owner'), '', 'inside the grace days');
  await overdueBy(4); assert.equal(await hold('Owner'), 'restricted');
  is(await newInvoice('Owner'), 403, 'no new invoices');
  is(await newInvoice('Clerk'), 403, 'staff are held too');
  is(await api('Owner', 'PATCH', `/institutions/${school._id}`, { city: 'Lahore' }), 200, 'ordinary edits still work');

  await overdueBy(16); assert.equal(await hold('Owner'), 'suspended');
  is(await api('Owner', 'PATCH', `/institutions/${school._id}`, { city: 'Karachi' }), 403, 'no changes');
  is(await api('Clerk', 'PATCH', `/institutions/fees/${(await newFee(10))._id}/pay`, { paidVia: 'Cash', reference: 'x1' }), 403, 'staff cannot either');
  is(await api('Owner', 'GET', `/institutions/${school._id}/fees`), 200, 'can still read');
  is(await api('Kid', 'GET', '/billing/me'), 200, 'students are not affected');
  is(await quote('Kid', 'fee', (await newFee(100))._id), 200, 'students can still pay fees');

  is(await quote('Tutor', 'commission_statement', s._id), 404, 'someone else’s bill');
  const q = (await quote('Owner', 'commission_statement', s._id)).body.data;
  assert.deepEqual([q.total, q.commission, q.direct], [1550, 1550, false]);
  const paid = await api('Owner', 'POST', `/manual-payments/commission_statement/${s._id}`, { phone: '03001112233', commission: leg(1550) });
  is(paid, 201, 'suspended account can pay');
  await billing.runBilling(); assert.equal(await hold('Owner'), '', 'paused while CareerZ checks');
  is(await api('CareerZ', 'PATCH', `/billing/admin/statements/${s._id}`, { action: 'waive', note: 'x y z' }), 409, 'receipt waiting');
  is(await api('CareerZ', 'PATCH', `/manual-payments/${paid.body.data._id}/decide`, { decision: 'reject', note: 'Wrong receipt' }), 200, 'reject');
  await billing.runBilling(); assert.equal(await hold('Owner'), 'suspended', 'held again');
  const again = await api('Owner', 'POST', `/manual-payments/commission_statement/${s._id}`, { phone: '03001112233', commission: leg(1550) });
  is(await api('CareerZ', 'PATCH', `/manual-payments/${again.body.data._id}/decide`, { decision: 'approve' }), 200, 'approve');
  assert.equal((await model('CommissionStatement').findById(s._id)).status, 'paid');
  assert.equal(await hold('Owner'), '');
  is(await quote('Owner', 'commission_statement', s._id), 409, 'already paid');
});

test('admin: extend, waive, adjust, refund credit, rate change needs a new signature, switching off clears holds', async () => {
  const s = await model('CommissionStatement').findOne({ account: u.Tutor._id });
  await model('CommissionStatement').updateOne({ _id: s._id }, { $set: { dueDate: later(-20) } });
  await billing.runBilling(); assert.equal(await hold('Tutor'), 'suspended');
  const course = await model('Course').create({ title: 'Art', teacher: u.Tutor._id, price: 100, isFree: false, currency: 'PKR', published: true });
  is(await quote('Kid', 'course', course._id), 409, 'suspended teacher cannot sell');
  is(await api('CareerZ', 'PATCH', `/billing/admin/statements/${s._id}`, { action: 'extend', days: 5 }), 422, 'reason needed');
  is(await api('FinanceStaff', 'PATCH', `/billing/admin/statements/${s._id}`, { action: 'extend', days: 5, note: 'Asked by phone' }), 200, 'extend');
  assert.equal(await hold('Tutor'), '');
  is(await api('CareerZ', 'PATCH', `/billing/admin/statements/${s._id}`, { action: 'waive', note: 'Goodwill' }), 200, 'waive');

  is(await api('CareerZ', 'POST', '/billing/admin/adjustments', { email: 'tutor@bill.test', amount: -50, note: 'Credit for a mistake' }), 201, 'credit');
  const run = await data('CareerZ', 'POST', '/billing/admin/run');
  assert.equal(run.created, 0, 'a credit alone makes no bill');

  const fee = await newFee(900);
  is(await api('Owner', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash', reference: 'R-9' }), 200, 'cash');
  await model('Fee').updateOne({ _id: fee._id }, { $set: { 'refund.status': 'requested', 'refund.amount': 900 } });
  is(await api('Owner', 'PATCH', `/institutions/fees/${fee._id}/refund/decide`, { decision: 'refunded' }), 200, 'refund');
  assert.deepEqual((await entries('Owner')).filter((e) => String(e.fee) === String(fee._id)).map((e) => e.amount), [90, -90]);

  await model('Setting').updateOne({ key: 'institution_fee_commission_percent' }, { $set: { value: 12 } });
  assert.equal((await data('Owner', 'GET', '/billing/me')).agreement.signed, false, 'new rate, new signature');
  is(await signAs('Owner'), 201, 'sign again');
  assert.equal(await model('BillingAgreement').countDocuments({ user: u.Owner._id }), 2, 'old signature kept');

  const view = await data('CareerZ', 'GET', '/billing/admin');
  assert.equal(view.totals.PKR.collected, 1550);
  await model('User').updateOne({ _id: u.Boss._id }, { $set: { billingHold: 'suspended' } });
  is(await api('CareerZ', 'PUT', '/billing/admin/settings', { enabled: false }), 200, 'off');
  assert.equal(await hold('Boss'), '');
  assert.equal((await quote('Kid', 'fee', (await newFee(100))._id)).body.data.direct, false);
});

test('admin sees every contact and account detail, warns, and overdue reminders repeat', async () => {
  is(await api('Owner', 'GET', `/billing/admin/accounts/${u.Tutor._id}`), 403, 'not for users');
  const d = await data('CareerZ', 'GET', `/billing/admin/accounts/${u.Owner._id}`);
  assert.equal(d.account.email, 'owner@bill.test');
  assert.equal(d.account.whatsapp, '03001112233');
  assert.equal(d.account.payoutAccount.accountNumber, bank.accountNumber);
  assert.equal(d.institutions[0].name, 'Bill School');
  is(await api('CareerZ', 'POST', `/billing/admin/accounts/${u.Owner._id}/warn`, { message: 'short' }), 422, 'too short');
  is(await api('Kid', 'POST', `/billing/admin/accounts/${u.Owner._id}/warn`, { message: 'Pay your bill please.' }), 403, 'student');
  is(await api('CareerZ', 'POST', `/billing/admin/accounts/${u.Owner._id}/warn`, { message: 'Pay your bill this week.' }), 201, 'warned');
  assert.ok(await model('Message').exists({ from: u.CareerZ._id, to: u.Owner._id }), 'in their messages');
  assert.equal((await data('CareerZ', 'GET', `/billing/admin/accounts/${u.Owner._id}`)).warnings.length, 1);
  is(await api('Owner', 'POST', '/messages', { to: String(u.CareerZ._id), text: 'I will pay today' }), 201, 'can reply');

  await model('Setting').updateOne({ key: 'billing_settings' }, { $set: { 'value.enabled': true } });
  const s = await model('CommissionStatement').create({ number: 'CZB-R', account: u.Tutor._id, period: '2026-11', currency: 'PKR', base: 10, amount: 1, count: 1, dueDate: later(-1) });
  const marks = async () => (await model('CommissionStatement').findById(s._id)).noticed.length;
  await billing.runBilling(); await billing.runBilling(); assert.equal(await marks(), 1, 'once a period');
  await billing.runBilling({ now: later(3) }); assert.equal(await marks(), 2, 'again after three days');
});

const listing = (price, extra = {}) => model('Product').create({ seller: u.Shop._id, title: `Item ${price}`, price, currency: 'PKR', category: 'stationery', stock: 20, status: 'active', ...extra });
const shipping = { name: 'Kid Khan', phone: '03002223344', cnic: '35202-1234567-1', address: 'House 12, Street 4, Model Town', city: 'Lahore', province: 'Punjab' };
const placeOrder = async (p) => (await data('Kid', 'POST', `/marketplace/products/${p._id}/orders`, { quantity: 1, shipping }, 201));
const orderNow = (id) => model('Order').findById(id).select('+deliveryCode').lean();
async function paidOrder(price) {
  const o = await placeOrder(await listing(price));
  const mp = (await payDirect('Kid', 'marketplace_order', o._id, price)).body.data;
  is(await confirm('Shop', mp._id), 200, 'seller confirms');
  return o;
}

test('marketplace: the buyer pays the seller, the seller confirms, the commission is billed, no wallet balance', async () => {
  await account('Shop', 'marketplace_seller', { phone: '03007778899', payoutAccount: bank });
  const p = await listing(1000);
  const o = await placeOrder(p);
  is(await quote('Kid', 'marketplace_order', o._id), 409, 'seller has not signed');
  is(await signAs('Shop'), 201, 'seller signs');
  const q = (await quote('Kid', 'marketplace_order', o._id)).body.data;
  assert.deepEqual([q.direct, q.commission, q.total], [true, 0, 1000], 'buyer pays only the price, to the seller');
  assert.equal((await data('Kid', 'GET', '/marketplace/orders/mine')).find((x) => x._id === o._id).direct, true);
  const mp = (await payDirect('Kid', 'marketplace_order', o._id, 1000)).body.data;
  is(await api('Shop', 'PATCH', `/marketplace/orders/${o._id}/status`, { status: 'cancelled' }), 409, 'cannot cancel while the receipt is unanswered');
  is(await confirm('Shop', mp._id), 200, 'seller confirms');
  let row = await orderNow(o._id);
  assert.deepEqual([row.paymentStatus, row.direct, row.escrow.status, row.escrow.fee], ['paid', true, 'held', 0]);
  assert.equal((await entries('Shop')).at(-1).amount, 80);
  const desk = await data('CareerZ', 'GET', '/marketplace/admin/escrow');
  assert.equal(desk.rows.some((x) => x._id === o._id), false, 'CareerZ holds nothing');
  is(await api('Shop', 'PATCH', `/marketplace/orders/${o._id}/payment-status`, { paymentStatus: 'pending' }), 409, 'seller cannot undo a payment');
  is(await api('Shop', 'POST', `/marketplace/orders/${o._id}/deliver`, { code: row.deliveryCode }), 200, 'delivered with code');
  row = await orderNow(o._id);
  assert.equal(row.status, 'completed');
  const wallet = await data('Shop', 'GET', '/marketplace/sellers/mine/wallet');
  assert.equal(wallet.PKR?.availableBalance || 0, 0, 'money paid straight to the seller is not withdrawable again');
});

test('marketplace refunds: the seller sends it, and commission comes back only when the buyer confirms', async () => {
  const o = await paidOrder(2000);
  is(await api('Kid', 'POST', `/marketplace/orders/${o._id}/cancel`, { reason: 'changed mind' }), 200, 'buyer cancels before packing');
  assert.equal((await orderNow(o._id)).escrow.status, 'refund_due');
  const count = async () => (await entries('Shop')).filter((e) => e.kind === 'refund').length;
  is(await api('Kid', 'POST', `/marketplace/orders/${o._id}/refund-sent`, { reference: 'FAKE1234' }), 404, 'buyer is not the seller');
  is(await api('Shop', 'POST', `/marketplace/orders/${o._id}/refund-sent`, { reference: 'RF123456' }), 200, 'seller records it');
  assert.equal(await count(), 0, 'no credit on the seller word alone');
  is(await api('Kid', 'POST', `/marketplace/orders/${o._id}/refund-received`), 200, 'buyer confirms');
  is(await api('Kid', 'POST', `/marketplace/orders/${o._id}/refund-received`), 409, 'once');
  assert.equal(await count(), 1);
  assert.equal((await entries('Shop')).at(-1).amount, -160);
  assert.equal((await orderNow(o._id)).paymentStatus, 'refunded');
});

test('marketplace dispute on a direct order: the seller must refund; CareerZ can record it', async () => {
  const o = await paidOrder(500);
  is(await api('Kid', 'POST', `/marketplace/orders/${o._id}/dispute`, { reason: 'The item never arrived at my house' }), 200, 'dispute');
  is(await api('CareerZ', 'PATCH', `/marketplace/admin/orders/${o._id}/dispute`, { decision: 'refund', note: 'Seller has no courier slip' }), 200, 'decide');
  assert.equal((await orderNow(o._id)).escrow.status, 'refund_due');
  is(await api('CareerZ', 'PATCH', `/marketplace/admin/orders/${o._id}/refunded`, { reference: 'RF999999' }), 200, 'recorded');
  assert.equal((await entries('Shop')).at(-1).amount, -40);
});

test('freelance, donations and CareerZ sales are not touched by monthly billing', () => {
  for (const kind of ['freelance_milestone', 'donation', 'sponsorship_payment', 'subscription', 'featured_job', 'employer_package', 'ad_free', 'wallet_topup']) assert.equal(billing.DIRECT_KINDS.includes(kind), false, kind);
});
