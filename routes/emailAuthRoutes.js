const express = require('express');
const { rateLimit } = require('express-rate-limit');
const validateBody = require('../middleware/validateBody');
const requireAuth = require('../middleware/requireAuth');
const {
  emailAddressBody,
  emailChangeBody,
  passwordResetBody,
  tokenBody,
} = require('../validation/requestSchemas');
const {
  confirmEmailChange,
  confirmEmailVerification,
  confirmPasswordReset,
  requestEmailChange,
  requestEmailVerification,
  requestPasswordReset,
} = require('../controllers/emailAuthController');

const router = express.Router();
const emailActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many email requests. Please try again later.' },
});

router.post('/verification/resend', emailActionLimiter, validateBody(
  emailAddressBody,
  'Enter a valid email address.',
), requestEmailVerification);
router.post('/verification/confirm', emailActionLimiter, validateBody(
  tokenBody,
  'This verification link is invalid or has expired.',
), confirmEmailVerification);
router.post('/password-reset/request', emailActionLimiter, validateBody(
  emailAddressBody,
  'Enter a valid email address.',
), requestPasswordReset);
router.post('/password-reset/confirm', emailActionLimiter, validateBody(
  passwordResetBody,
  'Enter a valid reset link and a password of at least 8 characters.',
), confirmPasswordReset);
router.post('/email-change/confirm', emailActionLimiter, validateBody(
  tokenBody,
  'This email confirmation link is invalid or has expired.',
), confirmEmailChange);
router.post('/email-change/request', requireAuth, emailActionLimiter, validateBody(
  emailChangeBody,
  'Enter a valid new email and your current password.',
), requestEmailChange);

module.exports = router;
