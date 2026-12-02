import { describe, expect, it } from 'vitest';
import { resolveStudioChatMedia } from '../../src/components/studio/studioChatMediaSource';
import type { StudioArtifact } from '../../src/types/studio';

const video: StudioArtifact = {
  id: 'registered-video',
  name: 'renders/广告 成片.mp4',
  kind: 'video',
  size: 1024,
  url: 'asset://localhost/video',
};
const artifacts = new Map([[video.name, video]]);

describe('studio chat media preview', () => {
  it('plays media by its registered project path or same-project download link', () => {
    for (const href of [
      './renders/广告 成片.mp4',
      '/api/v1/files/ad-project/renders/%E5%B9%BF%E5%91%8A%20%E6%88%90%E7%89%87.mp4?v=1',
    ]) {
      expect(resolveStudioChatMedia({ href, label: '广告成片', image: false }, 'ad-project', artifacts)).toEqual({
        url: video.url, kind: 'video', label: '广告成片',
      });
    }
  });

  it('recognizes signed video links and image syntax with an extensionless source', () => {
    const clip = 'https://media.example/clip.MP4?download=1#t=0.2';
    expect(resolveStudioChatMedia({ href: clip, label: '', image: false }, undefined, artifacts)).toEqual({
      url: clip, kind: 'video', label: 'clip.MP4',
    });
    const poster = 'https://media.example/poster?id=1';
    expect(resolveStudioChatMedia({ href: poster, label: '海报', image: true }, undefined, artifacts)).toEqual({
      url: poster, kind: 'image', label: '海报',
    });
    const jpeg = 'data:image/jpeg;base64,AA==';
    expect(resolveStudioChatMedia({ href: jpeg, label: '附图', image: true }, undefined, artifacts)).toEqual({
      url: jpeg, kind: 'image', label: '附图',
    });
  });

  it.each([
    '/api/v1/files/another-project/renders/%E5%B9%BF%E5%91%8A%20%E6%88%90%E7%89%87.mp4',
    'renders/unregistered.mp4',
    'file:///private/media.png',
    'asset://localhost/private.png',
    'https://asset.localhost/private.png',
    'http://127.0.0.1:9000/private.png',
    'javascript:alert(1)',
    'data:image/svg+xml;base64,AA==',
  ])('does not turn %s into a preview', href => {
    expect(resolveStudioChatMedia({ href, label: '媒体', image: true }, 'ad-project', artifacts)).toBeUndefined();
  });
});
