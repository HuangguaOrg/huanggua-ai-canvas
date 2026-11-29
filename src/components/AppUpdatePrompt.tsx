import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { useT } from '../i18n';
import { useAppStore } from '../store/useAppStore';
import { downloadAndInstallUpdate, isAppUpdateRunning, type UpdateInfo } from '../services/updateService';
import { isSnoozed, remindLater, startUpdateChecks } from '../services/updateReminder';
import DownloadProgress from './shared/DownloadProgress';
import ModalOverlay from './shared/ModalOverlay';

export default function AppUpdatePrompt({ enabled, ready }: { enabled: boolean; ready: boolean }) {
  const t = useT();
  const [offer, setOffer] = useState<UpdateInfo | null>(null);
  const [visible, setVisible] = useState(false);
  const [started, setStarted] = useState(false);
  const progress = useAppStore(state => state.appUpdateProgress);
  const busy = isAppUpdateRunning(progress);

  useEffect(() => {
    if (!enabled) return;
    return startUpdateChecks(info => {
      if (isAppUpdateRunning(useAppStore.getState().appUpdateProgress)) return;
      setOffer(info);
      if (!info) setVisible(false);
    });
  }, [enabled]);

  useEffect(() => {
    if (!ready || !offer || visible || busy) return;
    const reveal = () => {
      if (document.visibilityState !== 'visible' || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (isSnoozed(offer.version)) return;
      setStarted(false);
      setVisible(true);
    };
    // Let an existing dialog (including a manual update check) finish first.
    const observer = new MutationObserver(reveal);
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', reveal);
    reveal();
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', reveal);
    };
  }, [ready, offer, visible, busy]);

  const later = () => {
    if (!offer || isAppUpdateRunning(useAppStore.getState().appUpdateProgress)) return;
    remindLater(offer.version);
    setVisible(false);
    setOffer(null);
  };
  const accept = async () => {
    const store = useAppStore.getState();
    if (!offer || isAppUpdateRunning(store.appUpdateProgress)) return;
    setStarted(true);
    await downloadAndInstallUpdate(store.setAppUpdateProgress, offer.version);
    const result = useAppStore.getState().appUpdateProgress;
    if (result?.phase === 'version-changed' && result.version) {
      setOffer({ version: result.version, legacyInstaller: offer.legacyInstaller });
    } else if (result?.phase === 'external' || result?.phase === 'no-update' || result?.phase === 'complete') {
      if (result.phase === 'external') remindLater(offer.version);
      store.showToast(t(result.message));
      setVisible(false);
      setOffer(null);
    }
  };
  const status = started ? progress : null;

  return <ModalOverlay isOpen={visible && !!offer} onClose={later} closeOnBackdrop={false}
    ariaLabel={t('软件更新')} zIndex={455} motionPreset="quick" className="w-[min(380px,calc(100vw-32px))] p-5">
    <div className="flex items-center gap-3">
      <Download size={22} aria-hidden="true" className="shrink-0 text-indigo-400" />
      <h2 className="text-base font-semibold text-canvas-text">{t('发现新版本 v{version}', { version: offer?.version ?? '' })}</h2>
    </div>
    <p className="mt-3 text-sm leading-relaxed text-canvas-text-secondary">
      {offer?.legacyInstaller ? t('是否下载 Windows 兼容版完整安装包？') : t('现在更新黄瓜 AI 画布吗？安装完成后会重新启动。')}
    </p>
    {offer?.body && <details key={offer.version} className="mt-3 text-xs text-canvas-text-secondary">
      <summary className="cursor-pointer rounded focus-visible:outline">{t('更新内容')}</summary>
      <p className="mt-2 max-h-[min(25vh,9rem)] overflow-y-auto whitespace-pre-wrap break-words">{offer.body}</p>
    </details>}
    {status?.phase === 'downloading' ? <DownloadProgress className="mt-3" downloadedBytes={status.downloadedBytes}
      totalBytes={status.totalBytes} label={t(status.message)} /> : status &&
      <p role={status.phase === 'error' ? 'alert' : 'status'} className="mt-3 text-xs text-canvas-text-secondary">{t(status.message)}</p>}
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <button type="button" className="rounded-lg bg-canvas-hover px-4 py-2 text-sm text-canvas-text hover:bg-canvas-border disabled:opacity-50"
        disabled={busy} onClick={later}>{t('暂不更新')}</button>
      <button type="button" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        disabled={busy} onClick={() => void accept()}>
        {busy ? t('正在更新...') : offer?.legacyInstaller ? t('下载兼容版') : t('立即更新')}
      </button>
    </div>
  </ModalOverlay>;
}
