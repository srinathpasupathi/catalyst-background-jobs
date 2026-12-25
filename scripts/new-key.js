'use strict';

// Makes a key for one caller:  npm run new-key -- shop
const { createHash, randomBytes } = require('crypto');

const name = process.argv[2] || '';
if (!/^[a-z0-9_]{1,30}$/.test(name)) {
  console.error('Usage: npm run new-key -- NAME   (lower case letters, digits and _, up to 30)');
  process.exit(1);
}
const key = randomBytes(32).toString('hex');
console.log(`Key for the caller, shown only now:  ${key}`);
console.log(`For CALLER_KEYS:                     ${name}:${createHash('sha256').update(key).digest('hex')}`);
