import { beforeEach, describe, expect, it, vi } from 'vitest';
import StudioVideoSchedule from '../../src/components/studio/StudioVideoSchedule';
import type { StudioScheduleProps } from '../../src/components/studio/studioVideoScheduleModel';
import type { StudioEpisode, StudioVideoIntent } from '../../src/types/studio';

const episode: StudioEpisode = { id: 'e', name: 'EP1', script: '', agentBrief: '', shots: [] };
const store = {
  studioEpoch: 0, studioExecutions: { 'p/e': { sessionId: 'original', videoEstimateOnly: true } },
  studioDraft: { projects: [{ id: 'p', episodes: [episode] }] }, studioVideoModelsByMode: { storyboard: ['h3', 'other'] },
  studioVideoSpecs: { h3: { default_resolution: '768p' } }, studioModelDirectory: {},
};
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: (select: (s: typeof store) => unknown) => select(store) }));
vi.mock('../../src/components/studio/StudioProductionSetup', () => ({ Feedback: () => null }));
vi.mock('../../src/components/studio/StudioStagingNotice', () => ({ default: () => null }));

const initial = { scope: { projectId: 'p', episodeId: 'e' }, label: '生成' };
const preview = (extra?: Partial<StudioScheduleProps>) => StudioVideoSchedule({ ...initial, ...extra });
const pending: StudioVideoIntent = { request_id: 'same', sessionId: 'original', ids: ['A'], billing_mode: 'estimate_only' };

describe('确认按钮只使用当前选择的预估', () => {
  beforeEach(() => {
    delete episode.models; delete episode.nativeVideoResolution;
    store.studioEpoch = 1; store.studioExecutions['p/e'].sessionId = 'original';
    store.studioVideoSpecs.h3.default_resolution = '768p';
  });
  it('模型、平台默认分辨率和手动锁定分辨率变化会替换原确认组件', () => {
    const keys = [preview().key];
    store.studioVideoSpecs.h3.default_resolution = '720p'; keys.push(preview().key);
    episode.nativeVideoResolution = '1080p'; keys.push(preview().key);
    episode.models = { video: 'other' }; keys.push(preview().key);
    expect(new Set(keys).size).toBe(4);
    expect(preview().key).toBe(keys.at(-1));
  });
  it('按钮或原聊天草稿的镜头和重拍意图各自触发重新预估', () => {
    expect(preview({ ids: ['A'] }).key).not.toBe(preview({ ids: ['B'] }).key);
    expect(preview({ ids: ['A'] }).key).not.toBe(preview({ ids: ['A'], force: true }).key);
    expect(preview({ pending }).key).not.toBe(preview({ pending: { ...pending, ids: ['B'] } }).key);
    expect(preview({ pending }).key).not.toBe(preview({ pending: { ...pending, force: true } }).key);
  });
  it('账号重新连接后丢弃旧预估，对话已切换时仅展示原会话提示', () => {
    const old = preview({ pending });
    store.studioEpoch++;
    expect(preview({ pending }).key).not.toBe(old.key);
    store.studioExecutions['p/e'].sessionId = 'foreign';
    expect(preview({ pending }).type).toBe('p');
    expect(preview({ pending: { ...pending, resumeConfirmed: true } }).type).toBe('p');
  });
});
