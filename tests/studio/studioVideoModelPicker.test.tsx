import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import StudioVideoModelPicker from '../../src/components/studio/StudioVideoModelPicker';
import StudioModelList from '../../src/components/studio/StudioModelList';
import { conflictingLocks, modelFamilies, studioTargets, taskModel, videoSelectionContract } from '../../src/services/studioTaskModels';
import type { StudioEpisode, StudioModelDisplay, StudioProject, StudioVideoSpec } from '../../src/types/studio';

vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));

const episode = (id: string, lock?: string): StudioEpisode => ({
  id, name: id, script: '', agentBrief: '', shots: [], nativeVideoResolution: lock,
});
const special: StudioModelDisplay = { display_name: 'Model · Plus', governed: true,
  family: { id: 'family', name: 'Model', variant: 'Plus' }, aliases: ['old-name'] };
const baseline = { ...special, family: { ...special.family!, variant: 'Standard', recommended: true } };

it('intersects groups with authorized IDs and renders one picker row per formal family', () => {
  const entries = { standard: baseline, plus: special, forbidden: { display_name: 'Other secret option' } };
  const groups = modelFamilies(['standard', 'plus'], entries);
  expect(groups.map(x => [x.name, x.items.map(i => i.id)])).toEqual([['Model', ['standard', 'plus']]]);
  const markup = renderToStaticMarkup(<StudioModelList ids={['standard', 'plus']} entries={entries} current="retired"
    busy={false} familyKey={null} onFamily={vi.fn()} onChoose={vi.fn()}/>);
  expect(markup).toContain('原模型或档位已下架');
  expect(markup).not.toContain(entries.forbidden.display_name);
});

it('defaults to an admitted standard and requires an explicit choice for a special-only grant', () => {
  const draft = episode('e');
  expect(taskModel(draft, 'image', ['plus', 'standard'], { plus: special, standard: baseline })).toBe('standard');
  expect(taskModel(draft, 'image', ['plus'], { plus: special })).toBeUndefined();
  expect(taskModel({ ...draft, models: { image: 'retired' } }, 'image', ['plus'], { plus: special })).toBe('retired');
  expect(taskModel(draft, 'image', ['legacy'], {})).toBe('legacy');
});

it('retains independent locks and uses only explicit target episodes even when the open one is omitted', () => {
  const owner = { ...episode('one', '480p'), targetEpisodeIds: ['two', 'three'] };
  const project: StudioProject = { id: 'p', name: 'P', updatedAt: 0, episodes: [owner, episode('two', '720p'), episode('three')] };
  const targets = studioTargets(project, owner);
  const spec: StudioVideoSpec = { id: 'v', display_name: 'V', spec_status: 'available', default_resolution: '768p', seconds_by_resolution: { '768p': [3, 4] } };
  expect(targets.map(e => e.id)).toEqual(['two', 'three']);
  expect(conflictingLocks(targets, spec).map(e => e.id)).toEqual(['two']);
  const markup = renderToStaticMarkup(<StudioVideoModelPicker targets={targets} spec={{ ...spec, spec_status: 'legacy', seconds_by_resolution: {} }} onChange={vi.fn()}/>);
  expect(markup).toContain('所选模型不支持部分分集已锁定的分辨率');
  expect(markup).toContain('跟随模型（推荐）');
});

it('preserves a video review across equivalent catalog refreshes but detects withdrawn seconds or a changed default', () => {
  const spec: StudioVideoSpec = { id: 'v', display_name: 'First', spec_status: 'available', default_resolution: '768p',
    seconds_by_resolution: { '768p': [3, 4], '1080p': [4] } };
  const before = videoSelectionContract(spec);
  expect(videoSelectionContract({ ...spec, display_name: 'Renamed', seconds_by_resolution: { '1080p': [4], '768p': [3, 4] } })).toBe(before);
  expect(videoSelectionContract({ ...spec, seconds_by_resolution: { '768p': [4], '1080p': [4] } })).not.toBe(before);
  expect(videoSelectionContract({ ...spec, default_resolution: '1080p' })).not.toBe(before);
  expect(videoSelectionContract(undefined)).not.toBe(before);
});
