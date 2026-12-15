#!/usr/bin/env node
// Hashes the OPTIONAL initialization password with SHA-256 so it can be placed
// in KV under the key SETUP_PASSWORD_HASH.
// Usage:
//   npm run hash:password -- "my-secret-password"
// or:  npm run hash:password      (prompts, hidden input not supported on all shells)
import { createHash } from 'node:crypto';

const fromArg = process.argv[2];
if (!fromArg) {
  console.error('Usage: npm run hash:password -- "<initialization password>"');
  console.error('');
  console.error('Then write the hash into KV:');
  console.error('  npx wrangler kv key put SETUP_PASSWORD_HASH "<hash>" --binding CONFIG_KV --remote');
  process.exit(1);
}

const hash = createHash('sha256').update(fromArg, 'utf8').digest('hex');
console.log('SETUP_PASSWORD_HASH =');
console.log(hash);
console.log('');
console.log('Write it to KV with:');
console.log(`  npx wrangler kv key put SETUP_PASSWORD_HASH "${hash}" --binding CONFIG_KV --remote`);
console.log('');
console.log('Note: this password only guards the first-time initialization wizard.');
console.log('It stops working the moment initialization completes.');
