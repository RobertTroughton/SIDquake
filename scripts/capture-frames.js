#!/usr/bin/env node
/**
 * capture-frames.js - screenshots of consecutive frames of a bar player in VICE,
 * for a before/after comparison of two builds.
 *
 * Counts frames with the player's own frame counter, so two exports of one tune
 * captured with the same --from show the same moments of the music. Stops on
 * MusicFrameHandler, below the spectrum, so no picture is half drawn there.
 *
 *   node scripts/capture-frames.js export.prg outdir \
 *       [--asm=SIDPlayers/RaistlinBars/RaistlinBars.asm] [--define=SPECTROMETER_FILTER ...] \
 *       [--from=5000] [--shots=200] [--step=2]
 *
 * --from is a music frame, --step the frames between shots. Writes
 * outdir/f0000.png up. Give it the defines the export's player was built with.
 * Then, for a 25 fps GIF of a --step=2 capture:
 *   ffmpeg -framerate 25 -i outdir/f%04d.png \
 *       -filter_complex "split[a][b];[a]palettegen[p];[b][p]paletteuse" out.gif
 *
 * Needs VICE (`apt-get install -y vice xvfb`; ROMs from roms/) and java.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');
const { Monitor, assemble, findCodePage } = require('./frame-profile.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const args = process.argv.slice(2);
    const arg = (n, d) => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : d; };
    const [prg, outDir] = args.filter(a => !a.startsWith('--'));
    if (!outDir) { console.error('usage: capture-frames.js export.prg outdir [--asm=..] [--define=..] [--from=5000] [--shots=200] [--step=2]'); process.exit(2); }
    const from = Number(arg('from', '5000')), shots = Number(arg('shots', '200')), step = Number(arg('step', '2'));
    const { bin, syms } = assemble(arg('asm', 'SIDPlayers/RaistlinBars/RaistlinBars.asm'),
        args.filter(a => a.startsWith('--define=')).map(a => a.slice(9)));
    const out = path.resolve(outDir);
    fs.mkdirSync(out, { recursive: true });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
    const port = 6900 + process.pid % 1000;
    const viceArgs = ['-default', '-directory', romDir(tmp) + ':/usr/share/vice', '-VICIIfilter', '0', '-VICIIborders', '1',
        '-warp', '-autostart-warp', '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    const stop = () => { try { process.kill(-vice.pid); } catch (e) { /* gone */ } };
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stop(); process.exit(1); });
    try {
        await sleep(5000);
        const mon = await Monitor.connect(port);
        const dump = path.join(tmp, 'ram.bin');
        const ram = async () => { await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000); return fs.readFileSync(dump); };
        const shift = findCodePage(await ram(), bin).page - 0x1000;
        const brk = (/BREAK:\s*(\d+)/i.exec(await mon.cmd('break ' + (syms.MusicFrameHandler + shift).toString(16))) || [])[1];
        await mon.cmd('x', 20000);
        const now = await ram();
        // Signed: the counter reads $FFFF until its first tick.
        const at = (now[syms.frameCounter + shift] | now[syms.frame256Counter + shift] << 8) << 16 >> 16;
        if (at >= from) throw new Error(`already at music frame ${at}: use a later --from`);
        // The monitor reads numbers as hex.
        const skip = async (n) => { if (n > 1) await mon.cmd(`ignore ${brk} ${(n - 1).toString(16)}`); await mon.cmd('x', 120000); };
        await skip(from - at);
        for (let i = 0; i < shots; i++) {
            const file = path.join(out, `f${String(i).padStart(4, '0')}.png`);
            await mon.cmd(`screenshot "${file}" 2`, 10000);
            if (!fs.existsSync(file)) throw new Error('VICE wrote no screenshot');
            await skip(step);
        }
        const end = await ram();
        const last = end[syms.frameCounter + shift] | end[syms.frame256Counter + shift] << 8;
        if (last !== from + shots * step) throw new Error(`ended on music frame ${last}, not ${from + shots * step}`);
        console.log(`${prg}: ${shots} shots, music frames ${from} to ${last - step}`);
        await mon.cmd('quit', 1000);
    } finally {
        stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch(e => { console.error(e.message || e); process.exit(1); });
