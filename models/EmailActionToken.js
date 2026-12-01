const mongoose = require('mongoose');

const emailActionTokenSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    purpose: {
      type: String,
      enum: ['verify_email', 'reset_password', 'change_email'],
      required: true,
    },
    targetEmail: { type: String, lowercase: true, trim: true, maxlength: 254, default: null },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, expires: 0 },
    consumedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

emailActionTokenSchema.index({ userId: 1, purpose: 1, createdAt: -1 });

module.exports = mongoose.model('EmailActionToken', emailActionTokenSchema);
