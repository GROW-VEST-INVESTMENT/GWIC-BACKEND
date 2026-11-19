const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  depositBody,
  linkBankBody,
  loginBody,
  registrationBody,
  withdrawalBody,
} = require('../validation/requestSchemas');
const { parseConcurrency, validateTarget } = require('../scripts/loadTestWalletReads');

const { app } = require('../server');

async function startServer() {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return server;
}

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test('registration validation accepts expected fields and a referral code', () => {
  const result = registrationBody.safeParse({
    name: 'Ada Example',
    email: 'ada@example.com',
    phone: '',
    goal: 'Emergency savings',
    product: 'undecided',
    password: 'secure-password',
    promoCode: 'PARTNER-123',
  });
  assert.equal(result.success, true);
});

test('credential and bank schemas reject malformed or oversized inputs', () => {
  assert.equal(loginBody.safeParse({ email: 'not-an-email', password: 'x' }).success, false);
  assert.equal(loginBody.safeParse({ email: 'ada@example.com', password: 'x'.repeat(73) }).success, false);
  assert.equal(linkBankBody.safeParse({
    accountNumber: '1234',
    bankCode: '044',
    password: 'correct-horse',
  }).success, false);
});

test('financial request schemas reject unsafe amounts and malformed idempotency keys', () => {
  assert.equal(depositBody.safeParse({ amount: Number.MAX_SAFE_INTEGER + 1 }).success, false);
  assert.equal(withdrawalBody.safeParse({
    amount: 100,
    accountNumber: '1234567890',
    bankCode: '044',
    password: 'correct-horse',
    idempotencyKey: 'not-a-uuid',
  }).success, false);
});

test('load test concurrency is bounded and rejects known production targets', () => {
  assert.equal(parseConcurrency(undefined), 10);
  assert.equal(parseConcurrency('1000'), 1000);
  assert.throws(() => parseConcurrency('1001'), /from 1 to 1000/);
  assert.throws(() => parseConcurrency('1.5'), /whole number/);
  assert.throws(
    () => validateTarget(
      new URL('https://gwic-backend.onrender.com'),
      'gwic-backend.onrender.com',
      'I_OWN_THIS_STAGING_SERVICE',
    ),
    /refuses to target a known production host/i,
  );
});

test('API responses include Helmet security headers', async () => {
  const server = await startServer();
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin');
  } finally {
    await closeServer(server);
  }
});

test('repeated invalid sign-in requests are rate limited before any database lookup', async () => {
  const server = await startServer();
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/auth/login`;
    let response;
    for (let attempt = 0; attempt < 11; attempt += 1) {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email', password: '' }),
      });
      if (attempt < 10) assert.equal(response.status, 400);
    }
    assert.equal(response.status, 429);
    assert.match((await response.json()).message, /too many unsuccessful/i);
  } finally {
    await closeServer(server);
  }
});
