/**
 * The worker writes this Redis key every minute; it expires after three, so a missing key
 * means the worker has stopped (crashed, not started, or cannot reach Redis).
 */
export const WORKER_HEARTBEAT_KEY = 'esign:worker:heartbeat';
export const WORKER_HEARTBEAT_EVERY_MS = 60_000;
export const WORKER_HEARTBEAT_TTL_S = 180;

/** Emails that failed within this window, or are still queued after the delay, count as an email problem. */
export const EMAIL_FAILED_WINDOW_MINUTES = 60;
export const EMAIL_QUEUED_TOO_LONG_MINUTES = 15;
