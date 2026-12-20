import * as fs from 'fs';
import * as path from 'path';

export interface ChangelogEntry {
  version: string;
  date: string;
  title: string;
  changes: string[];
}

export interface AppMetadata {
  version: string;
  changelog: ChangelogEntry[];
}

let cached: AppMetadata | null = null;

export function getAppMetadata(): AppMetadata {
  if (cached) return cached;
  const metadataPath = path.join(__dirname, '..', '..', 'app-metadata.json');
  cached = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as AppMetadata;
  return cached;
}
