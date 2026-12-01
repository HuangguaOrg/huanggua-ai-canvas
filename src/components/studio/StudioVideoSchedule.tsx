import { useRef, useState } from 'react';
import type { StudioStagingPrecheck, StudioVideoBudget, StudioVideoIntent } from '../../types/studio';
import { studioWorkspace, workspaceError, type StudioScope } from '../../services/studioWorkspaceService';
import { pollStudioExecutions } from '../../services/studioExecutionService';
import ModalOverlay from '../shared/ModalOverlay';
import { Feedback } from './StudioProductionSetup';
import StudioStagingNotice from './StudioStagingNotice';
import { studioBudgetUnits } from './studioVideoBudget';

type VideoIntent = StudioVideoIntent;
type Target = { unit_id: string; status: string; code?: string; detail?: string; from_shot?: string; model?: string; seconds?: number; video_budget?: StudioVideoBudget; inputs?: { from_shot: string; as: string }[];
  stagingSpec?: StudioStagingPrecheck };
type UnitQuote = { unit_id: string; script_duration_seconds?: number; request_duration_seconds?: number; estimated_cost?: {amount?: number; currency?: string};
  unpriced?: boolean };
interface Preview {
  script: string; plan_revision: number; expected_revision?: number; max_total_units?: number; actual_cost_shots?: string[]; needs_plan?: boolean; targets: Target[];
  review_token?: string; reviewedModel?: string; reviewedAccount?: string; reviewedResolution?: string; quota_per_usd?: number;
  video_quote?: { units?: UnitQuote[]; unpriced_count?: number; estimated_total?: Record<string, number>; confirmed_request_durations?: Record<string, number> };
  rejected?: boolean; diagnostic?: unknown;
}

const actionLabels: Record<string, string> = {
  ready: '可以生成', waiting_dependency: '等待前镜尾帧', reuse: '沿用已有成片', active: '继续跟进原任务',
  recover: '取回原视频', reconcile: '核对原单', blocked: '暂缓生成',
};
const problemLabels: Record<string, string> = {
  plan_required: '需要 Agent 判断接拍关系', plan_stale: '脚本或素材已更改，需重新核对接拍',
  confirmation_required: '前置镜头需要额外生成，请核对镜号和费用',
  media_budget_exceeded: '最新报价超出本批剩余额度，可提高本批上限。',
  media_bounded_quote_required: '此镜按实际用量结算，须单独授权。',
  media_batch_authorization_required: '请重新核对本批费用授权。',
  media_price_unavailable: '暂无有效报价，将等待重新核价。',
  source_version_missing: '选定版本的原成片不可用，请恢复该版本或重新选择接拍来源。',
  original_order_review: '请先核对前置镜头的原任务。',
  dependency_blocked: '前置镜头尚有待处理条件。',
  artifact_state_unavailable: '当前素材状态无法读取，请核对该镜的本地素材。',
  model_or_duration_unavailable: '所选模型或视频时长暂不可用。',
};

export default function StudioVideoSchedule({ scope, label, ids, force = false, pending, disabled, onPlan, onDone }: {
  scope: StudioScope; label: string; ids?: string[]; force?: boolean; pending?: VideoIntent; disabled?: boolean;
  onPlan?: () => void; onDone?: () => void;
}) {
  const [review, setReview] = useState<Preview>();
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
        const result = await studioWorkspace<Preview>(scope, 'video_schedule_commit', { data: {request_id: next.request_id} });
        setNotice(result.rejected ? result.diagnostic : '已核对原批次，请查看制作进度。');
        await pollStudioExecutions(); onDone?.(); return;
      }
      const result = await studioWorkspace<Preview>(scope, 'video_schedule_preview', { data: { ...next } });
      if (result.rejected || !Array.isArray(result.targets)) { setNotice(result.diagnostic ?? '无法读取镜头，请重新检查。'); return; }
      planningKey.current = undefined;
      const selected = next.kind === 'budget_amendment' && result.expected_revision ? {
        ...next, expected_revision: result.expected_revision, max_total_units: result.max_total_units ?? next.max_total_units,
        actual_cost_shots: result.actual_cost_shots ?? next.actual_cost_shots,
      } : next;
      setNeedsRefresh(false); setIntent(selected); setReview(result);
      const keep = retainBudget && review?.reviewedAccount === result.reviewedAccount && review?.quota_per_usd === result.quota_per_usd;
      const originalActual = selected.actual_cost_shots ?? [];
      const checked = keep ? actual.filter(id => result.targets.some(t =>
        t.unit_id === id && ['ready', 'waiting_dependency'].includes(t.status))) : [];
      setActual([...new Set([...originalActual, ...checked])]);
      if (!keep) {
        const estimate = result.video_quote?.estimated_total?.USD;
        setCap(selected.kind === 'budget_amendment' && typeof selected.max_total_units === 'number'
          ? String(selected.max_total_units / (result.quota_per_usd || 1))
          : !result.video_quote?.unpriced_count && result.quota_per_usd && typeof estimate === 'number' && estimate > 0 ? String(estimate) : '');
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
  const requiresBudget = (t: Target) => ['ready', 'waiting_dependency'].includes(t.status);
  const eligible = (review?.targets ?? []).filter(requiresBudget);
  const units = studioBudgetUnits(cap, review?.quota_per_usd);
  const actionable = !!eligible.length || !!review?.targets.some(t => ['active', 'recover'].includes(t.status));
  const validBudget = !eligible.length || (units !== null && units > 0 && (!amend
    || units > (intent.max_total_units ?? 0) || (units === intent.max_total_units && actual.some(id => !intent.actual_cost_shots?.includes(id)))));
  const submit = async () => {
    if (!review || !intent || !actionable || !validBudget || !start()) return;
    try {
      const result = await studioWorkspace<Preview>(scope, 'video_schedule_commit', {data: {
        ...intent, plan_revision: review.plan_revision, review_token: review.review_token, confirmed_request_durations: review.video_quote?.confirmed_request_durations ?? {},
        reviewedModel: review.reviewedModel, reviewedAccount: review.reviewedAccount, reviewedResolution: review.reviewedResolution, reviewedQuotaPerUsd: review.quota_per_usd,
        ...(eligible.length ? { max_total_units: units ?? 0, actual_cost_shots: actual } : {}),
      }});
      if (result.rejected) { setNeedsRefresh(true); setNotice(result.diagnostic ?? '条件已变更，请重新预检。'); return; }
      setReview(undefined);
      const count = Object.keys((result as Preview & {task_ids_by_unit?: Record<string, string>}).task_ids_by_unit ?? {}).length;
      setNotice(amend ? '原批次的费用授权已更新，排队镜头将重新核价。' : count ? `已跟进 ${count} 个镜头，可在制作进度中查看。` : '已核对原批次，请查看制作进度。');
      await pollStudioExecutions(); onDone?.();
    } catch (e) { setNotice(workspaceError(e)); } finally { finish(); }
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
          const estimate = quote?.estimated_cost;
          const canCharge = requiresBudget(row);
          const waiting = amend && row.status === 'ready' ? row.video_budget ?? intent?.waiting_shots?.find(s => s.id === row.unit_id) : undefined;
          const description = row.detail ?? (row.code && (problemLabels[row.code] || '请核对本镜的素材或费用。'));
          const seconds = amend ? row.seconds : quote?.request_duration_seconds ?? row.seconds;
          const source = row.code === 'confirmation_required' && row.from_shot;
          const amount = (v: number) => review.quota_per_usd ? `${v / review.quota_per_usd} 美元` : `${v} 额度单位`;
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
          {!amend && typeof estimate?.amount === 'number' && <p>参考费用 {estimate.amount} {estimate.currency}</p>}
          {!amend && canCharge && typeof estimate?.amount !== 'number' && <p>当前暂无可靠估价</p>}
          {waiting && <div className="flex flex-wrap gap-x-3 text-canvas-text-secondary">
            {typeof waiting.quote_quota === 'number' && <span>新报价 {amount(waiting.quote_quota)}</span>}
            {typeof waiting.remaining_quota === 'number' && <span>批次剩余 {amount(waiting.remaining_quota)}</span>}
            {typeof waiting.additional_quota === 'number' && <span>还需增加 {amount(waiting.additional_quota)}</span>}
          </div>}
          {canCharge && <details><summary className="cursor-pointer">按实际用量结算</summary><label className="mt-2 flex items-start gap-2">
            <input type="checkbox" checked={actual.includes(row.unit_id)} disabled={!!(amend && intent.actual_cost_shots?.includes(row.unit_id))} onChange={e => setActual(ids => e.target.checked ? [...ids, row.unit_id] : ids.filter(id => id !== row.unit_id))} />
            此镜无法封顶时，我同意按实际费用结算，费用可能超出本批上限。缺少报价时继续等待。
          </label></details>}
          {row.stagingSpec && <details><summary className="cursor-pointer">本地参考素材</summary><StudioStagingNotice precheck={row.stagingSpec} /></details>}</li>;
        })}</ul>
        {eligible.length > 0 && <label className="block space-y-1 text-xs"><span>本批费用上限（{review.quota_per_usd ? '美元' : '平台额度单位'}）</span>
          <input className="ui-input w-full" aria-invalid={!!cap && !validBudget} inputMode={review.quota_per_usd ? 'decimal' : 'numeric'} value={cap} onChange={e => setCap(e.target.value)} placeholder="填写你接受的最高总额" />
          {cap && !validBudget && <span className="block" role="status">{amend && units !== null && units > 0 ? '请提高原批上限，或为需要按实结算的镜头单独授权。' : review.quota_per_usd ? '请填写正金额，精度需可换算为完整的平台额度单位。' : '请输入正整数额度单位。'}</span>}
          <span className="block text-canvas-text-secondary">预计超出上限时，该镜头会暂停，其余已授权镜头可继续。</span></label>}
        {notice != null && <div role="alert"><Feedback value={notice} /></div>}
        <div className="flex flex-wrap justify-end gap-2">{needsRefresh && intent && <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void request(intent, true)}>重新核对</button>}<button className="ui-btn ui-btn--sm" disabled={busy} onClick={() => setReview(undefined)}>关闭</button>
          {review.needs_plan && <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void plan()}>请 Agent 判断接拍</button>}
          {actionable && <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy || needsRefresh || !validBudget}
            onClick={() => void submit()}>{amend ? '更新原批费用授权' : eligible.length ? '确认费用并生成' : '跟进原任务'}</button>}
        </div></>}
    </ModalOverlay>
  </>;
}
