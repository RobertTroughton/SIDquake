#!/usr/bin/env node
/**
 * test-memory-map.js - public/memory-map.js, the pass that finds what RAM a
 * tune uses before an export is laid out around it.
 *
 *   - It agrees with sid_analyze (sid_processor.cpp) on real tunes from SID/
 *     over the same number of play calls.
 *   - A multispeed tune is stepped for the same stretch of music as any other,
 *     so its call count scales with its rate.
 *   - Only the songs asked for are run, and the rate a player has to keep up
 *     with is the fastest of them.
 *   - Memory only init writes is kept apart from what play writes: the
 *     save/restore around the realtime method's extra play call needs the
 *     latter alone, unless the scan was cut short.
 *   - An init that never returns still reports what it wrote.
 *   - A play call that waits on the raster is given long enough to return.
 *   - The run ends at its cycle budget, or once no player could fit, and says so.
 *
 * Needs public/sidquake.wasm; no browser. Run with
 * `node scripts/test-memory-map.js`.
 */

const fs = require('fs');
const path = require('path');
const { psid, asm } = require('./lib/psid-asm.js');

const ROOT = path.join(__dirname, '..');

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
}

(async () => {
    const M = await require(path.join(ROOT, 'public/sidquake.js'))({
        wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')), print: () => {}, printErr: () => {} });
    const { mapMemory, MIN_PLAYER_BYTES } = await import('../public/memory-map.js');
    const has = (r, a) => r.modifiedAddresses.includes(a);

    console.log('agrees with sid_analyze');
    for (const name of ['Flex-Lundia', 'JCH-Crystalline', 'Phat_Frog_2SID', 'shogoon-cheezzytop-3SID',
        'robhubbard-thingonaspring', 'mrmouse-downhill']) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, 'SID', name + '.sid')));
        const p = M._malloc(bytes.length);
        M.HEAPU8.set(bytes, p);
        M._sid_load(p, bytes.length);
        M._free(p);
        M._sid_analyze(1500, 0);
        const songs = Math.max(1, M._sid_get_header_value(4));
        const list = (n, f) => Array.from({ length: n }, (_, i) => f(i));
        const want = {
            modified: list(M._sid_get_modified_count(), M._sid_get_modified_address),
            zp: list(M._sid_get_zp_count(), M._sid_get_zp_address),
            chips: list(M._sid_get_sid_chip_count(), M._sid_get_sid_chip_address),
            rates: list(songs, M._sid_get_song_calls_per_frame),
            code: M._sid_get_code_bytes(), data: M._sid_get_data_bytes(),
            writes: list(32, M._sid_get_sid_writes),
        };
        // sid_analyze counts play calls, mapMemory raster frames.
        const r = await mapMemory(M, bytes, { subtunes: list(songs, (i) => i), frames: 1500 / want.rates[0] });
        const got = {
            modified: r.modifiedAddresses, zp: r.zpAddresses, chips: r.sidChipAddresses,
            rates: Object.values(r.callsPerFrameBySong), code: r.codeBytes, data: r.dataBytes,
            writes: list(32, (i) => r.sidWrites.get(i) || 0),
        };
        const diff = Object.keys(want).filter((k) => JSON.stringify(want[k]) !== JSON.stringify(got[k]));
        check(diff.length === 0, name, diff.map((k) => `${k}: ${JSON.stringify(want[k]).slice(0, 80)} vs ${JSON.stringify(got[k]).slice(0, 80)}`).join('; '));
    }

    // Song 1 runs once a frame, song 2 four times off the CIA timer. play counts
    // its calls in $1100/$1101 and writes $2000 at call $0400 (1024).
    const twoRates = () => {
        const code = asm(0x1000, [
            0xc9, 0x01, 0xd0, 0x0a,
            0xa9, 4913 & 0xff, 0x8d, 0x04, 0xdc, 0xa9, 4913 >> 8, 0x8d, 0x05, 0xdc,
            0x60,
            'play:', 0xee, 0x00, 0x11, 0xd0, 0x0d, 0xee, 0x01, 0x11,
            0xad, 0x01, 0x11, 0xc9, 0x04, 0xd0, 0x03, 0x8d, 0x00, 0x20, 0x60,
        ]);
        const bytes = psid({ play: 0x100f, songs: 2, code });
        bytes[0x15] = 0x02;
        return bytes;
    };
    console.log('a 4x song is stepped four times as often');
    {
        const one = await mapMemory(M, twoRates(), { subtunes: [0], frames: 300 });
        const four = await mapMemory(M, twoRates(), { subtunes: [1], frames: 300 });
        check(!has(one, 0x2000), '300 frames at 1x end before call 1024');
        check(has(four, 0x2000), '300 frames at 4x reach it');
    }

    console.log('only the songs asked for count');
    {
        const one = await mapMemory(M, twoRates(), { subtunes: [0], frames: 10 });
        const both = await mapMemory(M, twoRates(), { subtunes: [0, 1], frames: 10 });
        check(one.requiredCallsPerFrame === 1 && one.callsPerFrameBySong[1] === undefined, 'song 1 alone needs 1 call a frame');
        check(both.requiredCallsPerFrame === 4 && both.numCallsPerFrame === 1,
            'both need the faster one\'s 4', `${both.requiredCallsPerFrame}, first song ${both.numCallsPerFrame}`);
    }

    console.log('memory only init writes needs no save and restore');
    {
        const code = asm(0x1000, [0x8d, 0x00, 0x20, 0x8d, 0x01, 0x20, 0x60, 0xee, 0x01, 0x20, 0x60]);
        const r = await mapMemory(M, psid({ play: 0x1007, code }), { subtunes: [0], frames: 10 });
        check(has(r, 0x2000) && has(r, 0x2001), 'both addresses are the tune\'s');
        check(!r.saveRestoreAddresses.includes(0x2000) && r.saveRestoreAddresses.includes(0x2001), 'only play\'s is saved and restored');
    }

    console.log('a scan cut short saves everything it saw');
    {
        const code = asm(0x1000, [0x8d, 0x00, 0x20, 0x60, 'hang:', 0x4c, '<hang', '>hang']);
        const r = await mapMemory(M, psid({ play: 0x1004, code }), { subtunes: [0], frames: 10 });
        check(r.playTimeouts === 1 && r.saveRestoreAddresses.includes(0x2000), 'init\'s write is included');
    }

    console.log('an init that never returns');
    {
        const code = asm(0x1000, [0x8d, 0x00, 0x30, 0x85, 0x40, 'hang:', 0x4c, '<hang', '>hang']);
        const r = await mapMemory(M, psid({ play: 0x1000, code }), { subtunes: [0], frames: 10 });
        check(r.initTimeouts === 1, 'is reported');
        check(has(r, 0x3000) && r.zpAddresses.includes(0x40), 'and what it wrote first is kept');
    }

    console.log('a play call that waits for a raster line');
    {
        // About 4,000 cycles of work, then a wait of up to a whole frame.
        const code = asm(0x1000, [
            0x60,
            0xa0, 0x03, 0xa2, 0x00, 0xca, 0xd0, 0xfd, 0x88, 0xd0, 0xf8,
            0xad, 0x11, 0xd0, 0x30, 0xfb,               // wait for line < 256
            0xad, 0x12, 0xd0, 0xc9, 0x20, 0xd0, 0xf9,   // then for line $20
            0xee, 0x00, 0x11, 0xd0, 0x03, 0x8d, 0x00, 0x20, 0x60,
        ]);
        const r = await mapMemory(M, psid({ play: 0x1001, code }), { subtunes: [0], frames: 300 });
        check(r.playTimeouts === 0 && has(r, 0x2000), 'returns every time, and call 256 is reached', `timeouts ${r.playTimeouts}`);
    }

    console.log('the cycle budget');
    {
        // About 15,000 cycles a call.
        const code = Uint8Array.from([0x60, 0xa0, 0x0c, 0xa2, 0x00, 0xca, 0xd0, 0xfd, 0x88, 0xd0, 0xf8, 0x60]);
        const bytes = psid({ play: 0x1001, songs: 256, code });
        const t0 = Date.now();
        const r = await mapMemory(M, bytes, { subtunes: Array.from({ length: 256 }, (_, i) => i), playCycleBudget: 200e6 });
        check(r.truncatedSongs === 256, 'a 256-song file runs out and says so', `${r.truncatedSongs}, ${Date.now() - t0} ms`);
        check(Object.keys(r.callsPerFrameBySong).length === 256, 'every song still got a share');
        const few = await mapMemory(M, twoRates(), { subtunes: [0, 1], frames: 300 });
        check(few.truncatedSongs === 0, 'an ordinary tune is not cut');
    }

    console.log('a tune that fills memory');
    {
        // init: store to every page from $0A00 to $FFFF.
        const code = asm(0x0900, [
            0xa9, 0x0a, 0x85, 0xfc, 0xa9, 0x00, 0x85, 0xfb, 0xa8, 0xa2, 0xf6,
            'loop:', 0x91, 0xfb, 0xc8, 0xd0, 0xfb, 0xe6, 0xfc, 0xca, 0xd0, 0xf6, 0x60,
            'play:', 0xee, 0x00, 0x11, 0x60,
        ]);
        const r = await mapMemory(M, psid({ load: 0x0900, init: 0x0900, play: 0x0900 + code.length - 4, code }), { subtunes: [0] });
        check(r.memoryFull === true, 'is reported as leaving no room');
        check(r.playCalls < 30000, 'and is not stepped to the end', `${r.playCalls} calls`);
        const ok = await mapMemory(M, twoRates(), { subtunes: [0], frames: 10 });
        check(ok.memoryFull === false, 'an ordinary tune leaves room');
        const prg = path.join(ROOT, 'public/prg');
        const smallest = Math.min(...fs.readdirSync(prg).filter((f) => /reloc\.json$/.test(f))
            .map((f) => { const t = JSON.parse(fs.readFileSync(path.join(prg, f), 'utf8')); return t.splitPoint ? t.splitPoint - t.base : t.size; }));
        check(MIN_PLAYER_BYTES <= smallest, 'the room it looks for is no more than the smallest player needs', `${MIN_PLAYER_BYTES} <= ${smallest}`);
    }

    console.log('cancelling');
    {
        const ac = new AbortController();
        const code = Uint8Array.from([0x60, 0xa0, 0x0c, 0xa2, 0x00, 0xca, 0xd0, 0xfd, 0x88, 0xd0, 0xf8, 0x60]);
        setTimeout(() => ac.abort(), 20);
        const e = await mapMemory(M, psid({ play: 0x1001, code }), { subtunes: [0], signal: ac.signal }).catch((x) => x);
        check(e && e.name === 'AbortError', 'stops the run part way');
    }

    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
