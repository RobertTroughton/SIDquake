#!/usr/bin/env node
/**
 * test-phrase-pack.js - storing a baked stream's repeated passages once
 * (public/phrase-pack.js), and the bake using the room that makes for more
 * detail (bakeFromStore in public/spectrometer-bake.js).
 *
 * test-baked-decoder.js plays packed streams on the assembled player; this is
 * the encoder's side. Pure JS. Run with `node scripts/test-phrase-pack.js`.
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

(async () => {
    const { cutPhrases, packSegments, packedSize } = await import('../public/phrase-pack.js');
    const bake = await import('../public/spectrometer-bake.js');
    const { asRowStore } = bake._internals;

    // Read packed bytes the way the player does.
    const unpack = (bytes, S, s, count, table) => {
        let at = bytes[table * S + s] | (bytes[(table + 1) * S + s] << 8), left = 0, from = 0;
        const out = new Uint8Array(count);
        for (let k = 0; k < count; k++) {
            if (!left) { left = bytes[at]; from = bytes[at + 1] | (bytes[at + 2] << 8); at += 3; }
            out[k] = bytes[from++]; left--;
        }
        return out;
    };
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

    console.log('phrases');
    const rng = mulberry32(3);
    const passage = Uint8Array.from({ length: 400 }, () => Math.floor(rng() * 256));
    const song = new Uint8Array(1400);
    for (let k = 0; k < song.length; k++) song[k] = k >= 900 && k < 1000 ? 255 - passage[k % 400] : passage[k % 400];
    const other = Uint8Array.from({ length: 1400 }, () => Math.floor(rng() * 256));
    {
        const parts = [cutPhrases(song, 1400, 777), cutPhrases(other, 1400, 777)];
        const bytes = packSegments(parts);
        check(bytes.length === packedSize(parts[0]) + packedSize(parts[1]), 'packedSize is what packSegments writes');
        check(same(unpack(bytes, 2, 0, 1400, 0), song) && same(unpack(bytes, 2, 1, 1400, 0), other),
            'exact repeats play back as given');
        check(same(unpack(bytes, 2, 0, 623, 2), song.subarray(777)) && same(unpack(bytes, 2, 1, 623, 2), other.subarray(777)),
            'the loop table starts at the loop keyframe');
        check(packedSize(parts[0]) < 600, 'a repeated passage is stored once', `${packedSize(parts[0])} B of 1400`);
        check(packedSize(parts[1]) < 1400 + 40, 'a stream with no repeats grows by its phrase list alone', `${packedSize(parts[1])} B of 1400`);
    }
    {
        // Every 10th keyframe of the repeats differs, at a cost of half a byte.
        const near = Uint8Array.from(song, (v, k) => (k >= 400 && k % 10 === 0 ? v ^ 1 : v));
        const exact = cutPhrases(near, 1400, 0), lossy = cutPhrases(near, 1400, 0, () => 0.5);
        check(packedSize(lossy) < packedSize(exact), 'near repeats are reused when the loss is worth the bytes',
            `${packedSize(exact)} -> ${packedSize(lossy)} B`);
        check(same(unpack(packSegments([lossy]), 1, 0, 1400, 0), lossy.labels), 'labels are what is really shown');
        check(same(cutPhrases(near, 1400, 0, () => Infinity).labels, near), 'an entry that may not change does not');
    }

    console.log('bakes');
    // A tune too long for 25 Hz at five slices, made of one passage over and over
    // with a lead on top that never repeats, so there is no loop to cut it at.
    const lengths = 7000;
    const tune = (repeats) => {
        const r = mulberry32(8), rows = Array.from({ length: lengths }, () => new Float64Array(NB));
        const notes = [];
        for (let t = 0; t < lengths; t += 5) {
            const past = repeats && t >= 900 ? notes[(t % 900) / 5] : null;
            const n = past || { bar: 4 + Math.floor(r() * 32), level: 0.3 + 0.6 * r(), decay: 0.8 + 0.15 * r() };
            notes.push(n);
            for (let k = t, v = n.level; k < lengths && v > 0.02; k++, v *= n.decay) rows[k][n.bar] = Math.max(rows[k][n.bar], v);
        }
        for (let t = 0; t < lengths; t++) rows[t][39] = 0.2 + 0.6 * r();
        return asRowStore(rows, NB);
    };
    const opts = { frameHz: HZ, framesPerKeyframe: 3, budgetBytes: 256 * NB + 5 * 2600 };
    const [auto, fixed, tight] = await Promise.all([
        bake.bakeRows(tune(true), { ...opts, autoRate: true }),
        bake.bakeRows(tune(true), opts),
        bake.bakeRows(tune(true), { ...opts, autoRate: true, freeBytes: 256 * NB + 4000 }),
    ]);
    check(auto.framesPerKeyframe === 2 && auto.segments === 5, 'a repetitive tune gets 25 Hz at five slices',
        auto.tried.map((x) => `${x.framesPerKeyframe}x${x.segments}: ${x.rms && x.rms.toFixed(2)}`).join('  '));
    check(auto.rms < fixed.rms, 'and its bars are nearer the tune', `rms ${fixed.rms.toFixed(2)} -> ${auto.rms.toFixed(2)}`);
    check(auto.totalBytes <= opts.budgetBytes, 'inside the budget', `${auto.totalBytes} of ${opts.budgetBytes} B`);
    check(fixed.framesPerKeyframe === 3, 'a rate the user fixed is kept');
    check(tight.totalBytes <= 256 * NB + 4000, 'less free RAM is packed to', `${tight.totalBytes} of ${256 * NB + 4000} B`);

    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})();
