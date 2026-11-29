import { discoverPublishedUpdate, type UpdateCheckResult, type UpdateInfo } from './updateService';

const HOUR = 60 * 60 * 1000;
const CHECK_INTERVAL = 6 * HOUR;
const RETRY_INTERVAL = HOUR / 4;
const SNOOZE_KEY = 'huanggua.app-update.reminder.v1';
let sessionSnooze: { version: string; until: number } | undefined;

export function remindLater(version: string) {
  sessionSnooze = { version, until: Date.now() + 24 * HOUR };
  try { localStorage.setItem(SNOOZE_KEY, JSON.stringify(sessionSnooze)); } catch { /* session fallback */ }
}

export function isSnoozed(version: string): boolean {
  try {
    const raw = localStorage.getItem(SNOOZE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved?.version === version && Number.isFinite(saved.until) && saved.until > Date.now()) return true;
    }
  } catch { /* Unavailable storage or old, invalid preferences. */ }
  return sessionSnooze?.version === version && sessionSnooze.until > Date.now();
}

/** Only the installed main window starts this clock. Network/foreground events wake a sleeping clock. */
export function startUpdateChecks(
  onResult: (info: UpdateInfo | null) => void,
  discover: () => Promise<UpdateCheckResult> = discoverPublishedUpdate,
) {
  let stopped = false;
  let pending = false;
  let nextCheck = 0;
  let lastAttempt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const canCheck = () => document.visibilityState === 'visible' && navigator.onLine !== false;
  const run = async () => {
    clearTimeout(timer);
    if (stopped || pending || !canCheck()) return;
    if (nextCheck > Date.now()) {
      timer = setTimeout(run, nextCheck - Date.now());
      return;
    }
    pending = true;
    lastAttempt = Date.now();
    try {
      const result = await discover();
      if (stopped) return;
      if (canCheck()) {
        nextCheck = Date.now() + CHECK_INTERVAL;
        onResult(result.available && !isSnoozed(result.version) ? result : null);
      } else {
        nextCheck = 0;
      }
    } catch {
      // A failed background check stays quiet. “About” can still retry immediately.
      nextCheck = Date.now() + RETRY_INTERVAL;
    } finally {
      pending = false;
      if (!stopped && canCheck()) timer = setTimeout(run, Math.max(0, nextCheck - Date.now()));
    }
  };
  const onOnline = () => {
    nextCheck = Math.min(nextCheck, Math.max(Date.now(), lastAttempt + 60_000));
    void run();
  };
  const onVisibility = () => { void run(); };
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibility);
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
