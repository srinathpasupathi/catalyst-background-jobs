'use strict';

// Catalyst deploys each function folder on its own, so both functions carry a copy of shared/.
// Change the files in shared/, then run: npm run sync
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
for (const name of fs.readdirSync(path.join(root, 'shared'))) {
  for (const fn of ['task_api', 'task_worker']) {
    fs.copyFileSync(path.join(root, 'shared', name), path.join(root, 'functions', fn, 'shared', name));
  }
}
console.log('Copied shared/ into both functions');
