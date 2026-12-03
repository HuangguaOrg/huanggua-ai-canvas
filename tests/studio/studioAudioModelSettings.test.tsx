import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import StudioAudioModelSettings from '../../src/components/studio/StudioAudioModelSettings';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../src/components/studio/useWorkspaceQuery', () => ({ useWorkspaceQuery: query }));
vi.mock('../../src/services/studioWorkspaceService', () => ({ studioWorkspace: vi.fn(), workspaceError: String }));
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key }));

const models = [
  { id: 'tts', kind: 'speech', display_name: 'Voice A', unit_price: '0.045', default: true },
  { id: 'music', kind: 'music', display_name: 'Composer B', unit_price: '0.60', default: true },
];
const render = (page: 'home' | 'music' | 'speech') => renderToStaticMarkup(
  <StudioAudioModelSettings page={page} scope={{ projectId: 'p', episodeId: 'e' }} onNavigate={vi.fn()} />);

it('distinguishes the project choice from the automatic option and exposes only the requested catalog category', () => {
  query.mockReturnValue({ ready: true, data: { models, preferred_models: { speech: 'tts' } } });
  const home = render('home');
  for (const text of ['语音模型', '音乐模型', 'Voice A', 'Agent 自动选择']) expect(home).toContain(text);
  const speech = render('speech');
  expect(speech).toContain('应用于本项目后续的音频制作。');
  expect(speech).toContain('¥0.045 / 秒');
  expect(speech).toContain('推荐');
  expect(speech).not.toContain('Composer B');
  const music = render('music');
  expect(music).toContain('¥0.60 / 次');
  expect(music).not.toContain('Voice A');
  expect(query).toHaveBeenCalledWith({ projectId: 'p', episodeId: 'e' }, 'audio_catalog');
});

it('hides stale catalog and preferences after disconnect or a failed refresh; an empty grant has no paid choice', () => {
  const old = { models, preferred_models: { speech: 'tts' } };
  for (const state of [{ ready: false, data: old }, { ready: true, data: old, error: '目录读取失败' }]) {
    query.mockReturnValue(state);
    expect(render('home')).not.toContain('Voice A');
    expect(render('speech')).not.toContain('¥0.045');
  }
  query.mockReturnValue({ ready: true, data: { models: [] } });
  expect(render('speech')).toContain('暂无可用模型');
  expect(render('speech')).not.toContain('<button');
  query.mockReturnValue({ ready: true, data: { models, preferred_models: { speech: 'removed' } } });
  expect(render('speech')).toContain('原模型或档位已下架');
  expect(render('speech')).toContain('Agent 自动选择');
  expect(render('speech')).not.toContain('removed');
});
