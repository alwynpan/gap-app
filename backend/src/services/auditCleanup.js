const AuditLog = require('../models/AuditLog');
const { logger } = require('../utils/logger');

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function deleteOldHistory() {
  try {
    const deleted = await AuditLog.deleteExpired();
    if (deleted > 0) {
      logger.info('Deleted old history rows', { deleted });
    }
  } catch (err) {
    // The next run tries again, so a failure must not stop the server
    logger.error('History clean-up failed', { err: err.message, code: err.code });
  }
}

/** Delete old history now and then once a day, for as long as the process runs. */
function startAuditCleanup() {
  deleteOldHistory();
  // unref: the timer alone must not keep the process alive
  setInterval(deleteOldHistory, CLEANUP_INTERVAL_MS).unref();
}

module.exports = { startAuditCleanup };
