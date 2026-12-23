#!/usr/bin/env node
/**
 * test-manifest-escape.js - text from a SID header or a file name reaches the
 * Studio's export manifest as text, never as markup. manifestRow() in
 * public/studio-modal.js builds an HTML string, and a tune's title is whatever
 * its author typed.
 *
 * No browser: the page is a stub that accepts anything. Run with
 * `node scripts/test-manifest-escape.js`.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

// Answers every property and call with itself, so the constructor can wire up.
const anything = new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.iterator ? function* () {} : k === Symbol.toPrimitive ? () => '' : anything),
    apply: () => anything,
    set: () => true,
});
const window = { addEventListener() {} };
vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'studio-modal.js'), 'utf8'),
    { window, document: anything, console, requestAnimationFrame: () => 0, setTimeout, clearTimeout });

const evil = `<img src=x onerror="alert('1')"> & Co`;
const row = window.studioModal.manifestRow(evil, evil, evil, 'inc', 'song');
check(!/<img/.test(row), 'no markup from the text survives', row);
check(row.split('&lt;img src=x onerror=&quot;').length === 4, 'key, value and tag are all escaped', row);
check(row.includes('&gt; &amp; Co'), 'and still read the same', row);
check(row.includes('data-go="song"') && row.includes('class="mf-tag inc"'), 'the row\'s own markup is intact', row);

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
