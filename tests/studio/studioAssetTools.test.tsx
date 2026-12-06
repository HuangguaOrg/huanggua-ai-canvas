import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import StudioAssetTools from '../../src/components/studio/StudioAssetTools';

const state = { studioExecutions: { 'p/e': { tasks: [
  { task_type: 'character_derivative', resource_id: '小林/青年', status: 'running' },
] } } };
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: (select: (s: typeof state) => unknown) => select(state),
}));
vi.mock('../../src/i18n', () => ({ useT: () => (s: string) => s, t: (s: string) => s }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: () => null }));

const props = { scope: { projectId: 'p', episodeId: 'e' }, name: '小林', names: ['小林'], artifacts: [], refresh: vi.fn() };

it.each(['characters', 'scenes', 'props', 'products'])('%s 资产卡片可直接生成图片', category => {
  const html = renderToStaticMarkup(<StudioAssetTools {...props} category={category} hasImage={false} />);
  expect(html).toContain('>生成资产图</button>');
  expect(html).toContain('上传本地资产图');
});

it('本体可重新生成，执行中的衍生形态只禁用自己的生成按钮', () => {
  const html = renderToStaticMarkup(<StudioAssetTools {...props} category="characters" hasImage derivatives={{ 青年: {} }} />);
  expect(html).toMatch(/<button (?![^>]*disabled)[^>]*>重新生成资产图<\/button>/);
  expect(html).toMatch(/<button [^>]*disabled[^>]*>正在生成资产图<\/button>/);
});
