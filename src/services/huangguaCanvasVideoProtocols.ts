import type { NormalizedModelExecutionProtocol } from '../types/aiTypes';

export const LEGACY_CANVAS_VIDEO_PROTOCOL: NormalizedModelExecutionProtocol = {
  version: 2, mode: 'async', auth: { type: 'bearer' },
  submit: { method: 'POST', path: '/v2/videos', pathMode: 'origin', bodyEncoding: 'json',
    body: { model: '{{model}}', prompt: '{{prompt}}', seconds: '{{duration}}', resolution: '{{resolution}}',
      aspect_ratio: '{{aspectRatio}}',
      first_frame: '{{firstImage}}', end_frame: '{{lastImage}}', images: '{{referenceImageUrls}}' } },
  response: { type: 'json', taskIdPath: 'id', errorPath: 'error.message' },
  poll: { method: 'GET', path: '/v2/videos/{{submit.id}}', pathMode: 'origin', intervalMs: 10000,
    response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'expired', 'cancelled'],
      errorPath: 'error.message', progressPath: 'progress',
      result: { mimeType: 'video/mp4', download: { method: 'GET', path: '/v2/videos/{{submit.id}}/content', pathMode: 'origin' } } } },
};

export const ROUTED_CANVAS_VIDEO_PROTOCOL: NormalizedModelExecutionProtocol = {
  ...LEGACY_CANVAS_VIDEO_PROTOCOL,
  submit: { ...LEGACY_CANVAS_VIDEO_PROTOCOL.submit, path: '/v1/videos', body: {
    model: '{{model}}', prompt: '{{prompt}}', seconds: '{{duration}}', resolution: '{{resolution}}',
    aspect_ratio: '{{aspectRatio}}', first_frame: '{{firstImage}}', end_frame: '{{lastImage}}',
    images: '{{referenceImageUrls}}', videos: '{{referenceVideoUrls}}', reference_audios: '{{referenceAudioUrls}}',
  } },
  poll: { ...LEGACY_CANVAS_VIDEO_PROTOCOL.poll!, path: '/v1/videos/{{submit.id}}', response: {
    ...LEGACY_CANVAS_VIDEO_PROTOCOL.poll!.response, result: { mimeType: 'video/mp4',
      download: { method: 'GET', path: '/v1/videos/{{submit.id}}/content', pathMode: 'origin' } },
  } },
};
