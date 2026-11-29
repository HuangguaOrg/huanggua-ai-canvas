import { Check, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../../i18n';
import { modelFamilies } from '../../services/studioTaskModels';
import type { StudioModelDirectory, StudioModelKind } from '../../types/studio';

interface Props {
  ids: string[]; entries: StudioModelDirectory[StudioModelKind]; current?: string; busy: boolean; filtered?: boolean;
  familyKey: string | null; onFamily: (key: string) => void; onChoose: (id: string) => void;
}

export default function StudioModelList({ ids, entries, current, busy, filtered: filtering, familyKey, onFamily, onChoose }: Props) {
  const t = useT();
  const [search, setSearch] = useState('');
  const groups = modelFamilies(ids, entries);
  if (familyKey) {
    const family = groups.find(g => g.key === familyKey);
    if (!family) return <p role="status">{t('原模型或档位已下架，请重新选择。')}</p>;
    return <>{family.items.map(item =>
      <button type="button" className="studio-model-row" key={item.id} aria-pressed={current === item.id} disabled={busy} onClick={() => onChoose(item.id)}>
        <span className="min-w-0 flex-1">{item.label}{item.hint && <small className="block">{item.hint}</small>}</span>
        {current === item.id && <Check size={14} aria-label={t('已选')}/>}
      </button>)}</>;
  }
  const query = search.trim().toLowerCase();
  const filtered = groups.filter(g => [g.name, ...g.items.flatMap(i => [i.label, i.id, ...(entries?.[i.id]?.aliases ?? [])])]
    .some(v => v.toLowerCase().includes(query)));
  return <>
    <input data-page-focus className="ui-input w-full text-xs" aria-label={t('搜索模型')} placeholder={t('搜索模型')} value={search} onChange={e => setSearch(e.target.value)}/>
    {!filtering && current && !ids.includes(current) && <p role="status">{t('原模型或档位已下架，请重新选择。')}</p>}
    {filtered.map(g => {
      const active = g.items.find(i => i.id === current);
      const recommended = g.items.filter(i => i.recommended);
      const pick = !g.variants ? g.items[0] : active ?? (recommended.length === 1 ? recommended[0] : undefined);
      return <div key={g.key} className="flex items-center gap-1">
        <button type="button" className="studio-model-row min-w-0 flex-1" disabled={busy}
          onClick={() => pick ? onChoose(pick.id) : onFamily(g.key)}>
          <span className="truncate" title={g.name}>{g.name}</span>
          {g.variants && (active || g.items.length === 1) && <small>{(active || g.items[0]).label}</small>}
          {active && <Check size={13} aria-label={t('已选')}/>}
        </button>
        {g.variants && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm"
          aria-label={t('{model} 的档位', { model: g.name })} onClick={() => onFamily(g.key)} disabled={busy}>
          {t('档位')}<ChevronRight size={12}/>
        </button>}
      </div>;
    })}
    {!filtered.length && <p>{t(query ? '没有匹配的模型' : '暂无可用模型')}</p>}
  </>;
}
