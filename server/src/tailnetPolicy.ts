/**
 * Hub-rendered Headscale v2 (Tailscale-compatible) ACL policy (spec 63,
 * tailnet isolation). Pure functions: the caller reads the enrollment/device
 * tables, renders, and uploads the document on enroll/unenroll. Device tags
 * never derive from user-editable names — fleet tags come from the immutable
 * owner-key id via fleetOwnerTag, and every tag that reaches the document
 * must pass the strict tag grammar, so no user-controlled string can enter
 * the policy. Rules reference tags only (never raw CIDRs), which covers the
 * tailnet's v4 and v6 assignments for each node uniformly.
 */
import { fleetOwnerTag } from './fleetEnrollments';

export const ENGINE_DATA_PLANE_PORT = 8192;

const TAG = /^tag:[a-z][a-z0-9-]{0,62}$/;

export interface TailnetPolicyInput {
  /** Tag of the Hub node itself, e.g. `tag:hub`. */
  hubTag: string;
  /** TCP port of the Hub's tailnet device ingress. */
  hubPort?: number;
  /** Engine-device tag (the configured one; all engine devices share it). */
  engineTag: string;
  /** Owner key ids that currently have fleet devices or pending enrollments. */
  fleetOwnerKeyIds: Iterable<string>;
}

export type HeadscaleAclPolicy = {
  // Headscale 0.29 registers a tag only when the document declares an owner
  // for it, and owners may only be users, groups or tags (no admin
  // autogroup). Each tag owns itself: claiming a tag requires already
  // holding it, so only the Hub's own tagged admissions can grant it — no
  // interactive user can self-assert a device tag.
  tagOwners: Record<string, [string]>;
  acls: Array<{ action: 'accept'; src: string[]; dst: string[]; proto?: string }>;
  autoApprovers: { routes: Record<string, never>; exitNode: string[] };
};

function requireTag(value: string, label: string): string {
  if (!TAG.test(value)) throw new Error(`invalid_tailnet_tag:${label}`);
  return value;
}

/**
 * Default deny plus exactly three allowances:
 *  1. every device tag → the Hub's device TCP port only;
 *  2. hub → engine tag, restricted to TCP `:8192` inference forwarding —
 *     the hub reaches no port on fleet devices, which serve none;
 *  3. intra-tag only: an engine↔engine trust domain (Hub-global, admin
 *     owned) and per-key fleet domains that never cross keys.
 * autoApprovers stay empty: a device may not advertise routes or act as an
 * exit node, so it cannot attract other tenants' traffic. Headscale 0.29's
 * document shape (tagOwners registration, routes map) is intentional.
 */
export function renderTailnetPolicy(input: TailnetPolicyInput): HeadscaleAclPolicy {
  const hub = requireTag(input.hubTag, 'hub');
  const engine = requireTag(input.engineTag, 'engine');
  const port = input.hubPort ?? 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_tailnet_device_port');
  const fleetTags = [...new Set([...input.fleetOwnerKeyIds].map(owner => {
    const tag = fleetOwnerTag(owner);
    return requireTag(tag, 'fleet');
  }))].sort();
  if (hub === engine || fleetTags.includes(hub) || fleetTags.includes(engine)) {
    throw new Error('tailnet_tags_must_be_distinct');
  }
  const deviceTags = [engine, ...fleetTags];
  const tagOwners = Object.fromEntries([hub, ...deviceTags].map(tag => [tag, [tag] as [string]]));
  return {
    tagOwners,
    acls: [
      { action: 'accept', src: deviceTags, dst: [`${hub}:${port}`], proto: 'tcp' },
      { action: 'accept', src: [hub], dst: [`${engine}:${ENGINE_DATA_PLANE_PORT}`], proto: 'tcp' },
      ...deviceTags.map(tag => ({ action: 'accept' as const, src: [tag], dst: [`${tag}:*`] })),
    ],
    autoApprovers: { routes: {}, exitNode: [] },
  };
}

/** Every tag the document references — used for validation and lab asserts. */
export function tailnetPolicyTags(policy: HeadscaleAclPolicy): string[] {
  const tags = new Set<string>(Object.keys(policy.tagOwners));
  for (const rule of policy.acls) {
    for (const src of rule.src) tags.add(src);
    for (const dst of rule.dst) {
      // Dst strings are `tag:<name>[:proto[:port]]`; the tag itself contains
      // a colon, so extract it by grammar, not by the first separator.
      const tag = /^tag:[a-z][a-z0-9-]{0,62}/.exec(dst)?.[0];
      if (!tag) throw new Error('invalid_tailnet_tag:dst');
      tags.add(tag);
    }
  }
  return [...tags].sort();
}

/** The exact JSON text Headscale's SetPolicy endpoint stores. */
export function tailnetPolicyJson(policy: HeadscaleAclPolicy): string {
  return JSON.stringify(policy);
}
