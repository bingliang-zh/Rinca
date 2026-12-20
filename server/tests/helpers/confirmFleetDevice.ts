import { paths } from '../../src/paths';

export function confirmFleetDevice(origin: string, token: string, device = { hostname: 'device', platform: 'Linux' }, protocolVersion = 1) {
  return fetch(`${origin}${paths.fleet.device.confirmEnrollment}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...device, protocol_version: protocolVersion }),
  });
}
