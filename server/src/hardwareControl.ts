import * as fs from 'node:fs';
import { readHardwareConfigSection } from './hardwareRuntimeConfig';
import { engineHardwareView } from './hardwareMonitor';
import { isTailnetIpv4 } from './tailnet';
import * as net from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import { hardwareControlClient, validateHardwareContract, type HardwareControlClient } from './hardwareWire';
import { EngineHardwareUnavailable, engineHardwareConnection } from './engineHardwareFrames';
import {
  GetStatusResponseSchema,
  HardwareMode,
  ModeClassification,
  type SetModeRequest,
  OperationState,
  ServiceState,
  SetModeResponseSchema,
} from '@hub/proto/gen/hub/hardware/control/v1/control_pb';

const REQUEST_TIMEOUT_MS = 5_000;
const TARGETS = new Map([
  ['rebecca', {
    label: 'Rebecca',
    modes: [
      { id: 'basalt-comfyui', label: 'Hybrid', compactLabel: 'Hybrid' },
      { id: 'basalt', label: 'Basalt', compactLabel: 'Basalt' },
      { id: 'tensorfold', label: 'TensorFold', compactLabel: 'TensorFold' },
      { id: 'strata', label: 'Strata', compactLabel: 'Strata' },
    ],
  }],
  ['spark2', {
    label: 'Spark cluster',
    modes: [
      { id: 'dsv41', label: 'DS 4.1f 1017', compactLabel: 'DS 1017' },
      { id: 'dsv41-1214', label: 'DS 4.1f 1214', compactLabel: 'DS 1214' },
      { id: 'glm', label: 'GLM 5.3', compactLabel: 'GLM 5.3' },
    ],
  }],
]);

const legacyModes = new Map<string, HardwareMode>([
  ['strata', HardwareMode.STRATA_EXCLUSIVE],
  ['strata-comfyui', HardwareMode.STRATA_COMFYUI],
  ['tensorfold', HardwareMode.TENSORFOLD_EXCLUSIVE],
  ['glm', HardwareMode.MINER_GLM],
  ['dsv41', HardwareMode.MINER_DSV41],
]);
const legacyModeIds = new Map(Array.from(legacyModes, ([id, value]) => [value, id]));
const modeIdPattern = /^[a-z0-9-]{1,64}$/;

type HardwareControlModeOptionDefinition = HardwareControlModeOption;

interface HardwareControlTargetDefinition {
  label: string;
  modes: readonly HardwareControlModeOptionDefinition[];
}

type HardwareControlTarget = HardwareControlTargetDefinition;

interface HardwareControlTargetConfig {
  id: string;
  baseUrl: string;
  token: string;
  managedLabel?: string;
  /** Pairing-owned targets ride the dialed frame plane when it is up. */
  hardwareDeviceId?: string;
}

function definitionFor(target: HardwareControlTargetConfig): HardwareControlTarget {
  return target.managedLabel ? { label: target.managedLabel, modes: [] } : TARGETS.get(target.id)!;
}

interface HardwareControlConfig {
  targets: HardwareControlTargetConfig[];
}

export interface HardwareControlOperation {
  id?: string;
  mode?: string;
  state: 'pending' | 'complete' | 'failed';
  phase?: string;
  startedAt?: number;
  finishedAt?: number | null;
  errorCode?: string | null;
}

export interface HardwareControlModeOption {
  id: string;
  label: string;
  compactLabel: string;
}

export type PoolKind = 'ramMiB' | 'vramMiB' | 'unifiedMiB';
export interface ManualPanel {
  pools: { kind: PoolKind; total?: number; free?: number; headroom: number; pending: number }[];
  rows: { id: string; name: string; backend: string; isLlm: boolean; memoryBudget: Partial<Record<PoolKind, number>>;
    state: 'running' | 'stopped' | 'starting' | 'stopping' | 'unknown'; error?: string }[];
}

export interface HardwareControlStatus {
  panel?: ManualPanel;
  targetId: string;
  label: string;
  enabled: boolean;
  modes: readonly HardwareControlModeOption[];
  observedMode: string | null;
  ready: boolean;
  services: Record<string, string>;
  operation: HardwareControlOperation | null;
  errorCode: string | null;
}

export class HardwareControlError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HardwareControlError';
    this.statusCode = statusCode;
  }
}

let cachedConfig: HardwareControlConfig | null | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrivateHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized === 'host.docker.internal') return true;
  const version = net.isIP(normalized);
  if (version === 4) {
    const [a, b] = normalized.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254) || isTailnetIpv4(normalized);
  }
  return version === 6 && (normalized === '::1' || normalized.startsWith('fc')
    || normalized.startsWith('fd') || normalized.startsWith('fe8')
    || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb'));
}

function parseConfig(raw: Record<string, unknown>): HardwareControlConfig {
  if (!Array.isArray(raw.targets)) throw new Error('targets must be an array');
  const seen = new Set<string>();
  const targets = raw.targets.map((entry): HardwareControlTargetConfig => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !TARGETS.has(entry.id)) {
      throw new Error('target id is invalid');
    }
    if (seen.has(entry.id)) throw new Error('target ids must be unique');
    seen.add(entry.id);
    if (typeof entry.baseUrl !== 'string' || typeof entry.tokenFile !== 'string') {
      throw new Error('target origin and token file are required');
    }
    const url = new URL(entry.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash || !isPrivateHost(url.hostname)) {
      throw new Error('target origin must be a private HTTP origin');
    }
    if (!url.port || !/^\d+$/.test(url.port)) throw new Error('target port is required');
    const token = fs.readFileSync(entry.tokenFile, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('target token is invalid');
    return { id: entry.id, baseUrl: url.origin, token };
  });
  return { targets };
}

export function resetHardwareControlConfigForTests(): void {
  cachedConfig = undefined;
}

function getConfig(): HardwareControlConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;
  try {
    const section = readHardwareConfigSection('control');
    cachedConfig = section ? parseConfig(section) : null;
    return cachedConfig;
  } catch {
    throw new HardwareControlError(503, 'hardware_control_config_invalid');
  }
}

function managedControlView() {
  const pairings = engineHardwareView();
  return {
    overridden: new Set(pairings.filter(row => row.override).map(row => row.cardId)),
    targets: pairings.flatMap(({ cardId, deviceId, label, requestBaseUrl, controlEnabled, override }): HardwareControlTargetConfig[] =>
      // Control rides the dialed frame plane and is gated by the scope bit on
      // the device row (spec 63); the control token is retired.
      controlEnabled
        ? [{ id: cardId, baseUrl: requestBaseUrl ?? '', token: '', hardwareDeviceId: deviceId,
            managedLabel: override?.label ?? label }]
        : []),
  };
}

const SERVICE_STATE_NAMES: Record<number, string> = {
  [ServiceState.ACTIVE]: 'active',
  [ServiceState.READY]: 'ready',
  [ServiceState.INACTIVE]: 'inactive',
};

const OPERATION_STATE_NAMES: Record<number, HardwareControlOperation['state']> = {
  [OperationState.PENDING]: 'pending',
  [OperationState.COMPLETE]: 'complete',
  [OperationState.FAILED]: 'failed',
};

const CLASSIFICATION_NAMES: Record<number, string> = {
  [ModeClassification.SINGLE_PROFILE]: 'single-profile',
  [ModeClassification.MIXED]: 'mixed',
  [ModeClassification.UNKNOWN]: 'unknown',
};

function contractName<T>(mapping: Record<number, T>, value: number): T | undefined {
  return mapping[value];
}

/** Maps a failed agent call onto the status code and safe code the Admin API shows. */
function controlError(error: unknown): HardwareControlError {
  // A frame-plane error carries the device's Connect-shaped code and detail;
  // the same HTTP semantics the dialed-in Connect path produced must hold.
  if (error instanceof EngineHardwareUnavailable) {
    if (error.code === 'aborted') return new HardwareControlError(409, safeErrorCode(error.message));
    if (error.code === 'invalid_argument') return new HardwareControlError(400, safeErrorCode(error.message));
    if (error.code === 'deadline_exceeded' || error.code === 'canceled' || error.code === 'device_timeout') {
      return new HardwareControlError(502, 'hardware_control_timeout');
    }
    return new HardwareControlError(502, 'hardware_control_unavailable');
  }
  if (error instanceof ConnectError) {
    if (error.code === Code.Aborted) {
      return new HardwareControlError(409, safeErrorCode(error.rawMessage));
    }
    if (error.code === Code.InvalidArgument) {
      return new HardwareControlError(400, safeErrorCode(error.rawMessage));
    }
    if (error.code === Code.DeadlineExceeded || error.code === Code.Canceled) {
      return new HardwareControlError(502, 'hardware_control_timeout');
    }
  }
  return new HardwareControlError(502, 'hardware_control_unavailable');
}

function safeErrorCode(message: string): string {
  return /^[a-z0-9_]{1,64}$/.test(message) ? message : 'hardware_control_unavailable';
}

type StatusResponse = Awaited<ReturnType<HardwareControlClient['getStatus']>>;

async function request(
  target: HardwareControlTargetConfig,
  mode?: Pick<SetModeRequest, 'mode'> | Pick<SetModeRequest, 'modeId'> | { service: { id: string; action: string } },
): Promise<{ status?: StatusResponse; operation?: StatusResponse['operation'] }> {
  // Engine devices answer control requests on their device-initiated
  // connection when it is up (spec 63); the direct URL is transitional.
  const frames = target.hardwareDeviceId ? engineHardwareConnection(target.hardwareDeviceId) : null;
  if (target.hardwareDeviceId) {
    // Dialed device: control answers on the frame plane or not at all; the
    // Hub never dials into the engine device (spec 63).
    if (!frames?.controlCapable) throw new HardwareControlError(502, 'hardware_control_unavailable');
    if (mode === undefined) {
      const status = await frames.getStatus() as StatusResponse;
      return { status };
    }
    const response = await frames.setMode(mode) as { operation?: StatusResponse['operation'] };
    return { operation: response.operation };
  }
  const client = hardwareControlClient(target.baseUrl);
  const headers = { Authorization: `Bearer ${target.token}` };
  if (mode === undefined) {
    const response = await client.getStatus({}, { headers, timeoutMs: REQUEST_TIMEOUT_MS });
    validateHardwareContract(GetStatusResponseSchema, response);
    return { status: response };
  }
  const response = await client.setMode(mode, { headers, timeoutMs: REQUEST_TIMEOUT_MS });
  validateHardwareContract(SetModeResponseSchema, response);
  return { operation: response.operation };
}

function modeOptions(target: HardwareControlTarget, catalog?: StatusResponse['modes']): HardwareControlModeOption[] {
  // The agent's catalog is the source of truth so a new mode reaches deployed
  // hubs without a release; the static table only supplies compact labels.
  const known = new Map(target.modes.map((mode) => [mode.id, mode]));
  const entries = catalog?.length
    ? Array.from(new Map(catalog.filter(({ id, label }) => modeIdPattern.test(id) && label.trim())
      .map(({ id, label }) => [id, { id, label }])).values())
    : target.modes.filter(({ id }) => legacyModes.has(id));
  return entries.map(({ id, label }) => ({
    id, label, compactLabel: known.get(id)?.compactLabel ?? label,
  }));
}

function controlStatus(config: HardwareControlTargetConfig, response: StatusResponse): HardwareControlStatus {
  const target = definitionFor(config);
  const observed = response.observed;
  if (!observed) throw new HardwareControlError(502, 'hardware_control_invalid_response');
  // A single profile is reported as itself; any other classification is
  // reported as such so an unreadable host is never mistaken for a profile.
  const observedMode = observed.classification === ModeClassification.SINGLE_PROFILE
    ? observed.modeId || legacyModeIds.get(observed.mode) || null
    : contractName(CLASSIFICATION_NAMES, observed.classification) ?? null;
  const services: Record<string, string> = {};
  for (const [key, value] of Object.entries(observed.services)) {
    if (/^[a-z0-9_.-]{1,80}$/.test(key)) {
      const state = contractName(SERVICE_STATE_NAMES, value);
      if (state !== undefined) services[key] = state;
    }
  }
  const modes = response.panel ? [] : modeOptions(target, response.modes);
  const panel: ManualPanel | undefined = response.panel && {
    pools: response.panel.pools.map(({ kind, total, free, headroom, pending }) => ({ kind: kind as PoolKind, total, free, headroom, pending })),
    rows: response.panel.rows.map(({ id, name, backend, isLlm, memoryBudget, state, error }) => ({
      id, name, backend, isLlm, state: state as ManualPanel['rows'][number]['state'], error: error || undefined,
      memoryBudget: { ramMiB: memoryBudget?.ramMiB, vramMiB: memoryBudget?.vramMiB, unifiedMiB: memoryBudget?.unifiedMiB },
    })),
  };
  return {
    targetId: config.id,
    label: target.label,
    enabled: true,
    modes,
    observedMode,
    ...(panel && { panel }),
    ready: observed.ready,
    services,
    operation: controlOperation(response.operation, modes),
    errorCode: null,
  };
}

function controlOperation(
  message: StatusResponse['operation'],
  modes: readonly HardwareControlModeOptionDefinition[],
): HardwareControlOperation | null {
  if (!message) return null;
  const state = contractName(OPERATION_STATE_NAMES, message.state);
  if (state === undefined) return null;
  const name = message.modeId || legacyModeIds.get(message.mode);
  const offered = name !== undefined && modes.some((mode) => mode.id === name);
  return {
    ...(message.id ? { id: message.id.slice(0, 64) } : {}),
    ...(name !== undefined && offered ? { mode: name } : {}),
    state,
    ...(message.phase ? { phase: message.phase.slice(0, 48) } : {}),
    ...(message.startedAt !== undefined ? { startedAt: message.startedAt } : {}),
    ...(message.finishedAt !== undefined ? { finishedAt: message.finishedAt } : {}),
    ...(message.errorCode ? { errorCode: message.errorCode.slice(0, 64) } : {}),
  };
}

function unavailable(config: HardwareControlTargetConfig, error: unknown): HardwareControlStatus {
  const target = definitionFor(config);
  return {
    targetId: config.id, label: target.label, enabled: true, modes: modeOptions(target, undefined),
    observedMode: null, ready: false,
    services: {}, operation: null,
    errorCode: error instanceof HardwareControlError ? error.message : 'hardware_control_unavailable',
  };
}

export async function getHardwareControlStatus(): Promise<{ enabled: boolean; targets: HardwareControlStatus[] }> {
  const manual = getConfig();
  const managed = managedControlView();
  const configured = [...(manual?.targets ?? []).filter(target => !managed.overridden.has(target.id)), ...managed.targets];
  const targets = await Promise.all(configured.map(async (target) => {
    try {
      const response = await request(target);
      if (!response.status) throw new HardwareControlError(502, 'hardware_control_invalid_response');
      return controlStatus(target, response.status);
    } catch (error) {
      if (error instanceof HardwareControlError) return unavailable(target, error);
      return unavailable(target, controlError(error));
    }
  }));
  return { enabled: manual !== null || configured.length > 0, targets };
}

export async function startServiceOperation(id: string, input: unknown) {
  if (!isRecord(input) || typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(input.id)
    || (input.action !== 'start' && input.action !== 'stop')) throw new HardwareControlError(400, 'invalid_action');
  const target = managedControlView().targets.find(entry => entry.id === id);
  if (!target) throw new HardwareControlError(404, 'hardware_control_target_not_found');
  try {
    const { status } = await request(target);
    const row = status?.panel?.rows.find(entry => entry.id === input.id);
    if (!row) throw new HardwareControlError(400, 'unknown_service');
    if (input.action === 'start' && row.state !== 'running') {
      for (const key of ['ramMiB', 'vramMiB', 'unifiedMiB'] as const) {
        const need = row.memoryBudget?.[key] ?? 0;
        const pool = status?.panel?.pools.find(p => p.kind === key);
        if (need && (pool?.free === undefined || pool.free < need + pool.headroom + pool.pending)) {
          throw new HardwareControlError(409, 'insufficient_memory');
        }
      }
    }
    const { operation } = await request(target, { service: { id: input.id, action: input.action } });
    const result = controlOperation(operation, []);
    if (!result) throw new HardwareControlError(502, 'hardware_control_invalid_response');
    return result;
  } catch (error) {
    throw error instanceof HardwareControlError ? error : controlError(error);
  }
}

export async function startHardwareControlOperation(id: string, mode: unknown): Promise<unknown> {
  const legacy = TARGETS.has(id);
  const validMode = typeof mode === 'string' && modeIdPattern.test(mode);
  if (legacy && !validMode) throw new HardwareControlError(400, 'hardware_control_mode_invalid');
  const view = managedControlView();
  const managed = view.targets.find((entry) => entry.id === id);
  if (!managed && !legacy && !view.overridden.has(id)) throw new HardwareControlError(404, 'hardware_control_target_not_found');
  if (!validMode) throw new HardwareControlError(400, 'hardware_control_mode_invalid');
  const target = managed ?? (view.overridden.has(id) ? undefined : getConfig()?.targets.find((entry) => entry.id === id));
  if (!target) throw new HardwareControlError(503, 'hardware_control_not_configured');
  const definition = definitionFor(target);
  try {
    const { status } = await request(target);
    if (!status) throw new HardwareControlError(502, 'hardware_control_invalid_response');
    if (status.panel) throw new HardwareControlError(400, 'hardware_control_mode_invalid');
    const modes = modeOptions(definition, status.modes);
    if (!modes.some(({ id }) => id === mode)) throw new HardwareControlError(400, 'hardware_control_mode_invalid');
    const legacyMode = legacyModes.get(mode);
    const input = status.modes.length ? { modeId: mode } : { mode: legacyMode! };
    const { operation } = await request(target, input);
    const converted = controlOperation(operation, modes);
    if (!converted) throw new HardwareControlError(502, 'hardware_control_invalid_response');
    return converted;
  } catch (error) {
    throw error instanceof HardwareControlError ? error : controlError(error);
  }
}
