import { pollStudioExecutions } from '../../services/studioExecutionService';

/** The episode poll updates these rows. Opening progress never authorizes a batch. */
export default function StudioVideoTaskProgress({ rows }: { rows: { id: string; label: string }[] }) {
  return <details className="text-xs" onToggle={event => {
    if (event.currentTarget.open) void pollStudioExecutions({ historyOnly: true });
  }}>
    <summary className="ui-btn ui-btn--sm cursor-pointer">跟进原任务</summary>
    <ul aria-label="原视频任务进度" className="mt-2 space-y-1">
      {rows.map(row => <li key={row.id} className="flex items-center justify-between gap-3">
        <span>{row.id}</span><span>{row.label}</span>
      </li>)}
    </ul>
  </details>;
}
