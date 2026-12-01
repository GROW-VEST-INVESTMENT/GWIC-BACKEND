const bcrypt = require('bcryptjs');
const User = require('../models/User');
const EmailActionToken = require('../models/EmailActionToken');
const {
  consumeEmailActionToken,
  isEmailAuthEnabled,
  issueEmailActionToken,
  sendAccountNotificationEmail,
} = require('../services/transactionalEmail');

const GENERIC_EMAIL_MESSAGE = 'If the details match an account, we will send instructions shortly.';

function isValidEmail(value) {
  return typeof value === 'string'
    && value.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function reportEmailFailure(event, error) {
  console.error(`Transactional email failed for ${event}:`, error.message);
}

async function requestEmailVerification(req, res, next) {
  if (!isEmailAuthEnabled()) {
    return res.status(503).json({ message: 'Email verification is not available yet.' });
  }
  const { email } = req.body || {};
  if (!isValidEmail(email)) return res.status(400).json({ message: 'Enter a valid email address.' });

  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() })
      .select('+emailVerificationLastSentAt +emailVerificationWindowStartedAt +emailVerificationSendCount');
    if (user && user.emailVerified !== true) {
      try {
        await issueEmailActionToken(user, 'verify_email');
      } catch (error) {
        if (!['EMAIL_SEND_LIMIT', 'EMAIL_SEND_COOLDOWN'].includes(error.code)) {
          reportEmailFailure('email_verification', error);
        }
      }
    }
    return res.status(202).json({ message: GENERIC_EMAIL_MESSAGE });
  } catch (error) {
    return next(error);
  }
}

async function confirmEmailVerification(req, res, next) {
  if (!isEmailAuthEnabled()) {
    return res.status(503).json({ message: 'Email verification is not available yet.' });
  }
  try {
    const action = await consumeEmailActionToken(req.body?.token, 'verify_email');
    if (!action) return res.status(400).json({ message: 'This verification link is invalid or has expired.' });
    const user = await User.findById(action.userId);
    if (!user || (action.targetEmail && user.email !== action.targetEmail)) {
      return res.status(400).json({ message: 'This verification link is invalid or has expired.' });
    }
    if (user.emailVerified !== true) {
      user.emailVerified = true;
      user.emailVerifiedAt = new Date();
      await user.save();
    }
    await EmailActionToken.updateMany(
      { userId: user._id, purpose: 'verify_email', consumedAt: null },
      { $set: { consumedAt: new Date() } },
    );
    sendAccountNotificationEmail(user, {
      preference: 'emailAccountUpdates',
      event: 'account_email_verified',
      subject: 'Your Kalma Capital email is verified',
      text: `Hello ${user.name},\n\nYour email address has been verified. You can now use all account features, subject to your account’s other eligibility checks.`,
      idempotencyKey: `email-verified/${user.id}`,
    });
    return res.json({ message: 'Your email address has been verified.' });
  } catch (error) {
    return next(error);
  }
}

async function requestPasswordReset(req, res, next) {
  if (!isEmailAuthEnabled()) {
    return res.status(503).json({ message: 'Password recovery is not available yet.' });
  }
  const { email } = req.body || {};
  if (!isValidEmail(email)) return res.status(400).json({ message: 'Enter a valid email address.' });

  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() })
      .select('+passwordResetLastSentAt +passwordResetWindowStartedAt +passwordResetSendCount');
    if (user) {
      try {
        await issueEmailActionToken(user, 'reset_password');
      } catch (error) {
        if (!['EMAIL_SEND_LIMIT', 'EMAIL_SEND_COOLDOWN'].includes(error.code)) {
          reportEmailFailure('password_reset', error);
        }
      }
    }
    return res.status(202).json({ message: GENERIC_EMAIL_MESSAGE });
  } catch (error) {
    return next(error);
  }
}

async function confirmPasswordReset(req, res, next) {
  if (!isEmailAuthEnabled()) {
    return res.status(503).json({ message: 'Password recovery is not available yet.' });
  }
  const { token, newPassword } = req.body || {};
  if (
    typeof newPassword !== 'string'
    || newPassword.length < 8
    || Buffer.byteLength(newPassword, 'utf8') > 72
  ) {
    return res.status(400).json({ message: 'Choose a password with at least 8 characters.' });
  }
  try {
    const action = await consumeEmailActionToken(token, 'reset_password');
    if (!action) return res.status(400).json({ message: 'This password reset link is invalid or has expired.' });
    const user = await User.findById(action.userId).select('+passwordHash sessionVersion');
    if (!user) return res.status(400).json({ message: 'This password reset link is invalid or has expired.' });
    user.passwordHash = newPassword;
    user.sessionVersion += 1;
    await user.save();
    await EmailActionToken.updateMany(
      { userId: user._id, consumedAt: null },
      { $set: { consumedAt: new Date() } },
    );
    sendAccountNotificationEmail(user, {
      event: 'password_reset',
      subject: 'Your Kalma Capital password was reset',
      text: `Hello ${user.name},\n\nThe password for your Kalma Capital account was reset. If you did not make this change, contact support immediately.`,
      idempotencyKey: `password-reset/${user.id}/${user.sessionVersion}`,
    });
    return res.json({ message: 'Your password has been reset. Please sign in with your new password.' });
  } catch (error) {
    return next(error);
  }
}

async function requestEmailChange(req, res, next) {
  if (!isEmailAuthEnabled()) {
    return res.status(503).json({ message: 'Email changes are not available yet.' });
  }
  const { email: requestedEmail, currentPassword } = req.body || {};
  if (!isValidEmail(requestedEmail) || typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ message: 'Enter a valid new email and your current password.' });
  }
  const normalizedEmail = requestedEmail.trim().toLowerCase();
  try {
    const user = await User.findById(req.user.id).select(
      '+passwordHash +emailChangeLastSentAt +emailChangeWindowStartedAt +emailChangeSendCount',
    );
    if (!user) return res.status(404).json({ message: 'Account not found.' });
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return res.status(403).json({ message: 'Your current password could not be confirmed.' });
    }
    if (normalizedEmail === user.email) {
      return res.status(400).json({ message: 'Enter an email address different from your current one.' });
    }
    if (await User.exists({ email: normalizedEmail })) {
      return res.status(409).json({ message: 'That email address is already associated with an account.' });
    }
    await issueEmailActionToken(user, 'change_email', normalizedEmail);
    sendAccountNotificationEmail(user, {
      event: 'email_change_requested',
      subject: 'A change to your Kalma Capital email was requested',
      text: `Hello ${user.name},\n\nA request was made to change the email address on your Kalma Capital account. Your current email remains active until the new address is confirmed. If you did not request this, change your password and contact support.`,
      idempotencyKey: `email-change-requested/${user.id}/${Date.now()}`,
    });
    return res.status(202).json({ message: 'Check the new email address for a confirmation link. Your current email remains active until you confirm.' });
  } catch (error) {
    if (['EMAIL_SEND_LIMIT', 'EMAIL_SEND_COOLDOWN'].includes(error.code)) {
      return res.status(429).json({ message: 'Please wait before requesting another email change.' });
    }
    return next(error);
  }
}

async function confirmEmailChange(req, res, next) {
  if (!isEmailAuthEnabled()) {
    return res.status(503).json({ message: 'Email changes are not available yet.' });
  }
  try {
    const action = await consumeEmailActionToken(req.body?.token, 'change_email');
    if (!action || !action.targetEmail) {
      return res.status(400).json({ message: 'This email confirmation link is invalid or has expired.' });
    }
    const collision = await User.exists({ email: action.targetEmail, _id: { $ne: action.userId } });
    if (collision) return res.status(409).json({ message: 'That email address is already associated with an account.' });
    const user = await User.findById(action.userId);
    if (!user) return res.status(400).json({ message: 'This email confirmation link is invalid or has expired.' });
    const previousEmail = user.email;
    user.email = action.targetEmail;
    user.emailVerified = true;
    user.emailVerifiedAt = new Date();
    user.sessionVersion += 1;
    await user.save();
    await EmailActionToken.deleteMany({ userId: user._id });
    sendAccountNotificationEmail({ ...user.toObject(), email: previousEmail }, {
      event: 'email_changed',
      subject: 'Your Kalma Capital email address was changed',
      text: `Hello ${user.name},\n\nThe email address for your Kalma Capital account was changed. If you did not authorize this, contact support immediately.`,
      idempotencyKey: `email-changed/${user.id}/${user.sessionVersion}`,
    });
    res.clearCookie('gwic_session', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      path: '/',
    });
    return res.json({ message: 'Your email address has been changed. Please sign in again.' });
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  confirmEmailChange,
  confirmEmailVerification,
  confirmPasswordReset,
  requestEmailChange,
  requestEmailVerification,
  requestPasswordReset,
};
