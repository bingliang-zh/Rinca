import { useContext, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { agentApi, type PiTerminalOutput } from '../../harness/api';
import { useT } from '../../i18n/i18n';
import { authToken, runtimeId, runtimeRequestId } from '../api';
import { fleetOutcomeUnknown } from '../realtime';
import FleetStatusOverlay, { FleetConnectionLost } from '../FleetStatusOverlay';
import styles from '../styles/piTerminal.module.css';

type TerminalStatus = { kind: 'connecting' | 'missing' | 'disconnected' | 'closed'; code?: string };

export default function PiTerminal({ session, runtime }: { session: string; runtime?: string | null }) {
  const element = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<TerminalStatus | null>({ kind: 'connecting' });
  const [operation, setOperation] = useState<'unknown' | 'not_sent' | null>(null);
  const t = useT(), token = authToken();
  const connectionLost = useContext(FleetConnectionLost);
  useEffect(() => {
    const host = element.current;
    if (!host) return;
    setStatus({ kind: 'connecting' });
    setOperation(null);
    const api = agentApi(token, runtimeRequestId(runtime || runtimeId() || 'legacy-default'), true);
    const terminal = new Terminal({ cursorBlink: true, scrollback: 5000, fontSize: 13, theme: { background: '#101010' } });
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(host);
    const controller = new AbortController();
    const { signal } = controller;
    let ready = false, cursor = 0, stream = '', size = '', sending = false, buffer = '', epoch = 0;
    let writing = false, stop = () => {};
    const output: Array<{ event: PiTerminalOutput; ack: () => void; epoch: number }> = [];
    const sendSize = () => {
      if (signal.aborted || !ready || !host.clientWidth || !host.clientHeight) return;
      const cols = Math.max(2, Math.min(500, terminal.cols)), rows = Math.max(2, Math.min(300, terminal.rows));
      const next = `${cols}:${rows}`;
      if (size === next) return;
      size = next;
      const currentEpoch = epoch;
      void api.terminalResize(session, cols, rows, signal).catch(() => { if (currentEpoch === epoch && size === next) size = ''; });
    };
    const resize = () => {
      if (!host.clientWidth || !host.clientHeight) return;
      fit.fit();
      sendSize();
    };
    const observer = new ResizeObserver(resize); observer.observe(host); resize();
    const input = terminal.onData(async data => {
      if (!ready || signal.aborted) return;
      if (buffer.length + data.length > 64 * 1024) { setOperation(previous => previous === 'unknown' ? previous : 'not_sent'); return; }
      setOperation(null);
      buffer += data;
      if (sending) return;
      sending = true;
      const currentEpoch = epoch;
      try {
        while (buffer && ready && !signal.aborted && currentEpoch === epoch) {
          const chunk = /^[\s\S]{1,4096}/u.exec(buffer)![0];
          buffer = buffer.slice(chunk.length);
          await api.terminalInput(session, chunk, signal);
        }
      } catch (error) {
        if (!signal.aborted) {
          setOperation(fleetOutcomeUnknown(error) ? 'unknown' : 'not_sent');
          if (currentEpoch === epoch) buffer = '';
        }
      } finally { if (currentEpoch === epoch) sending = false; }
    });
    const drainOutput = () => {
      if (signal.aborted || writing || !output.length) return;
      const { event, ack, epoch: outputEpoch } = output.shift()!;
      writing = true;
      // Serialize resets with emulator writes. Resume only from applied output.
      if (event.reset) { terminal.reset(); size = ''; }
      const applied = () => {
        if (signal.aborted) return;
        cursor = event.cursor; stream = event.stream;
        writing = false;
        ack();
        if (event.exited) {
          ready = false;
          setStatus({ kind: 'closed' });
          stop(); controller.abort();
        } else {
          if (event.replayComplete && outputEpoch === epoch) { ready = true; setStatus(null); sendSize(); }
          if (event.reset) sendSize();
          drainOutput();
        }
      };
      if (event.data) terminal.write(event.data, applied);
      else applied();
    };
    stop = api.watchTerminal(session, () => writing || output.length ? null : { cursor, ...(stream ? { terminalStream: stream } : {}) },
      (event, ack) => { output.push({ event, ack, epoch }); drainOutput(); }, error => {
        if (signal.aborted) return;
        ready = false; buffer = ''; size = ''; sending = false; epoch++;
        setStatus({ kind: error.status === 404 ? 'missing' : 'disconnected', code: error.code });
      }, () => {});
    if (host.clientWidth && host.clientHeight) terminal.focus();
    return () => { controller.abort(); stop(); observer.disconnect(); input.dispose(); terminal.dispose(); };
  }, [runtime, session, token]);
  const label = status && t({
    connecting: 'fleet.pi_terminal_connecting',
    missing: 'fleet.pi_terminal_unavailable',
    disconnected: status.code === 'terminal_backpressure' ? 'fleet.terminal_output_behind'
      : status.code === 'device_unavailable' ? 'fleet.device_reconnecting' : 'fleet.pi_terminal_disconnected',
    closed: 'fleet.pi_terminal_closed',
  }[status.kind]);
  return <div className={styles.container} data-pi-terminal>
    <div className={styles.terminal} ref={element} />
    {label && !connectionLost && <FleetStatusOverlay label={label} spinning={status?.kind !== 'closed'} />}
    {operation && <div role="alert" className={styles.warning}>{t(operation === 'unknown' ? 'fleet.operation_outcome_unknown' : 'fleet.terminal_input_not_sent')}</div>}
  </div>;
}
