import type { StudioStagingPrecheck, StudioVideoBudget, StudioVideoIntent } from '../../types/studio';
import type { StudioScope } from '../../services/studioWorkspaceService';
import type { StudioBudgetDisplay } from './studioVideoBudget';

export type VideoScheduleTarget = { unit_id: string; status: string; code?: string; detail?: string; from_shot?: string; model?: string; seconds?: number; video_budget?: StudioVideoBudget; inputs?: { from_shot: string; as: string }[];
  stagingSpec?: StudioStagingPrecheck };
export type UnitQuote = { unit_id: string; script_duration_seconds?: number; request_duration_seconds?: number; estimated_cost?: {amount?: number; currency?: string};
  unpriced?: boolean };
export interface VideoSchedulePreview {
  billing_mode?: string; available_balance_cny?: number;
  script: string; plan_revision: number; expected_revision?: number; max_total_units?: number; actual_cost_shots?: string[]; needs_plan?: boolean; targets: VideoScheduleTarget[];
  review_token?: string; reviewedModel?: string; reviewedAccount?: string; reviewedResolution?: string; budget_display?: StudioBudgetDisplay | null;
  video_quote?: { units?: UnitQuote[]; unpriced_count?: number; estimated_total?: Record<string, number>; confirmed_request_durations?: Record<string, number> };
  rejected?: boolean; diagnostic?: unknown;
}

export const actionLabels: Record<string, string> = {
  ready: '可以生成', waiting_dependency: '等待前镜尾帧', reuse: '沿用已有成片', active: '继续跟进原任务',
  recover: '取回原视频', reconcile: '核对原单', blocked: '暂缓生成',
};
export const problemLabels: Record<string, string> = {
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

export interface StudioScheduleProps {
  scope: StudioScope; label: string; ids?: string[]; force?: boolean; pending?: StudioVideoIntent; disabled?: boolean;
  onPlan?: () => void; onDone?: () => void;
}

export function estimateShotCost(quote: UnitQuote | undefined, display?: StudioBudgetDisplay | null): number | null {
  if (quote?.unpriced || !quote?.estimated_cost) return null;
  const { amount, currency } = quote.estimated_cost;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
  if (currency === 'CNY' || currency === 'RMB') return amount;
  if (currency !== 'USD' || !display || !['￥', '¥', 'CNY', 'RMB'].includes(display.symbol)) return null;
  const rate = Number(display.amount_per_usd);
  const converted = amount * rate;
  return Number.isFinite(converted) && Number.isFinite(rate) && rate > 0 ? converted : null;
}

const currencyFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
export function yuan(value: number): string {
  return value > 0 && value < 1e-8 ? '< ¥0.00000001' : '¥' + currencyFormat.format(value);
}

export function summarizeVideoEstimate(review: VideoSchedulePreview) {
  const chargeable = review.targets.filter(t => t.status === 'ready' || t.status === 'waiting_dependency');
  const quotes = new Map(review.video_quote?.units?.map(q => [q.unit_id, q]));
  const costs = chargeable.map(t => estimateShotCost(quotes.get(t.unit_id), review.budget_display)).filter(v => v !== null);
  const total = costs.reduce((sum, value) => sum + value, 0);
  const text = !chargeable.length ? '无新增生成费用'
    : !costs.length ? '本批暂无法估价'
    : costs.length === chargeable.length ? '本批预计 ' + yuan(total)
    : `已估 ${costs.length}/${chargeable.length} 镜 ${yuan(total)}，其余费用待定`;
  const available = review.available_balance_cny;
  const lowBalance = typeof available === 'number' && Number.isFinite(available) && costs.length > 0 && total > available;
  return { chargeable, quotes, text, lowBalance };
}
