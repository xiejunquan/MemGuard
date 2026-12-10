'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
for (const dir of ['app', 'scripts', 'tests']) {
  for (const file of fs.readdirSync(dir, { recursive: true })) {
    if (/\.(cjs|js)$/.test(file)) execFileSync(process.execPath, ['--check', path.join(dir, file)], { stdio: 'inherit' });
  }
}
