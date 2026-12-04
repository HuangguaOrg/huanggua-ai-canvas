import { useId, useState } from 'react';
import { ChevronDown, ChevronRight, ListChecks, Loader2 } from 'lucide-react';
import { useT } from '../../i18n';
import ReasoningPanel from '../chat/ReasoningPanel';
import type { StudioToolStep } from './studioChatFormatter';

export default function StudioChatProcess({ active, steps, thinking, thinkingActive, hint, waiting }: {
  active: boolean;
  steps: StudioToolStep[];
  thinking: string[];
  thinkingActive?: boolean;
  hint?: string | null;
  waiting?: boolean;
}) {
  const t = useT();
  const bodyId = useId();
  const [choice, setChoice] = useState<{ active: boolean; open: boolean }>();
  // A manual choice applies to this phase. Finishing the turn always starts closed.
  const hasDetails = Boolean(steps.length || thinking.length || hint);
  const open = hasDetails && (choice?.active === active ? choice.open : active);
  if (!hasDetails && !waiting) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  const reasoning = thinking.join('\n\n');
  return <section>
    <button type="button" className="studio-step-pill text-left disabled:cursor-default" disabled={!hasDetails}
      aria-expanded={open} aria-controls={bodyId}
      onClick={() => setChoice({ active, open: !open })}>
      {active ? <Loader2 size={11} className="shrink-0 motion-safe:animate-spin" aria-hidden="true" />
        : <ListChecks size={12} className="shrink-0" aria-hidden="true" />}
      <span>{t(active ? '正在处理' : '处理过程')}</span>
      {hasDetails && <Chevron size={12} className="shrink-0" aria-hidden="true" />}
    </button>
    <div id={bodyId} hidden={!open} className="mt-1 space-y-1 border-l border-canvas-border pl-3">
      {open && <>
        {hint && <p className="text-[11px] text-canvas-text-secondary">{hint}</p>}
        {!!thinking.length && <ReasoningPanel content={reasoning.slice(0, 12000)}
          truncated={reasoning.length > 12000} active={active && thinkingActive} />}
        {!!steps.length && <ol className="space-y-1 pb-1 text-[11px] text-canvas-text-secondary">
          {steps.map(step => <li key={step.key} className="break-words">
            {step.label}{step.count > 1 && ` ×${step.count}`}
          </li>)}
        </ol>}
      </>}
    </div>
  </section>;
}
