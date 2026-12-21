#!/usr/bin/env node
// export-prg.js - export a .prg through the real web exporter, headless.
//
//   node scripts/export-prg.js <tune.sid in SID/> <visualizer id> <out.prg> [method]
//
// Drives public/ in Chromium the way a user would (scripts/lib/seam-lib.js
// exportPRG): load the tune, pick the visualizer card by its registry id
// (public/visualizer-registry.js), optionally pick the bar-data method, export.
// Needs Playwright: npm install --no-save playwright.

const fs = require('fs');
const { exportPRG } = require('./lib/seam-lib');

const [sid, visualizer, out, method] = process.argv.slice(2);
if (!out) {
    console.error('usage: node scripts/export-prg.js <tune.sid> <visualizer id> <out.prg> [method]');
    process.exit(2);
}
exportPRG({ sid, visualizer, method }).then((prg) => {
    fs.writeFileSync(out, prg);
    console.log(`${out}: ${prg.length} bytes`);
}).catch((e) => { console.error(e.message || e); process.exit(1); });
