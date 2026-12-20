import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// The checked-in date labels were captured in this zone, not the host's local zone.
export const visualTimezone = 'Asia/Shanghai';

export const visPaths = {
  snapshotRootDir: () => path.join(root, '__visual__', process.platform),
  snapshotSubpath: ({ subpath }) => subpath.replace(/^.*?src\//, ''),
};
