import { useState } from 'react';
import StudioAudioBatchCard, { type StudioAudioBatch } from './StudioAudioBatchCard';
import { useT } from '../../i18n';
import { pollStudioExecutions } from '../../services/studioExecutionService';
import { studioWorkspace, workspaceError, type StudioScope } from '../../services/studioWorkspaceService';
import type { StudioArtifact } from '../../types/studio';
import { useWorkspaceQuery } from './useWorkspaceQuery';

export interface AudioOrder {
  id: string;
  kind: 'music' | 'speech';
  model: string;
  display_name?: string;
  enable_narration?: boolean;
  episode?: number;
  status: 'preview' | 'awaiting_confirmation' | 'pending' | 'completed' | 'failed';
  prompt?: string;
  unit_id?: string;
  voice?: string;
  duration?: number;
  estimated_seconds?: number;
  unit_price: string;
  estimated_cost: string;
  actual_cost?: string;
  results: { index: number; file: string; name?: string; duration: number; selected?: boolean }[];
  timeline_id?: string;
  revision?: number;
  session_id?: string;
  error?: string;
  needs_manual_review?: boolean;
  placed?: unknown;
  placement_review_required?: boolean;
  placement_error?: string;
}

interface Props {
  scope: StudioScope;
  artifacts: StudioArtifact[];
  session?: string;
  timeline?: { id: string; revision: number; duration: number };
  readOnly?: boolean;
  onChange?: () => void;
}
export function StudioAudioOrderCard({ order, scope, artifacts, timeline, readOnly, onChange }: Props & { order: AudioOrder }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loop, setLoop] = useState(false);
  const [volume, setVolume] = useState(25);
  const current = useWorkspaceQuery<{ revision: number; duration: number }>(scope, 'timeline_read', order.timeline_id,
    !!order.timeline_id && timeline?.id !== order.timeline_id && order.kind === 'music' && order.status === 'completed' && !order.placed);
  const targetId = order.timeline_id ?? timeline?.id;
  const target = timeline?.id === targetId ? timeline : current.data;
  const changed = !!target && order.revision != null && target.revision !== order.revision;
  const awaiting = order.status === 'preview';
  const canPlace = !readOnly && order.status === 'completed' && order.kind === 'music' && !!target && !order.placed;
  const act = async (action: 'audio_confirm' | 'audio_place', data: Record<string, unknown> = {}) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await studioWorkspace(scope, action, { id: order.id, data: { ...data, origin_session: order.session_id } });
      onChange?.();
      void pollStudioExecutions();
    } catch (reason) { setError(workspaceError(reason)); } finally { setBusy(false); }
  };
  return <section className="min-w-0 space-y-2 rounded-lg border border-canvas-border p-3 text-xs" aria-label={t(order.kind === 'music' ? '配乐任务' : '旁白任务')}>
    <header className="flex flex-wrap items-baseline justify-between gap-2">
      <strong>{t(order.kind === 'music' ? '背景配乐' : '镜头旁白')} {order.unit_id}</strong>
      <span>{t(order.needs_manual_review ? '平台正在核查交付' : ({ preview: '待确认', awaiting_confirmation: '正在核对原单', pending: '生成中', completed: '已生成', failed: '失败' })[order.status])}</span>
    </header>
    <p className="break-words">{order.display_name ?? order.model}{order.voice && ' · ' + order.voice}</p>
    {order.prompt && <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words">{order.prompt}</p>}
    {awaiting && <>
      <p>{order.duration ? t('目标 {n} 秒', { n: order.duration }) + ' · ' : ''}{order.kind === 'music'
        ? t('¥{price} / 次', { price: order.unit_price })
        : t('约 {seconds} 秒 × ¥{price} / 秒，按实际音频时长结算', { seconds: order.estimated_seconds ?? '—', price: order.unit_price })}</p>
      {!readOnly && <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy} onClick={() => void act('audio_confirm')}>
        {t(order.kind === 'speech' && order.enable_narration ? '启用 AI 配音并生成 · 预计 ¥{price}' : '确认生成 · 预计 ¥{price}', { price: order.estimated_cost })}</button>}
    </>}
    {order.actual_cost != null && <p>{t('实付 ¥{price}', { price: order.actual_cost })}</p>}
    {(order.status === 'failed' || (order.status === 'awaiting_confirmation' && order.error)) && <p role="status">{t(order.error || '生成失败，请核对原单。')}</p>}
    {order.placed ? <p>{t('已加入时间线')}</p> : null}
    {order.kind === 'music' && order.status === 'completed' && !order.placed && !targetId &&
      <p>{t('在剪辑中选一条时间线，即可放入试听选中的配乐。')}</p>}
    {canPlace && changed && <p role="status">{t('时间线已更新。试听后可确认加入当前版本。')}</p>}
    {canPlace && <label className="flex items-center gap-2">{t('配乐音量')}
      <input type="range" min={0} max={100} value={volume} onChange={e => setVolume(+e.target.value)} /><output>{volume}%</output></label>}
    {canPlace && (order.results ?? []).some(r => r.duration < (target?.duration ?? 0)) &&
      <label className="flex items-center gap-2"><input type="checkbox" checked={loop} onChange={e => setLoop(e.target.checked)} />{t('短曲循环至片尾')}</label>}
    {(order.results ?? []).map(result => {
      const source = artifacts.find(a => a.kind === 'audio' && a.imported && a.name === result.file)?.url;
      return <div key={result.index} className="min-w-0 space-y-1">
        <p>{result.name || t('音频 {n}', { n: result.index + 1 })} · {t('{n} 秒', { n: result.duration })}</p>
        {source ? <audio controls preload="none" className="h-9 w-full min-w-0" aria-label={t('试听 {n}', { n: result.index + 1 })} src={source} /> :
          <small>{t('正在读取本地音频')}</small>}
        {order.kind === 'speech' && result.selected === false && <p>{t('原旁白已变化，新音频已保存在版本记录中。')}</p>}
        {canPlace && <button type="button" className="ui-btn ui-btn--sm" disabled={busy}
          onClick={() => void act('audio_place', { index: result.index, loop, volume: volume / 100, timeline_id: targetId, revision: target?.revision })}>
          {t(changed ? '确认加入当前时间线' : '用这首配乐')}</button>}
      </div>;
    })}
    {error && <p role="alert">{t(error)}</p>}
  </section>;
}

export function StudioAudioOrders(props: Props) {
  const t = useT();
  const query = useWorkspaceQuery<{ orders: AudioOrder[]; batches?: StudioAudioBatch[] }>(props.scope, 'audio_orders', props.session);
  const session = props.session;
  const refresh = () => { query.refresh(); props.onChange?.(); };
  return <>
    {session && query.data?.batches?.map(batch => <StudioAudioBatchCard key={batch.id} batch={batch}
      scope={props.scope} session={session} artifacts={props.artifacts} readOnly={props.readOnly} refresh={refresh} />)}
    <AudioOrderList {...props} orders={query.data?.orders ?? []} onChange={refresh} />
    {query.error && <p role="alert" className="text-xs">{t(query.error)}</p>}
  </>;
}

export function AudioOrderList({ orders, ...props }: Props & { orders: AudioOrder[] }) {
  if (!orders.length) return null;
  return <div className="min-w-0 space-y-2">{orders.map(order => <StudioAudioOrderCard key={order.id} {...props} order={order} />)}</div>;
}
