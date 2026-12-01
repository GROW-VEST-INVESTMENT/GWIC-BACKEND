const {
  RECONCILIATION_INTERVAL_MS,
  runPendingDepositReconciliation,
} = require('./depositReconciliation');

function startDepositReconciliationScheduler({
  runSweep = runPendingDepositReconciliation,
  schedule = setTimeout,
  logger = console,
} = {}) {
  let stopped = false;
  let timer;

  function scheduleNext(delay) {
    if (stopped) return;
    timer = schedule(async () => {
      try {
        const result = await runSweep();
        logger.info(`Pending deposit reconciliation completed: ${JSON.stringify(result)}`);
      } catch (error) {
        logger.error('Pending deposit reconciliation failed:', error.name, error.message);
      }
      scheduleNext(RECONCILIATION_INTERVAL_MS);
    }, delay);
    timer.unref?.();
  }

  scheduleNext(0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = { startDepositReconciliationScheduler };
