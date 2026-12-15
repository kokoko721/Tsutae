#!/usr/bin/env node
// Compiles the TypeScript sources to CommonJS in .build-cjs/ so the unit tests
// can import real implementation code (no duplicated / mocked algorithm code).
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, '.build-cjs');
const tsc = resolve(root, 'node_modules/typescript/bin/tsc');

if (!existsSync(tsc)) {
  console.error('typescript is not installed. Run: npm install --include=dev');
  process.exit(1);
}

mkdirSync(out, { recursive: true });
// The root package.json says "type": "module"; mark the build as CJS instead.
writeFileSync(resolve(out, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2));

const res = spawnSync(
  process.execPath,
  [
    tsc,
    '--outDir', out,
    '--rootDir', '.',
    '--module', 'commonjs',
    '--moduleResolution', 'node',
    '--target', 'ES2022',
    '--lib', 'ES2022',
    '--types', '@cloudflare/workers-types',
    '--skipLibCheck',
    '--strict', 'false',
    '--noEmit', 'false',
    'src/services/totp.ts',
    'src/services/encryption.ts',
    'src/services/archive.ts',
    'src/utils/crypto.ts',
    'src/utils/time.ts',
    'src/utils/validation.ts',
    'src/utils/response.ts',
  ],
  { cwd: root, stdio: 'inherit' }
);
process.exit(res.status ?? 1);
