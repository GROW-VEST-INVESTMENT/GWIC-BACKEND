function requireVerifiedEmail(req, res, next) {
  if (process.env.EMAIL_AUTH_ENABLED === 'true' && req.user?.emailVerified !== true) {
    return res.status(403).json({
      code: 'EMAIL_VERIFICATION_REQUIRED',
      message: 'Verify your email address before continuing with this action.',
    });
  }
  return next();
}

module.exports = requireVerifiedEmail;
