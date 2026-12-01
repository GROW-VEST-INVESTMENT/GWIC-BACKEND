# Kalma Capital backend

## Paystack wallet setup

Configure `PAYSTACK_SECRET_KEY` as a secret in the backend environment. Use a Paystack test secret for sandbox testing; use a live secret only when ready to process real money. Never add either key to source control or frontend environment variables.

Set `FRONTEND_URL` to the deployed frontend origin so Paystack can return users to the dashboard after checkout.

Configure this webhook URL in the Paystack dashboard:

```text
https://gwic-backend.onrender.com/api/paystack/webhook
```

The endpoint verifies Paystack's HMAC signature against the raw request body and handles `charge.success`, `charge.failed`, `transfer.success`, `transfer.failed`, `transfer.reversed`, `refund.processed`, and `refund.failed` events. Keep it publicly reachable over HTTPS.

Deposits are limited to ₦100–₦1,000,000 per transaction. Wallet funds are credited only after the backend verifies a successful Paystack transaction and matches its reference, amount, and currency. Pending deposits older than five minutes are reconciled by a background sweep every five minutes, at most 25 per run. It verifies with Paystack before changing a deposit; confirmed success is credited once, confirmed failure is marked failed, and pending or uncertain provider outcomes remain pending for a later retry. The per-transaction reconciliation claim prevents multiple backend instances from checking the same record at once. Webhook delivery and customer return-page verification use the same guarded credit path.

Wallet deposit and withdrawal references are generated from UUIDs and enforced unique in MongoDB. Wallet withdrawals also require a unique idempotency key, so retrying the same confirmation cannot initiate another transfer. A `transfer.failed` notification only refunds a still-processing or approval-held withdrawal; `transfer.reversed` may also refund a previously successful transfer. The refund, wallet balance update, ledger posting, and transaction status change are committed together and guarded against repeat delivery.

Withdrawals require at least ₦100, sufficient confirmed wallet funds, and a resolved Nigerian bank account whose holder name matches the user's profile name (case, spaces, and punctuation ignored). Withdrawals are sent from the business Paystack balance. If Paystack's transfer outcome is uncertain, funds remain reserved pending reconciliation rather than being released without confirmation.

At startup, the backend ensures the unique indexes declared for wallet transactions and Connect payouts exist. Startup will fail rather than run without those indexes; resolve any pre-existing duplicate references before deploying if index creation reports a conflict.

Paystack can require approval for transfers depending on the account's transfer security settings. In that case, the withdrawal remains reserved and pending until Paystack reports a final transfer event.

The authenticated `GET /api/wallet/transactions?page=1&type=all` endpoint returns wallet activity newest-first in pages of 20. `type` accepts `all`, `deposit`, or `withdrawal`; the response includes `total` and `hasMore` for pagination.

The authenticated `GET /api/portfolio` endpoint summarizes a user's current wallet balance, active Core savings plans, and balances saved toward user-created savings goals. Savings-goal balances are included in the portfolio total and reported separately from the available wallet balance. The endpoint reports current account allocation and accrued yield only; historical performance and securities holdings are not represented because those products and market-data feeds are not integrated.

## Request security and validation

Helmet adds security headers to API responses. Cross-origin resource loading remains enabled for authenticated images used by the web and mobile clients; CORS continues to restrict browser origins. HSTS is enabled only in production.

Zod checks request shapes for signup/login, password changes, linked banks, deposits, withdrawals, and Core savings before controller work. Existing controller checks still enforce business rules such as balance, withdrawal limits, Paystack account-holder matching, and product availability. Registration is limited to 10 attempts per IP per hour. Unsuccessful login attempts are limited to 10 per IP per 15 minutes; successful logins do not count.

Production trusts one reverse-proxy hop for client IP resolution. Rate limits use an in-memory store and are per backend process; use a shared store if the service is scaled to multiple instances and needs consistent limits.

## Read-only staging concurrency test

`node scripts/loadTestWalletReads.js` logs into one pre-existing staging test account and concurrently sends only authenticated `GET /api/wallet` requests. It does not register accounts, create wallets, write transactions, change balances, or log out. It adds no application documents to MongoDB, but it does create real read/query load, so only run it against an authorized staging service.

Create a local JSON file outside the repository containing one dedicated staging account:

```json
{ "email": "load-test@example.invalid", "password": "test-only-password" }
```

Set `LOAD_TEST_BASE_URL` to the staging origin, `LOAD_TEST_CONFIRM_HOST` to its exact hostname, `LOAD_TEST_CONFIRMATION` to `I_OWN_THIS_STAGING_SERVICE`, and `LOAD_TEST_USER_FILE` to the JSON file path. `LOAD_TEST_CONCURRENCY` accepts an integer from 1 to 1,000 and defaults to 10. The script refuses known production hosts, requires HTTPS for non-local targets, and never prints credentials or response bodies.

This tests a burst of reads for one signed-in account; it does not simulate 1,000 distinct users, write-heavy transactions, or sustained traffic. Start small and review Render and Atlas CPU, memory, connection, query-latency, and error metrics before increasing concurrency. Do not run financial-write load tests against production.

## Core savings operations

Core Target (12% annual customer yield, 30–60 days) and Core Lock (15%, 90–365 days) are implemented as authenticated investment plans. Amounts are posted in integer kobo and plan creation, wallet debits, and ledger postings use MongoDB transactions. Starting a plan requires a verified user account, sufficient wallet balance, and a UUID v4 idempotency key. `isKycVerified` defaults to `false`; do not set it from a client request. The backend does not collect or store BVNs. Connect a compliant identity-verification provider before enabling customer onboarding.

Core Flex is intentionally unavailable and has no withdrawal endpoint because an instant-access reserve or committed liquidity facility has not been implemented. Early liquidation of locked plans requires password confirmation and returns principal minus the greater of the 3.5% principal penalty or accrued yield; all accrued yield is forfeited. Maturity returns principal and recorded yield to the wallet.

`CORE_SAVINGS_ENABLED` defaults to `false`. Keep it disabled until asset placement/custody, reconciliation, operational funding, legal disclosures, KYC verification, and production controls are ready. The current backend records the yield and spread accruals in its ledger; it does not itself purchase or settle T-Bills, commercial paper, or fund units. Do not enable plans based only on this internal ledger. Before enabling plans, run `npm run wallet:reconcile-opening-balances` once to bring existing wallet balances into the double-entry ledger; review the resulting opening-balance entries with Finance.

The API starts a UTC-midnight scheduler after connecting to MongoDB; it also runs a catch-up sweep at startup and retries failures every five minutes. The sweep is idempotent and catches up missed UTC days. `npm run core-savings:daily` is also available for a dedicated scheduled job or manual operations; do not configure both unless you intend to run a redundant, idempotent sweep. MongoDB must run as a replica set because wallet and investment changes require transactions. Monitor scheduler logs and reconcile ledger balances before enabling customer plans. The endpoint is `GET /api/core-savings`; create plans with `POST /api/core-savings/plans`, and early-liquidate with `POST /api/core-savings/plans/:planId/liquidate`.

## Account settings and support

Signup requires at least a first and last name. Tell users to enter their full legal name as it appears on bank and identity records: bank withdrawals are rejected when the verified bank-account holder name does not match the Kalma Capital profile name. The name is immutable through the regular profile endpoint; users can submit a dedicated name-correction request for administrator review. Approval requires an explicit identity-check attestation and updates the account name, request, audit record, and customer notification in one MongoDB transaction. No identity documents are uploaded through this workflow. After approval, previously linked bank accounts whose holder name does not match the corrected profile name cannot be used for wallet or Connect withdrawals; the customer must remove and relink a matching bank account.

Optional profile photos are uploaded through the authenticated `/api/account/profile/photo` route and stored as authenticated Cloudinary images. Configure `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in the backend environment. Only PNG, JPEG, and WebP files under 2 MB are accepted. The API returns a signed image URL; photos are not identity evidence and must not be used for face verification. `DELETE /api/account/profile/photo` removes the current profile photo. The Kalma Connect portal uses these same endpoints from My Profile and displays the account initial when no photo is set.

Active, admin-approved Connect associates can request an internal staff card through `GET/POST /api/connect/id-card`. Requests accept one PNG, JPEG, or WebP headshot up to 2 MB. Admins review requests through `GET /api/admin/connect/id-cards` and `PATCH /api/admin/connect/id-cards/:requestId`, with `approved`, `changes_requested`, `rejected`, or `revoked` decisions. Approving a request assigns a unique staff ID and random verification token; the associate portal displays the card, offers front/back PNG downloads, and provides a true-size CR80 two-face print sheet. The QR code opens `/verify-id/:token` and checks `GET /api/connect/id-cards/verify/:token`, which reports only the associate name, staff ID, role, issuance date, and current status. Admins can unissue an approved card by choosing `revoked` and providing a reason; this preserves its verification token, records an audit event, notifies the owner, and makes the scan page report that the card is unissued. This is an internal staff card, not government identification. Uploaded photos are authenticated Cloudinary assets, and the user/admin photo routes authorize access before streaming the image from a five-minute signed URL.

Connect application inbox messages may contain text, up to three PNG/JPEG/WebP images (5 MB each, 10 MB total), or both. The API checks MIME type and file signatures, stores images as authenticated Cloudinary assets, and streams each attachment only after checking that the viewer is the application owner or an authorized Connect admin. Both the worker portal and admin inbox support image upload and preview.

The authenticated `/api/account` routes power the More page:

- `GET/PATCH /profile` reads the account name and updates the phone. The legal account name is fixed after signup; corrections use the separate request workflow below. Email changes are not supported by this endpoint.
- `GET/POST /name-change` reads the current name and latest request or submits a requested full legal name and reason. Only one request may be pending per account; a previous rejected or approved request does not prevent a new request.
- `GET/PATCH /preferences` persists wallet-balance visibility and the available display preferences.
- `GET/PATCH /notifications` persists the user's choices. Email and push delivery are not integrated yet; saving a choice does not send a notification.
- `PATCH /password` verifies the current password, changes it, invalidates prior sessions, and clears the current session cookie.
- `GET/POST /verification` reads or submits a manual verification request. It collects legal name and date of birth, not BVN or identity-document numbers. A request is not proof of verification; a reviewer must validate it separately before account KYC status changes.
- `GET/POST /banks`, `PATCH /banks/:bankId/default`, and `DELETE /banks/:bankId` manage up to three verified payout recipients. Linking requires Paystack configuration, password confirmation, and a holder name matching the Kalma Capital profile. Plain account numbers are not stored; only masked details and a provider recipient reference are retained. A linked account can be selected for wallet withdrawals.
- `GET/POST /support` lists and creates support tickets. Admin staff can update their status through the admin API; email delivery is not integrated.
- `GET /about` returns the product information shown in More.

The legacy `/api/account-review` routes use `ACCOUNT_REVIEW_TOKEN` for trusted server-side tools. Never expose that token in browser code. The admin dashboard instead uses authenticated, role-protected routes under `/api/admin`.

## Kalma Connect partner rewards

Approved Connect partners receive a unique promo code to share. Customers enter it during Kalma Capital web or mobile signup (or follow the partner's `?ref=CODE` signup link); the backend validates the active partner and records the referral in the same transaction as account creation. Connect applicant/partner onboarding does not accept or attach referral codes.

The configurable reward schedule is capped at ₦400 per referral: ₦40 for signup, ₦60 for KYC approval, ₦200 for the first successful wallet deposit after KYC and within 60 days of signup, and ₦100 after two successful wallet deposits on separate UTC dates after KYC and within that same 60-day signup window. Deposits must be settled successfully; refunded or reversed deposits invalidate pending deposit rewards. The active-saver milestone currently measures wallet deposit activity, not recurring savings-plan contributions.

Every commission remains pending until administrator review. A partner can request a withdrawal from approved earnings on any day after linking a verified bank account. The Paystack-verified account holder name must match the partner's legal name on their Kalma profile; bank linking rejects a mismatch. The Connect admin policy defaults to Monday payouts and lets admins select one or more payout weekdays. Requests remain pending until an admin approves them on a configured payout day, evaluated in `Africa/Lagos` (West Africa Time); the backend rejects transfer initiation outside that schedule. An admin's **Approve & pay** action starts a Paystack transfer from the business Paystack balance; the payout is marked paid only after a `transfer.success` webhook or an admin status reconciliation confirms success. Paystack `transfer.failed` and `transfer.reversed` events release the reserved Connect balance, and the partner receives a notification. Transfer references are persisted before the provider call to prevent duplicate payments; an uncertain transfer stays reserved until checked in Paystack. If Paystack requires an OTP, an admin enters it in the Connect withdrawals screen and it is sent directly to Paystack, never stored.

Payouts that were already marked `approved` before this Paystack flow was deployed are treated as legacy manual payouts. They are never automatically sent to Paystack; an admin can record them as paid only after verifying the external payment and entering its reference.

Connect payouts use the existing `PAYSTACK_SECRET_KEY`, verified linked-bank recipient, and `/api/paystack/webhook` endpoint. Ensure the Paystack account has transfers enabled and sufficient NGN balance before approving withdrawals. Test the complete flow with a Paystack test key before using a live key. Wallet withdrawals and Connect partner withdrawals are separate payment flows.

Rewards are disabled by default and cannot be enabled unless `CONNECT_COMMISSION_POLICY_APPROVED=true` is set by the service operator after formal compliance approval. Keep the environment gate false until that approval and rollout are explicitly authorized.

## Admin dashboard

The admin app uses this backend's HttpOnly session cookie and requires an `admin` or `super_admin` role. Configure `ADMIN_EMAIL`, `ADMIN_NAME`, and `ADMIN_PASSWORD` only in the backend deployment environment. At startup, the backend creates the configured admin or synchronizes the matching account as a `super_admin`; changing `ADMIN_PASSWORD` also changes the account password on the next restart. Use a unique password of at least 12 characters and rotate any password shared in chat.

Set `ADMIN_URL` to the exact admin site origin (scheme and hostname only, with no trailing slash) in the backend deployment. The production admin origin `https://gwic-audit.vercel.app` is also allowed for CORS and admin write requests. The admin frontend deployment must separately set `VITE_API_URL` to this backend's public origin.

The authenticated staff API is under `/api/admin`:

- `GET /overview`, `/users`, `/users/:userId`, and `/transactions` provide real platform data. The user-detail endpoint is read-only and returns profile fields, wallet balance, recent transactions, verification status history, support ticket summaries, investment plans, and savings goals. It excludes credentials, session data, bank details, verification birth dates, and private staff notes.
- `PATCH /users/:userId/transaction-restriction` requires a boolean `restricted` value and a 3–500 character reason. It temporarily blocks new deposits, withdrawal initiation/account resolution, linked-bank changes, new Core savings plans, and plan liquidation while preserving account viewing, support, existing balances/plans, deposit verification, and Paystack webhooks. Customer accounts are never locked out; only non-staff accounts can be restricted. Each state change and reason is saved with the user update in one MongoDB transaction. Requests already in progress at the time of restriction may complete; review pending withdrawals separately.
- `GET /operations/wallets` provides read-only wallet totals and recent balances.
- `GET /operations/verification-requests?status=pending` lists submitted requests. `PATCH /operations/verification-requests/:requestId` requires a decision, an evidence-review confirmation, and a reviewer note. Identity documents are not collected by this app; review evidence only through an approved secure process.
- `GET /operations/name-change-requests?status=pending` lists name-correction requests. `PATCH /operations/name-change-requests/:requestId` requires an approval/rejection decision and review note; approval additionally requires `identityConfirmed: true`. Approval updates the customer account name and records the notification and audit event atomically.
- `GET /operations/support-requests?status=all` lists real support tickets. `PATCH /operations/support-requests/:requestId` changes status with a required staff note.
- `GET /operations/audit-logs` lists recorded KYC, support, name-correction, and transaction-access actions. Mutations and audit entries are saved in one MongoDB transaction.

Admin write routes require a valid admin session, admin role, and an approved request origin. Wallets remain read-only.

## Kalma Connect opportunities and recruitment inbox

Connect opportunity routes are mounted under `/api/connect`; staff operations use `/api/admin/connect`. The authenticated portal can list opportunities, save or remove interest, select one reaction per opportunity, apply with private documents, and view its application conversation. The Connect admin can publish or edit opportunities, review applications, and send or reply to messages in the recruitment inbox. Applicants can only access threads belonging to their own application; staff access is role-protected.

Application messages use authenticated HTTPS requests, not Socket.IO. Messages are limited to 2,000 characters, history is returned in chronological order for the most recent page (up to 100 messages) and read state is tracked per recipient. Staff replies create an applicant notification and an audit entry; applicant replies increment the staff inbox's unread count. Opportunity reactions are limited to `interested`, `love`, `exciting`, and `applause`; users can change or remove their reaction. No comments are supported.

Startup ensures unique-per-user reaction and application-message indexes after MongoDB connects. As with other transaction-backed Connect workflows, the production MongoDB deployment must support transactions (a replica set).

## Email verification and account recovery

Email authentication is implemented but disabled by default. Keep `EMAIL_AUTH_ENABLED=false` until a verified Resend sender and the public Kalma Capital web application are ready. With the feature off, sign-in and existing account behavior remain unchanged, and the backend does not send email.

To enable it later, configure these backend environment variables in Render (never in a frontend or mobile environment):

- `EMAIL_AUTH_ENABLED=true`
- `RESEND_API_KEY`: Resend API key stored as a secret.
- `RESEND_FROM_EMAIL`: sender address on a domain verified in Resend. Production rejects Resend's `onboarding@resend.dev` sender.
- `EMAIL_ACTION_URL`: public HTTPS origin of the main web app, without a path, query, or trailing slash (for example `https://kalmacapital.com`).

The web app handles `/verify-email`, `/reset-password`, and `/verify-email-change` action links. The main web, mobile app, and Kalma Connect can request verification, password recovery, and email changes through the shared backend. Action tokens are random, single-use, expire after one hour, and are stored only as SHA-256 hashes. Public verification and password-reset requests use generic responses to avoid disclosing whether an email belongs to an account.

When enabled, users may still sign in, browse, and deposit before verification. Wallet withdrawals and linked-bank changes, Core savings actions, and Connect payout requests require a verified email. Resetting a password invalidates existing sessions; confirming an email change also signs the user out. Test first with a verified test sender and test account, and confirm the web action links work before enabling production use.
