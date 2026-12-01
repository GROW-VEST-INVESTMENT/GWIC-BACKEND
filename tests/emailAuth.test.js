const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { after, test } = require('node:test');
const User = require('../models/User');
const EmailActionToken = require('../models/EmailActionToken');
const {
  consumeEmailActionToken,
  issueEmailActionToken,
  sendAccountNotificationEmail,
  sendTransactionalEmail,
  validateEmailAuthConfiguration,
} = require('../services/transactionalEmail');
const requireVerifiedEmail = require('../middleware/requireVerifiedEmail');
const { requestEmailVerification } = require('../controllers/emailAuthController');

const originalEnvironment = {
  enabled: process.env.EMAIL_AUTH_ENABLED,
  apiKey: process.env.RESEND_API_KEY,
  from: process.env.RESEND_FROM_EMAIL,
  actionUrl: process.env.EMAIL_ACTION_URL,
  nodeEnv: process.env.NODE_ENV,
};

function restoreEnvironment() {
  const entries = [
    ['EMAIL_AUTH_ENABLED', originalEnvironment.enabled],
    ['RESEND_API_KEY', originalEnvironment.apiKey],
    ['RESEND_FROM_EMAIL', originalEnvironment.from],
    ['EMAIL_ACTION_URL', originalEnvironment.actionUrl],
    ['NODE_ENV', originalEnvironment.nodeEnv],
  ];
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

after(restoreEnvironment);

function mockResponse() {
  return {
    statusCode: 200,
    body: null,
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return value; },
  };
}

test('email auth remains disabled unless explicitly enabled', () => {
  process.env.EMAIL_AUTH_ENABLED = 'false';
  const req = { body: { email: 'person@example.com' } };
  const res = mockResponse();
  requestEmailVerification(req, res, (error) => { throw error; });
  assert.equal(res.statusCode, 503);
});

test('unverified account action gate allows access while the feature flag is off', () => {
  const previousEnabled = process.env.EMAIL_AUTH_ENABLED;
  process.env.EMAIL_AUTH_ENABLED = 'false';
  let continued = false;
  requireVerifiedEmail({ user: { emailVerified: false } }, mockResponse(), () => { continued = true; });
  if (previousEnabled === undefined) delete process.env.EMAIL_AUTH_ENABLED;
  else process.env.EMAIL_AUTH_ENABLED = previousEnabled;
  assert.equal(continued, true);
});

test('unverified account action gate blocks sensitive actions only when enabled', () => {
  const previousEnabled = process.env.EMAIL_AUTH_ENABLED;
  process.env.EMAIL_AUTH_ENABLED = 'true';
  const response = mockResponse();
  let continued = false;
  requireVerifiedEmail({ user: { emailVerified: false } }, response, () => { continued = true; });
  assert.equal(continued, false);
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.code, 'EMAIL_VERIFICATION_REQUIRED');
  let verifiedContinued = false;
  requireVerifiedEmail({ user: { emailVerified: true } }, mockResponse(), () => { verifiedContinued = true; });
  if (previousEnabled === undefined) delete process.env.EMAIL_AUTH_ENABLED;
  else process.env.EMAIL_AUTH_ENABLED = previousEnabled;
  assert.equal(verifiedContinued, true);
});

test('email auth startup refuses to enable without a configured verified sender', () => {
  const previous = {
    enabled: process.env.EMAIL_AUTH_ENABLED,
    apiKey: process.env.RESEND_API_KEY,
    from: process.env.RESEND_FROM_EMAIL,
    actionUrl: process.env.EMAIL_ACTION_URL,
    nodeEnv: process.env.NODE_ENV,
  };
  process.env.EMAIL_AUTH_ENABLED = 'true';
  process.env.RESEND_API_KEY = 'test-secret';
  process.env.RESEND_FROM_EMAIL = 'Kalma <onboarding@resend.dev>';
  process.env.EMAIL_ACTION_URL = 'https://app.example.com';
  process.env.NODE_ENV = 'production';
  assert.throws(validateEmailAuthConfiguration, /verified production sender/);
  for (const [key, value] of [
    ['EMAIL_AUTH_ENABLED', previous.enabled],
    ['RESEND_API_KEY', previous.apiKey],
    ['RESEND_FROM_EMAIL', previous.from],
    ['EMAIL_ACTION_URL', previous.actionUrl],
    ['NODE_ENV', previous.nodeEnv],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('Resend sender validates configuration and sends only the configured mail payload', async () => {
  const previous = {
    apiKey: process.env.RESEND_API_KEY,
    from: process.env.RESEND_FROM_EMAIL,
    actionUrl: process.env.EMAIL_ACTION_URL,
    fetch: global.fetch,
  };
  process.env.RESEND_API_KEY = 'test-secret';
  process.env.RESEND_FROM_EMAIL = 'Kalma Test <test@example.com>';
  process.env.EMAIL_ACTION_URL = 'https://app.example.com';
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
  };
  try {
    const result = await sendTransactionalEmail({
      to: 'person@example.com',
      subject: 'Test',
      text: 'Test message',
      idempotencyKey: 'test-key',
    });
    assert.deepEqual(result, { id: 'email-1' });
    assert.equal(request.url, 'https://api.resend.com/emails');
    assert.equal(request.options.headers.Authorization, 'Bearer test-secret');
    assert.equal(request.options.headers['Idempotency-Key'], 'test-key');
    assert.deepEqual(JSON.parse(request.options.body), {
      from: 'Kalma Test <test@example.com>',
      to: ['person@example.com'],
      subject: 'Test',
      text: 'Test message',
    });
  } finally {
    global.fetch = previous.fetch;
    for (const [key, value] of [
      ['RESEND_API_KEY', previous.apiKey],
      ['RESEND_FROM_EMAIL', previous.from],
      ['EMAIL_ACTION_URL', previous.actionUrl],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('action tokens are stored as hashes and emailed with a one-hour link', async () => {
  const previous = {
    enabled: process.env.EMAIL_AUTH_ENABLED,
    apiKey: process.env.RESEND_API_KEY,
    from: process.env.RESEND_FROM_EMAIL,
    actionUrl: process.env.EMAIL_ACTION_URL,
    fetch: global.fetch,
    findOneAndUpdate: User.findOneAndUpdate,
    updateMany: EmailActionToken.updateMany,
    create: EmailActionToken.create,
  };
  process.env.EMAIL_AUTH_ENABLED = 'true';
  process.env.RESEND_API_KEY = 'test-secret';
  process.env.RESEND_FROM_EMAIL = 'Kalma Test <test@example.com>';
  process.env.EMAIL_ACTION_URL = 'https://app.example.com';
  let requestBody;
  let tokenRecord;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({ id: 'email-verify-1' }), { status: 200 });
  };
  User.findOneAndUpdate = async () => ({ _id: 'user-1' });
  EmailActionToken.updateMany = async () => ({ modifiedCount: 0 });
  EmailActionToken.create = async (record) => { tokenRecord = record; return record; };
  const user = {
    _id: 'user-1',
    id: 'user-1',
    email: 'person@example.com',
    name: 'Test User',
    emailVerificationLastSentAt: null,
    emailVerificationWindowStartedAt: null,
    emailVerificationSendCount: 0,
  };
  try {
    await issueEmailActionToken(user, 'verify_email');
    const rawToken = new URL(requestBody.text.match(/https:\/\/\S+/)[0]).searchParams.get('token');
    assert.match(rawToken, /^[0-9a-f]{64}$/);
    assert.equal(tokenRecord.tokenHash, crypto.createHash('sha256').update(rawToken).digest('hex'));
    assert.notEqual(tokenRecord.tokenHash, rawToken);
    assert.equal(tokenRecord.purpose, 'verify_email');
    assert.equal(tokenRecord.targetEmail, null);
    assert.ok(tokenRecord.expiresAt.getTime() > Date.now());
    assert.ok(tokenRecord.expiresAt.getTime() <= Date.now() + 60 * 60 * 1000);
  } finally {
    global.fetch = previous.fetch;
    User.findOneAndUpdate = previous.findOneAndUpdate;
    EmailActionToken.updateMany = previous.updateMany;
    EmailActionToken.create = previous.create;
    restoreEnvironment();
  }
});

test('verification resend does not reveal whether an email belongs to an account', async () => {
  const previousEnabled = process.env.EMAIL_AUTH_ENABLED;
  const originalFindOne = User.findOne;
  process.env.EMAIL_AUTH_ENABLED = 'true';
  User.findOne = () => ({ select: async () => null });
  const response = mockResponse();
  try {
    await requestEmailVerification({ body: { email: 'unknown@example.com' } }, response, (error) => { throw error; });
  } finally {
    User.findOne = originalFindOne;
    if (previousEnabled === undefined) delete process.env.EMAIL_AUTH_ENABLED;
    else process.env.EMAIL_AUTH_ENABLED = previousEnabled;
  }
  assert.equal(response.statusCode, 202);
  assert.match(response.body.message, /if the details match an account/i);
});

test('consuming a token queries by hash, purpose, and unexpired time', async () => {
  const original = EmailActionToken.findOneAndDelete;
  let filter;
  EmailActionToken.findOneAndDelete = async (query) => { filter = query; return null; };
  try {
    const rawToken = 'a'.repeat(64);
    const result = await consumeEmailActionToken(rawToken, 'reset_password');
    assert.equal(result, null);
    assert.equal(filter.tokenHash, crypto.createHash('sha256').update(rawToken).digest('hex'));
    assert.equal(filter.purpose, 'reset_password');
    assert.equal(filter.consumedAt, null);
    assert.ok(filter.expiresAt.$gt instanceof Date);
    assert.equal(Object.hasOwn(filter, 'token'), false);
  } finally {
    EmailActionToken.findOneAndDelete = original;
  }
});

test('account notification sender does not attempt delivery while disabled', () => {
  const previousEnabled = process.env.EMAIL_AUTH_ENABLED;
  const previousFetch = global.fetch;
  process.env.EMAIL_AUTH_ENABLED = 'false';
  let called = false;
  global.fetch = async () => { called = true; };
  sendAccountNotificationEmail({ email: 'person@example.com' }, {
    event: 'test',
    subject: 'Test',
    text: 'Test',
  });
  global.fetch = previousFetch;
  if (previousEnabled === undefined) delete process.env.EMAIL_AUTH_ENABLED;
  else process.env.EMAIL_AUTH_ENABLED = previousEnabled;
  assert.equal(called, false);
});
