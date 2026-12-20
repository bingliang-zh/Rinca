import type { UsageStrings } from './types';

/**
 * Canonical English copy of the shared usage template (single source).
 *
 * The admin SPA is not localized and renders these strings verbatim.
 * The user app resolves the same values per language from
 * web/app/src/i18n/dict.json; its English values are kept in parity with
 * this file by web/app/src/i18n/dict.test.ts ("shared usage copy parity").
 * Any copy change here must be applied to the app dictionary in the same
 * change set (spec 46, "Shared usage layer").
 *
 * Allowed consumer divergence (explicit allowlist, enforced by the parity
 * test):
 *  - `sectionCaptions.daily` — the app has no key selector, so its caption
 *    says "model filters" instead of "model/key filters".
 */
export const USAGE_STRINGS: UsageStrings = {
  unknownProvider: 'Unknown provider',
  empty: 'No usage in range',
  chartEmpty: 'No data in range',
  notAvailable: 'N/A',
  cardHelp: (label) => `${label} info`,
  filters: {
    key: 'Key',
    allKeys: 'All keys',
    breakdown: 'Breakdown',
    perModel: 'Per model',
    perKey: 'Per key',
    period: 'Range',
    model: 'Model',
    allModels: 'All models',
    metric: 'Metric',
  },
  periods: { 1: 'Last 24 hours', 7: 'Last 7 days', 14: 'Last 14 days', 30: 'Last 30 days', 90: 'Last 90 days' },
  sections: { daily: 'Daily usage', byModel: 'Model share', allRequests: 'All requests' },
  sectionCaptions: {
    daily: 'The active range and model/key filters apply here and to the summary cards.',
    byModel: 'Share within the same filtered usage range.',
    perf: 'Each dot is one request in the selected range; no aggregation. Use the model selector to focus one model.',
  },
  metrics: { requests: 'Requests', requestsRate: 'REQ / SR', input: 'Input tokens', output: 'Output tokens', cacheRead: 'Cache read', cost: 'Cost' },
  table: { time: 'Time', model: 'Model', endpoint: 'Endpoint', reasoning: 'Reasoning', status: 'Status', stream: 'Stream', cost: 'Cost', duration: 'Duration' },
  detail: {
    time: 'Time', status: 'Status', stream: 'Stream', duration: 'Duration',
    provider: 'Provider', model: 'Model', endpoint: 'Endpoint', reasoning: 'Reasoning',
    in: 'In', out: 'Out', cacheRead: 'Cache read', cost: 'Cost',
    ttft: 'TTFT', prefillTps: 'Prefill (≤ actual)', decode: 'Decode time', decodeTps: 'Decode rate', error: 'Error',
  },
  pager: { prev: '‹ Prev', next: 'Next ›' },
  perf: {
    title: 'Request performance',
    loading: 'Loading request performance…',
    sampled: 'Showing {shown} of {total} requests (sampled)',
    burstLabel: 'burst — no resolved decode window',
    ttft: { title: 'Time to first token', caption: 'How long until the first output token, queue wait included. Streaming rows only.', empty: 'No TTFT data in range' },
    prefill: {
      title: 'Prefill rate (estimated)',
      caption: 'Average prefill speed; queue wait is included, so it reads at or below the true engine speed. Streaming rows only.',
      empty: 'No prefill data in range',
      estimatedHelp: 'Estimated value: the hub only sees the proxied stream — it has no engine-side telemetry — so prefill speed is inferred from proxy stream timing (input + cache-read tokens ÷ time to first output token), which includes queue wait and network effects.',
    },
    decode: {
      title: 'Decode throughput (estimated)',
      caption: 'Output tokens per second while generating. Streaming rows only.',
      empty: 'No decode data in range',
      /** Decode panel only: label for the burst-sample visibility switch. */
      showBurst: 'Show burst samples',
      estimatedHelp: 'Estimated value: the hub only sees the proxied stream — it has no engine-side telemetry — so decode throughput is inferred from proxy stream timing (output tokens ÷ first→last output-token window), which buffering or missing frames can skew.',
    },
    e2e: { title: 'End-to-end time', caption: 'Request start to finish, streaming and non-streaming rows.', empty: 'No end-to-end data in range' },
  },
};
