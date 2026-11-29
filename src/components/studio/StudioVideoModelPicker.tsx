import { Check } from 'lucide-react';
import { useT } from '../../i18n';
import { conflictingLocks } from '../../services/studioTaskModels';
import type { StudioEpisode, StudioVideoSpec } from '../../types/studio';

/** Native footage resolution; export dimensions are edited in project settings. */
export default function StudioVideoModelPicker({ targets, spec, onChange }: {
  targets: StudioEpisode[]; spec?: StudioVideoSpec; onChange: (size: string | null) => void;
}) {
  const t = useT();
  const sizes = Object.keys(spec?.seconds_by_resolution ?? {});
  const locks = new Set(targets.map(e => e.nativeVideoResolution || ''));
  return <>
    <button type="button" className="studio-model-row" aria-pressed={locks.size === 1 && locks.has('')} onClick={() => onChange(null)}>
      <span>{t('跟随模型（推荐）')}{spec?.default_resolution && ' · ' + spec.default_resolution}</span>
      {locks.size === 1 && locks.has('') && <Check size={14} aria-label={t('已选')} />}
    </button>
    {sizes.map(size => <button type="button" key={size} className="studio-model-row" aria-pressed={locks.size === 1 && locks.has(size)} onClick={() => onChange(size)}>
      <span>{t('锁定 {size}', { size })}</span>
      <small>{durationRanges(spec?.seconds_by_resolution?.[size] ?? [])}</small>
      {locks.size === 1 && locks.has(size) && <Check size={14} aria-label={t('已选')} />}
    </button>)}
    {spec && conflictingLocks(targets, spec).length > 0 && <p role="status">{t('所选模型不支持部分分集已锁定的分辨率。')}</p>}
  </>;
}

function durationRanges(seconds: number[]) {
  const ranges: number[][] = [];
  for (const value of [...new Set(seconds)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && value === last[1] + 1) last[1] = value;
    else ranges.push([value, value]);
  }
  return ranges.length ? ranges.map(([min, max]) => min === max ? min : min + '–' + max).join(' / ') + ' s' : '';
}
