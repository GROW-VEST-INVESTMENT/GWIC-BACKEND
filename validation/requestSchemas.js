const { z } = require('zod');
const User = require('../models/User');

const password = z.string().refine(
  (value) => Buffer.byteLength(value, 'utf8') <= 72,
  'Password is too long.',
);
const email = z.string().trim().email().max(254);
const bankCode = z.string().regex(/^[A-Za-z0-9_-]{2,20}$/);
const accountNumber = z.string().regex(/^\d{10}$/);
const uuidV4 = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const promoCode = z.string().max(24).regex(/^[A-Z0-9-]{4,24}$/i).optional();

const registrationBody = z.object({
  name: z.string().trim().min(1).max(100),
  email,
  phone: z.string().max(32).optional().default(''),
  goal: z.enum(User.GOALS),
  product: z.enum(User.PRODUCTS),
  password: password.min(8),
  promoCode,
});

const loginBody = z.object({
  email,
  password: password.min(1),
});

const changePasswordBody = z.object({
  currentPassword: password.min(1),
  newPassword: password.min(8),
});

const linkBankBody = z.object({
  accountNumber,
  bankCode,
  password: password.min(1),
});

const resolveWithdrawalBody = z.object({
  accountNumber,
  bankCode,
});

const depositBody = z.object({
  amount: z.number().int().safe().positive(),
});

const verifyDepositBody = z.object({
  reference: z.string().trim().min(1).max(200),
});

const withdrawalBody = z.object({
  amount: z.number().int().safe().positive(),
  accountNumber: accountNumber.optional(),
  bankCode: bankCode.optional(),
  linkedBankAccountId: z.string().regex(/^[0-9a-f]{24}$/i).optional(),
  password: password.min(1),
  idempotencyKey: uuidV4,
}).superRefine((value, context) => {
  const usesLinkedBank = value.linkedBankAccountId !== undefined;
  if (!usesLinkedBank && (!value.accountNumber || !value.bankCode)) {
    context.addIssue({ code: 'custom', message: 'A bank account is required.' });
  }
});

const coreSavingsPlanBody = z.object({
  productType: z.enum(['CORE_TARGET', 'CORE_LOCK']),
  amount: z.number().int().safe().positive(),
  lockPeriodDays: z.number().int().safe().positive(),
  idempotencyKey: uuidV4,
});

const liquidateCoreSavingsBody = z.object({
  password: password.min(1),
  idempotencyKey: uuidV4,
});

const emailAddressBody = z.object({ email });
const tokenBody = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/i) });
const passwordResetBody = tokenBody.extend({ newPassword: password.min(8) });
const emailChangeBody = z.object({
  email,
  currentPassword: password.min(1),
});

module.exports = {
  changePasswordBody,
  coreSavingsPlanBody,
  depositBody,
  emailAddressBody,
  emailChangeBody,
  linkBankBody,
  liquidateCoreSavingsBody,
  loginBody,
  passwordResetBody,
  registrationBody,
  resolveWithdrawalBody,
  tokenBody,
  verifyDepositBody,
  withdrawalBody,
};
