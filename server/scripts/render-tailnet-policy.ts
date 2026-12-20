/** Lab helper: render the Hub's tailnet policy document and print it. */
import { renderTailnetPolicy, tailnetPolicyJson } from '../src/tailnetPolicy';

const [, , hubTag, engineTag, owners] = process.argv;
if (!hubTag || !engineTag) {
  console.error('usage: render-tailnet-policy.ts <hub-tag> <engine-tag> [owner-key-id,...]');
  process.exit(2);
}
process.stdout.write(tailnetPolicyJson(renderTailnetPolicy({
  hubTag,
  engineTag,
  fleetOwnerKeyIds: (owners ?? '').split(',').map(owner => owner.trim()).filter(Boolean),
})));
