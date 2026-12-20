/**
 * Deterministic lifecycle tests for the real Pi `AgentSession` runtime
 * (review-fix plan, Role 2 "Pi SDK loader/session/adapter lifecycle").
 *
 * These tests replace the SDK loader/session seams with fakes so every
 * failure path can be exercised without a network or a real loader:
 *  - loader reload failure and partial `createAgentSession` failure;
 *  - prompt rejection, abort, and late-success-after-abort;
 *  - exactly-once session/subscription/scratch cleanup and a harmless,
 *    idempotent late/repeated `dispose()`;
 *  - strict loader/tool allowlist and disabled SDK retry/compaction settings.
 *
 * The SDK module is mocked HERE only in this file (vitest scopes `vi.mock` to
 * the test file), so `agentSession.test.ts`, `piAdapter.test.ts`, and the
 * other real-SDK suites are unaffected.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { PiAgentSessionRuntime, type AgentSessionRuntimeDeps } from '../src/agentSession.js';
import { SearchPolicySession } from '../src/policy.js';
import { WEB_SEARCH_TOOL, type RuntimeEndpoint } from '../src/turnDriver.js';

const require = createRequire(import.meta.url);

/** Mirrors `piWebAccessPackagePath()` in the source under test. */
function piWebAccessPackagePath(): string {
  return join(require.resolve('pi-web-access/package.json'), '..');
}

const MODEL = 'qwen3.8-27b-fp8';
const ENDPOINT: RuntimeEndpoint = {
  baseUrl: 'http://pi-agent:4317',
  model: MODEL,
  apiKey: 'sk-internal-test-0123456789abcdef',
  supportsImages: true,
};

const mocks = vi.hoisted(() => ({
  loaderCtor: vi.fn(),
  createAgentSession: vi.fn(),
  settingsInMemory: vi.fn(),
}));

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>();
  return {
    ...actual,
    DefaultResourceLoader: mocks.loaderCtor,
    createAgentSession: mocks.createAgentSession,
    SettingsManager: {
      ...actual.SettingsManager,
      inMemory: mocks.settingsInMemory,
    },
  };
});

type Fn = ReturnType<typeof vi.fn>;

interface FakeSession {
  subscribe: Fn;
  prompt: Fn;
  abort: Fn;
  dispose: Fn;
}

/** A fake request-scoped runtime whose disposal is observable and idempotent. */
function makeRuntime(overrides: Record<string, unknown> = {}) {
  return {
    getModel: vi.fn(() => ({ id: MODEL, api: 'openai-completions', provider: 'self-host' })),
    runtime: {} as unknown,
    dispose: vi.fn(),
    ...overrides,
  };
}

function makeFakeLoader(overrides: Record<string, unknown> = {}): {
  reload: Fn;
  [key: string]: unknown;
} {
  return {
    reload: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeFakeSession(overrides: Partial<FakeSession> = {}): FakeSession {
  return {
    subscribe: vi.fn(() => vi.fn()),
    prompt: vi.fn(async () => undefined),
    abort: vi.fn(),
    dispose: vi.fn(),
    ...overrides,
  };
}

function streamOptions(overrides: Record<string, unknown> = {}) {
  return {
    endpoint: ENDPOINT,
    system: 'You are a research assistant.',
    messages: [
      { role: 'user' as const, content: 'What is the weather?' },
      { role: 'assistant' as const, content: 'Partly cloudy.' },
      { role: 'user' as const, content: 'And in Tokyo?' },
    ],
    tool: WEB_SEARCH_TOOL,
    signal: new AbortController().signal,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.loaderCtor.mockReset();
  mocks.createAgentSession.mockReset();
  mocks.settingsInMemory.mockReset();
  mocks.loaderCtor.mockImplementation(function () { return makeFakeLoader(); });
  // Default successful session construction so the allowlist/allure tests that
  // do not override it get a real (fake) session; failure tests override below.
  mocks.createAgentSession.mockResolvedValue({ session: makeFakeSession() });
  mocks.settingsInMemory.mockImplementation(() => ({}));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PiAgentSessionRuntime lifecycle with fake SDK seams', () => {
  it('bare loader reload failure rejects, never constructs a session, removes the scratch dir, and leaves dispose harmless', async () => {
    mocks.loaderCtor.mockImplementation(function () {
      return makeFakeLoader({ reload: vi.fn().mockRejectedValue(new Error('loader boom')) });
    });
    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });

    await expect(executor.streamRound(streamOptions())).rejects.toThrow('loader boom');

    // The loader was the only thing constructed; no session factory ran.
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
    // The request-scoped settings always disable SDK retry/compaction.
    expect(mocks.settingsInMemory.mock.calls[0]?.[0]).toEqual({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    // Request-scoped scratch dir was created then removed on the failure path.
    const agentDir = mocks.loaderCtor.mock.calls[0][0].agentDir as string;
    expect(typeof agentDir).toBe('string');
    expect(existsSync(agentDir)).toBe(false);
    // The runtime/provider registry disposal stays harmless and idempotent.
    executor.dispose();
    executor.dispose();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
  });

  it('partial createAgentSession failure rejects, removes the scratch dir, and repeated late dispose stays harmless', async () => {
    mocks.createAgentSession.mockRejectedValue(new Error('session construct boom'));
    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });

    await expect(executor.streamRound(streamOptions())).rejects.toThrow('session construct boom');
    const agentDir = mocks.loaderCtor.mock.calls[0][0].agentDir as string;
    expect(existsSync(agentDir)).toBe(false);
    // A partially-constructed session is never leaked and a late dispose is a
    // no-op; the runtime disposal is still performed exactly once.
    await executor.dispose();
    await executor.dispose();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
  });

  it('prompt rejection rethrows the original error, disposes the real session exactly once, unsubscribes, and detaches the abort listener', async () => {
    const controller = new AbortController();
    const session = makeFakeSession({
      prompt: vi.fn().mockRejectedValue(new Error('model refused the turn')),
    });
    mocks.createAgentSession.mockResolvedValue({ session });

    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });

    await expect(
      executor.streamRound(streamOptions({ signal: controller.signal })),
    ).rejects.toThrow('model refused the turn');

    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(session.subscribe).toHaveBeenCalledTimes(1);
    const unsubscribe = session.subscribe.mock.results[0].value as Fn;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(session.abort).not.toHaveBeenCalled();
    // The abort listener is removed once the turn ends: aborting the signal
    // after the rejection must not reach the (already disposed) session.
    controller.abort();
    expect(session.abort).not.toHaveBeenCalled();
    const agentDir = mocks.loaderCtor.mock.calls[0][0].agentDir as string;
    expect(existsSync(agentDir)).toBe(false);
  });

  it('abort mid-prompt returns aborted and disposes exactly once with no unhandled rejection', async () => {
    const controller = new AbortController();
    const session = makeFakeSession({
      prompt: vi.fn(async () => {
        controller.abort();
        throw new Error('aborted by turn cancellation');
      }),
    });
    mocks.createAgentSession.mockResolvedValue({ session });
    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });

    const result = await executor.streamRound(streamOptions({ signal: controller.signal }));
    expect(result.status).toBe('aborted');
    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(session.dispose).toHaveBeenCalledTimes(1);
    const agentDir = mocks.loaderCtor.mock.calls[0][0].agentDir as string;
    expect(existsSync(agentDir)).toBe(false);
  });

  it('a late success that resolves right after the signal aborts is reported aborted, never a green ok', async () => {
    const controller = new AbortController();
    const session = makeFakeSession({
      prompt: vi.fn(async () => {
        // The model finishes, but the turn was already cancelled in the same
        // tick the completion resolved: the executor must NOT report ok.
        controller.abort();
      }),
    });
    mocks.createAgentSession.mockResolvedValue({ session });
    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });

    const result = await executor.streamRound(streamOptions({ signal: controller.signal }));
    expect(result.status).toBe('aborted');
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it('success path disposes the session once and a repeated late executor dispose never double-disposes the runtime', async () => {
    const session = makeFakeSession();
    mocks.createAgentSession.mockResolvedValue({ session });
    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });

    const result = await executor.streamRound(streamOptions());
    expect(result.status).toBe('ok');
    expect(session.dispose).toHaveBeenCalledTimes(1);
    // The public executor dispose is called after the turn (late, from the
    // route cleanup) and once more (repeated); both must be harmless.
    await executor.dispose();
    await executor.dispose();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
  });

  it('loads ONLY the reviewed pi-web-access path + the Hub policy factory with strict allowlist and disabled retry/compaction', async () => {
    const runtime = makeRuntime();
    const executor = new PiAgentSessionRuntime({
      runtime: runtime as unknown as AgentSessionRuntimeDeps['runtime'],
      policy: new SearchPolicySession(),
    });
    await executor.streamRound(streamOptions());

    const loaderOpts = mocks.loaderCtor.mock.calls[0][0] as Record<string, unknown>;
    // No accidental user/project skills, prompts, themes, context files, or
    // extension discovery: every discovery surface is disabled explicitly.
    expect(loaderOpts.noSkills).toBe(true);
    expect(loaderOpts.noThemes).toBe(true);
    expect(loaderOpts.noPromptTemplates).toBe(true);
    expect(loaderOpts.noContextFiles).toBe(true);
    expect(loaderOpts.noExtensions).toBe(true);
    // The ONLY extension source is the reviewed pinned pi-web-access path.
    expect(loaderOpts.additionalExtensionPaths).toEqual([piWebAccessPackagePath()]);
    // The ONLY inline extension factory is the Hub-owned fail-closed policy.
    expect(loaderOpts.extensionFactories).toHaveLength(1);
    // The session is constructed with an exact, strict WebSearch-only allowlist.
    const sessionOpts = mocks.createAgentSession.mock.calls[0][0] as Record<string, unknown>;
    expect(sessionOpts.noTools).toBe('all');
    expect(sessionOpts.tools).toEqual(['web_search']);
    expect(sessionOpts.thinkingLevel).toBe('off');
    // Disabled SDK retry/compaction behavior is preserved for every turn.
    expect(mocks.settingsInMemory).toHaveBeenCalledWith({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
  });
});
