#!/usr/bin/env node
/**
 * test-export-placement.js - an export is laid out around the memory the tune
 * uses while it runs, not just the bytes it loads (public/prg-builder.js).
 *
 *   - Player code, graphics, save/restore routines and baked data stay off RAM
 *     the tune writes; a tune that leaves no room is refused, and the page's
 *     "does it fit" answer (selectValidLayouts) agrees.
 *   - Save and restore cover saveRestoreAddresses, not everything init wrote.
 *   - A tune that needs more play calls a frame than the player makes is
 *     refused rather than slowed down.
 *   - A shadow export that keeps every song redirects every song's stores.
 *
 * Runs the real exporter on the shipped players, files read from public/. Needs
 * public/sidquake.wasm; no browser. Run with
 * `node scripts/test-export-placement.js`.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { psid, asm } = require('./lib/psid-asm.js');

const PUB = path.join(__dirname, '..', 'public');
global.window = {};
global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
global.CompressorManager = class {};
global.fetch = async (url) => {
    const file = path.join(PUB, String(url).split('?')[0].replace(/^\.?\//, ''));
    const ok = fs.existsSync(file);
    const bytes = ok ? fs.readFileSync(file) : null;
    return {
        ok, statusText: ok ? 'OK' : 'not found',
        json: async () => JSON.parse(bytes.toString('utf8')),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    };
};
global.VisualizerConfig = class {
    async loadConfig(id) { return JSON.parse(fs.readFileSync(path.join(PUB, 'prg', id.toLowerCase() + '.json'), 'utf8')); }
};
vm.runInThisContext(fs.readFileSync(path.join(PUB, 'petscii-sanitizer.js'), 'utf8'));
require(path.join(PUB, 'prg-builder.js'));

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail && !ok ? '  ' + detail : ''}`);
    if (!ok) failures++;
}
const quiet = async (fn) => {
    const { log, warn, error } = console;
    console.log = console.warn = console.error = () => {};
    try { return await fn(); } finally { Object.assign(console, { log, warn, error }); }
};

(async () => {
    const wasmBinary = fs.readFileSync(path.join(PUB, 'sidquake.wasm'));
    const glue = require(path.join(PUB, 'sidquake.js'));
    window.SIDquakeModule = (o = {}) => glue({ wasmBinary, print: () => {}, printErr: () => {}, ...o });
    vm.runInThisContext(fs.readFileSync(path.join(PUB, 'sidquake-core.js'), 'utf8'));
    const { mapMemory } = await import('../public/memory-map.js');

    // Load a tune, map it and export it; answers { exporter, comps, error }.
    async function build(bytes, visualizerId, { subtunes = [0], singleSong = true, ...options } = {}) {
        const analyzer = new window.SIDAnalyzer();
        await analyzer.initPromise;
        const header = analyzer.sidHeader = await analyzer.loadSID(bytes.slice().buffer);
        analyzer.analysisResults = await mapMemory(analyzer.Module, bytes, { subtunes, frames: 300 });
        const exporter = new window.SIDquakePRGExporter(analyzer);
        exporter.processVisualizerOptions = async () => [];
        exporter.processVisualizerInputs = async () => [];
        const error = await quiet(() => exporter.createPRG({
            sidLoadAddress: header.loadAddress, sidInitAddress: header.initAddress, sidPlayAddress: header.playAddress,
            visualizerId, compressionType: 'none', selectedSong: subtunes[0], singleSong, ...options,
        }).then(() => null, (e) => e));
        return { exporter, analyzer, header, error, comps: exporter.builder.components };
    }
    const over = (comps, lo, hi) => comps.filter((c) => c.name !== 'SID Music'
        && c.loadAddress < hi && lo < c.loadAddress + c.size).map((c) => `${c.name} @$${c.loadAddress.toString(16)}`);

    // init clears `pages` pages from `page` up; play counts in $1100.
    const clears = (page, pages) => {
        const code = asm(0x1000, [
            0xa9, page, 0x85, 0xfc, 0xa9, 0x00, 0x85, 0xfb, 0xa8, 0xa2, pages,
            'loop:', 0x91, 0xfb, 0xc8, 0xd0, 0xfb, 0xe6, 0xfc, 0xca, 0xd0, 0xf6, 0x60,
            'play:', 0xee, 0x00, 0x11, 0x8d, 0x00, 0xd4, 0x60,
        ]);
        return psid({ play: 0x1000 + code.length - 7, code });
    };

    console.log('a tune that clears $1800-$1FFF');
    for (const id of ['Default', 'RaistlinBars', 'RaistlinBarsShadow', 'ScrapColumns', 'SimpleRaster']) {
        const b = await build(clears(0x18, 8), id);
        check(!b.error, `${id}: exports`, b.error && b.error.message);
        const hit = over(b.comps, 0x1800, 0x2000);
        check(hit.length === 0, `${id}: nothing is placed there`, hit.join(', '));
    }

    console.log('a tune that clears $6000-$BFFF');
    {
        const b = await build(clears(0x60, 0x60), 'RaistlinBars');
        check(!b.error, 'exports', b.error && b.error.message);
        const hit = over(b.comps, 0x6000, 0xC000);
        check(hit.length === 0, 'graphics take a VIC bank it leaves alone', hit.join(', '));
    }

    console.log('a tune that clears $1200-$CFFF');
    {
        const b = await build(clears(0x12, 0xBE), 'DefaultWithLogo');
        check(b.error && /free|place/i.test(b.error.message), 'is refused', b.error ? b.error.message : 'exported');
        const config = await new VisualizerConfig().loadConfig('DefaultWithLogo');
        const a = b.analyzer.analysisResults;
        const layouts = b.exporter.selectValidLayouts(config, b.header.loadAddress, b.header.fileSize, a.modifiedAddresses);
        check(!layouts.some((l) => l.valid), 'and the page says so beforehand');
    }

    console.log('save and restore');
    {
        const b = await build(clears(0x18, 8), 'RaistlinBars');
        const restore = b.comps.find((c) => c.name === 'Restore Routine');
        check(restore && restore.size < 40, 'cover what play writes, not the 2,048 bytes init cleared',
            restore ? `${restore.size} bytes` : 'none');
    }

    console.log('a 4x tune on a player that makes one call a frame');
    {
        const code = Uint8Array.from([
            0xa9, 4913 & 0xff, 0x8d, 0x04, 0xdc, 0xa9, 4913 >> 8, 0x8d, 0x05, 0xdc, 0x60, 0x8d, 0x00, 0xd4, 0x60]);
        const bytes = psid({ play: 0x100b, code });
        bytes[0x15] = 1;
        const b = await build(bytes, 'RaistlinBarsShadow');
        check(b.error && /4 .*frame/.test(b.error.message), 'is refused', b.error ? b.error.message : 'exported');
        const ok = await build(bytes, 'RaistlinBars');
        check(!ok.error, 'and exports on one that makes eight', ok.error && ok.error.message);
    }

    console.log('a shadow export of two songs with a store each');
    {
        const bytes = psid({ play: 0x1004, songs: 2, code: asm(0x1000, [
            0x8d, 0x00, 0x11, 0x60,
            0xad, 0x00, 0x11, 0xd0, 0x04, 0x8d, 0x00, 0xd4, 0x60, 0x8d, 0x01, 0xd4, 0x60,
        ]) });
        const stores = (b) => { const d = b.comps.find((c) => c.name === 'SID Music').data; return [d[0x0b], d[0x0f]]; };
        const all = await build(bytes, 'RaistlinBarsShadow', { subtunes: [0, 1], singleSong: false });
        check(!all.error && stores(all).every((v) => v !== 0xd4), 'redirects both when both are kept',
            all.error ? all.error.message : stores(all).map((v) => v.toString(16)).join(', '));
        const one = await build(bytes, 'RaistlinBarsShadow');
        check(!one.error && stores(one)[0] !== 0xd4, 'and song 1\'s when it is exported alone', one.error && one.error.message);
    }

    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
