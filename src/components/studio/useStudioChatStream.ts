import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { streamStudioChat, stopStudioChat } from '../../services/studioExecutionService';
import { useAppStore } from '../../store/useAppStore';
import type { StudioChatFrame } from '../../types/studio';
import type { StudioScope } from '../../services/studioWorkspaceService';

export function useStudioChatStream(
  { projectId, episodeId }: StudioScope,
  sessionId: string | null | undefined,
  historyLimit: number,
  enabled: boolean,
) {
  const epoch = useAppStore(s => s.studioEpoch);
  const key = JSON.stringify([epoch, projectId, episodeId, sessionId, historyLimit]);
  const [state, setState] = useState<{ key: string; frame: StudioChatFrame }>();
  useEffect(() => {
    if (!enabled || !sessionId || !isTauri()) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let streamId: string;
    let failures = 0;
    const open = async () => {
      streamId = crypto.randomUUID();
      try {
        await streamStudioChat(streamId, { projectId, episodeId, sessionId, historyLimit }, frame => {
          const app = useAppStore.getState();
          if (!active || frame.sessionId !== sessionId || app.studioEpoch !== epoch
              || app.studioExecutions[projectId + '/' + episodeId]?.sessionId !== sessionId) return;
          failures = 0;
          setState(previous => ({ key, frame: { ...(previous?.key === key ? previous.frame : {}), ...frame } }));
        });
      } catch { /* the regular desktop poll remains available while reconnecting */ }
      if (active) {
        failures += 1;
        setState(undefined);
        timer = setTimeout(() => void open(), Math.min(4000, failures * 750));
      }
    };
    void open();
    return () => {
      active = false;
      clearTimeout(timer);
      void stopStudioChat(streamId).catch(() => {});
    };
  }, [enabled, episodeId, epoch, historyLimit, key, projectId, sessionId]);
  return enabled && state?.key === key ? state.frame : undefined;
}
