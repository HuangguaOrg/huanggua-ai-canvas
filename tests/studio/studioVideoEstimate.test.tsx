import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { StudioArtifact, StudioBatchShot } from '../../src/types/studio';
import { summarizeVideoEstimate, yuan, type VideoSchedulePreview } from '../../src/components/studio/studioVideoScheduleModel';
import StudioVideoBatchCard from '../../src/components/studio/StudioVideoBatchCard';

vi.mock('../../src/i18n', () => ({ useT: () => (s: string) => s, t: (s: string) => s }));
vi.mock('../../src/services/studioExecutionService', () => ({ pollStudioExecutions: vi.fn() }));
vi.mock('../../src/components/studio/StudioVideoSchedule', () => ({ default: () => <button>重新核对本镜</button> }));
vi.mock('../../src/components/studio/StudioChatMedia', () => ({ StudioChatMedia: ({media}: {media: {url: string}}) => <video src={media.url} /> }));

const priced = (id: string, amount: number, currency: string) => ({ unit_id: id, estimated_cost: { amount, currency } });
const preview: VideoSchedulePreview = {
  script: 'episode', plan_revision: 1, billing_mode: 'estimate_only',
  targets: [{ unit_id: 'A', status: 'ready' }, { unit_id: 'B', status: 'waiting_dependency' }, { unit_id: 'C', status: 'reuse' }],
  budget_display: { symbol: '¥', quota_per_usd: 500_000, amount_per_usd: '7.2' },
  video_quote: { units: [priced('A', 1, 'USD'), priced('B', 1, 'CNY'), priced('C', 10, 'CNY')] },
};

describe('本批预计费用', () => {
  it('按渠道区间展示 H3 基础预估，兼容精确报价与部分缺价', () => {
    const range = { unit_id: 'A', estimated_cost: { amount: null, amount_min: 1.50, amount_max: 1.65,
      currency: 'CNY', basis: 'catalog_base' } };
    const partial = { ...preview, video_quote: { units: [range] } };
    expect(summarizeVideoEstimate(partial).text).toBe('已估 1/2 镜 基础费用 ¥1.50–¥1.65，其余费用待定');
    const single = { ...partial, targets: [{ unit_id: 'A', status: 'ready' }] };
    expect(summarizeVideoEstimate(single).text).toBe('预计基础费用 ¥1.50–¥1.65');
    expect(summarizeVideoEstimate({ ...single, available_balance_cny: 1.6 }).lowBalance).toBe(true);
    const mixed = { ...preview, video_quote: { units: [range, priced('B', 1, 'CNY')] } };
    expect(summarizeVideoEstimate(mixed).text).toBe('预计基础费用 ¥2.50–¥2.65');
    for (const max of [NaN, 1.49, Infinity]) {
      const invalid = { ...range, estimated_cost: { ...range.estimated_cost, amount_max: max } };
      expect(summarizeVideoEstimate({ ...single, video_quote: { units: [invalid] } }).text).toBe('本批暂无法估价');
    }
  });
  it('按展示单位估本批真正要生成的镜头，已有原片零新费用', () => {
    expect(summarizeVideoEstimate(preview).text).toBe('本批预计 ¥8.20');
    expect(summarizeVideoEstimate({ ...preview, targets: [{ unit_id: 'C', status: 'active' }] }).text).toBe('无新增生成费用');
  });
  it('只用可信的人民币可用余额进行预警，不阻断生成', () => {
    expect(summarizeVideoEstimate({ ...preview, available_balance_cny: 2 }).lowBalance).toBe(true);
    expect(summarizeVideoEstimate(preview).lowBalance).toBe(false);
    expect(summarizeVideoEstimate({ ...preview, available_balance_cny: 10 }).lowBalance).toBe(false);
  });
  it('汇率、币种或价格未知只报已知小计，非零小额不显示为零', () => {
    expect(summarizeVideoEstimate({ ...preview, budget_display: null }).text).toMatch('已估 1/2 镜 ¥1.00');
    expect(summarizeVideoEstimate({ ...preview, video_quote: { units: [priced('A', 10, 'GBP')] } }).text).toBe('本批暂无法估价');
    expect(yuan(1e-9)).toContain('< ¥0.00000001');
    expect(summarizeVideoEstimate({ ...preview, budget_display: { ...preview.budget_display!, amount_per_usd: 'broken' } }).text).toMatch('已估 1/2 镜');
  });
});

const files: StudioArtifact[] = ['old-clip', 'new-clip'].map(id => ({ id, kind: 'video', name: 'videos/E1S14', size: 4, imported: true, url: 'asset://localhost/' + id }));
function renderShots(shots: StudioBatchShot[], readOnly = false) {
  return renderToStaticMarkup(<StudioVideoBatchCard batch={{ requestId: 'start', sessionId: 'original', shots }}
    scope={{ projectId: 'p', episodeId: 'e' }} artifacts={new Map(files.map(a => [a.id, a]))}
    reference={false} onNavigate={vi.fn()} readOnly={readOnly} />);
}
describe('原批次结果', () => {
  it('同镜重拍后仍只预览原批版本，技术疑点优先提示回看', () => {
    const body = renderShots([{ id: 'E1S14', taskId: 'original', status: 'succeeded', artifactId: 'old-clip', version: 1, check: 'freeze' }]);
    expect(body).toContain('old-clip'); expect(body).not.toContain('new-clip');
    expect(body).toContain('卡帧疑点'); expect(body).toContain('打开剪辑');
  });
  it('原版不可取时不替换为同名视频，不把恢复变成重拍', () => {
    const body = renderShots([{ id: 'E1S14', status: 'succeeded', artifactId: 'missing' }]);
    expect(body).not.toContain('<video'); expect(body).toContain('原版本待取回'); expect(body).not.toContain('打开剪辑');
    expect(body).not.toContain('重试导入本地视频'); expect(body).not.toContain('取回原视频</button>');
  });
  it('已取回但无法完成文件检查时保留手动预览，不误报可剪辑', () => {
    const body = renderShots([{ id: 'E1S14', status: 'succeeded', artifactId: 'old-clip', check: 'unavailable' }]);
    expect(body).toContain('手动检查未核验的视频'); expect(body).toContain('<video');
    expect(body).toContain('重试本地检查'); expect(body).not.toContain('打开剪辑');
  });
  it('取回入口只属于有原任务号的下载失败，待核对任务和只读历史均不能重发', () => {
    const shot = { id: 'A', status: 'recover', taskId: 'original' };
    expect(renderShots([shot])).toContain('取回原视频</button>');
    expect(renderShots([{ ...shot, status: 'reconcile' }])).not.toContain('取回原视频</button>');
    expect(renderShots([{ ...shot, taskId: undefined }])).not.toContain('取回原视频</button>');
    expect(renderShots([shot], true)).not.toContain('取回原视频</button>');
  });
  it.each([
    ['insufficient_subscription_quota', '套餐可用额度不足'],
    ['insufficient_token_quota', '视频凭据可用额度不足'],
    ['original_credential_unavailable', '原视频凭据不可用'],
  ])('把平台原码 %s 独立展示', (code, label) => {
    const body = renderShots([{ id: 'A', status: 'failed', code }]);
    expect(body).toContain(label); expect(body).not.toContain('继续未生成镜头');
  });
  it('只有明确的资金不足才展示余额提示，在途镜头保留队位', () => {
    const body = renderShots([{id:'A', status:'failed', code:'insufficient_user_quota'}, {id:'B', status:'queued', waitReason:'accepted', queuePosition:3}]);
    expect(body).toContain('继续未生成镜头');
    expect(renderShots([{id:'A', status:'failed', code:'insufficient_token_quota'}])).not.toContain('余额不足');
    expect(renderShots([{id:'A', status:'failed', code:'insufficient_user_quota'}], true)).not.toContain('继续未生成镜头');
    expect(renderShots([{id:'A', status:'running', code:'insufficient_user_quota'}])).not.toContain('余额不足');
  });
});
