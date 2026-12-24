#!/usr/bin/env node
// test-bar-renderer.js - the Raistlin bar players' renderer (INC/barrender.asm),
// run in the 6510 emulator from the real assembled players.
//
// The renderer redraws only the rows between a bar's old top and its new one,
// and writes only the colours that changed, so one wrong row or a lost queue
// entry stays on screen. For each player, bar-data build and colour mode this
// feeds it random bar heights (jumps, one-pixel steps, bars at rest), draws the
// two buffers in turn, and compares every bar cell with what a full redraw of
// the smoothed heights gives, and colour RAM with the colour table. It holds the
// beam in the spectrum on some frames, where no colour may be written, and
// checks the fixed colour modes never write colour RAM. The emulator's $D012
// runs free, so CommitBarColours' read of it is pointed at a byte the test sets.
//
// With BAR_PEAK_CAPS the same cells also carry each bar's peak cap, checked
// against a model of its hold and fall, with redraws one to three frames apart.
//
// Usage: node scripts/test-bar-renderer.js [--cycles]
// --cycles prints what a redraw and a colour commit cost, without the VIC's
// share. Requires java (KickAss) and public/sidquake.wasm.

const fs = require('fs');
const path = require('path');
const { assemble } = require('./frame-profile.js');

const ROOT = path.join(__dirname, '..');
const BASE = 0x1000, BANK = 0x4000;
const SCREENS = [BANK + 0x3000, BANK + 0x3400];
const COLOUR_MODE = BASE + 0x60;
const BEAM = 0x0334;
const FRAMES = 400;
const PLAYERS = [
    { name: 'RaistlinBars', top: 14, bottom: 3, start: 5, reflectionShift: 2, levelShift: 4, table: BANK + 0x2d80 },
    { name: 'RaistlinMirrorBars', top: 7, mirror: true, start: 5, levelShift: 3, table: BANK + 0x2e00 },
    { name: 'RaistlinBarsWithLogo', top: 8, bottom: 3, start: 12, reflectionShift: 1, levelShift: 3, table: BANK + 0x2dc0 },
    { name: 'RaistlinMirrorBarsWithLogo', top: 5, mirror: true, start: 12, levelShift: 3, table: null }
];
const BUILDS = [
    { name: 'live', defines: [], modes: [0, 1, 3] },
    { name: 'baked', defines: ['SPECTROMETER_BAKED'], modes: [0, 2] },
    { name: 'live with caps', caps: true, defines: ['BAR_PEAK_CAPS', 'SPECTROMETER_FILTER'], modes: [0, 1, 3] },
    { name: 'baked with caps', caps: true, defines: ['SPECTROMETER_BAKED', 'BAR_PEAK_CAPS'], modes: [0] }
];

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

// A small seeded generator, so a failure repeats.
function rng(seed) {
    let s = seed >>> 0;
    return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor(s / 4294967296 * n); };
}

const barChar = (i) => (i < 0 ? 224 : i < 8 ? 225 + i : 233);

function smooth(h, max) {
    const at = (i) => h[i] || 0;
    return h.map((v, i) => Math.min(max, v
        + Math.floor(at(i - 1) * 0.32) + Math.floor(at(i + 1) * 0.32)
        + Math.floor(at(i - 2) * 0.12) + Math.floor(at(i + 2) * 0.12)));
}

// The char a full redraw puts in one cell of a bar.
function cell(p, buffer, row, h) {
    if (p.mirror) {
        const lower = row >= p.top;
        const fromTop = lower ? 2 * p.top - 1 - row : row;
        return barChar(h - 8 * (p.top - 1 - fromTop)) + (lower ? 10 : 0);
    }
    if (row < p.top) return barChar(h - 8 * (p.top - 1 - row));
    const depth = row - p.top;                      // 0 at the water line
    return barChar((h >> p.reflectionShift) - 8 * depth - 1) + 10 * (buffer + 1);
}

// Peak caps, in half cells: riding unseen while the bar's top is in their cell or
// over it, then held 14 frames and falling a half cell every 2 (tall players) or
// 4 frames, at most one a redraw.
const CAP_CHAR = 126;
function moveCaps(p, caps, heights, now) {
    heights.forEach((h, x) => {
        const c = caps[x];
        if (h >> 3 >= c.at >> 1) { c.at = h >> 2; c.due = now + 14; }
        else if (now >= c.due) { c.at--; c.due += p.top > 8 ? 2 : 4; }
    });
}
// The cap char for one cell, or null: only cells above the bar's top one, and
// never the reflection.
function capCell(p, row, h, at) {
    const up = p.mirror && row >= p.top ? row - p.top : p.top - 1 - row;
    if (up < 0 || at >> 1 !== up || up <= h >> 3) return null;
    return CAP_CHAR + (at & 1);
}

(async () => {
    const m = await require(path.join(ROOT, 'public/sidquake.js'))({
        wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')), print: () => {}, printErr: () => {}
    });
    const read = (a) => m._cpu_read_memory(a);
    const write = (a, bytes) => {
        const p = m._malloc(bytes.length);
        m.HEAPU8.set(bytes, p);
        m._cpu_load_memory(a, p, bytes.length);
        m._free(p);
    };
    const showCycles = process.argv.includes('--cycles');

    for (const p of PLAYERS) for (const build of BUILDS) {
        const { bin, syms } = assemble(`SIDPlayers/${p.name}/${p.name}.asm`, build.defines);
        const rows = p.mirror ? 2 * p.top : p.top + p.bottom;
        const max = p.top * 8 - 1;
        const table = p.table || syms.barColourTable;
        const firstLine = 51 + p.start * 8, lastLine = firstLine + rows * 8 - 1;
        const beamRead = bin.indexOf(Buffer.from([0xad, 0x12, 0xd0]), syms.CommitBarColours - BASE);
        if (beamRead < 0) throw new Error(`${p.name}: CommitBarColours does not read $d012`);
        bin.writeUInt16LE(BEAM, beamRead + 1);
        const call = (label) => {
            if (!(label in syms)) throw new Error(`${p.name}: no routine ${label}`);
            if (!m._cpu_execute_function(syms[label], 200000)) throw new Error(`${p.name}: ${label} did not return`);
            return m._cpu_get_last_execution_cycles();
        };
        // The players leave an empty queue alone.
        const commit = () => (read(syms.colourQueueLength) ? call('CommitBarColours') : 0);
        for (const mode of build.modes) {
            const what = `${p.name} ${build.name}, colour mode ${mode}`;
            const rand = rng(p.top * 100 + mode);
            const dynamic = mode === 0 || mode === 3;
            m._cpu_init();
            write(BASE, bin);
            write(COLOUR_MODE, [mode]);
            const colours = Array.from({ length: max + 9 }, () => rand(16));
            write(table, colours);
            write(0xd800, new Uint8Array(1000).fill(0x55));
            const vectors = Array.from({ length: 16 }, (_, i) => read(BANK + 0x3ff0 + i));
            write(BANK + 0x3f00 + 15, [0x7e]);      // the style's one-pixel-high char
            call('InitBarRenderer');
            if (build.caps) {
                const glyphs = Array.from({ length: 16 }, (_, i) => read(BANK + 0x3800 + CAP_CHAR * 8 + i));
                check(glyphs.join() === '0,0,0,0,0,126,126,0,0,126,126,0,0,0,0,0'
                    && vectors.every((v, i) => read(BANK + 0x3ff0 + i) === v),
                    `${what}: cap chars drawn, the end of the bank left alone`, glyphs.join());
            }

            const caps = Array.from({ length: 40 }, () => ({ at: 0, due: 0 }));
            let frameCount = 0;
            let heights = new Array(40).fill(0), waves = new Array(40).fill(0);
            let wrongCells = 0, wrongColours = 0, early = 0, fixedWrites = 0, first = '';
            let renderCycles = 0, commitCycles = 0, commitMax = 0;
            for (let f = 0; f < FRAMES; f++) {
                heights = heights.map((h) => {
                    const kind = rand(8);
                    if (kind === 0) return rand(max + 1);
                    if (kind === 1) return h;
                    if (kind === 2) return f % 50 < 10 ? 0 : max;
                    return Math.max(0, Math.min(max, h + rand(13) - 7));
                });
                waves = waves.map((w) => (rand(6) ? w : rand(4) * 8));
                write(syms.barHeights, heights);
                if (!build.name.startsWith('baked')) write(syms.barWaveMap, mode === 3 ? waves : new Array(40).fill(0));
                write(syms.currentScreenBuffer, [f & 1]);
                const step = 1 + (rand(4) ? 0 : 1 + rand(2));
                frameCount += step;
                write(syms.frameCounter, [frameCount & 255]);
                renderCycles += call('RenderBars');
                const buffer = (f & 1) ^ 1;
                const want = smooth(heights, max);
                if (build.caps) moveCaps(p, caps, want, frameCount);
                for (let x = 0; x < 40; x++) for (let row = 0; row < rows; row++) {
                    const got = read(SCREENS[buffer] + (p.start + row) * 40 + x), c = (build.caps && capCell(p, row, want[x], caps[x].at)) || cell(p, buffer, row, want[x]);
                    if (got !== c && !wrongCells++) first = `frame ${f} bar ${x} row ${row} height ${want[x]}: ${got}, want ${c}`;
                }

                const ram = () => Array.from({ length: rows * 40 }, (_, i) => read(0xd800 + p.start * 40 + i) & 15);
                if (f % 5 === 0) {
                    const before = ram();
                    write(BEAM, [firstLine + rand(lastLine - firstLine)]);
                    commit();
                    if (ram().some((c, i) => c !== before[i])) early++;
                    if (f % 10 === 0) continue;     // carried over into the next frame
                }
                write(BEAM, [rand(2) ? 20 : 252]);
                const cycles = commit();
                commitCycles += cycles; commitMax = Math.max(commitMax, cycles);
                const now = ram();
                now.forEach((c, i) => {
                    if (!dynamic) { if (c !== 5) fixedWrites++; return; }
                    const x = i % 40;
                    const colour = colours[mode === 3 ? waves[x] | (want[x] >> p.levelShift) : want[x]];
                    if (c !== colour) wrongColours++;
                });
            }
            check(wrongCells === 0, `${what}: both screens match a full redraw`, first);
            check(early === 0, `${what}: no colour written while the spectrum is on screen`, early ? `${early} frames` : '');
            if (dynamic) check(wrongColours === 0, `${what}: colour RAM matches the table`, wrongColours ? `${wrongColours} cells` : '');
            else check(fixedWrites === 0, `${what}: colour RAM left alone`, fixedWrites ? `${fixedWrites} cells` : '');
            if (showCycles) {
                console.log(`       ${(renderCycles / FRAMES).toFixed(0)} cycles a redraw, ` +
                    `${(commitCycles / FRAMES).toFixed(0)} a commit (max ${commitMax})`);
            }
        }
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
