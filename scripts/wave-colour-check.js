#!/usr/bin/env node
/**
 * wave-colour-check.js - does each bar of a Raistlin bar player show the colour
 * of its own height, and how often does each colour show? Measured in VICE.
 *
 * Colour RAM is shared by the two screen buffers and written after the buffer
 * it belongs to is handed over, so a bar could be shown for a frame in the
 * colour of its previous height. This boots an export, stops once a frame
 * where the bars and their colours are the ones on screen (BarColourHandler
 * just below the spectrum, SpectrometerDisplayIRQ just above it in the logo
 * players), and compares each bar's colour RAM with barColourTable for the
 * height it was drawn at in shownBuffer. In Voice Waveform mode a bar may take
 * any family's colour for that height, since the analysis has moved barWaveMap
 * on by then.
 *
 * It also reports the share of bar-frames shown in each C64 colour, for all
 * bars and for those at height zero.
 *
 *   node scripts/wave-colour-check.js export.prg [--mirror] [--logo] [--height] [--define=NAME] [--frames=300]
 *
 * --mirror / --logo pick the player as in buffer-race-check.js; --height for a
 * Height colour export. Exits non-zero when more than --limit percent (default
 * 1) of bar-frames show another height's colour. Use an
 * ordinary tune: one whose play calls fill most of the frame leaves too little
 * of the border for the colours, and shows several percent a frame late. So
 * does an FFT export in Height mode, where most bars change every frame. Needs VICE and java, as
 * frame-profile.js.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');
const { Monitor, assemble, findCodePage } = require('./frame-profile.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PLAYERS = {
    bars: { asm: 'SIDPlayers/RaistlinBars/RaistlinBars.asm', split: 'BarColourHandler', row: 5 },
    mirror: { asm: 'SIDPlayers/RaistlinMirrorBars/RaistlinMirrorBars.asm', split: 'BarColourHandler', row: 5 },
    barslogo: { asm: 'SIDPlayers/RaistlinBarsWithLogo/RaistlinBarsWithLogo.asm', split: 'SpectrometerDisplayIRQ', row: 12 },
    mirrorlogo: { asm: 'SIDPlayers/RaistlinMirrorBarsWithLogo/RaistlinMirrorBarsWithLogo.asm', split: 'SpectrometerDisplayIRQ', row: 12 }
};
const NAMES = ['black', 'white', 'red', 'cyan', 'purple', 'green', 'blue', 'yellow', 'orange', 'brown',
    'light red', 'dark grey', 'grey', 'light green', 'light blue', 'light grey'];

(async () => {
    const args = process.argv.slice(2);
    const prg = args.find(a => !a.startsWith('--'));
    if (!prg) { console.error('usage: wave-colour-check.js export.prg [--mirror] [--logo] [--height] [--define=..] [--frames=300]'); process.exit(2); }
    const player = (args.includes('--mirror') ? 'mirror' : 'bars') + (args.includes('--logo') ? 'logo' : '');
    const { asm, split, row } = PLAYERS[player];
    const byHeight = args.includes('--height') || args.includes('--define=SPECTROMETER_BAKED');
    const limit = Number((args.find(a => a.startsWith('--limit=')) || '--limit=1').slice(8));
    const defines = args.filter(a => a.startsWith('--define=')).map(a => a.slice(9));
    const frames = Number((args.find(a => a.startsWith('--frames=')) || '--frames=300').slice(9));

    const { bin, syms } = assemble(asm, defines);
    const port = 6600 + Math.floor(Math.random() * 300);
    const dir = romDir(path.dirname(path.resolve(prg)));
    const viceArgs = ['-default', '-directory', dir + ':/usr/share/vice', '-warp', '-autostart-warp',
        '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        process.exit(2);
    });
    const dump = path.join(os.tmpdir(), 'wavecol-ram-' + port + '.bin');
    const shown = new Array(16).fill(0);
    const zeroShown = new Array(16).fill(0);
    let barFrames = 0, zeroFrames = 0, wrong = 0;
    try {
        await sleep(10000);
        const mon = await Monitor.connect(port);
        await mon.cmd('', 3000);
        await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000);
        const shift = findCodePage(fs.readFileSync(dump), bin).page - 0x1000;
        const at = (label) => syms[label] + shift;
        const bytes = async (addr, n) => {
            const out = await mon.cmd('m ' + addr.toString(16) + ' ' + (addr + n - 1).toString(16));
            const got = [];
            for (const m of out.matchAll(/^>?C:[0-9a-f]{4}((?:\s+[0-9a-f]{2})+)/gim)) {
                for (const b of m[1].trim().split(/\s+/)) got.push(parseInt(b, 16));
            }
            return got.slice(0, n);
        };
        // The logo players keep the per-buffer state in the VIC bank, which
        // does not move with the code.
        const vicBank = 3 - ((await bytes(0xdd00, 1))[0] & 3);
        const isCode = (label) => syms[label] >= 0x1000 && syms[label] < 0x1000 + bin.length;
        const atBuffer = (label) => isCode(label) ? at(label) : (syms[label] & 0x3fff) + vicBank * 0x4000;
        await mon.cmd('break ' + at(split).toString(16));
        // Past the first second, so the tune has settled.
        await mon.cmd('ignore 1 50');
        await mon.cmd('x', 60000);
        const table = (await bytes(atBuffer('barColourTable'), 128)).map(c => c & 15);
        const levels = byHeight ? [] : await bytes(at('colourLevel'), 128);
        for (let f = 0; f < frames; f++) {
            await mon.cmd('x', 60000);
            const colours = (await bytes(0xd800 + (row + 3) * 40, 40)).map(c => c & 15);
            const buf = (await bytes(at('shownBuffer'), 1))[0] ? 1 : 0;
            const heights = await bytes(atBuffer('previousHeightsScreen' + buf), 40);
            heights.forEach((h, i) => {
                const want = byHeight ? [table[h]] : [0, 8, 16, 24].map(w => table[levels[h] | w]);
                if (!want.includes(colours[i])) wrong++;
                shown[colours[i]]++;
                barFrames++;
                if (h === 0) { zeroShown[colours[i]]++; zeroFrames++; }
            });
        }
        await mon.cmd('quit', 2000);
    } finally {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        try { fs.unlinkSync(dump); } catch (e) { /* none */ }
    }
    console.log(`${frames} frames, share of bar-frames per colour:`);
    shown.map((n, c) => [n, c]).filter(([n]) => n).sort((a, b) => b[0] - a[0])
        .forEach(([n, c]) => console.log(`  ${NAMES[c].padEnd(12)} ${(100 * n / barFrames).toFixed(1)}%`));
    console.log(`${zeroFrames} bar-frames at height zero, share per colour:`);
    zeroShown.map((n, c) => [n, c]).filter(([n]) => n).sort((a, b) => b[0] - a[0])
        .forEach(([n, c]) => console.log(`  ${NAMES[c].padEnd(12)} ${(100 * n / zeroFrames).toFixed(1)}%`));
    console.log(`${wrong} of ${barFrames} bar-frames (${(100 * wrong / barFrames).toFixed(2)}%) in another height's colour`);
    process.exit(100 * wrong / barFrames > limit ? 1 : 0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(2); });
