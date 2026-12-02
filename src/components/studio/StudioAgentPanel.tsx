import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ImagePlus,
  Loader2,
  PanelRightClose,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Square,
} from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { useT } from '../../i18n';
import type { StudioAttachment, StudioEpisode, StudioProject, StudioQuestion } from '../../types/studio';
import ChatMarkdown, { type ChatMarkdownLink } from '../chat/ChatMarkdown';
import { StudioChatImagePreview, StudioChatMedia } from './StudioChatMedia';
import { resolveStudioChatMedia, type StudioChatMediaSource } from './studioChatMediaSource';
import { StudioAudioOrders } from './StudioAudioOrders';
import StudioVideoSchedule from './StudioVideoSchedule';
import StudioVideoBatchCard, { type StudioBatchNavigation } from './StudioVideoBatchCard';
import StudioTaskModelSettings from './StudioTaskModelSettings';
import { studioModelKinds, studioTargets, taskModel } from '../../services/studioTaskModels';
import StudioSessions, { StudioSessionHeaderActions } from './StudioSessions';
import StudioAttachments, { type AttachmentHandle } from './StudioAttachments';
import StudioMessageQueue from './StudioMessageQueue';
import { studioWorkspace, workspaceError } from '../../services/studioWorkspaceService';
import { useWorkspaceQuery } from './useWorkspaceQuery';
import { hasProjectStyleConfigured } from './styleTemplates';
import {
  formatStudioTaskType, productionStatusLabel, studioTaskCounts,
  groupStudioChatTurns,
  summarizeActionSteps,
  type StudioToolStep,
} from './studioChatFormatter';

const QUICK_PROMPTS = [
  '拆解所选分集的分镜脚本与剧情规划',
  '提取并生成所选分集的角色与场景资产图',
  '按当前分镜脚本提交生成视频',
];

export default function StudioAgentPanel({
  project,
  episode,
  isOpen,
  onClose,
  onNavigate,
}: {
  project: StudioProject;
  episode: StudioEpisode;
  isOpen: boolean;
  onClose: () => void;
  onNavigate: StudioBatchNavigation;
}) {
  const t = useT();
  const state = useAppStore(
    useShallow(s => ({
      connection: s.studioConnection,
      error: s.studioConnectionError,
      models: s.studioModels,
      directory: s.studioModelDirectory,
      videoModels: s.studioVideoModelsByMode,
      historyLimit: s.studioHistoryLimits[`${project.id}/${episode.id}`] ?? 100,
      execution: s.studioExecutions[`${project.id}/${episode.id}`],
      submitting: s.studioSubmitting[`${project.id}/${episode.id}`],
      armed: s.studioDeferredIds?.[`${project.id}/${episode.id}`] === episode.submission?.requestId,
      connect: s.connectStudio,
      run: s.runStudio,
      control: s.controlStudio,
      edit: s.editStudioEpisode,
    })),
  );

  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [rewriteBusy, setRewriteBusy] = useState(false);
  const [rewriteError, setRewriteError] = useState('');
  const [imagePreview, setImagePreview] = useState<{
    media: StudioChatMediaSource;
    sessionId: string | null | undefined;
  }>();

  const artifacts = state.execution?.artifacts;
  const mediaArtifacts = useMemo(() => new Map(artifacts?.map(a => [a.name, a])), [artifacts]);
  const executionProject = state.execution?.project;
  const sessionId = state.execution?.sessionId;
  const viewImage = useCallback((media: StudioChatMediaSource) => {
    setImagePreview({ media, sessionId });
  }, [sessionId]);
  const renderMediaLink = useCallback((link: ChatMarkdownLink) => {
    const media = resolveStudioChatMedia(link, executionProject, mediaArtifacts);
    return media && <StudioChatMedia key={media.url} media={media} onViewImage={viewImage} />;
  }, [executionProject, mediaArtifacts, viewImage]);

  const scope = { projectId: project.id, episodeId: episode.id };
  const projectQuery = useWorkspaceQuery<{
    project?: { style_template_id?: string | null; style_image?: string | null; style?: string | null } | null;
  }>(scope, 'project', undefined, isOpen);
  const styleMissing =
    projectQuery.data !== undefined && !hasProjectStyleConfigured(projectQuery.data.project, project.styleTemplateId);

  const attachmentInput = useRef<AttachmentHandle>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 58), 168)}px`;
  }, [episode.agentBrief]);

  const beginRewrite = async (id: string) => {
    const hasDraft = () => {
      const current = useAppStore
        .getState()
        .studioDraft.projects.find(p => p.id === project.id)
        ?.episodes.find(e => e.id === episode.id);
      return !!current && (!!current.agentBrief.trim() || !!current.attachments?.length);
    };
    if (hasDraft()) {
      setRewriteError('输入框中有未发送草稿，请先发送或清空后再改写历史消息。');
      return;
    }
    setRewriteBusy(true);
    setRewriteError('');
    try {
      const result = await studioWorkspace<{ text: string; attachments: StudioAttachment[] }>(
        scope,
        'message_attachments',
        { id },
      );
      const store = useAppStore.getState();
      if (store.studioDraft.projectId !== project.id || store.studioDraft.episodeId !== episode.id) return;
      if (hasDraft()) {
        setRewriteError('已保留你正在编辑的草稿，请先发送或清空后再改写。');
        return;
      }
      store.editStudioEpisode(episode.id, { agentBrief: result.text, rewriteAnchor: id });
      store.setStudioAttachments(project.id, episode.id, result.attachments);
      textareaRef.current?.focus();
    } catch (e) {
      setRewriteError(workspaceError(e));
    } finally {
      setRewriteBusy(false);
    }
  };

  const available = {
    video: state.videoModels[project.generationMode ?? 'storyboard'] ?? [],
    image: state.models.image ?? [],
    text: state.models.text ?? [],
  };
  const targets = studioTargets(project, episode);
  const selected: Record<string, string> = {};
  const mixed = studioModelKinds.filter(kind => {
    const choices = new Set(targets.map(e => taskModel(e, kind, available[kind], state.directory?.[kind])));
    if (choices.size === 1) {
      const [id] = choices;
      if (id) selected[kind] = id;
    }
    return choices.size > 1;
  });
  const missing = studioModelKinds.some(kind => selected[kind] && !available[kind].includes(selected[kind]));
  const needsVariant = studioModelKinds.some(kind => available[kind].length && !selected[kind]);
  const selectionIssue = !targets.length ? '请先选择本次制作的分集。' : mixed.length ? '所选分集的模型不同，请在模型设置中统一。'
    : missing ? '原模型或档位已下架，请重新选择。' : needsVariant ? '当前目录仅有特殊档位，请在模型设置中选档。' : '';
  const running = state.execution?.status === 'running' || Boolean(state.submitting);
  const tasks = state.execution?.tasks ?? [];
  const { active: activeTasks, completed: succeededTasksCount, total, showVideoLabel } = studioTaskCounts(tasks);
  const entries = useMemo(() => state.execution?.entries ?? [], [state.execution?.entries]);
  const turns = useMemo(
    () => groupStudioChatTurns(entries, state.execution?.draft, running),
    [entries, state.execution?.draft, running],
  );

  const batchFiles = useMemo(() => new Map(artifacts?.map(file => [file.id, file])), [artifacts]);
  const pending = state.execution?.pendingVideo;
  const readOnly = !!state.execution?.supersededBy;
  const batches = state.execution?.videoBatches ?? [];
  const turnKeys = new Map<string, string>();
  for (const [index, turn] of turns.entries()) {
    const reply = turns[index + 1];
    turnKeys.set(turn.key, turn.kind === 'user' && reply?.kind === 'assistant' ? reply.key : turn.key);
    if (turn.kind === 'assistant') for (const id of turn.entryIds ?? []) turnKeys.set(id, turn.key);
  }
  const inChat = (item: { sessionId?: string | null; anchorEntryId?: string }) =>
    !!sessionId && item.sessionId === sessionId && !!item.anchorEntryId && turnKeys.has(item.anchorEntryId);
  const batchCard = (batch: (typeof batches)[number]) =>
    <StudioVideoBatchCard key={batch.requestId} batch={batch} scope={scope} artifacts={batchFiles}
      reference={project.generationMode === 'reference_video'} onNavigate={onNavigate} readOnly={readOnly} />;
  const looseBatches = batches.filter(b => (!b.sessionId || b.sessionId === sessionId) && !inChat(b));
  const estimatePending = pending && pending.billing_mode === 'estimate_only' && !batches.some(b => b.requestId === pending.request_id) && !readOnly ? pending : undefined;
  const loosePending = estimatePending && (!estimatePending.sessionId || estimatePending.sessionId === sessionId) && !inChat(estimatePending);
  const anchoredBatches = new Map<string, typeof batches>();
  for (const batch of batches) {
    const key = batch.anchorEntryId && turnKeys.get(batch.anchorEntryId);
    if (!key || !sessionId || batch.sessionId !== sessionId) continue;
    const row = anchoredBatches.get(key);
    if (row) row.push(batch);
    else anchoredBatches.set(key, [batch]);
  }
  const outcomeKey = [...anchoredBatches.values()].flat().map(b =>
    [b.requestId, ...b.shots.filter(s => s.status === 'failed' || !!(s.artifactId && batchFiles.get(s.artifactId)?.imported)).map(s => s.id)].join('/')).join('|');
  const [readingHistory, setReadingHistory] = useState<{ sessionId?: string | null; outcomeKey: string }>();
  const pendingCard = estimatePending && <StudioVideoSchedule key={estimatePending.request_id} scope={scope} pending={estimatePending}
    label={estimatePending.resumeConfirmed ? '继续原批次' : '生成所选镜头'} />;
  const addBatchCards = (anchor: string) => <>
    {anchoredBatches.get(anchor)?.map(batchCard)}
    {estimatePending && inChat(estimatePending) && turnKeys.get(estimatePending.anchorEntryId!) === anchor && pendingCard}
  </>;
  const latestKey = JSON.stringify([turns.length, turns.at(-1), running, batches.map(b => [b.requestId, b.shots.map(s => [s.status,s.artifactId])]), estimatePending?.request_id]);
  useLayoutEffect(() => {
    if (isOpen && flow.current && following.current) {
      flow.current.scrollTop = flow.current.scrollHeight;
    }
  }, [latestKey, isOpen]);

  const attachments = episode.attachments ?? [];
  const cannotSend =
    state.connection !== 'ready' ||
    styleMissing ||
    Boolean(selectionIssue) ||
    Boolean(state.execution?.supersededBy) ||
    Boolean(state.submitting) ||
    attachmentBusy ||
    rewriteBusy ||
    Boolean(episode.submission) ||
    attachments.length > 5 ||
    (!episode.agentBrief.trim() && !attachments.length);

  const statusText = running
    ? '执行中'
    : state.connection === 'ready'
      ? '已就绪'
      : state.connection === 'connecting'
        ? '连接中'
        : '未连接';
  const statusDotClass = running
    ? 'is-running animate-pulse'
    : state.error || state.execution?.error
      ? 'is-error'
      : state.connection === 'ready'
        ? 'is-ready'
        : '';

  const rewriteDisabled =
    rewriteBusy ||
    attachmentBusy ||
    Boolean(state.execution?.supersededBy) ||
    running ||
    Boolean(episode.submission) ||
    Boolean(state.execution?.queued?.length) ||
    Boolean(state.execution?.questions.length);

  return (
    <aside className="studio-agent flex min-h-0 flex-col bg-canvas-surface" aria-label={t('短剧 Agent')}>
      <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-canvas-border px-2.5">
        <button
          type="button"
          className="ui-btn ui-btn--ghost ui-btn--sm px-1.5"
          title={t('收起 Agent')}
          aria-label={t('收起 Agent')}
          onClick={onClose}
        >
          <PanelRightClose size={15} />
        </button>
        <span className="min-w-0 flex-1 truncate text-xs font-semibold" title={`${project.name} · ${episode.name}`}>
          {episode.name} · Agent
        </span>
        <span role="status" className="inline-flex items-center gap-1.5 px-1 text-[11px] text-canvas-text-muted">
          <span className={`studio-status-dot ${statusDotClass}`} />
          {t(statusText)}
        </span>
        {(state.connection !== 'ready' || state.error || state.execution?.error) && (
          <button
            type="button"
            className="ui-btn ui-btn--ghost ui-btn--sm px-1.5"
            title={t('重新连接执行服务')}
            aria-label={t('连接执行服务')}
            disabled={state.connection === 'connecting'}
            onClick={() => void state.connect()}
          >
            <RefreshCw size={13} className={state.connection === 'connecting' ? 'animate-spin' : ''} />
          </button>
        )}
        <StudioSessionHeaderActions
          scope={scope}
          disabled={running || Boolean(episode.submission)}
          open={sessionsOpen}
          onToggle={() => setSessionsOpen(v => !v)}
        />
      </header>

      <StudioSessions scope={scope} disabled={running || Boolean(episode.submission)} open={sessionsOpen} />

      <div
        ref={flow}
        className="ui-scroll min-h-0 flex-1 space-y-3.5 overflow-y-auto px-3.5 py-3"
        aria-label={t('Agent 对话')}
        onScroll={() => {
          const el = flow.current;
          if (isOpen && el) {
            const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            if (!nearEnd && following.current) setReadingHistory({ sessionId, outcomeKey });
            if (nearEnd && !following.current) setReadingHistory(undefined);
            following.current = nearEnd;
          }
        }}
      >
        {!turns.length && (
          <div className="flex min-h-56 flex-col items-center justify-center gap-3 px-2 py-6 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-canvas-border bg-canvas-card text-[var(--brand-light)]">
              <Bot size={20} />
            </div>
            <div className="space-y-1">
              <h2 className="text-xs font-semibold">{t('一起完成这一集')}</h2>
              <p className="max-w-[260px] text-[11px] leading-5 text-canvas-text-muted">
                {t('描述制作要求，Agent 会按所选分集处理剧本、资产和视频。')}
              </p>
            </div>
            <div className="mt-1 flex flex-wrap justify-center gap-1.5">
              {QUICK_PROMPTS.map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  className="ui-btn ui-btn--sm text-[11px]"
                  onClick={() => {
                    state.edit(episode.id, { agentBrief: prompt });
                    textareaRef.current?.focus();
                  }}
                >
                  <Sparkles size={11} className="text-[var(--brand-light)]" />
                  <span>{prompt}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {state.execution?.hasOlder &&
          (state.historyLimit < 1000 ? (
            <div className="flex justify-center">
              <button
                type="button"
                className="ui-btn ui-btn--ghost ui-btn--sm text-[11px]"
                onClick={() => {
                  following.current = false;
                  useAppStore.getState().loadMoreStudioHistory(`${project.id}/${episode.id}`);
                }}
              >
                加载更早对话
              </button>
            </div>
          ) : (
            <p className="text-center text-[11px] text-canvas-text-muted">
              已显示最近 1000 条对话，更早记录仍保存在本机。
            </p>
          ))}

        {turns.map(turn => {
          if (turn.kind === 'user') {
            if (turn.isQuestionAnswer) {
              return (
                <div key={turn.key} className="flex justify-end">
                  <div className="studio-qa-chip inline-flex items-center gap-1.5 text-[11px]">
                    <Check size={11} className="shrink-0 text-[var(--success-text)]" />
                    <span className="truncate">{turn.texts.join(' · ')}</span>
                  </div>
                </div>
              );
            }
            return (
              <Fragment key={turn.key}><article className="group flex flex-col items-end gap-1">
                <div className="studio-user-bubble space-y-2 text-xs leading-6">
                  {turn.images.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {turn.images.map((href, idx) => (
                        <span key={idx} className="min-w-0">
                          {renderMediaLink({ href, label: t('图片'), image: true })}
                        </span>
                      ))}
                    </div>
                  )}
                  {turn.texts.map((txt, idx) => (
                    <ChatMarkdown key={idx} value={txt} renderLink={renderMediaLink} />
                  ))}
                </div>
                {turn.rewritable && turn.uuid && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-canvas-text-muted opacity-70 transition-opacity hover:bg-canvas-hover hover:text-canvas-text focus:opacity-100 disabled:pointer-events-none disabled:opacity-30 sm:opacity-0 sm:group-hover:opacity-100"
                    disabled={rewriteDisabled}
                    onClick={() => void beginRewrite(turn.uuid!)}
                  >
                    <RotateCcw size={10} />
                    <span>从此处改写</span>
                  </button>
                )}
              </article>{addBatchCards(turn.key)}</Fragment>
            );
          }

          const showStandaloneThinking =
            turn.isActivelyWorking &&
            !(estimatePending?.anchorEntryId && turnKeys.get(estimatePending.anchorEntryId) === turn.key) &&
            turn.actionSteps.length === 0 &&
            !turn.blocks.some(b => b.type === 'text' && b.isDraft);

          return (
            <Fragment key={turn.key}><article className="space-y-2 pr-1 text-xs">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-canvas-text-muted">
                <Bot size={12} className="text-[var(--brand-light)]" />
                <span>{t('黄瓜 AI')}</span>
              </div>

              {turn.actionSteps.length > 0 && (
                <AssistantStepGroup
                  steps={turn.actionSteps}
                  active={turn.isActivelyWorking && turn.blocks.length === 0}
                />
              )}

              {turn.blocks.map((block, idx) => {
                if (block.type === 'image') {
                  return (
                    <div key={idx}>
                      {renderMediaLink({ href: block.url, label: t('生成预览'), image: true })}
                    </div>
                  );
                }
                if (block.isError) {
                  return (
                    <p key={idx} role="alert" className="ui-alert text-xs leading-5">
                      {block.text}
                    </p>
                  );
                }
                return <ChatMarkdown key={idx} value={block.text} renderLink={renderMediaLink} />;
              })}

              {showStandaloneThinking && (
                <div className="studio-step-pill">
                  <Loader2 size={11} className="shrink-0 animate-spin text-[var(--brand-light)]" />
                  <span>{turn.plumbingHint ? `正在${turn.plumbingHint}…` : '正在分析与规划…'}</span>
                </div>
              )}
            </article>{addBatchCards(turn.key)}</Fragment>
          );
        })}
        {isOpen && sessionId && <StudioAudioOrders key={sessionId} scope={scope} session={sessionId} artifacts={artifacts ?? []} readOnly={readOnly} />}
      </div>

      {readingHistory && readingHistory.sessionId === sessionId && outcomeKey && outcomeKey !== readingHistory.outcomeKey &&
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm self-end" onClick={() => {
          const cards = flow.current?.querySelectorAll('[data-studio-batch]');
          cards?.[cards.length - 1]?.scrollIntoView({ block: 'nearest' });
          setReadingHistory(undefined);
        }}>有新结果</button>}
      {pending && pending.billing_mode !== 'estimate_only' && !readOnly && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-canvas-border px-3 py-2 text-xs">
        <span>{pending.resumeConfirmed ? '上次已确认的分镜批次' : pending.kind === 'budget_amendment' ? '有镜头等待确认费用' : '分镜待核对'}</span>
        <StudioVideoSchedule key={pending.request_id} scope={scope} pending={pending}
          label={pending.resumeConfirmed ? '继续原批次' : '核对分镜与费用'} />
      </div>}
      {(tasks.length > 0 || looseBatches.length > 0 || loosePending) && (
        <details className="shrink-0 border-t border-canvas-border text-xs">
          <summary className="flex cursor-pointer select-none items-center gap-2 px-3.5 py-2 text-[11px] text-canvas-text-secondary hover:bg-canvas-hover/50">
            <ChevronDown size={12} className="shrink-0" />
            <span className="font-medium">{t('制作任务')}</span>
            <span className="ml-auto inline-flex items-center gap-1.5 text-canvas-text-muted">
              {activeTasks.length > 0 && (
                <>
                  <Loader2 size={11} className="animate-spin text-[var(--brand-light)]" />
                  <span>
                    {activeTasks.length} {t('执行中')}
                  </span>
                </>
              )}
              <span>{total ? `${showVideoLabel ? t('镜头视频') + ' ' : ''}${succeededTasksCount}/${total} ${t('已完成')}` : loosePending ? '待生成' : '批次记录'}</span>
            </span>
          </summary>
          <div className="ui-scroll max-h-36 space-y-1.5 overflow-y-auto px-3.5 pb-2.5">
            {loosePending && pendingCard}
            {looseBatches.map(batchCard)}
            {tasks.map(task => (
              <div
                className="flex items-center gap-2 rounded-md border border-canvas-border bg-canvas-card/40 px-2.5 py-1.5 text-[11px]"
                key={task.task_id}
              >
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-medium text-canvas-text">{formatStudioTaskType(task.task_type)}</span>
                  {task.resource_id ? <span className="text-canvas-text-muted"> · {task.resource_id}</span> : null}
                </span>
                {typeof task.progress === 'number' && task.status === 'running' && task.progress > 0 && task.progress < 100 && (
                  <span className="tabular-nums text-canvas-text-muted">{Math.round(task.progress)}%</span>
                )}
                <span
                  className={
                    task.status === 'succeeded'
                      ? 'text-[var(--success-text)]'
                      : task.status === 'failed'
                        ? 'text-[var(--danger-light)]'
                        : 'text-canvas-text-muted'
                  }
                >
                  {productionStatusLabel(task)}
                </span>
                {(task.cancellable ?? (task.status === 'queued')) && (
                  <button
                    type="button"
                    className="ui-btn ui-btn--ghost ui-btn--sm px-1.5 text-[10px]"
                    onClick={() => void state.control('cancel_task', { taskId: task.task_id })}
                  >
                    {t('取消')}
                  </button>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {state.connection === 'connecting' && (
        <p role="status" className="mx-3 my-1.5 text-[11px] text-canvas-text-muted">
          {t('正在准备本地短剧运行环境，首次启动可能需要一两分钟…')}
        </p>
      )}
      {(state.error || state.execution?.error) && (
        <p role="alert" className="ui-alert mx-3 my-1.5 text-xs">
          {workspaceError(state.error || state.execution?.error)}
        </p>
      )}

      {!!state.execution?.questions.length && (
        <div className="ui-scroll max-h-56 shrink-0 space-y-2 overflow-y-auto border-t border-canvas-border p-3">
          {state.execution.questions.map(question => (
            <Question
              key={question.question_id}
              value={question}
              onAnswer={answers => state.control('answer', { questionId: question.question_id, answers })}
            />
          ))}
        </div>
      )}

      {!!state.execution?.queued?.length && (
        <StudioMessageQueue
          scope={scope}
          messages={state.execution.queued}
          disabled={Boolean(state.submitting)}
          questionPending={Boolean(state.execution.questions.length)}
        />
      )}

      {episode.submission && !state.submitting && (
        <div className="flex items-center justify-between gap-2 border-t border-canvas-border bg-canvas-card/40 px-3 py-2 text-xs">
          <span className="text-canvas-text-secondary">{t(episode.submission.waitingForIdle
            ? state.armed ? '任务已排队，上一项结束后按提交时的模型执行。' : '本地保存了排队任务，请确认后继续。'
            : '上次提交结果待确认，可原样恢复请求。')}</span>
          {episode.submission.waitingForIdle && <button type="button" className="ui-btn ui-btn--sm shrink-0"
            onClick={() => { const store = useAppStore.getState();
              const pending = store.studioDraft.projects.find(p => p.id === project.id)?.episodes.find(e => e.id === episode.id)?.submission;
              if (pending?.waitingForIdle && !store.studioSubmitting[project.id + '/' + episode.id]) store.setStudioSubmission(project.id, episode.id, undefined);
            }}>{t('取消排队')}</button>}
          {(!episode.submission.waitingForIdle || !state.armed) && <button type="button" className="ui-btn ui-btn--primary ui-btn--sm shrink-0" onClick={() => void state.run(selected, true)}>
            {t('恢复提交')}
          </button>}
        </div>
      )}

      <div className="shrink-0 border-t border-canvas-border p-2.5">
        {activeTasks.length > 0 && !running && (
          <p role="status" className="mb-1.5 text-[11px] leading-5 text-canvas-text-muted">
            {t('后台生成任务进行中，完成后将自动同步到分镜与资源库。')}
          </p>
        )}

        {styleMissing && (
          <div
            role="alert"
            className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-xs"
          >
            <span className="leading-5">开始前请先选定画面风格模版或上传参考图。</span>
            <button
              type="button"
              className="ui-btn ui-btn--primary ui-btn--sm shrink-0"
              onClick={() => window.dispatchEvent(new Event('studio-navigate-style'))}
            >
              选择风格
            </button>
          </div>
        )}

        {rewriteError && (
          <p role="alert" className="ui-alert mb-2 text-xs">
            {rewriteError}
          </p>
        )}

        {state.execution?.supersededBy && (
          <p className="ui-alert mb-2 text-xs">当前查看的是改写前历史分支，请在右上角「会话历史」切回最新会话。</p>
        )}

        {episode.rewriteAnchor && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--brand-alpha-25)] bg-[var(--brand-alpha-10)] px-2.5 py-1.5 text-[11px]">
            <span>发送后将从所选消息创建新对话分支，原记录保留。</span>
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm shrink-0"
              onClick={() => state.edit(episode.id, { rewriteAnchor: undefined })}
            >
              取消改写
            </button>
          </div>
        )}

        <div
          className="ui-ai-input p-2.5"
          onDragOver={e => e.preventDefault()}
          onDrop={e => {
            e.preventDefault();
            void attachmentInput.current?.add(Array.from(e.dataTransfer.files));
          }}
        >
          <StudioAttachments
            ref={attachmentInput}
            scope={scope}
            attachments={attachments}
            disabled={Boolean(episode.submission)}
            onBusy={setAttachmentBusy}
          />

          <label className="sr-only" htmlFor="studio-brief">
            {t('制作要求')}
          </label>
          <textarea
            ref={textareaRef}
            id="studio-brief"
            rows={2}
            maxLength={20000}
            value={episode.agentBrief}
            onPaste={e => {
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void attachmentInput.current?.add(files);
              }
            }}
            onKeyDown={event => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                !cannotSend
              ) {
                event.preventDefault();
                following.current = true;
                void state.run(selected);
              }
            }}
            onChange={e => state.edit(episode.id, { agentBrief: e.target.value })}
            className="ui-input studio-agent-textarea w-full text-xs leading-5"
            placeholder={t('输入制作要求，如：先拆解分镜脚本（支持粘贴或拖入图片/视频）')}
          />

          <div className="mt-1.5 flex items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                className="ui-btn ui-btn--ghost ui-btn--sm shrink-0 px-2"
                title="添加本地参考图片或视频（最多 5 个，支持粘贴或拖入）"
                aria-label={t('上传本地图片或视频')}
                disabled={Boolean(episode.submission) || attachmentBusy || attachments.length >= 5}
                onClick={() => attachmentInput.current?.openPicker()}
              >
                <ImagePlus size={13} />
                {attachments.length > 0 && <span className="text-[10px] tabular-nums">{attachments.length}/5</span>}
              </button>

              {isOpen && <StudioTaskModelSettings key={project.id + '/' + episode.id} project={project} owner={episode}
                selected={selected} available={available} mixed={mixed}
                returnToComposer={() => textareaRef.current?.focus({ preventScroll: true })} />}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {running && (
                <button
                  type="button"
                  className="ui-btn ui-btn--sm"
                  onClick={() => void state.control('interrupt')}
                >
                  <Square size={11} />
                  <span>{t('停止')}</span>
                </button>
              )}
              <button
                type="button"
                className="ui-btn ui-btn--primary ui-btn--sm"
                disabled={cannotSend}
                onClick={() => {
                  following.current = true;
                  void state.run(selected);
                }}
              >
                <Send size={12} />
                <span>{t(episode.rewriteAnchor ? '改写并发送' : running ? '加入队列' : '发送')}{targets.length > 1 && ' · ' + t('{count} 集', { count: targets.length })}</span>
              </button>
            </div>
          </div>
        </div>

        {selectionIssue && <p role="status" className="mt-1 text-xs text-canvas-text-secondary">{t(selectionIssue)}</p>}

        <p className="mt-1.5 px-0.5 text-[10px] text-canvas-text-muted">
          {t('Ctrl+Enter 快捷发送 · 调用模型按量计费，生成资源自动保存至本地与资源库')}
        </p>
      </div>
      <StudioChatImagePreview
        image={isOpen && imagePreview?.sessionId === sessionId ? imagePreview?.media : undefined}
        onClose={() => setImagePreview(undefined)}
      />
    </aside>
  );
}

function AssistantStepGroup({ steps, active }: { steps: StudioToolStep[]; active: boolean }) {
  const [expanded, setExpanded] = useState(false);

  if (steps.length === 1) {
    const only = steps[0];
    return (
      <div className="studio-step-pill">
        {active ? (
          <Loader2 size={11} className="shrink-0 animate-spin text-[var(--brand-light)]" />
        ) : (
          <Check size={11} className="shrink-0 text-[var(--success-text)]" />
        )}
        <span className="truncate">
          {only.label}
          {only.count > 1 ? ` ×${only.count}` : ''}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        className="studio-step-pill text-left"
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
      >
        {active ? (
          <Loader2 size={11} className="shrink-0 animate-spin text-[var(--brand-light)]" />
        ) : (
          <Check size={11} className="shrink-0 text-[var(--success-text)]" />
        )}
        <span className="min-w-0 flex-1 truncate">
          {active ? `正在执行 · ${steps.at(-1)?.label}` : `已完成 ${steps.length} 步 · ${summarizeActionSteps(steps)}`}
        </span>
        {expanded ? <ChevronDown size={11} className="shrink-0" /> : <ChevronRight size={11} className="shrink-0" />}
      </button>
      {expanded && (
        <ol className="space-y-1 rounded-lg border border-canvas-border bg-canvas-card/40 px-3 py-2 text-[11px] text-canvas-text-secondary">
          {steps.map((step, i) => {
            const isCurrent = active && i === steps.length - 1;
            return (
              <li key={step.key} className="flex items-center gap-2">
                <span className="w-4 shrink-0 tabular-nums text-canvas-text-muted">{i + 1}.</span>
                <span className={`min-w-0 flex-1 truncate ${isCurrent ? 'font-medium text-canvas-text' : ''}`}>
                  {step.label}
                  {step.count > 1 ? ` ×${step.count}` : ''}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function Question({
  value,
  onAnswer,
}: {
  value: StudioQuestion;
  onAnswer: (answers: Record<string, string>) => Promise<void>;
}) {
  const t = useT();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="space-y-2.5 rounded-lg border border-[var(--brand-alpha-25)] bg-[var(--brand-alpha-08)] p-3"
      onSubmit={e => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        void onAnswer(answers).finally(() => setBusy(false));
      }}
    >
      {value.questions.map(q => (
        <fieldset className="space-y-2 text-xs" key={q.question}>
          <legend className="font-medium leading-5 text-canvas-text">{q.question}</legend>
          {!!q.options?.length && (
            <div className="flex flex-wrap gap-1.5">
              {q.options.map(option => {
                const chosen = (answers[q.question] ?? '').split(', ').filter(Boolean).includes(option.label);
                return (
                  <button
                    key={option.label}
                    type="button"
                    aria-pressed={chosen}
                    title={option.description}
                    className={`ui-btn ui-btn--sm ${chosen ? 'ui-btn--primary' : ''}`}
                    onClick={() =>
                      setAnswers(previous => {
                        const selected = (previous[q.question] ?? '').split(', ').filter(Boolean);
                        return {
                          ...previous,
                          [q.question]: q.multiSelect
                            ? (selected.includes(option.label)
                                ? selected.filter(x => x !== option.label)
                                : [...selected, option.label]
                              ).join(', ')
                            : option.label,
                        };
                      })
                    }
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          )}
          <input
            aria-label={q.question}
            required
            className="ui-input w-full text-xs"
            placeholder={t('选择上方选项，或直接输入补充说明…')}
            value={answers[q.question] ?? ''}
            onChange={e => setAnswers(s => ({ ...s, [q.question]: e.target.value }))}
          />
        </fieldset>
      ))}
      <div className="flex justify-end">
        <button className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy} type="submit">
          {t('确认并继续')}
        </button>
      </div>
    </form>
  );
}
