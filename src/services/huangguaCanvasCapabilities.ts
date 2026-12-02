import type { CanvasRouteModel } from '../types/huangguaCanvas';
import type { ImageModelCapability, VideoModelCapability } from '../types/aiTypes';
import type { CanonicalVideoRequest } from './ai/videoRequestResolver';
import metadata from './huangguaModelMetadata.json';

const known = metadata.models as unknown as Record<string, { name: string; imageCapability?: ImageModelCapability; videoCapability?: VideoModelCapability }>;
export const legacyCanvasModel = (id: string) => Object.hasOwn(known, id) ? known[id] : undefined;

function declared<T>(values: T[]): T[] | undefined {
  return values.length ? [...new Set(values)] : undefined;
}

export function routedImageCapability(row: CanvasRouteModel, size?: string): ImageModelCapability {
  const sources = [row.id, ...row.aliases].flatMap(id => legacyCanvasModel(id)?.imageCapability ?? []);
  const prices = row.prices.filter(p => p.unit === 'image').map(p => p.spec.split('/'));
  const resolutions = declared(prices.map(p => p[0]).filter(Boolean)) ?? declared(sources.flatMap(s => s.resolutions ?? []));
  const defaultResolution = resolutions?.includes('1K') ? '1K' : resolutions?.[0];
  const current = resolutions?.find(r => r.toLowerCase() === size?.toLowerCase()) ?? defaultResolution;
  const matching = prices.filter(p => p[0] === current);
  const qualities = declared(matching.map(p => p[1]).filter(Boolean)) ?? declared(sources.flatMap(s => s.qualities ?? []));
  const ratios = declared(sources.flatMap(s => s.ratios ?? []));
  // Route inputs are tiers, not supplier-specific pixel presets.
  return { resolutions, defaultResolution,
    qualities, defaultQuality: qualities?.includes('auto') ? 'auto' : qualities?.[0],
    ratios, defaultRatio: ratios?.includes('1:1') ? '1:1' : ratios?.[0], supportsBatch: false, maxBatchCount: 1 };
}

export function routedVideoCapability(row: CanvasRouteModel, size?: string): VideoModelCapability | undefined {
  const tiers = row.secondsByResolution;
  if (!tiers || !row.defaultResolution) return undefined;
  const resolution = Object.keys(tiers).find(k => size && k.toLowerCase() === size.toLowerCase()) ?? row.defaultResolution;
  const durations = tiers[resolution];
  const variants = row.inputs.filter(v => v.resolution === resolution);
  const sources = [row.id, ...row.aliases].flatMap(id => legacyCanvasModel(id)?.videoCapability ?? []);
  const ratios = declared(sources.flatMap(s => s.ratios ?? []));
  const framed = variants.filter(v => ['first_only', 'pair_required', 'first_or_pair'].includes(v.firstFrame));
  // A frame-only ratio belongs to the input mode, not to a text-only request.
  const frameRatios = framed.length && framed.every(v => v.frameAspectRatio)
    ? declared(framed.flatMap(v => v.frameAspectRatio ?? [])) : undefined;
  const frameMode = frameRatios ? { ratios: frameRatios, defaultRatio: frameRatios[0] } : undefined;
  // The current gateway may omit max_videos. Omission delegates validation to the gateway.
  return { resolutions: Object.keys(tiers), defaultResolution: row.defaultResolution, durations,
    defaultDuration: durations.includes(5) ? 5 : durations[0], ratios,
    defaultRatio: ratios?.includes('16:9') ? '16:9' : ratios?.[0],
    ...(frameMode ? { inputModeCapabilities: { keyframe: frameMode, mixed: frameMode } } : {}) };
}

export function assertCanvasVideoInputs(row: CanvasRouteModel, request: CanonicalVideoRequest): void {
  const size = request.output.resolutionPreset;
  const seconds = request.output.durationSeconds;
  if (!size || !row.secondsByResolution?.[size]?.includes(seconds)) {
    throw new Error('当前视频档位不支持所选分辨率或时长，请刷新模型并重新选择。');
  }
  if (!row.inputs.length) return;
  const { images, videos, audios } = request.references;
  const first = images.some(i => i.role === 'first_frame');
  const last = images.some(i => i.role === 'last_frame');
  const refs = images.length - Number(first) - Number(last);
  const fits = row.inputs.some(v => v.resolution === size && v.seconds.includes(seconds)
    && (!last || first) && (!first || (v.firstFrame === 'first_or_pair' || (v.firstFrame === 'pair_required' && last) || (v.firstFrame === 'first_only' && !last)))
    && (!first || (!refs || v.framesWithImages) && (!audios.length || v.framesWithAudio)
      && (!v.frameAspectRatio || v.frameAspectRatio === request.output.aspectRatio))
    && (v.maxImages === undefined || (v.framesCountAsImages ? images.length : refs) <= v.maxImages)
    && (v.maxVideos === undefined || videos.length <= v.maxVideos)
    && (v.maxAudio === undefined || audios.length <= v.maxAudio)
    && (v.maxTotal === undefined || request.references.counts.total <= v.maxTotal));
  if (!fits) throw new Error('当前视频档位没有线路支持这组分辨率、时长与参考素材，请调整参数或更换档位。');
}
