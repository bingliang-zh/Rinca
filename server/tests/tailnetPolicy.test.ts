/**
 * Spec 63 tailnet policy renderer: pure-function unit tests. The renderer
 * must be deterministic, default-deny, key-hash tagged, injection-proof,
 * and identical for v4/v6 tails (tag references cover both stacks).
 */
import { describe, expect, it } from 'vitest';
import { ENGINE_DATA_PLANE_PORT, renderTailnetPolicy, tailnetPolicyJson, tailnetPolicyTags } from '../src/tailnetPolicy';
import { fleetOwnerTag } from '../src/fleetEnrollments';

const base = { hubTag: 'tag:hub', engineTag: 'tag:engine', fleetOwnerKeyIds: ['key-a', 'key-b'] };

describe('renderTailnetPolicy', () => {
  it('is default deny plus exactly the three allowance classes', () => {
    const policy = renderTailnetPolicy(base);
    expect(policy.acls.every(rule => rule.action === 'accept')).toBe(true);
    expect(policy.autoApprovers).toEqual({ routes: {}, exitNode: [] });
    // 1 devices→hub, 2 hub→engine:8192, 3 one intra-tag rule per device tag.
    expect(policy.acls).toHaveLength(1 + 1 + 3);
    expect(policy.acls[0]).toEqual({ action: 'accept',
      src: ['tag:engine', ...[fleetOwnerTag('key-a'), fleetOwnerTag('key-b')].sort()],
      dst: ['tag:hub:443'], proto: 'tcp' });
    expect(policy.acls[1]).toEqual({ action: 'accept', src: ['tag:hub'], dst: [`tag:engine:${ENGINE_DATA_PLANE_PORT}`], proto: 'tcp' });
    expect(policy.acls.slice(2).map(rule => rule.src[0]))
      .toEqual(['tag:engine', ...[fleetOwnerTag('key-a'), fleetOwnerTag('key-b')].sort()]);
    for (const rule of policy.acls.slice(2)) expect(rule.dst).toEqual([`${rule.src[0]}:*`]);
  });

  it('registers every referenced tag under self-ownership only', () => {
    const policy = renderTailnetPolicy(base);
    expect(Object.keys(policy.tagOwners).sort()).toEqual(['tag:engine', 'tag:hub', fleetOwnerTag('key-a'), fleetOwnerTag('key-b')].sort());
    for (const [tag, owners] of Object.entries(policy.tagOwners)) expect(owners).toEqual([tag]);
    // Every acl endpoint is a registered tag: no rule may reference a tag
    // Headscale would reject as unowned.
    for (const tag of tailnetPolicyTags(policy)) expect(policy.tagOwners).toHaveProperty(tag);
  });

  it('names fleet tags from the hashed key id and keeps order deterministic', () => {
    const one = renderTailnetPolicy(base), other = renderTailnetPolicy({ ...base, fleetOwnerKeyIds: ['key-b', 'key-a', 'key-a'] });
    expect(tailnetPolicyJson(one)).toBe(tailnetPolicyJson(other));
    const tags = tailnetPolicyTags(one);
    expect(tags).toContain(fleetOwnerTag('key-a'));
    expect(fleetOwnerTag('key-a')).toMatch(/^tag:fleet-[0-9a-f]{16}$/);
    expect(fleetOwnerTag('key-a')).not.toBe(fleetOwnerTag('key-b'));
  });

  it('drops orphaned fleet tags when the owner loses its last device', () => {
    const without = renderTailnetPolicy({ ...base, fleetOwnerKeyIds: ['key-a'] });
    expect(tailnetPolicyTags(without)).not.toContain(fleetOwnerTag('key-b'));
    // The engine trust domain is Hub-global and always admissible; only orphaned
    // fleet tags disappear.
    expect(renderTailnetPolicy({ ...base, fleetOwnerKeyIds: [] }).acls).toHaveLength(3);
  });

  it('references only tags so dual-stack v4/v6 coverage follows node addresses', () => {
    const json = tailnetPolicyJson(renderTailnetPolicy(base));
    expect(json).not.toMatch(/100\.64\.|fd7a:|10\.\d+\.\d+\.\d+|cidr|\/(32|64|128|120)\b/i);
    const parsed = JSON.parse(json);
    for (const rule of parsed.acls) for (const src of rule.src) expect(src).toMatch(/^tag:/);
  });

  it('rejects tags that could smuggle user-controlled text into the document', () => {
    for (const hubTag of ['tag:Hub', 'tag:hub;rm', 'host:hub', 'tag:', 'tag:x y', 'tag:hub\nsrc:*', 'tg'.repeat(40).slice(0, 200).replace('gg', 'tag:_')]) {
      expect(() => renderTailnetPolicy({ ...base, hubTag })).toThrow(/invalid_tailnet_tag/);
    }
    expect(() => renderTailnetPolicy({ ...base, engineTag: 'tag:engine:8192' })).toThrow(/invalid_tailnet_tag/);
    // 63+ character tags (the grammar bound) cannot arrive from device input either.
    expect(() => renderTailnetPolicy({ ...base, hubTag: `tag:${'x'.repeat(64)}` })).toThrow(/invalid_tailnet_tag/);
  });

  it('never opens a fleet listening port or widens the engine allowance', () => {
    const policy = renderTailnetPolicy(base);
    const hubOut = policy.acls.filter(rule => rule.src.includes('tag:hub'));
    expect(hubOut).toHaveLength(1);
    expect(hubOut[0]!.dst).toEqual([`tag:engine:${ENGINE_DATA_PLANE_PORT}`]);
    expect(hubOut[0]!.proto).toBe('tcp');
    for (const rule of policy.acls.filter(rule => rule.src.length === 1 && rule.src[0]!.startsWith('tag:fleet-'))) {
      expect(rule.dst).toEqual([`${rule.src[0]}:*`]);
    }
  });
});
