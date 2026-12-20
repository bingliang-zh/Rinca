/**
 * Redaction for logs, errors, and health payloads (spec 22 "Security and
 * Privacy").
 *
 * User queries, prompts, history, search snippets, model credentials, internal
 * tokens, and result bodies are never written to ordinary logs or health
 * payloads. This module is the single choke point for turning possibly
 * sensitive strings/objects into safe output. Every redaction is a
 * deterministic pure transformation so cold/warm runs produce identical logs.
 */

/** Keys whose values are always treated as secrets, recursively. */
const SENSITIVE_KEYS = new Set<string>([
  'apiKey',
  'api_key',
  'apikey',
  'token',
  'authorization',
  'cookie',
  'password',
  'passwd',
  'secret',
  'credential',
  'credentials',
  'internalToken',
  'internal_token',
  'oauth_token',
  'refresh_token',
  'access_token',
  'x-api-key',
]);

/** Leading secret markers that may appear in any free text. */
const SECRET_MARKER_RE =
  /(bearer|authorization|api[_-]?key|x-api-key|token|password|passwd|secret|credential|internal[_-]?token)\s*[:=]\s*/gi;

/** A bearer token that directly follows the `Bearer` scheme keyword. */
const BEARER_TOKEN_RE = /\bbearer\s+([A-Za-z0-9._~+/=-]{8,})/gi;

/** Long high-entropy-looking secrets (API keys, tokens, JWTs). */
const ENTROPY_SECRET_RE =
  /(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]{10,}){2}|[A-Za-z0-9._~+/=-]{32,})/g;

/** Redact credentials embedded in a URL: scheme://user:pass@host -> scheme://[redacted]@host. */
const URL_CREDENTIAL_RE = /(https?:\/\/)[^/@\s]*@/gi;

/** Fixed safe placeholder for a removed secret value. */
export const REDACTED = '[redacted]';

/**
 * Redact a single sensitive value. Always returns a fixed placeholder so the
 * original can never be reconstructed from logs.
 */
export function redactSecret(value: string): string {
  // The original value is intentionally never reflected in the output.
  return REDACTED;
}

function placeholderFor(value: string): string {
  return `[redacted:${value.length}]`;
}

/**
 * Redact possibly sensitive free text in place, preserving structure. Applies
 * URL-credential removal first (so `user:pass@` is always gone), then replaces
 * known secret markers, then high-entropy tokens/JWTs.
 */
export function redactText(input: string): string {
  let out = input
    .replace(URL_CREDENTIAL_RE, (match, scheme) => `${scheme}${REDACTED}@`)
    .replace(SECRET_MARKER_RE, (match, marker) => `${marker}${REDACTED} `)
    .replace(BEARER_TOKEN_RE, 'Bearer [redacted]')
    .replace(ENTROPY_SECRET_RE, (match) => (match.length >= 32 ? placeholderFor(match) : 'sk-[redacted]'));
  return out;
}

/**
 * Redact a search snippet or query for a debug log: never emit the content,
 * only a fixed bounded marker.
 */
export function redactSnippet(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  return `[redacted snippet:${trimmed.length} chars]`;
}

/**
 * Deep redact an unknown payload for logging/health. Strings are passed through
 * `redactText`; any value under a sensitive key becomes a fixed placeholder;
 * nested objects/arrays are cloned recursively. Other scalars are kept.
 */
export function redactForLog(value: unknown, maxDepth = 6, depth = 0): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= maxDepth) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((item) => redactForLog(item, maxDepth, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redactForLog(item, maxDepth, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Redact free text with a hard output cap. Used for error messages and one-line
 * log fields so a hostile provider error cannot bloat logs.
 */
export function redactMessage(value: unknown, maxLength = 300): string {
  const raw = value instanceof Error ? value.message || String(value) : String(value);
  const redacted = redactText(raw);
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}…`;
}

/** Re-export the placeholder so tests and callers share one constant. */
export { REDACTED as redactedPlaceholder };
