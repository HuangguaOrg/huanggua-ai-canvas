/** Account-managed provider keys are reissued by authenticated account reads, never restored from config. */
import type { AppConfig, GeneralModelConfig } from '../types';

const keys = new Map<string, string>();
export const HUANGGUA_PROVIDER_PREFIX = 'huanggua-account-';

export function isHuangguaManagedProvider(id: string, provider: unknown): boolean {
  return id.startsWith(HUANGGUA_PROVIDER_PREFIX) && typeof provider === 'object' && provider !== null
    && Reflect.get(provider, 'managedBy') === 'huanggua-account';
}

/** Recheck the original account and model after preparing reference files, immediately before submission. */
export function assertCanvasModelAccess(config: Pick<AppConfig, 'generalModels' | 'providers'>, expected: GeneralModelConfig, key: string): void {
  const current = config.generalModels?.find(model => model.id === expected.id);
  const connection = expected.providerConfigId;
  if (!key || keys.get(connection) !== key || !isHuangguaManagedProvider(connection, config.providers[connection])
    || config.providers[connection]?.baseUrl !== 'https://huanggua.my/v1'
    || !current || current.modelId !== expected.modelId || current.providerConfigId !== connection
    || JSON.stringify(current.canvasRoute) !== JSON.stringify(expected.canvasRoute)) {
    throw new Error('账号授权或模型档位已变化，请刷新列表并重新确认生成。');
  }
}

export function replaceHuangguaCredentials(entries: ReadonlyArray<readonly [string, string]>): void {
  keys.clear();
  for (const [id, key] of entries) keys.set(id, key);
}

export function hydrateHuangguaProviders<T extends Record<string, unknown>>(providers: T): T {
  return Object.fromEntries(Object.entries(providers).map(([id, provider]) => {
    if (!isHuangguaManagedProvider(id, provider)) return [id, provider];
    const result = { ...(provider as Record<string, unknown>), apiKey: keys.get(id) ?? '' };
    Reflect.deleteProperty(result, 'apiKeyRef');
    Reflect.deleteProperty(result, 'apiKeyRevision');
    return [id, result];
  })) as T;
}
