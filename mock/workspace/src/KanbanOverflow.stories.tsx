import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview.tsx';
import { captureInRunner } from './acceptance';

/* The Kanban view renders every session of a device in all three columns, so
   a machine with dozens of idle/finished sessions turns one lane into a very
   long page. The statusPlan repeats per device: over 2 online devices the
   18-step pattern gives each lane 7 idle (collapsed drawer), 3 running and
   8 finished cards. */
const args: WorkspacePreviewArgs = {
  view: 'kanban', sessionCount: 36, deviceCount: 3, width: 980, height: 620,
  statusPlan: ['idle', 'running', 'completed', 'idle', 'running', 'completed', 'idle', 'completed', 'idle',
    'completed', 'idle', 'completed', 'idle', 'completed', 'running', 'completed', 'completed', 'idle'],
};

export default {
  title: 'App/Fleet/KanbanOverflow',
  render: (a: WorkspacePreviewArgs) => <WorkspacePreview {...a} />,
};

/* The golden shows the Finished drawer opened: a collapsed column hides the
   card styling that the golden has to pin. */
async function openFinished(canvasElement: HTMLElement) {
  // Third column of every device lane is Finished, whatever the UI language.
  for (const lane of canvasElement.querySelectorAll('[data-device-lane]'))
    (lane.querySelectorAll('[data-board-column]')[2]?.querySelector('[data-column-toggle]') as HTMLButtonElement | null)?.click();
}

export const Overflow = {
  args,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await new Promise(resolve => setTimeout(resolve, 500));
    await openFinished(canvasElement);
    await captureInRunner('[data-kanban]', 'kanban-overflow');
  },
};
