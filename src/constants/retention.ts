// How long an intent stays deliverable, defined once for the whole family.
// Each app's file clean-up (WebDAV, Direct Access folder, iCloud events folder)
// and its GLANCEvault row TTL use this constant instead of their own.
export const INTENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// A receiver's capability record counts only if it was written within this
// window. Half the retention on purpose: a device that announced within the
// window was receiving recently enough to read anything still deliverable, and
// anything a device that has dropped out of the window would have had to read
// is still within retention for the updated devices to process.
export const ANNOUNCE_WINDOW_MS = INTENT_RETENTION_MS / 2;

// A receiving device rewrites its record at most this often (and immediately
// when what it announces changes), so `written_at` tracks when it was last
// active.
export const ANNOUNCE_REFRESH_MS = 24 * 60 * 60 * 1000;
