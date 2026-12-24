#!/usr/bin/env node
// capture-prg-frames.js - screenshots of an FFT bar export in VICE, one per
// raster frame, starting at a given keyframe of its baked stream, so that two
// exports of one tune can be compared at the same moment of the music.
//
//   node scripts/capture-prg-frames.js export.prg outdir [--keyframe=300]
//       [--frames=500] [--asm=SIDPlayers/RaistlinBars/RaistlinBars.asm]
//       [--wait=8000]
//
// --wait is how long VICE gets to start, in ms. A tune that ends rather than loops
// may be over by then, at warp speed: give it less.
//
// Writes outdir/00000.png and on. The keyframe is the player's own count
// (bakedKfCount), which runs one ahead of the bars on show. --asm must match the
// player, and the source tree the player the export was made with: the counters
// are found through its symbols. ffmpeg turns a run into a clip:
//   ffmpeg -framerate 50.1245 -i outdir/%05d.png clip.mp4
//
// Needs VICE (`apt-get install -y vice xvfb`; ROMs from roms/) and java.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Monitor, assemble, findCodePage } = require('./frame-profile.js');
const { romDir } = require('./lib/seam-lib.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const args = process.argv.slice(2);
    const arg = (n, d) => { const a = args.find(x => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : d; };
    const [prg, outDir] = args.filter(a => !a.startsWith('--'));
    if (!outDir) { console.error('usage: capture-prg-frames.js export.prg outdir [--keyframe=300] [--frames=500] [--asm=..]'); process.exit(2); }
    const start = Number(arg('keyframe', '300')), frames = Number(arg('frames', '500'));
    const { bin, syms } = assemble(arg('asm', 'SIDPlayers/RaistlinBars/RaistlinBars.asm'), ['SPECTROMETER_BAKED']);
    fs.mkdirSync(outDir, { recursive: true });

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
    const port = 6900 + Math.floor(Math.random() * 900);
    const viceArgs = ['-default', '-directory', romDir(work) + ':/usr/share/vice', '-warp', '-autostart-warp',
        '-VICIIfilter', '0', '-VICIIborders', '1', '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        process.exit(1);
    });
    try {
        await sleep(Number(arg('wait', '8000')));
        const mon = await Monitor.connect(port);
        await mon.cmd('', 3000);
        const dump = path.join(work, 'ram.bin');
        await mon.cmd(`bsave "${dump}" 0 0000 ffff`, 10000);
        const shift = findCodePage(fs.readFileSync(dump), bin).page - 0x1000;
        const at = (l) => (syms[l] + shift).toString(16);
        const word = async (from, to) => {
            const m = /^>C:[0-9a-f]{4}\s+([0-9a-f]{2})\s+([0-9a-f]{2})/im.exec(await mon.cmd(`m ${from} ${to}`));
            if (!m) throw new Error('could not read the keyframe counter');
            return parseInt(m[1], 16) + 256 * parseInt(m[2], 16);
        };
        const keyframe = () => word(at('bakedKfCountLo'), at('bakedKfCountHi'));
        const count = await word(at('bakedNumKeyframes'), (syms.bakedNumKeyframes + shift + 1).toString(16));
        if (!(start < count)) throw new Error(`the stream has ${count} keyframes`);
        const set = /BREAK:\s*(\d+)/i.exec(await mon.cmd('break ' + at('MusicFrameHandler')));
        if (!set) throw new Error('could not set the frame breakpoint');
        await mon.cmd('x', 20000);
        // At most one keyframe a frame, so skipping the difference never overshoots.
        // Warp may have run past the keyframe before the monitor connected: then it
        // comes round again once the stream has wrapped.
        for (let k = await keyframe(), wraps = 0, last = k; k !== start; last = k, k = await keyframe()) {
            if (k < last && ++wraps > 1) throw new Error(`keyframe ${start} is before the loop and has gone by`);
            // The monitor reads numbers as hex.
            await mon.cmd(`ignore ${set[1]} ${((k < start ? start : count) - k - 1).toString(16)}`);
            await mon.cmd('x', 120000);
        }
        for (let f = 0; f < frames; f++) {
            await mon.cmd(`screenshot "${path.resolve(outDir, String(f).padStart(5, '0') + '.png')}" 2`, 10000);
            await mon.cmd('x', 20000);
        }
        console.log(`${prg}: ${fs.readdirSync(outDir).length} frames from keyframe ${start}`);
        await mon.cmd('quit', 1000);
    } finally {
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
        fs.rmSync(work, { recursive: true, force: true });
    }
})().catch(e => { console.error(e.message || e); process.exit(1); });
