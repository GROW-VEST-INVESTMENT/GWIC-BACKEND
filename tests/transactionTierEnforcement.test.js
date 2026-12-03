const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const { createWithdrawal, initializeDeposit, verifyAndCreditDeposit } = require('../controllers/walletController');
const ConnectPolicy = require('../models/ConnectPolicy');
const ConnectReferral = require('../models/ConnectReferral');
const LedgerEntry = require('../models/LedgerEntry');
const TransactionTierPolicy = require('../models/TransactionTierPolicy');
const User = require('../models/User');
const VerificationRequest = require('../models/VerificationRequest');
const Wallet = require('../models/Wallet');
const WalletTransaction = require('../models/WalletTransaction');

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

function makeQuery(value) {
  return {
    select() { return this; },
    session() { return this; },
    lean() { return this; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}

function mockTier0Reads(t, userId, usage = null) {
  const originals = {
    userFindById: User.findById,
    policyFindOne: TransactionTierPolicy.findOne,
    aggregate: WalletTransaction.aggregate,
  };
  const user = {
    _id: userId,
    email: 'customer@example.com',
    isKycVerified: false,
    transactionTier: null,
    tierUsageRevision: 0,
    async save() {},
  };
  User.findById = () => makeQuery(user);
  TransactionTierPolicy.findOne = () => makeQuery(null);
  WalletTransaction.aggregate = () => ({
    session() { return this; },
    then(resolve, reject) { return Promise.resolve(usage ? [usage] : []).then(resolve, reject); },
  });
  t.after(() => {
    User.findById = originals.userFindById;
    TransactionTierPolicy.findOne = originals.policyFindOne;
    WalletTransaction.aggregate = originals.aggregate;
  });
  return user;
}

test('Tier 0 deposits bypass legacy per-transaction and cumulative tier caps', async (t) => {
  const userId = new mongoose.Types.ObjectId();
  mockTier0Reads(t, userId, { dailyKobo: 2000000, monthlyKobo: 5000000 });
  const originalCreate = WalletTransaction.create;
  const originalStartSession = mongoose.startSession;
  const originalFrontendUrl = process.env.FRONTEND_URL;
  const originalPaystackKey = process.env.PAYSTACK_SECRET_KEY;
  let createdTransaction;
  WalletTransaction.create = async ([input]) => {
    createdTransaction = { ...input, async save() {} };
    return [createdTransaction];
  };
  mongoose.startSession = async () => ({
    withTransaction: async (operation) => operation(),
    async endSession() {},
  });
  process.env.FRONTEND_URL = 'https://example.test';
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_tier-check';
  let fetchCalled = false;
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => {
    fetchCalled = true;
    const body = JSON.parse(options.body);
    assert.equal(body.amount, 10000000);
    return {
      ok: true,
      json: async () => ({
        status: true,
        data: {
          authorization_url: 'https://checkout.paystack.com/test',
          reference: body.reference,
        },
      }),
    };
  };

  try {
    const response = makeResponse();
    await initializeDeposit(
      { body: { amount: 100000 }, user: { id: userId, email: 'customer@example.com' } },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.authorizationUrl, 'https://checkout.paystack.com/test');
    assert.equal(createdTransaction.amountKobo, 10000000);
    assert.equal(createdTransaction.tierAtInitiation, 0);
    assert.equal(fetchCalled, true);
  } finally {
    WalletTransaction.create = originalCreate;
    mongoose.startSession = originalStartSession;
    global.fetch = originalFetch;
    if (originalFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = originalFrontendUrl;
    if (originalPaystackKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalPaystackKey;
  }
});

test('Tier 0 may withdraw no amount and receives an upgrade message', async (t) => {
  mockTier0Reads(t, new mongoose.Types.ObjectId());
  const originalFindOne = WalletTransaction.findOne;
  WalletTransaction.findOne = async () => null;
  try {
    const response = makeResponse();
    await createWithdrawal(
      {
        body: {
          amount: 100,
          accountNumber: '0123456789',
          bankCode: '044',
          password: 'valid-password',
          idempotencyKey: '123e4567-e89b-42d3-a456-426614174000',
        },
        user: { id: '507f1f77bcf86cd799439011' },
      },
      response,
      (error) => { throw error; },
    );
    assert.equal(response.statusCode, 403);
    assert.equal(response.body.upgradeRequired, true);
    assert.match(response.body.message, /withdrawal.*Tier 0.*Upgrade to Tier 1/i);
  } finally {
    WalletTransaction.findOne = originalFindOne;
  }
});

test('provider-confirmed deposits above legacy tier caps are credited successfully', async (t) => {
  const userId = new mongoose.Types.ObjectId();
  mockTier0Reads(t, userId);
  const originalUserFindById = User.findById;
  const originalTransactionFindById = WalletTransaction.findById;
  const originalWalletFindOne = Wallet.findOne;
  const originalLedgerExists = LedgerEntry.exists;
  const originalLedgerInsertMany = LedgerEntry.insertMany;
  const originalReferralFindOne = ConnectReferral.findOne;
  const originalVerificationFindOne = VerificationRequest.findOne;
  const originalPolicyFindOneAndUpdate = ConnectPolicy.findOneAndUpdate;
  const originalStartSession = mongoose.startSession;
  const originalFetch = global.fetch;
  const originalKey = process.env.PAYSTACK_SECRET_KEY;
  const reference = 'GWIC_DEP_test';
  const amountKobo = 1000100;
  const currentTransaction = {
    _id: new mongoose.Types.ObjectId(),
    userId,
    reference,
    amountKobo,
    status: 'pending',
    async save() {},
  };
  const wallet = {
    balanceKobo: 0,
    async save() {},
  };
  let ledgerEntries = [];
  User.findById = () => {
    let selectedFields = '';
    return {
      select(fields) { selectedFields = fields; return this; },
      session() { return this; },
      lean() {
        return Promise.resolve(selectedFields === 'transactionTier isKycVerified'
          ? { transactionTier: 0, isKycVerified: false }
          : null);
      },
      then(resolve, reject) { return Promise.resolve(null).then(resolve, reject); },
    };
  };
  WalletTransaction.findById = () => makeQuery(currentTransaction);
  Wallet.findOne = () => makeQuery(wallet);
  LedgerEntry.exists = () => makeQuery(null);
  LedgerEntry.insertMany = async (entries) => { ledgerEntries = entries; };
  ConnectReferral.findOne = () => makeQuery(null);
  VerificationRequest.findOne = () => {
    const query = makeQuery(null);
    query.sort = () => query;
    return query;
  };
  ConnectPolicy.findOneAndUpdate = () => makeQuery(null);
  mongoose.startSession = async () => ({
    withTransaction: async (operation) => operation(),
    async endSession() {},
  });
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_tier-check';
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      status: true,
      data: {
        status: 'success',
        reference,
        amount: amountKobo,
        currency: 'NGN',
      },
    }),
  });

  try {
    const status = await verifyAndCreditDeposit({
      _id: currentTransaction._id,
      userId,
      reference,
      amountKobo,
      tierAtInitiation: 0,
    });
    assert.equal(status, 'successful');
    assert.equal(currentTransaction.status, 'successful');
    assert.equal(wallet.balanceKobo, amountKobo);
    assert.equal(ledgerEntries.length, 2);
  } finally {
    User.findById = originalUserFindById;
    WalletTransaction.findById = originalTransactionFindById;
    Wallet.findOne = originalWalletFindOne;
    LedgerEntry.exists = originalLedgerExists;
    LedgerEntry.insertMany = originalLedgerInsertMany;
    ConnectReferral.findOne = originalReferralFindOne;
    VerificationRequest.findOne = originalVerificationFindOne;
    ConnectPolicy.findOneAndUpdate = originalPolicyFindOneAndUpdate;
    mongoose.startSession = originalStartSession;
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalKey;
  }
});
