/* Messages typed into a running Pi (for example confirmed with Enter in the
   Pi TUI) wait in its steering or follow-up queue until Pi consumes them. The
   snapshot reports them under `queued`; both chat renderers show them as
   pending so the user's words are visible before the real message lands. */
export type PiQueued = { steering: string[]; followUp: string[] };

export function queuedMessages(queued?: PiQueued): string[] {
  return [...queued?.steering ?? [], ...queued?.followUp ?? []];
}
