/**
 * 应用更新服务
 *
 * 发布目录只用于发现；用户确认后才下载对应版本。
 */
const isTauri = typeof window !== 'undefined' && '__TAURI__' in window;
// 每个更新源单独超时；失败后由原生 updater 尝试配置中的下一个地址。
const UPDATE_CHECK_TIMEOUT_MS = 30_000;

const DESKTOP_REQUIRED = '请在已安装的桌面客户端中检查更新';
const RELEASE_REQUIRED = '开发模式不检查更新，请使用正式安装版';

function classifyCheckError(error: unknown): { message: string; retryable: boolean } {
  const text = error instanceof Error ? error.message : String(error);
  if (text === DESKTOP_REQUIRED || text === RELEASE_REQUIRED) return { message: text, retryable: false };
  if (/platforms?.*(?:not found|were found)|unsupported.*(?:architecture|os)/i.test(text)) {
    return { message: '更新源尚未提供当前系统的安装包，请到官网下载对应版本', retryable: false };
  }
  if (/certificate|tls|ssl|invalid peer/i.test(text)) {
    return { message: '更新源安全连接失败，请检查系统时间、证书或网络代理', retryable: false };
  }
  if (/release JSON|expected value|missing field|invalid.*(?:json|type)|deserialize/i.test(text)) {
    return { message: '更新源返回了无效清单，请稍后重试或到官网下载', retryable: true };
  }
  if (/timeout|timed out|network|connect|dns|ENOTFOUND|fetch|sending request|request.*failed|decode.*response body|error decoding/i.test(text)) {
    return { message: '无法连接更新源，请检查网络或代理设置后重试', retryable: true };
  }
  return { message: '检查更新失败，请稍后重试或到官网下载', retryable: false };
}

/** Only expose actionable messages, never raw transport URLs or proxy credentials. */
export function updateCheckErrorMessage(error: unknown): string {
  return classifyCheckError(error).message;
}

async function checkUpdateChannel() {
  const { check } = await import('@tauri-apps/plugin-updater');
  const options = { timeout: UPDATE_CHECK_TIMEOUT_MS, headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } };
  try {
    return await check(options);
  } catch (error) {
    if (!classifyCheckError(error).retryable) throw error;
    // Retry discovery only. Download, signature verification and installation
    // are never resubmitted here; the native updater still compares versions.
    return check(options);
  }
}

/** 开发模式下跳过更新检查：Vite 编译时常量，打包后恒为 false */
function isDevMode(): boolean {
  return import.meta.env.DEV;
}

/** 检测到更新的结果 — 不含实际更新对象，仅信息 */
export interface UpdateInfo {
  version: string;
  body?: string;
  date?: string;
  legacyInstaller?: boolean;
}

export type UpdateCheckResult =
  | { available: false }
  | ({ available: true } & UpdateInfo);

/** 仅当前运行期使用；下载字节来自 updater 原生事件。 */
export interface AppUpdateProgress {
  phase: 'checking' | 'downloading' | 'installing' | 'restarting' | 'complete' | 'no-update' | 'version-changed' | 'external' | 'error';
  downloadedBytes: number;
  totalBytes?: number;
  version?: string;
  message: string;
}

export function isAppUpdateRunning(progress: AppUpdateProgress | null): boolean {
  return progress !== null && ['checking', 'downloading', 'installing', 'restarting'].includes(progress.phase);
}

let updateInFlight: Promise<boolean> | null = null;

let discoveryInFlight: Promise<UpdateCheckResult> | null = null;

async function isLegacyEdition(): Promise<boolean> {
  const { getName } = await import('@tauri-apps/api/app');
  return (await getName()).endsWith(' Legacy');
}

async function legacyVersion(): Promise<string | null> {
  const { invoke } = await import('@tauri-apps/api/core');
  const version = await invoke<string | null>('check_legacy_app_release');
  if (version !== null && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('invalid release JSON');
  return version;
}

async function readRelease(): Promise<UpdateCheckResult> {
  if (!isTauri) throw new Error(DESKTOP_REQUIRED);
  if (isDevMode()) throw new Error(RELEASE_REQUIRED);
  if (await isLegacyEdition()) {
    const version = await legacyVersion();
    return version ? { available: true, version, legacyInstaller: true } : { available: false };
  }

  const update = await checkUpdateChannel();
  if (!update) return { available: false };
  try {
    return { available: true, version: update.version, body: update.body, date: update.date };
  } finally {
    await update.close().catch(() => {});
  }
}

/** Manual and automatic checks can share metadata, never an installable native resource. */
export function discoverPublishedUpdate(): Promise<UpdateCheckResult> {
  discoveryInFlight ??= readRelease().finally(() => { discoveryInFlight = null; });
  return discoveryInFlight;
}

export async function checkForUpdate(options: { manual?: boolean } = {}): Promise<UpdateCheckResult> {
  try {
    return await discoverPublishedUpdate();
  } catch (error) {
    if (options.manual) throw error;
    return { available: false };
  }
}

/**
 * 用户主动触发：检查、下载、安装、重启。
 * 仅在 Tauri 环境下生效。
 */
export function downloadAndInstallUpdate(onProgress?: (progress: AppUpdateProgress) => void, expectedVersion?: string): Promise<boolean> {
  if (!isTauri) return Promise.resolve(false);
  // 提醒与「关于」共用一次下载安装，避免并发调用原生安装器。
  if (updateInFlight) return updateInFlight;
  updateInFlight = performUpdate(onProgress, expectedVersion).finally(() => { updateInFlight = null; });
  return updateInFlight;
}

async function performUpdate(onProgress?: (progress: AppUpdateProgress) => void, expectedVersion?: string): Promise<boolean> {
  let resume: (() => void) | undefined;
  let preparation = false;
  let update: Awaited<ReturnType<typeof import('@tauri-apps/plugin-updater').check>> = null;
  let progress: AppUpdateProgress = { phase: 'checking', downloadedBytes: 0, message: '检查中...' };
  const report = (patch: Partial<AppUpdateProgress>) => {
    progress = { ...progress, ...patch };
    onProgress?.(progress);
  };

  try {
    report({});

    const legacy = await isLegacyEdition();
    update = legacy ? null : await checkUpdateChannel();
    const version = legacy ? await legacyVersion() : update?.version;
    if (!version) {
      report({ phase: 'no-update', message: '已是最新版本' });
      return false;
    }
    if (expectedVersion && version !== expectedVersion) {
      report({ phase: 'version-changed', version, message: '可用版本已变更，请重新确认。' });
      return false;
    }
    if (legacy) {
      const { open } = await import('@tauri-apps/plugin-shell');
      await open(`https://github.com/HuangguaOrg/huanggua-ai-canvas/releases/download/v${version}/HuangGuaAI-${version}-windows-x64-legacy-setup.exe`);
      report({ phase: 'external', version, message: '已打开兼容版下载，请运行安装包完成更新。' });
      return true;
    }
    if (!update) return false;

    preparation = true;
    const { prepareAppUpdate } = await import('./appUpdateReadiness');
    resume = await prepareAppUpdate();
    preparation = false;
    console.log(`[Updater] 开始下载 v${update.version}...`);
    report({ phase: 'downloading', version: update.version, message: '正在下载更新...' });
    const { Channel, invoke } = await import('@tauri-apps/api/core');
    type NativeUpdateEvent = import('@tauri-apps/plugin-updater').DownloadEvent | { event: 'CheckingLocal' };
    const onEvent = new Channel<NativeUpdateEvent>();
    onEvent.onmessage = (event) => {
      if (event.event === 'CheckingLocal') {
        report({ message: '正在检查可复用的本地文件…' });
      } else if (event.event === 'Started') {
        const total = event.data.contentLength;
        report({
          message: '正在下载更新...',
          downloadedBytes: 0,
          totalBytes: typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : undefined,
        });
      } else if (event.event === 'Progress') {
        const chunk = event.data.chunkLength;
        if (Number.isFinite(chunk) && chunk > 0) report({ downloadedBytes: progress.downloadedBytes + chunk });
      } else if (event.event === 'Finished') {
        report({ phase: 'installing', message: '正在校验并安装更新...' });
      }
    };
    await invoke('download_app_update', { rid: update.rid, onEvent });
    console.log(`[Updater] v${update.version} 安装完成，即将重启`);

    report({ phase: 'restarting', message: '安装完成，正在重启...' });
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();

    report({ phase: 'complete', message: '安装完成，请重启应用' });
    return true;
  } catch (err) {
    const message = preparation && err instanceof Error ? err.message : progress.phase === 'restarting'
      ? '重启失败，请手动重启应用'
      : progress.phase === 'installing'
        ? '更新安装失败，请稍后重试'
        : progress.phase === 'checking'
          ? updateCheckErrorMessage(err)
          : '下载失败，请稍后重试';
    report({ phase: 'error', message });
    return false;
  } finally {
    resume?.();
    if (update) await update.close().catch(() => {});
  }
}
