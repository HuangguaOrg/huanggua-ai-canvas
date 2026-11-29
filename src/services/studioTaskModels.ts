import type { StudioEpisode, StudioModelDirectory, StudioModelKind, StudioProject, StudioVideoSpec } from '../types/studio';
import { selectStudioModel } from './studioModelSelection';

export const studioModelKinds = ['video', 'image', 'text'] as const;

export function studioTargets(project: StudioProject, owner: StudioEpisode) {
  const ids = new Set(owner.targetEpisodeIds ?? [owner.id]);
  return project.episodes.filter(e => ids.has(e.id));
}

export function conflictingLocks(targets: StudioEpisode[], spec: StudioVideoSpec) {
  return targets.filter(e => e.nativeVideoResolution && !spec.seconds_by_resolution?.[e.nativeVideoResolution]?.length);
}

export function videoSelectionContract(spec?: StudioVideoSpec) {
  if (!spec) return '';
  const durations = Object.entries(spec.seconds_by_resolution ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([spec.spec_status, spec.default_resolution, durations]);
}

/** Keep withdrawn explicit choices visible for review before the next submission. */
export function taskModel(episode: StudioEpisode, kind: StudioModelKind, ids: string[], entries?: StudioModelDirectory[StudioModelKind]) {
  return episode.pickedModels?.[kind] || selectStudioModel(episode.models?.[kind], ids, entries);
}

export function modelFamilies(ids: string[], entries: StudioModelDirectory[StudioModelKind]) {
  type Item = { id: string; label: string; hint?: string; recommended?: boolean };
  const groups = new Map<string, { key: string; name: string; variants: boolean; items: Item[] }>();
  for (const id of new Set(ids)) {
    const entry = entries?.[id];
    const family = entry?.family;
    const key = family ? 'family:' + family.id : 'model:' + id;
    const group = groups.get(key) ?? {
      key, name: family?.name || entry?.display_name || id, variants: Boolean(family), items: [],
    };
    group.items.push({ id, label: family?.variant || group.name, hint: family?.description, recommended: family?.recommended });
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function displayModel(id: string | undefined, entries: StudioModelDirectory[StudioModelKind]) {
  const item = id ? entries?.[id] : undefined;
  return item?.family ? item.family.name + ' · ' + item.family.variant : item?.display_name || id;
}
