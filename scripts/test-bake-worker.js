#!/usr/bin/env node
/**
 * test-bake-worker.js - a failed engine download does not outlive itself: the
 * next scan asks for the engine again. Covers both loaders, the one in
 * public/spectrometer-bake-worker.js and the page fallback in
 * public/spectrometer-bake-runner.js.
 *
 * No browser. Run with `node scripts/test-bake-worker.js`.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}
const outcome = (p) => p.then((v) => v, (e) => `threw ${e.message}`);

(async () => {
    console.log('the worker\'s engine loader');
    {
        let downloads = 0;
        const self = { location: { href: 'http://x/w.js' } };
        const importScripts = () => {
            if (++downloads === 1) throw new Error('network');
            self.SIDquakeModule = async () => 'engine';
        };
        const ctx = vm.createContext({ self, importScripts, URL, console });
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/spectrometer-bake-worker.js'), 'utf8'), ctx);
        check(await outcome(ctx.loadEngine('resid')) === 'threw network', 'a failed download is reported');
        const second = await outcome(ctx.loadEngine('resid'));
        check(second === 'engine', 'the next request downloads it again', String(second));
        await outcome(ctx.loadEngine('resid'));
        check(downloads === 2, 'and a loaded engine is kept', `${downloads} downloads`);
    }

    console.log('the page fallback\'s engine loader');
    {
        let downloads = 0;
        global.self = global;
        global.window = { loadScript: async () => {
            if (++downloads === 1) throw new Error('network');
            global.SIDquakeModule = async () => 'engine';
        } };
        const { loadEngineOnPage } = await import('../public/spectrometer-bake-runner.js');
        check(await outcome(loadEngineOnPage('resid')) === 'threw network', 'a failed download is reported');
        const second = await outcome(loadEngineOnPage('resid'));
        check(second === 'engine', 'the next request downloads it again', String(second));
        await outcome(loadEngineOnPage('resid'));
        check(downloads === 2, 'and a loaded engine is kept', `${downloads} downloads`);
    }

    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
