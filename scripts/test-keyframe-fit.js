#!/usr/bin/env node
/**
 * test-keyframe-fit.js - how the bake turns 50 Hz bars into stored keyframes:
 * the least-squares fit (public/keyframe-fit.js), the drawn heights it fits to
 * (barHeightGrid in public/bake-dsp.js), and the loop the stream is cut at.
 *
 * Pure JS: no WASM, no browser, no SID. Run with
 * `node scripts/test-keyframe-fit.js`.
 */

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

function mulberry32(a) {
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const NB = 40, MAX = 111, HZ = 50.1245;

// Plucked notes over the bars, a new one every few frames, repeating every
// `period` frames if given: attacks that fall between keyframes, then decays.
function music(frames, seed, period = 0) {
    const rng = mulberry32(seed);
    const n = period || frames;
    const one = Array.from({ length: n }, () => new Float64Array(NB));
    for (let t = 0; t < n - 12; t += 3 + Math.floor(rng() * 5)) {
        const bar = Math.floor(rng() * NB), level = 0.3 + 0.6 * rng(), decay = 0.8 + 0.15 * rng();
        for (let k = t, v = level; k < n && v > 0.02; k++, v *= decay)
            for (let d = -1; d <= 1; d++)
                if (bar + d >= 0 && bar + d < NB) one[k][bar + d] = Math.max(one[k][bar + d], v * (d ? 0.5 : 1));
    }
    return Array.from({ length: frames }, (_, t) => one[t % n]);
}

(async () => {
    const bake = await import('../public/spectrometer-bake.js');
    const { fitKeyframes, streamFrames } = await import('../public/keyframe-fit.js');
    const { barHeightGrid, BAR_SPILL } = await import('../public/bake-dsp.js');
    const { asRowStore, whitenQuantize } = bake._internals;

    // What the C64 shows for a stream, one column per raster frame.
    const played = (keys, s) => {
        const out = new Uint8Array(s.frames * NB);
        for (let t = 0; t < s.frames; t++) {
            const k = Math.floor(t / s.step), next = k + 1 < s.nk ? k + 1 : s.loopStart;
            out.set(bake.tweenColumn(keys.subarray(k * NB, k * NB + NB),
                keys.subarray(next * NB, next * NB + NB), s.step, t % s.step), t * NB);
        }
        return out;
    };
    const rms = (a, b, n) => { let e = 0; for (let i = 0; i < n * NB; i++) e += (a[i] - b[i]) ** 2; return Math.sqrt(e / (n * NB)); };

    console.log('fitted keyframes');
    for (const step of [2, 3]) {
        const rows = asRowStore(music(1200, 5), NB);
        const target = barHeightGrid(rows, MAX, 1200);
        const s = streamFrames(1200 / step, step, 0, step);
        const sampled = new Uint8Array(s.nk * NB);
        for (let k = 0; k < s.nk; k++) sampled.set(target.subarray(k * step * NB, k * step * NB + NB), k * NB);
        const fitted = fitKeyframes(target, NB, s, MAX);
        const a = rms(target, played(sampled, s), 1200), b = rms(target, played(fitted, s), 1200);
        check(b < 0.9 * a, `${step} frames a keyframe: nearer the 50 Hz bars than every ${step}th frame`,
            `rms ${a.toFixed(2)} -> ${b.toFixed(2)}`);
        const silent = fitKeyframes(new Uint8Array(1200 * NB), NB, s, MAX);
        check(silent.every((v) => v === 0), `${step} frames a keyframe: silence stays at zero`);
    }

    console.log('the wrap');
    {
        // Keyframe 0 is only ever at 0 on its own frame, but the last keyframe
        // walks toward the loop keyframe, so the fit has to weigh that too.
        const step = 3, s = streamFrames(40, step, 10, 2);
        check(s.frames === 39 * 3 + 2, 'the last keyframe lasts what is left of the period', `${s.frames} frames`);
        const target = barHeightGrid(asRowStore(music(s.frames, 9), NB), MAX, s.frames);
        const joined = fitKeyframes(target, NB, s, MAX);
        const unaware = fitKeyframes(target, NB, { ...s, loopStart: 39 }, MAX);
        check(rms(target, played(joined, s), s.frames) <= rms(target, played(unaware, s), s.frames),
            'fitting across the wrap is no worse than ignoring it');
    }

    console.log('bakes');
    for (const step of [1, 2, 3]) {
        const store = asRowStore(music(4500, 21), NB);
        const r = await bake.bakeRows(store, { frameHz: HZ, framesPerKeyframe: step });
        const end = r.looped ? r.numKeyframes : r.loopStart;
        const frames = end * step;
        const target = barHeightGrid(store, MAX, frames);
        const s = { nk: r.numKeyframes, step, loopStart: r.loopStart, frames };
        // The same stream quantized the plain way: every step-th frame, k-means alone.
        const plain = new Uint8Array(r.numKeyframes * NB);
        const w = r.segmentWidth, sub = new Uint8Array(end * w);
        for (let g = 0; g < r.segments; g++) {
            for (let k = 0; k < end; k++) for (let b = 0; b < w; b++) sub[k * w + b] = target[k * step * NB + g * w + b];
            const q = await bake._internals.kmeans(sub, end, w, 256, 30, 1 + g, null, (v) => Math.min(MAX, Math.round(v / 2) * 2));
            for (let k = 0; k < end; k++) for (let b = 0; b < w; b++) plain[k * NB + g * w + b] = q.codebook[q.labels[k] * w + b];
        }
        const a = rms(target, played(plain, s), frames), b = rms(target, played(r.reconstruct(), s), frames);
        check(step === 1 ? b < 1.02 * a : b < 0.97 * a, `${step} frame(s) a keyframe: the joint fit beats sampling then k-means`,
            `rms ${a.toFixed(2)} -> ${b.toFixed(2)}, ${r.segments} segments`);
        check(r.codebook.every((v) => v <= MAX), `${step} frame(s) a keyframe: no height above the maximum`);
        const tail = r.reconstruct().subarray((end + 1) * NB);
        check(tail.every((v) => v === 0), `${step} frame(s) a keyframe: the bars are gone after the music ends`,
            `max ${tail.reduce((m, v) => Math.max(m, v), 0)}`);
    }

    console.log('loop decisions');
    {
        // The fixed grid loops; the fine grid the stored bars come from is noise,
        // so a detection that reads the stored bars finds nothing.
        const period = 301, frames = 1500;
        const store = asRowStore(music(frames, 33, period), NB);
        const rng = mulberry32(77), count = 40;
        const f0 = Float64Array.from({ length: count }, (_, b) => 40 * 2 ** (b / 6));
        const data = Uint8Array.from({ length: frames * count * 2 }, () => Math.floor(rng() * 200));
        store.fine = { bands: { count, f0, f1: f0.map((f) => f * 2 ** (1 / 6)) }, count: frames, data,
            hist: new Int32Array(count * 1024).fill(1) };
        for (const step of [1, 2, 3]) {
            const seen = bake.analyzeRows(store, { frameHz: HZ, framesPerKeyframe: step });
            const r = await bake.bakeRows(store, { frameHz: HZ, framesPerKeyframe: step });
            check(seen.looped && r.looped && r.numKeyframes === seen.numKeyframes,
                `${step} frame(s) a keyframe: the bake cuts the loop the analysis reported`,
                `${seen.numKeyframes} and ${r.numKeyframes} keyframes`);
        }
    }

    console.log('drawn heights');
    {
        const flat = new Array(300).fill(0).map((_, t) => Float64Array.from({ length: NB }, () => 0.5 + 0.3 * Math.sin(t / 9)));
        flat.forEach((row, t) => { if (t % 2) row[20] = 0; });
        const store = asRowStore(flat, NB);
        const bars = barHeightGrid(store, MAX, 300);
        check(bars.every((v) => v <= MAX), 'stay inside the display');
        const quiet = barHeightGrid(asRowStore(new Array(50).fill(new Float64Array(NB)), NB), MAX, 50);
        check(quiet.every((v) => v === 0), 'silence draws nothing');
        const one = new Array(50).fill(0).map(() => { const r = new Float64Array(NB); r[20] = 0.4; return r; });
        const lone = barHeightGrid(asRowStore(one, NB), MAX, 50).subarray(0, NB);
        check(lone[20] > 0 && Math.abs(lone[21] / lone[20] - BAR_SPILL[0]) < 0.06 && lone[19] === lone[21],
            'a lone bar spills onto its neighbours by BAR_SPILL', `${lone[19]} ${lone[20]} ${lone[21]}`);
    }

    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
