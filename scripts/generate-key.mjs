#!/usr/bin/env node
// Generates the AES-256 master key (base64 of 32 random bytes).
// Usage:  npm run gen:aeskey
// Then:   npx wrangler secret put ENCRYPTION_KEY     (paste the output)
import { randomBytes } from 'node:crypto';

const key = randomBytes(32).toString('base64');
console.log('AES-256-GCM master key (base64, 32 bytes):');
console.log(key);
console.log('');
console.log('Store it as a Workers Secret:');
console.log('  npx wrangler secret put ENCRYPTION_KEY');
console.log('For local development put the same value into .dev.vars');
