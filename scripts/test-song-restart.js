#!/usr/bin/env node
// test-song-restart.js - that every player restarts the song it was exported
// with, run in the 6510 emulator against the real assembled players.
//
// A forced song loop re-runs the tune's init from CurrentSong, and the +/- keys
// step from it, so booting has to set it to the exported song (SongNumber in the
// data block). A player that leaves it at 0 loops back into song 1.
//
// Usage: node scripts/test-song-restart.js
// Requires java (KickAss) and public/sidquake.wasm. Exits non-zero on failure.

const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const ROOT = path.join(__dirname, '..');
const SONG_NUMBER = 0x0f, NUM_SONGS = 0xc8;                    // data block offsets, INC/common.asm
const STUB = 0x0400, SEEN = 0x0420;    // stands in for the tune's init, notes its A

// Addresses as scripts/build-players.sh gives them: the CODE_ONLY base, or for
// the players that only come whole, their $4000 build. `lowest` is where a binary
// starts if it holds something below its load address.
const CODE_ONLY = { load: 0x1000, sys: 0x1100, data: 0x1000, defines: ['CODE_ONLY'] };
const BANK = { load: 0x4000, sys: 0x4100, data: 0x4000, defines: [] };
const PLAYERS = [
    ...['Default', 'DefaultWithLogo', 'MusicalBlobs', 'Piano', 'RaistlinBars', 'RaistlinBarsWithLogo',
        'RaistlinMirrorBars', 'RaistlinMirrorBarsWithLogo'].map((p) => [p, CODE_ONLY]),
    ['ScrapColumns', BANK], ['SimpleRaster', BANK],
    ['SimpleBitmapWithScroller', { ...BANK, sys: 0x5100, data: 0x5000, lowest: 0x2800 }],
];
const BAKED = ['RaistlinBars', 'RaistlinBarsWithLogo', 'RaistlinMirrorBars', 'RaistlinMirrorBarsWithLogo'];

let failures = 0;
function check(ok, what, detail) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what + (detail ? '  ' + detail : ''));
    if (!ok) failures++;
}

// KickAss drops the .sym next to the source, so each build runs on its own copy.
function assemble(player, at) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-restart-'));
    try {
        fs.cpSync(path.join(ROOT, 'SIDPlayers'), path.join(dir, 'SIDPlayers'), { recursive: true });
        const asm = path.join(dir, 'SIDPlayers', player, player + '.asm'), out = path.join(dir, 'out.bin');
        execFileSync('java', ['-jar', path.join(ROOT, 'KickAss.jar'),
            `:loadAddress=${at.load}`, `:sysAddress=${at.sys}`, `:dataAddress=${at.data}`, ':gfxBank=1',
            ...at.defines.flatMap((d) => ['-define', d]),
            asm, '-binfile', '-o', out, '-symbolfile'], { cwd: dir, stdio: 'pipe' });
        const labels = {};
        for (const line of fs.readFileSync(asm.replace(/\.asm$/, '.sym'), 'utf8').split('\n')) {
            const m = /^\.label\s+(\w+)=\$([0-9a-fA-F]+)/.exec(line.trim());
            if (m) labels[m[1]] = parseInt(m[2], 16);
        }
        return { bin: fs.readFileSync(out), labels };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

(async () => {
    const m = await require(path.join(ROOT, 'public/sidquake.js'))({
        wasmBinary: fs.readFileSync(path.join(ROOT, 'public/sidquake.wasm')), print: () => {}, printErr: () => {}
    });
    const poke = (addr, bytes) => bytes.forEach((v, i) => m._cpu_write_memory(addr + i, v));
    const FFT = { ...CODE_ONLY, defines: ['CODE_ONLY', 'SPECTROMETER_BAKED'] };
    for (const [player, at] of [...PLAYERS, ...BAKED.map((p) => [p, FFT])]) {
        const name = player + (at === FFT ? ' (FFT)' : '');
        const { bin, labels } = assemble(player, at);
        m._cpu_init();
        const p = m._malloc(bin.length);
        m.HEAPU8.set(bin, p);
        m._cpu_load_memory(at.lowest || at.load, p, bin.length);
        m._free(p);
        poke(STUB, [0x8d, SEEN & 0xff, SEEN >> 8, 0x60]);              // sta SEEN : rts
        poke(at.data, [0x4c, STUB & 0xff, STUB >> 8]);                    // SIDInit
        poke(at.data + SONG_NUMBER, [2]);
        poke(at.data + NUM_SONGS, [5]);
        const songAfter = (routine) => {
            poke(SEEN, [0xff]);
            if (labels[routine] == null) throw new Error(`${name}: no routine ${routine}`);
            if (!m._cpu_execute_function(labels[routine], 200000)) throw new Error(`${name}: ${routine} did not return`);
            return m._cpu_read_memory(SEEN);
        };
        songAfter('InitKeyboard');
        const again = songAfter('RestartMusic');
        check(again === 2, `${name}: a forced loop restarts the exported song`, `song ${again}, want 2`);
        if (labels.NextSong != null) {
            const next = songAfter('NextSong');
            check(next === 3, `${name}: + goes on to the song after it`, `song ${next}, want 3`);
        }
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
