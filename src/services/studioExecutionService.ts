import { Channel, invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../store/useAppStore';
import type { StudioArtifact, StudioChatFrame, StudioEpisode, StudioExecution } from '../types/studio';
import { studioTargets } from './studioTaskModels';
import { importStudioArtifact, isStudioArtifactAvailable } from './fileService';

function studioPayload(operation: string, payload: Record<string, unknown>) {
  const project = useAppStore.getState().studioDraft.projects.find(p => p.id === payload.projectId);
  const episode = project?.episodes.find(e => e.id === payload.episodeId);
  const needsSource = operation === 'workspace' && ['initialize', 'blank_script', 'source_save', 'plan_generate', 'review_confirm', 'prompts_generate'].includes(String(payload.action));
  return { ...(episode ? { title: project!.name, models: episode.models ?? {}, explicitModels: episode.pickedModels ?? {},
    nativeVideoResolution: episode.nativeVideoResolution ?? null, contentMode: project!.contentMode ?? 'drama',
    generationMode: project!.generationMode ?? 'storyboard', ...(project!.styleTemplateId ? { styleTemplateId: project!.styleTemplateId } : {}),
    ...(project!.aspectRatio ? { aspectRatio: project!.aspectRatio } : {}), ...(project!.customResolution ? { customResolution: project!.customResolution } : {}),
    episodeIds: project!.episodes.map(e => e.id), episodeTitle: episode.name, ...(needsSource ? { sourceText: episode.script } : {}) } : {}), ...payload };
}
export function studioRequest<T>(operation: string, payload: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>('studio_request', { operation, payload: studioPayload(operation, payload) });
}
export function streamStudioChat(streamId: string, payload: Record<string, unknown>, receive: (frame: StudioChatFrame) => void) {
  const channel = new Channel<StudioChatFrame>(receive);
  return invoke<void>('studio_chat_stream', { streamId, payload: studioPayload('chat_stream', payload), onEvent: channel });
}

export function stopStudioChat(streamId: string) {
  return invoke<void>('studio_stop_chat_stream', { streamId });
}

export function studioError(error: unknown): string {
  return typeof error === 'string' && /^studio_[a-z_]+$/.test(error) ? error : 'studio_execution_failed';
}
const imports = new Map<string, StudioArtifact>();
let pollingEpoch: number | undefined;
let retryImports = false;
let importEpoch: number | undefined;
/** Imports receipts and wakes explicitly queued, never-dispatched messages. Unknown acknowledgements require manual recovery. */
export async function pollStudioExecutions(options?: { retryImports?: boolean; historyOnly?: boolean }): Promise<void> {
  if (options?.retryImports) retryImports = true;
  const { studioEpoch: epoch, studioConnection, studioDraft: draft } = useAppStore.getState();
  if (pollingEpoch === epoch || (!options?.historyOnly && studioConnection !== 'ready')) return;
  const isCurrent = () => useAppStore.getState().studioEpoch === epoch;
  pollingEpoch = epoch;
  if (retryImports || importEpoch !== epoch) imports.clear();
  retryImports = false;
  importEpoch = epoch;
  try {
    for (const project of draft.projects) for (const episode of project.episodes) {
      if (!isCurrent()) return;
      const key = `${project.id}/${episode.id}`;
      try {
        const sessionAtStart = useAppStore.getState().studioExecutions[key]?.sessionId;
        const result = await studioRequest<StudioExecution>('poll', { projectId: project.id, episodeId: episode.id, historyLimit: useAppStore.getState().studioHistoryLimits?.[key] ?? 100 });
        if (!isCurrent()) return;
        const previous = useAppStore.getState().studioExecutions[key];
        if (previous?.sessionId !== sessionAtStart && previous?.sessionId !== result.sessionId) continue;
        // A large import (or an expired artifact cursor) must not hide a newer task receipt.
        if (previous && previous.sessionId === result.sessionId && (result.artifactCursor || result.artifacts.length)
            && (JSON.stringify(previous.tasks) !== JSON.stringify(result.tasks)
              || JSON.stringify(previous.videoBatches) !== JSON.stringify(result.videoBatches))) {
          useAppStore.getState().updateStudioExecution(key, { ...previous, tasks: result.tasks, videoBatches: result.videoBatches });
        }
        while (result.artifactCursor) {
          const page = await studioRequest<Pick<StudioExecution, 'artifacts' | 'artifactCursor'>>('poll', {
            projectId: project.id, episodeId: episode.id, artifactCursor: result.artifactCursor,
          });
          if (!isCurrent()) return;
          result.artifacts.push(...page.artifacts);
          result.artifactCursor = page.artifactCursor;
        }
        for (const artifact of result.artifacts) {
          const known = imports.get(artifact.id);
          if (known?.imported && known.url && await isStudioArtifactAvailable(known.url).catch(() => false)) {
            if (!isCurrent()) return;
            Object.assign(artifact, { url: known.url, imported: true }); continue;
          }
          if (!isCurrent()) return;
          try {
            const url = await importStudioArtifact(result.project, artifact.id);
            if (!isCurrent()) return;
            Object.assign(artifact, { imported: true, url }); imports.set(artifact.id, { ...artifact });
          } catch { artifact.importError = true; }
        }
        if (!isCurrent()) return;
        const currentSession = useAppStore.getState().studioExecutions[key]?.sessionId;
        if (currentSession !== sessionAtStart && result.sessionId !== currentSession) continue;
        useAppStore.getState().updateStudioExecution(key, result);
        if (options?.historyOnly) continue;
        const latest = useAppStore.getState();
        const waiting = latest.studioDraft.projects.find(p => p.id === project.id)?.episodes.find(e => e.id === episode.id)?.submission;
        if (latest.studioEpoch === epoch && waiting?.waitingForIdle && latest.studioDeferredIds?.[key] === waiting.requestId && !latest.studioSubmitting[key]
          && !Object.entries(latest.studioExecutions).some(([id, ex]) => id.startsWith(project.id + '/') && (ex.status === 'running' || ex.queued?.length))) {
          await latest.runStudio(waiting.models, true, { projectId: project.id, episodeId: episode.id, waitingId: waiting.requestId });
        }
      } catch (error) {
        if (!isCurrent()) return;
        const previous = useAppStore.getState().studioExecutions[key];
        if (previous) useAppStore.getState().updateStudioExecution(key, { ...previous, error: studioError(error) });
      }
    }
  } finally {
    if (pollingEpoch === epoch) {
      pollingEpoch = undefined;
      if (retryImports) void pollStudioExecutions();
    }
  }
}
export async function submitStudio(projectId: string, episodeId: string, selectedModels: Record<string, string>, retry = false): Promise<void> {
  const state = useAppStore.getState();
  const epoch = state.studioEpoch;
  const project = state.studioDraft.projects.find(p => p.id === projectId);
  const episode = project?.episodes.find(e => e.id === episodeId);
  if (!project || !episode) throw new Error('studio_invalid_project');
  const targets = studioTargets(project, episode);
  if (!retry && !targets.length) throw 'studio_task_range_invalid';
  const submission: StudioEpisode['submission'] = retry ? episode.submission : {
    requestId: crypto.randomUUID(), models: { ...selectedModels }, nativeVideoResolution: episode.nativeVideoResolution ?? null,
    targets: targets.map(e => ({ id: e.id, title: e.name, sourceText: e.script, nativeVideoResolution: e.nativeVideoResolution ?? null,
      resolvedVideoResolution: e.nativeVideoResolution || state.studioVideoSpecs?.[selectedModels.video]?.default_resolution || undefined })),
    episodeTitle: episode.name, sourceText: targets.some(e => e.id === episodeId) ? episode.script : '', brief: episode.agentBrief, attachments: episode.attachments ?? [], rewriteAnchor: episode.rewriteAnchor,
    content: [
      `这是黄瓜 AI 客户端的短剧：${project.name}。本次制作范围：${targets.map(e => e.name).join('、')}。同剧各集共享角色、场景和道具，先复用正式资产。使用短剧工作区的正式工作流，只处理本次制作范围，生成文件保存到当前项目的标准产物目录。`,
      '如果制作要求只要求文字、规划或分镜，则只执行相应阶段，不擅自生成付费图片或视频。实际媒体生成只使用本项目配置的黄瓜 AI 模型。需要用户选择时使用 AskUserQuestion。',
      '先读取当前正式项目、原文与脚本。下列内容仅为客户端本地草稿，空值不代表正式原文或脚本不存在；不要用空草稿覆盖正式内容。短剧用户要求原创时先创作并登记本集故事，要求拆镜时调用脚本规划，不能把提示词编写当成故事创作。广告项目继续使用广告 brief 的专用脚本生成流程。',
      `当前界面阶段（不限定用户的制作要求）：${state.studioStage}`,
      ...targets.map(e => `${e.name} · 本地原文草稿：\n${e.script}\n本地手工分镜草稿：\n${JSON.stringify(e.shots)}`),
      `本轮制作要求：\n${episode.agentBrief || '请查看附图。'}`,
    ].join('\n\n'),
  };
  if (!submission) throw new Error('studio_submission_missing');
  if (!retry && episode.submission) throw 'studio_submission_uncertain';
  const dispatch = { ...submission, waitingForIdle: false };
  const payload = { projectId, episodeId, title: `${project.name} · ${episode.name}`, ...dispatch };
  if (!retry && (Array.from(dispatch.content).length > 300_000
    || new TextEncoder().encode(JSON.stringify(studioPayload('run', payload))).length > 1_000_000)) throw 'studio_request_too_large';
  state.setStudioSubmission(projectId, episodeId, dispatch);
  await state.saveStudio();
  if (useAppStore.getState().studioSave === 'error') throw 'studio_save_failed';
  if (useAppStore.getState().studioEpoch !== epoch) throw 'studio_connection_lost';
  const result = await studioRequest<{ status: string; error?: string; requestId?: string; session_id?: string; project?: string }>('run', payload);
  if (useAppStore.getState().studioEpoch !== epoch) throw 'studio_connection_lost';
  if (result.status === 'deferred' && result.requestId === submission.requestId) {
    useAppStore.getState().setStudioSubmission(projectId, episodeId, { ...submission, waitingForIdle: true });
    await useAppStore.getState().saveStudio();
    return;
  }
  if (result.status === 'rejected' && result.requestId === submission.requestId) {
    const latest = useAppStore.getState();
    const current = latest.studioDraft.projects.find(p => p.id === projectId)?.episodes.find(e => e.id === episodeId);
    if (current?.submission?.requestId === submission.requestId) {
      // Rejection is not acknowledgement: preserve the draft, images and rewrite anchor.
      if (!current.agentBrief.trim() && submission.brief?.trim()) {
        latest.restoreStudioMessage(projectId, episodeId, submission.brief, submission.attachments ?? []);
      }
      latest.setStudioSubmission(projectId, episodeId, undefined);
      await latest.saveStudio();
    }
    throw result.error ?? 'studio_execution_failed';
  }
  if (result.status !== 'accepted') throw 'studio_submission_uncertain';
  const current = useAppStore.getState();
  const key = projectId + '/' + episodeId;
  const previous = current.studioExecutions[key];
  if (result.session_id && result.project) {
    // The bridge has already bound the session. The visible panel can now subscribe
    // without waiting for a different project's task and artifact imports.
    current.updateStudioExecution(key, previous?.sessionId === result.session_id ? { ...previous, status: 'running' } : {
      project: result.project, sessionId: result.session_id, status: 'running',
      entries: [], questions: [],
      artifacts: previous?.project === result.project ? previous.artifacts : [],
      tasks: previous?.project === result.project ? previous.tasks : [],
    });
  }
  current.acknowledgeStudioSubmission(projectId, episodeId, submission.requestId, submission.brief);
  await pollStudioExecutions();
}
