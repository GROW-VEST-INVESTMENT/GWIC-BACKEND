const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const WalletTransaction = require('../models/WalletTransaction');
const {
  MAX_DEPOSITS_PER_SWEEP,
  MINIMUM_PENDING_AGE_MS,
  RECONCILIATION_INTERVAL_MS,
  runPendingDepositReconciliation,
} = require('../services/depositReconciliation');

const originalFind = WalletTransaction.find;
const originalUpdateOne = WalletTransaction.updateOne;

after(() => {
  WalletTransaction.find = originalFind;
  WalletTransaction.updateOne = originalUpdateOne;
});

test('pending deposit reconciliation selects a bounded batch older than its safety window', async () => {
  const now = new Date('2026-11-27T12:00:00.000Z');
  const transactions = [{ reference: 'deposit-1' }];
  let filter;
  let limit;
  let projectedFields;
  let sortValue;
  const claims = [];
  WalletTransaction.find = (query) => {
    filter = query;
    return {
      sort(value) {
        sortValue = value;
        return this;
      },
      limit(value) {
        limit = value;
        return this;
      },
      select(value) {
        projectedFields = value;
        return this;
      },
      lean: async () => transactions,
    };
  };
  WalletTransaction.updateOne = async (claimFilter, update) => {
    claims.push({ claimFilter, update });
    return { modifiedCount: 1 };
  };
  const reconciled = [];
  const result = await runPendingDepositReconciliation({
    now,
    reconcileDeposit: async (transaction) => {
      reconciled.push(transaction);
      return 'successful';
    },
  });

  assert.deepEqual(filter, {
    type: 'deposit',
    status: 'pending',
    createdAt: { $lte: new Date(now.getTime() - MINIMUM_PENDING_AGE_MS) },
    $or: [
      { reconciliationAttemptedAt: null },
      { reconciliationAttemptedAt: { $lte: new Date(now.getTime() - RECONCILIATION_INTERVAL_MS) } },
    ],
  });
  assert.deepEqual(sortValue, { reconciliationAttemptedAt: 1, createdAt: 1 });
  assert.equal(limit, MAX_DEPOSITS_PER_SWEEP);
  assert.equal(projectedFields, '_id userId reference amountKobo tierAtInitiation');
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].update, {
    $set: { reconciliationAttemptedAt: now },
    $inc: { reconciliationAttempts: 1 },
  });
  assert.deepEqual(reconciled, transactions);
  assert.deepEqual(result, {
    checked: 1,
    successful: 1,
    failed: 0,
    requiresApproval: 0,
    stillPending: 0,
    errors: 0,
  });
});

test('pending deposit reconciliation keeps unknown provider outcomes visible and continues the batch', async () => {
  WalletTransaction.updateOne = async () => ({ modifiedCount: 1 });
  WalletTransaction.find = () => ({
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    lean: async () => [
      { reference: 'deposit-uncertain' },
      { reference: 'deposit-pending' },
      { reference: 'deposit-held' },
    ],
  });
  const loggedErrors = [];
  const result = await runPendingDepositReconciliation({
    reconcileDeposit: async (transaction) => {
      if (transaction.reference === 'deposit-uncertain') throw new Error('Provider timeout');
      if (transaction.reference === 'deposit-pending') return 'pending';
      return 'requires_approval';
    },
    logger: { error: (...args) => loggedErrors.push(args) },
  });

  assert.deepEqual(result, {
    checked: 3,
    successful: 0,
    failed: 0,
    requiresApproval: 1,
    stillPending: 1,
    errors: 1,
  });
  assert.equal(loggedErrors.length, 1);
  assert.match(loggedErrors[0][0], /deposit-uncertain/);
});

test('pending deposit reconciliation rejects invalid clock values', async () => {
  await assert.rejects(
    runPendingDepositReconciliation({ now: new Date(Number.NaN) }),
    /valid date/,
  );
});
