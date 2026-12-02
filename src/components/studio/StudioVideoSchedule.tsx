import { useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { taskModel } from '../../services/studioTaskModels';
import StudioVideoEstimate from './StudioVideoEstimate';
import StudioVideoTaskProgress from './StudioVideoTaskProgress';
import { productionStatusLabel } from './studioChatFormatter';
import type { StudioVideoIntent } from '../../types/studio';
import { studioWorkspace, workspaceError } from '../../services/studioWorkspaceService';
import { pollStudioExecutions } from '../../services/studioExecutionService';
import ModalOverlay from '../shared/ModalOverlay';
import { Feedback } from './StudioProductionSetup';
import StudioStagingNotice from './StudioStagingNotice';
import { studioBudgetUnits, type StudioBudgetDisplay } from './studioVideoBudget';

import { actionLabels, problemLabels, type StudioScheduleProps, type VideoSchedulePreview, type VideoScheduleTarget, type UnitQuote } from './studioVideoScheduleModel';
type VideoIntent = StudioVideoIntent;
export default function StudioVideoSchedule(props: StudioScheduleProps) {
  const execution = useAppStore(s => s.studioExecutions[`${props.scope.projectId}/${props.scope.episodeId}`]);
  const epoch = useAppStore(s => s.studioEpoch);
  const videoSettings = useAppStore(s => {
    const project = s.studioDraft.projects.find(p => p.id === props.scope.projectId);
    const episode = project?.episodes.find(e => e.id === props.scope.episodeId);
    if (!project || !episode) return '';
    const model = taskModel(episode, 'video', s.studioVideoModelsByMode[project.generationMode ?? 'storyboard'] ?? [], s.studioModelDirectory.video);
    return JSON.stringify([model, episode.nativeVideoResolution || (model && s.studioVideoSpecs[model]?.default_resolution),
      project.aspectRatio, project.customResolution]);
  });
  const current = execution?.pendingVideo;
  const matches = current?.billing_mode === 'estimate_only' && current.sessionId === execution?.sessionId
    && Boolean(current.force) === Boolean(props.force) && (props.ids && current.ids
      ? props.ids.length === current.ids.length && props.ids.every(id => current.ids!.includes(id))
      : props.ids === current.ids);
  const pending = props.pending ?? (matches ? current : undefined);
  if (pending?.billing_mode === 'estimate_only' && pending.sessionId && pending.sessionId !== execution?.sessionId) {
    return <p role="status" className="text-xs">请回到发起这批镜头的对话核对。</p>;
  }
  const ids = pending ? pending.ids : props.ids;
  const videos = (execution?.tasks ?? []).filter(task => (task.task_type === 'video' || task.task_type === 'reference_video')
    && (!ids || ids.includes(task.resource_id)));
  const active = videos.filter(task => task.status === 'queued' || task.status === 'running');
  const activeIds = new Set(active.map(task => task.resource_id));
  if (!pending?.resumeConfirmed && pending?.kind !== 'budget_amendment' && active.length
    && (!ids || ids.every(id => activeIds.has(id)))) {
    return <StudioVideoTaskProgress rows={active.map(task => ({ id: task.resource_id, label: productionStatusLabel(task) }))} />;
  }
  const key = JSON.stringify([epoch, props.scope.projectId, props.scope.episodeId, execution?.sessionId, videoSettings,
    pending?.request_id, ids, Boolean(pending ? pending.force : props.force),
    videos.map(task => [task.task_id, activeIds.has(task.resource_id) ? 'active' : task.status])]);
  if (execution?.videoEstimateOnly && (!pending || pending.billing_mode === 'estimate_only') && !pending?.resumeConfirmed) {
    return <StudioVideoEstimate key={key} {...props} pending={pending} sessionId={execution.sessionId ?? null} />;
  }
  return <LegacyStudioVideoSchedule key={key} {...props} pending={pending} sessionId={execution?.sessionId ?? null} />;
}

const amountFormat = new Intl.NumberFormat('zh-CN', { useGrouping: false, maximumFractionDigits: 8 });

function quotaAmount(units: number, display?: StudioBudgetDisplay | null) {
  return display?.symbol ? (units / display.quota_per_usd) * Number(display.amount_per_usd) : units;
}

function displayAmount(value: number, symbol?: string) {
  const amount = amountFormat.format(value);
  return symbol ? `${symbol}${amount}` : `${amount} 额度单位`;
}

function displayEstimate(estimate: UnitQuote['estimated_cost'], display?: StudioBudgetDisplay | null) {
  if (typeof estimate?.amount !== 'number' || !estimate.currency) return undefined;
  if (estimate.currency === 'USD') {
    return display ? displayAmount(estimate.amount * Number(display.amount_per_usd), display.symbol) : undefined;
  }
  if (estimate.currency === 'CNY') return displayAmount(estimate.amount, '￥');
  return `${amountFormat.format(estimate.amount)} ${estimate.currency}`;
}

function LegacyStudioVideoSchedule({ scope, label, ids, force = false, pending, disabled, onPlan, onDone, sessionId }: StudioScheduleProps & { sessionId: string | null }) {
  const [review, setReview] = useState<VideoSchedulePreview>();
  const [intent, setIntent] = useState<VideoIntent>();
  const [cap, setCap] = useState('');
  const [actual, setActual] = useState<string[]>([]);
  const [notice, setNotice] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const lock = useRef(false);
  const planningKey = useRef<string | undefined>(undefined);
  const start = () => { if (lock.current) return false; lock.current = true; setBusy(true); setNotice(undefined); return true; };
  const finish = () => { lock.current = false; setBusy(false); };
  const request = async (next: VideoIntent = pending ?? { request_id: crypto.randomUUID(), ids, force }, retainBudget = false) => {
    if (!start()) return;
    try {
      if (next.resumeConfirmed) {
        const result = await studioWorkspace<VideoSchedulePreview>(scope, 'video_schedule_commit', { data: {request_id: next.request_id,
          ...(next.billing_mode === 'estimate_only' ? {expectedSessionId: next.sessionId ?? sessionId} : {})} });
        setNotice(result.rejected ? result.diagnostic : '已核对原批次，请查看制作进度。');
        await pollStudioExecutions(); onDone?.(); return;
      }
      const result = await studioWorkspace<VideoSchedulePreview>(scope, 'video_schedule_preview', { data: { ...next } });
      if (result.rejected || !Array.isArray(result.targets)) { setNotice(result.diagnostic ?? '无法读取镜头，请重新检查。'); return; }
      planningKey.current = undefined;
      const selected = next.kind === 'budget_amendment' && result.expected_revision ? {
        ...next, expected_revision: result.expected_revision, max_total_units: result.max_total_units ?? next.max_total_units,
        actual_cost_shots: result.actual_cost_shots ?? next.actual_cost_shots,
      } : next;
      setNeedsRefresh(false); setIntent(selected); setReview(result);
      const display = result.budget_display;
      const previousDisplay = review?.budget_display;
      const keep = retainBudget && review?.reviewedAccount === result.reviewedAccount
        && previousDisplay?.quota_per_usd === display?.quota_per_usd
        && previousDisplay?.symbol === display?.symbol
        && previousDisplay?.amount_per_usd === display?.amount_per_usd;
      const originalActual = selected.actual_cost_shots ?? [];
      const checked = keep ? actual.filter(id => result.targets.some(t =>
        t.unit_id === id && ['ready', 'waiting_dependency'].includes(t.status))) : [];
      setActual([...new Set([...originalActual, ...checked])]);
      if (!keep) {
        const estimate = result.video_quote?.estimated_total?.USD;
        setCap(selected.kind === 'budget_amendment' && typeof selected.max_total_units === 'number'
          ? amountFormat.format(quotaAmount(selected.max_total_units, display))
          : !result.video_quote?.unpriced_count && display && typeof estimate === 'number' && estimate > 0
            ? amountFormat.format(estimate * Number(display.amount_per_usd)) : '');
      }
    } catch (e) { setNotice(workspaceError(e)); } finally { finish(); }
  };
  const plan = async () => {
    if (!intent || !start()) return;
    try {
      planningKey.current ??= crypto.randomUUID();
      const result = await studioWorkspace<{status: string; error?: string}>(scope, 'video_schedule_plan',
        { data: { ...intent, planRequestId: planningKey.current } });
      if (result.status !== 'accepted') {
        setNotice(workspaceError(result.error ?? 'studio_session_busy'));
        return;
      }
      setReview(undefined); setNotice('已交给本集 Agent。计划保存后，在对话中核对本批费用。'); onPlan?.();
      await pollStudioExecutions();
    } catch (e) { setNotice(workspaceError(e)); } finally { finish(); }
  };
  const amend = intent?.kind === 'budget_amendment';
  const requiresBudget = (t: VideoScheduleTarget) => ['ready', 'waiting_dependency'].includes(t.status);
  const eligible = (review?.targets ?? []).filter(requiresBudget);
  const display = review?.budget_display;
  const monetaryDisplay = display?.symbol ? display : null;
  const originalUnits = amend ? intent.max_total_units : undefined;
  // The display may round fractional currency. An unchanged cap retains the exact prior approval.
  const units = originalUnits !== undefined && cap === amountFormat.format(quotaAmount(originalUnits, display))
    ? originalUnits : studioBudgetUnits(cap, monetaryDisplay?.quota_per_usd, monetaryDisplay?.amount_per_usd);
  const showQuota = (value: number) => displayAmount(quotaAmount(value, display), display?.symbol);
  const actionable = !!eligible.length || !!review?.targets.some(t => ['active', 'recover'].includes(t.status));
  const validBudget = !eligible.length || (units !== null && units > 0 && (!amend
    || units > (intent.max_total_units ?? 0) || (units === intent.max_total_units && actual.some(id => !intent.actual_cost_shots?.includes(id)))));
  const submit = async () => {
    if (!review || !intent || !actionable || !validBudget || !start()) return;
    try {
      const result = await studioWorkspace<VideoSchedulePreview>(scope, 'video_schedule_commit', {data: {
        ...intent, plan_revision: review.plan_revision, review_token: review.review_token, confirmed_request_durations: review.video_quote?.confirmed_request_durations ?? {},
        reviewedModel: review.reviewedModel, reviewedAccount: review.reviewedAccount, reviewedResolution: review.reviewedResolution, reviewedBudgetDisplay: display,
        ...(eligible.length ? { max_total_units: units ?? 0, actual_cost_shots: actual } : {}),
        ...(!eligible.length && !amend ? { recover_only: true } : {}),
      }});
      if (result.rejected) { setNeedsRefresh(true); setNotice(result.diagnostic ?? '条件已变更，请重新预检。'); return; }
      setReview(undefined);
      const count = Object.keys((result as VideoSchedulePreview & {task_ids_by_unit?: Record<string, string>}).task_ids_by_unit ?? {}).length;
      setNotice(amend ? '原批次的费用授权已更新，排队镜头将重新核价。' : count ? `已跟进 ${count} 个镜头，可在制作进度中查看。` : '已核对原批次，请查看制作进度。');
      await pollStudioExecutions(); onDone?.();
    } catch (e) {
      if (e === 'studio_video_budget_units_changed') setNeedsRefresh(true);
      setNotice(workspaceError(e));
    } finally { finish(); }
  };
  return <>
    <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={disabled || busy} onClick={() => void request()}>{busy ? '正在核对…' : label}</button>
    {!review && notice != null && <div role="status" className="w-full text-xs"><Feedback value={notice} /></div>}
    <ModalOverlay isOpen={!!review} onClose={() => !busy && setReview(undefined)} ariaLabel="核对分镜与费用"
      zIndex={470} className="studio-editor ui-scroll max-h-[85vh] w-[min(620px,92vw)] space-y-4 overflow-x-hidden overflow-y-auto break-words p-4">
      {review && <><h2 className="text-sm font-semibold">核对分镜与费用</h2>
        {(review.reviewedModel || review.reviewedResolution) && <p className="break-all text-xs">{review.reviewedModel} · {review.reviewedResolution}</p>}
        <ul className="divide-y divide-canvas-border">{review.targets.map(row => {
          const quote = review.video_quote?.units?.find(u => u.unit_id === row.unit_id);
          const estimate = displayEstimate(quote?.estimated_cost, display);
          const canCharge = requiresBudget(row);
          const waiting = amend && row.status === 'ready' ? row.video_budget ?? intent?.waiting_shots?.find(s => s.id === row.unit_id) : undefined;
          const description = row.detail ?? (row.code && (problemLabels[row.code] || '请核对本镜的素材或费用。'));
          const seconds = amend ? row.seconds : quote?.request_duration_seconds ?? row.seconds;
          const source = row.code === 'confirmation_required' && row.from_shot;
          return <li key={row.unit_id} className="space-y-1 py-2 text-xs"><div className="flex flex-wrap justify-between gap-2">
            <strong>{row.unit_id}</strong><span>{actionLabels[row.status] ?? '待核对'}{seconds ? ` · ${seconds} 秒` : ''}</span>
          </div>{!amend && quote?.script_duration_seconds && seconds && quote.script_duration_seconds !== seconds
            ? <p>剧本 {quote.script_duration_seconds} 秒，按模型申请 {seconds} 秒并计费。</p> : null}
          {amend && row.model && <p>原提交模型 {row.model}</p>}
          {description && (!amend || waiting) && <p>{description}</p>}
          {source && intent?.ids && !intent.ids.includes(source) && <button type="button" className="ui-btn ui-btn--sm" disabled={busy}
            onClick={() => void request({ request_id: crypto.randomUUID(), supersedes_request_id: intent.supersedes_request_id ?? intent.request_id,
              ids: [...intent.ids!, source], force: intent.force })}>将 {source} 加入费用预览</button>}
          {row.inputs?.map((input, i) => <p key={i}>{input.from_shot} 尾帧用作{input.as === 'start_image' ? '首帧' : '参考图'}</p>)}
          {!amend && estimate && <p>参考费用 {estimate}</p>}
          {!amend && canCharge && !estimate && <p>当前暂无可靠估价</p>}
          {waiting && <div className="flex flex-wrap gap-x-3 text-canvas-text-secondary">
            {typeof waiting.quote_quota === 'number' && <span>新报价 {showQuota(waiting.quote_quota)}</span>}
            {typeof waiting.remaining_quota === 'number' && <span>批次剩余 {showQuota(waiting.remaining_quota)}</span>}
            {typeof waiting.additional_quota === 'number' && <span>还需增加 {showQuota(waiting.additional_quota)}</span>}
          </div>}
          {canCharge && <details><summary className="cursor-pointer">按实际用量结算</summary><label className="mt-2 flex items-start gap-2">
            <input type="checkbox" checked={actual.includes(row.unit_id)} disabled={!!(amend && intent.actual_cost_shots?.includes(row.unit_id))} onChange={e => setActual(ids => e.target.checked ? [...ids, row.unit_id] : ids.filter(id => id !== row.unit_id))} />
            此镜无法封顶时，我同意按实际费用结算，费用可能超出本批上限。缺少报价时继续等待。
          </label></details>}
          {row.stagingSpec && <details><summary className="cursor-pointer">本地参考素材</summary><StudioStagingNotice precheck={row.stagingSpec} /></details>}</li>;
        })}</ul>
        {eligible.length > 0 && <label className="block space-y-1 text-xs"><span>本批费用上限（{monetaryDisplay?.symbol ?? '平台额度单位'}）</span>
          <input className="ui-input w-full" aria-invalid={!!cap && !validBudget} inputMode={monetaryDisplay ? 'decimal' : 'numeric'} value={cap} onChange={e => setCap(e.target.value)} placeholder="填写你接受的最高总额" />
          {cap && !validBudget && <span className="block" role="status">{amend && units !== null && units > 0 ? '请提高原批上限，或为需要按实结算的镜头单独授权。' : monetaryDisplay ? '请输入可换算为平台额度的正金额。' : '请输入正整数额度单位。'}</span>}
          <span className="block text-canvas-text-secondary">预计超出上限时，该镜头会暂停，其余已授权镜头可继续。</span></label>}
        {notice != null && <div role="alert"><Feedback value={notice} /></div>}
        <div className="flex flex-wrap justify-end gap-2">{needsRefresh && intent && <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void request(intent, true)}>重新核对</button>}<button className="ui-btn ui-btn--sm" disabled={busy} onClick={() => setReview(undefined)}>关闭</button>
          {review.needs_plan && <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void plan()}>请 Agent 判断接拍</button>}
          {actionable && (eligible.length || amend || review.targets.some(t => t.status === 'recover')
            ? <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy || needsRefresh || !validBudget}
                onClick={() => void submit()}>{amend ? '更新原批费用授权' : eligible.length ? '确认费用并生成' : '取回原视频'}</button>
            : <StudioVideoTaskProgress rows={review.targets.filter(t => t.status === 'active').map(t => ({ id: t.unit_id, label: '执行中' }))} />)}
        </div></>}
    </ModalOverlay>
  </>;
}
