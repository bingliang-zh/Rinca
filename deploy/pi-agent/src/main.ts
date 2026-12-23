/**
 * Bridge process entry point (spec 22 "Deployment Contract").
 *
 * Loads config from the documented environment, wires the private SearXNG
 * service, and starts the HTTP bridge bound to the address chosen by the
 * operator. Every accepted turn builds a fresh Pi runtime and real
 * `AgentSession` executor (see `agentSession.ts`); fails fast on missing
 * secrets so a misconfigured container cannot serve a weakened policy. No
 * secrets, queries, or model text are ever logged here.
 */

import type { Server } from 'node:http';
import { applyExaEnv, applySearxngEnv, loadBridgeConfig, type BridgeConfig } from './config.js';
import { createPiSdkProbe, PiAgentSessionRuntime, probePiSdkWith } from './agentSession.js';
import { PiCompactor, createPiRuntimeAdapter } from './piAdapter.js';
import { createAgentBridgeServer, createDisabledAgentBridgeServer, createSearchService, type SearchService } from './server.js';
import type { AgentBridgeDependencies } from './server.js';

async function startBridge(): Promise<void> {
  const config: BridgeConfig = loadBridgeConfig(process.env);

  // No selected search provider is configured (searxng without a base URL,
  // or a custom Exa gateway without EXA_API_KEY): stay up in unconfigured mode (503 /health)
  // instead of exiting, so Compose can report the missing required
  // capability through preflight without a crash loop.
  if (!config.searchReady) {
    const server = createDisabledAgentBridgeServer();
    await listenAndServe(server, config);
    process.stdout.write(
      `pi-agent bridge disabled: search provider ${config.searchProvider} is not configured (set PI_SEARXNG_BASE_URL or EXA_API_KEY); /health reports 503 until configured\n`,
    );
    return;
  }

  // pi-web-access reads SEARXNG_BASE_URL / EXA_API_KEY from the environment,
  // not the PI_-prefixed operator knobs; project them before any turn can run
  // (review item #1 / P0). The provider choice itself is materialized by the
  // image entrypoint from PI_SEARCH_PROVIDER.
  applySearxngEnv(config);
  applyExaEnv(config);

  // Prove at startup that the pinned SDK can build and dispose a real
  // AgentSession with pi-web-access + the Hub policy extension, and use its
  // actual registration result as the /health tool allowlist (review item #6:
  // the old preflight only picked a catalog model and /health served a
  // hard-coded constant). A probe failure does not crash the bridge; /health
  // then reports sdk_probe.ok=false with ready=false / HTTP 503 so the Hub
  // preflight fails closed and stops offering agent mode.
  const sdkProbe = await createPiSdkProbe({ searchProvider: config.searchProvider });

  // Every accepted turn gets its own request-scoped Pi runtime + provider
  // registry (review item #2), so concurrent turns can never cross endpoint or
  // API-key state. Each turn also runs the real `AgentSession` + pi-web-access
  // tool loop inside Pi (spec 22). The compaction executor is factory-built per
  // turn with its own independent runtime too, so a long-lived compactor can
  // never retain another turn's endpoint/API-key registration.
  const searchService: SearchService | null = createSearchService(config);
  if (!searchService) {
    // searchReady above guarantees a provider factory; this guards future
    // readiness/dispatch divergence rather than a runtime operator error.
    throw new Error(`search provider ${config.searchProvider} is ready but has no service factory`);
  }
  const deps: AgentBridgeDependencies = {
    createExecutor: async ({ policy }) =>
      new PiAgentSessionRuntime({ runtime: await createPiRuntimeAdapter(), policy }),
    createCompactor: async () =>
      new PiCompactor({
        runtime: await createPiRuntimeAdapter(),
        providerId: 'self-host',
        modelId: '',
      }),
    searxng: searchService,
    sdkProbe,
    // Per-model probe for the Hub preflight SDK node: build + dispose a real
    // AgentSession for the selected eligible Agent endpoint, no prompt.
    probeSession: (endpoint) => probePiSdkWith(endpoint, { searchProvider: config.searchProvider }),
    getToolAllowlist: () => sdkProbe.tools,
  };

  const server = createAgentBridgeServer(config, deps);
  await listenAndServe(server, config);
  // Safe startup line: no token, key, URL, query, or model text.
  process.stdout.write(`pi-agent bridge listening on ${config.host}:${portOf(server, config)} (concurrency=${config.maxConcurrentTurns}, queue=${config.maxQueue})\n`);
}

/** Bind the server to the configured address and wire signal shutdown. */
async function listenAndServe(server: Server, config: BridgeConfig): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const shutdown = (signal: string): void => {
    process.stdout.write(`pi-agent bridge received ${signal}; shutting down\n`);
    const timer = setTimeout(() => process.exit(1), 5000);
    timer.unref?.();
    server.closeAllConnections?.();
    server.close(() => {
      clearTimeout(timer);
      process.exit(0);
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

function portOf(server: Server, config: BridgeConfig): number {
  const address = server.address();
  return typeof address === 'object' && address ? address.port : config.port;
}

startBridge().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`pi-agent bridge failed to start: ${message}\n`);
  process.exit(1);
});
