const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_ACTION_TTL_MS = 60 * 60 * 1000;
const EMAIL_SEND_WINDOW_MS = 24 * 60 * 60 * 1000;
const EMAIL_SEND_COOLDOWN_MS = 60 * 1000;
const EMAIL_SENDS_PER_WINDOW = 5;
const crypto = require('node:crypto');

function isEmailAuthEnabled() {
  return process.env.EMAIL_AUTH_ENABLED === 'true';
}

function getEmailConfig() {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim();
  const actionUrl = process.env.EMAIL_ACTION_URL?.trim();
  if (!apiKey || !from || !actionUrl) {
    throw new Error('Email authentication requires RESEND_API_KEY, RESEND_FROM_EMAIL, and EMAIL_ACTION_URL.');
  }
  const parsedActionUrl = new URL(actionUrl);
  if (
    parsedActionUrl.username
    || parsedActionUrl.password
    || parsedActionUrl.search
    || parsedActionUrl.hash
    || !['http:', 'https:'].includes(parsedActionUrl.protocol)
    || (process.env.NODE_ENV === 'production' && parsedActionUrl.protocol !== 'https:')
  ) {
    throw new Error('EMAIL_ACTION_URL must be a clean HTTP or HTTPS application URL.');
  }
  if (
    process.env.NODE_ENV === 'production'
    && (parsedActionUrl.protocol !== 'https:' || parsedActionUrl.hostname === 'localhost')
  ) {
    throw new Error('EMAIL_ACTION_URL must use HTTPS in production.');
  }
  if (process.env.NODE_ENV === 'production' && from.includes('onboarding@resend.dev')) {
    throw new Error('Configure a verified production sender address before enabling email authentication.');
  }
  return { apiKey, from, actionUrl: parsedActionUrl };
}

function validateEmailAuthConfiguration() {
  if (isEmailAuthEnabled()) getEmailConfig();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function buildActionUrl(actionUrl, purpose, token) {
  const paths = {
    verify_email: '/verify-email',
    reset_password: '/reset-password',
    change_email: '/verify-email-change',
  };
  const url = new URL(paths[purpose], actionUrl);
  url.searchParams.set('token', token);
  return url.toString();
}

async function sendTransactionalEmail({ to, subject, text, idempotencyKey }) {
  const { apiKey, from } = getEmailConfig();
  if (typeof to !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    throw new Error('A valid email recipient is required.');
  }
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const response = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ from, to: [to], subject, text }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || typeof result.id !== 'string' || !result.id) {
    const detail = typeof result.message === 'string' ? result.message : 'Resend rejected the email.';
    throw new Error(`Resend request failed (${response.status}): ${detail}`);
  }
  return { id: result.id };
}

const EMAIL_ACTION_COUNTER_FIELDS = {
  verify_email: {
    lastSentAt: 'emailVerificationLastSentAt',
    windowStartedAt: 'emailVerificationWindowStartedAt',
    count: 'emailVerificationSendCount',
  },
  reset_password: {
    lastSentAt: 'passwordResetLastSentAt',
    windowStartedAt: 'passwordResetWindowStartedAt',
    count: 'passwordResetSendCount',
  },
  change_email: {
    lastSentAt: 'emailChangeLastSentAt',
    windowStartedAt: 'emailChangeWindowStartedAt',
    count: 'emailChangeSendCount',
  },
};

async function claimEmailActionSend(user, purpose) {
  const fields = EMAIL_ACTION_COUNTER_FIELDS[purpose];
  if (!fields) throw new Error('Unsupported email action.');
  const now = new Date();
  const windowStartedAt = user[fields.windowStartedAt];
  const windowExpired = !windowStartedAt
    || now.getTime() - new Date(windowStartedAt).getTime() >= EMAIL_SEND_WINDOW_MS;
  if (!windowExpired && user[fields.count] >= EMAIL_SENDS_PER_WINDOW) {
    const error = new Error('Too many email requests. Please try again later.');
    error.code = 'EMAIL_SEND_LIMIT';
    throw error;
  }
  const lastSentAt = user[fields.lastSentAt];
  if (lastSentAt && now.getTime() - new Date(lastSentAt).getTime() < EMAIL_SEND_COOLDOWN_MS) {
    const error = new Error('Please wait before requesting another email.');
    error.code = 'EMAIL_SEND_COOLDOWN';
    throw error;
  }

  const update = {
    $set: { [fields.lastSentAt]: now },
    $inc: { [fields.count]: 1 },
  };
  if (windowExpired) {
    update.$set[fields.windowStartedAt] = now;
    update.$set[fields.count] = 1;
    delete update.$inc;
  }
  const User = require('../models/User');
  const updatedFields = windowExpired
    ? {
      _id: user._id,
      $or: [
        { [fields.windowStartedAt]: null },
        { [fields.windowStartedAt]: { $lte: new Date(now.getTime() - EMAIL_SEND_WINDOW_MS) } },
      ],
    }
    : {
      _id: user._id,
      [fields.count]: { $lt: EMAIL_SENDS_PER_WINDOW },
      $or: [
        { [fields.lastSentAt]: null },
        { [fields.lastSentAt]: { $lte: new Date(now.getTime() - EMAIL_SEND_COOLDOWN_MS) } },
      ],
    };
  const updatedUser = await User.findOneAndUpdate(
    updatedFields,
    update,
    { new: true },
  );
  if (!updatedUser) {
    const error = new Error('Please wait before requesting another email.');
    error.code = 'EMAIL_SEND_COOLDOWN';
    throw error;
  }
}

async function issueEmailActionToken(user, purpose, targetEmail = null) {
  const EmailActionToken = require('../models/EmailActionToken');
  const { actionUrl } = getEmailConfig();
  if (!EMAIL_ACTION_COUNTER_FIELDS[purpose]) throw new Error('Unsupported email action.');
  await claimEmailActionSend(user, purpose);

  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + EMAIL_ACTION_TTL_MS);
  await EmailActionToken.updateMany(
    { userId: user._id, purpose, consumedAt: null },
    { $set: { consumedAt: new Date() } },
  );
  await EmailActionToken.create({
    userId: user._id,
    purpose,
    targetEmail,
    tokenHash: hashToken(rawToken),
    expiresAt,
  });

  const url = buildActionUrl(actionUrl, purpose, rawToken);
  const messages = {
    verify_email: {
      to: user.email,
      subject: 'Verify your Kalma Capital email',
      text: `Hello ${user.name},\n\nUse this link to verify your email address. It expires in one hour and can only be used once:\n\n${url}\n\nIf you did not create this account, you can ignore this message.`,
    },
    reset_password: {
      to: user.email,
      subject: 'Reset your Kalma Capital password',
      text: `Hello ${user.name},\n\nUse this link to choose a new password. It expires in one hour and can only be used once:\n\n${url}\n\nIf you did not request this, you can ignore this message.`,
    },
    change_email: {
      to: targetEmail,
      subject: 'Confirm your new Kalma Capital email',
      text: `Hello ${user.name},\n\nConfirm this new email address for your Kalma Capital account. It expires in one hour and can only be used once:\n\n${url}\n\nYour current email will remain unchanged until you confirm.`,
    },
  };
  const message = messages[purpose];
  if (!message) throw new Error('Unsupported email action.');
  await sendTransactionalEmail({
    ...message,
    idempotencyKey: `email-action/${purpose}/${user.id}/${hashToken(rawToken)}`,
  });
  return { expiresAt };
}

function sendAccountNotificationEmail(user, {
  preference,
  event,
  subject,
  text,
  idempotencyKey,
}) {
  if (!isEmailAuthEnabled()) return;
  if (preference && user?.notificationPreferences?.[preference] !== true) return;
  if (!user?.email) {
    console.error(`Transactional email skipped for ${event}: no recipient email is available.`);
    return;
  }
  void sendTransactionalEmail({
    to: user.email,
    subject,
    text,
    idempotencyKey,
  }).then(({ id }) => {
    console.info(`Transactional email sent for ${event}. Message ID: ${id}`);
  }).catch((error) => {
    console.error(`Transactional email failed for ${event}:`, error.message);
  });
}

async function consumeEmailActionToken(rawToken, purpose) {
  if (typeof rawToken !== 'string' || !/^[0-9a-f]{64}$/i.test(rawToken)) return null;
  const EmailActionToken = require('../models/EmailActionToken');
  return EmailActionToken.findOneAndDelete({
    tokenHash: hashToken(rawToken),
    purpose,
    consumedAt: null,
    expiresAt: { $gt: new Date() },
  });
}

module.exports = {
  consumeEmailActionToken,
  isEmailAuthEnabled,
  issueEmailActionToken,
  sendAccountNotificationEmail,
  sendTransactionalEmail,
  validateEmailAuthConfiguration,
};
