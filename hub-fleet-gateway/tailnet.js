/**
 * Fleet tailnet admission (spec 63): when the Hub manages a Headscale, a
 * redeeming device first asks for a single-use PreAuthKey carrying its
 * owner's tag, joins the Hub's tailnet, and reports the joined address so
 * the Hub can verify tag and node before consuming the enrollment token.
 * A Hub without Headscale answers 404 and the device enrolls plain.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const TAILNET_IPV4 = /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}$/;

function defaultBinary(env = process.env, platform = process.platform) {
  if (env.HUB_FLEET_GATEWAY_TAILSCALE_BIN) return env.HUB_FLEET_GATEWAY_TAILSCALE_BIN;
  const candidates = platform === 'darwin'
    ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale']
    : platform === 'win32'
      ? [path.join(env['ProgramFiles'] || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
        path.join(env['LOCALAPPDATA'] || '', 'Tailscale', 'tailscale.exe')]
      : [];
  return candidates.find(candidate => candidate && fs.existsSync(candidate)) ?? 'tailscale';
}

function run(binary, args, timeout = 120000) {
  return execFileSync(binary, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
}

const sameOrigin = (left, right) => {
  try { return new URL(left).origin === new URL(right).origin; } catch { return false; }
};

async function requestFleetAdmission(origin, enrollmentToken) {
  const response = await fetch(`${origin}/api/fleet/enroll/tailnet-key`, {
    method: 'POST', headers: { authorization: `Bearer ${enrollmentToken}` }, redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  // No managed Headscale: enrollment proceeds without tailnet admission.
  if (response.status === 404) return null;
  if (!response.ok) throw Error(`Tailnet admission refused (HTTP ${response.status})`);
  const admission = await response.json();
  if (typeof admission?.login_url !== 'string' || !/^https:\/\/[^\s]+$/.test(admission.login_url)
    || typeof admission.key !== 'string' || !/^[A-Za-z0-9_-]{24,256}$/.test(admission.key)) {
    throw Error('Invalid tailnet admission response');
  }
  return admission;
}

function tailnetAddress(binary) {
  const ip = run(binary, ['ip', '-4'], 15000).trim();
  if (!TAILNET_IPV4.test(ip)) throw Error('Tailscale has no supported IPv4 address');
  return ip;
}

function currentControlUrl(binary) {
  try {
    const prefs = JSON.parse(run(binary, ['debug', 'prefs'], 15000));
    return typeof prefs?.ControlURL === 'string' ? prefs.ControlURL : null;
  } catch { return null; }
}

/**
 * Joins the Hub's tailnet for one enrollment token and returns the device's
 * tailnet IPv4, or null when the Hub manages no Headscale. A Tailscale that
 * is logged into a different tailnet is never disconnected (same rule as the
 * engine installer); the caller surfaces the conflict and retries stay safe
 * because the Hub replays the sealed admission key to this token's holder.
 */
async function joinFleetTailnet(origin, enrollmentToken, options = {}) {
  const log = options.log ?? (() => {});
  const binary = options.tailscaleBinary ?? defaultBinary();
  const admission = await (options.request ?? requestFleetAdmission)(origin, enrollmentToken);
  if (!admission) return null;
  let state;
  try {
    state = JSON.parse(run(binary, ['status', '--json'], 15000))?.BackendState;
  } catch {
    throw Error('This Hub requires a tailnet join; start Tailscale (or install it) and enroll again');
  }
  if (state === 'NeedsLogin') {
    log(`Joining ${admission.login_url} with the Hub-issued key.`);
    run(binary, ['up', `--login-server=${admission.login_url}`, `--auth-key=${admission.key}`]);
  } else if (state === 'Running' || state === 'Starting') {
    const control = currentControlUrl(binary);
    if (control && !sameOrigin(control, admission.login_url)) {
      throw Error(`Tailscale is connected to ${control}; log it out before enrolling with this Hub`);
    }
    if (!control) log('Could not read the current tailnet; the Hub will verify the join.');
  } else {
    throw Error(`Tailscale state ${state ?? 'unknown'} cannot complete a Hub join; enroll again once Tailscale is ready`);
  }
  return tailnetAddress(binary);
}

module.exports = { joinFleetTailnet, requestFleetAdmission, defaultBinary, TAILNET_IPV4 };
