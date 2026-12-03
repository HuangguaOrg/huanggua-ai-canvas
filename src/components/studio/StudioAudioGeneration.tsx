import { useRef, useState } from 'react';
import { useT } from '../../i18n';
import { studioWorkspace, workspaceError, type StudioScope } from '../../services/studioWorkspaceService';
import type { StudioArtifact } from '../../types/studio';
import ModalOverlay from '../shared/ModalOverlay';
import Select from '../shared/Select';
import { useAppStore } from '../../store/useAppStore';
import { useWorkspaceQuery } from './useWorkspaceQuery';
import { AudioOrderList, StudioAudioOrderCard, type AudioOrder } from './StudioAudioOrders';

export interface StudioAudioModel {
  id: string; display_name: string; kind: 'music' | 'speech'; unit_price: string; default: boolean; voices?: string[];
}
type Kind = StudioAudioModel['kind'];
export interface StudioAudioCatalog {
  models: StudioAudioModel[];
  preferred_models?: Partial<Record<Kind, string>>;
}
interface Props {
  scope: StudioScope; artifacts: StudioArtifact[];
  timeline?: { id: string; revision: number; duration: number };
  onChange: () => void;
}
export default function StudioAudioGeneration(props: Props) {
  const epoch = useAppStore(s => s.studioEpoch);
  return <GenerationSession key={epoch} {...props} />;
}

function GenerationSession(props: Props) {
  const t = useT();
  const [kind, setKind] = useState<Kind | 'orders'>();
  const catalog = useWorkspaceQuery<StudioAudioCatalog>(props.scope, 'audio_catalog', undefined, !kind);
  const history = useWorkspaceQuery<{ orders: AudioOrder[] }>(props.scope, 'audio_orders');
  const directory = catalog.ready && !catalog.error ? catalog.data : undefined;
  const models = directory?.models ?? [];
  return <>
    {(['music', 'speech'] as const).map(key => models.some(m => m.kind === key) && <button key={key} type="button" className="ui-btn ui-btn--sm"
      onClick={() => setKind(key)}>{t(key === 'music' ? '生成配乐' : '生成旁白')}</button>)}
    {!!history.data?.orders.length && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setKind('orders')}>{t('音频任务')}</button>}
    <ModalOverlay isOpen={!!kind} onClose={() => setKind(undefined)} ariaLabel={t(kind === 'music' ? '生成配乐' : kind === 'speech' ? '生成旁白' : '音频任务')}
      zIndex={400} className="studio-editor max-h-[85vh] w-[min(440px,92vw)] space-y-3 overflow-y-auto p-5 text-sm">
      <header className="flex items-center justify-between"><h2>{t(kind === 'music' ? '生成配乐' : kind === 'speech' ? '生成旁白' : '音频任务')}</h2>
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setKind(undefined)}>{t('关闭')}</button></header>
      {kind === 'orders' ? <><AudioOrderList {...props} orders={history.data?.orders ?? []} onChange={() => { history.refresh(); props.onChange(); }} />
        {history.error && <p role="alert">{t(history.error)}</p>}
        {!history.error && !history.data?.orders.length && <p role="status">{t('正在读取音频任务…')}</p>}</> : kind && <AudioForm key={kind} {...props} kind={kind}
        onSubmitted={() => { history.refresh(); props.onChange(); setKind('orders'); }} />}
    </ModalOverlay>
  </>;
}

function AudioForm({ scope, timeline, artifacts, kind, onSubmitted }: Props & { kind: Kind; onSubmitted: () => void }) {
  const t = useT();
  const catalog = useWorkspaceQuery<StudioAudioCatalog>(scope, 'audio_catalog');
  const directory = catalog.ready && !catalog.error ? catalog.data : undefined;
  const models = directory?.models.filter(model => model.kind === kind) ?? [];
  const [modelId, setModelId] = useState('');
  const [voice, setVoice] = useState('');
  const [unitId, setUnitId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [seconds, setSeconds] = useState(String(Math.max(1, Math.min(3600, Math.ceil(timeline?.duration ?? 30)))));
  const [enable, setEnable] = useState(false);
  const lastPreview = useRef<{ payload: string; key: string } | null>(null);
  const [review, setReview] = useState<AudioOrder>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const units = useWorkspaceQuery<{ script: string; units: { id: string; text: string }[]; post_production: boolean }>(scope, 'audio_narration_units', undefined, kind === 'speech');
  const unit = units.data?.units.find(u => u.id === unitId) ?? units.data?.units[0];
  const requestedModel = modelId || directory?.preferred_models?.[kind];
  const model = requestedModel ? models.find(m => m.id === requestedModel) : models.find(m => m.default) ?? models[0];
  const selectedVoice = model?.voices?.includes(voice) ? voice : model?.voices?.[0];
  const enabled = model && (kind === 'music' ? prompt.trim() && Number.isInteger(+seconds) && +seconds > 0 && +seconds <= 3600 : unit && (!units.data?.post_production || enable));
  const preview = async () => {
    if (!model || !enabled || busy) return;
    setBusy(true); setError('');
    try {
      const data = {
        kind, model: model.id,
        ...(kind === 'music' ? { prompt: prompt.trim(), duration: +seconds, instrumental: true, timeline_id: timeline?.id, revision: timeline?.revision }
          : { script: units.data?.script, unit_id: unit?.id, voice: selectedVoice, enable_narration: enable }),
      };
      const payload = JSON.stringify(data);
      if (lastPreview.current?.payload !== payload) lastPreview.current = { payload, key: crypto.randomUUID().replaceAll('-', '') };
      const result = await studioWorkspace<AudioOrder>(scope, 'audio_preview', { data: { ...data, request_id: lastPreview.current.key } });
      setReview(result);
    } catch (reason) { setError(workspaceError(reason)); } finally { setBusy(false); }
  };
  if (review) return <StudioAudioOrderCard scope={scope} order={review} artifacts={artifacts} timeline={timeline} onChange={onSubmitted} />;
  return <form className="space-y-3" onSubmit={event => { event.preventDefault(); void preview(); }}>
    <div>{t('模型')}<Select aria-label={t('模型')} className="w-full" value={model?.id ?? ''} onChange={setModelId}
      options={models.map(m => ({ value: m.id, label: m.display_name + ' · ¥' + m.unit_price + t(m.kind === 'music' ? ' / 次' : ' / 秒') }))} /></div>
    {!directory && <p role="status">{catalog.error ? t(catalog.error) : t(catalog.ready ? '正在读取…' : '暂无可用模型')}</p>}
    {directory && requestedModel && !model && <p role="status">{t('原模型或档位已下架，请重新选择。')}</p>}
    {kind === 'music' ? <>
      <label className="block">{t('配乐要求')}<textarea className="ui-input w-full" rows={3} maxLength={4000} required value={prompt}
        placeholder={t('例如：温暖轻快的器乐，适合猫粮广告')} onChange={e => setPrompt(e.target.value)} /></label>
      <label className="block">{t('目标时长（秒）')}<input className="ui-input w-full" type="number" min={1} max={3600} step={1} required value={seconds} onChange={e => setSeconds(e.target.value)} /></label>
    </> : <>
      {units.error && <p role="alert">{t(units.error)}</p>}
      {unit ? <><div>{t('旁白段落')}<Select aria-label={t('旁白段落')} className="w-full" value={unit.id} onChange={setUnitId}
        options={(units.data?.units ?? []).map(u => ({ value: u.id, label: u.id + ' · ' + u.text }))} /></div>
        <p className="whitespace-pre-wrap">{unit.text}</p></> : <p>{t(units.data ? '本集没有待朗读的旁白文案。' : '正在读取旁白文案…')}</p>}
      {!!model?.voices?.length && <div>{t('音色')}<Select aria-label={t('音色')} className="w-full"
        value={selectedVoice ?? ''} onChange={setVoice} options={model.voices.map(v => ({ value: v, label: v }))} /></div>}
      {units.data?.post_production && <label className="flex items-start gap-2"><input type="checkbox" checked={enable} onChange={e => setEnable(e.target.checked)} />
        {t('将项目从后期配音切换为 AI 配音，本次只生成所选段落。')}</label>}
    </>}
    {error && <p role="alert">{t(error)}</p>}
    <button type="submit" className="ui-btn ui-btn--primary" disabled={!enabled || busy}>{t('查看本次费用')}</button>
  </form>;
}
