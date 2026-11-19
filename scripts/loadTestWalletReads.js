const fs = require('node:fs/promises');

const REQUIRED_CONFIRMATION = 'I_OWN_THIS_STAGING_SERVICE';
const PRODUCTION_HOSTS = new Set([
  'gwic-backend.onrender.com',
  'api.kalmacapital.com',
  'app.kalmacapital.com',
  'kalmacapital.com',
  'www.kalmacapital.com',
  'kalmacapital.com.ng',
  'www.kalmacapital.com.ng',
]);
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CONCURRENCY = 1000;

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set.`);
  return value;
}

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)];
}

function validateTarget(baseUrl, confirmedHost, confirmation) {
  if (!['http:', 'https:'].includes(baseUrl.protocol)) {
    throw new Error('LOAD_TEST_BASE_URL must use HTTP or HTTPS.');
  }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash
    || (baseUrl.pathname !== '/' && baseUrl.pathname !== '')) {
    throw new Error('LOAD_TEST_BASE_URL must contain only the scheme and host.');
  }
  if (PRODUCTION_HOSTS.has(baseUrl.hostname.toLowerCase())) {
    throw new Error('This load test refuses to target a known production host.');
  }
  if (confirmedHost !== baseUrl.hostname.toLowerCase()) {
    throw new Error('LOAD_TEST_CONFIRM_HOST must exactly match the staging hostname.');
  }
  if (confirmation !== REQUIRED_CONFIRMATION) {
    throw new Error(`Set LOAD_TEST_CONFIRMATION=${REQUIRED_CONFIRMATION} to confirm an authorized staging test.`);
  }
  if (baseUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(baseUrl.hostname)) {
    throw new Error('Non-local staging targets must use HTTPS.');
  }
}

function parseConcurrency(value) {
  const concurrency = Number(value ?? 10);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error(`LOAD_TEST_CONCURRENCY must be a whole number from 1 to ${MAX_CONCURRENCY}.`);
  }
  return concurrency;
}

function getSessionCookie(response) {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const cookieHeader = setCookies.find((value) => value.startsWith('gwic_session='))
    ?? response.headers.get('set-cookie');
  const cookie = cookieHeader?.split(';', 1)[0];
  if (!cookie?.startsWith('gwic_session=') || cookie.length <= 'gwic_session='.length) {
    throw new Error('The staging test account did not receive a session cookie.');
  }
  return cookie;
}

async function login(baseUrl, user) {
  const response = await fetch(new URL('/api/auth/login', baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email: user.email, password: user.password }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Staging login failed with HTTP ${response.status}.`);
  }
  await response.body?.cancel();
  return getSessionCookie(response);
}

async function readWallet(baseUrl, cookie) {
  const startedAt = performance.now();
  try {
    const response = await fetch(new URL('/api/wallet', baseUrl), {
      headers: { Accept: 'application/json', Cookie: cookie },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await response.arrayBuffer();
    return { status: response.status, durationMs: performance.now() - startedAt };
  } catch (error) {
    return {
      status: error.name === 'TimeoutError' ? 'timeout' : 'network_error',
      durationMs: performance.now() - startedAt,
    };
  }
}

async function main() {
  const baseUrl = new URL(requireEnv('LOAD_TEST_BASE_URL'));
  const confirmedHost = requireEnv('LOAD_TEST_CONFIRM_HOST').toLowerCase();
  const confirmation = requireEnv('LOAD_TEST_CONFIRMATION');
  const userPath = requireEnv('LOAD_TEST_USER_FILE');
  const concurrency = parseConcurrency(process.env.LOAD_TEST_CONCURRENCY);
  validateTarget(baseUrl, confirmedHost, confirmation);

  const user = JSON.parse(await fs.readFile(userPath, 'utf8'));
  if (
    !user
    || Array.isArray(user)
    || typeof user.email !== 'string'
    || !user.email.includes('@')
    || typeof user.password !== 'string'
    || user.password.length === 0
  ) {
    throw new Error('The users file must contain one pre-existing staging test account with email and password fields.');
  }

  console.log(`Running ${concurrency} concurrent GET /api/wallet requests against ${baseUrl.origin}.`);
  console.log('The script uses one pre-existing staging account and sends no account, wallet, or transaction writes.');
  const cookie = await login(baseUrl, user);
  const testStartedAt = performance.now();
  const results = await Promise.all(
    Array.from({ length: concurrency }, () => readWallet(baseUrl, cookie)),
  );
  const totalDurationMs = performance.now() - testStartedAt;
  const durations = results.map((result) => result.durationMs);
  const statusCounts = new Map();
  for (const result of results) {
    statusCounts.set(result.status, (statusCounts.get(result.status) ?? 0) + 1);
  }

  console.log(`Requests completed in ${Math.round(totalDurationMs)} ms.`);
  console.log(`HTTP 200: ${statusCounts.get(200) ?? 0}/${concurrency}`);
  for (const [status, count] of statusCounts) {
    if (status !== 200) console.log(`${status}: ${count}`);
  }
  console.log(`Latency ms: p50=${Math.round(percentile(durations, 0.5))}, p95=${Math.round(percentile(durations, 0.95))}, max=${Math.round(Math.max(...durations))}`);
  console.log('The test session is stateless and will expire automatically; no logout write is made.');

  if (results.some((result) => result.status !== 200)) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseConcurrency, validateTarget };
