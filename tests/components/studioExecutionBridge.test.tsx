import type { EffectCallback } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { useHuangguaAccountStore } from '../../src/store/useHuangguaAccountStore';

type AccountState = ReturnType<typeof useHuangguaAccountStore.getState>;
const fixture = vi.hoisted(() => ({
  account: {} as AccountState,
  app: {} as AppState,
  cleanups: [] as Array<() => void>,
  poll: vi.fn(),
}));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: EffectCallback) => {
    const cleanup = effect();
    if (cleanup) fixture.cleanups.push(cleanup);
  },
}));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: Object.assign(
  (select: (state: AppState) => unknown) => select(fixture.app), { getState: () => fixture.app },
) }));
vi.mock('../../src/store/useHuangguaAccountStore', () => ({
  useHuangguaAccountStore: (select: (state: AccountState) => unknown) => select(fixture.account),
}));
vi.mock('../../src/services/studioExecutionService', () => ({ pollStudioExecutions: fixture.poll }));
vi.mock('../../src/services/fs/core', () => ({ isTauriEnv: () => true }));

import StudioExecutionBridge from '../../src/components/studio/StudioExecutionBridge';

const mountInCanvas = (phase: AccountState['phase']) => {
  fixture.account = { phase, account: { id: 7 } } as AccountState;
  fixture.app = {
    clientWorkspaceMode: 'canvas', studioLoad: 'ready', studioConnection: 'idle',
    loadGlobalDramaAssets: vi.fn().mockResolvedValue(undefined),
    loadStudio: vi.fn().mockResolvedValue(undefined), connectStudio: vi.fn(),
  } as unknown as AppState;
  renderToStaticMarkup(<StudioExecutionBridge />);
};
afterEach(() => fixture.cleanups.splice(0).forEach(cleanup => cleanup()));

it('loads both workspaces after login while the short-drama workspace stays closed', () => {
  mountInCanvas('connected');
  expect(fixture.app.loadGlobalDramaAssets).toHaveBeenCalledOnce();
  expect(fixture.app.loadStudio).toHaveBeenCalledOnce();
  expect(fixture.poll).toHaveBeenCalledWith({ historyOnly: true });
  expect(fixture.app.connectStudio).not.toHaveBeenCalled();
});

it('waits for a verified account before preloading', () => {
  mountInCanvas('restoring');
  expect(fixture.app.loadGlobalDramaAssets).not.toHaveBeenCalled();
  expect(fixture.app.loadStudio).not.toHaveBeenCalled();
  expect(fixture.poll).not.toHaveBeenCalled();
});
