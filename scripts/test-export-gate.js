#!/usr/bin/env node
/**
 * test-export-gate.js - the page offers and refuses visualizers on the songs
 * the export will hold (public/ui.js).
 *
 *   - The memory map covers the song chosen on the Song tab, or every song when
 *     all are kept, is worked out once per choice, and drops an answer that
 *     arrives after the choice has moved on.
 *   - A method is offered on the rate of the fastest song in the export, not on
 *     the file's start song.
 *
 * No browser: UIController's methods run on a bare object, with the memory map
 * supplied by the test. Run with `node scripts/test-export-gate.js`.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8').replace(/^\uFEFF/, '');
const window = { C64_PALETTE: [], addEventListener() {} };
const document = { getElementById: () => null, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
const context = vm.createContext({ window, document, console, setTimeout, localStorage: { getItem: () => null } });
// The class alone: the bootstrap after it wants a whole page.
const end = src.indexOf('\n}\n', src.indexOf('class UIController')) + 3;
vm.runInContext(src.slice(0, end) + '\nwindow.UIController = UIController;', context);

function page(songs, startSong = 1) {
    const ui = Object.create(window.UIController.prototype);
    const runs = [];
    Object.assign(ui, {
        sidHeader: { songs, startSong }, _singleSongLock: true, _memoryMaps: new Map(),
        analyzer: { createModifiedSID: () => new Uint8Array(1) },
        song: startSong - 1, runs,
        exportSubtuneIndex() { return this.song; },
        // Song 2 plays four times a frame.
        _runMemoryMap(bytes, subtunes) {
            return new Promise((resolve) => runs.push({ subtunes: [...subtunes], finish: () => resolve({
                subtunes, requiredCallsPerFrame: subtunes.includes(1) ? 4 : 1, sidChipCount: 1,
            }) }));
        },
    });
    return ui;
}
const shadow = { dataSource: 'shadow', configData: { maxCallsPerFrame: 1 } };

(async () => {
    console.log('what is mapped');
    {
        const ui = page(3, 2);
        const p = ui.ensureMemoryMap();
        check(JSON.stringify(ui.runs[0] && ui.runs[0].subtunes) === '[1]', 'only the chosen song', JSON.stringify(ui.runs));
        ui.runs[0].finish(); await p;
        await ui.ensureMemoryMap();
        check(ui.runs.length === 1, 'once');
        ui._singleSongLock = false;
        const q = ui.ensureMemoryMap();
        check(JSON.stringify(ui.runs[1] && ui.runs[1].subtunes) === '[0,1,2]', 'every song when all are kept');
        ui.runs[1].finish(); await q;
    }

    console.log('the rate a method is offered on');
    {
        const ui = page(3);
        let p = ui.ensureMemoryMap(); ui.runs[0].finish(); await p;
        check(ui.dataSourceUsable(shadow).ok, 'song 1 at 1x can use the shadow method');
        ui.song = 1;
        p = ui.ensureMemoryMap(); ui.runs[1].finish(); await p;
        check(!ui.dataSourceUsable(shadow).ok, 'song 2 at 4x cannot');
        ui.song = 0;
        ui._singleSongLock = false;
        p = ui.ensureMemoryMap(); ui.runs[2].finish(); await p;
        check(!ui.dataSourceUsable(shadow).ok, 'nor can an export that keeps song 2');
    }

    console.log('a choice that moves on before its map arrives');
    {
        const ui = page(3);
        const first = ui.ensureMemoryMap();
        ui.song = 1;
        const second = ui.ensureMemoryMap();
        ui.runs[1].finish(); await second;
        ui.runs[0].finish(); await first;
        check(ui.analysisResults.requiredCallsPerFrame === 4, 'keeps the answer for the song now chosen');
    }

    console.log('a map that failed');
    {
        const ui = page(1);
        const real = ui._runMemoryMap;
        ui._runMemoryMap = () => Promise.reject(new Error('network'));
        const e = await ui.ensureMemoryMap().catch((x) => x);
        check(e && e.message === 'network', 'is reported');
        ui._runMemoryMap = real;
        const p = ui.ensureMemoryMap(); ui.runs[0].finish(); await p;
        check(ui.analysisResults && ui.analysisResults.requiredCallsPerFrame === 1, 'and tried again');
    }

    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
