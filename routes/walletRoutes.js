const express = require('express');
const requireAuth = require('../middleware/requireAuth');
const requireTransactionAccess = require('../middleware/requireTransactionAccess');
const requireVerifiedEmail = require('../middleware/requireVerifiedEmail');
const validateBody = require('../middleware/validateBody');
const {
  depositBody,
  resolveWithdrawalBody,
  verifyDepositBody,
  withdrawalBody,
} = require('../validation/requestSchemas');
const {
  getWallet,
  getWalletTransactions,
  getBanks,
  initializeDeposit,
  verifyDeposit,
  resolveWithdrawalAccount,
  createWithdrawal,
} = require('../controllers/walletController');

const router = express.Router();

router.use(requireAuth);
router.get('/transactions', getWalletTransactions);
router.get('/', getWallet);
router.get('/banks', getBanks);
router.post('/deposits', requireTransactionAccess, validateBody(
  depositBody,
  'Enter a valid whole-naira deposit amount.',
), initializeDeposit);
router.post('/deposits/verify', validateBody(
  verifyDepositBody,
  'Enter a valid payment reference.',
), verifyDeposit);
router.post('/withdrawals/resolve', requireTransactionAccess, requireVerifiedEmail, validateBody(
  resolveWithdrawalBody,
  'Enter a valid Nigerian bank and 10-digit account number.',
), resolveWithdrawalAccount);
router.post('/withdrawals', requireTransactionAccess, requireVerifiedEmail, validateBody(
  withdrawalBody,
  'Enter valid withdrawal details and confirm the request.',
), createWithdrawal);

module.exports = router;
