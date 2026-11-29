import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSnoozed, remindLater, startUpdateChecks } from '../../src/services/updateReminder';
import type { UpdateCheckResult } from '../../src/services/updateService';

const hour = 3_600_000;
let doc: EventTarget & { visibilityState: string };
let win: EventTarget;
let net: { onLine: boolean };
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-29T08:00Z'));
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  win = new EventTarget();
  net = { onLine: true };
  const records = new Map<string, string>();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('navigator', net);
  vi.stubGlobal('localStorage', { getItem: (key: string) => records.get(key), setItem: (k: string, v: string) => records.set(k, v) });
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('foreground release reminders', () => {
  it('checks on startup and again after six hours, even if the app stays open', async () => {
    const discover = vi.fn().mockResolvedValueOnce({ available: false }).mockResolvedValue({ available: true, version: '2.0.0' });
    const result = vi.fn();
    stop = startUpdateChecks(result, discover);
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toHaveBeenCalledWith(null);
    await vi.advanceTimersByTimeAsync(6 * hour - 1);
    expect(discover).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenLastCalledWith({ available: true, version: '2.0.0' });
  });

  it('waits for a visible online window, coalesces events, and cancels late results on unmount', async () => {
    net.onLine = false;
    doc.visibilityState = 'hidden';
    let finish!: (value: UpdateCheckResult) => void;
    const discover = vi.fn(() => new Promise<UpdateCheckResult>(resolve => { finish = resolve; }));
    const result = vi.fn();
    stop = startUpdateChecks(result, discover);
    net.onLine = true;
    win.dispatchEvent(new Event('online'));
    expect(discover).not.toHaveBeenCalled();
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('online'));
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(discover).toHaveBeenCalledOnce();
    stop();
    finish({ available: true, version: '3.0.0' });
    await vi.advanceTimersByTimeAsync(7 * hour);
    expect(result).not.toHaveBeenCalled();
    expect(discover).toHaveBeenCalledOnce();
  });

  it('quietly retries a failed check, and wakes early when the connection returns', async () => {
    const discover = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ available: false });
    const result = vi.fn();
    stop = startUpdateChecks(result, discover);
    await vi.advanceTimersByTimeAsync(hour / 4 - 1);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(discover).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_001);
    win.dispatchEvent(new Event('online'));
    win.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it('remembers Later across restarts for one version, immediately allows another and expires after 24 hours', async () => {
    remindLater('4.0.1');
    vi.resetModules();
    const fresh = await import('../../src/services/updateReminder');
    expect(fresh.isSnoozed('4.0.1')).toBe(true);
    expect(fresh.isSnoozed('4.0.2')).toBe(false);
    const discover = vi.fn().mockResolvedValueOnce({ available: true, version: '4.0.1' }).mockResolvedValue({ available: true, version: '4.0.2' });
    const result = vi.fn();
    stop = fresh.startUpdateChecks(result, discover);
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toHaveBeenCalledWith(null);
    await vi.advanceTimersByTimeAsync(6 * hour);
    expect(result).toHaveBeenLastCalledWith({ available: true, version: '4.0.2' });
    await vi.advanceTimersByTimeAsync(18 * hour);
    expect(fresh.isSnoozed('4.0.1')).toBe(false);
  });

  it('keeps Later usable when persistent preferences cannot be read or written', () => {
    vi.stubGlobal('localStorage', { getItem() { throw new Error(); }, setItem() { throw new Error(); } });
    remindLater('5.1.0');
    expect(isSnoozed('5.1.0')).toBe(true);
  });
});
