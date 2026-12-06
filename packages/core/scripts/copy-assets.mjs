// Copies non-TS assets (schema.sql) from src/ into dist/ after tsc.
// Kept out of src/ so that packages/core/src contains no filesystem imports.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const assets = ['schema.sql'];

mkdirSync(join(pkg, 'dist'), { recursive: true });
for (const asset of assets) {
  copyFileSync(join(pkg, 'src', asset), join(pkg, 'dist', asset));
}
