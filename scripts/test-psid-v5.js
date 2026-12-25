#!/usr/bin/env node
/**
 * test-psid-v5.js - SID file format v5: up to 15 SID chips, the shared text
 * area, embedded song lengths and the FM OPL flag.
 *
 * The rules are the ones in HVSC's DOCUMENTS/SID_file_format.txt. The header is
 * read by the analyser and the reSID engine (wasm/c64_env.h), by libsidplayfp's
 * PSID.cpp, by public/psid.js and by public/sid-playback.js; the tunes here are
 * built from a few bytes of 6502 and every reader is held to the same answer.
 *
 * Needs public/sidquake.wasm and public/sidplayfp.wasm; no browser.
 * Run with `node scripts/test-psid-v5.js`.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { psid } = require('./lib/psid-asm.js');

const ROOT = path.join(__dirname, '..');
const RATE = 44100;
const FLAG_8580 = 0x20, FLAG_SONG_LENGTHS = 0x400, FLAG_FM = 0x800;

let failures = 0;
function check(ok, what, detail) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail && !ok ? '  ' + detail : ''}`);
    if (!ok) failures++;
}
const hex = (list) => list.map((a) => a.toString(16)).join(' ');

function v5(code, { flags = 0, count = 0, config = 0, start = 0, songs = 1, tail = [], text = null } = {}) {
    const bytes = psid({ code: Uint8Array.from([...code, ...tail]), songs });
    bytes[5] = 5;
    bytes[0x76] = flags >> 8; bytes[0x77] = flags & 0xff;
    bytes[0x7a] = (config << 4) | count;
    bytes[0x7b] = start;
    if (text) bytes.set(Buffer.from(text, 'latin1'), 0x16);
    return bytes;
}

// init: JMP past play; gate a sawtooth on each chip in `chips`, at full volume.
// play ($1003): RTS.
function tone(chips) {
    const poke = (addr, v) => [0xa9, v, 0x8d, addr & 0xff, addr >> 8];
    const init = chips.flatMap((base) => [
        ...poke(base + 0x18, 0x0f), ...poke(base + 0x01, 0x1c), ...poke(base + 0x05, 0x00),
        ...poke(base + 0x06, 0xf0), ...poke(base + 0x04, 0x21)]);
    return [0x4c, 0x04, 0x10, 0x60, ...init, 0x60];
}

async function engine(name) {
    const M = await require(path.join(ROOT, `public/${name}.js`))({
        wasmBinary: fs.readFileSync(path.join(ROOT, `public/${name}.wasm`)), print() {}, printErr() {},
    });
    const withBytes = (fn, bytes) => {
        const p = M._malloc(bytes.length);
        M.HEAPU8.set(bytes, p);
        try { return fn(p, bytes.length); } finally { M._free(p); }
    };
    const text = (p) => { let s = ''; for (; M.HEAPU8[p]; p++) s += String.fromCharCode(M.HEAPU8[p]); return s; };
    return {
        M, withBytes, text,
        load(bytes) {
            M._audio_init(RATE);
            const r = withBytes(M._audio_load_sid, bytes);
            if (r === 0) M._audio_set_subtune(0);
            return r;
        },
        strings: () => [M._audio_get_title(), M._audio_get_author(), M._audio_get_copyright()].map(text),
        // RMS about the mean, and the peak, of `seconds` of audio.
        level(seconds = 0.2) {
            const total = Math.round(seconds * RATE), CH = 4096, buf = M._malloc(CH * 2), out = [];
            while (out.length < total) {
                const got = M._audio_generate(buf, Math.min(CH, total - out.length));
                if (got <= 0) break;
                out.push(...new Int16Array(M.HEAPU8.buffer, buf, got));
            }
            M._free(buf);
            const x = out.slice(out.length >> 1), mean = x.reduce((a, b) => a + b, 0) / x.length;
            return { rms: Math.sqrt(x.reduce((a, b) => a + (b - mean) ** 2, 0) / x.length), samples: out.length };
        },
    };
}

// sid-playback.js is a classic browser script; only its header reader is used.
function playbackHeader(bytes) {
    const window = {};
    const src = fs.readFileSync(path.join(ROOT, 'public/sid-playback.js'), 'utf8');
    const SIDPlayback = vm.runInNewContext(`${src}\n;SIDPlayback`, { window, document: {}, navigator: {}, console, setTimeout });
    const p = Object.create(SIDPlayback.prototype);
    p._parseSIDHeader(bytes);
    return p;
}

// SID #2 onwards for each address configuration, from the spec's tables.
const run = (from, step, n) => Array.from({ length: n }, (_, i) => from + i * step);
const LAYOUTS = [
    { config: 0, count: 15, want: run(0xd420, 0x20, 14) },
    { config: 1, count: 15, want: run(0xd440, 0x40, 14).map((a) => (a > 0xd7e0 ? a + 0x600 : a)) },
    { config: 2, count: 12, want: [...run(0xd480, 0x80, 7), ...run(0xde00, 0x80, 4)] },
    { config: 3, count: 6, want: [0xd500, 0xd600, 0xd700, 0xde00, 0xdf00] },
    { config: 4, count: 15, want: [0xd420, 0xd480, 0xd4a0, 0xd500, 0xd520, 0xd580, 0xd5a0, 0xd600, 0xd620, 0xd680, 0xd6a0, 0xd700, 0xd720, 0xd780] },
    { config: 5, count: 12, want: [0xd420, 0xd500, 0xd520, 0xd600, 0xd620, 0xd700, 0xd720, 0xde00, 0xde20, 0xdf00, 0xdf20] },
    { config: 6, count: 4, want: [0xd500, 0xde00, 0xdf00] },
    { config: 3, count: 3, start: 0xe0, want: [0xde00, 0xdf00] },
    { config: 0, count: 4, start: 0x60, want: [0xd600, 0xd620, 0xd640] },
    { config: 0, count: 3, start: 0x61, want: [0xd420, 0xd440] },     // an invalid start is the standard one
];

const INVALID = [
    ['more chips than the configuration has addresses for', { config: 6, count: 5 }],
    ['more chips than fit after the start address', { config: 3, count: 4, start: 0xe0 }],
    ['a reserved address configuration', { config: 7, count: 2 }],
    ['a SID in the FM chip\'s $DF00 page', { config: 3, count: 6, flags: FLAG_FM }],
    ['a song length table longer than the data', { flags: FLAG_SONG_LENGTHS, songs: 200 }],
];

async function main() {
    const { parseSidHeader, readSidStrings } = await import('../public/psid.js');
    const quick = await engine('sidquake');
    const fp = await engine('sidplayfp');
    const engines = [['reSID', quick], ['sidplayfp', fp]];
    const analyse = (bytes) => quick.withBytes(quick.M._sid_load, bytes);
    quick.M._sid_init();

    console.log('chip addresses');
    for (const { config, count, start = 0, want } of LAYOUTS) {
        const label = `configuration ${config}, ${count} chips${start ? `, start $${start.toString(16)}` : ''}`;
        const bytes = v5([0x60, 0, 0, 0x60], { config, count, start });
        const h = parseSidHeader(bytes);
        const js = h && h.extraSidAddresses ? h.extraSidAddresses : [];
        check(hex(js) === hex(want), `${label}: psid.js`, `got ${hex(js)}, want ${hex(want)}`);
        const loaded = analyse(bytes);
        const cc = [];
        if (loaded === 0) {
            quick.M._sid_analyze(2, 0);
            for (let i = 1; i < quick.M._sid_get_sid_chip_count(); i++) cc.push(quick.M._sid_get_sid_chip_address(i));
        }
        check(hex(cc) === hex(want), `${label}: analyser`, `load ${loaded}, got ${hex(cc)}`);
        for (const [name, e] of engines) {
            const r = e.load(bytes);
            check(r === 0 && e.M._audio_get_sid_count() === count, `${label}: ${name}`, `load ${r}, ${e.M._audio_get_sid_count()} chips`);
        }
    }

    console.log('invalid headers are refused by every reader');
    for (const [what, options] of INVALID) {
        const bytes = v5([0x60, 0, 0, 0x60], options);
        const got = [parseSidHeader(bytes) === null, analyse(bytes) < 0, quick.load(bytes) < 0, fp.load(bytes) < 0];
        check(got.every(Boolean), what, `psid.js, analyser, reSID, sidplayfp: ${got}`);
    }

    console.log('the last chip is heard');
    for (const { config, count, start = 0, want } of LAYOUTS) {
        const options = { config, count, start };
        for (const [name, e] of engines) {
            e.load(v5(tone([want[want.length - 1]]), options));
            const loud = e.level().rms;
            e.load(v5(tone([]), options));
            const silent = e.level().rms;
            check(loud > 200 && loud > 5 * silent, `configuration ${config}, chip ${count}: ${name}`, `rms ${loud.toFixed(0)}, silent ${silent.toFixed(0)}`);
        }
    }

    console.log('fifteen chips in unison saturate rather than abort');
    for (const [name, e] of engines) {
        const all = [0xd400, ...LAYOUTS[0].want];
        const bytes = v5(tone(all), { config: 0, count: 15, flags: FLAG_8580 });
        let got = null;
        try { e.load(bytes); got = e.level(); } catch (err) { got = String(err.message || err); }
        check(got && got.samples === Math.round(0.2 * RATE), name, JSON.stringify(got));
    }

    console.log('v3/v4 fields mean something else in v5');
    {
        // Bits 6-7 are the panning layout: 01 would read as a 6581 second chip.
        const h = parseSidHeader(v5([0x60, 0, 0, 0x60], { count: 3, flags: FLAG_8580 | 0x40 }));
        check(h && h.models.join() === '2,2,2', 'every chip has the first one\'s model', h && h.models.join());
        const single = v5([0x60, 0, 0, 0x60], { start: 0x42 });
        const s = parseSidHeader(single);
        check(s && s.extraSidAddresses && s.extraSidAddresses.length === 0, 'a start address alone adds no chip');
        for (const [name, e] of engines) check(e.load(single) === 0 && e.M._audio_get_sid_count() === 1, `...in ${name} either`);
    }

    console.log('embedded song lengths are not part of the tune');
    {
        const code = [0x60, 0xea, 0xea, 0x60];
        const tail = [0x02, 0x34, 0x05, 0x00, 0x01, 0x16, 0x08, 0x10];
        const bytes = v5(code, { songs: 2, tail, flags: FLAG_SONG_LENGTHS });
        const h = parseSidHeader(bytes);
        check(h && h.musicEnd - h.musicStart === code.length, 'psid.js', h && `${h.musicStart}-${h.musicEnd}`);
        check(analyse(bytes) === 0 && quick.M._sid_get_header_value(7) === code.length, 'analyser', `${quick.M._sid_get_header_value(7)} bytes`);
        quick.load(bytes);
        check(quick.M._audio_peek(0x1003) === 0x60 && quick.M._audio_peek(0x1004) === 0, 'reSID leaves the memory after the tune alone');
        check(playbackHeader(bytes).getDataSize() === code.length, 'sid-playback.js', `${playbackHeader(bytes).getDataSize()} bytes`);

        // Data ending at $FFFF: counting the table would run past 64K.
        const top = v5(code, { songs: 2, tail, flags: FLAG_SONG_LENGTHS });
        for (const o of [8, 10]) { top[o] = 0xff; top[o + 1] = 0xfc; }
        top[12] = 0xff; top[13] = 0xff;
        for (const [name, e] of engines) check(e.load(top) === 0, `a tune ending at $FFFF loads in ${name}`);
    }

    console.log('text fields');
    {
        const long = 'A title that is longer than thirty-two characters';
        const cases = [
            ['a long title', `${long}\0Søren\x002026 Someone\0`, [long, 'Søren', '2026 Someone']],
            ['padding between fields', 'Title\0\0\0Author\0\0Released\0', ['Title', 'Author', 'Released']],
            ['32-character fixed fields fall back', 'T'.repeat(32) + 'Author'.padEnd(32, '\0') + 'Released'.padEnd(32, '\0'), ['T'.repeat(32), 'Author', 'Released']],
            ['a 32-character author in fixed fields', 'Title'.padEnd(32, '\0') + 'A'.repeat(32) + 'Released'.padEnd(32, '\0'), ['Title', 'A'.repeat(32), 'Released']],
        ];
        for (const [what, text, want] of cases) {
            const bytes = v5([0x60, 0, 0, 0x60], { text });
            check(readSidStrings && readSidStrings(bytes).join('|') === want.join('|'), `${what}: psid.js`, readSidStrings && readSidStrings(bytes).join('|'));
            for (const [name, e] of engines) {
                e.load(bytes);
                check(e.strings().join('|') === want.join('|'), `${what}: ${name}`, e.strings().join('|'));
            }
            analyse(bytes);
            const a = [0, 1, 2].map((i) => quick.text(quick.M._sid_get_header_string(i)));
            check(a.join('|') === want.join('|'), `${what}: analyser`, a.join('|'));
        }

        // Editing one field in the Studio keeps the others.
        analyse(v5([0x60, 0, 0, 0x60], { count: 4, text: cases[0][1] }));
        quick.withBytes((p) => quick.M._sid_set_header_string(1, p), Buffer.from('New Author\0', 'latin1'));
        const size = quick.M._malloc(4);
        const p = quick.M._sid_create_modified(size);
        const saved = quick.M.HEAPU8.slice(p, p + quick.M.HEAPU32[size >> 2]);
        check(readSidStrings && readSidStrings(saved).join('|') === `${long}|New Author|2026 Someone`, 'an edited author is saved with the long title',
            readSidStrings && readSidStrings(saved).join('|'));
        const h = parseSidHeader(saved);
        check(h && h.extraSidAddresses && h.extraSidAddresses.length === 3, 'and the chip configuration survives');
    }

    console.log('FM OPL');
    {
        const fm = v5(tone([0xd400]), { flags: FLAG_FM });
        const plain = v5(tone([0xd400]));
        check(parseSidHeader(fm)?.needsFm === true && parseSidHeader(plain)?.needsFm === false, 'psid.js reports it');
        check(playbackHeader(fm).needsFm?.() === true && playbackHeader(plain).needsFm?.() === false, 'sid-playback.js reports it');

        // init: RTS. play: write to $D400 and to $DF40, the FM chip's registers.
        const play = [0x60, 0xea, 0xea, 0xa9, 0x01, 0x8d, 0x00, 0xd4, 0x8d, 0x40, 0xdf, 0x60];
        const { mapMemory } = await import('../public/memory-map.js');
        for (const [flags, want] of [[FLAG_FM, 'd400'], [0, 'd400 df40']]) {
            const bytes = v5(play, { flags });
            const what = flags ? 'FM registers are not a SID chip' : 'a SID there without the FM flag is one';
            analyse(bytes);
            quick.M._sid_analyze(50, 0);
            const n = quick.M._sid_get_sid_chip_count();
            const found = hex(Array.from({ length: n }, (_, i) => quick.M._sid_get_sid_chip_address(i)));
            check(found === want, `${what}: analyser`, found);
            const mapped = hex((await mapMemory(quick.M, bytes)).sidChipAddresses);
            check(mapped === want, `${what}: memory map`, mapped);
        }

        const v4 = v5(tone([0xd400]), { flags: FLAG_FM });
        v4[5] = 4;
        check(parseSidHeader(v4).needsFm === false, 'the bit is reserved below v5');
        for (const [name, e] of engines) {
            check(e.load(fm) === 0 && e.level().rms > 200, `the SID part of an FM tune plays in ${name}`);
        }
    }

    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
