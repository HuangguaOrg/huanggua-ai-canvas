import { useRef, useState } from 'react';
import { useT } from '../../i18n';
import { studioWorkspace, workspaceError, type StudioScope } from '../../services/studioWorkspaceService';
import type { StudioArtifact } from '../../types/studio';
import type { AudioOrder } from './StudioAudioOrders';

export interface StudioAudioBatch {
  id: string;
  session_id: string;
  origin_entry_id?: string;
  status: 'preview' | 'pending' | 'completed' | 'partial' | 'failed' | 'cancelled';
  estimated_cost: string;
  currency: 'CNY';
  orders: AudioOrder[];
  error?: string;
}

const batchStatus = {
  preview: '待确认', pending: '制作中', completed: '生成完成', partial: '部分完成', failed: '失败', cancelled: '已取消',
} as const;

export default function StudioAudioBatchCard({ batch, scope, session, artifacts, readOnly, refresh }: {
  batch: StudioAudioBatch; scope: StudioScope; session: string; artifacts: StudioArtifact[];
  readOnly?: boolean; refresh: () => void;
}) {
  const t = useT();
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState<StudioAudioBatch>();
  const [error, setError] = useState('');
  const current = batch.status === 'preview' && confirmed ? confirmed : batch;
  const speech = current.orders.filter(order => order.kind === 'speech').length;
  const music = current.orders.length - speech;
  const done = current.orders.filter(order => order.status === 'completed').length;

  async function decide(action: 'audio_batch_confirm' | 'audio_batch_decline') {
    if (sending.current || readOnly || current.status !== 'preview' || current.session_id !== session) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const receipt = await studioWorkspace<StudioAudioBatch>(scope, action, {
        id: current.id, data: { origin_session: session },
      });
      setConfirmed(receipt);
    } catch (reason) {
      setError(workspaceError(reason));
    } finally {
      sending.current = false;
      setBusy(false);
      refresh();
    }
  }

  return <section className="min-w-0 space-y-2 rounded-lg border border-canvas-border p-3 text-xs" aria-label={t('配音与配乐')}>
    <header className="flex flex-wrap items-baseline justify-between gap-2">
      <strong>{t('配音与配乐')}</strong>
      <span role="status">{t(batchStatus[current.status])}{current.status === 'pending' && ` · ${done}/${current.orders.length}`}</span>
    </header>
    <p>{t('{speech} 段旁白 · {music} 首配乐', { speech, music })}</p>
    <details>
      <summary className="cursor-pointer">{t('模型与费用明细')}</summary>
      <ul className="mt-2 space-y-2">
        {current.orders.map(order => <li key={order.id} className="min-w-0 break-words">
          <p>{order.episode && t('第 {number} 集', { number: order.episode })} {order.unit_id || t(order.kind === 'music' ? '背景配乐' : '镜头旁白')}
            {' · '}{order.display_name || order.model}{order.voice && ' · ' + order.voice}</p>
          <p className="text-canvas-text-muted">{order.unit_price && `¥${order.unit_price}`}{t(order.kind === 'music' ? ' / 次' : ' / 秒')}
            {order.estimated_seconds != null && order.kind === 'speech' && ' · ' + t('{n} 秒', { n: order.estimated_seconds })}
            {' · '}{order.actual_cost != null ? t('实付 ¥{price}', { price: order.actual_cost }) : t('预计 ¥{price}', { price: order.estimated_cost })}</p>
          {order.prompt && <p className="max-h-24 overflow-y-auto whitespace-pre-wrap">{order.prompt}</p>}
          {order.error && <p role="status">{t(order.error)}</p>}
          {order.placement_review_required && <p role="status">{t(order.placement_error || '时间线已更新。试听后可确认加入当前版本。')}</p>}
          {order.kind === 'speech' && order.results?.some(result => result.selected === false) &&
            <p>{t('原旁白已变化，新音频已保存在版本记录中。')}</p>}
          {order.placed ? <p>{t('已加入时间线')}</p> : null}
          {order.results?.map(result => {
            const asset = artifacts.find(a => a.kind === 'audio' && a.imported && a.name === result.file);
            return asset?.url && <audio key={result.index} aria-label={t('试听 {n}', { n: result.index + 1 })}
              controls preload="none" className="h-9 w-full min-w-0" src={asset.url} />;
          })}
        </li>)}
      </ul>
    </details>
    <p>{t('整批预计 ¥{price}', { price: current.estimated_cost })}{speech > 0 && ' · ' + t('旁白按实际时长结算')}</p>
    {current.orders.some(order => order.enable_narration) && current.status === 'preview' && <p>{t('确认后为项目启用 AI 配音。')}</p>}
    {current.status === 'preview' && !readOnly && <div className="flex flex-wrap gap-2">
      <button className="ui-btn ui-btn--primary ui-btn--sm" type="button" disabled={busy}
        onClick={() => void decide('audio_batch_confirm')}>{t('确认整批生成')}</button>
      <button className="ui-btn ui-btn--ghost ui-btn--sm" type="button" disabled={busy}
        onClick={() => void decide('audio_batch_decline')}>{t('暂不生成')}</button>
    </div>}
    {(error || current.error) && <p role="alert">{t(error || current.error || '')}</p>}
  </section>;
}
