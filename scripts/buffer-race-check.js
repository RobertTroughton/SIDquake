#!/usr/bin/env node
/**
 * buffer-race-check.js - does a Raistlin bar player ever draw into the screen
 * buffer the VIC is showing? Measured in VICE.
 *
 * The bar players draw into the hidden one of two screens and then flip
 * currentScreenBuffer; a raster handler below the spectrum hands the flipped
 * buffer to the VIC (the $d018 operand at EcmD018, or SpectrometerDisplayIRQ's
 * at SpectrometerD018 in the logo players). Until that handler has run, the
 * buffer the main loop would draw into next is still the one on screen, and
 * drawing it then chases the beam: bars break up where the raster crosses
 * them. This boots an export, stops on every RenderBars and fails when the
 * buffer it is about to draw (the one currentScreenBuffer does not name) is
 * the one the handed-over operand shows.
 *
 *   node scripts/buffer-race-check.js export.prg [--mirror] [--logo] [--define=NAME] [--renders=300]
 *
 * --mirror / --logo / --define as bar-screen-check.js. Needs VICE and java, as
 * frame-profile.js. Make the .prg with export-prg.js; a heavy tune (one that
 * redraws about once a frame or less) is the one that shows the race.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');
const { Monitor, assemble, findCodePage } = require('./frame-profile.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PLAYERS = {
    bars: { asm: 'SIDPlayers/RaistlinBars/RaistlinBars.asm', operand: 'EcmD018' },
    mirror: { asm: 'SIDPlayers/RaistlinMirrorBars/RaistlinMirrorBars.asm', operand: 'EcmD018' },
    barslogo: { asm: 'SIDPlayers/RaistlinBarsWithLogo/RaistlinBarsWithLogo.asm', operand: 'SpectrometerD018' },
    mirrorlogo: { asm: 'SIDPlayers/RaistlinMirrorBarsWithLogo/RaistlinMirrorBarsWithLogo.asm', operand: 'SpectrometerD018' }
};

(async () => {
    const args = process.argv.slice(2);
    const prg = args.find(a => !a.startsWith('--'));
    if (!prg) { console.error('usage: buffer-race-check.js export.prg [--mirror] [--logo] [--define=..] [--renders=300]'); process.exit(2); }
    const defines = args.filter(a => a.startsWith('--define=')).map(a => a.slice(9));
    const renders = Number((args.find(a => a.startsWith('--renders=')) || '--renders=300').slice(10));
    const player = (args.includes('--mirror') ? 'mirror' : 'bars') + (args.includes('--logo') ? 'logo' : '');
    const { asm, operand } = PLAYERS[player];

    const { bin, syms } = assemble(asm, defines);
    const port = 6600 + Math.floor(Math.random() * 300);
    const dir = romDir(path.dirname(path.resolve(prg)));
    const viceArgs = ['-default', '-directory', dir + ':/usr/share/vice', '-warp', '-autostart-warp',
        '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    const dump = path.join(os.tmpdir(), 'bufrace-ram-' + port + '.bin');
    let races = 0, seen = 0;
    try {
        await sleep(10000);
        const mon = await Monitor.connect(port);
        await mon.cmd('', 3000);
        await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000);
        const shift = findCodePage(fs.readFileSync(dump), bin).page - 0x1000;
        const at = (label) => syms[label] + shift;
        const byte = async (addr) => {
            const out = await mon.cmd('m ' + addr.toString(16) + ' ' + addr.toString(16));
            return parseInt(new RegExp('C:' + addr.toString(16).padStart(4, '0') + '\\s+([0-9a-f]{2})', 'i').exec(out)[1], 16);
        };
        const values = [await byte(at('D018Values')), await byte(at('D018Values') + 1)];
        await mon.cmd('break ' + at('RenderBars').toString(16));
        // Past the first second, so the tune and the redraw rate have settled.
        await mon.cmd('ignore 1 50');
        for (let r = 0; r < renders; r++) {
            await mon.cmd('x', 60000);
            const shown = await byte(at('currentScreenBuffer'));
            const handed = await byte(at(operand) + 1);
            // RenderBars draws the buffer currentScreenBuffer does not name.
            const target = values[shown ^ 1] >> 4;
            seen++;
            if ((handed >> 4) === target && ++races <= 10) {
                console.log(`render ${r}: drawing screen ${target} while the VIC is handed screen ${handed >> 4}`);
            }
        }
        await mon.cmd('quit', 2000);
    } finally {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        try { fs.unlinkSync(dump); } catch (e) { /* none */ }
    }
    console.log(`${seen} renders, ${races} drew into the buffer on screen`);
    process.exit(races ? 1 : 0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(2); });
