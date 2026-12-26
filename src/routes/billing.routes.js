const router = require('express').Router();
const { protect } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created } = require('../utils/apiResponse');
const billing = require('../services/billing.service');

// Public: checkout screens say who is paid before anyone signs in.
router.get('/mode', asyncHandler(async (req, res) => ok(res, { direct: await billing.isEnabled() })));
router.use(protect);
router.get('/me', asyncHandler(async (req, res) => ok(res, await billing.mine(req.user))));
router.post('/agreement', asyncHandler(async (req, res) => created(res, await billing.sign(req.user, req.body, req.ip), 'Agreement signed.')));
router.get('/statements/:id', asyncHandler(async (req, res) => ok(res, await billing.statementDetail(req.user, req.params.id))));
router.get('/admin', asyncHandler(async (req, res) => ok(res, await billing.adminOverview(req.user))));
router.put('/admin/settings', asyncHandler(async (req, res) => ok(res, await billing.saveSettings(req.user, req.body), 'Billing settings saved.')));
router.post('/admin/run', asyncHandler(async (req, res) => {
  await require('../utils/platformFinance').assertPlatformFinance(req.user);
  const made = await billing.generateStatements({ includeCurrent: true, by: req.user._id });
  await billing.runBilling();
  return ok(res, { created: made.length }, `${made.length} statement(s) issued.`);
}));
router.patch('/admin/statements/:id', asyncHandler(async (req, res) => ok(res, await billing.changeStatement(req.user, req.params.id, req.body), 'Statement updated.')));
router.get('/admin/accounts/:id', asyncHandler(async (req, res) => ok(res, await billing.accountDetail(req.user, req.params.id))));
router.post('/admin/accounts/:id/warn', asyncHandler(async (req, res) => created(res, await billing.warn(req.user, req.params.id, req.body), 'Warning sent.')));
router.post('/admin/adjustments', asyncHandler(async (req, res) => created(res, await billing.adjust(req.user, req.body), 'Adjustment recorded.')));

module.exports = router;
