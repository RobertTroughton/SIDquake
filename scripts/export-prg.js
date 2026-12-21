#!/usr/bin/env node
// export-prg.js - export a .prg through the real web exporter, headless.
//
//   node scripts/export-prg.js <tune.sid in SID/> <visualizer id> <out.prg> [method] [--opt=id=value ...]
//
// Drives public/ in Chromium the way a user would (scripts/lib/seam-lib.js
// exportPRG): load the tune, pick the visualizer card by its registry id
// (public/visualizer-registry.js), optionally pick the bar-data method, set
// option controls by element id (--opt=colorEffect=0), export.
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
if (!out) {
    console.error('usage: node scripts/export-prg.js <tune.sid> <visualizer id> <out.prg> [method] [--opt=id=value ...]');
    process.exit(2);
}
exportPRG({ sid, visualizer, method, options }).then((prg) => {
    fs.writeFileSync(out, prg);
    console.log(`${out}: ${prg.length} bytes`);
}).catch((e) => { console.error(e.message || e); process.exit(1); });
