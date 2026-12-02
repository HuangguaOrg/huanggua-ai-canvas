import type { CanvasMediaKind, CanvasMediaPrice, CanvasRouteModel, CanvasVideoInputVariant } from '../types/huangguaCanvas';
import { HUANGGUA_ORIGIN, type HuangguaAccountSnapshot, type HuangguaModelGrant } from './huangguaAccountService';
import { sha256BytesHex } from './mediaDataUrl';
import { corsSafeFetch } from './ai/httpTransport';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const label = (v: unknown) => typeof v === 'string' && v.length <= 300 ? v.trim() : '';
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
function seconds(v: unknown): number[] {
  return Array.isArray(v) && v.length <= 1000 && v.every(n => Number.isSafeInteger(n) && n > 0)
    ? [...new Set<number>(v)].sort((a, b) => a - b) : [];
}

export function canvasRouteRow(raw: unknown, kind: CanvasMediaKind): CanvasRouteModel | undefined {
  if (!object(raw) || raw.kind !== kind || !label(raw.id)) return undefined;
  const id = label(raw.id);
  const picker = object(raw.picker) ? raw.picker : {};
  const family = { id: label(picker.family_id), name: label(picker.family_name), variant: label(picker.variant_label),
    description: label(picker.variant_description), recommended: picker.recommended === true };
  const prices: CanvasMediaPrice[] = [];
  for (const p of Array.isArray(raw.base_unit_prices) ? raw.base_unit_prices : []) {
    if (object(p) && (p.unit === 'image' || p.unit === 'second' || p.unit === 'estimated_second' || p.unit === 'task')
      && label(p.spec) && typeof p.min === 'number' && typeof p.max === 'number' && Number.isFinite(p.max)
      && p.min >= 0 && p.min <= p.max) prices.push({ spec: label(p.spec), unit: p.unit, min: p.min, max: p.max });
  }
  const sizes = Object.fromEntries(Object.entries(object(raw.seconds_by_resolution) ? raw.seconds_by_resolution : {})
    .map(([r, s]) => [r, seconds(s)] as const).filter(([r, s]) => /^[\w.-]{1,32}$/.test(r) && s.length));
  const preferred = label(raw.default_resolution);
  const inputs: CanvasVideoInputVariant[] = [];
  for (const v of Array.isArray(raw.input_variants) ? raw.input_variants : []) {
    if (!object(v) || !label(v.resolution) || !seconds(v.seconds).length) continue;
    inputs.push({ resolution: label(v.resolution), seconds: seconds(v.seconds), firstFrame: label(v.first_frame),
      maxImages: count(v.max_images), maxVideos: count(v.max_videos), maxAudio: count(v.max_audio),
      maxTotal: count(v.max_total_media), framesCountAsImages: v.frames_count_as_images === true,
      framesWithImages: v.frames_with_images === true, framesWithAudio: v.frames_with_audio === true,
      frameAspectRatio: label(v.frame_aspect_ratio) || undefined });
  }
  return { id, name: label(raw.display_name) || id, prices, inputs,
    aliases: Array.isArray(raw.aliases) ? [...new Set(raw.aliases.map(label).filter(Boolean))] : [],
    ...(family.id && family.name && family.variant ? { family } : {}),
    ...(raw.spec_status === 'available' && Object.hasOwn(sizes, preferred)
      ? { defaultResolution: preferred, secondsByResolution: sizes } : {}) };
}

class DirectoryError extends Error {
  readonly status: number;
  constructor(status: number) { super('canvas_model_directory'); this.status = status; }
}
async function readDirectory(path: string, key: string): Promise<unknown> {
  const response = await corsSafeFetch(HUANGGUA_ORIGIN + path, { method: 'GET', headers: { Authorization: 'Bearer ' + key },
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000) }, { sensitive: true });
  if (!response.ok) throw new DirectoryError(response.status);
  return response.json();
}

type BoundDirectory = { account: number; grants: HuangguaModelGrant[]; warnings: string[]; scopes: Partial<Record<CanvasMediaKind, string>> };
const denied = (error: unknown) => error instanceof DirectoryError && [401, 403].includes(error.status);

async function readGrant(grant: HuangguaModelGrant, previous: HuangguaModelGrant | undefined, isCurrent: () => boolean, forceDetails: boolean): Promise<HuangguaModelGrant> {
  if (grant.category === 'text' || !grant.models.length) return grant;
  const kind = grant.category;
  const payload = await readDirectory('/v1/models?kind=' + kind, grant.apiKey);
  if (!object(payload) || !Array.isArray(payload.data) || payload.data.length > 5000) throw new Error('invalid_directory');
  const allowed = new Set(grant.models);
  const ids = new Set<string>();
  const rows = new Map<string, CanvasRouteModel>();
  for (const raw of payload.data) {
    if (!object(raw) || !label(raw.id)) throw new Error('invalid_directory');
    const id = label(raw.id);
    if (!allowed.has(id) || (raw.kind !== undefined && raw.kind !== kind)) continue;
    ids.add(id);
    const row = canvasRouteRow(raw, kind);
    if (row) rows.set(id, row);
  }
  // Resolve each authorized physical ID using its own contract. Never submit the family on its behalf.
  const parents = new Map<string, CanvasRouteModel>();
  for (const row of rows.values()) for (const alias of row.aliases) if (!ids.has(alias)) parents.set(alias, row);
  const details = new Map<string, CanvasRouteModel>();
  const sharedKey = previous?.apiKey === grant.apiKey;
  const sameCatalog = sharedKey && JSON.stringify(previous?.routes) === JSON.stringify(Object.fromEntries(rows));
  const reuse = !forceDetails && sameCatalog && (previous?.detailExpiresAt ?? 0) > Date.now();
  const pending = parents.entries();
  let incomplete = false;
  async function worker() {
    for (const [id, parent] of pending) {
      if (!isCurrent()) return;
      const old = previous?.aliasRows?.[id];
      if (reuse && old?.aliasOf === parent.id) { details.set(id, old); continue; }
      try {
        const row = canvasRouteRow(await readDirectory('/v1/models/' + encodeURIComponent(id), grant.apiKey), kind);
        if (!row || row.id !== id) throw new Error('invalid_detail');
        details.set(id, { ...row, aliasOf: parent.id });
      } catch (error) {
        if (error instanceof DirectoryError && [401, 403, 404].includes(error.status)) continue;
        incomplete = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, parents.size) }, worker));
  return { ...grant, models: grant.models.filter(id => ids.has(id)), routes: Object.fromEntries(rows),
    aliasRows: Object.fromEntries(details), detailExpiresAt: reuse ? previous?.detailExpiresAt : Date.now() + 300000,
    partialAliases: incomplete };
}

export async function readCanvasDirectories(snapshot: HuangguaAccountSnapshot, previous?: BoundDirectory, isCurrent: () => boolean = () => true, forceDetails = false): Promise<BoundDirectory> {
  const old = (kind: CanvasMediaKind) => previous?.account === snapshot.account.id
    ? previous.grants.find(g => g.category === kind) : undefined;
  const warnings: string[] = [];
  const scopes: BoundDirectory['scopes'] = {};
  const grants = await Promise.all((['text', 'image', 'video'] as const).map(async kind => {
    const grant = snapshot.connections.find(g => g.category === kind);
    if (kind === 'text') return grant;
    const name = kind === 'image' ? '图片' : '视频';
    const last = old(kind);
    if (!grant) {
      if (snapshot.mediaStatus?.[kind] === 'revoked') { warnings.push(name + '分组授权已撤销'); return; }
      if (!snapshot.mediaStatus?.[kind]) return;
      warnings.push(name + '分组暂不可用');
      if (last) scopes[kind] = previous?.scopes[kind];
      return last && { ...last, apiKey: '' };
    }
    scopes[kind] = await sha256BytesHex(new TextEncoder().encode(grant.apiKey));
    if (!isCurrent()) return;
    try {
      const result = await readGrant(grant, last, isCurrent, forceDetails);
      if (!result.models.length) warnings.push(name + '分组当前没有可用模型');
      if (result.partialAliases) warnings.push(name + '旧型号详情暂未全部更新');
      return result;
    } catch (error) {
      if (denied(error)) { warnings.push(name + '分组授权不可用'); return; }
      warnings.push(name + '目录更新失败，请重试');
      // A retained list is for display only. Never retain keys after a failed authorization read.
      if (!last || previous?.scopes[kind] !== scopes[kind]) return;
      const models = last.models.filter(id => grant.models.includes(id));
      const aliasRows = Object.fromEntries(Object.entries(last.aliasRows ?? {}).filter(([, row]) => models.includes(row.aliasOf!)));
      return { ...last, models, aliasRows, apiKey: '' };
    }
  }));
  return { account: snapshot.account.id, grants: grants.filter((g): g is HuangguaModelGrant => !!g), warnings, scopes };
}
