import { useRef, useState } from 'react';
import { pollStudioExecutions } from '../../services/studioExecutionService';
import { studioWorkspace, workspaceError, type StudioScope } from '../../services/studioWorkspaceService';
import type { StudioArtifact, StudioBatchShot, StudioVideoBatch } from '../../types/studio';
import { StudioChatMedia } from './StudioChatMedia';
import { productionStatusLabel } from './studioChatFormatter';
import StudioVideoSchedule from './StudioVideoSchedule';
import StudioVersions from './StudioVersions';
import { Feedback } from './StudioProductionSetup';

export type StudioBatchNavigation = (action: 'shots' | 'delivery', shot?: string) => void;

const checkLabels: Record<string, string> = {
  checking: '正在检查本地文件', ok: '文件检查完成', black: '发现黑屏疑点，建议回看',
  freeze: '发现卡帧疑点，建议回看', black_and_freeze: '发现黑屏与卡帧疑点，建议回看', unavailable: '本地检查未能完成，请手动预览。',
};
const fundingLabels: Record<string, string> = {
  insufficient_user_quota: '余额不足，尚未生成', insufficient_subscription_quota: '套餐可用额度不足',
  insufficient_token_quota: '视频凭据可用额度不足', original_credential_unavailable: '原视频凭据不可用',
};

function shotLabel(shot: StudioBatchShot, available: boolean): string {
  if (shot.waitReason === 'local_save_pending') return '已生成，待恢复到分镜';
  if (shot.code && ['failed', 'blocked'].includes(shot.status) && fundingLabels[shot.code]) return fundingLabels[shot.code];
  if (shot.status === 'recover') return '原视频待取回';
  if (shot.status === 'reconcile') return '正在核对原任务';
  if (['reuse', 'skipped'].includes(shot.status)) return available ? '已复用成片' : '待核对原成片';
  if (shot.status === 'succeeded') return available ? '已完成' : '已生成，原版本待取回';
  if (shot.status === 'blocked') return '待处理';
  return productionStatusLabel({ task_id: shot.taskId ?? '', task_type: 'video', resource_id: shot.id,
    status: shot.status, wait_reason: shot.waitReason, queue_position: shot.queuePosition });
}

export default function StudioVideoBatchCard({ batch, artifacts, scope, reference, onNavigate, readOnly = false }: {
  batch: StudioVideoBatch; artifacts: Map<string, StudioArtifact>; scope: StudioScope; reference: boolean;
  onNavigate: StudioBatchNavigation; readOnly?: boolean;
}) {
  const [retry, setRetry] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [notice, setNotice] = useState<unknown>();
  const lock = useRef(false);
  const files = batch.shots.map(shot => shot.artifactId ? artifacts.get(shot.artifactId) : undefined);
  const playable = (asset: StudioArtifact | undefined) => !!(asset?.kind === 'video' && asset.imported && asset.url && !asset.importError);
  const imported = files.filter(playable).length;
  const done = batch.shots.filter((s, i) => playable(files[i]) && ['ok', 'black', 'freeze', 'black_and_freeze'].includes(s.check ?? '')).length;
  const warning = batch.shots.find(s => ['black', 'freeze', 'black_and_freeze'].includes(s.check ?? ''));
  const failed = batch.shots.filter(s => ['failed', 'blocked', 'cancelled'].includes(s.status));
  const insufficient = batch.shots.filter(s => ['failed', 'blocked'].includes(s.status) && s.code === 'insufficient_user_quota').map(s => s.id);
  const missingLocal = batch.shots.some((s, i) => ['succeeded','skipped','reuse'].includes(s.status) && files[i] && !playable(files[i]));
  const final = batch.shots.length > 0 && (done === batch.shots.length || batch.shots.every(s =>
    ['succeeded', 'failed', 'blocked', 'cancelled', 'reuse', 'skipped'].includes(s.status)));
  const pendingSave = batch.shots.some(s => s.waitReason === 'local_save_pending');
  const allPlayable = done === batch.shots.length && done > 0 && !pendingSave;
  const checking = imported > done && batch.shots.some(s => s.check === 'checking');
  const incompleteCheck = imported > done && !checking;
  const changed = insufficient.length > 0;
  const hidden = batch.shots.length > 4 && !expanded;
  const visible = batch.shots.map((s, index) => ({ shot: s, index })).filter(({ shot, index }) =>
    !hidden || index < 2 || ['blocked','failed','recover'].includes(shot.status) || shot.check === 'unavailable');
  const refresh = async (target?: { task_id: string } | { artifact_id: string }) => {
    if (lock.current || readOnly) return;
    lock.current = true; setFetching(true); setNotice(undefined);
    try {
      if (target) {
        const recover = 'task_id' in target;
        const result = await studioWorkspace<{ rejected?: boolean; diagnostic?: unknown }>(scope,
          recover ? 'video_batch_recover' : 'video_batch_recheck', { data: { request_id: batch.requestId, ...target } });
        setNotice(result.rejected ? result.diagnostic ?? '原记录已变化，请刷新制作任务。'
          : recover ? '已请求取回原视频。' : '已请求重新检查本地视频。');
        await pollStudioExecutions();
      } else {
        await pollStudioExecutions({ retryImports: true });
      }
    } catch (error) { setNotice(workspaceError(error)); }
    finally { lock.current = false; setFetching(false); }
  };
  return <section data-studio-batch={batch.requestId} className="w-full min-w-0 max-w-lg space-y-2 rounded-lg border border-canvas-border bg-canvas-card p-3 text-xs" aria-label="分镜生成结果">
    <p className="font-medium" role="status">{allPlayable ? `${done} 个镜头已取回，${warning ? '请先回看 ' + warning.id + '。' : '可以预览。'}`
      : pendingSave ? '成片已保存在历史版本中，部分视频待恢复到分镜。'
      : checking ? `已取回 ${imported}/${batch.shots.length} 镜，正在检查本地视频。`
      : incompleteCheck ? `已取回 ${imported}/${batch.shots.length} 镜，请手动检查未核验的视频。`
      : final && failed.length ? `本批已结束，${done} 个镜头可预览，${failed.length} 个待处理。`
      : `本批进度 · ${done}/${batch.shots.length} 可预览`}</p>
    {changed && <p className="text-[var(--warning-text)]" role="status">可用余额不足，{insufficient.join('、')} 尚未生成。</p>}
    <ul className={imported ? "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(8rem,100%),1fr))] gap-2" : "space-y-2"}>{visible.map(({ shot, index }) => {
      const file = files[index];
      const { taskId, artifactId } = shot;
      return <li key={shot.taskId ?? shot.id} className="min-w-0 space-y-1">
        <div className="flex flex-wrap justify-between gap-x-2"><button type="button" className="rounded font-medium underline-offset-2 hover:underline focus-visible:underline" onClick={() => onNavigate('shots', shot.id)}>{shot.id}</button><span>{shotLabel(shot, playable(file))}</span></div>
        {shot.check && checkLabels[shot.check] && <p className="text-canvas-text-secondary">{checkLabels[shot.check]}</p>}
        {!fundingLabels[shot.code ?? ''] && (shot.reason || shot.status === 'failed') && <p className="break-words">{shot.reason || '本次失败没有可核对的原因，请查看原任务。'}</p>}
        {playable(file) && file?.url && <StudioChatMedia key={file.id} media={{ kind: 'video', url: file.url, label: shot.id }} />}
        {!readOnly && shot.waitReason === 'local_save_pending' && shot.restoreCategory && shot.version &&
          <StudioVersions scope={scope} category={shot.restoreCategory} name={shot.id} restoreVersion={shot.version} artifacts={[...artifacts.values()]} />}
        {!readOnly && shot.status === 'recover' && taskId && <button className="ui-btn ui-btn--sm" disabled={fetching}
          onClick={() => void refresh({ task_id: taskId })}>取回原视频</button>}
        {!readOnly && shot.check === 'unavailable' && artifactId && <button className="ui-btn ui-btn--sm" disabled={fetching}
          onClick={() => void refresh({ artifact_id: artifactId })}>重试本地检查</button>}
      </li>;
    })}</ul>
    {notice != null && <div role="status"><Feedback value={notice} /></div>}
    {batch.shots.length > 4 && <button className="ui-btn ui-btn--sm" onClick={() => setExpanded(v => !v)}>{expanded ? '收起镜头' : `查看全部 ${batch.shots.length} 镜`}</button>}
    {!readOnly && missingLocal && <button className="ui-btn ui-btn--sm" disabled={fetching} onClick={() => void refresh()}>重试导入本地视频</button>}
    {!readOnly && changed && (retry ? <StudioVideoSchedule key={insufficient.join('|')} scope={scope} ids={insufficient} label="继续未生成镜头" />
      : <button className="ui-btn ui-btn--sm" onClick={() => setRetry(true)}>继续未生成镜头</button>)}
    {(done > 0 || failed.length > 0) && <div className="flex flex-wrap gap-2">
      <button className="ui-btn ui-btn--sm" onClick={() => onNavigate('shots', failed[0]?.id ?? batch.shots[0]?.id)}>{reference ? '查看视频单元' : '查看分镜'}</button>
      {allPlayable && <button className="ui-btn ui-btn--sm" onClick={() => onNavigate('delivery')}>打开剪辑</button>}
    </div>}
  </section>;
}
