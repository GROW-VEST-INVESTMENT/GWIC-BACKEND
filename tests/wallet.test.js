const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { after, test } = require('node:test');
const {
  createWithdrawal,
  getWalletTransactions,
  handlePaystackWebhook,
  normalizeAccountName,
  refundWithdrawal,
  resolveWithdrawalAccount,
  verifyAndCreditDeposit,
} = require('../controllers/walletController');
const { getPaystackSecret, paystackRequest, verifyWebhookSignature } = require('../services/paystack');
const WalletTransaction = require('../models/WalletTransaction');
const Wallet = require('../models/Wallet');
const LedgerEntry = require('../models/LedgerEntry');

const previousPaystackKey = process.env.PAYSTACK_SECRET_KEY;
process.env.PAYSTACK_SECRET_KEY = 'sk_test_webhook-test-secret';

after(() => {
  if (previousPaystackKey === undefined) {
    delete process.env.PAYSTACK_SECRET_KEY;
  } else {
    process.env.PAYSTACK_SECRET_KEY = previousPaystackKey;
  }
});

test('bank account matching ignores case, whitespace and punctuation only', () => {
  assert.equal(normalizeAccountName('Ada O’Connor'), normalizeAccountName('ADA O Connor'));
  assert.notEqual(normalizeAccountName('Ada Smith'), normalizeAccountName('Ada Jones'));
});

test('Paystack webhook signatures must match the raw request body', () => {
  const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'ref-1' } }));
  const signature = crypto
    .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
    .update(body)
    .digest('hex');

  assert.equal(verifyWebhookSignature(body, signature), true);
  assert.equal(verifyWebhookSignature(body, `${signature.slice(0, -2)}00`), false);
  assert.equal(verifyWebhookSignature(Buffer.from('different body'), signature), false);
});

test('Paystack secret configuration trims accidental whitespace and wrapping quotes', () => {
  const original = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = '  "sk_test_example-secret"  ';
  assert.equal(getPaystackSecret(), 'sk_test_example-secret');
  process.env.PAYSTACK_SECRET_KEY = original;
});

test('Paystack credential rejection returns actionable guidance without key material', async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_example-secret';
  global.fetch = async (_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer sk_test_example-secret');
    return new Response(JSON.stringify({ status: false, message: 'Invalid key' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    await assert.rejects(
      paystackRequest('/transaction/initialize'),
      (error) => {
        assert.equal(error.status, 503);
        assert.equal(error.code, 'PAYSTACK_AUTH');
        assert.match(error.message, /PAYSTACK_SECRET_KEY in the Render backend/);
        assert.equal(error.message.includes('example-secret'), false);
        return true;
      },
    );
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalKey;
  }
});

test('wallet APIs require an authenticated session', async () => {
  const { app } = require('../server');
  const server = app.listen(0);
  try {
    const address = server.address();
    for (const path of ['/api/wallet', '/api/wallet/transactions?page=1&type=all']) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
      assert.equal(response.status, 401);
      assert.equal((await response.json()).message, 'Please log in to continue.');
    }
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('wallet activity endpoint returns a stable paginated response', async () => {
  const originalFind = WalletTransaction.find;
  const originalCountDocuments = WalletTransaction.countDocuments;
  let skipValue;
  const sample = {
    _id: 'transaction-21',
    reference: 'GWIC_DEP_test',
    type: 'deposit',
    amountKobo: 25000,
    status: 'successful',
    bankName: null,
    accountLast4: null,
    createdAt: new Date('2026-10-01T12:00:00Z'),
  };
  WalletTransaction.find = (filter) => {
    assert.deepEqual(filter, { userId: 'user-1' });
    return {
      sort() {
        return this;
      },
      skip(value) {
        skipValue = value;
        return this;
      },
      limit(value) {
        assert.equal(value, 20);
        return this;
      },
      select() {
        return this;
      },
      lean: async () => [sample],
    };
  };
  WalletTransaction.countDocuments = async () => 45;
  let responseBody;
  try {
    await getWalletTransactions(
      { user: { id: 'user-1' }, query: { page: '2', type: 'all' } },
      { json: (body) => { responseBody = body; return body; } },
      (error) => { throw error; },
    );
  } finally {
    WalletTransaction.find = originalFind;
    WalletTransaction.countDocuments = originalCountDocuments;
  }
  assert.equal(skipValue, 20);
  assert.equal(responseBody.pageSize, 20);
  assert.equal(responseBody.total, 45);
  assert.equal(responseBody.hasMore, true);
  assert.equal(responseBody.transactions[0].amount, 250);
  assert.equal(responseBody.transactions[0].reference, 'GWIC_DEP_test');
});

test('withdrawal confirmation requires a password and a version-4 idempotency key', async () => {
  const validBody = {
    amount: 100,
    accountNumber: '0123456789',
    bankCode: '044',
    password: 'correct horse battery staple',
    idempotencyKey: '123e4567-e89b-42d3-a456-426614174000',
  };

  for (const body of [
    { ...validBody, password: '' },
    { ...validBody, idempotencyKey: 'not-a-uuid' },
  ]) {
    let status;
    let responseBody;
    await createWithdrawal(
      { body, user: { id: 'user-1' } },
      {
        status(value) { status = value; return this; },
        json(value) { responseBody = value; return value; },
      },
      (error) => { throw error; },
    );
    assert.equal(status, 400);
    assert.match(responseBody.message, /password|confirmation/i);
  }
});

test('an idempotent withdrawal retry returns the existing request without another payout', async () => {
  const originalFindOne = WalletTransaction.findOne;
  WalletTransaction.findOne = async () => ({
    reference: 'GWIC_WD_existing',
    status: 'processing',
  });
  let status;
  let responseBody;
  try {
    await createWithdrawal(
      {
        body: {
          amount: 100,
          accountNumber: '0123456789',
          bankCode: '044',
          password: 'correct horse battery staple',
          idempotencyKey: '123e4567-e89b-42d3-a456-426614174000',
        },
        user: { id: 'user-1' },
      },
      {
        status(value) { status = value; return this; },
        json(value) { responseBody = value; return value; },
      },
      (error) => { throw error; },
    );
  } finally {
    WalletTransaction.findOne = originalFindOne;
  }

  assert.equal(status, 202);
  assert.equal(responseBody.reference, 'GWIC_WD_existing');
  assert.equal(responseBody.status, 'processing');
});

test('a late transfer.failed event cannot refund a withdrawal already marked successful', async () => {
  const originals = [
    [mongoose, 'startSession', mongoose.startSession],
    [WalletTransaction, 'findById', WalletTransaction.findById],
    [Wallet, 'findOne', Wallet.findOne],
    [LedgerEntry, 'exists', LedgerEntry.exists],
    [LedgerEntry, 'insertMany', LedgerEntry.insertMany],
  ];
  let walletLookups = 0;
  const current = {
    status: 'successful',
    refundedAt: null,
    amountKobo: 25000,
    userId: 'user-1',
  };
  mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
  WalletTransaction.findById = () => ({ session: async () => current });
  Wallet.findOne = () => {
    walletLookups += 1;
    return { session: async () => ({ balanceKobo: 0, save: async () => {} }) };
  };
  LedgerEntry.exists = () => ({ session: async () => null });
  LedgerEntry.insertMany = async () => {};
  try {
    await refundWithdrawal(
      { _id: 'withdrawal-1' },
      'failed',
      'Paystack could not complete the transfer.',
      ['processing', 'requires_approval'],
    );
  } finally {
    originals.forEach(([target, key, value]) => { target[key] = value; });
  }

  assert.equal(walletLookups, 0);
  assert.equal(current.refundedAt, null);
});

test('a confirmed transfer reversal refunds a previously successful withdrawal only once', async () => {
  const originals = [
    [mongoose, 'startSession', mongoose.startSession],
    [WalletTransaction, 'findById', WalletTransaction.findById],
    [Wallet, 'findOne', Wallet.findOne],
    [LedgerEntry, 'exists', LedgerEntry.exists],
    [LedgerEntry, 'insertMany', LedgerEntry.insertMany],
  ];
  const wallet = { balanceKobo: 1000, save: async () => {} };
  const current = {
    status: 'successful',
    refundedAt: null,
    amountKobo: 25000,
    userId: 'user-1',
    save: async () => {},
  };
  let walletLookups = 0;
  let journalEntries = 0;
  mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
  WalletTransaction.findById = () => ({ session: async () => current });
  Wallet.findOne = () => {
    walletLookups += 1;
    return { session: async () => wallet };
  };
  LedgerEntry.exists = () => ({ session: async () => null });
  LedgerEntry.insertMany = async (entries) => { journalEntries += entries.length; };
  try {
    const reversalStatuses = ['processing', 'requires_approval', 'successful'];
    await refundWithdrawal(
      { _id: 'withdrawal-2' },
      'reversed',
      'Paystack reversed the completed transfer.',
      reversalStatuses,
    );
    await refundWithdrawal(
      { _id: 'withdrawal-2' },
      'reversed',
      'Paystack reversed the completed transfer.',
      reversalStatuses,
    );
  } finally {
    originals.forEach(([target, key, value]) => { target[key] = value; });
  }

  assert.equal(wallet.balanceKobo, 26000);
  assert.equal(walletLookups, 1);
  assert.equal(journalEntries, 2);
  assert.equal(current.status, 'reversed');
  assert.ok(current.refundedAt instanceof Date);
});

test('deposit reconciliation marks only provider-confirmed failures and leaves processing deposits pending', async () => {
  const originalFetch = global.fetch;
  const originalUpdateOne = WalletTransaction.updateOne;
  let providerStatus = 'failed';
  const updates = [];
  global.fetch = async () => new Response(JSON.stringify({
    status: true,
    data: {
      status: providerStatus,
      reference: 'GWIC_DEP_reconcile',
      amount: 10000,
      currency: 'NGN',
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  WalletTransaction.updateOne = async (filter, update) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  };
  try {
    const transaction = {
      _id: 'deposit-reconcile-1',
      reference: 'GWIC_DEP_reconcile',
      amountKobo: 10000,
    };
    assert.equal(await verifyAndCreditDeposit(transaction), 'failed');
    assert.equal(updates[0].filter.status, 'pending');
    assert.equal(updates[0].update.$set.status, 'failed');

    providerStatus = 'processing';
    assert.equal(await verifyAndCreditDeposit(transaction), 'pending');
    assert.equal(updates.length, 1);
  } finally {
    global.fetch = originalFetch;
    WalletTransaction.updateOne = originalUpdateOne;
  }
});

test('a signed charge.failed webhook verifies the deposit and records the confirmed failure', async () => {
  const originalFetch = global.fetch;
  const originalFindOne = WalletTransaction.findOne;
  const originalUpdateOne = WalletTransaction.updateOne;
  const rawBody = Buffer.from(JSON.stringify({
    event: 'charge.failed',
    data: { reference: 'GWIC_DEP_webhook-failed' },
  }));
  const signature = crypto
    .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest('hex');
  let update;
  global.fetch = async () => new Response(JSON.stringify({
    status: true,
    data: {
      status: 'failed',
      reference: 'GWIC_DEP_webhook-failed',
      amount: 10000,
      currency: 'NGN',
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  WalletTransaction.findOne = async () => ({
    _id: 'deposit-webhook-failed',
    reference: 'GWIC_DEP_webhook-failed',
    amountKobo: 10000,
  });
  WalletTransaction.updateOne = async (filter, changes) => {
    update = { filter, changes };
    return { modifiedCount: 1 };
  };
  let responseStatus;
  try {
    await handlePaystackWebhook(
      { headers: { 'x-paystack-signature': signature }, body: rawBody },
      { sendStatus(value) { responseStatus = value; return this; } },
    );
  } finally {
    global.fetch = originalFetch;
    WalletTransaction.findOne = originalFindOne;
    WalletTransaction.updateOne = originalUpdateOne;
  }

  assert.equal(responseStatus, 200);
  assert.deepEqual(update.filter, {
    _id: 'deposit-webhook-failed',
    status: 'pending',
  });
  assert.equal(update.changes.$set.status, 'failed');
});

test('bank verification returns only the masked account details for review', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const data = String(url).includes('/bank/resolve')
      ? { account_name: 'Ada Example' }
      : [{ name: 'Example Bank', code: '044' }];
    return new Response(JSON.stringify({ status: true, data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  let responseBody;
  try {
    await resolveWithdrawalAccount(
      {
        body: { accountNumber: '0123456789', bankCode: '044' },
        user: { name: 'Ada Example' },
      },
      { json(value) { responseBody = value; return value; } },
      (error) => { throw error; },
    );
  } finally {
    global.fetch = originalFetch;
  }

  assert.deepEqual(responseBody, {
    accountName: 'Ada Example',
    bankName: 'Example Bank',
    accountLast4: '6789',
  });
  assert.equal(Object.hasOwn(responseBody, 'accountNumber'), false);
});
