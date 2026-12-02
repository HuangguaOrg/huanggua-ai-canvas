import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HuangguaAccountSnapshot } from '../../src/services/huangguaAccountService';
import type { BaseNodeData, GeneralModelConfig } from '../../src/types';
import { corsSafeFetch } from '../../src/services/ai/httpTransport';
import { canvasRouteRow, readCanvasDirectories } from '../../src/services/huangguaCanvasDirectory';
import { assertCanvasVideoInputs, routedImageCapability, routedVideoCapability } from '../../src/services/huangguaCanvasCapabilities';
import { resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import { buildHuangguaConnections, huangguaModelSelection } from '../../src/services/huangguaModelConnectionService';
import { quoteHuangguaNodeCost } from '../../src/services/billing/huangguaPricing';
import { LEGACY_CANVAS_VIDEO_PROTOCOL, ROUTED_CANVAS_VIDEO_PROTOCOL } from '../../src/services/huangguaCanvasVideoProtocols';

vi.mock('../../src/services/ai/httpTransport', () => ({ corsSafeFetch: vi.fn() }));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => ({}) } }));
const fetchCatalog = vi.mocked(corsSafeFetch);
const account = (id = 1): HuangguaAccountSnapshot => ({
  account: { id, name: '账户', username: 'fixture', balance: '', expiresAt: Date.now() + 360000 },
  connections: [
    { category: 'image', apiKey: 'image-' + id, models: ['image-tier'] },
    { category: 'video', apiKey: 'video-' + id, models: ['video-tier'] },
  ],
});
const image = { id: 'image-tier', kind: 'image', display_name: '图片模型',
  picker: { family_id: 'family', family_name: '系列', variant_label: '基础', recommended: true },
  base_unit_prices: [{ spec: '1K/auto', unit: 'image', min: 0.1, max: 0.2 },
    { spec: '2K/high', unit: 'image', min: 0.3, max: 0.4 }] };
const video = { id: 'video-tier', kind: 'video', display_name: '视频模型', aliases: ['old-video'],
  spec_status: 'available', default_resolution: '768p', seconds_by_resolution: { '768p': [5, 3], '1080p': [8] },
  input_variants: [{ resolution: '768p', seconds: [5], first_frame: 'none', max_images: 0 },
    { resolution: '768p', seconds: [3], first_frame: 'first_only', max_images: 1, frame_aspect_ratio: 'adaptive' }],
  base_unit_prices: [{ spec: '768p', unit: 'estimated_second', min: 0.2, max: 0.4 },
    { spec: '768p', unit: 'task', min: 0.9, max: 1.5 }] };
const old = { ...video, id: 'old-video', display_name: '原型号', aliases: [],
  seconds_by_resolution: { '768p': [3] }, base_unit_prices: [{ spec: '768p', unit: 'task', min: 7, max: 7 }] };
const json = (value: unknown) => Response.json(value);

beforeEach(() => {
  fetchCatalog.mockReset().mockImplementation(async (url, init, transport) => {
    expect(transport?.sensitive).toBe(true);
    expect(init?.method).toBe('GET');
    const path = new URL(url);
    const kind = path.searchParams.get('kind');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + (kind || 'video') + '-1');
    if (kind === 'image') return json({ data: [image, video, { ...image, id: 'outside' }] });
    if (kind === 'video') return json({ data: [video, image] });
    if (path.pathname === '/v1/models/old-video') return json(old);
    throw new Error('unexpected request');
  });
});

describe('infinite canvas account media directory', () => {
  it('uses each group grant and resolves the original ID with its own authorized detail', async () => {
    const result = await readCanvasDirectories(account());
    expect(result.warnings).toEqual([]);
    expect(result.grants.map(g => g.models)).toEqual([['image-tier'], ['video-tier']]);
    expect(result.grants[0].routes?.['image-tier'].family).toMatchObject({ variant: '基础', recommended: true });
    const models = buildHuangguaConnections(result.grants)['huanggua-account-video'].selectedModels!;
    expect(models.map(m => m.id)).toEqual(['video-tier', 'old-video']);
    expect(models[1].canvasRoute).toMatchObject({ aliasOf: 'video-tier', prices: [{ min: 7, max: 7 }] });
    expect(models[1].videoCapability?.durations).toEqual([3]);
  });

  it('retains only same-account display data on transient errors and removes a denied or empty grant', async () => {
    const previous = await readCanvasDirectories(account());
    fetchCatalog.mockImplementation(async url => url.includes('kind=image') ? json({ data: [image] }) : new Response(null, { status: 503 }));
    const partial = await readCanvasDirectories(account(), previous);
    expect(partial.grants.map(g => g.apiKey)).toEqual(['image-1', '']);
    expect(partial.warnings).toContain('视频目录更新失败，请重试');
    const other = await readCanvasDirectories(account(2), partial);
    expect(other.grants.map(g => g.category)).toEqual(['image']);
    const rotated = account();
    rotated.connections[1].apiKey = 'video-rotated';
    expect((await readCanvasDirectories(rotated, partial)).grants.map(g => g.category)).toEqual(['image']);
    fetchCatalog.mockImplementation(async url => url.includes('kind=image') ? json({ data: [] }) : new Response(null, { status: 403 }));
    const changed = await readCanvasDirectories(account(), previous);
    expect(changed.grants.map(g => g.models)).toEqual([[]]);
    expect(changed.warnings).toContain('图片分组当前没有可用模型');
  });

  it('derives image quality and video seconds and frame ratios from the selected specification', () => {
    const imageRow = canvasRouteRow(image, 'image')!;
    expect(routedImageCapability(imageRow, '1K').qualities).toEqual(['auto']);
    expect(routedImageCapability(imageRow, '2K').qualities).toEqual(['high']);
    const row = canvasRouteRow(video, 'video')!;
    expect(routedVideoCapability(row, '1080p')?.durations).toEqual([8]);
    const capability = routedVideoCapability(row);
    const params = { model: row.id, provider: 'general', prompt: '镜头向前', seedanceDuration: 5 };
    const text = resolveCanonicalVideoRequest({ ...params, seedanceRatio: '16:9' }, { capability });
    expect(() => assertCanvasVideoInputs(row, text)).not.toThrow();
    const references = [{ kind: 'image' as const, role: 'first_frame' as const, origin: 'connection' as const, url: 'https://example.test/frame.jpg' }];
    const framed = resolveCanonicalVideoRequest({ ...params, seedanceDuration: 3 }, { capability, references });
    expect(framed.output.aspectRatio).toBe('adaptive');
    expect(() => assertCanvasVideoInputs(row, framed)).not.toThrow();
    expect(() => assertCanvasVideoInputs(row, { ...framed, output: { ...framed.output, durationSeconds: 5 } })).toThrow('参考素材');
  });

  it('quotes the selected image batch and mixed-unit video range, and leaves missing quotes empty', () => {
    function quote(raw: typeof image | typeof video, category: 'image' | 'video', data: Partial<BaseNodeData>) {
      const canvasRoute = canvasRouteRow(raw, category)!;
      const selected = huangguaModelSelection(category, raw.id, canvasRoute);
      const connection = 'huanggua-account-' + category;
      const id = connection + '/' + raw.id;
      const model: GeneralModelConfig = { ...selected, id, modelId: raw.id, providerConfigId: connection };
      return quoteHuangguaNodeCost({ type: category === 'image' ? 'ai-image' : 'ai-video', label: '', provider: 'general',
        model: 'general/' + id, ...data }, { providers: {}, generalModels: [model] }, null);
    }
    expect(quote(image, 'image', { imageSize: '2K', batchCount: 2 })?.formattedAmount).toBe('$0.60–$0.80');
    expect(quote(video, 'video', { seedanceDuration: 5 })?.formattedAmount).toBe('$0.90–$2.00');
    expect(quote(video, 'video', { seedanceResolution: '1080p', seedanceDuration: 8 })).toBeNull();
  });

  it('sends route tiers and aspect ratios in both JSON generations and multipart edits', async () => {
    const { generateImageStandardBatch } = await import('../../src/services/ai/providers/standardImage');
    const submissions: Array<{ path: string; body: BodyInit | null | undefined }> = [];
    fetchCatalog.mockImplementation(async (url, init) => {
      if (url === 'https://example.test/frame.png') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
      submissions.push({ path: new URL(url).pathname, body: init?.body });
      return json({ data: [{ url: 'https://example.test/result.png' }] });
    });
    const params = { modelName: image.id, apiKey: 'fixture', baseUrl: 'https://example.test/v1',
      prompt: '编辑画面', dimensions: { width: 2048, height: 2048 }, imageQuality: 'high',
      routeSpec: { resolution: '2K', ratio: '16:9' }, imageReferenceRequestMode: 'edits-multipart' as const };
    await generateImageStandardBatch(params, 1);
    await generateImageStandardBatch({ ...params, imageUrls: ['https://example.test/frame.png'] }, 1);
    expect(submissions.map(s => s.path)).toEqual(['/v1/images/generations', '/v1/images/edits']);
    const generated = JSON.parse(String(submissions[0].body));
    expect(generated).toMatchObject({ resolution: '2K', aspect_ratio: '16:9', quality: 'high' });
    expect(generated).not.toHaveProperty('size');
    const edited = submissions[1].body as FormData;
    expect([edited.get('resolution'), edited.get('aspect_ratio'), edited.get('quality'), edited.has('size'), edited.getAll('image[]').length])
      .toEqual(['2K', '16:9', 'high', false, 1]);
  });

  it('keeps distinct submission and retrieval protocols for legacy and routed videos', () => {
    const row = canvasRouteRow(video, 'video')!;
    expect(huangguaModelSelection('video', row.id, row).executionProfile?.protocol).toEqual(ROUTED_CANVAS_VIDEO_PROTOCOL);
    expect(ROUTED_CANVAS_VIDEO_PROTOCOL.submit).toMatchObject({ path: '/v1/videos', body: { videos: '{{referenceVideoUrls}}' } });
    expect(ROUTED_CANVAS_VIDEO_PROTOCOL.poll?.response.result?.download?.path).toBe('/v1/videos/{{submit.id}}/content');
    expect(huangguaModelSelection('video', old.id).executionProfile?.protocol).toEqual(LEGACY_CANVAS_VIDEO_PROTOCOL);
    expect(LEGACY_CANVAS_VIDEO_PROTOCOL.submit.path).toBe('/v2/videos');
  });
});
