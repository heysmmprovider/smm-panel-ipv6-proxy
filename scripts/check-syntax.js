'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const dirs = ['bin', 'src', 'scripts', 'test'];

function collect(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collect(full, out);
        else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
    }
    return out;
}

const files = [];
for (const d of dirs) {
    const full = path.join(root, d);
    if (!fs.existsSync(full)) continue;
    collect(full, files);
}

for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
        process.stdout.write('FAIL ' + path.relative(root, file) + '\n');
        process.stdout.write(result.stderr || '');
        process.exit(1);
    }
}

process.stdout.write('OK ' + files.length + ' files\n');
process.exit(0);
