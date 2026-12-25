/**
 * Spec 63 "Network mode and transport binding": a Hub runs exactly one
 * network mode derived from its configuration, never negotiated per device.
 * auth-on (the default) requires a managed Headscale and serves the device
 * surface over the tailnet only; auth-off (TRUSTED_LAN_MODE=1) runs zero
 * tailnet and rejects leftover Headscale settings. The mode gate is the
 * arrival network — the listener address the request reached or the peer
 * address it came from — never a forwarded header.
 */
import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import { engineHeadscaleConfig } from './engineHeadscale';
import { hubInstanceIdentity } from './engineInstance';
import { isTailnetIpv4 } from './tailnet';
import { isTrustedLanMode } from './trustedLanMode';

export type HubNetworkMode = 'auth-on' | 'auth-off';

/** The mode this Hub configuration runs in (spec 63 mode table). */
export function hubNetworkMode(): HubNetworkMode {
  return isTrustedLanMode() ? 'auth-off' : 'auth-on';
}

function headscaleEnvPresent(): boolean {
  return Boolean(process.env.HUB_HEADSCALE_LOGIN_URL || process.env.HUB_HEADSCALE_API_URL
    || process.env.HUB_HEADSCALE_TOKEN_FILE || process.env.HUB_HEADSCALE_USER_ID
    || process.env.HUB_HEADSCALE_TAG);
}

/**
 * Startup validation of the mode binding. auth-on must manage a complete,
 * valid Headscale; auth-off must run zero tailnet, so any leftover
 * HUB_HEADSCALE_* setting is a configuration error (no auto-disable, spec
 * 63 compatibility policy). Called from startServer; createApp stays
 * validation-free so test fixtures can drive either mode.
 */
export function assertNetworkModeConfig(): void {
  if (hubNetworkMode() === 'auth-off') {
    if (headscaleEnvPresent()) {
      throw new Error('invalid_network_mode_config: trusted-LAN mode runs zero tailnet; remove the HUB_HEADSCALE_* settings');
    }
    return;
  }
  if (!headscaleEnvPresent()) {
    throw new Error('invalid_network_mode_config: an authenticated Hub must manage a Headscale (set HUB_HEADSCALE_*)');
  }
  try {
    engineHeadscaleConfig();
  } catch {
    throw new Error('invalid_network_mode_config: HUB_HEADSCALE_* settings are incomplete or invalid');
  }
  hubTailnetDevicePort();
}

function normalizeOverride(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !isTailnetIpv4(url.hostname) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('invalid_network_mode_config: HUB_TAILNET_DIAL_URL must be an HTTP origin with a literal tailnet IPv4 address');
  }
  return url.origin;
}

/**
 * The Hub's own tailnet dial address, published in auth-on redeem
 * responses. An operator override wins; otherwise the registered,
 * ingress node for this instance resolves through Headscale.
 * auth-off runs zero tailnet and publishes nothing.
 */
export function hubTailnetDevicePort(): number {
  const override = process.env.HUB_TAILNET_DIAL_URL?.trim();
  const dialPort = override ? Number(new URL(normalizeOverride(override)).port || 80) : null;
  const configured = process.env.HUB_INGRESS_TAILNET_PORT?.trim();
  const port = configured ? Number(configured) : (dialPort ?? 80);
  if ((configured && !/^\d+$/.test(configured)) || !Number.isInteger(port) || port < 1 || port > 65535
    || (dialPort !== null && port !== dialPort)) throw new Error('invalid_tailnet_device_port');
  return port;
}

export function hubTailnetTag(): string {
  return process.env.HUB_HEADSCALE_HUB_TAG || 'tag:hub';
}

// A stable service name scoped to the authenticated pairing, never OS DNS.
// Explicit addresses can refer to a different ingress, so keep them literal.
export function dialPeerHint() {
  if (process.env.HUB_TAILNET_DIAL_URL?.trim()) return {};
  return { dial_peer: { name: `compat-${hubInstanceIdentity()}`, tag: hubTailnetTag() } };
}

export async function resolveHubDialUrl(): Promise<string | null> {
  if (hubNetworkMode() === 'auth-off') return null;
  const override = process.env.HUB_TAILNET_DIAL_URL?.trim();
  if (override) return normalizeOverride(override);
  let config: ReturnType<typeof engineHeadscaleConfig>;
  try { config = engineHeadscaleConfig(); } catch { return null; }
  if (!config) return null;
  const response = await fetch(`${config.apiOrigin}/api/v1/node`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${readFileSync(config.tokenFile, 'utf8').trim()}`, 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  if (!response?.ok) return null;
  const body = await response.json().catch(() => null) as { nodes?: unknown } | null;
  if (!body || !Array.isArray(body.nodes)) return null;
  const hubTag = hubTailnetTag();
  // The embedded ingress uses this raw Headscale node name. Tags are shared
  // by old and new deployments and are not sufficient to identify the Hub.
  const nodeName = `compat-${hubInstanceIdentity()}`;
  const addresses = new Set<string>();
  for (const node of body.nodes as Array<Record<string, unknown>>) {
    // Headscale only assigns a tailnet address to a registered node, and
    // 0.29's REST payload carries no explicit registration flag — the
    // address IS the proof. An explicitly logged-out node never qualifies.
    if (node.name !== nodeName || node.loggedOut === true || node.online === false) continue;
    if (!Array.isArray(node.tags) || !node.tags.includes(hubTag)) continue;
    for (const address of Array.isArray(node.ipAddresses) ? node.ipAddresses : []) {
      if (typeof address === 'string' && isTailnetIpv4(address)) addresses.add(address);
    }
  }
  if (addresses.size !== 1) return null;
  const [address] = addresses;
  const port = hubTailnetDevicePort();
  return port === 80 ? `http://${address}` : `http://${address}:${port}`;
}

/**
 * Marks the Hub's dedicated device-surface HTTP server: the loopback
 * listener the tailnet ingress (hub-ingress) splices into. Its only
 * acceptable peer is the ingress process, and the ingress listener itself
 * only exists inside the tailnet — so arrival on this server structurally IS
 * a tailnet arrival, decided by wiring rather than by any header a client
 * could forge. Exported for server wiring; read through
 * arrivesThroughDeviceIngress.
 */
export const hubDeviceIngressServer = Symbol.for('hub.deviceIngressServer');

/** True when the request reached the Hub through the device-surface ingress. */
export function arrivesThroughDeviceIngress(req: Pick<IncomingMessage, 'socket'>): boolean {
  const socket = req.socket as typeof req.socket & { server?: { [hubDeviceIngressServer]?: true } };
  return socket.server?.[hubDeviceIngressServer] === true;
}

function mappedIpv4(address: string | undefined): string | undefined {
  if (!address) return undefined;
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

/**
 * The arrival-network check (spec 63: never a header). A request counts as
 * arriving over the tailnet when the listener it reached or the peer it
 * came from is a tailnet address. auth-off Hubs are inert. An auth-on Hub
 * without a usable Headscale configuration cannot serve the device surface
 * for real (startup rejects that configuration); createApp-based tests of
 * the legacy shape keep flowing rather than being mode-gated.
 */
export function deviceArrivalAllowed(req: Pick<IncomingMessage, 'socket'>): boolean {
  if (hubNetworkMode() === 'auth-off') return true;
  // The device ingress listener is a second structural proof beside the
  // tailnet socket addresses (see arrivesThroughDeviceIngress).
  if (arrivesThroughDeviceIngress(req)) return true;
  let config: ReturnType<typeof engineHeadscaleConfig>;
  try { config = engineHeadscaleConfig(); } catch { config = null; }
  if (!config) return true;
  const local = mappedIpv4(req.socket.localAddress);
  const remote = mappedIpv4(req.socket.remoteAddress);
  return isTailnetIpv4(local ?? '') || (remote !== undefined && isTailnetIpv4(remote));
}

/** Express middleware refusing plain-network device-surface arrivals. */
export function deviceNetworkGate(req: Request, res: Response, next: NextFunction): void {
  if (deviceArrivalAllowed(req)) { next(); return; }
  res.status(403).json({ error: 'tailnet_required' });
}
