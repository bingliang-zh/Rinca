import { useState } from 'react';
import Popover from '@mui/material/Popover';
import { Button } from '@hub/shared';
import { useT } from '../i18n/i18n';
import type { AgentDetail } from './api';

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * Context pressure as a ring: the arc is the fraction used, so no number has
 * to be read to see how full the window is. The exact figures live in the
 * hover text and the compact prompt. The ring is the only control here, so it
 * also carries the compaction state by turning, and the two states without a
 * reading stay honest: a pick that is not the session model yet reads as an
 * empty gauge, and a context that cannot be measured at all keeps the ring and
 * puts a question mark inside it. Both are inert and say why on hover.
 */
export function AgentContext({ detail, busy, stale, onCompact }: {
  detail?: AgentDetail; busy: boolean;
  /** True when the current pick has not been sent, so the reading is about a
   *  different context than the one being chosen. */
  stale: boolean; onCompact: () => void;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const usage = detail?.context;
  const state = detail?.state;
  const measured = usage?.percent ?? null;
  // Nothing was ever measured, as opposed to a reading that is about another
  // context: only the first case has no gauge to draw.
  const unmeasured = !state || measured == null;
  // A pick that differs from the session model makes the reading about a
  // different context, so the gauge draws empty rather than a figure that
  // would look current, and Compact is not offered until it is sent.
  const arc = stale ? 0 : measured;
  const percent = stale ? null : measured;
  const compacting = state && ['queued', 'running'].includes(state.compact);
  const failed = state?.compact === 'failed';
  const showCompactState = state && state.compact !== 'idle';
  const readout = usage?.tokens == null ? t('agent.contextUnknown')
    : `${usage.tokens.toLocaleString()} / ${usage.contextWindow.toLocaleString()} · ${percent?.toFixed(1)}%`;
  const hint = stale ? t('agent.contextStale')
    : unmeasured ? t('agent.contextUnknown') : readout;
  const openable = !!state && percent != null;
  const threshold = usage?.autoCompactThresholdTokens;
  // The ring is the reading; the button carries its name and the tooltip its
  // figures, so nothing has to be spelled out in text on the control itself.
  // Compaction turns the ring itself rather than adding a second spinner.
  const spinning = !!compacting;
  const tone = failed ? 'danger' : 'default';
  const arcLength = arc ? (arc / 100) * CIRCUMFERENCE : 0;
  const ring = <svg className="agent-context-ring" data-tone={tone}
    data-spin={spinning ? 'true' : undefined}
    width="20" height="20" viewBox="0 0 20 20"
    {...(spinning
      ? { role: 'progressbar', 'aria-label': t(`agent.compact.${state.compact}`) }
      : { 'aria-hidden': 'true' })}>
    <circle className="agent-context-track" cx="10" cy="10" r={RADIUS} fill="none" strokeWidth="3" />
    {/* A zero reading draws no arc. While compaction runs with nothing to
        turn, a quarter arc stands in so the animation stays visible. */}
    {(arcLength > 0 || spinning) && <circle className="agent-context-fill" cx="10" cy="10" r={RADIUS}
      fill="none" strokeWidth="3" strokeLinecap="butt" transform="rotate(-90 10 10)"
      strokeDasharray={`${arcLength || CIRCUMFERENCE / 4} ${CIRCUMFERENCE}`} />}
  </svg>;
  return <>
    {/* The span carries the hover text for both states, including when the
        ring is not a button. */}
    <span className="agent-context-control" data-tooltip={hint}>
      {openable
        ? <Button type="button" variant="ghost" className="agent-context-button"
          aria-label={t('agent.context')} aria-haspopup="dialog" aria-expanded={!!anchor}
          onClick={e => setAnchor(e.currentTarget)}>{ring}</Button>
        : <span className="agent-context-inert">
          {unmeasured ? <svg className="agent-context-ring" data-tone="unknown"
            width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
            <circle className="agent-context-track" cx="10" cy="10" r={RADIUS} fill="none" strokeWidth="3" />
            <text className="agent-context-glyph" x="10" y="10" textAnchor="middle"
              dominantBaseline="central">?</text>
          </svg> : ring}
        </span>}
    </span>
    <Popover open={!!anchor} anchorEl={anchor} onClose={() => setAnchor(null)} transitionDuration={0}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }} transformOrigin={{ vertical: 'top', horizontal: 'left' }}
      slotProps={{ paper: { className: 'agent-context-popover', role: 'dialog', 'aria-label': t('agent.compactPrompt') } }}>
      <p>{t('agent.compactPrompt')}</p>
      <div className="agent-state-note">{readout}
        {usage?.estimated ? ` · ${t('agent.estimated')}` : ''}
      </div>
      {threshold != null && <div className="agent-state-note">
        {t('agent.autoCompactAt', { tokens: threshold.toLocaleString() })}
      </div>}
      {showCompactState && <div className="agent-state-note" role="status">
        {t('agent.compactState', { state: t(`agent.compact.${state.compact}`) })}
      </div>}
      {state?.compactError && <div className="chat-attachment-error">{state.compactError}</div>}
      {/* Clicking outside closes the prompt, so a second cancel button is noise. */}
      <div className="agent-context-actions">
        <Button type="button" variant="primary" size="sm" disabled={!state || busy || !!compacting}
          onClick={() => { setAnchor(null); onCompact(); }}>{t('agent.compact')}</Button>
      </div>
    </Popover>
  </>;
}
