import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import StudioAudioBatchCard, { type StudioAudioBatch } from '../../src/components/studio/StudioAudioBatchCard';
import { StudioAudioOrderCard, type AudioOrder } from '../../src/components/studio/StudioAudioOrders';

vi.mock('../../src/components/studio/useWorkspaceQuery', () => ({ useWorkspaceQuery: () => ({}) }));
vi.mock('../../src/i18n', async () => {
  const actual = await vi.importActual<typeof import('../../src/i18n')>('../../src/i18n');
  return { ...actual, useT: () => actual.t };
});

const props = { scope: { projectId: 'project', episodeId: 'episode' }, artifacts: [] };
const order: AudioOrder = { id: 'order', kind: 'speech', model: 'TTS', status: 'preview',
  enable_narration: true, estimated_seconds: 10, estimated_cost: '0.45', unit_price: '0.045', results: [] };
const render = (extra: Partial<AudioOrder>, readOnly = false) =>
  renderToStaticMarkup(<StudioAudioOrderCard {...props} order={{ ...order, ...extra }} readOnly={readOnly} />);

describe('音频原单卡', () => {
  it('把人民币预估、实际时长计费以及切换项目配音放在同一次明确确认里', () => {
    expect(render({})).toContain('启用 AI 配音并生成 · 预计 ¥0.45');
    expect(render({})).toContain('约 10 秒 × ¥0.045 / 秒，按实际音频时长结算');
    expect(render({}, true)).not.toContain('<button');
  });
  it('已提交且要平台核对的原单不会再次出现付费按钮', () => {
    const markup = render({ status: 'awaiting_confirmation', needs_manual_review: true });
    expect(markup).toContain('平台正在核查交付');
    expect(markup).not.toContain('<button');
    expect(render({ status: 'completed', actual_cost: '0.558' })).toContain('实付 ¥0.558');
  });
});

describe('原对话音频批次', () => {
  const batch: StudioAudioBatch = {
    id: 'batch-1', session_id: 'chat', status: 'preview', estimated_cost: '1.05', currency: 'CNY',
    orders: [{ ...order, id: 'speech-1', episode: 1, unit_id: 'E1S02', voice: 'Kore' },
      { ...order, id: 'music-1', episode: 2, kind: 'music', model: 'Lyria', estimated_cost: '0.6', unit_price: '0.6' }],
  };
  const card = (value: StudioAudioBatch, readOnly = false) => renderToStaticMarkup(
    <StudioAudioBatchCard {...props} session="chat" batch={value} readOnly={readOnly} refresh={() => undefined} />);
  it('一张报价展示每集的用途、所选型号和音色，整批只有一个确认入口', () => {
    const html = card(batch);
    for (const value of ['1 段旁白 · 1 首配乐', '整批预计 ¥1.05', 'E1S02', '第 2 集', 'Kore', 'Lyria', '确认整批生成']) {
      expect(html).toContain(value);
    }
    expect(html.match(/确认整批生成/g)).toHaveLength(1);
    expect(html).toContain('暂不生成');
    expect(card(batch, true)).not.toContain('<button');
  });
  it('接单后和部分完成时保留原结果，不再显示生成按钮', () => {
    for (const status of ['pending', 'partial', 'failed', 'completed', 'cancelled'] as const) expect(card({ ...batch, status })).not.toContain('<button');
    const partial = card({ ...batch, status: 'partial', orders: [{ ...order, status: 'completed',
      placement_review_required: true, placement_error: '原时间线已更改' }] });
    expect(partial).toContain('部分完成');
    expect(partial).toContain('原时间线已更改');
  });
});
