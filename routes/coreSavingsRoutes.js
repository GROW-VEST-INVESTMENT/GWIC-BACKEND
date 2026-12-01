const express = require('express');
const requireAuth = require('../middleware/requireAuth');
const requireTransactionAccess = require('../middleware/requireTransactionAccess');
const requireVerifiedEmail = require('../middleware/requireVerifiedEmail');
const validateBody = require('../middleware/validateBody');
const { coreSavingsPlanBody, liquidateCoreSavingsBody } = require('../validation/requestSchemas');
const {
  createCoreSavingsPlan,
  getCoreSavings,
  liquidateCoreSavingsPlan,
} = require('../controllers/coreSavingsController');

const router = express.Router();

router.use(requireAuth);
router.get('/', getCoreSavings);
router.post('/plans', requireTransactionAccess, requireVerifiedEmail, validateBody(
  coreSavingsPlanBody,
  'Enter valid Core savings plan details.',
), createCoreSavingsPlan);
router.post('/plans/:planId/liquidate', requireTransactionAccess, requireVerifiedEmail, validateBody(
  liquidateCoreSavingsBody,
  'Enter your password and a valid liquidation request key.',
), liquidateCoreSavingsPlan);

module.exports = router;
