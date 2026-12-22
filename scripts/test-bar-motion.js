#!/usr/bin/env node
// test-bar-motion.js - UpdateBars (INC/spectrometer.asm), run in the 6510
// emulator from the real assembled players, against the motion it is meant to
// produce: a claim above the bar closes half the gap plus one and lands on the
// target, a claim below it closes half the gap but never faster than an eighth
// of the bar's height plus one, and an unclaimed bar falls by an eighth of its
// height (8.8 fixed point), or by its voice's release rate where that is
// slower and the build has no note envelope.
//
// Every height against every target is covered, with random fractions, voices
// and release rates.
//
// Usage: node scripts/test-bar-motion.js [--cycles]
// --cycles prints the average cost of a pass. Requires java (KickAss) and
// public/sidquake.wasm.

const fs = require('fs');
const path = require('path');
const { assemble } = require('./frame-profile.js');

const ROOT = path.join(__dirname, '..');
const BASE = 0x1000, BARS = 40;
const PLAYERS = [
    { name: 'RaistlinBars', max: 111 },
    { name: 'RaistlinMirrorBars', max: 55 },
    { name: 'RaistlinBarsWithLogo', max: 63 },
    { name: 'RaistlinMirrorBarsWithLogo', max: 39 }
];
const BUILDS = [
    { name: 'live', defines: [] },
    { name: 'live, no envelope', defines: ['SPECTROMETER_NO_ADSR'], release: true },
    { name: 'baked', defines: ['SPECTROMETER_BAKED'], baked: true }
];

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}
function rng(seed) {
    let s = seed >>> 0;
    return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor(s / 4294967296 * n); };
}

// One bar's next height and fraction. `rate`: its voice's release rate, or
// null where the build has none.
function move(h, lo, target, rate) {
    if (target > h) {
        const up = h + ((target - h) >> 1) + 1;
        return up >= target ? [target, 0] : [up, lo];
    }
    if (target === h && target) return [h, lo];
    if (target) return [h - Math.min((h - target + 1) >> 1, (h >> 3) + 1), lo];
    let fall = ((h >> 3) << 8) | ((h << 5) & 0xff) | 0x40;
    if (rate !== null) fall = Math.min(fall, rate);
    const left = ((h << 8) | lo) - fall;
    return left < 0 ? [0, 0] : [left >> 8, left & 0xff];
}

(async () => {
    const m = await require(path.join(ROOT, 'public/sidquake.js'))({
        wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')), print: () => {}, printErr: () => {}
    });
    const read = (a, n) => Array.from({ length: n }, (_, i) => m._cpu_read_memory(a + i));
    const write = (a, bytes) => {
        const p = m._malloc(bytes.length);
        m.HEAPU8.set(bytes, p);
        m._cpu_load_memory(a, p, bytes.length);
        m._free(p);
    };
    for (const p of PLAYERS) for (const build of BUILDS) {
        const { bin, syms } = assemble(`SIDPlayers/${p.name}/${p.name}.asm`, build.defines);
        const rand = rng(p.max);
        m._cpu_init();
        write(BASE, bin);
        const pairs = [];
        for (let h = 0; h <= p.max; h++) for (let t = 0; t <= p.max; t++) pairs.push([h, t]);
        // Unclaimed bars are one target of many; give them a fair share.
        for (let i = 0; i < 4000; i++) pairs.push([rand(p.max + 1), 0]);
        while (pairs.length % BARS) pairs.push([0, 0]);
        let wrong = 0, first = '', cycles = 0, passes = 0;
        for (let i = 0; i < pairs.length; i += BARS) {
            const set = pairs.slice(i, i + BARS);
            const lo = set.map(() => rand(256)), voice = set.map(() => rand(4));
            const rates = Array.from({ length: 4 }, () => rand(3) ? rand(0x300) : rand(0x1000));
            write(syms.barHeights, set.map(s => s[0]));
            write(syms.targetBarHeights, set.map(s => s[1]));
            write(syms.barHeightsLo, lo);
            if (!build.baked) {
                write(syms.barVoiceMap, voice);
                write(syms.voiceReleaseHi, rates.map(r => r >> 8));
                write(syms.voiceReleaseLo, rates.map(r => r & 0xff));
            }
            if (!m._cpu_execute_function(syms.UpdateBars, 200000)) throw new Error(`${p.name}: UpdateBars did not return`);
            cycles += m._cpu_get_last_execution_cycles(); passes++;
            const gotH = read(syms.barHeights, BARS), gotLo = read(syms.barHeightsLo, BARS);
            const gotT = read(syms.targetBarHeights, BARS);
            set.forEach(([h, t], b) => {
                const [wantH, wantLo] = move(h, lo[b], t, build.release ? rates[voice[b]] : null);
                const wantT = build.baked ? t : 0;
                if ((gotH[b] !== wantH || gotLo[b] !== wantLo || gotT[b] !== wantT) && !wrong++) {
                    first = `height ${h}.${lo[b]} target ${t}: ${gotH[b]}.${gotLo[b]} (${gotT[b]}), want ${wantH}.${wantLo} (${wantT})`;
                }
            });
        }
        check(wrong === 0, `${p.name}, ${build.name}: ${pairs.length} bars move as they should`, wrong ? `${wrong} wrong; ${first}` : '');
        if (process.argv.includes('--cycles')) console.log(`       ${(cycles / passes).toFixed(0)} cycles a pass`);
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
