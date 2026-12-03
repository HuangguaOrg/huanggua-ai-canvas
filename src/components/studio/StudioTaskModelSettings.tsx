import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ChevronLeft, ChevronRight, Clapperboard, Image, SlidersHorizontal, Type, X } from 'lucide-react';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { useT } from '../../i18n';
import { conflictingLocks, displayModel, modelFamilies, studioModelKinds, studioTargets, videoSelectionContract } from '../../services/studioTaskModels';
import { studioWorkspace, workspaceError } from '../../services/studioWorkspaceService';
import { useAppStore } from '../../store/useAppStore';
import type { StudioEpisode, StudioModelKind, StudioProject, StudioVideoSpec } from '../../types/studio';
import { calcAnchoredPosition } from '../../utils/popupPosition';
import HuangguaModelRefreshButton from '../account/HuangguaModelRefreshButton';
import StudioVideoModelPicker from './StudioVideoModelPicker';
import StudioModelList from './StudioModelList';
import StudioAudioModelSettings from './StudioAudioModelSettings';
import './studioTaskModelSettings.css';

const titles = { video: '视频模型', image: '图片模型', text: '文本模型' };
const icons = { video: Clapperboard, image: Image, text: Type };
type Panel = 'home' | 'range' | 'list' | 'variants' | 'resolution' | 'conflict' | 'speech' | 'music';
interface Props {
  project: StudioProject; owner: StudioEpisode; available: Record<StudioModelKind, string[]>;
  selected: Record<string, string>; mixed: StudioModelKind[]; returnToComposer: () => void;
}

export default function StudioTaskModelSettings({ project, owner, available, selected, mixed, returnToComposer }: Props) {
  const t = useT();
  const reducedMotion = useReducedMotion();
  const directory = useAppStore(s => s.studioModelDirectory);
  const specs = useAppStore(s => s.studioVideoSpecs);
  const accountEpoch = useAppStore(s => s.studioEpoch);
  const refreshError = useAppStore(s => s.studioModelRefreshError || s.studioConnectionError);
  const imageUnavailable = useAppStore(s => s.studioImageDirectoryUnavailable);
  const edit = useAppStore(s => s.editStudioEpisode);
  const setModel = useAppStore(s => s.setStudioTaskModel);
  const targets = studioTargets(project, owner);
  const targetIds = targets.map(e => e.id);
  const targetSettings = JSON.stringify(targets.map(e => [e.id, e.nativeVideoResolution]));
  const [page, setPage] = useState<Panel | null>(null);
  const [kind, setKind] = useState<StudioModelKind>('video');
  const [familyKey, setFamilyKey] = useState<string | null>(null);
  const [compatibleOnly, setCompatibleOnly] = useState(false);
  const [pending, setPending] = useState<StudioVideoSpec>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draftIds, setDraftIds] = useState<string[]>([]);
  const trigger = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const review = useRef<{ id: string; contract: string; epoch: number; targets: string } | null>(null);
  const menuId = useId();
  const visible = page !== null;
  const close = () => { review.current = null; setPage(null); setBusy(false); setError(''); setPending(undefined); };
  const back = () => {
    review.current = null; setBusy(false); setError(''); setPending(undefined);
    setPage(page === 'variants' || page === 'resolution' || page === 'conflict' ? 'list' : 'home');
  };
  useDialogFocus(visible, box, close, { zIndex: 465 });
  useEffect(() => () => { review.current = null; }, []);
  useEffect(() => {
    const active = review.current;
    if (!active) return;
    // Background refreshes replace catalog objects even when the reviewed option is unchanged.
    const sameScope = accountEpoch === active.epoch && targetSettings === active.targets;
    const allowed = available.video.includes(active.id);
    if (sameScope && allowed && active.contract === videoSelectionContract(specs[active.id])) return;
    review.current = null;
    setBusy(false); setPending(undefined); setPage(sameScope ? 'list' : 'home');
    if (!sameScope) { setError(''); return; }
    setError(t(allowed ? '模型规格已更新，请重新选择。' : '原模型或档位已下架，请重新选择。'));
  }, [accountEpoch, targetSettings, available.video, specs, t]);
  useLayoutEffect(() => {
    if (!visible || !trigger.current || !box.current) return;
    const anchor = trigger.current, panel = box.current;
    const sidebar = anchor.closest('aside');
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const bounds = sidebar?.getBoundingClientRect();
      const right = bounds?.right ?? window.innerWidth;
      panel.style.maxWidth = Math.max(0, (bounds?.width ?? window.innerWidth) - 16) + 'px';
      const size = panel.getBoundingClientRect();
      const pos = calcAnchoredPosition({ left: Math.min(a.left, right - size.width - 8), top: a.top, bottom: a.bottom }, size.width, size.height, 6);
      panel.style.left = pos.left + 'px'; panel.style.top = pos.top + 'px';
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel); observer.observe(anchor);
    if (sidebar) observer.observe(sidebar);
    const outside = (event: PointerEvent) => {
      if (!panel.contains(event.target as Node) && !anchor.contains(event.target as Node)) close();
    };
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [visible]);
  useEffect(() => {
    if (page) (box.current?.querySelector<HTMLElement>('[data-page-focus]') ?? box.current)?.focus({ preventScroll: true });
  }, [page]);
  const selectKind = (next: StudioModelKind) => {
    setKind(next); setCompatibleOnly(false); setFamilyKey(null); setError(''); setPage('list');
  };
  const commit = (id: string, locks?: Record<string, string | null>) => {
    setModel(project.id, targetIds, kind, id, locks);
    close(); requestAnimationFrame(returnToComposer);
  };
  const choose = async (id: string) => {
    if (!available[kind].includes(id) || !targetIds.length) return;
    if (kind !== 'video') { commit(id); return; }
    const ticket = { id, contract: videoSelectionContract(specs[id]), epoch: accountEpoch, targets: targetSettings };
    review.current = ticket;
    setBusy(true); setError('');
    try {
      const { spec } = await studioWorkspace<{ spec: StudioVideoSpec | null }>(
        { projectId: project.id, episodeId: owner.id }, 'video_spec', { id });
      if (ticket !== review.current) return;
      if (!spec || spec.id !== id || spec.spec_status === 'unknown') {
        setError(t('此模型暂无可用规格，请刷新模型或更换模型。分镜已保留。')); return;
      }
      if (conflictingLocks(targets, spec).length) { setPending(spec); setPage('conflict'); }
      else commit(id);
    } catch (e) { if (ticket === review.current) setError(t(workspaceError(e))); }
    finally { if (ticket === review.current) setBusy(false); }
  };
  const current = selected[kind];
  const spec = specs[selected.video];
  const locks = new Set(targets.map(e => e.nativeVideoResolution || ''));
  const first = targets[0], last = targets.at(-1);
  const consecutive = first && last && project.episodes.indexOf(last) - project.episodes.indexOf(first) + 1 === targets.length;
  const range = targets.length <= 2 ? targets.map(e => e.name).join('、') : consecutive ? first.name + ' – ' + last.name
    : first.name + '… · ' + t('{count} 集', { count: targets.length });
  const saved = owner.submission || owner.lastTask;
  const ids = compatibleOnly ? available.video.filter(id => specs[id] && !conflictingLocks(targets, specs[id]).length) : available[kind];
  const family = page === 'variants' ? modelFamilies(ids, directory[kind]).find(f => f.key === familyKey) : undefined;
  const audioPage = page === 'home' || page === 'speech' || page === 'music' ? page : null;
  const header = page === 'home' ? t('模型设置') : page === 'range' ? t('选择制作范围') : page === 'variants' ? family?.name || t('档位')
    : page === 'resolution' ? t('素材分辨率') : page === 'conflict' ? t('分辨率需要确认') : page === 'speech' ? t('语音模型') : page === 'music' ? t('音乐模型') : t(titles[kind]);
  return <>
    <button ref={trigger} type="button" className="ui-btn ui-btn--ghost ui-btn--sm min-w-0 px-2" aria-haspopup="dialog"
      aria-expanded={visible} aria-controls={visible ? menuId : undefined} onClick={() => visible ? close() : setPage('home')}>
      <SlidersHorizontal size={13} aria-hidden="true"/><span className="truncate">{t('模型设置')}</span>
    </button>
    {typeof document !== 'undefined' && createPortal(<AnimatePresence>{visible &&
      <motion.div key="settings" initial={{ opacity: 0, y: reducedMotion ? 0 : 3 }} animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: reducedMotion ? 0 : 2, pointerEvents: 'none' }} transition={{ duration: reducedMotion ? 0 : 0.1 }}
        ref={box} id={menuId} role="dialog" tabIndex={-1} aria-label={header} className="studio-model-popup ui-menu ui-scroll">
      <div className="studio-model-heading">
        {page !== 'home' && <button type="button" aria-label={t('返回')} onClick={back}><ChevronLeft size={15}/></button>}
        <strong className="min-w-0 flex-1 truncate">{header}</strong>
        <button type="button" aria-label={t('关闭')} onClick={close}><X size={14}/></button>
      </div>
      {page === 'home' && <>
        <button type="button" className="studio-model-row" data-page-focus onClick={() => { setDraftIds(targetIds); setPage('range'); }}>
          <span>{t('本次生成')}</span><span className="studio-model-value" title={targets.map(e => e.name).join('、')}>{range}</span><ChevronRight size={12}/>
        </button>
        {studioModelKinds.map(k => { const Icon = icons[k]; const value = selected[k];
          const label = mixed.includes(k) ? t('各集不同，点选统一') : displayModel(value, directory[k]) || t(available[k].length ? '选择档位' : '暂无可用模型');
          return <button type="button" key={k} className="studio-model-row" onClick={() => selectKind(k)}>
            <Icon size={14}/><span>{t(titles[k])}</span><span className="studio-model-value" title={label}>{label}</span>
            {value && !available[k].includes(value) && <small>{t('已下架')}</small>}<ChevronRight size={12}/>
          </button>;
        })}
      </>}
      {audioPage && <StudioAudioModelSettings key={accountEpoch + '/' + audioPage} page={audioPage}
        scope={{ projectId: project.id, episodeId: owner.id }} onNavigate={setPage} />}
      {(page === 'speech' || page === 'music') && <HuangguaModelRefreshButton />}
      {page === 'home' && saved && <details className="px-1 pt-1"><summary className="cursor-pointer text-canvas-text-secondary">
          {t(owner.submission ? '已排队或待确认的设置' : '查看上次提交的设置')}</summary>
          <p>{saved.targets?.map(target => [target.title, target.resolvedVideoResolution || target.nativeVideoResolution].filter(Boolean).join(' · ')).join('、') || owner.name}</p>
          {studioModelKinds.filter(k => saved.models[k]).map(k => <p key={k}>{t(titles[k])} · {displayModel(saved.models[k], directory[k])}</p>)}
        </details>}
      {page === 'range' && <>
        {project.episodes.map(e => <label key={e.id} className="studio-model-row"><input type="checkbox" checked={draftIds.includes(e.id)}
          onChange={event => setDraftIds(event.target.checked ? [...draftIds, e.id] : draftIds.filter(id => id !== e.id))}/>{e.name}</label>)}
        <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={!draftIds.length}
          onClick={() => { edit(owner.id, { targetEpisodeIds: draftIds }); setPage('home'); }}>{t('使用所选分集')}</button>
      </>}
      {(page === 'list' || page === 'variants') && <>
        {compatibleOnly && <button className="ui-btn ui-btn--sm" onClick={() => setCompatibleOnly(false)}>{t('显示全部模型')}</button>}
        {kind === 'image' && imageUnavailable && <p role="status">{t('图片目录暂不可读，刷新后可重新选档。')}</p>}
        <StudioModelList key={kind} ids={ids} entries={directory[kind]} current={current} filtered={compatibleOnly} busy={busy || (kind === 'image' && imageUnavailable)}
          familyKey={page === 'variants' ? familyKey : null} onChoose={id => void choose(id)}
          onFamily={key => { setFamilyKey(key); setError(''); setPage('variants'); }}/>
        {page === 'list' && kind === 'video' && current && available.video.includes(current) && (spec?.default_resolution || [...locks].some(Boolean)) &&
          <button type="button" className="studio-model-row" onClick={() => { setError(''); setPage('resolution'); }} disabled={busy}>
            {t('素材分辨率')}<small>{locks.size === 1 && !locks.has('') ? [...locks][0] : locks.size > 1 ? t('各集分别设置') : spec?.default_resolution}</small><ChevronRight size={12}/>
          </button>}
        {page === 'list' && <HuangguaModelRefreshButton />}
      </>}
      {page === 'resolution' && <StudioVideoModelPicker targets={targets} spec={spec} onChange={size => commit(current, Object.fromEntries(targetIds.map(id => [id, size])))}/>}
      {page === 'conflict' && pending && <>
        <p>{t('以下分集的锁定分辨率不适用于 {model}', { model: pending.display_name })}</p>
        <ul>{conflictingLocks(targets, pending).map(e => <li key={e.id}>{e.name} · {e.nativeVideoResolution}</li>)}</ul>
        <button type="button" className="studio-model-row" onClick={() => commit(pending.id, Object.fromEntries(conflictingLocks(targets, pending).map(e => [e.id, null])))}>
          {t('仅这些集改为跟随模型')}{pending.default_resolution && ' · ' + pending.default_resolution}</button>
        <button type="button" className="studio-model-row" onClick={() => { back(); setCompatibleOnly(true); }}>{t('保留锁定，选择兼容模型')}</button>
      </>}
      {(busy || error || refreshError) && <p role="status" aria-live="polite">{busy ? t('正在核对模型规格…') : error || t(workspaceError(refreshError))}</p>}
    </motion.div>}</AnimatePresence>, document.body)}
  </>;
}
