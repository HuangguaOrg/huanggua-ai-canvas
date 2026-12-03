import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { StudioExecution } from '../../src/types/studio';
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), importArtifact: vi.fn(), available: vi.fn(), state: {} as AppState }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../../src/services/fileService', () => ({ importStudioArtifact: mocks.importArtifact, isStudioArtifactAvailable: mocks.available }));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => mocks.state } }));
import { submitStudio, pollStudioExecutions } from '../../src/services/studioExecutionService';

function execution(): StudioExecution { return { project:'engine-project', status:'idle', entries:[], questions:[], artifacts:[], tasks:[] }; }
describe('ArcReel execution delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.available.mockResolvedValue(true);
    const episode = { id:'episode', name:'EP01', script:'script', agentBrief:'only storyboard', shots:[] };
    mocks.state = {
      studioDraft: { version:1, projectId:'project', episodeId:'episode', projects:[{ id:'project', name:'Title', updatedAt:0, episodes:[episode] }] },
      studioStage:'story', studioConnection:'ready', studioEpoch:1, studioExecutions:{}, studioSave:'saved',
      saveStudio:vi.fn().mockResolvedValue(undefined),
      setStudioSubmission:vi.fn((_p, _e, submission) => { Object.assign(episode, { submission }); }),
      restoreStudioMessage:vi.fn((_p, _e, text) => { episode.agentBrief = text; }),
      acknowledgeStudioSubmission:vi.fn((_p, _e, _id, brief) => { Object.assign(episode, { submission: undefined, agentBrief: episode.agentBrief === brief ? '' : episode.agentBrief }); }),
      updateStudioExecution:vi.fn((key, value) => { mocks.state.studioExecutions[key] = value; }),
    } as unknown as AppState;
    mocks.invoke.mockImplementation(async (_command, args) => args.operation === 'poll' ? execution() : { status:'accepted' });
  });
  it('persists submission identity before execution and clears it only after acknowledgement', async () => {
    mocks.invoke.mockImplementation(async (_command, args) => {
      if (args.operation === 'run') {
        expect(mocks.state.studioDraft.projects[0].episodes[0].submission?.requestId).toBe(args.payload.requestId);
        expect(args.payload).toMatchObject({ episodeTitle:'EP01', sourceText:'script' });
      }
      return args.operation === 'poll' ? execution() : { status:'accepted' };
    });
    await submitStudio('project', 'episode', { text:'model' });
    expect(mocks.state.saveStudio).toHaveBeenCalled();
    expect(mocks.state.studioDraft.projects[0].episodes[0].submission).toBeUndefined();
    expect(mocks.state.studioDraft.projects[0].episodes[0].agentBrief).toBe('');
  });
  it('retains an uncertain request and explicitly recovers with the same id', async () => {
    mocks.invoke.mockRejectedValueOnce('studio_connection_lost');
    await expect(submitStudio('project','episode',{})).rejects.toBe('studio_connection_lost');
    const id = mocks.state.studioDraft.projects[0].episodes[0].submission!.requestId;
    mocks.state.studioDraft.projects[0].episodes[0].script = 'edited after uncertain submission';
    await expect(submitStudio('project','episode',{})).rejects.toBe('studio_submission_uncertain');
    await submitStudio('project','episode',{},true);
    const requests = mocks.invoke.mock.calls.filter(([,args]) => args.operation === 'run');
    expect(requests).toHaveLength(2);
    expect(requests[1][1].payload.requestId).toBe(id);
    expect(requests[1][1].payload.sourceText).toBe('script');
  });
  it('restores the submitted episode range, effective resolution and model IDs after further edits', async () => {
    const project = mocks.state.studioDraft.projects[0];
    const owner = project.episodes[0];
    const other = { ...owner, id: 'second', name: 'EP02', script: 'second draft', nativeVideoResolution: '1080p' };
    const third = { ...other, id: 'third', name: 'EP03', nativeVideoResolution: undefined };
    project.episodes.push(other, third);
    owner.targetEpisodeIds = ['second', 'third'];
    mocks.state.studioVideoSpecs = { old: { id: 'old', display_name: 'Old', spec_status: 'available', default_resolution: '768p' } };
    mocks.invoke.mockRejectedValueOnce('studio_connection_lost');
    await expect(submitStudio('project', 'episode', { video: 'old', image: 'original' })).rejects.toBe('studio_connection_lost');
    owner.targetEpisodeIds = ['episode'];
    other.nativeVideoResolution = '480p';
    await submitStudio('project', 'episode', { video: 'different', image: 'new' }, true);
    const runs = mocks.invoke.mock.calls.filter(([, args]) => args.operation === 'run').map(([, args]) => args.payload);
    expect(runs[1].requestId).toBe(runs[0].requestId);
    expect(runs[1].targets).toEqual(runs[0].targets);
    expect(runs[1]).toMatchObject({ sourceText: '', models: { video: 'old', image: 'original' },
      targets: [{ id: 'second', resolvedVideoResolution: '1080p' }, { id: 'third', resolvedVideoResolution: '768p' }] });
  });
  it('releases a definitively rejected old request without losing text or attachments', async () => {
    const episode = mocks.state.studioDraft.projects[0].episodes[0];
    episode.attachments = [{ id: 'image', name: 'ref.png' }];
    episode.rewriteAnchor = 'anchor';
    mocks.invoke.mockRejectedValueOnce('studio_video_model_incompatible');
    await expect(submitStudio('project', 'episode', { video: 'reference-only' })).rejects.toBe('studio_video_model_incompatible');
    const id = episode.submission!.requestId;
    episode.agentBrief = '';
    mocks.invoke.mockImplementationOnce(async (_command, args) => ({ status: 'rejected', error: 'studio_video_model_incompatible', requestId: args.payload.requestId }));
    await expect(submitStudio('project', 'episode', { video: 'first-frame' }, true)).rejects.toBe('studio_video_model_incompatible');
    expect(mocks.invoke.mock.calls.at(-1)![1].payload).toMatchObject({ requestId: id, models: { video: 'reference-only' } });
    expect(episode.submission).toBeUndefined();
    expect(episode.agentBrief).toBe('only storyboard');
    expect(episode.attachments).toEqual([{ id: 'image', name: 'ref.png' }]);
    expect(episode.rewriteAnchor).toBe('anchor');
    expect(mocks.state.acknowledgeStudioSubmission).not.toHaveBeenCalled();
    await submitStudio('project', 'episode', { video: 'first-frame' });
    const request = mocks.invoke.mock.calls.filter(([, args]) => args.operation === 'run').at(-1)![1].payload;
    expect(request.requestId).not.toBe(id);
    expect(request.models.video).toBe('first-frame');
  });
  it('does not clear an uncertain request for an unrelated rejection response', async () => {
    mocks.invoke.mockResolvedValueOnce({ status: 'rejected', error: 'studio_video_model_incompatible', requestId: 'other' });
    await expect(submitStudio('project', 'episode', {})).rejects.toBe('studio_submission_uncertain');
    expect(mocks.state.studioDraft.projects[0].episodes[0].submission).toBeDefined();
  });
  it('retries the original attachment snapshot and passes all episode identities', async () => {
    const episode = mocks.state.studioDraft.projects[0].episodes[0];
    episode.attachments = [{ id: 'first', name: 'first.png' }];
    mocks.invoke.mockRejectedValueOnce('studio_connection_lost');
    await expect(submitStudio('project', 'episode', {})).rejects.toBe('studio_connection_lost');
    episode.attachments = [{ id: 'next', name: 'next.png' }];
    await submitStudio('project', 'episode', {}, true);
    const requests = mocks.invoke.mock.calls.filter(([, args]) => args.operation === 'run');
    expect(requests[1][1].payload).toMatchObject({ attachments: [{ id: 'first', name: 'first.png' }], episodeIds: ['episode'] });
    expect(JSON.stringify(requests[1][1].payload)).not.toContain('data:image');
  });
  it('subscribes to the accepted conversation before polling and ignores the old snapshot', async () => {
    const key = 'project/episode';
    const preservedMedia: StudioExecution['artifacts'] = [{ id: 'existing', name: 'old-shot.mp4', kind: 'video', size: 5 }];
    mocks.state.studioExecutions[key] = { ...execution(), sessionId: 'old', artifacts: preservedMedia };
    let completePoll!: (result: StudioExecution) => void;
    mocks.invoke.mockImplementation(async (_command, args) => args.operation === 'poll'
      ? new Promise<StudioExecution>(resolve => { completePoll = resolve; })
      : { status: 'accepted', project: 'engine-project', session_id: 'new' });
    const oldPoll = pollStudioExecutions();
    await submitStudio('project', 'episode', {});
    expect(mocks.state.studioExecutions[key]).toMatchObject({ sessionId: 'new', status: 'running', artifacts: preservedMedia });
    completePoll({ ...execution(), sessionId: 'old' });
    await oldPoll;
    expect(mocks.state.studioExecutions[key]?.sessionId).toBe('new');
  });

  it('retries only failed imports, never generation', async () => {
    mocks.invoke.mockImplementation(async () => ({ ...execution(), artifacts:[{ id:'asset-retry',name:'image.png',kind:'image',size:10 }] }));
    mocks.importArtifact.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce('asset://image');
    await pollStudioExecutions();
    expect(mocks.state.studioExecutions['project/episode'].artifacts[0].importError).toBe(true);
    await pollStudioExecutions(); await pollStudioExecutions();
    expect(mocks.importArtifact).toHaveBeenCalledTimes(2);
    expect(mocks.state.studioExecutions['project/episode'].artifacts[0].imported).toBe(true);
    expect(mocks.invoke.mock.calls.every(([,args]) => args.operation === 'poll')).toBe(true);
  });
  it('preloads saved artifacts without connecting or dispatching a queued message', async () => {
    mocks.state.studioConnection = 'idle';
    mocks.state.studioSubmitting = {};
    mocks.state.studioDeferredIds = { 'project/episode': 'waiting' };
    mocks.state.runStudio = vi.fn();
    const episode = mocks.state.studioDraft.projects[0].episodes[0];
    episode.submission = { requestId: 'waiting', models: {}, episodeTitle: 'EP01', sourceText: '', content: 'previous brief', waitingForIdle: true };
    mocks.invoke.mockResolvedValueOnce({ ...execution(), artifacts: [{ id: 'saved-image', name: 'image.png', kind: 'image', size: 10 }] });
    mocks.importArtifact.mockResolvedValueOnce('asset://localhost/preloaded');
    await pollStudioExecutions({ historyOnly: true });
    expect(mocks.state.studioExecutions['project/episode'].artifacts[0].url).toBe('asset://localhost/preloaded');
    expect(mocks.invoke).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenCalledWith('studio_request', expect.objectContaining({ operation: 'poll' }));
    expect(mocks.state.runStudio).not.toHaveBeenCalled();
  });
  it('keeps a new account preload independent of a late result from the old account', async () => {
    mocks.state.studioConnection = 'idle';
    let resolve!: (value: StudioExecution) => void;
    mocks.invoke.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const previous = pollStudioExecutions({ historyOnly: true });
    mocks.state.studioEpoch++;
    await pollStudioExecutions({ historyOnly: true });
    resolve({ ...execution(), project: 'old-project' });
    await previous;
    expect(mocks.state.updateStudioExecution).toHaveBeenCalledOnce();
    expect(mocks.state.studioExecutions['project/episode'].project).toBe('engine-project');
  });
  it('does not deliver a late result after account disconnect', async () => {
    mocks.invoke.mockImplementation(async () => { mocks.state.studioEpoch++; return execution(); });
    await pollStudioExecutions();
    expect(mocks.state.updateStudioExecution).not.toHaveBeenCalled();
  });
  it('preserves text typed while a send is awaiting acknowledgement', async () => {
    mocks.invoke.mockImplementation(async (_command, args) => {
      if (args.operation === 'run') mocks.state.studioDraft.projects[0].episodes[0].agentBrief = 'next instruction';
      return args.operation === 'poll' ? execution() : { status:'accepted' };
    });
    await submitStudio('project', 'episode', {});
    expect(mocks.state.studioDraft.projects[0].episodes[0].agentBrief).toBe('next instruction');
  });
  it('does not reintroduce an execution error after account disconnect', async () => {
    mocks.state.studioExecutions['project/episode'] = execution();
    mocks.invoke.mockImplementation(async () => { mocks.state.studioEpoch++; throw 'studio_connection_lost'; });
    await pollStudioExecutions();
    expect(mocks.state.updateStudioExecution).not.toHaveBeenCalled();
  });
  it('loads all artifact pages before publishing the execution', async () => {
    mocks.invoke.mockImplementation(async (_command, args) => args.payload.artifactCursor
      ? { artifacts: [{ id: 'page-b', name: 'videos/result.mp4', kind: 'video', size: 10 }], artifactCursor: null }
      : { ...execution(), artifacts: [{ id: 'page-a', name: 'storyboards/frame.png', kind: 'image', size: 10 }], artifactCursor: 'next' });
    mocks.importArtifact.mockResolvedValue('asset://localhost/imported');
    await pollStudioExecutions();
    expect(mocks.state.studioExecutions['project/episode'].artifacts.map(a => a.id)).toEqual(['page-a', 'page-b']);
  });
  it('restores missing library copies and honors explicit reimport', async () => {
    mocks.invoke.mockImplementation(async () => ({ ...execution(), artifacts: [{ id: 'restore-copy', name: 'videos/result.mp4', kind: 'video', size: 10 }] }));
    mocks.importArtifact.mockResolvedValue('asset://localhost/restored');
    await pollStudioExecutions();
    await pollStudioExecutions();
    expect(mocks.importArtifact).toHaveBeenCalledTimes(1);
    mocks.available.mockResolvedValue(false);
    await pollStudioExecutions();
    expect(mocks.importArtifact).toHaveBeenCalledTimes(2);
    mocks.available.mockResolvedValue(true);
    await pollStudioExecutions({ retryImports: true });
    expect(mocks.importArtifact).toHaveBeenCalledTimes(3);
  });

});
