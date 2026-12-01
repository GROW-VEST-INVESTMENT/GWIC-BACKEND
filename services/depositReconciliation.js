const WalletTransaction = require('../models/WalletTransaction');
const { verifyAndCreditDeposit } = require('../controllers/walletController');

const RECONCILIATION_INTERVAL_MS = 5 * 60 * 1000;
const MINIMUM_PENDING_AGE_MS = 5 * 60 * 1000;
const MAX_DEPOSITS_PER_SWEEP = 25;

async function runPendingDepositReconciliation({
  now = new Date(),
  reconcileDeposit = verifyAndCreditDeposit,
  logger = console,
} = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new TypeError('Deposit reconciliation requires a valid date.');
  }
  const cutoff = new Date(now.getTime() - MINIMUM_PENDING_AGE_MS);
  const retryCutoff = new Date(now.getTime() - RECONCILIATION_INTERVAL_MS);
  const pendingDeposits = await WalletTransaction.find({
    type: 'deposit',
    status: 'pending',
    createdAt: { $lte: cutoff },
    $or: [
      { reconciliationAttemptedAt: null },
      { reconciliationAttemptedAt: { $lte: retryCutoff } },
    ],
  })
    .sort({ reconciliationAttemptedAt: 1, createdAt: 1 })
    .limit(MAX_DEPOSITS_PER_SWEEP)
    .select('_id userId reference amountKobo tierAtInitiation')
    .lean();

  const results = {
    checked: 0,
    successful: 0,
    failed: 0,
    requiresApproval: 0,
    stillPending: 0,
    errors: 0,
  };
  for (const transaction of pendingDeposits) {
    const claim = await WalletTransaction.updateOne(
      {
        _id: transaction._id,
        type: 'deposit',
        status: 'pending',
        $or: [
          { reconciliationAttemptedAt: null },
          { reconciliationAttemptedAt: { $lte: retryCutoff } },
        ],
      },
      {
        $set: { reconciliationAttemptedAt: now },
        $inc: { reconciliationAttempts: 1 },
      },
    );
    if (claim.modifiedCount !== 1) continue;
    results.checked += 1;
    try {
      const status = await reconcileDeposit(transaction);
      if (status === 'successful') results.successful += 1;
      else if (status === 'failed') results.failed += 1;
      else if (status === 'requires_approval') results.requiresApproval += 1;
      else results.stillPending += 1;
    } catch (error) {
      results.errors += 1;
      logger.error(
        `Pending deposit reconciliation failed for ${transaction.reference}:`,
        error.name,
        error.message,
      );
    }
  }
  return results;
}

module.exports = {
  MAX_DEPOSITS_PER_SWEEP,
  MINIMUM_PENDING_AGE_MS,
  RECONCILIATION_INTERVAL_MS,
  runPendingDepositReconciliation,
};
