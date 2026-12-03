const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const requireAdmin = require('../middleware/requireAdmin');
const requireAdminOrigin = require('../middleware/requireAdminOrigin');
const AdminAuditLog = require('../models/AdminAuditLog');
const ConnectPolicy = require('../models/ConnectPolicy');
const ConnectReferral = require('../models/ConnectReferral');
const InvestmentPlan = require('../models/InvestmentPlan');
const SavingsGoal = require('../models/SavingsGoal');
const SupportRequest = require('../models/SupportRequest');
const NameChangeRequest = require('../models/NameChangeRequest');
const Notification = require('../models/Notification');
const TransactionTierPolicy = require('../models/TransactionTierPolicy');
const User = require('../models/User');
const VerificationRequest = require('../models/VerificationRequest');
const Wallet = require('../models/Wallet');
const WalletTransaction = require('../models/WalletTransaction');
const {
  getUserDetail,
  reviewVerification,
  updateTransactionTierPolicy,
  updateUserTransactionTier,
  updateTransactionRestriction,
  updateSupportRequest,
  reviewNameChangeRequest,
} = require('../controllers/adminController');
const { listDepositReviews, reviewDeposit } = require('../controllers/walletController');

function makeResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return body;
    },
  };
}

function makeQuery(result, onSelect = () => {}) {
  return {
    select(fields) {
      onSelect(fields);
      return this;
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean() {
      return Promise.resolve(result);
    },
  };
}

test('users default to regular-user role and active status', () => {
  const user = new User({
    name: 'Ada Example',
    email: 'ada@example.com',
    goal: 'Emergency savings',
    product: 'undecided',
    passwordHash: 'not-saved',
  });

  assert.equal(user.role, 'user');
  assert.equal(user.status, 'active');
  assert.equal(user.transactionRestricted, false);
});

test('admin middleware allows staff roles and rejects user accounts', () => {
  for (const role of ['admin', 'super_admin']) {
    let passed = false;
    requireAdmin({ user: { role } }, makeResponse(), () => { passed = true; });
    assert.equal(passed, true);
  }

  const response = makeResponse();
  let passed = false;
  requireAdmin({ user: { role: 'user' } }, response, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(response.statusCode, 403);
});

test('user detail returns read-only account, wallet, and activity data without private fields', async () => {
  const userId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
  const now = new Date('2026-11-08T12:00:00.000Z');
  const selectors = {};
  const originals = {
    findById: User.findById,
    walletFindOne: Wallet.findOne,
    transactionsFind: WalletTransaction.find,
    transactionsAggregate: WalletTransaction.aggregate,
    tierPolicyFindOne: TransactionTierPolicy.findOne,
    verificationFind: VerificationRequest.find,
    supportFind: SupportRequest.find,
    investmentFind: InvestmentPlan.find,
    savingsGoalFind: SavingsGoal.find,
  };

  User.findById = (id) => {
    assert.equal(id, userId.toString());
    return makeQuery({
      _id: userId,
      name: 'Ada Example',
      email: 'ada@example.com',
      phone: '+2348000000000',
      role: 'user',
      status: 'active',
      suspensionReason: '',
      suspendedAt: null,
      transactionRestricted: false,
      transactionRestrictionReason: '',
      transactionRestrictedAt: null,
      isKycVerified: false,
      product: 'core-lock',
      goal: 'Emergency savings',
      createdAt: now,
      passwordHash: 'must-not-be-returned',
      sessionVersion: 4,
    }, (fields) => { selectors.user = fields; });
  };
  Wallet.findOne = (filter) => {
    assert.equal(filter.userId, userId);
    return makeQuery({ balanceKobo: 1250000, updatedAt: now });
  };
  WalletTransaction.find = (filter) => {
    assert.equal(filter.userId, userId);
    return makeQuery([{ reference: 'TX-1', type: 'deposit', amountKobo: 500000, status: 'successful', createdAt: now }], (fields) => {
      selectors.transaction = fields;
    });
  };
  WalletTransaction.aggregate = async () => [];
  TransactionTierPolicy.findOne = () => ({ lean: async () => null });
  VerificationRequest.find = (filter) => {
    assert.equal(filter.userId, userId);
    return makeQuery([{ status: 'pending', createdAt: now, legalName: 'Private Legal Name', dateOfBirth: now }], (fields) => {
      selectors.verification = fields;
    });
  };
  SupportRequest.find = (filter) => {
    assert.equal(filter.userId, userId);
    return makeQuery([{ reference: 'SP-1', category: 'account', subject: 'Profile question', status: 'open', createdAt: now, updatedAt: now, message: 'Private message', staffNote: 'Private staff note' }], (fields) => {
      selectors.support = fields;
    });
  };
  InvestmentPlan.find = (filter) => {
    assert.equal(filter.userId, userId);
    return makeQuery([{ productType: 'CORE_LOCK', principalKobo: 1000000, accruedYieldKobo: 15000, status: 'ACTIVE', startDate: now, maturityDate: now }]);
  };
  SavingsGoal.find = (filter) => {
    assert.equal(filter.userId, userId);
    return makeQuery([{ name: 'Holiday', targetAmount: 100000, savedAmount: 20000, targetDate: now }]);
  };

  try {
    const response = makeResponse();
    await getUserDetail(
      { params: { userId: userId.toString() } },
      response,
      (error) => { throw error; },
    );

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.user, {
      id: userId.toString(),
      name: 'Ada Example',
      email: 'ada@example.com',
      phone: '+2348000000000',
      role: 'user',
      status: 'active',
      transactionTier: {
        level: 0,
        name: 'Unverified',
        verificationStatus: 'unverified',
        deposit: {
          unlimited: true,
          perTransaction: 10000,
          perDay: 20000,
          perMonth: 50000,
          dailyUsed: 0,
          dailyRemaining: 20000,
          monthlyUsed: 0,
          monthlyRemaining: 50000,
        },
        withdrawal: {
          perTransaction: 0,
          perDay: 0,
          perMonth: 0,
          dailyUsed: 0,
          dailyRemaining: 0,
          monthlyUsed: 0,
          monthlyRemaining: 0,
        },
        nextTier: { level: 1, name: 'Basic verified' },
      },
      transactionTierUpdatedAt: null,
      transactionTierUpdatedBy: null,
      transactionTierUpdateReason: '',
      suspensionReason: '',
      suspendedAt: null,
      transactionRestricted: false,
      transactionRestrictionReason: '',
      transactionRestrictedAt: null,
      kycVerified: false,
      product: 'core-lock',
      goal: 'Emergency savings',
      createdAt: now,
    });
    assert.deepEqual(response.body.wallet, { balance: 12500, updatedAt: now });
    assert.deepEqual(response.body.transactions, [{
      reference: 'TX-1',
      type: 'deposit',
      amount: 5000,
      status: 'successful',
      createdAt: now,
    }]);
    assert.deepEqual(response.body.verificationRequests, [{ status: 'pending', createdAt: now, reviewedAt: undefined }]);
    assert.deepEqual(response.body.supportRequests, [{
      reference: 'SP-1',
      category: 'account',
      subject: 'Profile question',
      status: 'open',
      createdAt: now,
      updatedAt: now,
      resolvedAt: undefined,
    }]);
    assert.equal(response.body.investmentPlans[0].principal, 10000);
    assert.deepEqual(response.body.savingsGoals, [{ name: 'Holiday', targetAmount: 100000, targetDate: now, savedAmount: 20000 }]);
    assert.doesNotMatch(selectors.user, /password|sessionVersion/i);
    assert.doesNotMatch(selectors.verification, /dateOfBirth|legalName/i);
    assert.doesNotMatch(selectors.support, /message|staffNote/i);
    assert.equal(JSON.stringify(response.body).includes('must-not-be-returned'), false);
    assert.equal(JSON.stringify(response.body).includes('Private staff note'), false);
    assert.equal(JSON.stringify(response.body).includes('Private Legal Name'), false);
  } finally {
    User.findById = originals.findById;
    Wallet.findOne = originals.walletFindOne;
    WalletTransaction.find = originals.transactionsFind;
    WalletTransaction.aggregate = originals.transactionsAggregate;
    TransactionTierPolicy.findOne = originals.tierPolicyFindOne;
    VerificationRequest.find = originals.verificationFind;
    SupportRequest.find = originals.supportFind;
    InvestmentPlan.find = originals.investmentFind;
    SavingsGoal.find = originals.savingsGoalFind;
  }
});

test('transaction restriction requires a boolean decision, valid user ID and meaningful reason', async () => {
  for (const body of [
    { restricted: true, reason: 'No' },
    { restricted: 'true', reason: 'Risk review' },
  ]) {
    const response = makeResponse();
    await updateTransactionRestriction(
      { body, params: { userId: '507f1f77bcf86cd799439011' } },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 400);
  }

  const invalidIdResponse = makeResponse();
  await updateTransactionRestriction(
    { body: { restricted: true, reason: 'Risk review' }, params: { userId: 'not-an-id' } },
    invalidIdResponse,
    (error) => { throw error; },
  );
  assert.equal(invalidIdResponse.statusCode, 400);
});

test('restricting and restoring transaction access are audited with required reasons', async () => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = User.findById;
  const originalAuditSave = AdminAuditLog.prototype.save;
  const userId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
  const user = {
    _id: userId,
    id: userId.toString(),
    name: 'Ada Example',
    email: 'ada@example.com',
    role: 'user',
    transactionRestricted: false,
    transactionRestrictionReason: '',
    transactionRestrictedAt: null,
    async save() {},
  };
  const audits = [];
  const session = {
    async withTransaction(callback) { await callback(); },
    async endSession() {},
  };
  mongoose.startSession = async () => session;
  User.findById = (id) => {
    assert.equal(id, userId.toString());
    return { session: async () => user };
  };
  AdminAuditLog.prototype.save = async function saveAudit() {
    audits.push(this.toObject());
    return this;
  };

  try {
    const restrictionResponse = makeResponse();
    await updateTransactionRestriction(
      {
        body: { restricted: true, reason: 'Suspicious withdrawal activity' },
        params: { userId: userId.toString() },
        user: { id: new mongoose.Types.ObjectId().toString() },
      },
      restrictionResponse,
      (error) => { throw error; },
    );
    assert.equal(restrictionResponse.body.user.transactionRestricted, true);
    assert.equal(restrictionResponse.body.user.transactionRestrictionReason, 'Suspicious withdrawal activity');

    const restoreResponse = makeResponse();
    await updateTransactionRestriction(
      {
        body: { restricted: false, reason: 'Review completed; access restored' },
        params: { userId: userId.toString() },
        user: { id: new mongoose.Types.ObjectId().toString() },
      },
      restoreResponse,
      (error) => { throw error; },
    );
    assert.equal(restoreResponse.body.user.transactionRestricted, false);
    assert.equal(restoreResponse.body.user.transactionRestrictionReason, '');
    assert.deepEqual(
      audits.map(({ previousStatus, nextStatus, note }) => ({ previousStatus, nextStatus, note })),
      [
        { previousStatus: 'allowed', nextStatus: 'restricted', note: 'Suspicious withdrawal activity' },
        { previousStatus: 'restricted', nextStatus: 'allowed', note: 'Review completed; access restored' },
      ],
    );
  } finally {
    mongoose.startSession = originalStartSession;
    User.findById = originalFindById;
    AdminAuditLog.prototype.save = originalAuditSave;
  }
});

test('user detail validates IDs and returns 404 for missing users', async () => {
  const response = makeResponse();
  await getUserDetail({ params: { userId: 'not-an-id' } }, response, (error) => { throw error; });
  assert.equal(response.statusCode, 400);

  const originalFindById = User.findById;
  User.findById = () => makeQuery(null);
  try {
    const missingResponse = makeResponse();
    await getUserDetail(
      { params: { userId: '507f1f77bcf86cd799439011' } },
      missingResponse,
      (error) => { throw error; },
    );
    assert.equal(missingResponse.statusCode, 404);
  } finally {
    User.findById = originalFindById;
  }
});

test('admin write origin requires an approved origin', () => {
  const originalEnvironment = {
    adminUrl: process.env.ADMIN_URL,
    corsOrigins: process.env.CORS_ORIGINS,
    nodeEnv: process.env.NODE_ENV,
  };
  process.env.NODE_ENV = 'production';
  process.env.ADMIN_URL = 'https://admin.example.com';
  delete process.env.CORS_ORIGINS;
  try {
    let passed = false;
    requireAdminOrigin({ get: () => 'https://admin.example.com' }, makeResponse(), () => { passed = true; });
    assert.equal(passed, true);

    passed = false;
    requireAdminOrigin({ get: () => 'https://gwic-audit.vercel.app' }, makeResponse(), () => { passed = true; });
    assert.equal(passed, true);

    const response = makeResponse();
    requireAdminOrigin({ get: () => 'https://untrusted.example.com' }, response, () => {});
    assert.equal(response.statusCode, 403);
  } finally {
    if (originalEnvironment.adminUrl === undefined) delete process.env.ADMIN_URL;
    else process.env.ADMIN_URL = originalEnvironment.adminUrl;
    if (originalEnvironment.corsOrigins === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = originalEnvironment.corsOrigins;
    if (originalEnvironment.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment.nodeEnv;
  }
});

test('KYC decisions require evidence confirmation and a meaningful reviewer note', async () => {
  for (const body of [
    { decision: 'verified', note: 'Documents checked', evidenceReviewed: false },
    { decision: 'rejected', note: 'No', evidenceReviewed: true },
    { decision: 'pending', note: 'Documents checked', evidenceReviewed: true },
  ]) {
    const response = makeResponse();
    await reviewVerification(
      { body, params: { requestId: '507f1f77bcf86cd799439011' } },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 400);
  }
});

test('name-correction approval requires an identity-check attestation and reviewer note', async () => {
  for (const body of [
    { decision: 'approved', note: 'Checked identity', identityConfirmed: false },
    { decision: 'approved', note: 'No', identityConfirmed: true },
    { decision: 'pending', note: 'Checked identity', identityConfirmed: true },
  ]) {
    const response = makeResponse();
    await reviewNameChangeRequest(
      { body, params: { requestId: '507f1f77bcf86cd799439011' } },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 400);
  }
});

test('name-correction approval updates the user, request, audit record, and notification', async () => {
  const originalStartSession = mongoose.startSession;
  const originalFindOne = NameChangeRequest.findOne;
  const originalFindById = User.findById;
  const originalAuditSave = AdminAuditLog.prototype.save;
  const originalNotificationSave = Notification.prototype.save;
  const request = {
    id: '507f1f77bcf86cd799439012',
    _id: '507f1f77bcf86cd799439012',
    userId: '507f1f77bcf86cd799439013',
    currentName: 'Ada Example',
    requestedName: 'Ada Smith',
    status: 'pending',
    save: async () => {},
  };
  const user = {
    name: 'Ada Example',
    save: async () => {},
  };
  const auditRecords = [];
  const notifications = [];
  mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
  NameChangeRequest.findOne = () => ({ session: async () => request });
  User.findById = () => ({ session: async () => user });
  AdminAuditLog.prototype.save = async function save() { auditRecords.push(this); };
  Notification.prototype.save = async function save() { notifications.push(this); };
  try {
    const response = makeResponse();
    await reviewNameChangeRequest(
      {
        user: { id: '507f1f77bcf86cd799439014' },
        body: { decision: 'approved', note: 'Identity reviewed and confirmed.', identityConfirmed: true },
        params: { requestId: '507f1f77bcf86cd799439012' },
      },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 200);
    assert.equal(user.name, 'Ada Smith');
    assert.equal(request.status, 'approved');
    assert.equal(request.identityCheckConfirmed, true);
    assert.equal(auditRecords[0].action, 'account.name_change_reviewed');
    assert.equal(auditRecords[0].identityCheckConfirmed, true);
    assert.equal(notifications[0].userId.toString(), request.userId.toString());
  } finally {
    mongoose.startSession = originalStartSession;
    NameChangeRequest.findOne = originalFindOne;
    User.findById = originalFindById;
    AdminAuditLog.prototype.save = originalAuditSave;
    Notification.prototype.save = originalNotificationSave;
  }
});

test('only super admins can approve Tier 3 verification requests', async () => {
  const originalStartSession = mongoose.startSession;
  const originalFindOne = VerificationRequest.findOne;
  const originalFindById = User.findById;
  const request = { requestedTier: 3, status: 'pending', save: async () => {} };
  const user = { transactionTier: 2, isKycVerified: true };
  mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
  VerificationRequest.findOne = () => ({ session: async () => request });
  User.findById = () => ({ session: async () => user });
  try {
    const response = makeResponse();
    let forwardedError;
    await reviewVerification(
      {
        user: { id: '507f1f77bcf86cd799439013', role: 'admin' },
        body: {
          decision: 'verified',
          note: 'Enhanced checks complete',
          evidenceReviewed: true,
          verificationProvider: 'Approved provider',
          verificationReference: 'ref-123',
          identityCheckConfirmed: true,
          addressCheckConfirmed: true,
          sourceOfFundsCheckConfirmed: true,
        },
        params: { requestId: '507f1f77bcf86cd799439011' },
      },
      response,
      (error) => { forwardedError = error; },
    );
    assert.equal(forwardedError.status, 403);
    assert.match(forwardedError.message, /only a super admin/i);
  } finally {
    mongoose.startSession = originalStartSession;
    VerificationRequest.findOne = originalFindOne;
    User.findById = originalFindById;
  }
});

test('legacy pending verification requests are reviewed as Tier 1', async () => {
  const originalStartSession = mongoose.startSession;
  const originalFindOne = VerificationRequest.findOne;
  const originalFindById = User.findById;
  const originalReferralFindOne = ConnectReferral.findOne;
  const originalPolicyFindOneAndUpdate = ConnectPolicy.findOneAndUpdate;
  const originalAuditSave = AdminAuditLog.prototype.save;
  const request = {
    id: '507f1f77bcf86cd799439011',
    _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439011'),
    userId: '507f1f77bcf86cd799439012',
    status: 'pending',
    save: async () => {},
  };
  const user = { transactionTier: 0, isKycVerified: false, save: async () => {} };
  const resolvedQuery = (result) => ({
    session() { return this; },
    select() { return this; },
    sort() { return this; },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  });
  mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
  VerificationRequest.findOne = (filter) => (
    filter.status === 'pending'
      ? { session: async () => request }
      : resolvedQuery(null)
  );
  User.findById = () => ({
    session: async () => user,
    select() { return this; },
  });
  ConnectReferral.findOne = () => resolvedQuery(null);
  ConnectPolicy.findOneAndUpdate = () => resolvedQuery(null);
  AdminAuditLog.prototype.save = async () => {};
  try {
    const response = makeResponse();
    let forwardedError;
    await reviewVerification(
      {
        user: { id: '507f1f77bcf86cd799439013', _id: new mongoose.Types.ObjectId(), role: 'admin' },
        body: {
          decision: 'verified',
          note: 'Tier 1 identity review completed',
          evidenceReviewed: true,
          verificationProvider: 'Approved provider',
          verificationReference: 'ref-legacy-123',
          identityCheckConfirmed: true,
        },
        params: { requestId: '507f1f77bcf86cd799439011' },
      },
      response,
      (error) => { forwardedError = error; },
    );
    assert.equal(forwardedError, undefined);
    assert.equal(response.body.request.requestedTier, 1);
    assert.equal(request.requestedTier, 1);
    assert.equal(user.transactionTier, 1);
  } finally {
    mongoose.startSession = originalStartSession;
    VerificationRequest.findOne = originalFindOne;
    User.findById = originalFindById;
    ConnectReferral.findOne = originalReferralFindOne;
    ConnectPolicy.findOneAndUpdate = originalPolicyFindOneAndUpdate;
    AdminAuditLog.prototype.save = originalAuditSave;
  }
});

test('direct tier assignment cannot bypass staged verification approval', async () => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = User.findById;
  mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
  User.findById = () => ({
    session: async () => ({ role: 'user', transactionTier: 1, isKycVerified: true }),
  });
  try {
    const response = makeResponse();
    let forwardedError;
    await updateUserTransactionTier(
      {
        user: { id: '507f1f77bcf86cd799439013', _id: '507f1f77bcf86cd799439013' },
        params: { userId: '507f1f77bcf86cd799439011' },
        body: { tier: 2, reason: 'Upgrade review' },
      },
      response,
      (error) => { forwardedError = error; },
    );
    assert.equal(forwardedError.status, 409);
    assert.match(forwardedError.message, /staged verification request workflow/i);
  } finally {
    mongoose.startSession = originalStartSession;
    User.findById = originalFindById;
  }
});

test('support status changes require a valid status and staff note', async () => {
  for (const body of [
    { status: 'closed', note: 'Handled this request' },
    { status: 'resolved', note: '' },
  ]) {
    const response = makeResponse();
    await updateSupportRequest(
      { body, params: { requestId: '507f1f77bcf86cd799439011' } },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 400);
  }
});

test('only super admins can change shared transaction tier limits', async () => {
  const response = makeResponse();
  await updateTransactionTierPolicy(
    { user: { role: 'admin' }, body: { tiers: [], reason: 'Policy reviewed' } },
    response,
    (error) => { throw error; },
  );
  assert.equal(response.statusCode, 403);
});

test('transaction tier policy changes reject invalid schedules before database access', async () => {
  const response = makeResponse();
  await updateTransactionTierPolicy(
    { user: { role: 'super_admin' }, body: { tiers: [], reason: 'Policy reviewed' } },
    response,
    (error) => { throw error; },
  );
  assert.equal(response.statusCode, 400);
});

test('customer tier assignment validates tier, reason, and customer ID', async () => {
  const invalidTierResponse = makeResponse();
  await updateUserTransactionTier(
    { user: { _id: new mongoose.Types.ObjectId() }, params: { userId: '507f1f77bcf86cd799439011' }, body: { tier: 4, reason: 'Tier review' } },
    invalidTierResponse,
    (error) => { throw error; },
  );
  assert.equal(invalidTierResponse.statusCode, 400);

  const invalidIdResponse = makeResponse();
  await updateUserTransactionTier(
    { user: { _id: new mongoose.Types.ObjectId() }, params: { userId: 'invalid' }, body: { tier: 1, reason: 'Tier review' } },
    invalidIdResponse,
    (error) => { throw error; },
  );
  assert.equal(invalidIdResponse.statusCode, 400);
});

test('held-deposit review requires a valid decision and reason before provider access', async () => {
  const response = makeResponse();
  await reviewDeposit(
    { body: { decision: 'release', reason: 'No' }, params: { reference: 'GWIC_DEP_test' } },
    response,
    (error) => { throw error; },
  );
  assert.equal(response.statusCode, 400);
});

test('held-deposit queue returns provider refund states for safe admin display', async (t) => {
  const originalFind = WalletTransaction.find;
  const createdAt = new Date('2026-11-15T12:00:00.000Z');
  WalletTransaction.find = (filter) => {
    assert.deepEqual(filter, { type: 'deposit', status: 'requires_approval' });
    const query = {
      sort() { return this; },
      limit() { return this; },
      populate() { return this; },
      lean: async () => [{
        reference: 'GWIC_DEP_test',
        userId: { _id: new mongoose.Types.ObjectId(), name: 'Ada Example', email: 'ada@example.com' },
        amountKobo: 25000000,
        reviewReason: 'Deposit exceeds Tier 0 limits.',
        tierAtInitiation: 0,
        refundStatus: 'unknown',
        reviewDecision: 'refund_requested',
        reviewedAt: createdAt,
        createdAt,
      }],
    };
    return query;
  };
  t.after(() => { WalletTransaction.find = originalFind; });

  const response = makeResponse();
  await listDepositReviews({}, response, (error) => { throw error; });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.transactions[0].refundStatus, 'unknown');
  assert.equal(response.body.transactions[0].reviewDecision, 'refund_requested');
  assert.equal(response.body.transactions[0].amount, 250000);
});
