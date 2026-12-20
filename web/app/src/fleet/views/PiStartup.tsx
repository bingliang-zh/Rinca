import type { AgentDetail } from '../../harness/api';
import { useT } from '../../i18n/i18n';
import styles from '../styles/piStartup.module.css';

export default function PiStartup({ pi }: { pi?: AgentDetail['pi'] }) {
  const t = useT();
  if (!pi) return null;
  const groups = [
    { source: 'skill', label: t('fleet.pi_skills') },
    { source: 'prompt', label: t('fleet.pi_prompts') },
    { source: 'extension', label: t('fleet.pi_extension_commands') },
  ];
  const lines = groups.map(group => ({
    source: group.source, label: group.label,
    names: pi.commands.filter(command => command.source === group.source)
      .map(command => group.source === 'skill' ? command.name.replace(/^skill:/, '') : `/${command.name}`),
  })).filter(line => line.names.length);
  // A session that has nothing to announce renders no block at all: the box
  // paints its own background, so an empty one would read as a blank bar.
  if (pi.sessionVersion === undefined && !lines.length && !pi.diagnostics && !pi.events.length) return null;
  return <div className={styles.startup} data-pi-startup data-message-kind="info">
    {pi.sessionVersion !== undefined && <div>{t('fleet.pi_session_format', { version: pi.sessionVersion })}</div>}
    {lines.map(line => <div key={line.source}><span>{line.label}</span> {line.names.join(', ')}</div>)}
    {pi.diagnostics && <pre role="status">{pi.diagnostics}</pre>}
    {pi.events.map((event, index) => <pre key={index} role="status">{event}</pre>)}
  </div>;
}
