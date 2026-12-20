import { awaitWithAbort, fetchWithUpstreamTimeout } from './upstream';

export const DEFAULT_CODEX_CLIENT_VERSION = '0.162.1';

const CODEX_VERSION_CACHE_TTL_MS = 60 * 60 * 1000;
const CODEX_VERSION_FALLBACK_CACHE_TTL_MS = 5 * 60 * 1000;
const CODEX_RELEASE_TIMEOUT_MS = 5_000;
const CODEX_RELEASE_URL = 'https://api.github.com/repos/openai/codex/releases/latest';
const STABLE_RELEASE_TAG = /^rust-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?![\s\S])/;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ResolveCodexClientVersionOptions {
  fetchImpl?: FetchLike;
  onWarning?: (message: string) => void;
  signal?: AbortSignal;
}

export interface OpenAiCodexModelProfile {
  useResponsesLite: boolean;
  supportVerbosity: boolean;
  defaultVerbosity?: string;
  defaultReasoningLevel?: string;
  supportsParallelToolCalls?: boolean;
}

let cachedVersion: string | null = null;
let lastSuccessfulVersion: string | null = null;
let cacheExpiresAt = 0;
let inFlight: Promise<string> | null = null;

function stableReleaseVersion(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const release = value as Record<string, unknown>;
  if (release.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') return null;
  return release.tag_name.match(STABLE_RELEASE_TAG)?.[1] ?? null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function openAiCodexModelProfile(row: unknown): OpenAiCodexModelProfile {
  const source = row && typeof row === 'object' && !Array.isArray(row)
    ? row as Record<string, unknown>
    : {};
  return {
    useResponsesLite: source.use_responses_lite === true,
    supportVerbosity: source.support_verbosity === true,
    defaultVerbosity: optionalString(source.default_verbosity),
    defaultReasoningLevel: optionalString(source.default_reasoning_level),
    supportsParallelToolCalls: typeof source.supports_parallel_tool_calls === 'boolean'
      ? source.supports_parallel_tool_calls
      : undefined,
  };
}

export async function resolveCodexClientVersion(
  options: ResolveCodexClientVersionOptions = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  const now = Date.now();
  if (cachedVersion && now < cacheExpiresAt) return cachedVersion;
  if (inFlight) return awaitWithAbort(inFlight, options.signal);

  // Model discovery must not inherit the much longer generation timeout just
  // because GitHub Releases is unavailable. A stale version is preferable to
  // blocking every first catalog load.
  const fetchImpl = options.fetchImpl
    ?? ((url: string, init?: RequestInit) => fetchWithUpstreamTimeout(url, init, CODEX_RELEASE_TIMEOUT_MS));
  inFlight = (async () => {
    try {
      const response = await fetchImpl(CODEX_RELEASE_URL, {
        headers: { accept: 'application/vnd.github+json' },
      });
      if (response.ok) {
        const version = stableReleaseVersion(await response.json());
        if (version) {
          cachedVersion = version;
          lastSuccessfulVersion = version;
          cacheExpiresAt = Date.now() + CODEX_VERSION_CACHE_TTL_MS;
          return version;
        }
      }
    } catch {
      // The model catalog remains usable during GitHub outages.
    }

    const fallbackVersion = lastSuccessfulVersion ?? DEFAULT_CODEX_CLIENT_VERSION;
    options.onWarning?.(
      `Could not determine the current Codex client version; using ${fallbackVersion}. Retrying after five minutes.`,
    );
    cachedVersion = fallbackVersion;
    cacheExpiresAt = Date.now() + CODEX_VERSION_FALLBACK_CACHE_TTL_MS;
    return fallbackVersion;
  })().finally(() => {
    inFlight = null;
  });
  return awaitWithAbort(inFlight, options.signal);
}

/** Test-only cache reset. */
export function resetCodexClientVersionCacheForTests(): void {
  cachedVersion = null;
  lastSuccessfulVersion = null;
  cacheExpiresAt = 0;
  inFlight = null;
}
