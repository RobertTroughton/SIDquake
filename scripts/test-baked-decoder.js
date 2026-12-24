#!/usr/bin/env node
// test-baked-decoder.js - run the C64 baked-spectrometer decoder in the 6510
// emulator and check it decodes the exporter's data layout correctly and
// interpolates between keyframes the way the baker models it.
//
// The decoder (DecodeBakedFrame / TickBakedFrame in SIDPlayers/INC/spectrometer.asm)
// is the one place where the player and the exporter have to agree byte-for-byte
// on a data layout, and it does it with self-modifying code. A layout change is
// easy to get subtly wrong and impossible to eyeball, so this drives the real
// assembled routine over synthetic data, one raster frame at a time, and diffs
// every column it shows against the layout the baker writes
// (public/spectrometer-bake.js, bakeFromStore):
//
//   codebook  bar-major: bar b's value for entry e is at codebookBase + b*256 + e
//   indices   per segment, phrases pointing into a pool of index bytes, as
//             public/phrase-pack.js packs them
//
// and, between keyframes, against tweenColumn() - the bit-exact model of the
// player's 8.8 fixed-point walk from one keyframe to the next. It also checks the
// end-of-stream wrap back to loopStart, including the bakedJustLooped flag the
// player uses to re-sync its timer (it must fire on the frame the LAST keyframe
// shows, even though the decoder runs a keyframe ahead), and that the last
// keyframe lasts bakedLastKfFrames rather than the divisor, so a loop that is
// not a whole number of keyframes still wraps after exactly its own period.
//
// Usage: node scripts/test-baked-decoder.js
// Requires java (KickAss) and public/sidquake.wasm. Exits non-zero on failure.

const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const ROOT = path.join(__dirname, '..');
const NUM_BARS = 40;
const CODEBOOK_BASE = 0x2000;          // page aligned, 40 pages -> $2000..$49FF
const INDEX_BASE = 0x5000;
const ENTRIES = 256;

function assemble() {
    const out = path.join(os.tmpdir(), 'baked-decoder-test.bin');
    execFileSync('java', ['-jar', path.join(ROOT, 'KickAss.jar'),
        path.join(ROOT, 'SIDPlayers/tests/BakedDecoderTest.asm'),
        '-define', 'SPECTROMETER_BAKED', '-binfile', '-o', out], { cwd: ROOT, stdio: 'pipe' });
    return fs.readFileSync(out);
}

async function loadCpu() {
    const factory = require(path.join(ROOT, 'public/sidquake.js'));
    return factory({ wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')),
                     print: () => {}, printErr: () => {} });
}

// Deterministic pseudo-random bytes so a failure is reproducible.
function rng(seed) {
    let a = seed >>> 0;
    return () => { a = (Math.imul(a ^ (a >>> 15), 1 | a) + 0x6D2B79F5) >>> 0; return (a >>> 8) & 0xFF; };
}

function buildCase({ segments, nk, loopStart, seed, repeat }, { cutPhrases, packSegments }) {
    const segW = NUM_BARS / segments;
    const r = rng(seed);
    const codebook = new Uint8Array(NUM_BARS * ENTRIES);      // bar-major pages
    for (let i = 0; i < codebook.length; i++) codebook[i] = r() % 112;   // 0..maxHeight
    // Each segment's index per keyframe; with `repeat`, a passage of that many
    // keyframes comes round again with a few of them changed.
    const shown = Array.from({ length: segments }, () => {
        const l = Uint8Array.from({ length: nk }, () => r());
        if (repeat) for (let k = repeat; k < nk; k++) if (r() > 12) l[k] = l[k - repeat];
        return l;
    });
    const parts = shown.map((l) => cutPhrases(l, nk, loopStart));
    const indices = packSegments(parts);
    // Expected column for keyframe k, straight from the layout above.
    const expect = (k) => {
        const col = new Uint8Array(NUM_BARS);
        for (let s = 0; s < segments; s++) {
            const idx = shown[s][k];
            for (let lb = 0; lb < segW; lb++) {
                const b = s * segW + lb;
                col[b] = codebook[b * ENTRIES + idx];
            }
        }
        return col;
    };
    return { segments, segW, nk, loopStart, codebook, indices, expect, reused: segments * nk - parts.reduce((n, p) => n + p.pool.length, 0) };
}

function writeMem(m, addr, bytes) {
    const p = m._malloc(bytes.length);
    m.HEAPU8.set(bytes, p);
    m._cpu_load_memory(addr, p, bytes.length);
    m._free(p);
}

function readMem(m, addr, len) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = m._cpu_read_memory(addr + i);
    return out;
}

const word = v => new Uint8Array([v & 0xFF, (v >> 8) & 0xFF]);

async function run() {
    const bin = assemble();
    const m = await loadCpu();
    const { tweenColumn } = await import('../public/spectrometer-bake.js');
    const pack = await import('../public/phrase-pack.js');

    let failures = 0, checked = 0;

    const cases = [
        { segments: 5, nk: 24, loopStart: 7, seed: 0x1234, divisor: 2 },
        { segments: 4, nk: 19, loopStart: 0, seed: 0x2345, divisor: 3 },
        { segments: 2, nk: 40, loopStart: 33, seed: 0x3456, divisor: 1 },
        { segments: 1, nk: 300, loopStart: 128, seed: 0x4567, divisor: 2 },   // > 256 keyframes: high byte of the counter
        { segments: 5, nk: 3, loopStart: 2, seed: 0x5678, divisor: 3 },       // wraps almost immediately
        { segments: 5, nk: 12, loopStart: 4, seed: 0x6789, divisor: 3 },
        // A last keyframe shorter than the divisor: a 101-frame loop at 2 frames
        // per keyframe is 51 keyframes, the last one lasting 1 frame; 251 frames
        // at 3 is 84 keyframes, the last lasting 2.
        { segments: 5, nk: 51, loopStart: 0, seed: 0x789A, divisor: 2, last: 1 },
        { segments: 5, nk: 90, loopStart: 6, seed: 0x89AB, divisor: 3, last: 2 },
        { segments: 4, nk: 20, loopStart: 3, seed: 0x9ABC, divisor: 3, last: 1 },
        { segments: 5, nk: 10, loopStart: 2, seed: 0xABCD, divisor: 3, last: 3 },
        { segments: 2, nk: 7, loopStart: 6, seed: 0xBCDE, divisor: 2, last: 1 },   // one-keyframe loop
        // Passages that come round again, looping into the middle of one, and
        // runs longer than a phrase can hold.
        { segments: 5, nk: 200, loopStart: 70, seed: 0xCDEF, divisor: 2, repeat: 48 },
        { segments: 4, nk: 700, loopStart: 0, seed: 0xDEF0, divisor: 3, repeat: 300, last: 2 },
        { segments: 5, nk: 900, loopStart: 899, seed: 0xEF01, divisor: 1, repeat: 31 },
    ];

    for (const spec of cases) {
        const c = buildCase(spec, pack);
        if (spec.repeat && !(c.reused > c.nk)) { console.error('  FAIL the repeats were not reused'); failures++; }
        const d = spec.divisor;
        const last = spec.last || 0;               // 0 = the last keyframe lasts d frames too
        const len = (k) => (k === c.nk - 1 && last) ? last : d;
        m._cpu_init();
        writeMem(m, 0x0800, bin);
        writeMem(m, CODEBOOK_BASE, c.codebook);
        writeMem(m, INDEX_BASE, c.indices);
        writeMem(m, 0x080A, word(CODEBOOK_BASE));
        writeMem(m, 0x080C, word(INDEX_BASE));
        writeMem(m, 0x080E, word(c.nk));
        writeMem(m, 0x0810, word(c.loopStart));
        writeMem(m, 0x0812, new Uint8Array([c.segments, c.segW, d, last]));

        const initAddr = m._cpu_read_memory(0x0801) | (m._cpu_read_memory(0x0802) << 8);
        const tickAddr = m._cpu_read_memory(0x0804) | (m._cpu_read_memory(0x0805) << 8);
        const targets = m._cpu_read_memory(0x0806) | (m._cpu_read_memory(0x0807) << 8);
        const justLooped = m._cpu_read_memory(0x0808) | (m._cpu_read_memory(0x0809) << 8);

        if (!m._cpu_execute_function(initAddr, 200000)) {
            console.error(`  FAIL seg=${c.segments}: InitBaked did not return`);
            failures++; continue;
        }

        // Play past the end of the stream so the wrap is exercised at least twice.
        const keyframes = c.nk + (c.nk - c.loopStart) * 2 + 3;
        let frames = 0;
        for (let i = 0, kk = 0; i < keyframes; i++, kk = (kk + 1) >= c.nk ? c.loopStart : kk + 1) frames += len(kk);
        let k = 0, sub = 0, bad = 0;
        const label = `seg=${c.segments} div=${d}${last ? ` last=${last}` : ''}`;
        for (let f = 0; f < frames; f++) {
            m._cpu_write_memory(justLooped, 0);
            if (!m._cpu_execute_function(tickAddr, 200000)) {
                console.error(`  FAIL ${label}: TickBakedFrame did not return at frame ${f}`);
                failures++; bad = -1; break;
            }
            const got = readMem(m, targets, NUM_BARS);
            const next = (k + 1) >= c.nk ? c.loopStart : k + 1;
            const want = sub === 0 ? c.expect(k) : tweenColumn(c.expect(k), c.expect(next), d, sub);
            checked++;
            for (let b = 0; b < NUM_BARS; b++) {
                if (got[b] !== want[b]) {
                    if (bad < 3) {
                        console.error(`  FAIL ${label} frame ${f} (keyframe ${k}${sub ? ` +${sub}/${d}` : ''}) bar ${b}: ` +
                                      `got ${got[b]}, want ${want[b]}`);
                    }
                    bad++; failures++;
                    break;
                }
            }
            // The wrap flag fires on the keyframe frame that shows the LAST keyframe.
            const flag = m._cpu_read_memory(justLooped);
            const wantFlag = (sub === 0 && k === c.nk - 1) ? 1 : 0;
            if (flag !== wantFlag) {
                console.error(`  FAIL ${label}: bakedJustLooped=${flag} at frame ${f} (keyframe ${k}), want ${wantFlag}`);
                failures++;
            }
            if (++sub === len(k)) { k = next; sub = 0; }
            if (bad < 0) break;
        }
        if (bad === 0) console.log(`  ok  segments=${c.segments} width=${c.segW} keyframes=${c.nk} loopStart=${c.loopStart} divisor=${d}${last ? ` last=${last}` : ''} (${frames} frames, ${c.reused} of ${c.segments * c.nk} indices reused)`);
    }

    console.log(`${failures === 0 ? 'PASS' : 'FAIL'}: ${checked} shown columns checked, ${failures} failure(s)`);
    process.exit(failures === 0 ? 0 : 1);
}

run().catch(e => { console.error(e); process.exit(1); });
