import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Mic, Music } from 'lucide-react';
import { useT } from '../../i18n';
import { studioWorkspace, workspaceError, type StudioScope } from '../../services/studioWorkspaceService';
import type { StudioAudioCatalog, StudioAudioModel } from './StudioAudioGeneration';
import { useWorkspaceQuery } from './useWorkspaceQuery';

type Kind = StudioAudioModel['kind'];
type AudioPage = 'home' | Kind;

export default function StudioAudioModelSettings({ page, scope, onNavigate }: {
  page: AudioPage; scope: StudioScope; onNavigate: (page: AudioPage) => void;
}) {
  const t = useT();
  const catalog = useWorkspaceQuery<StudioAudioCatalog>(scope, 'audio_catalog');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const active = useRef(false);
  const savingRequest = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const data = catalog.ready && !catalog.error ? catalog.data : undefined;
  const readStatus = !catalog.ready ? t('暂无可用模型') : catalog.error ? t('读取失败') : t('正在读取…');
  if (page === 'home') return <>
    {(['speech', 'music'] as const).map(kind => {
      const Icon = kind === 'speech' ? Mic : Music;
      const choices = data?.models.filter(model => model.kind === kind) ?? [];
      const preferred = data?.preferred_models?.[kind];
      const label = !data ? readStatus : !choices.length ? t('暂无可用模型') : preferred
        ? choices.find(model => model.id === preferred)?.display_name || t('已下架') : t('Agent 自动选择');
      return <button type="button" key={kind} className="studio-model-row" onClick={() => onNavigate(kind)}>
        <Icon size={14} aria-hidden="true" /><span>{t(kind === 'speech' ? '语音模型' : '音乐模型')}</span>
        <span className="studio-model-value" title={label}>{label}</span><ChevronRight size={12} aria-hidden="true" />
      </button>;
    })}
  </>;
  if (!data) return <>
    <p role="status">{catalog.error ? t(catalog.error) : readStatus}</p>
    {catalog.ready && catalog.error && <button type="button" className="ui-btn ui-btn--sm" onClick={catalog.refresh}>{t('重试')}</button>}
  </>;
  const models = data.models.filter(model => model.kind === page);
  const preferred = data.preferred_models?.[page];
  const choose = async (model: string | null) => {
    if (savingRequest.current) return;
    if (model === (preferred || null)) { onNavigate('home'); return; }
    savingRequest.current = true;
    setSaving(true);
    setSaveError('');
    try {
      await studioWorkspace<StudioAudioCatalog>(scope, 'audio_model_preference', { data: { kind: page, model } });
      if (active.current) onNavigate('home');
    } catch (error) {
      if (active.current) { setSaveError(workspaceError(error)); catalog.refresh(); }
    } finally {
      savingRequest.current = false;
      if (active.current) setSaving(false);
    }
  };
  return <>
    <p>{t('应用于本项目后续的音频制作。')}</p>
    {preferred && !models.some(model => model.id === preferred) && <p role="status">{t('原模型或档位已下架，请重新选择。')}</p>}
    {(models.length > 0 || preferred) && <button type="button" data-page-focus className="studio-model-row"
      aria-pressed={!preferred} disabled={saving} onClick={() => void choose(null)}>
      <span className="min-w-0 flex-1">{t('Agent 自动选择')}</span>{!preferred && <Check size={14} aria-label={t('已选')} />}
    </button>}
    {models.map(model => <button type="button" key={model.id} className="studio-model-row"
      aria-pressed={model.id === preferred} disabled={saving} onClick={() => void choose(model.id)}>
      <span className="min-w-0 flex-1">{model.display_name || model.id}
        <small className="block">{'¥' + model.unit_price + t(page === 'music' ? ' / 次' : ' / 秒')}
          {model.default && ' · ' + t('推荐')}</small>
      </span>
      {model.id === preferred && <Check size={14} aria-label={t('已选')} />}
    </button>)}
    {!models.length && <p role="status">{t('暂无可用模型')}</p>}
    {saving && <p role="status">{t('保存中…')}</p>}
    {saveError && <p role="alert">{t(saveError)}</p>}
  </>;
}
