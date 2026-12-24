#!/usr/bin/env node
/**
 * test-song-end.js - how the tune analysis decides a song ENDED.
 *
 * analyzeRows (public/spectrometer-bake.js) reports one of three answers for a
 * tune: it repeats, it fades out, or nothing was resolved. The third one is the
 * one that matters here. A tune still playing where the analysis has to stop -
 * out of scan window, or out of RAM for the stored bar stream - is NOT a
 * fade-out: reporting it as one puts a made-up length on the C64 clock and
 * offers to loop the song back to a point it never reaches.
 *
 * Pure JS over synthetic bar rows: no WASM, no browser, no SID.
 * Run with `node scripts/test-song-end.js`.
 */

const NUM_BARS = 40;
const FRAME_HZ = 50;
const FPK = 2;                 // -> 25 Hz keyframes, the export default

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

// Deterministic pseudo-random walk, so "music" is loud everywhere but never
// repeats - a loop detected in the test data would make the case meaningless.
function makeRng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

// `seconds` of playing, then `silentSeconds` of nothing.
function makeRows(seconds, silentSeconds = 0, seed = 1) {
    const rng = makeRng(seed);
    const rows = [];
    for (let f = 0; f < Math.round(seconds * FRAME_HZ); f++) {
        const row = new Float32Array(NUM_BARS);
        for (let b = 0; b < NUM_BARS; b++) row[b] = 0.3 + 0.7 * rng();
        rows.push(row);
    }
    for (let f = 0; f < Math.round(silentSeconds * FRAME_HZ); f++) {
        rows.push(new Float32Array(NUM_BARS));
    }
    return rows;
}

// `cycles` repeats of one `seconds`-long pattern: a tune that really loops.
function makeLoopingRows(seconds, cycles, seed = 7) {
    const one = makeRows(seconds, 0, seed);
    const rows = [];
    for (let c = 0; c < cycles; c++) for (const r of one) rows.push(r);
    return rows;
}

function analyse(bake, rows, outputMaxSeconds, extra = {}) {
    return bake.analyzeRows(rows, {
        numBars: NUM_BARS, maxHeight: 111, frameHz: FRAME_HZ, framesPerKeyframe: FPK,
        minLoopSeconds: 2, outputMaxSeconds,
        analyzedSeconds: rows.length / FRAME_HZ,
        ...extra,
    });
}

(async () => {
    const bake = await import('../public/spectrometer-bake.js');

    // --- a tune that really stops ------------------------------------------
    const faded = analyse(bake, makeRows(60, 30), 600);
    check(faded.fadedOut && !faded.truncated && !faded.looped,
        'music that stops well inside the window is a fade-out',
        JSON.stringify({ faded: faded.fadedOut, cut: faded.truncated, looped: faded.looped }));
    const endedAt = faded.loopStart / faded.keyframeHz;
    check(Math.abs(endedAt - 60) < 1, 'and it ends where the music does', `${endedAt.toFixed(1)}s`);

    // --- a tune still playing where the stream runs out --------------------
    const cut = analyse(bake, makeRows(200), 120);
    check(cut.truncated && !cut.fadedOut && !cut.looped,
        'music still playing at the stored-length cap is a cut, not a fade',
        JSON.stringify({ faded: cut.fadedOut, cut: cut.truncated, looped: cut.looped }));
    const cutAt = cut.loopStart / cut.keyframeHz;
    check(Math.abs(cutAt - 120) < 1, 'and the cut lands on the cap', `${cutAt.toFixed(1)}s`);

    // Same tune, same cap, but the render itself ran out first: still a cut.
    const cutAtWindow = analyse(bake, makeRows(90), 600, { hitCap: true });
    check(cutAtWindow.truncated && !cutAtWindow.fadedOut && cutAtWindow.cappedAtMaxSeconds,
        'and so is music still playing where the scan window ends',
        JSON.stringify({ faded: cutAtWindow.fadedOut, cut: cutAtWindow.truncated }));

    // --- measuring is not the same as storing --------------------------------
    // Same tune, same stored-length cap. Pricing a stream cuts it; measuring the
    // song follows it to the end, or a 15-minute ambient piece "ends" at 8:00.
    const measured = analyse(bake, makeRows(300, 20), 120, { measureOnly: true });
    check(measured.fadedOut && !measured.truncated,
        'a measurement follows the music past the stored-length cap',
        JSON.stringify({ faded: measured.fadedOut, cut: measured.truncated }));
    const realEnd = measured.loopStart / measured.keyframeHz;
    check(Math.abs(realEnd - 300) < 1, 'and reports where the music really ends', `${realEnd.toFixed(1)}s`);

    // The C64 RAM budget is the same kind of cap and must not reach a
    // measurement either: 40 bars leave 18,432 index bytes, ~12 minutes at 25 Hz.
    const longer = analyse(bake, makeRows(800, 20), 0, { measureOnly: true });
    check(longer.fadedOut && !longer.truncated
        && Math.abs(longer.loopStart / longer.keyframeHz - 800) < 1,
        'and past the RAM budget the C64 side would impose',
        `${(longer.loopStart / longer.keyframeHz).toFixed(1)}s`);

    // --- a tune that repeats ------------------------------------------------
    const looped = analyse(bake, makeLoopingRows(20, 4), 600);
    check(looped.looped && !looped.truncated && !looped.fadedOut,
        'a repeating tune is neither of those',
        JSON.stringify({ faded: looped.fadedOut, cut: looped.truncated, looped: looped.looped }));

    // --- a loop that is not a whole number of keyframes ---------------------
    // The C64 wraps the stored cycle after (keyframes - 1) * fpk frames plus the
    // last keyframe's own length. Unless that adds up to the detected period
    // exactly, every pass of the loop moves the bars against the music.
    for (const P of [101, 250, 251]) {
        for (const fpk of [2, 3]) {
            const r = analyse(bake, makeLoopingRows(P / FRAME_HZ, 6, P), 600, { framesPerKeyframe: fpk });
            const last = r.lastKeyframeFrames;
            const cycle = (r.numKeyframes - 1 - r.loopStart) * fpk + last;
            check(r.looped && r.loopFrames === P && last >= 1 && last <= fpk && cycle === P,
                `a ${P}-frame loop at ${fpk} frames per keyframe wraps after exactly ${P} frames`,
                JSON.stringify({ found: r.loopFrames, keyframes: r.numKeyframes, loopStart: r.loopStart, last, cycle }));
        }
    }

    // --- the silence after a tune is not part of its level ------------------
    // Bars are scaled to how loud each band gets over the tune. A long silent
    // tail must not count towards that, or the music towers over it and every
    // bar stands at full height.
    const { createFineStore, computeFineBands, analysisSources } = bake._internals;
    const bars = async (silentSeconds, fine) => {
        const rows = bake._internals.asRowStore(makeRows(20, silentSeconds), NUM_BARS);
        if (fine) {
            const bands = computeFineBands(44100), rng = makeRng(3);
            const spectra = analysisSources(44100).map(() => new Uint8Array(2048));
            rows.fine = createFineStore(bands);
            for (let f = 0; f < rows.count; f++) {
                for (const s of spectra) for (let i = 0; i < s.length; i += 16) s.fill(f < 20 * FRAME_HZ ? 60 + 190 * rng() : 0, i, i + 16);
                rows.fine.push(spectra);
            }
        }
        const r = await bake.bakeRows(rows, { frameHz: FRAME_HZ, framesPerKeyframe: FPK });
        const n = r.loopStart * NUM_BARS;
        return { mean: r.reconstruct().subarray(0, n).reduce((x, v) => x + v, 0) / n, r };
    };
    for (const fine of [false, true]) {
        const [short, long] = await Promise.all([bars(1, fine), bars(300, fine)]);
        check(short.r.fadedOut && long.r.fadedOut && short.r.rangeFitted === fine && Math.abs(long.mean - short.mean) < 1
            && long.r.fMin === short.r.fMin && long.r.fMax === short.r.fMax,
            `${fine ? 'fitted' : 'fixed'} bars are as high however long the silence after them`,
            `mean height ${short.mean.toFixed(1)} after 1 s, ${long.mean.toFixed(1)} after 300 s`);
    }

    // --- an option passed as undefined is an option left out ---------------
    // The bake core forwards its caller's options field by field, so a caller
    // that leaves maxHeight out hands analyzeRows maxHeight: undefined - which
    // must not beat the default and quantise every bar to NaN.
    const plain = analyse(bake, makeLoopingRows(20, 4), 600);
    const holey = analyse(bake, makeLoopingRows(20, 4), 600, { maxHeight: undefined, numBars: undefined });
    check(holey.looped === plain.looped && holey.numKeyframes === plain.numKeyframes,
        'undefined options fall back to the defaults',
        JSON.stringify({ looped: holey.looped, keyframes: holey.numKeyframes }));

    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
