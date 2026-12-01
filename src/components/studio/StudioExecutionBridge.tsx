import { useEffect } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { useHuangguaAccountStore } from '../../store/useHuangguaAccountStore';
import { pollStudioExecutions } from '../../services/studioExecutionService';
import { isTauriEnv } from '../../services/fs/core';

/** Remains mounted across modes so result delivery does not depend on the active view. */
export default function StudioExecutionBridge() {
  const accountId = useHuangguaAccountStore(s => s.phase === 'connected' ? s.account?.id : undefined);
  const mode = useAppStore(s => s.clientWorkspaceMode);
  const loaded = useAppStore(s => s.studioLoad);
  useEffect(() => {
    if (accountId === undefined) return;
    const app = useAppStore.getState();
    void app.loadGlobalDramaAssets().catch(() => {});
    void app.loadStudio();
  }, [accountId]);
  useEffect(() => {
    if (accountId === undefined || mode !== 'drama' || loaded !== 'ready') return;
    const app = useAppStore.getState();
    if (app.studioConnection === 'idle') void app.connectStudio();
  }, [accountId, mode, loaded]);
  useEffect(() => {
    if (accountId !== undefined && loaded === 'ready' && isTauriEnv()) void pollStudioExecutions({ historyOnly: true });
  }, [accountId, loaded]);
  useEffect(() => {
    const timer = setInterval(() => { void pollStudioExecutions(); }, 4000);
    return () => clearInterval(timer);
  }, []);
  return null;
}
