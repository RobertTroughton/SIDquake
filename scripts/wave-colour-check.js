#!/usr/bin/env node
/**
 * wave-colour-check.js - which colours do a Raistlin bar player's Voice
 * Waveform bars show, and how often? Measured in VICE.
 *
 * In ECM each waveform family's bars take one register ($d021-$d024), which
 * UpdateWaveColours sets once a frame. This boots an export, stops on every
 * ECM split (EcmOnHandler, or SpectrometerDisplayIRQ in the logo players;
 * once a frame), reads the four register colours and the
 * family of each bar (barWaveMap), and reports the share of bar-frames shown
 * in each C64 colour: what a viewer sees, weighted by how many bars each
 * family holds.
 *
 * It also reports the colours of the bars at height zero, which draw only the
 * bar's base char: read from the buffer on screen (shownBuffer) as
 * the height and selector it was last drawn with. They should all show a
 * ramp's darkest colour (dark grey in the default ramps).
 *
 *   node scripts/wave-colour-check.js export.prg [--mirror] [--logo] [--define=NAME] [--frames=300]
 *
 * --mirror / --logo pick the player as in buffer-race-check.js.
 * Export with the Voice Waveform colour effect (export-prg.js, the default).
 * Needs VICE and java, as frame-profile.js.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');
const { Monitor, assemble, findCodePage } = require('./frame-profile.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PLAYERS = {
    bars: { asm: 'SIDPlayers/RaistlinBars/RaistlinBars.asm', split: 'EcmOnHandler' },
    mirror: { asm: 'SIDPlayers/RaistlinMirrorBars/RaistlinMirrorBars.asm', split: 'EcmOnHandler' },
    barslogo: { asm: 'SIDPlayers/RaistlinBarsWithLogo/RaistlinBarsWithLogo.asm', split: 'SpectrometerDisplayIRQ' },
    mirrorlogo: { asm: 'SIDPlayers/RaistlinMirrorBarsWithLogo/RaistlinMirrorBarsWithLogo.asm', split: 'SpectrometerDisplayIRQ' }
};
const NAMES = ['black', 'white', 'red', 'cyan', 'purple', 'green', 'blue', 'yellow', 'orange', 'brown',
    'light red', 'dark grey', 'grey', 'light green', 'light blue', 'light grey'];

(async () => {
    const args = process.argv.slice(2);
    const prg = args.find(a => !a.startsWith('--'));
    if (!prg) { console.error('usage: wave-colour-check.js export.prg [--mirror] [--logo] [--define=..] [--frames=300]'); process.exit(2); }
    const player = (args.includes('--mirror') ? 'mirror' : 'bars') + (args.includes('--logo') ? 'logo' : '');
    const { asm, split } = PLAYERS[player];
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
    let barFrames = 0, zeroFrames = 0;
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
        for (let f = 0; f < frames; f++) {
            await mon.cmd('x', 60000);
            const regs = await bytes(at('ecmColours'), 4);
            const waves = await bytes(at('barWaveMap'), 40);
            for (const w of waves) { shown[regs[(w >> 3) & 3] & 15]++; barFrames++; }
            const buf = (await bytes(at('shownBuffer'), 1))[0] ? 1 : 0;
            const heights = await bytes(atBuffer('previousHeightsScreen' + buf), 40);
            const sels = await bytes(atBuffer('previousSelScreen' + buf), 40);
            heights.forEach((h, i) => {
                if (h !== 0) return;
                zeroShown[regs[((sels[i] ^ 0xc0) >> 6) & 3] & 15]++;
                zeroFrames++;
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
})().catch((e) => { console.error(e.stack || e.message); process.exit(2); });
