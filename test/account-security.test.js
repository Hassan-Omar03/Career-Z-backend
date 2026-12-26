// Turning two-step sign-in off, finding people, and guessing emailed codes.
const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'security-test';
const notifications = require('../src/services/notification.service');
mock.method(notifications, 'notifyAdmins', async () => []);
const app = require('../src/app');
const User = require('../src/models/User');
const VerificationCode = require('../src/models/VerificationCode');
const otp = require('../src/services/otp.service');

let mongo, server, base, me, other;
const call = async (method, p, body) => {
  const token = jwt.sign({ sub: String(me._id) }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  const make = async (fullName, email, extra = {}) => User.create({ fullName, email, passwordHash: await User.hashPassword('Good@Pass123'), emailVerified: true, roles: ['super_admin'], status: 'active', ...extra });
  me = await make('Signed In', 'me@sec.test', { twoFactorEnabled: true });
  other = await make('Other Person', 'other.person@sec.test', { phone: '03001234567' });
  server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { if (server) await new Promise((r) => server.close(r)); await mongoose.disconnect(); if (mongo) await mongo.stop(); });

test('two-step sign-in cannot be turned off without the password', async () => {
  assert.equal((await call('PATCH', '/users/me', { twoFactorEnabled: false })).status, 422);
  assert.equal((await call('PATCH', '/users/me', { twoFactorEnabled: false, currentPassword: 'Wrong@Pass1' })).status, 422);
  assert.equal((await User.findById(me._id)).twoFactorEnabled, true);
  assert.equal((await call('PATCH', '/users/me', { twoFactorEnabled: false, currentPassword: 'Good@Pass123' })).status, 200);
  assert.equal((await User.findById(me._id)).twoFactorEnabled, false);
  await User.updateOne({ _id: me._id }, { twoFactorEnabled: true, twoFactorMethod: 'totp' });
  assert.equal((await call('PATCH', '/users/me', { twoFactorEnabled: false, currentPassword: 'Good@Pass123' })).status, 409);
});

test('search never gives a phone number or a full email that was not typed', async () => {
  const byName = await call('GET', '/users/search?q=Other');
  assert.equal(byName.body.data[0].email, 'ot***@sec.test');
  assert.equal(byName.body.data[0].phone, undefined);
  assert.deepEqual((await call('GET', '/users/search?q=sec.test')).body.data, []);
  assert.deepEqual((await call('GET', '/users/search?q=.*')).body.data, []);
  assert.equal((await call('GET', '/users/search?q=other.person@sec.test')).body.data[0].email, 'other.person@sec.test');
});

test('an emailed code stops working after five wrong guesses', async () => {
  await VerificationCode.create({ user: other._id, purpose: 'password_reset', codeHash: await bcrypt.hash('123456', 4), expiresAt: new Date(Date.now() + 60000) });
  for (let i = 0; i < 5; i++) assert.equal(await otp.verifyOtp(other, 'password_reset', '000000'), false);
  assert.equal(await otp.verifyOtp(other, 'password_reset', '123456'), false);
});
