import { useEffect, useRef, useState } from 'react';
import { pollStudioExecutions } from '../../services/studioExecutionService';
import { studioWorkspace, workspaceError } from '../../services/studioWorkspaceService';
import { Feedback } from './StudioProductionSetup';
import StudioStagingNotice from './StudioStagingNotice';
import StudioVideoTaskProgress from './StudioVideoTaskProgress';
import { actionLabels, estimateShotCost, problemLabels, summarizeVideoEstimate, yuanRange, type StudioScheduleProps, type VideoSchedulePreview } from './studioVideoScheduleModel';

/** Requesting an estimate is read-only. Only an explicit click can commit a batch. */
export default function StudioVideoEstimate({ scope, ids, force = false, pending, disabled, label, onPlan, onDone, sessionId }: StudioScheduleProps & { sessionId: string | null }) {
  const [selection, setSelection] = useState(() => pending ?? { request_id: crypto.randomUUID(), ids, force });
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<VideoSchedulePreview>();
  const [notice, setNotice] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const busyRef = useRef(false);
  const planRequestId = useRef<string>(undefined);
  const originalAccount = useRef<string>(undefined);
  const { projectId, episodeId } = scope;

  useEffect(() => {
    if (disabled) return;
    let current = true;
    void studioWorkspace<VideoSchedulePreview>({ projectId, episodeId }, 'video_schedule_preview', { data: {
      ...selection, expectedSessionId: sessionId, billing_mode: 'estimate_only',
    } }).then(result => {
      if (!current) return;
      if (result.rejected || !Array.isArray(result.targets) || result.billing_mode !== 'estimate_only') {
        setNotice(result.diagnostic ?? '当前批次预估尚不可用，请刷新。'); setRefreshRequired(true); return;
      }
      if (result.reviewedAccount && originalAccount.current && result.reviewedAccount !== originalAccount.current) {
        setNotice(workspaceError('studio_video_account_changed')); setRefreshRequired(true); return;
      }
      originalAccount.current ??= result.reviewedAccount;
      setPreview(result);
    }).catch(e => { if (current) { setNotice(workspaceError(e)); setRefreshRequired(true); } });
    return () => { current = false; };
  }, [disabled, projectId, episodeId, sessionId, selection, revision]);

  const run = async (action: 'plan' | 'generate' | 'recover') => {
    if (!preview || busyRef.current || disabled || submitted || refreshRequired) return;
    busyRef.current = true; setBusy(true); setNotice(undefined);
    try {
      if (action === 'plan') {
        planRequestId.current ??= crypto.randomUUID();
        const result = await studioWorkspace<{ status: string; error?: string }>(scope, 'video_schedule_plan', { data: {
          ...selection, expectedSessionId: sessionId, planRequestId: planRequestId.current,
        } });
        if (result.status !== 'accepted') { setNotice(workspaceError(result.error)); return; }
        setSubmitted(true); setNotice('已交给本集 Agent 判断接拍关系。'); onPlan?.();
      } else {
        const result = await studioWorkspace<VideoSchedulePreview>(scope, 'video_schedule_commit', { data: {
          request_id: selection.request_id, ids: selection.ids, force: selection.force,
          supersedes_request_id: selection.supersedes_request_id, expectedSessionId: sessionId,
          billing_mode: 'estimate_only', plan_revision: preview.plan_revision, review_token: preview.review_token,
          ...(action === 'recover' ? { recover_only: true } : {}),
          confirmed_request_durations: preview.video_quote?.confirmed_request_durations ?? {},
          reviewedModel: preview.reviewedModel, reviewedAccount: preview.reviewedAccount,
          reviewedResolution: preview.reviewedResolution, reviewedBudgetDisplay: preview.budget_display ?? null,
        } });
        if (result.rejected) { setNotice(result.diagnostic ?? '生成条件已变化，请刷新。'); setRefreshRequired(true); return; }
        setSubmitted(true); setNotice(action === 'recover' ? '已请求取回原视频。' : '已提交，进度将在制作任务中更新。');
      }
      await pollStudioExecutions(); onDone?.();
    } catch (e) { setNotice(workspaceError(e)); setRefreshRequired(true); } finally { busyRef.current = false; setBusy(false); }
  };

  if (disabled) return <button className="ui-btn ui-btn--sm" type="button" disabled>{label}</button>;
  const estimate = preview && summarizeVideoEstimate(preview);
  const includeSource = (source: string) => {
    if (!selection.ids || busy) return;
    setPreview(undefined); setNotice(undefined); setRefreshRequired(false);
    setSelection({ ids: [...new Set([...selection.ids, source])], force: selection.force,
      request_id: crypto.randomUUID(), supersedes_request_id: selection.supersedes_request_id ?? selection.request_id });
  };
  return <section aria-label="分镜视频生成" className="w-full min-w-0 max-w-lg space-y-2 rounded-lg border border-canvas-border bg-canvas-surface p-3 text-xs">
    {notice != null && <div role="status"><Feedback value={notice} /></div>}
    {submitted && !pending && <button type="button" className="ui-btn ui-btn--sm" onClick={() => {
      setPreview(undefined); setNotice(undefined); setSubmitted(false); setRefreshRequired(false);
      setSelection({ request_id: crypto.randomUUID(), ids, force });
    }}>重新查看所选镜头</button>}
    {!submitted && <>
      {estimate && preview ? <>
        <p className="text-sm font-semibold">{estimate.text}</p>
        {estimate.basePrice && <p className="text-canvas-text-secondary">实际费用按接单渠道、素材和生成用量结算。</p>}
        {estimate.lowBalance && <p role="status">当前余额可能不足，已接单镜头会继续生成。</p>}
        {selection.force && estimate.chargeable.length > 0 && <p>将重新生成所选镜头，保留已有视频。</p>}
        <details open={(!!pending && preview.targets.length <= 2) || undefined}><summary className="cursor-pointer text-canvas-text-secondary">镜头与费用明细 · {preview.targets.length} 镜</summary>
          <ul className="divide-y divide-canvas-border">{preview.targets.map(row => {
            const quote = estimate.quotes.get(row.unit_id);
            const seconds = quote?.request_duration_seconds ?? row.seconds;
            const cost = estimateShotCost(quote, preview.budget_display);
            const source = row.code === 'confirmation_required' ? row.from_shot : null;
            return <li key={row.unit_id} className="space-y-1 py-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-1"><strong>{row.unit_id}</strong><span>{actionLabels[row.status] ?? '待核对'}{seconds ? ` · ${seconds} 秒` : ''}{cost !== null && estimate.chargeable.includes(row) ? ' · ' + yuanRange(cost) : ''}</span></div>
              {row.detail || row.code ? <p>{row.detail ?? problemLabels[row.code!] ?? row.code}</p> : null}
              {source && selection.ids && !selection.ids.includes(source) && <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => includeSource(source)}>将 {source} 加入本次生成</button>}
              {row.stagingSpec && <StudioStagingNotice precheck={row.stagingSpec} />}
            </li>;
          })}</ul>
          <p className="text-canvas-text-muted">{[preview.reviewedModel, preview.reviewedResolution].filter(Boolean).join(' · ')}</p>
        </details>
        {preview.needs_plan && <button type="button" className="ui-btn ui-btn--sm" disabled={busy || refreshRequired} onClick={() => void run('plan')}>请 Agent 判断接拍</button>}
        {(estimate.chargeable.length > 0 || preview.targets.some(t => t.status === 'recover')) ?
          <button type="button" className={`ui-btn ui-btn--primary ui-btn--sm ${pending ? 'w-full' : ''}`} disabled={busy || refreshRequired} onClick={() => void run(estimate.chargeable.length ? 'generate' : 'recover')}>
            {busy ? '处理中…' : estimate.chargeable.length ? '确认费用并生成' : '取回原视频'}
          </button> : preview.targets.some(t => ['active', 'reconcile', 'reuse'].includes(t.status)) &&
            <StudioVideoTaskProgress rows={preview.targets.filter(t => ['active', 'reconcile', 'reuse'].includes(t.status))
              .map(t => ({ id: t.unit_id, label: actionLabels[t.status] }))} />}
      </> : !notice && <p role="status">正在读取本批预计费用…</p>}
      {refreshRequired && <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => { setPreview(undefined); setNotice(undefined); setRefreshRequired(false); setRevision(n => n + 1); }}>刷新估价</button>}
    </>}
  </section>;
}
