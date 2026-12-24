#!/usr/bin/env node
// test-spectrum-harmonics.js - run the live ADSR bar analysis
// (SIDPlayers/INC/spectrometer.asm, SPECTROMETER_HARMONICS + SPECTROMETER_VOLUME)
// in the 6510 emulator and check what one voice claims.
//
//   harmonics  each waveform claims its fundamental bar at the envelope level
//              and the bars of its harmonic series at level >> shift, the
//              shift being the Fourier weight rounded to a power of two
//              (with two or more SIDs, the fundamental at 3/4 and the
//              series a shift lower):
//              a square has no even harmonics, a sawtooth has all of them,
//              the pulse width picks the series, noise spreads evenly.
//   ghosts     without SPECTROMETER_HARMONICS (what the players build), every
//              waveform claims its bar and octave ghosts at 1/2 and 1/4; with
//              two or more SIDs the bar at 3/4 and the ghosts a shift lower.
//   volume     the $D418 nibble scales every claim; a chip whose volume has
//              never read non-zero is shown at full scale; a falling volume is
//              followed one step every four frames.
//
//   filter     with SPECTROMETER_FILTER, a voice routed through the filter
//              loses a quarter of a full bar per octave past the cutoff, on the
//              side(s) the mode cuts; other voices and modes are left alone.
//
//   curve      with SPECTROMETER_ENVELOPE_CURVE, the note's level follows an
//              8-bit SID envelope clocked cycle by cycle: decay to the sustain
//              level, and release from full and from half way.
//
// Usage: node scripts/test-spectrum-harmonics.js
// Requires java (KickAss) and public/sidquake.wasm. Exits non-zero on failure.

const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const ROOT = path.join(__dirname, '..');
const ENTRY = 0x0800;
const NUM_BARS = 40;
const MAX = 14 * 8 - 1;
const BARS_PER_OCTAVE = NUM_BARS / 8;

// The series, written out from the waveforms' Fourier series independently of
// the assembler tables: [harmonic number, weight in sixteenths].
const off = (n) => Math.round(Math.log2(n) * BARS_PER_OCTAVE);
const SERIES = {
    triangle: [[3, 3], [5, 1]],
    sawtooth: [[2, 8], [3, 5], [4, 4], [5, 3], [6, 3], [7, 2], [8, 2]],
    square: [[3, 5], [5, 3], [7, 2]],
    pulse25: [[2, 11], [3, 5], [5, 3], [6, 4], [7, 2]],
    pulseThin: [[2, 15], [3, 13], [4, 10], [5, 8], [6, 5], [7, 2]],
};

// A Fourier weight in sixteenths rounded to the nearest power of two.
const shift = (w) => Math.round(-Math.log2(w / 16));

// level * w / 16 the way ScaleByVolume builds it: level/2, /4, /8, /16 by w's bits.
function weigh(level, w) {
    let sum = 0;
    for (let bit = 3, part = level >> 1; bit >= 0; bit--, part >>= 1) {
        if (w & (1 << bit)) sum += part;
    }
    return sum;
}

function expected(level, series, base) {
    const want = new Array(NUM_BARS).fill(0);
    want[base] = level;
    for (const [n, w] of series) {
        const o = off(n);
        if (base + o >= NUM_BARS) break;
        want[base + o] = Math.min(MAX, want[base + o] + (level >> shift(w)));
    }
    return want;
}

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail && !ok ? '\n       ' + detail : ''}`);
    if (!ok) failures++;
}

function assemble(defines = []) {
    const out = path.join(os.tmpdir(), 'spectrum-harmonics-test.bin');
    execFileSync('java', ['-jar', path.join(ROOT, 'KickAss.jar'),
        path.join(ROOT, 'SIDPlayers/tests/SpectrumHarmonicsTest.asm'),
        '-binfile', '-o', out, ...defines.flatMap(d => ['-define', d])], { cwd: ROOT, stdio: 'pipe' });
    return fs.readFileSync(out);
}

async function main() {
    let bin = assemble();
    const factory = require(path.join(ROOT, 'public/sidquake.js'));
    const m = await factory({ wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')),
                              print: () => {}, printErr: () => {} });
    const LOAD = 0x0700;   // the harness's data block sits below the code
    const write = (addr, bytes) => {
        const p = m._malloc(bytes.length);
        m.HEAPU8.set(bytes, p);
        m._cpu_load_memory(addr, p, bytes.length);
        m._free(p);
    };
    const read = (a) => m._cpu_read_memory(a);
    const word = (a) => read(a) | (read(a + 1) << 8);

    function fresh() {
        m._cpu_init();
        write(0x0200, new Uint8Array(0x100));   // envelope + volume state
        write(LOAD, bin);
    }
    const mirror = () => word(ENTRY + 3);
    const targets = () => word(ENTRY + 5);
    function voice(regs) {   // voice 1 of chip 1, plus the volume register
        const r = new Uint8Array(25);
        r.set(regs.voice, 0);
        r[0x18] = regs.volume;
        write(mirror(), r);
    }
    function frame() {
        write(targets(), new Uint8Array(NUM_BARS));   // UpdateBars would consume these
        if (m._cpu_execute_function(ENTRY, 200000) === 0) throw new Error('analysis did not return');
        return Array.from({ length: NUM_BARS }, (_, i) => read(targets() + i));
    }

    // Gate on, attack 0 (full on the first frame), sustain 15, a mid-range pitch.
    const note = (wave, pw = 0x800) => [0x00, 0x18, pw & 0xff, pw >> 8, wave | 1, 0x00, 0xF0];

    console.log('harmonics');
    const cases = [
        ['triangle', note(0x10), SERIES.triangle],
        ['sawtooth', note(0x20), SERIES.sawtooth],
        ['square pulse ($800)', note(0x40, 0x800), SERIES.square],
        ['25% pulse ($400)', note(0x40, 0x400), SERIES.pulse25],
        ['25% pulse mirrored ($C00)', note(0x40, 0xC00), SERIES.pulse25],
        ['thin pulse ($100)', note(0x40, 0x100), SERIES.pulseThin],
    ];
    let base = -1;
    for (const [name, regs, series] of cases) {
        fresh();
        voice({ voice: regs, volume: 15 });
        const got = frame();
        base = got.findIndex(v => v > 0);
        const want = expected(MAX, series, base);
        check(base >= 0 && got.every((v, i) => v === want[i]), name,
            `got  ${got.join(',')}\n       want ${want.join(',')}`);
    }
    {
        fresh();
        voice({ voice: note(0x80), volume: 15 });
        const got = frame();
        const b = got.findIndex(v => v > 0);
        const want = new Array(NUM_BARS).fill(0);
        want[b] = MAX;
        for (let o = 1; o <= 12 && b + o < NUM_BARS; o++) want[b + o] = (MAX >> 2) + (MAX >> 3);
        check(got.every((v, i) => v === want[i]), 'noise spreads evenly over 12 bars',
            `got  ${got.join(',')}\n       want ${want.join(',')}`);
    }
    {
        fresh();
        write(0x07cd, [2]);   // NumSIDChips: a 2SID tune
        voice({ voice: note(0x20), volume: 15 });
        const got = frame();
        const b = got.findIndex(v => v > 0);
        const fund = MAX - (MAX >> 2);
        const want = expected(fund >> 1, SERIES.sawtooth, b);
        want[b] = fund;
        check(got.every((v, i) => v === want[i]), 'two SIDs: fundamental at 3/4, harmonics a shift lower',
            `got  ${got.join(',')}\n       want ${want.join(',')}`);
    }
    {
        fresh();
        // A pitch high enough that most of the series falls off the right edge.
        voice({ voice: [0x00, 0xE0, 0, 8, 0x21, 0x00, 0xF0], volume: 15 });
        const got = frame();
        const b = got.findIndex(v => v > 0);
        check(b >= NUM_BARS - 6 && got.every((v, i) => v === expected(MAX, SERIES.sawtooth, b)[i]),
            'harmonics past the last bar are dropped', got.join(','));
    }

    console.log('ghosts');
    bin = assemble(['NO_HARMONICS']);
    // The bar at `level`, then octave ghosts each a shift lower than the last.
    const ghosts = (b, level, first) => {
        const want = new Array(NUM_BARS).fill(0);
        want[b] = level;
        for (let g = 1; g <= 2 && b + g * BARS_PER_OCTAVE < NUM_BARS; g++) {
            want[b + g * BARS_PER_OCTAVE] = level >> (first + g - 1);
        }
        return want;
    };
    for (const [name, chips, level, first] of [
        ['one SID: octave ghosts at 1/2 and 1/4', 1, MAX, 1],
        ['two SIDs: the bar at 3/4, ghosts a shift lower', 2, MAX - (MAX >> 2), 2],
    ]) {
        fresh();
        write(0x07cd, [chips]);   // NumSIDChips
        voice({ voice: note(0x20), volume: 15 });
        const got = frame();
        const b = got.findIndex(v => v > 0);
        const want = ghosts(b, level, first);
        check(b >= 0 && got.every((v, i) => v === want[i]), name,
            `got  ${got.join(',')}\n       want ${want.join(',')}`);
    }
    console.log('filter');
    bin = assemble(['NO_HARMONICS', 'SPECTROMETER_FILTER']);
    // One sawtooth (voice 0-2) with $D415-$D418 set; the claims of the frame.
    const filtered = ({ v = 0, cutoff, route, mode, model = 1, wave = 0x20 }) => {
        fresh();
        write(0x07ca, [model]);   // SIDModel: 1 = 8580
        const r = new Uint8Array(25);
        r.set(note(wave), v * 7);
        r[0x16] = cutoff; r[0x17] = 0xf0 | route; r[0x18] = mode | 15;
        write(mirror(), r);
        return frame();
    };
    const open = filtered({ cutoff: 0, route: 0, mode: 0x10 });
    const note0 = open.findIndex(v => v > 0);
    const hz8580 = (c) => 30 + ((c >> 3) * 64 + 32) * 5.8;
    const barOf = (hz) => Math.min(49, Math.round(Math.log2(hz * 16777216 / 985248 / 256) * BARS_PER_OCTAVE));
    const rolled = (cut, sides) => open.map((h, b) => {
        const past = sides === 'low' ? b - cut : sides === 'high' ? cut - b : Math.abs(b - cut);
        return h && Math.max(0, h - Math.round(Math.max(0, past) * MAX / 20));
    });
    const same = (a, b) => a.every((v, i) => v === b[i]);
    check(same(open, ghosts(note0, MAX, 1)), 'an unrouted voice is left alone at cutoff 0', open.join(','));
    for (const [name, mode, sides] of [['low-pass', 0x10, 'low'], ['high-pass', 0x40, 'high'], ['band-pass', 0x20, 'band'],
        ['low+band-pass', 0x30, 'low'], ['high+band-pass', 0x60, 'high']]) {
        const bad = [];
        for (let c = 0; c < 256; c += 8) for (let v = 0; v < 3; v++) {
            const got = filtered({ v, cutoff: c, route: 1 << v, mode });
            if (!same(got, rolled(barOf(hz8580(c)), sides))) bad.push(`cutoff ${c} voice ${v}: ${got.join(',')}`);
        }
        check(!bad.length, `${name}: every cutoff, each voice`, bad[0]);
    }
    for (const [name, mode] of [['no mode', 0], ['notch', 0x50]]) {
        check(same(filtered({ cutoff: 8, route: 1, mode }), open), `${name}: no slope`);
    }
    check(same(filtered({ cutoff: 0, route: 6, mode: 0x10 }), open), 'another voice routed: this one is left alone');
    {
        const sums = Array.from({ length: 32 }, (_, i) => filtered({ cutoff: i * 8, route: 1, mode: 0x10, model: 0 })
            .reduce((a, b) => a + b, 0));
        check(sums[0] < sums[31] && same(filtered({ cutoff: 255, route: 1, mode: 0x10, model: 0 }), open),
            '6581: closed trims, fully open does not', sums.join(','));
    }

    console.log('curve');
    bin = assemble(['NO_HARMONICS', 'SPECTROMETER_ENVELOPE_CURVE']);
    // Cycles per envelope step for each rate nibble (wasm/resid/envelope.cc).
    const PERIOD = [8, 31, 62, 94, 148, 219, 266, 312, 391, 976, 1953, 3125, 3906, 11719, 19531, 31250];
    const divider = (e) => e > 93 ? 1 : e > 54 ? 2 : e > 26 ? 4 : e > 14 ? 8 : e > 6 ? 16 : 30;
    const FRAME = 19656;
    // Envelope (0-255) at the end of each frame, falling from `from`.
    const sidFall = (rate, from, frames) => {
        let e = from, left = PERIOD[rate] * divider(e);
        return Array.from({ length: frames }, () => {
            for (let c = FRAME; e > 0;) {
                if (left > c) { left -= c; break; }
                c -= left; e--; left = PERIOD[rate] * divider(e);
            }
            return e;
        });
    };
    for (const [name, sustain, gate] of [['decay to sustain 0', 0, 1], ['release from full', 15, 0], ['release from sustain 7', 7, 0]]) {
        const bad = [];
        for (let rate = 0; rate < 16; rate++) {
            fresh();
            const ad = gate ? rate : 0, sr = sustain << 4 | (gate ? 0 : rate);
            const regs = (g) => [0x00, 0x18, 0, 8, 0x20 | g, ad, sr];
            voice({ voice: regs(1), volume: 15 });
            let level = frame()[note0];
            if (!gate) for (let i = 0; i < 40; i++) level = frame()[note0];
            const from = Math.round(level * 255 / MAX);
            voice({ voice: regs(gate), volume: 15 });
            // While gated a bar never falls below the lowest sustain height.
            const floor = gate ? Math.floor(MAX / 6) : 0;
            const want = sidFall(rate, from, 1300).map(e => Math.max(floor, e * MAX / 255));
            // A frame's fall uses the speed it started at, so a fast rate can
            // run up to one frame's fall ahead where the curve bends.
            const slack = 4 + MAX * FRAME / PERIOD[rate] / 255;
            for (let i = 0; i < want.length; i++) {
                const got = frame()[note0];
                if (Math.abs(got - want[i]) > slack || (slack > 2 * MAX && want[i] === 0 && i > 3 && got)) {
                    bad.push(`rate ${rate} frame ${i}: ${got}, SID ${want[i].toFixed(1)}`); break;
                }
            }
        }
        check(!bad.length, `${name}, every rate`, bad.join('; '));
    }
    bin = assemble();

    console.log('volume');
    const volScale = () => read(word(ENTRY + 7));
    const fundamental = (bars) => bars[bars.findIndex(v => v > 0)] || 0;
    {
        fresh();
        voice({ voice: note(0x10), volume: 0 });
        const bars = frame();
        check(volScale() === 16 && fundamental(bars) === MAX,
            'volume never non-zero reads as full', `scale ${volScale()}, bar ${fundamental(bars)}`);
    }
    for (const [vol, scale] of [[15, 16], [8, 9], [7, 7], [1, 1]]) {
        fresh();
        voice({ voice: note(0x10), volume: vol });
        const bars = frame();
        const want = scale === 16 ? MAX : weigh(MAX, scale);
        check(volScale() === scale && fundamental(bars) === want,
            `volume ${vol} scales by ${scale}/16`, `scale ${volScale()}, bar ${fundamental(bars)} (want ${want})`);
    }
    {
        fresh();
        voice({ voice: note(0x10), volume: 12 });
        frame();
        voice({ voice: note(0x10), volume: 4 });
        const seen = [];
        for (let f = 0; f < 40; f++) { frame(); seen.push(volScale()); }
        // 12 -> scale 13; each step down takes 4 frames until 4 (scale 4).
        const want = [];
        for (let f = 1, v = 12; f <= 40; f++) { if (f % 4 === 0 && v > 4) v--; want.push(v + (v >= 8 ? 1 : 0)); }
        check(seen.every((v, i) => v === want[i]), 'a falling volume is followed one step per 4 frames',
            `got  ${seen.join(',')}\n       want ${want.join(',')}`);
        voice({ voice: note(0x10), volume: 15 });
        frame();
        check(volScale() === 16, 'a rising volume is followed at once', `scale ${volScale()}`);
    }

    console.log(failures ? `\n${failures} failure(s)` : '\nall spectrum harmonic checks pass');
    process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
