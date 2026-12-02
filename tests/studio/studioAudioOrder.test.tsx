import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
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
