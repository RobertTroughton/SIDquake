#!/usr/bin/env node
/**
 * bar-screen-check.js - are RaistlinBars' (or RaistlinMirrorBars') screen
 * buffers what a full redraw would draw? Measured in VICE.
 *
 * Boots an exported .prg, stops on RenderBars (the main loop,
 * between two renders, so both buffers are complete) a number of times, and
 * for each buffer rebuilds every bar cell from the player's own record of
 * what it drew there (previousHeightsScreen0/1, previousSelScreen0/1): row b
 * from the bottom is empty below height 8b, a partial char to 8b+7, full
 * above; RaistlinBars' reflection reads height >> 2 (RaistlinBarsWithLogo's
 * height >> 1), RaistlinMirrorBars' lower
 * half mirrors the upper one (chars + 10); the ECM selector is applied last.
 * A renderer that skips or misdraws a cell shows up as a wrong cell.
 *
 *   node scripts/bar-screen-check.js export.prg [--mirror] [--logo] [--define=SPECTROMETER_BAKED] [--samples=20]
 *
 * --mirror for a RaistlinMirrorBars export, --logo for the WithLogo player.
 *
 * --define as the export's bar-data method was built (frame-profile.js).
 * Needs VICE and java, as frame-profile.js. Make the .prg with export-prg.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');
const { Monitor, assemble, findCodePage } = require('./frame-profile.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// Each player's .asm constants.
const PLAYERS = {
    bars: { asm: 'SIDPlayers/RaistlinBars/RaistlinBars.asm', top: 11, bottom: 3, startLine: 6, reflectionShift: 2 },
    mirror: { asm: 'SIDPlayers/RaistlinMirrorBars/RaistlinMirrorBars.asm', top: 7, bottom: 0, startLine: 5 },
    barslogo: { asm: 'SIDPlayers/RaistlinBarsWithLogo/RaistlinBarsWithLogo.asm', top: 8, bottom: 3, startLine: 12, reflectionShift: 1 },
    mirrorlogo: { asm: 'SIDPlayers/RaistlinMirrorBarsWithLogo/RaistlinMirrorBarsWithLogo.asm', top: 5, bottom: 0, startLine: 12 }
};
const BARS = 40, COLUMN = (40 - BARS) / 2;
const REFLECTION_CHARS = [10, 20], MIRROR_CHARS = 10;
const barChar = (i) => (i < 0 ? 224 : i < 8 ? 225 + i : 233);

(async () => {
    const args = process.argv.slice(2);
    const prg = args.find(a => !a.startsWith('--'));
    if (!prg) { console.error('usage: bar-screen-check.js export.prg [--mirror] [--logo] [--define=..] [--samples=20]'); process.exit(2); }
    const defines = args.filter(a => a.startsWith('--define=')).map(a => a.slice(9));
    const samples = Number((args.find(a => a.startsWith('--samples=')) || '--samples=20').slice(10));
    const mirror = args.includes('--mirror');
    const player = (mirror ? 'mirror' : 'bars') + (args.includes('--logo') ? 'logo' : '');
    const { asm, top: TOP, bottom: BOTTOM, startLine: START_LINE, reflectionShift } = PLAYERS[player];
    const MAX_HEIGHT = TOP * 8 - 1, MAIN_OFFSET = MAX_HEIGHT - 7, REFLECTION_OFFSET = BOTTOM * 8 - 7;

    const { bin, syms } = assemble(asm, defines);
    const port = 6600 + Math.floor(Math.random() * 300);
    const dir = romDir(path.dirname(path.resolve(prg)));
    const viceArgs = ['-default', '-directory', dir + ':/usr/share/vice', '-warp', '-autostart-warp',
        '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    const dump = path.join(os.tmpdir(), 'barscreen-ram-' + port + '.bin');
    let wrong = 0, cells = 0;
    try {
        await sleep(10000);
        const mon = await Monitor.connect(port);
        await mon.cmd('', 3000);
        await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000);
        let ram = fs.readFileSync(dump);
        const shift = findCodePage(ram, bin).page - 0x1000;
        // RaistlinBarsWithLogo keeps its previous* arrays in screen 1's logo
        // rows (from sidRegisterMirror on), which move with the graphics bank,
        // not the code.
        let screen1 = null;
        const at = (label) => {
            const a = syms[label], m = syms.sidRegisterMirror;
            if (screen1 !== null && m !== undefined && a >= m && a < m + 0x400) return a - m + screen1;
            return a + shift;
        };
        await mon.cmd('break ' + at('RenderBars').toString(16));
        for (let s = 0; s < samples; s++) {
            // A varying gap, so the samples don't lock to one phase of the tune.
            await mon.cmd('ignore 1 ' + (7 + s % 5));
            await mon.cmd('x', 60000);
            await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000);
            ram = fs.readFileSync(dump);
            const io = await mon.cmd('io dd00');
            const dd00 = parseInt((/C:dd00\s+([0-9a-f]{2})/i.exec(io) || [0, '03'])[1], 16);
            const bank = (3 - (dd00 & 3)) * 0x4000;
            screen1 = bank + (ram[at('D018Values') + 1] >> 4) * 0x400;
            for (let b = 0; b < 2; b++) {
                const screen = bank + (ram[at('D018Values') + b] >> 4) * 0x400;
                for (let x = 0; x < BARS; x++) {
                    const h = ram[at('previousHeightsScreen' + b) + x];
                    const sel = ram[at('previousSelScreen' + b) + x];
                    if (h > MAX_HEIGHT) continue;   // never drawn
                    const check = (line, want, what) => {
                        const got = ram[screen + (START_LINE + line) * 40 + COLUMN + x];
                        cells++;
                        if (got !== want && ++wrong <= 10) {
                            console.log(`buffer ${b} bar ${x} ${what} height ${h}: $${got.toString(16)}, want $${want.toString(16)}`);
                        }
                    };
                    for (let line = 0; line < TOP; line++) {
                        const c = barChar(h + 8 * line - MAIN_OFFSET);
                        check(line, c ^ sel, 'row ' + line);
                        if (mirror) check(2 * TOP - 1 - line, (c + MIRROR_CHARS) ^ sel, 'mirrored row ' + line);
                    }
                    for (let line = 0; line < BOTTOM; line++) {
                        const want = ((barChar((h >> reflectionShift) + 8 * line - REFLECTION_OFFSET) + REFLECTION_CHARS[b]) & 0xff) ^ sel;
                        check(TOP + BOTTOM - 1 - line, want, 'reflection ' + line);
                    }
                }
            }
        }
        await mon.cmd('quit', 2000);
    } finally {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        try { fs.unlinkSync(dump); } catch (e) { /* none */ }
    }
    console.log(`${samples} samples, ${cells} cells, ${wrong} wrong`);
    process.exit(wrong ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
