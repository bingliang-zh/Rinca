import * as fs from 'node:fs';
import * as net from 'node:net';
import { getDb } from './db';
import {
  HardwareContractError,
  hardwareMonitorClient,
  hardwarePollErrorCode,
  validateHardwareContract,
} from './hardwareWire';
import {
  AcceleratorField,
  AcceleratorMemoryPool,
  MemoryArchitecture,
  SnapshotSchema,
  TemperatureComponent,
  type Snapshot,
} from '@hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb';
import { readHardwareConfigSection } from './hardwareRuntimeConfig';
import { isTailnetIpv4 } from './tailnet';
import { emitLogEvent } from './logger';
import { getSelfHostEndpointRecord, listSelfHostEndpointRecords } from './selfHostEndpoints';
import { engineEnrollmentId } from './engineEndpointId';
import { engineHardwareTargets } from './engineHardwareTargets';
import { engineHardwareConnection } from './engineHardwareFrames';
import { InferenceMonitor, type InferenceEndpoint } from './inferenceMonitor';
import {
  deleteHardwareTelemetryBefore,
  insertHardwareAttempt,
  readHardwareBootHistory,
  readHardwareHeaders,
  readHardwareRows,
  storeHardwareAttempt,
  type HardwareStorageRow,
} from './hardwareTelemetryStore';

const POLL_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 5_000;
const FRESHNESS_MS = 45_000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000 + POLL_INTERVAL_MS;
const MAX_HISTORY_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_HISTORY_POINTS = 1_000;
const SUPPORTED_ACCELERATOR_FIELDS = new Set([
  'utilizationPercent',
  'temperatureC',
  'boardPowerDrawWatts',
  'boardPowerLimitWatts',
  'memoryUsedBytes',
  'memoryTotalBytes',
]);
const SAFE_COLLECTION_ERROR_CODES = new Set([
  'timeout',
  'response_too_large',
  'invalid_json',
  'invalid_snapshot',
  'unavailable',
]);
const MAX_MALFORMED_ROW_DIAGNOSTICS = 256;
const inferenceMonitor = new InferenceMonitor();

export type HardwareCollectionState = 'ok' | 'partial' | 'unavailable';
export type HardwareAvailability = 'fresh' | 'stale' | 'unavailable';
export type HardwareSeriesMode = 'summary-and-targets' | 'summary' | 'targets';

export interface HardwareGroup {
  id: string;
  label: string;
  kind: 'standalone' | 'cluster';
}

export interface HardwareTarget {
  id: string;
  label: string;
  groupId: string;
  role?: string;
  filesystems: string[];
}

export interface HardwareTopologyEndpoint {
  id: string;
  name: string;
  enabled: boolean;
  targetIds: string[];
}

interface ConfiguredHardwareTarget extends HardwareTarget {
  baseUrl: string;
  token: string;
  requestBaseUrl?: string;
  endpoints?: string[];
  pairingEndpointId?: string;
  /** Set for pairing-owned targets: the Hub reaches them via the dialed frame plane. */
  hardwareDeviceId?: string;
}

interface HardwareMonitorConfig {
  enabled: boolean;
  groups: HardwareGroup[];
  targets: ConfiguredHardwareTarget[];
}

interface HardwareError {
  component: string;
  code: string;
}

interface HardwareFilesystem {
  id: string;
  label: string;
  mountPoint: string;
  usedBytes: number;
  totalBytes: number;
}

interface HardwareAccelerator {
  id: string;
  name: string;
  supportedFields: string[];
  memoryPool: 'dedicated' | 'host-unified';
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  utilizationPercent: number | null;
  temperatureC: number | null;
  boardPowerDrawWatts: number | null;
  boardPowerLimitWatts: number | null;
}

interface HardwareTemperature {
  id: string;
  label: string;
  componentType: 'cpu' | 'mainboard' | 'storage' | 'other';
  temperatureC: number | null;
  warningC: number | null;
  criticalC: number | null;
}

export interface HardwareSnapshot {
  version: 1;
  sampledAt: number;
  host: {
    bootId: string;
    uptimeSeconds: number | null;
  };
  cpu: {
    logicalCores: number;
    utilizationPercent: number | null;
    load1: number | null;
    load5: number | null;
    load15: number | null;
    powerDrawWatts: number | null;
  };
  memory: {
    architecture: 'host-only' | 'unified';
    usedBytes: number | null;
    totalBytes: number | null;
  };
  filesystems: HardwareFilesystem[];
  accelerators: HardwareAccelerator[];
  temperatures: HardwareTemperature[];
  errors: HardwareError[];
}

interface StoredAttempt {
  targetId: string;
  collectedAt: number;
  sourceSampledAt: number | null;
  state: HardwareCollectionState;
  errorCode: string | null;
  snapshot: HardwareSnapshot | null;
}

export interface HardwareMetricCoverage {
  reported: number;
  temporarilyFailed: number;
  unsupported: number;
  notApplicable: number;
  total: number;
  state: 'complete' | 'partial' | 'unsupported' | 'not-applicable' | 'unavailable';
}

interface CurrentTarget {
  id: string;
  label: string;
  groupId: string;
  role?: string;
  availability: HardwareAvailability;
  collectedAt: number | null;
  sourceSampledAt: number | null;
  collectionState: HardwareCollectionState | null;
  safeErrorCode: string | null;
  latestAttempt: {
    collectedAt: number;
    state: HardwareCollectionState;
    errorCode: string | null;
  } | null;
  rebootedAt: number | null;
  snapshot: HardwareSnapshot | null;
}

type MetricClassification = 'reported' | 'temporarilyFailed' | 'unsupported' | 'notApplicable';

export class HardwareMonitorValidationError extends Error {
  readonly code: string;
  readonly statusCode = 400;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HardwareMonitorValidationError';
    this.code = code;
  }
}

let configCache: HardwareMonitorConfig | undefined;
let telemetryTimer: NodeJS.Timeout | null = null;
let sampleInFlight: Promise<void> | null = null;
let hardwareStoreReady = false;
// Corrupted stored rows are reported once each so repeated reads cannot spam
// diagnostics while a corrupt row keeps being skipped.
// Keep deduplication bounded: a hostile database can contain an unbounded
// number of distinct corrupt row keys, and diagnostics are not a durable
// audit log. Map insertion order gives us a small FIFO eviction policy.
const malformedStoredRows = new Map<string, true>();
const rebootStateCache = new Map<string, {
  latestValidAt: number;
  lastUsableBootId: string | null;
  rebootedAt: number | null;
}>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function configuredString(value: unknown, field: string, limit = 256): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const result = value.trim();
  if (!result || result.length > limit || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new Error(`${field} is invalid`);
  }
  return result;
}

function stableId(value: unknown, field: string): string {
  const id = configuredString(value, field, 64);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(id)) {
    throw new Error(`${field} is invalid`);
  }
  return id;
}

function isPrivateIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  return (
    octets[0] === 10
    || octets[0] === 127
    || (octets[0] === 169 && octets[1] === 254)
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168)
    || isTailnetIpv4(address)
  );
}

function isPrivateHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(normalized);
  if (version === 4) return isPrivateIpv4(normalized);
  if (version === 6) {
    return normalized === '::1'
      || normalized.startsWith('fc')
      || normalized.startsWith('fd')
      || normalized.startsWith('fe8')
      || normalized.startsWith('fe9')
      || normalized.startsWith('fea')
      || normalized.startsWith('feb');
  }
  return (
    normalized === 'localhost'
    || !normalized.includes('.')
    || normalized.endsWith('.local')
    || normalized.endsWith('.lan')
    || normalized.endsWith('.internal')
  );
}

function configuredBaseUrl(value: unknown, field: string): string {
  const raw = configuredString(value, field, 2_048);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${field} is invalid`);
  }
  if (
    !['http:', 'https:'].includes(url.protocol)
    || url.username
    || url.password
    || url.search
    || url.hash
    || (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new Error(`${field} must be an origin-only HTTP URL`);
  }
  if (!isPrivateHost(url.hostname)) {
    throw new Error(`${field} must use a private endpoint`);
  }
  return url.origin;
}

/** An empty allowlist (a managed pairing with no manual card) keeps every mount. */
function filesystemMatchesTarget(target: ConfiguredHardwareTarget, mountPoint: string): boolean {
  return target.filesystems.length === 0 || target.filesystems.includes(mountPoint);
}

function compareFilesystems(target: ConfiguredHardwareTarget): (left: HardwareFilesystem, right: HardwareFilesystem) => number {
  return target.filesystems.length
    ? (left, right) => target.filesystems.indexOf(left.mountPoint) - target.filesystems.indexOf(right.mountPoint)
    : (left, right) => left.mountPoint.localeCompare(right.mountPoint);
}

function configuredFilesystems(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error(`${field} must be an array`);
  const paths = value.map((item, index) => configuredString(item, `${field}[${index}]`, 512));
  if (new Set(paths).size !== paths.length) throw new Error(`${field} contains a duplicate mount point`);
  if (paths.some((mountPoint) => !mountPoint.startsWith('/'))) {
    throw new Error(`${field} must contain absolute mount points`);
  }
  return paths;
}

function configuredEndpoints(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) {
    throw new Error(`${field} must be an array of at most eight endpoint ids`);
  }
  const ids = value.map((item, index) => typeof item === 'string' && engineEnrollmentId(item)
    ? item : stableId(item, `${field}[${index}]`));
  if (new Set(ids).size !== ids.length) throw new Error(`${field} contains a duplicate endpoint id`);
  return ids;
}

function endpointOption(value: unknown, field: string): { endpoints?: string[] } {
  const endpoints = configuredEndpoints(value, field);
  return endpoints === undefined ? {} : { endpoints };
}

function loadConfig(): HardwareMonitorConfig {
  const input = readHardwareConfigSection('monitor');
  if (!input) return { enabled: false, groups: [], targets: [] };
  if (!Array.isArray(input.groups) || !Array.isArray(input.targets)) {
    throw new Error('Hardware Monitor configuration must contain groups and targets arrays');
  }

  const groupIds = new Set<string>();
  const groups = input.groups.map((value, index): HardwareGroup => {
    if (!isRecord(value)) throw new Error(`groups[${index}] must be an object`);
    const id = stableId(value.id, `groups[${index}].id`);
    if (groupIds.has(id)) throw new Error(`duplicate group id: ${id}`);
    groupIds.add(id);
    const kind = value.kind;
    if (kind !== 'standalone' && kind !== 'cluster') {
      throw new Error(`groups[${index}].kind must be standalone or cluster`);
    }
    return {
      id,
      label: configuredString(value.label, `groups[${index}].label`),
      kind,
    };
  });

  const targetIds = new Set<string>();
  const targets = input.targets.map((value, index): ConfiguredHardwareTarget => {
    if (!isRecord(value)) throw new Error(`targets[${index}] must be an object`);
    const id = stableId(value.id, `targets[${index}].id`);
    if (targetIds.has(id)) throw new Error(`duplicate target id: ${id}`);
    targetIds.add(id);
    const groupId = stableId(value.groupId, `targets[${index}].groupId`);
    if (!groupIds.has(groupId)) throw new Error(`target ${id} references unknown group: ${groupId}`);
    const tokenFile = configuredString(value.tokenFile, `targets[${index}].tokenFile`, 2_048);
    let token: string;
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      throw new Error(`target ${id} token file could not be read`);
    }
    if (!token || token.length > 4_096 || /[\r\n]/.test(token)) {
      throw new Error(`target ${id} token file is invalid`);
    }
    return {
      id,
      label: configuredString(value.label, `targets[${index}].label`),
      groupId,
      ...(value.role === undefined
        ? {}
        : { role: configuredString(value.role, `targets[${index}].role`) }),
      ...endpointOption(value.endpoints, `targets[${index}].endpoints`),
      filesystems: configuredFilesystems(value.filesystems, `targets[${index}].filesystems`),
      baseUrl: configuredBaseUrl(value.baseUrl, `targets[${index}].baseUrl`),
      token,
    };
  });

  for (const group of groups) {
    if (!targets.some((target) => target.groupId === group.id)) {
      throw new Error(`group ${group.id} has no targets`);
    }
  }
  return { enabled: true, groups, targets };
}

/** Monitor and control must agree on which manual card a pairing shadows. */
export function engineHardwareView() {
  const registrations = engineHardwareTargets();
  if (!registrations.length) return [];
  const manual = configCache ??= loadConfig();
  return registrations.flatMap(row => {
    const matches = manual.targets.filter(target => target.baseUrl === row.baseUrl);
    const override = matches.length === 1 && registrations.filter(peer => peer.baseUrl === row.baseUrl).length === 1
      ? matches[0] : undefined;
    if (!override && (manual.targets.some(target => target.id === row.id) || manual.groups.some(group => group.id === row.id))) return [];
    return [{ ...row, cardId: override?.id ?? row.id, override }];
  });
}

function config(): HardwareMonitorConfig {
  const manual = configCache ??= loadConfig();
  const managed = engineHardwareView();
  if (!managed.length) return manual;
  const targets = managed.map(({ cardId, label, baseUrl, requestBaseUrl, endpointId, deviceId, override }): ConfiguredHardwareTarget => ({
    ...(override ?? { id: cardId, label, groupId: cardId, filesystems: [] }),
    baseUrl, requestBaseUrl, token: '', endpoints: [endpointId], pairingEndpointId: endpointId, hardwareDeviceId: deviceId,
  }));
  return {
    enabled: true,
    groups: [...manual.groups, ...managed.flatMap(({ cardId, label, override }): HardwareGroup[] =>
      override ? [] : [{ id: cardId, label, kind: 'standalone' }])],
    targets: [...manual.targets.map(target => targets.find(overlay => overlay.id === target.id) ?? target),
      ...targets.filter(target => !manual.targets.some(original => original.id === target.id))],
  };
}

export function resetHardwareMonitorConfigForTests(): void {
  configCache = undefined;
  hardwareStoreReady = false;
  malformedStoredRows.clear();
  rebootStateCache.clear();
}

function boundEndpointTargets(current: HardwareMonitorConfig, endpoint: { id: string; baseUrl: string; pairedTailnetOrigin?: string; parentEndpointId?: string }): ConfiguredHardwareTarget[] {
  const bindingId = endpoint.parentEndpointId ?? endpoint.id;
  const enrollmentId = engineEnrollmentId(bindingId);
  const origin = endpoint.pairedTailnetOrigin ?? endpoint.baseUrl;
  const ipv4 = /^http:\/\/([0-9.]+):8192$/.exec(origin)?.[1];
  let automatic: ConfiguredHardwareTarget | undefined;
  const paired = enrollmentId && current.targets.some(target => target.pairingEndpointId === bindingId);
  if (!paired && enrollmentId && ipv4 && isTailnetIpv4(ipv4)) {
    const matches = current.targets.filter(target => !target.pairingEndpointId && target.baseUrl === origin);
    if (matches.length === 1 && getDb().prepare(`SELECT 1 FROM engine_enrollments
      WHERE id = ? AND used_at IS NOT NULL`).get(enrollmentId)) automatic = matches[0];
  }
  return current.targets.filter(target => target === automatic || target.endpoints?.includes(bindingId));
}

function endpointViews(current: HardwareMonitorConfig): HardwareTopologyEndpoint[] {
  return inferenceEndpoints(current).map(({ id, name, enabled, targetIds }) => ({ id, name, enabled, targetIds }));
}

function inferenceEndpoints(current = config()): InferenceEndpoint[] {
  if (!current.enabled) return [];
  return listSelfHostEndpointRecords().flatMap((endpoint) => {
    const targetIds = boundEndpointTargets(current, endpoint).map(target => target.id);
    return targetIds.length ? [{ ...endpoint, targetIds }] : [];
  });
}

export function sampleInferenceTelemetry(options: { now?: () => number; fetch?: typeof fetch } = {}): Promise<void> {
  return inferenceMonitor.sample(inferenceEndpoints(), options);
}

export function getHardwareTopology(): {
  enabled: boolean;
  groups: HardwareGroup[];
  targets: HardwareTarget[];
  endpoints: HardwareTopologyEndpoint[];
} {
  const current = config();
  const endpoints = endpointViews(current);
  return {
    enabled: current.enabled,
    groups: current.groups.map((group) => ({ ...group })),
    targets: current.targets.map(({ baseUrl: _baseUrl, requestBaseUrl: _requestUrl, token: _token, pairingEndpointId, ...target }) => ({
      ...target,
      ...(pairingEndpointId ? { endpoints: endpoints.filter(endpoint => endpoint.targetIds.includes(target.id)).map(endpoint => endpoint.id) } : {}),
      filesystems: [...target.filesystems],
    })),
    endpoints,
  };
}

function finiteNumber(value: unknown, field: string, nullable = false): number | null {
  if (nullable && value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`);
  return value;
}

function nonNegativeNumber(value: unknown, field: string, nullable = false): number | null {
  const number = finiteNumber(value, field, nullable);
  if (number !== null && number < 0) throw new Error(`${field} must be non-negative`);
  return number;
}

function percentage(value: unknown, field: string, nullable = false): number | null {
  const number = nonNegativeNumber(value, field, nullable);
  if (number !== null && number > 100) throw new Error(`${field} must not exceed 100`);
  return number;
}

function boundedText(value: unknown, field: string, limit = 128): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const result = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit);
  if (!result) throw new Error(`${field} is empty`);
  return result;
}

interface SnapshotValidationCache {
  temperatures: WeakMap<object, HardwareTemperature>;
  text: Map<number, Map<string, string>>;
}

function parseSnapshot(value: unknown, target: ConfiguredHardwareTarget, cache?: SnapshotValidationCache): HardwareSnapshot {
  const text = (value: unknown, field: string, limit = 128): string => {
    if (!cache || typeof value !== 'string') return boundedText(value, field, limit);
    let values = cache.text.get(limit);
    if (!values) { values = new Map(); cache.text.set(limit, values); }
    const cached = values.get(value);
    if (cached !== undefined) return cached;
    const result = boundedText(value, field, limit);
    if (values.size < 4096) values.set(value, result);
    return result;
  };
  if (!isRecord(value) || value.version !== 1) throw new Error('snapshot version is unsupported');
  if (!isRecord(value.host) || !isRecord(value.cpu) || !isRecord(value.memory)) {
    throw new Error('snapshot host metrics are invalid');
  }
  if (!Array.isArray(value.filesystems) || value.filesystems.length > 128) {
    throw new Error('snapshot filesystems are invalid');
  }
  if (!Array.isArray(value.accelerators) || value.accelerators.length > 64) {
    throw new Error('snapshot accelerators are invalid');
  }
  if (!Array.isArray(value.temperatures) || value.temperatures.length > 256) {
    throw new Error('snapshot temperatures are invalid');
  }
  if (!Array.isArray(value.errors) || value.errors.length > 128) {
    throw new Error('snapshot errors are invalid');
  }

  const filesystems = value.filesystems.map((item, index): HardwareFilesystem => {
    if (!isRecord(item)) throw new Error(`filesystems[${index}] is invalid`);
    const usedBytes = nonNegativeNumber(item.usedBytes, `filesystems[${index}].usedBytes`) as number;
    const totalBytes = nonNegativeNumber(item.totalBytes, `filesystems[${index}].totalBytes`) as number;
    if (totalBytes <= 0 || usedBytes > totalBytes) throw new Error(`filesystems[${index}] capacity is invalid`);
    return {
      id: text(item.id, `filesystems[${index}].id`),
      label: text(item.label, `filesystems[${index}].label`),
      mountPoint: text(item.mountPoint, `filesystems[${index}].mountPoint`, 512),
      usedBytes,
      totalBytes,
    };
  }).filter((filesystem) => filesystemMatchesTarget(target, filesystem.mountPoint));

  const seenFilesystemIds = new Set<string>();
  const selectedFilesystems = filesystems.filter((filesystem) => {
    if (seenFilesystemIds.has(filesystem.id)) return false;
    seenFilesystemIds.add(filesystem.id);
    return true;
  }).sort(compareFilesystems(target));

  const acceleratorIds = new Set<string>();
  const accelerators = value.accelerators.map((item, index): HardwareAccelerator => {
    if (!isRecord(item) || !Array.isArray(item.supportedFields)) {
      throw new Error(`accelerators[${index}] is invalid`);
    }
    const supportedFields = item.supportedFields.map((field) => {
      if (typeof field !== 'string' || !SUPPORTED_ACCELERATOR_FIELDS.has(field)) {
        throw new Error(`accelerators[${index}] has an unsupported capability`);
      }
      return field;
    });
    if (new Set(supportedFields).size !== supportedFields.length) {
      throw new Error(`accelerators[${index}] has duplicate capabilities`);
    }
    if (item.memoryPool !== 'dedicated' && item.memoryPool !== 'host-unified') {
      throw new Error(`accelerators[${index}].memoryPool is invalid`);
    }
    const id = text(item.id, `accelerators[${index}].id`);
    if (acceleratorIds.has(id)) throw new Error(`duplicate accelerator id: ${id}`);
    acceleratorIds.add(id);
    return {
      id,
      name: text(item.name, `accelerators[${index}].name`),
      supportedFields,
      memoryPool: item.memoryPool,
      memoryUsedBytes: nonNegativeNumber(item.memoryUsedBytes, `accelerators[${index}].memoryUsedBytes`, true),
      memoryTotalBytes: nonNegativeNumber(item.memoryTotalBytes, `accelerators[${index}].memoryTotalBytes`, true),
      utilizationPercent: percentage(item.utilizationPercent, `accelerators[${index}].utilizationPercent`, true),
      temperatureC: finiteNumber(item.temperatureC, `accelerators[${index}].temperatureC`, true),
      boardPowerDrawWatts: nonNegativeNumber(item.boardPowerDrawWatts, `accelerators[${index}].boardPowerDrawWatts`, true),
      boardPowerLimitWatts: nonNegativeNumber(item.boardPowerLimitWatts, `accelerators[${index}].boardPowerLimitWatts`, true),
    };
  });

  const temperatureIds = new Set<string>();
  const temperatures = value.temperatures.map((item, index): HardwareTemperature => {
    if (!isRecord(item)) throw new Error(`temperatures[${index}] is invalid`);
    const cached = cache?.temperatures.get(item);
    if (cached) {
      if (temperatureIds.has(cached.id)) throw new Error(`duplicate temperature id: ${cached.id}`);
      temperatureIds.add(cached.id);
      return cached;
    }
    if (!['cpu', 'mainboard', 'storage', 'other'].includes(String(item.componentType))) {
      throw new Error(`temperatures[${index}].componentType is invalid`);
    }
    const id = text(item.id, `temperatures[${index}].id`);
    const parsed: HardwareTemperature = {
      id,
      label: text(item.label, `temperatures[${index}].label`),
      componentType: item.componentType as HardwareTemperature['componentType'],
      temperatureC: finiteNumber(item.temperatureC, `temperatures[${index}].temperatureC`, true),
      warningC: finiteNumber(item.warningC, `temperatures[${index}].warningC`, true),
      criticalC: finiteNumber(item.criticalC, `temperatures[${index}].criticalC`, true),
    };
    if (temperatureIds.has(parsed.id)) throw new Error(`duplicate temperature id: ${parsed.id}`);
    temperatureIds.add(parsed.id);
    cache?.temperatures.set(item, parsed);
    return parsed;
  });

  const errors = value.errors.map((item, index): HardwareError => {
    if (!isRecord(item)) throw new Error(`errors[${index}] is invalid`);
    return {
      component: text(item.component, `errors[${index}].component`, 64),
      code: text(item.code, `errors[${index}].code`, 64),
    };
  });

  const logicalCores = nonNegativeNumber(value.cpu.logicalCores, 'cpu.logicalCores') as number;
  if (!Number.isInteger(logicalCores) || logicalCores < 1 || logicalCores > 65_536) {
    throw new Error('cpu.logicalCores is invalid');
  }
  if (value.memory.architecture !== 'host-only' && value.memory.architecture !== 'unified') {
    throw new Error('memory.architecture is invalid');
  }
  const memoryUsed = nonNegativeNumber(value.memory.usedBytes, 'memory.usedBytes', true);
  const memoryTotal = nonNegativeNumber(value.memory.totalBytes, 'memory.totalBytes', true);
  if (memoryUsed !== null && memoryTotal !== null && (memoryTotal <= 0 || memoryUsed > memoryTotal)) {
    throw new Error('memory capacity is invalid');
  }

  return {
    version: 1,
    sampledAt: nonNegativeNumber(value.sampledAt, 'sampledAt') as number,
    host: {
      bootId: text(value.host.bootId, 'host.bootId', 128),
      uptimeSeconds: nonNegativeNumber(value.host.uptimeSeconds, 'host.uptimeSeconds', true),
    },
    cpu: {
      logicalCores,
      utilizationPercent: percentage(value.cpu.utilizationPercent, 'cpu.utilizationPercent', true),
      load1: nonNegativeNumber(value.cpu.load1, 'cpu.load1', true),
      load5: nonNegativeNumber(value.cpu.load5, 'cpu.load5', true),
      load15: nonNegativeNumber(value.cpu.load15, 'cpu.load15', true),
      // Optional for old agents predating the CPU power field.
      powerDrawWatts: nonNegativeNumber(value.cpu.powerDrawWatts ?? null, 'cpu.powerDrawWatts', true),
    },
    memory: {
      architecture: value.memory.architecture,
      usedBytes: memoryUsed,
      totalBytes: memoryTotal,
    },
    filesystems: selectedFilesystems,
    accelerators,
    temperatures,
    errors,
  };
}

function snapshotIsPartial(snapshot: HardwareSnapshot): boolean {
  if (snapshot.errors.length > 0) return true;
  if (
    snapshot.host.uptimeSeconds === null
    || snapshot.cpu.utilizationPercent === null
    || snapshot.cpu.load1 === null
    || snapshot.cpu.load5 === null
    || snapshot.cpu.load15 === null
    || snapshot.memory.usedBytes === null
    || snapshot.memory.totalBytes === null
  ) return true;
  return snapshot.accelerators.some((accelerator) => (
    accelerator.supportedFields.some((field) => accelerator[field as keyof HardwareAccelerator] === null)
  ));
}

function legacyHardwareTableExists(): boolean {
  return !!getDb().prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name = 'hardware_telemetry_samples'
  `).get();
}

function ensureHardwareTelemetryStore(): void {
  if (hardwareStoreReady) return;
  const db = getDb();
  if (!legacyHardwareTableExists()) {
    hardwareStoreReady = true;
    return;
  }

  let migrated = 0;
  let skipped = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const legacyRows = db.prepare(`
      SELECT target_id AS targetId, collected_at AS collectedAt,
             source_sampled_at AS sourceSampledAt, state,
             error_code AS errorCode, payload_version AS payloadVersion, payload
      FROM hardware_telemetry_samples
      ORDER BY target_id, collected_at
    `).all() as Array<Record<string, unknown>>;
    for (const row of legacyRows) {
      const parsed = parseStoredRow(row);
      if (!parsed) {
        skipped += 1;
        continue;
      }
      insertHardwareAttempt(parsed);
      migrated += 1;
    }
    db.exec(`
      DROP INDEX IF EXISTS idx_hardware_telemetry_collected;
      DROP INDEX IF EXISTS idx_hardware_telemetry_target_collected;
      DROP TABLE hardware_telemetry_samples;
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  try {
    db.exec('VACUUM');
  } catch (error) {
    // The data migration has already committed. A later maintenance run can
    // reclaim freelist pages if compaction is temporarily locked.
    console.error('[hardware] failed to compact migrated telemetry:', error);
  }
  console.log(`[hardware] migrated legacy telemetry rows: ${migrated}; skipped: ${skipped}`);
  hardwareStoreReady = true;
}

function storeAttempt(attempt: StoredAttempt): void {
  ensureHardwareTelemetryStore();
  storeHardwareAttempt(attempt);
}

async function pollTarget(
  target: ConfiguredHardwareTarget,
  collectedAt: number,
): Promise<void> {
  try {
    // Engine devices are reached exclusively over the device-initiated
    // connection (spec 63); manual LAN cards keep the direct Connect probe.
    let message: object;
    if (target.hardwareDeviceId) {
      const frames = engineHardwareConnection(target.hardwareDeviceId);
      if (!frames?.monitorCapable) throw new Error('device_offline');
      message = await frames.getSnapshot() as object;
    } else {
      const client = hardwareMonitorClient(target.requestBaseUrl ?? target.baseUrl);
      const response = await client.getSnapshot({}, {
        headers: { Authorization: `Bearer ${target.token}` },
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      if (!response.snapshot) throw new HardwareContractError('snapshot is required by the contract');
      message = response.snapshot;
    }
    // The agent validated the message before serving it; re-running the shared
    // rules here keeps a broken agent from storing a wrong value silently.
    validateHardwareContract(SnapshotSchema, message as never);
    const snapshot = snapshotFromProto(message as never, target);
    storeAttempt({
      targetId: target.id,
      collectedAt,
      sourceSampledAt: snapshot.sampledAt,
      state: snapshotIsPartial(snapshot) ? 'partial' : 'ok',
      errorCode: null,
      snapshot,
    });
  } catch (error) {
    storeAttempt({
      targetId: target.id,
      collectedAt,
      sourceSampledAt: null,
      state: 'unavailable',
      errorCode: hardwarePollErrorCode(error),
      snapshot: null,
    });
  }
}

const MEMORY_ARCHITECTURE_NAMES: Record<number, HardwareSnapshot['memory']['architecture']> = {
  [MemoryArchitecture.HOST_ONLY]: 'host-only',
  [MemoryArchitecture.UNIFIED]: 'unified',
};

const MEMORY_POOL_NAMES: Record<number, HardwareAccelerator['memoryPool']> = {
  [AcceleratorMemoryPool.DEDICATED]: 'dedicated',
  [AcceleratorMemoryPool.HOST_UNIFIED]: 'host-unified',
};

const TEMPERATURE_COMPONENT_NAMES: Record<number, HardwareTemperature['componentType']> = {
  [TemperatureComponent.CPU]: 'cpu',
  [TemperatureComponent.MAINBOARD]: 'mainboard',
  [TemperatureComponent.STORAGE]: 'storage',
  [TemperatureComponent.OTHER]: 'other',
};

const ACCELERATOR_FIELD_NAMES: Record<number, HardwareAccelerator['supportedFields'][number]> = {
  [AcceleratorField.UTILIZATION_PERCENT]: 'utilizationPercent',
  [AcceleratorField.TEMPERATURE_C]: 'temperatureC',
  [AcceleratorField.BOARD_POWER_DRAW_WATTS]: 'boardPowerDrawWatts',
  [AcceleratorField.BOARD_POWER_LIMIT_WATTS]: 'boardPowerLimitWatts',
  [AcceleratorField.MEMORY_USED_BYTES]: 'memoryUsedBytes',
  [AcceleratorField.MEMORY_TOTAL_BYTES]: 'memoryTotalBytes',
};

function contractEnum<Name>(mapping: Record<number, Name>, value: number, field: string): Name {
  const name = mapping[value];
  if (name === undefined) throw new HardwareContractError(`${field} is not a contract value: ${value}`);
  return name;
}

/** Converts one validated contract message into the Hub's stored payload. */
function snapshotFromProto(message: Snapshot, target: ConfiguredHardwareTarget): HardwareSnapshot {
  if (!message.host || !message.cpu || !message.memory) {
    throw new HardwareContractError('snapshot host metrics are required by the contract');
  }
  const filesystems = message.filesystems.map((filesystem): HardwareFilesystem => ({
    id: filesystem.id,
    label: filesystem.label,
    mountPoint: filesystem.mountPoint,
    usedBytes: filesystem.usedBytes,
    totalBytes: filesystem.totalBytes,
  })).filter((filesystem) => filesystemMatchesTarget(target, filesystem.mountPoint));

  const seenFilesystemIds = new Set<string>();
  const selectedFilesystems = filesystems.filter((filesystem) => {
    if (seenFilesystemIds.has(filesystem.id)) return false;
    seenFilesystemIds.add(filesystem.id);
    return true;
  }).sort(compareFilesystems(target));

  return {
    version: 1,
    sampledAt: message.sampledAt,
    host: {
      bootId: message.host.bootId,
      uptimeSeconds: message.host.uptimeSeconds ?? null,
    },
    cpu: {
      logicalCores: message.cpu.logicalCores,
      utilizationPercent: message.cpu.utilizationPercent ?? null,
      load1: message.cpu.load1 ?? null,
      load5: message.cpu.load5 ?? null,
      load15: message.cpu.load15 ?? null,
      powerDrawWatts: message.cpu.powerDrawWatts ?? null,
    },
    memory: {
      architecture: contractEnum(MEMORY_ARCHITECTURE_NAMES, message.memory.architecture, 'memory.architecture'),
      usedBytes: message.memory.usedBytes ?? null,
      totalBytes: message.memory.totalBytes ?? null,
    },
    filesystems: selectedFilesystems,
    accelerators: message.accelerators.map((accelerator): HardwareAccelerator => ({
      id: accelerator.id,
      name: accelerator.name,
      supportedFields: accelerator.supportedFields.map(
        (field) => contractEnum(ACCELERATOR_FIELD_NAMES, field, 'accelerators[].supportedFields'),
      ),
      memoryPool: contractEnum(MEMORY_POOL_NAMES, accelerator.memoryPool, 'accelerators[].memoryPool'),
      memoryUsedBytes: accelerator.memoryUsedBytes ?? null,
      memoryTotalBytes: accelerator.memoryTotalBytes ?? null,
      utilizationPercent: accelerator.utilizationPercent ?? null,
      temperatureC: accelerator.temperatureC ?? null,
      boardPowerDrawWatts: accelerator.boardPowerDrawWatts ?? null,
      boardPowerLimitWatts: accelerator.boardPowerLimitWatts ?? null,
    })),
    temperatures: message.temperatures.map((temperature): HardwareTemperature => ({
      id: temperature.id,
      label: temperature.label,
      componentType: contractEnum(TEMPERATURE_COMPONENT_NAMES, temperature.componentType, 'temperatures[].componentType'),
      temperatureC: temperature.temperatureC ?? null,
      warningC: temperature.warningC ?? null,
      criticalC: temperature.criticalC ?? null,
    })),
    errors: message.errors.map((error): HardwareError => ({
      component: error.component,
      code: error.code,
    })),
  };
}

export async function sampleHardwareTelemetry(options: {
  now?: () => number;
} = {}): Promise<void> {
  if (sampleInFlight) return sampleInFlight;
  const current = config();
  if (!current.enabled) return;
  const collectedAt = (options.now ?? Date.now)();
  sampleInFlight = Promise.all(current.targets.map((target) => (
    pollTarget(target, collectedAt)
  ))).then(() => {
    ensureHardwareTelemetryStore();
    deleteHardwareTelemetryBefore(collectedAt - RETENTION_MS);
  }).finally(() => {
    sampleInFlight = null;
  });
  return sampleInFlight;
}

export function startHardwareMonitorSampler(): void {
  ensureHardwareTelemetryStore();
  config(); // Fail startup on a malformed configured file.
  if (telemetryTimer) return;
  inferenceMonitor.start(inferenceEndpoints);
  void sampleHardwareTelemetry();
  telemetryTimer = setInterval(() => void sampleHardwareTelemetry(), POLL_INTERVAL_MS);
  telemetryTimer.unref();
}

export function stopHardwareMonitorSamplerForTests(): void {
  inferenceMonitor.stop();
  if (telemetryTimer) clearInterval(telemetryTimer);
  telemetryTimer = null;
  sampleInFlight = null;
  configCache = undefined;
  hardwareStoreReady = false;
  malformedStoredRows.clear();
  rebootStateCache.clear();
}

function storedSnapshotTarget(raw: Record<string, unknown>): ConfiguredHardwareTarget {
  return {
    id: 'stored-telemetry',
    label: '',
    groupId: '',
    filesystems: Array.isArray(raw.filesystems)
      ? raw.filesystems
          .filter(isRecord)
          .map((filesystem) => (
            typeof filesystem.mountPoint === 'string' ? filesystem.mountPoint : ''
          ))
          .filter((mountPoint) => mountPoint.length > 0)
      : [],
    baseUrl: '',
    token: '',
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function safeStoredRowTargetId(value: unknown): string {
  if (
    typeof value !== 'string'
    || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(value)
  ) return '<invalid>';
  return value;
}

function safeStoredRowCollectedAt(value: unknown): number | null {
  return isNonNegativeSafeInteger(value) ? value : null;
}

function reportMalformedStoredRow(targetId: unknown, collectedAt: unknown): void {
  const safeTargetId = safeStoredRowTargetId(targetId);
  const safeCollectedAt = safeStoredRowCollectedAt(collectedAt);
  const key = `${safeTargetId}\u0000${safeCollectedAt ?? '<invalid>'}`;
  if (malformedStoredRows.has(key)) return;
  if (malformedStoredRows.size >= MAX_MALFORMED_ROW_DIAGNOSTICS) {
    const oldest = malformedStoredRows.keys().next().value;
    if (oldest !== undefined) malformedStoredRows.delete(oldest);
  }
  malformedStoredRows.set(key, true);
  emitLogEvent({
    level: 'warn',
    event: 'hardware.telemetry.malformed_row',
    message: 'Skipping malformed stored hardware telemetry row',
    details: { targetId: safeTargetId, collectedAt: safeCollectedAt },
  });
}

function parseStoredRow(row: Record<string, unknown> | HardwareStorageRow | undefined, cache?: SnapshotValidationCache): StoredAttempt | null {
  if (!row) return null;
  const targetId = row.targetId;
  const collectedAt = row.collectedAt;
  const state = row.state;
  const sourceSampledAt = row.sourceSampledAt;
  const malformed = () => {
    reportMalformedStoredRow(row.targetId, row.collectedAt);
    return null;
  };

  if (
    typeof targetId !== 'string'
    || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(targetId)
  ) return malformed();
  if (!isNonNegativeSafeInteger(collectedAt)) return malformed();
  if (sourceSampledAt !== null && !isNonNegativeSafeInteger(sourceSampledAt)) return malformed();
  if (state !== 'ok' && state !== 'partial' && state !== 'unavailable') return malformed();

  if (state === 'unavailable') {
    if (
      sourceSampledAt !== null
      || row.payloadVersion !== null
      || row.payload !== null
      || typeof row.errorCode !== 'string'
      || !SAFE_COLLECTION_ERROR_CODES.has(row.errorCode)
    ) return malformed();
    return {
      targetId,
      collectedAt,
      sourceSampledAt: null,
      state,
      errorCode: typeof row.errorCode === 'string' ? row.errorCode : null,
      snapshot: null,
    };
  }

  if (row.errorCode !== null || row.payloadVersion !== 1 || row.payload === null) return malformed();

  let snapshot: HardwareSnapshot;
  try {
    const raw: unknown = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    // Stored snapshots are already validated on write. Re-run the full
    // snapshot parser so a corrupted payload can never force a bad cast
    // that later crashes a status or history response. The permissive
    // target lists every mount point in the payload, so filesystem
    // filtering cannot silently drop stored data when configuration
    // changes after the row was written.
    if (!isRecord(raw) || raw.version !== 1) return malformed();
    snapshot = parseSnapshot(raw, storedSnapshotTarget(raw), cache);
  } catch {
    return malformed();
  }

  if (
    sourceSampledAt === null
    || snapshot.sampledAt !== sourceSampledAt
    || snapshotIsPartial(snapshot) !== (state === 'partial')
  ) return malformed();

  return {
    targetId,
    collectedAt,
    sourceSampledAt,
    state,
    errorCode: typeof row.errorCode === 'string' ? row.errorCode : null,
    snapshot,
  };
}

function latestAttempts(targetId: string): {
  attempt: StoredAttempt | null;
  valid: StoredAttempt | null;
} {
  ensureHardwareTelemetryStore();
  // Read only the scalar headers first. Hydrate one candidate at a time so a
  // malformed newest row can still be skipped without reconstructing the
  // entire retained history. Once both the newest usable attempt and newest
  // usable snapshot are found, no older resource rows are relevant here.
  const headers = readHardwareHeaders(targetId, 0, Number.MAX_SAFE_INTEGER, 'DESC');
  let attempt: StoredAttempt | null = null;
  let valid: StoredAttempt | null = null;
  for (const header of headers) {
    if (attempt && valid) break;
    if (attempt && header.state === 'unavailable') continue;
    const row = readHardwareRows(
      targetId,
      0,
      Number.MAX_SAFE_INTEGER,
      'DESC',
      header.sampleId,
    )[0];
    const parsed = parseStoredRow(row);
    if (!parsed) continue;
    attempt ??= parsed;
    if (parsed.snapshot) valid ??= parsed;
  }
  return { attempt, valid };
}

function usableBootId(snapshot: HardwareSnapshot | null): string | null {
  if (
    !snapshot
    || snapshot.host.bootId.toLowerCase() === 'unknown'
    || snapshot.errors.some((error) => error.component === 'host')
  ) return null;
  return snapshot.host.bootId;
}

function rebootStateFromHistory(targetId: string, latest: StoredAttempt): {
  latestValidAt: number;
  lastUsableBootId: string | null;
  rebootedAt: number | null;
} {
  ensureHardwareTelemetryStore();
  let latestBootId: string | null = null;
  let firstAtForLatestBoot: number | null = null;
  let rebootedAt: number | null = null;
  for (const row of readHardwareBootHistory(targetId)) {
    const bootId = row.bootId && !row.hostError && row.bootId.toLowerCase() !== 'unknown'
      ? row.bootId
      : null;
    if (!bootId) continue;
    if (!latestBootId) {
      latestBootId = bootId;
      firstAtForLatestBoot = row.collectedAt;
    } else if (bootId === latestBootId) {
      firstAtForLatestBoot = row.collectedAt;
    } else {
      rebootedAt = firstAtForLatestBoot;
      break;
    }
  }
  return {
    latestValidAt: latest.collectedAt,
    lastUsableBootId: latestBootId,
    rebootedAt,
  };
}

function latestRebootAt(targetId: string, latest: StoredAttempt | null): number | null {
  if (!latest?.snapshot) return null;
  const cached = rebootStateCache.get(targetId);
  if (cached?.latestValidAt === latest.collectedAt) return cached.rebootedAt;
  if (cached && latest.collectedAt > cached.latestValidAt) {
    const bootId = usableBootId(latest.snapshot);
    const rebootedAt = bootId && cached.lastUsableBootId && bootId !== cached.lastUsableBootId
      ? latest.collectedAt
      : cached.rebootedAt;
    rebootStateCache.set(targetId, {
      latestValidAt: latest.collectedAt,
      lastUsableBootId: bootId ?? cached.lastUsableBootId,
      rebootedAt,
    });
    return rebootedAt;
  }
  const state = rebootStateFromHistory(targetId, latest);
  rebootStateCache.set(targetId, state);
  return state.rebootedAt;
}

function resolveScope(scope: string, current = config()): {
  id: string;
  label: string;
  kind: 'fleet' | 'group' | 'target' | 'endpoint';
  targets: ConfiguredHardwareTarget[];
} {
  if (scope === 'fleet') {
    return { id: 'fleet', label: 'All hardware', kind: 'fleet', targets: current.targets };
  }
  if (scope.startsWith('group:')) {
    const id = scope.slice('group:'.length);
    const group = current.groups.find((candidate) => candidate.id === id);
    if (!group) throw new HardwareMonitorValidationError('invalid_scope', 'Unknown hardware group scope');
    return {
      id: scope,
      label: group.label,
      kind: 'group',
      targets: current.targets.filter((target) => target.groupId === id),
    };
  }
  if (scope.startsWith('target:')) {
    const id = scope.slice('target:'.length);
    const target = current.targets.find((candidate) => candidate.id === id);
    if (!target) throw new HardwareMonitorValidationError('invalid_scope', 'Unknown hardware target scope');
    return { id: scope, label: target.label, kind: 'target', targets: [target] };
  }
  if (scope.startsWith('endpoint:')) {
    const id = scope.slice('endpoint:'.length);
    const endpoint = getSelfHostEndpointRecord(id);
    if (!endpoint) {
      throw new HardwareMonitorValidationError('invalid_scope', 'Unknown hardware endpoint scope');
    }
    return {
      id: scope,
      label: endpoint.name,
      kind: 'endpoint',
      targets: boundEndpointTargets(current, endpoint),
    };
  }
  throw new HardwareMonitorValidationError('invalid_scope', 'Unsupported hardware scope');
}

function currentTargets(targets: ConfiguredHardwareTarget[], now: number): CurrentTarget[] {
  return targets.map((target) => {
    const { attempt, valid } = latestAttempts(target.id);
    const availability: HardwareAvailability = !valid
      ? 'unavailable'
      : (
        attempt?.state === 'unavailable'
        || now - valid.collectedAt > FRESHNESS_MS
      )
        ? 'stale'
        : 'fresh';
    return {
      id: target.id,
      label: target.label,
      groupId: target.groupId,
      ...(target.role ? { role: target.role } : {}),
      availability,
      collectedAt: valid?.collectedAt ?? null,
      sourceSampledAt: valid?.sourceSampledAt ?? null,
      collectionState: valid?.state ?? null,
      safeErrorCode: attempt?.state === 'unavailable' ? attempt.errorCode : null,
      latestAttempt: attempt ? {
        collectedAt: attempt.collectedAt,
        state: attempt.state,
        errorCode: attempt.errorCode,
      } : null,
      rebootedAt: latestRebootAt(target.id, valid),
      snapshot: valid?.snapshot ?? null,
    };
  });
}

function coverage(classifications: MetricClassification[]): HardwareMetricCoverage {
  const result: HardwareMetricCoverage = {
    reported: classifications.filter((value) => value === 'reported').length,
    temporarilyFailed: classifications.filter((value) => value === 'temporarilyFailed').length,
    unsupported: classifications.filter((value) => value === 'unsupported').length,
    notApplicable: classifications.filter((value) => value === 'notApplicable').length,
    total: classifications.length,
    state: 'unavailable',
  };
  if (result.total === 0 || result.temporarilyFailed === result.total) result.state = 'unavailable';
  else if (result.temporarilyFailed > 0 || result.unsupported > 0 && result.reported > 0) result.state = 'partial';
  else if (result.reported > 0) result.state = 'complete';
  else if (result.notApplicable === result.total) result.state = 'not-applicable';
  else if (result.unsupported > 0) result.state = 'unsupported';
  return result;
}

function ratioPercent(used: number | null, total: number | null): number | null {
  return used !== null && total !== null && total > 0 ? used / total * 100 : null;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function metricFailure(target: CurrentTarget): MetricClassification[] {
  return target.availability === 'fresh' && target.snapshot ? [] : ['temporarilyFailed'];
}

function collectorFailed(snapshot: HardwareSnapshot, component: string): boolean {
  return snapshot.errors.some((error) => error.component === component);
}

function aggregateCurrent(targets: CurrentTarget[]) {
  const fresh = targets.filter((target) => target.availability === 'fresh' && target.snapshot);

  const loadClasses: MetricClassification[] = [];
  const loadRows = fresh.flatMap((target) => {
    const snapshot = target.snapshot!;
    if (snapshot.cpu.load1 === null || snapshot.cpu.load5 === null || snapshot.cpu.load15 === null) {
      loadClasses.push('temporarilyFailed');
      return [];
    }
    loadClasses.push('reported');
    return [{
      target,
      logicalCores: snapshot.cpu.logicalCores,
      load1: snapshot.cpu.load1,
      load5: snapshot.cpu.load5,
      load15: snapshot.cpu.load15,
    }];
  });
  loadClasses.push(...targets.flatMap(metricFailure));
  const loadCores = sum(loadRows.map((row) => row.logicalCores));
  const load1 = loadRows.length ? sum(loadRows.map((row) => row.load1)) : null;
  const load5 = loadRows.length ? sum(loadRows.map((row) => row.load5)) : null;
  const load15 = loadRows.length ? sum(loadRows.map((row) => row.load15)) : null;

  const cpuClasses: MetricClassification[] = [];
  const cpuRows = fresh.flatMap((target) => {
    const value = target.snapshot!.cpu.utilizationPercent;
    if (value === null) {
      cpuClasses.push('temporarilyFailed');
      return [];
    }
    cpuClasses.push('reported');
    return [{ value, cores: target.snapshot!.cpu.logicalCores }];
  });
  cpuClasses.push(...targets.flatMap(metricFailure));
  const cpuCoreTotal = sum(cpuRows.map((row) => row.cores));

  const memoryClasses: MetricClassification[] = [];
  const memoryRows = fresh.flatMap((target) => {
    const memory = target.snapshot!.memory;
    if (memory.usedBytes === null || memory.totalBytes === null) {
      memoryClasses.push('temporarilyFailed');
      return [];
    }
    memoryClasses.push('reported');
    return [memory];
  });
  memoryClasses.push(...targets.flatMap(metricFailure));
  const memoryUsed = memoryRows.length ? sum(memoryRows.map((row) => row.usedBytes!)) : null;
  const memoryTotal = memoryRows.length ? sum(memoryRows.map((row) => row.totalBytes!)) : null;
  // Per-architecture sub-pools: the combined totals above stay the aggregate
  // (used by history), while current-status consumers may render the system
  // (host-only) pool and the unified pool as separate physical pools.
  const memoryPoolFor = (architecture: 'host-only' | 'unified') => {
    const rows = memoryRows.filter((row) => row.architecture === architecture);
    if (!rows.length) return null;
    const used = sum(rows.map((row) => row.usedBytes!));
    const total = sum(rows.map((row) => row.totalBytes!));
    return { usedBytes: used, totalBytes: total, utilizationPercent: ratioPercent(used, total) };
  };

  const storageClasses: MetricClassification[] = [];
  const storageRows = fresh.flatMap((target) => {
    const snapshot = target.snapshot!;
    const filesystems = snapshot.filesystems;
    if (!filesystems.length) {
      storageClasses.push(collectorFailed(snapshot, 'filesystems') ? 'temporarilyFailed' : 'unsupported');
      return [];
    }
    storageClasses.push('reported');
    return filesystems;
  });
  storageClasses.push(...targets.flatMap(metricFailure));
  const storageUsed = storageRows.length ? sum(storageRows.map((row) => row.usedBytes)) : null;
  const storageTotal = storageRows.length ? sum(storageRows.map((row) => row.totalBytes)) : null;

  const acceleratorMemoryClasses: MetricClassification[] = [];
  const acceleratorMemoryRows: Array<{ used: number; total: number }> = [];
  for (const target of fresh) {
    const snapshot = target.snapshot!;
    const devices = snapshot.accelerators;
    if (!devices.length) {
      acceleratorMemoryClasses.push(
        collectorFailed(snapshot, 'accelerators') ? 'temporarilyFailed' : 'unsupported',
      );
    }
    for (const device of devices) {
      if (device.memoryPool === 'host-unified') {
        acceleratorMemoryClasses.push('notApplicable');
      } else if (
        device.supportedFields.includes('memoryUsedBytes')
        && device.supportedFields.includes('memoryTotalBytes')
      ) {
        if (device.memoryUsedBytes !== null && device.memoryTotalBytes !== null) {
          acceleratorMemoryClasses.push('reported');
          acceleratorMemoryRows.push({ used: device.memoryUsedBytes, total: device.memoryTotalBytes });
        } else {
          acceleratorMemoryClasses.push('temporarilyFailed');
        }
      } else {
        acceleratorMemoryClasses.push('unsupported');
      }
    }
  }
  acceleratorMemoryClasses.push(...targets.flatMap(metricFailure));
  const acceleratorMemoryUsed = acceleratorMemoryRows.length
    ? sum(acceleratorMemoryRows.map((row) => row.used))
    : null;
  const acceleratorMemoryTotal = acceleratorMemoryRows.length
    ? sum(acceleratorMemoryRows.map((row) => row.total))
    : null;

  const powerClasses: MetricClassification[] = [];
  const powerValues: number[] = [];
  const powerLimits: number[] = [];
  for (const target of fresh) {
    const snapshot = target.snapshot!;
    const devices = snapshot.accelerators;
    if (!devices.length) {
      powerClasses.push(collectorFailed(snapshot, 'accelerators') ? 'temporarilyFailed' : 'unsupported');
    }
    for (const device of devices) {
      if (!device.supportedFields.includes('boardPowerDrawWatts')) {
        powerClasses.push('unsupported');
      } else if (device.boardPowerDrawWatts === null) {
        powerClasses.push('temporarilyFailed');
      } else {
        powerClasses.push('reported');
        powerValues.push(device.boardPowerDrawWatts);
      }
      if (
        device.supportedFields.includes('boardPowerLimitWatts')
        && device.boardPowerLimitWatts !== null
      ) powerLimits.push(device.boardPowerLimitWatts);
    }
  }
  powerClasses.push(...targets.flatMap(metricFailure));

  const gpuClasses: MetricClassification[] = [];
  const gpuValues: number[] = [];
  for (const target of fresh) {
    const snapshot = target.snapshot!;
    const devices = snapshot.accelerators;
    if (!devices.length) {
      gpuClasses.push(collectorFailed(snapshot, 'accelerators') ? 'temporarilyFailed' : 'unsupported');
    }
    for (const device of devices) {
      if (!device.supportedFields.includes('utilizationPercent')) {
        gpuClasses.push('unsupported');
      } else if (device.utilizationPercent === null) {
        gpuClasses.push('temporarilyFailed');
      } else {
        gpuClasses.push('reported');
        gpuValues.push(device.utilizationPercent);
      }
    }
  }
  gpuClasses.push(...targets.flatMap(metricFailure));

  const temperatureClasses: MetricClassification[] = [];
  const temperatures: Array<{
    value: number;
    target: CurrentTarget;
    deviceId: string;
    deviceLabel: string;
    warningC: number | null;
    criticalC: number | null;
  }> = [];
  for (const target of fresh) {
    const snapshot = target.snapshot!;
    let sensors = 0;
    const acceleratorCollectorFailed = collectorFailed(snapshot, 'accelerators');
    const temperatureCollectorFailed = collectorFailed(snapshot, 'temperatures');
    if (acceleratorCollectorFailed) temperatureClasses.push('temporarilyFailed');
    if (temperatureCollectorFailed) temperatureClasses.push('temporarilyFailed');
    for (const device of snapshot.accelerators) {
      if (!device.supportedFields.includes('temperatureC')) {
        temperatureClasses.push('unsupported');
      } else if (device.temperatureC === null) {
        temperatureClasses.push('temporarilyFailed');
      } else {
        sensors += 1;
        temperatureClasses.push('reported');
        temperatures.push({
          value: device.temperatureC,
          target,
          deviceId: device.id,
          deviceLabel: device.name,
          warningC: null,
          criticalC: null,
        });
      }
    }
    for (const sensor of snapshot.temperatures) {
      if (sensor.temperatureC === null) {
        temperatureClasses.push('temporarilyFailed');
      } else {
        sensors += 1;
        temperatureClasses.push('reported');
        temperatures.push({
          value: sensor.temperatureC,
          target,
          deviceId: sensor.id,
          deviceLabel: sensor.label,
          warningC: sensor.warningC,
          criticalC: sensor.criticalC,
        });
      }
    }
    if (
      sensors === 0
      && snapshot.accelerators.length === 0
      && !acceleratorCollectorFailed
      && !temperatureCollectorFailed
    ) temperatureClasses.push('unsupported');
  }
  temperatureClasses.push(...targets.flatMap(metricFailure));
  const hottest = temperatures.sort((left, right) => right.value - left.value)[0];

  // Per-domain sensor split for the device cards: CPU readings come from the
  // hwmon sensors and the RAPL package counter, GPU readings from the
  // accelerator rows. Both stay null rather than zero on hosts that lack the
  // domain, and the hottest-of-all `temperature` summary above keeps its
  // aggregate meaning for the history charts and the fleet table.
  const cpuTempClasses: MetricClassification[] = [];
  const cpuTemps: Array<{ value: number; warningC: number | null; criticalC: number | null }> = [];
  const gpuTempClasses: MetricClassification[] = [];
  const gpuTemps: number[] = [];
  const cpuPowerClasses: MetricClassification[] = [];
  const cpuPowers: number[] = [];
  const gpuPowerClasses: MetricClassification[] = [];
  const gpuPowers: number[] = [];
  for (const target of fresh) {
    const snapshot = target.snapshot!;
    // CPU domain: the temperature probe and the power counter fail
    // independently, so each carries its own classification.
    const cpuSensors = snapshot.temperatures.filter((sensor) => sensor.componentType === 'cpu');
    if (cpuSensors.length) {
      for (const sensor of cpuSensors) {
        if (sensor.temperatureC === null) cpuTempClasses.push('temporarilyFailed');
        else {
          cpuTempClasses.push('reported');
          cpuTemps.push({ value: sensor.temperatureC, warningC: sensor.warningC, criticalC: sensor.criticalC });
        }
      }
    } else {
      cpuTempClasses.push(collectorFailed(snapshot, 'temperatures') ? 'temporarilyFailed' : 'unsupported');
    }
    if (snapshot.cpu.powerDrawWatts !== null) {
      cpuPowerClasses.push('reported');
      cpuPowers.push(snapshot.cpu.powerDrawWatts);
    } else {
      // The counter is absent on the first poll and on hosts without RAPL;
      // there is no distinct collector component, so neither state is an error.
      cpuPowerClasses.push('unsupported');
    }
    // GPU domain: accelerators carry their own capability declarations.
    if (snapshot.accelerators.length) {
      for (const device of snapshot.accelerators) {
        if (!device.supportedFields.includes('temperatureC')) gpuTempClasses.push('unsupported');
        else if (device.temperatureC === null) gpuTempClasses.push('temporarilyFailed');
        else {
          gpuTempClasses.push('reported');
          gpuTemps.push(device.temperatureC);
        }
        if (!device.supportedFields.includes('boardPowerDrawWatts')) gpuPowerClasses.push('unsupported');
        else if (device.boardPowerDrawWatts === null) gpuPowerClasses.push('temporarilyFailed');
        else {
          gpuPowerClasses.push('reported');
          gpuPowers.push(device.boardPowerDrawWatts);
        }
      }
    } else {
      const state = collectorFailed(snapshot, 'accelerators') ? 'temporarilyFailed' : 'unsupported';
      gpuTempClasses.push(state);
      gpuPowerClasses.push(state);
    }
  }
  cpuTempClasses.push(...targets.flatMap(metricFailure));
  gpuTempClasses.push(...targets.flatMap(metricFailure));
  cpuPowerClasses.push(...targets.flatMap(metricFailure));
  gpuPowerClasses.push(...targets.flatMap(metricFailure));
  const hottestCpu = cpuTemps.sort((left, right) => right.value - left.value)[0] ?? null;
  const hottestGpu = gpuTemps.length ? Math.max(...gpuTemps) : null;

  return {
    availability: {
      freshTargets: fresh.length,
      selectedTargets: targets.length,
    },
    load: {
      load1,
      load5,
      load15,
      logicalCores: loadCores || null,
      normalized1: load1 !== null && loadCores > 0 ? load1 / loadCores : null,
      coverage: coverage(loadClasses),
    },
    cpu: {
      utilizationPercent: cpuCoreTotal > 0
        ? sum(cpuRows.map((row) => row.value * row.cores)) / cpuCoreTotal
        : null,
      coverage: coverage(cpuClasses),
    },
    memory: {
      usedBytes: memoryUsed,
      totalBytes: memoryTotal,
      utilizationPercent: ratioPercent(memoryUsed, memoryTotal),
      architecture: memoryRows.some((row) => row.architecture === 'unified')
        ? memoryRows.every((row) => row.architecture === 'unified') ? 'unified' : 'mixed'
        : 'host-only',
      hostOnly: memoryPoolFor('host-only'),
      unified: memoryPoolFor('unified'),
      coverage: coverage(memoryClasses),
    },
    storage: {
      usedBytes: storageUsed,
      totalBytes: storageTotal,
      utilizationPercent: ratioPercent(storageUsed, storageTotal),
      coverage: coverage(storageClasses),
    },
    acceleratorMemory: {
      usedBytes: acceleratorMemoryUsed,
      totalBytes: acceleratorMemoryTotal,
      utilizationPercent: ratioPercent(acceleratorMemoryUsed, acceleratorMemoryTotal),
      coverage: coverage(acceleratorMemoryClasses),
    },
    power: {
      drawWatts: powerValues.length ? sum(powerValues) : null,
      limitWatts: powerLimits.length ? sum(powerLimits) : null,
      coverage: coverage(powerClasses),
    },
    gpu: {
      utilizationPercent: gpuValues.length ? sum(gpuValues) / gpuValues.length : null,
      deviceCount: gpuValues.length,
      coverage: coverage(gpuClasses),
    },
    temperature: {
      temperatureC: hottest?.value ?? null,
      source: hottest ? {
        targetId: hottest.target.id,
        targetLabel: hottest.target.label,
        deviceId: hottest.deviceId,
        deviceLabel: hottest.deviceLabel,
      } : null,
      warningC: hottest?.warningC ?? null,
      criticalC: hottest?.criticalC ?? null,
      coverage: coverage(temperatureClasses),
    },
    sensors: {
      cpu: {
        temperatureC: hottestCpu?.value ?? null,
        warningC: hottestCpu?.warningC ?? null,
        criticalC: hottestCpu?.criticalC ?? null,
        powerDrawWatts: cpuPowers.length ? sum(cpuPowers) : null,
        temperatureCoverage: coverage(cpuTempClasses),
        powerCoverage: coverage(cpuPowerClasses),
      },
      gpu: {
        temperatureC: hottestGpu,
        powerDrawWatts: gpuPowers.length ? sum(gpuPowers) : null,
        temperatureCoverage: coverage(gpuTempClasses),
        powerCoverage: coverage(gpuPowerClasses),
      },
    },
  };
}

export function getHardwareStatus(scope: string, now = Date.now()) {
  const current = config();
  const selected = resolveScope(scope, current);
  const targets = currentTargets(selected.targets, now);
  const reportingTargets = targets.filter((target) => target.availability === 'fresh').length;
  const inferenceSlots = inferenceMonitor.slots(inferenceEndpoints(), now);
  const publicTargets = targets.map((target) => ({
    ...target,
    summary: aggregateCurrent([target]),
    inferenceSlots: inferenceSlots.filter((slot) => slot.targetIds.includes(target.id)),
  }));
  return {
    enabled: current.enabled,
    generatedAt: now,
    scope: {
      id: selected.id,
      label: selected.label,
      kind: selected.kind,
    },
    coverage: {
      reportingTargets,
      selectedTargets: targets.length,
      state: reportingTargets === targets.length ? 'complete' : 'partial',
    },
    summary: aggregateCurrent(targets),
    targets: publicTargets,
  };
}

export function storeHardwareAttemptForTests(
  targetId: string,
  collectedAt: number,
  state: HardwareCollectionState,
  rawSnapshot: Record<string, unknown> | null,
  errorCode: string | null = null,
): void {
  const target = config().targets.find((candidate) => candidate.id === targetId);
  if (!target) throw new Error(`unknown test target: ${targetId}`);
  const parsed = rawSnapshot ? parseSnapshot(rawSnapshot, target) : null;
  storeAttempt({
    targetId,
    collectedAt,
    sourceSampledAt: parsed?.sampledAt ?? null,
    state,
    errorCode,
    snapshot: parsed,
  });
}

function historyBucketMs(from: number, to: number): number {
  const duration = to - from;
  let bucket = duration <= 60 * 60 * 1_000
    ? 15_000
    : duration <= 6 * 60 * 60 * 1_000
      ? 60_000
      : duration <= 24 * 60 * 60 * 1_000
        ? 5 * 60_000
        : 30 * 60_000;
  const candidates = [15_000, 60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
  let count = Math.ceil(duration / bucket);
  while (count > MAX_HISTORY_POINTS) {
    const next = candidates.find((candidate) => candidate > bucket);
    bucket = next ?? bucket * 2;
    count = Math.ceil(duration / bucket);
  }
  return bucket;
}

function historyRows(targetId: string, from: number, to: number): StoredAttempt[] {
  ensureHardwareTelemetryStore();
  const rows = readHardwareRows(targetId, from, to);
  const cache: SnapshotValidationCache = { temperatures: new WeakMap(), text: new Map() };
  const attempts: StoredAttempt[] = [];
  for (const row of rows) {
    const attempt = parseStoredRow(row, cache);
    // Validation above must see every sensor, even null/colder corrupt ones.
    // History consumes only the hottest sensor; status keeps the full graph.
    if (attempt?.snapshot) {
      let hottest: HardwareTemperature | null = null;
      for (const sensor of attempt.snapshot.temperatures) {
        if (sensor.temperatureC !== null && (!hottest || sensor.temperatureC > hottest.temperatureC!)) hottest = sensor;
      }
      attempt.snapshot.temperatures = hottest ? [hottest] : [];
    }
    if (attempt) attempts.push(attempt);
    // Do not retain the complete raw graph alongside validated snapshots.
    row.payload = null;
  }
  return attempts;
}

function previousUsableBootRow(targetId: string, from: number): StoredAttempt | null {
  ensureHardwareTelemetryStore();
  // Scan scalar headers in bounded keyset batches. Hydrate only candidates,
  // never all pre-window accelerator/filesystem/sensor values.
  let before = from;
  while (before > 0) {
    const headers = readHardwareHeaders(targetId, 0, before, 'DESC', 64);
    if (!headers.length) break;
    for (const header of headers) {
      const row = readHardwareRows(targetId, 0, before, 'DESC', header.sampleId)[0];
      const attempt = parseStoredRow(row);
      if (attempt?.snapshot && usableBootId(attempt.snapshot)) return attempt;
    }
    before = headers[headers.length - 1].collectedAt;
  }
  return null;
}

function mean(values: number[]): number | null {
  return values.length ? sum(values) / values.length : null;
}

function peak(values: number[]): number | null {
  return values.length ? Math.max(...values) : null;
}

function acceleratorPower(snapshot: HardwareSnapshot): { value: number | null; devices: number } {
  let value = 0;
  let devices = 0;
  for (const device of snapshot.accelerators) {
    if (device.supportedFields.includes('boardPowerDrawWatts') && device.boardPowerDrawWatts !== null) {
      value += device.boardPowerDrawWatts;
      devices++;
    }
  }
  return { value: devices ? value : null, devices };
}

function acceleratorUtilization(snapshot: HardwareSnapshot): { value: number | null; devices: number } {
  let value = 0;
  let devices = 0;
  for (const device of snapshot.accelerators) {
    if (device.supportedFields.includes('utilizationPercent') && device.utilizationPercent !== null) {
      value += device.utilizationPercent;
      devices++;
    }
  }
  return { value: devices ? value / devices : null, devices };
}

function snapshotStorage(snapshot: HardwareSnapshot): { used: number; total: number } | null {
  if (!snapshot.filesystems.length) return null;
  let used = 0;
  let total = 0;
  for (const filesystem of snapshot.filesystems) {
    used += filesystem.usedBytes;
    total += filesystem.totalBytes;
  }
  return { used, total };
}

function snapshotAcceleratorMemory(snapshot: HardwareSnapshot): { used: number; total: number } | null {
  let used = 0;
  let total = 0;
  let devices = 0;
  for (const device of snapshot.accelerators) {
    if (device.memoryPool === 'dedicated' && device.memoryUsedBytes !== null && device.memoryTotalBytes !== null) {
      used += device.memoryUsedBytes;
      total += device.memoryTotalBytes;
      devices++;
    }
  }
  return devices ? { used, total } : null;
}

function snapshotTemperature(snapshot: HardwareSnapshot, target: ConfiguredHardwareTarget): {
  value: number;
  source: { targetId: string; targetLabel: string; deviceId: string; deviceLabel: string };
} | null {
  let hottest: { value: number; id: string; label: string } | null = null;
  for (const device of snapshot.accelerators) {
    if (device.temperatureC !== null && (!hottest || device.temperatureC > hottest.value)) {
      hottest = { value: device.temperatureC, id: device.id, label: device.name };
    }
  }
  for (const sensor of snapshot.temperatures) {
    if (sensor.temperatureC !== null && (!hottest || sensor.temperatureC > hottest.value)) {
      hottest = { value: sensor.temperatureC, id: sensor.id, label: sensor.label };
    }
  }
  return hottest ? {
    value: hottest.value,
    source: { targetId: target.id, targetLabel: target.label, deviceId: hottest.id, deviceLabel: hottest.label },
  } : null;
}

function last<T>(values: T[]): T | null {
  return values.length ? values[values.length - 1] : null;
}

function targetBucketPoint(
  at: number,
  attempts: StoredAttempt[],
  target: ConfiguredHardwareTarget,
) {
  const valid = attempts.filter((attempt): attempt is StoredAttempt & { snapshot: HardwareSnapshot } => !!attempt.snapshot);
  const cpuValues = valid.flatMap((attempt) => attempt.snapshot.cpu.utilizationPercent === null
    ? []
    : [attempt.snapshot.cpu.utilizationPercent]);
  const loadValues = valid.flatMap((attempt) => attempt.snapshot.cpu.load1 === null
    ? []
    : [attempt.snapshot.cpu.load1]);
  const normalizedLoadValues = valid.flatMap((attempt) => attempt.snapshot.cpu.load1 === null
    ? []
    : [attempt.snapshot.cpu.load1 / attempt.snapshot.cpu.logicalCores]);
  const memoryValues = valid.flatMap((attempt) => {
    const memory = attempt.snapshot.memory;
    return memory.usedBytes === null || memory.totalBytes === null ? [] : [{
      used: memory.usedBytes,
      total: memory.totalBytes,
    }];
  });
  const storageValues = valid.flatMap((attempt) => {
    const value = snapshotStorage(attempt.snapshot);
    return value ? [value] : [];
  });
  const acceleratorMemoryValues = valid.flatMap((attempt) => {
    const value = snapshotAcceleratorMemory(attempt.snapshot);
    return value ? [value] : [];
  });
  const temperatureValues = valid.flatMap((attempt) => {
    const value = snapshotTemperature(attempt.snapshot, target);
    return value ? [value] : [];
  });
  const powerRows = valid.map((attempt) => acceleratorPower(attempt.snapshot));
  const powerValues = powerRows.flatMap((row) => row.value === null ? [] : [row.value]);
  const gpuRows = valid.map((attempt) => acceleratorUtilization(attempt.snapshot));
  const gpuValues = gpuRows.flatMap((row) => row.value === null ? [] : [row.value]);
  const memoryLast = last(memoryValues);
  const storageLast = last(storageValues);
  const acceleratorMemoryLast = last(acceleratorMemoryValues);
  const hottest = temperatureValues.sort((left, right) => right.value - left.value)[0] ?? null;
  const logicalCores = last(valid)?.snapshot.cpu.logicalCores ?? null;
  return {
    at,
    collection: {
      attempts: attempts.length,
      validSamples: valid.length,
      availabilityPercent: attempts.length ? valid.length / attempts.length * 100 : null,
    },
    metrics: {
      load: {
        mean: mean(loadValues),
        peak: peak(loadValues),
        logicalCores,
      },
      normalizedLoad: {
        mean: mean(normalizedLoadValues),
        peak: peak(normalizedLoadValues),
      },
      cpu: {
        mean: mean(cpuValues),
        peak: peak(cpuValues),
        logicalCores,
      },
      memory: {
        usedBytes: memoryLast?.used ?? null,
        totalBytes: memoryLast?.total ?? null,
        percent: memoryLast ? ratioPercent(memoryLast.used, memoryLast.total) : null,
        maxUsedBytes: peak(memoryValues.map((value) => value.used)),
      },
      storage: {
        usedBytes: storageLast?.used ?? null,
        totalBytes: storageLast?.total ?? null,
        percent: storageLast ? ratioPercent(storageLast.used, storageLast.total) : null,
        maxUsedBytes: peak(storageValues.map((value) => value.used)),
      },
      acceleratorMemory: {
        usedBytes: acceleratorMemoryLast?.used ?? null,
        totalBytes: acceleratorMemoryLast?.total ?? null,
        percent: acceleratorMemoryLast
          ? ratioPercent(acceleratorMemoryLast.used, acceleratorMemoryLast.total)
          : null,
        maxUsedBytes: peak(acceleratorMemoryValues.map((value) => value.used)),
      },
      temperature: {
        max: hottest?.value ?? null,
        source: hottest?.source ?? null,
      },
      power: {
        mean: mean(powerValues),
        peak: peak(powerValues),
        deviceCount: Math.max(0, ...powerRows.map((row) => row.devices)),
      },
      gpu: {
        mean: mean(gpuValues),
        peak: peak(gpuValues),
        deviceCount: Math.max(0, ...gpuRows.map((row) => row.devices)),
      },
    },
  };
}

interface TargetHistoryBucket {
  target: ConfiguredHardwareTarget;
  attempts: StoredAttempt[];
}

function scalarHistoryStats() {
  return { sum: 0, count: 0, peak: null as number | null };
}

function addHistoryScalar(stats: ReturnType<typeof scalarHistoryStats>, value: number | null) {
  if (value === null) return;
  stats.sum += value;
  stats.count++;
  stats.peak = stats.peak === null ? value : Math.max(stats.peak, value);
}

function historyScalarPoint(stats: ReturnType<typeof scalarHistoryStats>) {
  return { mean: stats.count ? stats.sum / stats.count : null, peak: stats.peak };
}

function capacityHistoryStats() {
  return { last: null as { used: number; total: number } | null, peak: null as number | null };
}

function addHistoryCapacity(stats: ReturnType<typeof capacityHistoryStats>, value: { used: number; total: number } | null) {
  if (!value) return;
  stats.last = value;
  stats.peak = stats.peak === null ? value.used : Math.max(stats.peak, value.used);
}

function historyCapacityPoint(stats: ReturnType<typeof capacityHistoryStats>) {
  return {
    usedBytes: stats.last?.used ?? null,
    totalBytes: stats.last?.total ?? null,
    percent: stats.last ? ratioPercent(stats.last.used, stats.last.total) : null,
    maxUsedBytes: stats.peak,
  };
}

function alignedHistoryTotals() {
  return {
    load: 0, loadCores: 0, cpuWeighted: 0, cpuCores: 0,
    memoryUsed: 0, memoryTotal: 0, memoryCount: 0,
    storageUsed: 0, storageTotal: 0, storageCount: 0,
    acceleratorMemoryUsed: 0, acceleratorMemoryTotal: 0, acceleratorMemoryCount: 0,
    power: 0, powerDevices: 0, gpuWeighted: 0, gpuDevices: 0,
    temperature: null as ReturnType<typeof snapshotTemperature>,
  };
}

function summaryBucketPoint(at: number, buckets: TargetHistoryBucket[], selectedTargets: number) {
  let attempts = 0;
  let validSamples = 0;
  const reportingTargetIds = new Set<string>();
  const byCollectionTime = new Map<number, ReturnType<typeof alignedHistoryTotals>>();
  for (const bucket of buckets) {
    attempts += bucket.attempts.length;
    for (const attempt of bucket.attempts) {
      const snapshot = attempt.snapshot;
      if (!snapshot) continue;
      validSamples++;
      reportingTargetIds.add(bucket.target.id);
      let total = byCollectionTime.get(attempt.collectedAt);
      if (!total) {
        total = alignedHistoryTotals();
        byCollectionTime.set(attempt.collectedAt, total);
      }
      if (snapshot.cpu.load1 !== null) {
        total.load += snapshot.cpu.load1;
        total.loadCores += snapshot.cpu.logicalCores;
      }
      if (snapshot.cpu.utilizationPercent !== null) {
        total.cpuWeighted += snapshot.cpu.utilizationPercent * snapshot.cpu.logicalCores;
        total.cpuCores += snapshot.cpu.logicalCores;
      }
      if (snapshot.memory.usedBytes !== null && snapshot.memory.totalBytes !== null) {
        total.memoryUsed += snapshot.memory.usedBytes;
        total.memoryTotal += snapshot.memory.totalBytes;
        total.memoryCount++;
      }
      const storage = snapshotStorage(snapshot);
      if (storage) {
        total.storageUsed += storage.used;
        total.storageTotal += storage.total;
        total.storageCount++;
      }
      const memory = snapshotAcceleratorMemory(snapshot);
      if (memory) {
        total.acceleratorMemoryUsed += memory.used;
        total.acceleratorMemoryTotal += memory.total;
        total.acceleratorMemoryCount++;
      }
      const power = acceleratorPower(snapshot);
      if (power.value !== null) {
        total.power += power.value;
        total.powerDevices += power.devices;
      }
      const gpu = acceleratorUtilization(snapshot);
      if (gpu.value !== null) {
        total.gpuWeighted += gpu.value * gpu.devices;
        total.gpuDevices += gpu.devices;
      }
      const temperature = snapshotTemperature(snapshot, bucket.target);
      if (temperature && (!total.temperature || temperature.value > total.temperature.value)) total.temperature = temperature;
    }
  }
  const load = scalarHistoryStats();
  const normalizedLoad = scalarHistoryStats();
  const cpu = scalarHistoryStats();
  const power = scalarHistoryStats();
  const gpu = scalarHistoryStats();
  const memory = capacityHistoryStats();
  const storage = capacityHistoryStats();
  const acceleratorMemory = capacityHistoryStats();
  let loadCores: number | null = null;
  let cpuCores: number | null = null;
  let powerDevices = 0;
  let gpuDevices = 0;
  let hottest: ReturnType<typeof snapshotTemperature> = null;
  // Timestamp alignment must precede bucket statistics and last-value selection.
  for (const time of [...byCollectionTime.keys()].sort((left, right) => left - right)) {
    const total = byCollectionTime.get(time)!;
    if (total.loadCores) {
      addHistoryScalar(load, total.load);
      addHistoryScalar(normalizedLoad, total.load / total.loadCores);
      loadCores = total.loadCores;
    }
    if (total.cpuCores) {
      addHistoryScalar(cpu, total.cpuWeighted / total.cpuCores);
      cpuCores = total.cpuCores;
    }
    addHistoryCapacity(memory, total.memoryCount ? { used: total.memoryUsed, total: total.memoryTotal } : null);
    addHistoryCapacity(storage, total.storageCount ? { used: total.storageUsed, total: total.storageTotal } : null);
    addHistoryCapacity(acceleratorMemory, total.acceleratorMemoryCount
      ? { used: total.acceleratorMemoryUsed, total: total.acceleratorMemoryTotal } : null);
    addHistoryScalar(power, total.powerDevices ? total.power : null);
    addHistoryScalar(gpu, total.gpuDevices ? total.gpuWeighted / total.gpuDevices : null);
    powerDevices = Math.max(powerDevices, total.powerDevices);
    gpuDevices = Math.max(gpuDevices, total.gpuDevices);
    if (total.temperature && (!hottest || total.temperature.value > hottest.value)) hottest = total.temperature;
  }
  return {
    at,
    collection: {
      attempts, validSamples,
      availabilityPercent: attempts ? validSamples / attempts * 100 : null,
      reportingTargets: reportingTargetIds.size,
      selectedTargets,
    },
    metrics: {
      load: { ...historyScalarPoint(load), logicalCores: loadCores },
      normalizedLoad: historyScalarPoint(normalizedLoad),
      cpu: { ...historyScalarPoint(cpu), logicalCores: cpuCores },
      memory: historyCapacityPoint(memory),
      storage: historyCapacityPoint(storage),
      acceleratorMemory: historyCapacityPoint(acceleratorMemory),
      temperature: { max: hottest?.value ?? null, source: hottest?.source ?? null },
      power: { ...historyScalarPoint(power), deviceCount: powerDevices },
      gpu: { ...historyScalarPoint(gpu), deviceCount: gpuDevices },
    },
  };
}

function targetEnergyWh(rows: StoredAttempt[]): number {
  const valid = rows.flatMap((row) => {
    if (!row.snapshot) return [];
    const power = acceleratorPower(row.snapshot).value;
    return power === null ? [] : [{ at: row.collectedAt, power }];
  });
  let wattMilliseconds = 0;
  for (let index = 1; index < valid.length; index += 1) {
    const previous = valid[index - 1];
    const current = valid[index];
    const duration = current.at - previous.at;
    if (duration > 0 && duration <= FRESHNESS_MS) {
      wattMilliseconds += (previous.power + current.power) / 2 * duration;
    }
  }
  return wattMilliseconds / 3_600_000;
}

function rebootMarkers(
  targetId: string,
  rows: StoredAttempt[],
  previous: StoredAttempt | null,
): Array<{ at: number; targetId: string; cause: 'unknown' }> {
  let bootId = usableBootId(previous?.snapshot ?? null);
  const markers: Array<{ at: number; targetId: string; cause: 'unknown' }> = [];
  for (const row of rows) {
    const currentBootId = usableBootId(row.snapshot);
    if (!currentBootId) continue;
    if (bootId && currentBootId !== bootId) {
      markers.push({ at: row.collectedAt, targetId, cause: 'unknown' });
    }
    bootId = currentBootId;
  }
  return markers;
}

function validateHistoryInput(input: {
  scope: string;
  from: number;
  to: number;
  series: string;
}): asserts input is {
  scope: string;
  from: number;
  to: number;
  series: HardwareSeriesMode;
} {
  if (!Number.isSafeInteger(input.from) || !Number.isSafeInteger(input.to) || input.from < 0 || input.to <= input.from) {
    throw new HardwareMonitorValidationError('invalid_range', 'Hardware history range is invalid');
  }
  if (input.to - input.from > MAX_HISTORY_MS) {
    throw new HardwareMonitorValidationError('range_too_large', 'Hardware history range cannot exceed seven days');
  }
  if (!['summary-and-targets', 'summary', 'targets'].includes(input.series)) {
    throw new HardwareMonitorValidationError('invalid_series', 'Unsupported hardware series mode');
  }
}

export function getHardwareMetrics(input: {
  scope: string;
  from: number;
  to: number;
  series: string;
}) {
  validateHistoryInput(input);
  const selected = resolveScope(input.scope);
  const needsSummary = input.series === 'summary'
    || (input.series === 'summary-and-targets' && selected.targets.length !== 1);
  const bucketMs = historyBucketMs(input.from, input.to);
  const bucketStarts: number[] = [];
  for (let at = input.from; at < input.to && bucketStarts.length < MAX_HISTORY_POINTS; at += bucketMs) {
    bucketStarts.push(at);
  }
  const targetData = selected.targets.map((target) => {
    const rows = historyRows(target.id, input.from, input.to);
    const buckets = new Map<number, StoredAttempt[]>();
    for (const row of rows) {
      const at = input.from + Math.floor((row.collectedAt - input.from) / bucketMs) * bucketMs;
      const bucket = buckets.get(at) ?? [];
      bucket.push(row);
      buckets.set(at, bucket);
    }
    return {
      target,
      rows,
      bucketAttempts: bucketStarts.map((at) => buckets.get(at) ?? []),
      points: input.series === 'summary' ? [] : bucketStarts.map((at) => targetBucketPoint(at, buckets.get(at) ?? [], target)),
      rebootMarkers: rebootMarkers(target.id, rows, previousUsableBootRow(target.id, input.from)),
      energyWh: targetEnergyWh(rows),
    };
  });
  const summaryPoints = needsSummary ? bucketStarts.map((at, index) => (
    summaryBucketPoint(at, targetData.map((data) => ({
      target: data.target,
      attempts: data.bucketAttempts[index],
    })), selected.targets.length)
  )) : [];
  const targetSeries = targetData.map((data) => ({
    id: `target:${data.target.id}`,
    kind: 'target' as const,
    targetId: data.target.id,
    label: data.target.label,
    points: data.points,
    rebootMarkers: data.rebootMarkers,
  }));
  const summarySeries = {
    id: selected.id,
    kind: 'summary' as const,
    label: selected.kind === 'target' ? selected.label : `${selected.label} summary`,
    points: summaryPoints,
    rebootMarkers: targetData.flatMap((data) => data.rebootMarkers),
  };
  const series = input.series === 'summary'
    ? [summarySeries]
    : input.series === 'targets'
      ? targetSeries
      : selected.targets.length === 1
        ? targetSeries
        : [summarySeries, ...targetSeries];
  const totalEnergy = sum(targetData.map((data) => data.energyWh));
  const reportingEnergyTargets = targetData.filter((data) => (
    data.rows.some((row) => row.snapshot && acceleratorPower(row.snapshot).value !== null)
  )).length;
  return {
    scope: { id: selected.id, label: selected.label, kind: selected.kind },
    from: input.from,
    to: input.to,
    bucketMs,
    seriesMode: input.series,
    rangeSummary: {
      energy: {
        estimatedBoardEnergyWh: totalEnergy,
        reportingTargets: reportingEnergyTargets,
        selectedTargets: selected.targets.length,
        state: reportingEnergyTargets === selected.targets.length ? 'complete' : 'partial',
      },
    },
    series,
  };
}
