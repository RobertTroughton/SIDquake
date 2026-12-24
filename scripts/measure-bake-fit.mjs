#!/usr/bin/env node
// measure-bake-fit.mjs - how close the baked stream's bars come to the 50 Hz
// bars they stand for, for judging a change to the bake's compression.
//
//   node scripts/measure-bake-fit.mjs <tune in SID/> [tune ...]
//
// Each tune is rendered on the reSID engine in sidquake.wasm and baked at the
// rate the app's "Best" setting would pick. Printed per tune: the rms difference
// from the uncompressed heights (0..111 scale) over every raster frame the C64
// shows, for keyframes sampled every step-th frame and quantized with k-means
// alone, and for the stream the bake ships; then the bake's own figure for each
// split it tried (a dash where the stream did not fit). The last split is the one
// only pattern reuse can make room for. Takes about 20 s a tune; run several at
// once for a batch.
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const R = new URL('..', import.meta.url).pathname;
const bake = await import(R + 'public/spectrometer-bake.js');
const { barHeightGrid } = await import(R + 'public/bake-dsp.js');
const { createBakeSession, bakeRows, analyzeRows, estimateBakeBytes, tweenColumn } = bake;
const { outputStore, kmeans, DEFAULTS } = bake._internals;
const RATE = 44100, HZ = 50.1245, NB = 40, MAX = 111, SECS = 480;
const M = await require(R + 'public/sidquake.js')({ wasmBinary: fs.readFileSync(R + 'public/sidquake.wasm'), print() {}, printErr() {} });
const cw = (n, r, a) => M.cwrap(n, r, a);
const A = {
    init: cw('audio_init', null, ['number']), load: cw('audio_load_sid', 'number', ['number', 'number']),
    sub: cw('audio_set_subtune', null, ['number']), gen: cw('audio_generate', 'number', ['number', 'number']),
};
for (const f of process.argv.slice(2)) {
    const bytes = fs.readFileSync(R + 'SID/' + f);
    A.init(RATE);
    const p = M._malloc(bytes.length); M.HEAPU8.set(bytes, p);
    A.load(p, bytes.length); M._free(p);
    A.sub(Math.max(0, ((bytes[0x10] << 8) | bytes[0x11]) - 1));
    const s = createBakeSession(RATE, { frameHz: HZ });
    const CH = 8192, buf = M._malloc(CH * 2);
    for (let done = 0, polled = 0; done < RATE * SECS;) {
        const g = A.gen(buf, CH); if (g <= 0) break;
        s.feed(Float32Array.from(new Int16Array(M.HEAPU8.buffer, buf, g), (v) => v / 32768));
        done += g;
        if (done - polled > RATE * 60) { polled = done; if (s.tryLoop()) break; }
    }
    M._free(buf);
    const rows = s.rows();
    const seconds = Math.min(480, analyzeRows(rows, { frameHz: HZ }).storedSeconds);
    const rates = [1, 2, 3].map((step) => estimateBakeBytes(seconds, { framesPerKeyframe: step, frameHz: HZ })).filter((r) => r.fits);
    const rate = rates.find((r) => r.segments === Math.max(...rates.map((x) => x.segments)));
    const step = rate.framesPerKeyframe;
    const t0 = performance.now();
    const b = await bakeRows(rows, { frameHz: HZ, framesPerKeyframe: step, outputMaxSeconds: 480, autoRate: true });
    const ms = performance.now() - t0;
    const shipped = b.framesPerKeyframe;
    const music = (b.looped ? b.numKeyframes : b.loopStart) * shipped;
    const nk = Math.floor(music / step), frames = (nk - 1) * step;
    const target = barHeightGrid(outputStore(rows, { ...DEFAULTS, frameHz: HZ }).out, MAX, frames + step);
    const rms = (keys, step) => {
        let e = 0;
        for (let t = 0; t < frames; t++) {
            const k = Math.floor(t / step), a = keys.subarray(k * NB, k * NB + NB);
            const col = t % step ? tweenColumn(a, keys.subarray(k * NB + NB, k * NB + 2 * NB), step, t % step) : a;
            for (let x = 0; x < NB; x++) e += (col[x] - target[t * NB + x]) ** 2;
        }
        return Math.sqrt(e / (frames * NB));
    };
    const plain = new Uint8Array(nk * NB), w = b.segmentWidth, sub = new Uint8Array(nk * w);
    for (let g = 0; g < b.segments; g++) {
        for (let k = 0; k < nk; k++) for (let x = 0; x < w; x++) sub[k * w + x] = target[k * step * NB + g * w + x];
        const q = await kmeans(sub, nk, w, 256, 30, DEFAULTS.seed + g * 0x9e37, null, (v) => Math.min(MAX, Math.round(v / 2) * 2));
        for (let k = 0; k < nk; k++) for (let x = 0; x < w; x++) plain[k * NB + g * w + x] = q.codebook[q.labels[k] * w + x];
    }
    const was = rms(plain, step), is = rms(b.reconstruct(), shipped);
    console.log(`${f.padEnd(36)} ${String(Math.round(seconds)).padStart(4)} s  ${(50 / shipped).toFixed(0)} Hz x${b.segments}  ` +
        `sampled ${was.toFixed(2)}  fitted ${is.toFixed(2)}  (${(100 * is / was - 100).toFixed(0)}%)  index ${b.indices.length} B  bake ${(ms / 1000).toFixed(1)} s  ` +
        b.tried.map((x) => `${(50 / x.framesPerKeyframe).toFixed(0)}x${x.segments}: ${x.rms ? x.rms.toFixed(2) : '-'}`).join('  '));
}
