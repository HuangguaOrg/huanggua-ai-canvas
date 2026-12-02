import { useState } from 'react';
import { useT } from '../../i18n';
import ModalOverlay from '../shared/ModalOverlay';
import ViewportImage from '../shared/ViewportImage';
import ViewportVideo from '../shared/ViewportVideo';
import type { StudioChatMediaSource } from './studioChatMediaSource';

export function StudioChatMedia({ media, onViewImage }: {
  media: StudioChatMediaSource;
  onViewImage?: (image: StudioChatMediaSource) => void;
}) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const label = media.label || t(media.kind === 'image' ? '图片' : '视频');
  if (failed) {
    return (
      <span className="my-1 flex items-center gap-2 text-xs text-canvas-text-muted">
        <span role="status">{t(media.kind === 'image' ? '图片加载失败' : '视频加载失败')}</span>
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setFailed(false)}>
          {t('重试')}
        </button>
      </span>
    );
  }
  if (media.kind === 'video') {
    return (
      <ViewportVideo
        src={media.url}
        aria-label={t('{name} 视频播放', { name: label })}
        controls
        playsInline
        preload="none"
        onError={() => setFailed(true)}
        className="my-1 block aspect-video max-h-60 w-full rounded-lg bg-canvas-bg"
      />
    );
  }
  return (
    <button
      type="button"
      className="my-1 block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-canvas-border focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]"
      aria-label={t('查看图片 {name}', { name: label })}
      onClick={() => onViewImage?.(media)}
    >
      <ViewportImage
        src={media.url}
        alt={label}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="max-h-44 max-w-full object-contain"
      />
    </button>
  );
}

export function StudioChatImagePreview({ image, onClose }: {
  image: StudioChatMediaSource | undefined;
  onClose: () => void;
}) {
  const t = useT();
  const name = image?.label || t('图片');
  return (
    <ModalOverlay
      isOpen={!!image}
      onClose={onClose}
      ariaLabel={t('图片预览')}
      zIndex={400}
      className="w-[min(960px,90vw)] p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="truncate text-xs">{name}</span>
        <button type="button" className="ui-btn ui-btn--sm" onClick={onClose}>
          {t('关闭')}
        </button>
      </div>
      {image && <PreviewImage key={image.url} url={image.url} name={name} />}
    </ModalOverlay>
  );
}

function PreviewImage({ url, name }: { url: string; name: string }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  return failed ? (
    <p role="alert" className="text-sm text-canvas-text-muted">{t('图片加载失败')}</p>
  ) : (
    <img
      src={url}
      alt={name}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="max-h-[75vh] w-full object-contain"
    />
  );
}
