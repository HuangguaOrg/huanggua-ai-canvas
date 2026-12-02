/** Account display state only; passwords, verification flows and grants never enter Zustand. */
import { readCanvasDirectories } from '../services/huangguaCanvasDirectory';
import { create } from 'zustand';
import {
  authenticateHuanggua, authorizeHuangguaDesktop, clearHuangguaSession, closeHuangguaDashboardSession,
  createSessionSecret, HuangguaAuthError, loadHuangguaSession, readHuangguaAccount,
  revokeHuangguaSession, saveHuangguaSession, verifyHuangguaLogin,
} from '../services/huangguaAccountService';
import type { HuangguaAccount, HuangguaAccountSnapshot, HuangguaLoginResult } from '../services/huangguaAccountService';
import { clearHuangguaModels, syncHuangguaModels } from '../services/huangguaModelConnectionService';

interface AccountState {
  phase: 'idle' | 'restoring' | 'starting' | 'verification' | 'connected' | 'error';
  account: HuangguaAccount | null;
  modelCounts: Record<string, number>;
  canvasModelWarnings: string[];
  dialogOpen: boolean;
  busy: boolean;
  hasSession: boolean;
  error: string | null;
  notice: string | null;
  initialize: () => Promise<void>;
  startLogin: (username: string, password: string) => Promise<void>;
  verifyLogin: (code: string) => Promise<void>;
  cancelVerification: () => void;
  refresh: (forceMediaDetails?: boolean) => Promise<void>;
  logout: () => Promise<void>;
  setDialogOpen: (open: boolean) => void;
  dispose: () => void;
}

function errorCode(error: unknown): string {
  return error instanceof HuangguaAuthError ? error.code : 'storage';
}

const REFRESH_INTERVAL_MS = 60000;
const FIRST_RETRY_MS = 5000;
const RETRYABLE_ERRORS = new Set(['network', 'slow_down', 'unavailable', 'invalid_response', 'model_sync']);

export function createHuangguaAccountStore() {
  let session: string | null = null;
  let verification: Extract<HuangguaLoginResult, { kind: 'verification' }> | null = null;
  let dashboardCleanup: string | null = null;
  let initialized = false;
  let restoringSavedSession = false;
  let generation = 0;
  let canvasDirectory: Awaited<ReturnType<typeof readCanvasDirectories>> | undefined;
  let refreshing: Promise<void> | undefined;
  let retryDelay = FIRST_RETRY_MS;
  let lastRefreshStarted = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearTimeout(timer);

  return create<AccountState>((set, get) => {
    const scheduleRefresh = (delay: number) => {
      stop();
      const expiresAt = get().account?.expiresAt ?? Infinity;
      timer = setTimeout(() => { void get().refresh(); }, Math.max(0, Math.min(delay, expiresAt - Date.now())));
    };
    const reconnectWhenOnline = () => {
      const { busy, error } = get();
      if (session && !busy && error && error !== 'slow_down' && RETRYABLE_ERRORS.has(error)) {
        scheduleRefresh(Math.max(0, FIRST_RETRY_MS - (Date.now() - lastRefreshStarted)));
      }
    };
    const cleanupDashboard = async () => {
      const token = dashboardCleanup;
      if (!token) return;
      try {
        await closeHuangguaDashboardSession(token);
        if (dashboardCleanup === token) { dashboardCleanup = null; set({ notice: null }); }
      } catch {
        if (dashboardCleanup === token) set({ notice: 'cleanup_pending' });
      }
    };
    const connected = async (snapshot: HuangguaAccountSnapshot, attempt: number, forceMediaDetails = false) => {
      if (attempt !== generation) return;
      const isCurrent = () => attempt === generation && snapshot.account.expiresAt > Date.now();
      let counts: Record<string, number>;
      try {
        const directory = await readCanvasDirectories(snapshot, canvasDirectory, isCurrent, forceMediaDetails);
        if (!isCurrent()) throw new Error('obsolete_account');
        counts = await syncHuangguaModels(directory.grants, isCurrent);
        if (isCurrent()) canvasDirectory = directory;
      }
      catch { throw new HuangguaAuthError(isCurrent() ? 'model_sync' : 'invalid_session'); }
      if (attempt !== generation) return;
      if (!isCurrent()) throw new HuangguaAuthError('invalid_session');
      set({ phase: 'connected', account: snapshot.account, modelCounts: counts, canvasModelWarnings: canvasDirectory?.warnings ?? [], error: null,
        busy: false, hasSession: true, notice: dashboardCleanup ? 'cleanup_pending' : null,
        ...(restoringSavedSession ? { dialogOpen: false } : {}) });
      restoringSavedSession = false;
      retryDelay = FIRST_RETRY_MS;
      scheduleRefresh(REFRESH_INTERVAL_MS);
    };
    const endSession = async (error: string | null) => {
      const attempt = ++generation;
      stop();
      refreshing = undefined;
      canvasDirectory = undefined;
      verification = null;
      restoringSavedSession = false;
      retryDelay = FIRST_RETRY_MS;
      const previousSession = session;
      session = null;
      const dashboardToken = dashboardCleanup;
      dashboardCleanup = null;
      set({ phase: 'idle', busy: true, hasSession: false, dialogOpen: true, account: null, modelCounts: {}, canvasModelWarnings: [], error, notice: null });
      const [models, saved] = await Promise.allSettled([clearHuangguaModels(), clearHuangguaSession()]);
      // Signing out on this device must work even if the server is unreachable.
      if (previousSession) void revokeHuangguaSession(previousSession).catch(() => {});
      if (dashboardToken) void closeHuangguaDashboardSession(dashboardToken).catch(() => {});
      if (attempt !== generation) return;
      const failure = saved.status === 'rejected' || models.status === 'rejected' ? 'storage' : error;
      set({ phase: failure ? 'error' : 'idle', busy: false, error: failure, hasSession: saved.status === 'rejected' });
    };
    const completeLogin = async (token: string, attempt: number) => {
      dashboardCleanup = token;
      let snapshot: HuangguaAccountSnapshot | undefined;
      try {
        if (attempt !== generation) return;
        const next = createSessionSecret();
        await saveHuangguaSession(next);
        if (attempt !== generation) return;
        session = next;
        set({ hasSession: true });
        await authorizeHuangguaDesktop(token, next);
        if (attempt !== generation) return;
        snapshot = await readHuangguaAccount(next);
      } finally { await cleanupDashboard(); }
      if (snapshot) await connected(snapshot, attempt);
    };
    const failed = async (error: unknown, attempt: number) => {
      if (attempt !== generation) return;
      const code = errorCode(error);
      const { account } = get();
      if (session && (code === 'invalid_session' || code === 'expired_token' || code === 'access_denied'
        || (account && account.expiresAt <= Date.now()))) {
        await endSession('invalid_session');
        return;
      }
      if (session && RETRYABLE_ERRORS.has(code)) {
        set({ phase: account ? 'connected' : 'error', error: code, busy: false, ...(account ? {} : { dialogOpen: true }) });
        scheduleRefresh(code === 'slow_down' ? REFRESH_INTERVAL_MS : retryDelay);
        retryDelay = Math.min(retryDelay * 2, REFRESH_INTERVAL_MS);
        return;
      }
      if (account) await clearHuangguaModels().catch(() => {});
      if (attempt !== generation) return;
      set({ phase: 'error', account: null, modelCounts: {}, canvasModelWarnings: [], error: code, busy: false, dialogOpen: true });
    };
    return {
      phase: 'idle', account: null, modelCounts: {}, canvasModelWarnings: [], dialogOpen: false, busy: false, hasSession: false, error: null, notice: null,
      setDialogOpen: (dialogOpen) => set({ dialogOpen }),
      dispose: () => {
        ++generation;
        canvasDirectory = undefined;
        stop();
        verification = null;
        if (typeof window !== 'undefined') window.removeEventListener('online', reconnectWhenOnline);
      },
      initialize: async () => {
        if (initialized) return;
        initialized = true;
        const attempt = generation;
        if (typeof window !== 'undefined') window.addEventListener('online', reconnectWhenOnline);
        set({ phase: 'restoring', busy: true });
        try {
          await clearHuangguaModels();
          const saved = await loadHuangguaSession();
          if (attempt !== generation) return;
          session = saved;
          restoringSavedSession = !!session;
          set({ hasSession: !!session });
          if (session) await get().refresh();
          else set({ phase: 'idle', busy: false, dialogOpen: true });
        } catch {
          if (attempt === generation) set({ phase: 'error', error: 'storage', busy: false, dialogOpen: true });
        }
      },
      startLogin: async (username, password) => {
        if (get().busy || get().hasSession) return;
        stop(); verification = null;
        const attempt = ++generation;
        set({ phase: 'starting', busy: true, error: null, notice: null });
        try {
          await clearHuangguaModels();
          const result = await authenticateHuanggua(username, password);
          password = '';
          if (result.kind === 'authenticated') await completeLogin(result.accessToken, attempt);
          else if (attempt === generation) {
            verification = result;
            set({ phase: 'verification', busy: false });
          }
        } catch (error) { await failed(error, attempt); }
      },
      verifyLogin: async (code) => {
        if (get().busy || !verification) return;
        if (verification.expiresAt <= Date.now()) {
          verification = null; set({ phase: 'error', error: 'verification_expired' }); return;
        }
        const attempt = ++generation;
        set({ busy: true, error: null });
        try {
          const token = await verifyHuangguaLogin(verification.flowToken, code);
          verification = null;
          set({ phase: 'starting' });
          await completeLogin(token, attempt);
        } catch (error) {
          if (attempt !== generation) return;
          if (verification && errorCode(error) !== 'verification_expired') {
            set({ phase: 'verification', busy: false, error: errorCode(error) });
          } else { verification = null; await failed(error, attempt); }
        }
      },
      cancelVerification: () => {
        if (get().busy) return;
        ++generation; verification = null; set({ phase: 'idle', error: null });
      },
      refresh: (forceMediaDetails = false) => {
        if (refreshing) return refreshing;
        const saved = session;
        if (!saved || (get().busy && get().phase !== 'restoring')) return Promise.resolve();
        const attempt = ++generation;
        stop();
        lastRefreshStarted = Date.now();
        const pending = Promise.resolve().then(async () => {
          if (attempt !== generation) return;
          try {
            if ((get().account?.expiresAt ?? Infinity) <= Date.now()) throw new HuangguaAuthError('invalid_session');
            await connected(await readHuangguaAccount(saved), attempt, forceMediaDetails);
            if (attempt === generation) void cleanupDashboard();
          } catch (error) {
            await failed(error, attempt);
          }
        }).finally(() => { if (refreshing === pending) refreshing = undefined; });
        refreshing = pending;
        set({ busy: true });
        return pending;
      },
      logout: async () => {
        if (get().busy && !refreshing) return;
        await endSession(null);
      },
    };
  });
}

export const useHuangguaAccountStore = createHuangguaAccountStore();
if (import.meta.hot) import.meta.hot.dispose(() => useHuangguaAccountStore.getState().dispose());
