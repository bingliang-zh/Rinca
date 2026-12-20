/**
 * Version identity exposed by the lightweight bridge health endpoint (spec 22
 * "Observability and Usage"): bridge, Pi SDK, and extension versions only.
 *
 * The Pi SDK version is read from the pinned runtime at import time so a lock-
 * file upgrade cannot silently drift the reported version. `pi-web-access` is
 * pinned exactly in package.json; the constant is asserted against it by a
 * focused test.
 */
import { VERSION as PI_CODING_AGENT_VERSION } from '@earendil-works/pi-coding-agent';

export { PI_CODING_AGENT_VERSION };
export const PI_AGENT_BRIDGE_VERSION = '1.0.0';
export const PI_WEB_ACCESS_VERSION = '0.24.1';
