/** Local UI authoring drafts. Studio execution is deliberately not represented as completed. */
export type StudioStage = 'story' | 'assets' | 'shots' | 'video' | 'review' | 'delivery';
export const studioStatusLabels: Record<string, string> = { idle: '待命', running: '执行中', completed: '已完成', error: '执行失败', interrupted: '已停止', closed: '已关闭' };
export interface StudioShot { id: string; title: string; description: string; duration: number }
export interface StudioAttachment { id: string; name: string; kind?: 'image' | 'video'; projectPath?: string }
export interface StudioStagingReference {
  role: string;
  name: string;
  kind: 'image' | 'video';
  format?: string;
  codec?: string | null;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  sizeBytes: number;
  cached?: boolean;
  adjustments?: string[];
}
export interface StudioStagingPrecheck {
  allowed?: boolean;
  needsConfirmation?: boolean;
  kind?: 'image' | 'video';
  model: string;
  targetRatio: string;
  targetResolution: string;
  targetPixelSize?: string | null;
  plannedDuration?: number | null;
  requestDuration?: number | null;
  stagingHost: string;
  references: StudioStagingReference[];
  blockers: string[];
  warnings: string[];
}
export interface StudioVideoSpec {
  id: string;
  display_name: string;
  spec_status: 'available' | 'unknown' | 'legacy';
  default_resolution?: string | null;
  seconds_by_resolution?: Record<string, number[]>;
}
export type StudioModelKind = 'video' | 'image' | 'text';
/** Display metadata never replaces the ID used to submit a request. */
export interface StudioModelDisplay {
  display_name: string;
  governed?: boolean;
  aliases?: string[];
  family?: { id: string; name: string; variant: string; description?: string; recommended?: boolean };
}
export type StudioModelDirectory = Partial<Record<StudioModelKind, Record<string, StudioModelDisplay>>>;
export interface StudioTaskEpisode {
  id: string; title: string; sourceText: string; nativeVideoResolution: string | null;
  resolvedVideoResolution?: string;
}
export interface StudioEpisode {
  id: string; name: string; script: string; agentBrief: string; shots: StudioShot[];
  attachments?: StudioAttachment[]; rewriteAnchor?: string;
  models?: Record<string, string>;
  nativeVideoResolution?: string;
  targetEpisodeIds?: string[];
  pickedModels?: Partial<Record<StudioModelKind, string>>;
  lastTask?: { models: Record<string, string>; targets?: Omit<StudioTaskEpisode, 'sourceText'>[] };
  submission?: { requestId: string; content: string; models: Record<string, string>; targets?: StudioTaskEpisode[]; waitingForIdle?: boolean; nativeVideoResolution?: string | null; episodeTitle?: string; sourceText?: string; brief?: string; attachments?: StudioAttachment[]; rewriteAnchor?: string };
}
export interface StudioArtifact { id: string; name: string; kind: 'image' | 'video' | 'audio' | 'text' | 'file'; size: number; url?: string; imported?: boolean; importError?: boolean }
export interface StudioEntry {
  uuid?: string;
  role?: string;
  type?: string;
  subtype?: string;
  rewritable?: boolean;
  content?: Array<{ type: string; text?: string; name?: string; detail?: string; audioReceiptId?: string; url?: string; is_error?: boolean }>;
}
export interface StudioQuestion { question_id: string; questions: Array<{ question: string; options?: Array<{ label: string; description?: string }>; multiSelect?: boolean }> }
export interface StudioVideoBudget {
  code?: string; quote_quota?: number; remaining_quota?: number; additional_quota?: number; limit_quota?: number;
}
export interface StudioVideoIntent {
  billing_mode?: 'estimate_only'; sessionId?: string | null; anchorEntryId?: string;
  request_id: string; supersedes_request_id?: string; ids?: string[]; force?: boolean; plan_revision?: number; resumeConfirmed?: boolean;
  kind?: 'budget_amendment'; expected_revision?: number; max_total_units?: number; actual_cost_shots?: string[];
  waiting_shots?: Array<StudioVideoBudget & {id: string; code?: string}>;
}
export interface StudioProductionTask {
  task_id: string; task_type: string; status: string; resource_id: string; progress?: number;
  queue_position?: number; wait_reason?: string | null; cancellable?: boolean; video_budget?: StudioVideoBudget;
}
export interface StudioBatchShot {
  id: string; status: string; taskId?: string; version?: number; artifactId?: string;
  restoreCategory?: 'videos' | 'reference_videos';
  reason?: string; code?: string; waitReason?: string; queuePosition?: number; check?: string;
}
export interface StudioVideoBatch {
  requestId: string; batchId?: string; sessionId: string | null; anchorEntryId?: string; shots: StudioBatchShot[];
}
export interface StudioChatFrame {
  sessionId: string;
  status: string;
  draft: StudioExecution['draft'];
  entries?: StudioEntry[];
  hasOlder?: boolean;
}
export interface StudioExecution {
  videoEstimateOnly?: boolean;
  videoBatches?: StudioVideoBatch[];
  artifactCursor?: string | null;
  referenceWarnings?: string[];
  videoScheduling?: boolean;
  pendingVideo?: StudioVideoIntent;
  episodeNumber?: number;
  hasOlder?: boolean;
  queued?: Array<{ id: string; state: string; text: string; attachments?: StudioAttachment[] }>;
  sessionId?: string | null;
  supersededBy?: string | null;
  project: string; status: string; entries: StudioEntry[];
  draft?: { content?: Array<{ type: string; text?: string }> } | null;
  questions: StudioQuestion[]; artifacts: StudioArtifact[];
  tasks: StudioProductionTask[];
  uncertain?: boolean; error?: string;
}
export interface StudioProject {
  id: string; name: string; updatedAt: number; episodes: StudioEpisode[];
  contentMode?: 'drama' | 'ad'; generationMode?: 'storyboard' | 'reference_video';
  styleTemplateId?: string | null;
  aspectRatio?: string;
  customResolution?: string | null;
}
export interface StudioDraftDocument {
  version: 1; projects: StudioProject[]; projectId: string | null; episodeId: string | null;
}
