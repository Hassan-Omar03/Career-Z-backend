const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

// Commission agreements over real HTTP: the right one for every category, sent by itself on
// approval, custom ones, auto/manual percentages, the signed copy to CareerZ, and privacy.
process.env.NODE_ENV = 'test';
process.env.DISABLE_SUBSCRIPTION_LIMITS = 'true';
const notes = [];
const notifications = require('../src/services/notification.service');
mock.method(notifications, 'notify', async (user, n) => { notes.push({ user: String(user), ...n }); return {}; });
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
const bank = { method: 'bank_transfer', bankName: 'HBL', accountTitle: 'Owner Account', accountNumber: 'PK13HABB0000001123456702' };
const newFee = (amount) => model('Fee').create({ institution: school._id, student: u.Kid._id, recordedBy: u.Owner._id, title: `Fee ${amount}`, amount, currency: 'PKR', status: 'pending', dueDate: new Date(Date.now() + 864e5) });
const quote = (who, kind, id, query = '') => api(who, 'GET', `/manual-payments/quote/${kind}/${id}${query}`);
const signAs = async (who, category) => {
  const a = (await data(who, 'GET', '/billing/me')).agreements.find((x) => !category || x.category === category);
  return api(who, 'POST', '/billing/agreement', { name: `${who} Signature`, accept: true, category: a.category, docKey: a.docKey, rates: a.rateMark, phone: '03001112233', whatsapp: '03001112233' });
};

const docs = async (who) => Object.fromEntries((await data(who, 'GET', '/billing/me')).agreements.map((a) => [a.category, a]));
const inbox = (who) => model('Message').find({ to: u[who]._id }).sort({ createdAt: 1 }).lean();

before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all(['ManualPayment', 'CustomAgreement', 'AgreementDispatch', 'BillingAgreement'].map((m) => model(m).init()));
  await account('CareerZ', 'super_admin');
  await account('FinanceStaff', 'platform_staff');
  await model('StaffProfile').create({ user: u.FinanceStaff._id, departments: ['finance'], active: true, addedBy: u.CareerZ._id });
  await account('Owner', 'institution_owner', { payoutAccount: bank });
  await account('Kid', 'student');
  await account('Tutor', 'teacher', { payoutAccount: bank });
  await account('Worker', 'teacher');
  await account('Agent', 'education_agent');
  await account('Boss', 'employer');
  await account('Giver', 'donor');
  await account('Shop', 'marketplace_seller', { payoutAccount: bank });
  await account('Multi', ['institution_owner', 'employer']);
  await model('User').create({ fullName: 'Waiting', email: 'waiting@bill.test', passwordHash: 'x', emailVerified: true, roles: [] }).then((x) => { u.Waiting = x; });
  school = await model('Institution').create({ name: 'Ag School', slug: 'ag-school', type: 'school', country: 'PK', owner: u.Owner._id, verificationStatus: 'approved', status: 'active' });
  await model('TeacherProfile').create({ user: u.Worker._id, institutions: [school._id], independent: false });
  for (const [key, value] of [['institution_fee_commission_percent', 10], ['course_commission_percent', 20], ['tutoring_commission_percent', 5], ['recruitment_platform_fee_percent', 15], ['marketplace_commission_percent', 8], ['marketplace_commission_percent:books', 25], ['donation_commission_percent', 3]]) await model('Setting').create({ key, value });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  is(await api('CareerZ', 'PUT', '/manual-payments/platform-account', { accountTitle: 'CareerZ', bankName: 'UBL', accountNumber: '0833272270819' }), 200, 'account');
});
after(async () => { await new Promise((r) => server.close(r)); await mongoose.disconnect(); await mongo.stop(); });

test('every category gets its own agreement with its percentages', async () => {
  const cats = async (who) => Object.keys(await docs(who));
  assert.deepEqual(await cats('Owner'), ['institute']);
  assert.deepEqual(await cats('Tutor'), ['teacher']);
  assert.deepEqual(await cats('Worker'), [], 'a teacher only employed by an institute signs nothing');
  assert.deepEqual(await cats('Boss'), ['employer']);
  assert.deepEqual(await cats('Agent'), ['agent']);
  assert.deepEqual(await cats('Giver'), ['donor']);
  assert.deepEqual(await cats('Shop'), ['seller']);
  assert.deepEqual(await cats('Multi'), ['institute', 'employer'], 'two roles, two agreements');
  assert.deepEqual(await cats('Kid'), []);
  assert.deepEqual((await docs('Shop')).seller.rates.map((r) => [r.id, r.rate]), [['marketplace', 8], ['marketplace:books', 25]]);
  assert.deepEqual((await docs('Tutor')).teacher.rates.map((r) => [r.id, r.rate]), [['course', 20], ['tutoring', 5]]);
  await model('Product').create({ seller: u.Kid._id, title: 'Old bag', price: 100, currency: 'PKR', category: 'stationery', stock: 1, status: 'active' });
  assert.deepEqual(await cats('Kid'), ['seller'], 'a student who starts selling');
});

test('approval sends the agreement by itself, once, as a private message to sign', async () => {
  const verification = require('../src/services/accountVerification.service');
  const request = await model('RoleRequest').create({ user: u.Waiting._id, requestedRole: 'employer', status: 'under_review' });
  await verification.decide({ requestId: request._id, admin: u.CareerZ, action: 'approve' });
  const mail = await inbox('Waiting');
  assert.equal(mail.length, 1);
  assert.equal(mail[0].attachments[0].url, 'agreement:sign:employer');
  assert.match(mail[0].text, /15%/);
  assert.ok(notes.some((n) => n.user === String(u.Waiting._id) && /sign/i.test(n.title)));
  const agreements = require('../src/services/agreements.service');
  assert.ok(await agreements.dispatch() > 0, 'accounts approved earlier get theirs too');
  assert.equal(await agreements.dispatch(), 0, 'never twice');
  assert.equal((await inbox('Waiting')).length, 1);
  assert.equal((await inbox('Worker')).length, 0);
});

test('signing sends the signed file to CareerZ; only the signer and CareerZ can open it', async () => {
  is(await signAs('Owner'), 201, 'sign');
  is(await signAs('Owner'), 201, 'again does nothing');
  const mail = (await inbox('CareerZ')).filter((m) => String(m.from) === String(u.Owner._id));
  assert.equal(mail.length, 1);
  assert.match(mail[0].attachments[0].name, /\.pdf$/);
  const id = mail[0].attachments[0].url.split(':')[1];
  const copy = await data('CareerZ', 'GET', `/billing/agreements/${id}`);
  assert.deepEqual([copy.title, copy.signedName, copy.rates[0].rate], ['Institute Commission Agreement', 'Owner Signature', 10]);
  is(await api('Owner', 'GET', `/billing/agreements/${id}`), 200, 'owner');
  is(await api('FinanceStaff', 'GET', `/billing/agreements/${id}`), 200, 'finance');
  for (const other of ['Tutor', 'Kid', 'Boss']) is(await api(other, 'GET', `/billing/agreements/${id}`), 404, other);
  is(await api('Tutor', 'GET', '/billing/agreements/nonsense'), 404, 'bad id');
  assert.equal((await data('CareerZ', 'GET', '/billing/admin')).agreements.length, 1);
});

test('manual percentage of a category: shown, needs a new signature, and really charged', async () => {
  const before = (await data('CareerZ', 'GET', '/billing/admin')).categories.find((c) => c.id === 'institute');
  const body = { title: before.title, text: before.text, rates: { fee: 12.5, course: null } };
  is(await api('FinanceStaff', 'PUT', '/billing/admin/templates/institute', body), 403, 'finance staff');
  is(await api('CareerZ', 'PUT', '/billing/admin/templates/institute', { ...body, rates: { fee: 101 } }), 422, 'over 100');
  is(await api('CareerZ', 'PUT', '/billing/admin/templates/nobody', body), 404, 'unknown');
  is(await api('CareerZ', 'PUT', '/billing/admin/templates/institute', body), 200, 'save');
  const a = (await docs('Owner')).institute;
  assert.deepEqual([a.signed, a.rates[0].rate, a.rates[1].rate], [false, 12.5, 20]);
  const fee = await newFee(1000);
  is(await quote('Kid', 'fee', fee._id), 409, 'signs again first');
  is(await signAs('Owner'), 201, 'sign');
  is(await quote('Kid', 'fee', fee._id), 200, 'now it can be paid');
  is(await api('Owner', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash', reference: 'C-1' }), 200, 'cash');
  assert.deepEqual((await model('CommissionEntry').find({ account: u.Owner._id }).lean()).map((e) => [e.rate, e.amount]), [[12.5, 125]]);
  assert.equal((await docs('Tutor')).teacher.rates[0].rate, 20, 'other categories keep theirs');
});

test('custom agreement replaces the automatic one for that person only, until withdrawn', async () => {
  is(await api('FinanceStaff', 'GET', '/billing/admin/people'), 403, 'finance staff');
  is(await api('Owner', 'GET', '/billing/admin/people'), 403, 'users');
  const all = await data('CareerZ', 'GET', '/billing/admin/people');
  assert.equal(all.total, await model('User').countDocuments({ roles: { $nin: ['super_admin', 'platform_staff'] } }), 'everybody but CareerZ itself');
  assert.deepEqual((await data('CareerZ', 'GET', '/billing/admin/people?role=donor')).users.map((x) => x.fullName), ['Giver']);
  assert.equal((await data('CareerZ', 'GET', '/billing/admin/people?q=(')).total, 0, 'odd search text');
  const [listed] = (await data('CareerZ', 'GET', '/billing/admin/people?q=OWNER')).users;
  assert.deepEqual(listed.agreements.map((x) => [x.category, x.signed]), [['institute', true]]);
  const found = await data('CareerZ', 'GET', `/billing/admin/people/${listed._id}`);
  assert.equal(found.agreements[0].category, 'institute', 'category detected');
  const text = 'A special agreement between CareerZ and this school, written by the admin for them only.';
  const body = { user: found.user._id, category: 'institute', title: 'Special Agreement', text, rates: { fee: 2 } };
  is(await api('Owner', 'POST', '/billing/admin/custom-agreements', body), 403, 'not for users');
  is(await api('CareerZ', 'POST', '/billing/admin/custom-agreements', { ...body, text: 'short' }), 422, 'text');
  const messages = (await inbox('Owner')).length;
  const row = await data('CareerZ', 'POST', '/billing/admin/custom-agreements', body, 201);
  assert.equal((await inbox('Owner')).length, messages + 1);
  assert.equal(await require('../src/services/agreements.service').dispatch({ userId: u.Owner._id }), 0, 'the automatic one is not sent as well');
  let a = (await docs('Owner')).institute;
  assert.deepEqual([a.title, a.text, a.signed, a.custom, a.rates.map((r) => r.rate)], ['Special Agreement', text, false, true, [2, 20, 15]]);
  assert.equal((await docs('Multi')).institute.rates[0].rate, 12.5, 'others unchanged');
  is(await signAs('Owner'), 201, 'sign');
  const fee = await newFee(1000);
  is(await api('Owner', 'PATCH', `/institutions/fees/${fee._id}/pay`, { paidVia: 'Cash', reference: 'C-2' }), 200, 'cash');
  assert.equal((await model('CommissionEntry').findOne({ fee: fee._id })).amount, 20);
  is(await api('CareerZ', 'DELETE', `/billing/admin/custom-agreements/${row._id}`), 200, 'withdraw');
  a = (await docs('Owner')).institute;
  assert.deepEqual([a.custom, a.rates[0].rate], [false, 12.5]);
});

test('a warning is private: only that person and the admin read it, and they can answer with a file', async () => {
  is(await api('CareerZ', 'POST', `/billing/admin/accounts/${u.Tutor._id}/warn`, { message: 'Commission not paid. Your account will be closed.' }), 201, 'warn');
  const last = (r) => r.at(-1).text;
  assert.match(last(await data('Tutor', 'GET', `/messages/with/${u.CareerZ._id}`)), /account will be closed/);
  assert.match(last(await data('CareerZ', 'GET', `/messages/with/${u.Tutor._id}`)), /account will be closed/);
  for (const other of ['Owner', 'Kid', 'Boss', 'FinanceStaff']) {
    const seen = await Promise.all([`/messages/with/${u.CareerZ._id}`, `/messages/with/${u.Tutor._id}`, '/messages/conversations'].map((p) => api(other, 'GET', p)));
    assert.ok(!JSON.stringify(seen).includes('will be closed'), other);
  }
  const files = ['image/png', 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].map((type, i) => ({ name: `file${i}`, type, url: `https://files.example/${i}` }));
  is(await api('Tutor', 'POST', '/messages', { to: String(u.CareerZ._id), text: '', attachments: [...files, { name: 'fake', url: 'agreement:123', type: 'application/pdf' }] }), 201, 'files without text');
  assert.equal((await inbox('CareerZ')).at(-1).attachments.length, 3, 'a user cannot fake a signed agreement');
});
