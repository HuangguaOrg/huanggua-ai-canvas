import type { StudioArtifact } from '../../types/studio';
import type { ChatMarkdownLink } from '../chat/ChatMarkdown';

export interface StudioChatMediaSource {
  kind: 'image' | 'video';
  url: string;
  label: string;
}

const IMAGE_EXTENSION = /\.(?:avif|gif|jpe?g|png|webp)$/i;
const VIDEO_EXTENSION = /\.(?:m4v|mov|mp4|webm)$/i;
const RASTER_DATA_URL = /^data:image\/(?:avif|gif|jpe?g|png|webp);base64,[a-z0-9+/=]+$/i;

export function resolveStudioChatMedia(
  link: ChatMarkdownLink,
  project: string | undefined,
  artifacts: ReadonlyMap<string, StudioArtifact>,
): StudioChatMediaSource | undefined {
  const href = link.href.trim();
  const projectFiles = project ? '/api/v1/files/' + encodeURIComponent(project) + '/' : '';
  let name = href.replace(/^\.\//, '');
  if (projectFiles && href.startsWith(projectFiles)) {
    name = href.slice(projectFiles.length).split(/[?#]/, 1)[0];
  }

  // Project paths are lookup keys only. The URI comes from the existing
  // artifact import, whose native handler verifies project ownership and hash.
  let artifact = artifacts.get(name);
  if (!artifact && name.includes('%')) {
    try { artifact = artifacts.get(decodeURIComponent(name)); } catch { /* Malformed path. */ }
  }
  if (artifact?.url && (artifact.kind === 'image' || artifact.kind === 'video')) {
    const label = link.label || artifact.name.split('/').at(-1) || artifact.name;
    return { kind: artifact.kind, url: artifact.url, label };
  }

  if (link.image && RASTER_DATA_URL.test(href)) return { kind: 'image', url: href, label: link.label };
  if (!/^https?:\/\//i.test(href)) return;
  let remote: URL;
  try { remote = new URL(href); } catch { return; }
  const host = remote.hostname.replace(/\.$/, '');
  if (remote.username || remote.password || host === 'localhost' ||
    host.endsWith('.localhost') || host.startsWith('127.') || host === '[::1]') return;

  const label = link.label || remote.pathname.split('/').at(-1) || '';
  if (VIDEO_EXTENSION.test(remote.pathname)) return { kind: 'video', label, url: remote.href };
  if (link.image || IMAGE_EXTENSION.test(remote.pathname)) return { kind: 'image', label, url: remote.href };
}
