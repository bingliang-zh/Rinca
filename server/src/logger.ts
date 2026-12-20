import type { Provider } from './providers';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEvent {
  ts: string;
  level: LogLevel;
  event: string;
  message: string;
  requestId?: string;
  apiKeyId?: string;
  provider?: Provider;
  model?: string;
  publicPath?: string;
  upstreamPath?: string;
  status?: number;
  durationMs?: number;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export type LogEventInput = Omit<LogEvent, 'ts'> & { ts?: string };
type LogSink = (event: LogEvent) => void;

let testSink: LogSink | null = null;
const REDACTED = '[REDACTED]';
const SENSITIVE_DETAIL_KEY = /^(?:authorization|auth[_-]?headers?|api[_-]?keys?|tokens?|secrets?|passwords?|raw[_-]?body|request[_-]?body|response[_-]?body|body|headers?|request[_-]?headers?|response[_-]?headers?)$/i;

function defaultSink(event: LogEvent): void {
  if (process.env.NODE_ENV === 'test') return;
  const line = JSON.stringify(event);
  if (event.level === 'error') console.error(line);
  else if (event.level === 'warn') console.warn(line);
  else if (event.level === 'info') console.info(line);
  else console.debug(line);
}

export function emitLogEvent(input: LogEventInput): LogEvent {
  const { ts, ...rest } = input;
  const event: LogEvent = {
    ts: ts ?? new Date().toISOString(),
    ...rest,
  };
  if (event.publicPath) event.publicPath = event.publicPath.replace(
    /(\/api\/agent\/harness\/preview\/[^/]+\/)[^/?]+/g, '$1[REDACTED]',
  );
  if (rest.details) event.details = sanitizeDetails(rest.details);
  (testSink ?? defaultSink)(event);
  return event;
}

export function setLogSinkForTests(sink: LogSink | null): void {
  testSink = sink;
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_DETAIL_KEY.test(key) ? REDACTED : sanitizeValue(child);
  }
  return out;
}

function sanitizeDetails(details: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(details) as Record<string, unknown>;
}
