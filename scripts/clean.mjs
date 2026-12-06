#!/usr/bin/env node
// Removes build output. Does not touch .avise/ ledgers.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const targets = [join(root, 'test', 'integration', 'dist')];

const packagesDir = join(root, 'packages');
try {
  for (const entry of readdirSync(packagesDir)) {
    const dist = join(packagesDir, entry, 'dist');
    try {
      if (statSync(dist).isDirectory()) targets.push(dist);
    } catch {
      // no dist here
    }
  }
} catch {
  // no packages dir
}

for (const target of targets) {
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  console.log(`removed ${target.replace(root, '')}`);
}
