#!/usr/bin/env node
// export-prg.js - export a .prg through the real web exporter, headless.
//
//   node scripts/export-prg.js <tune.sid in SID/> <visualizer id> <out.prg> [method] [--opt=id=value ...] [--logo=file.png]
//
// Drives public/ in Chromium the way a user would (scripts/lib/seam-lib.js
// exportPRG): load the tune, pick the visualizer card by its registry id
// (public/visualizer-registry.js), optionally pick the bar-data method, set
// option controls by element id (--opt=colorEffect=0), drop a logo image on a
// logo player (--logo), export.
// Needs Playwright: npm install --no-save playwright.

const fs = require('fs');
const { exportPRG } = require('./lib/seam-lib');

const argv = process.argv.slice(2);
const [sid, visualizer, out, method] = argv.filter(a => !a.startsWith('--'));
const options = {};
for (const a of argv.filter(x => x.startsWith('--opt='))) {
    const [id, ...v] = a.slice(6).split('=');
    options[id] = v.join('=');
}
const logo = (argv.find(a => a.startsWith('--logo=')) || '').slice(7) || undefined;
if (!out) {
    console.error('usage: node scripts/export-prg.js <tune.sid> <visualizer id> <out.prg> [method] [--opt=id=value ...] [--logo=file.png]');
    process.exit(2);
}
exportPRG({ sid, visualizer, method, options, logo }).then((prg) => {
    fs.writeFileSync(out, prg);
    console.log(`${out}: ${prg.length} bytes`);
}).catch((e) => { console.error(e.message || e); process.exit(1); });
