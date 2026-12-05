#!/usr/bin/env node
/**
 * waterfall-check.js - run a real Waterfall export in VICE and check the
 * sprite waterfall scrolls as one picture.
 *
 * The waterfall is rows of sprites handed from one raster IRQ to the next, and
 * every row takes its Y and its pointers from the same scroll position. When
 * that goes wrong a whole row of sprites is missing for a frame, or a row shows
 * the one above it - and nothing in `npm test` has a VIC-II to see it with.
 *
 * So this exports a .prg through the real page, boots it in VICE, and stops
 * the machine once a frame as the frame IRQ is taken on line 251, below the
 * picture, taking a screenshot each time. In the band of the waterfall that
 * rises clear of the bars, each frame must be the one before it moved up a
 * raster line. It also checks the line between the logo and the song name,
 * which the sprite curtain has to hide on whichever screen is on show.
 *
 * Exit screenshots from separate warp runs (seam-check.js) cannot do this:
 * warp skips frames when drawing, so two of them are not a known number of
 * frames apart.
 *
 * Needs Playwright and VICE (neither is a dependency):
 *   npm install --no-save playwright
 *   apt-get install -y vice xvfb
 *
 *   node scripts/waterfall-check.js
 *   node scripts/waterfall-check.js --method=shadow --sid=drax-twine.sid
 *   node scripts/waterfall-check.js --keep=/tmp/waterfall   # keep .prg and PNGs
 *
 * --method (fft | realtime | shadow) picks the bar data the export uses.
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { exportPRG, romDir } = require('./lib/seam-lib.js');

// From SIDPlayers/Waterfall/Waterfall.asm.
const FRAME_LINE = 251;         // MUSIC_SYNC_LINE
const SEAM_LINE = 138;          // last line of the logo, under the curtain
const BAND_TOP = 167;           // just inside the top of the waterfall's window
const BAND_BOTTOM = 186;        // the bars' top character row starts on the next line
const SCREEN_LEFT = 24;         // sprite X of the display window's first pixel

// Where raster line 0 and sprite X 0 fall in a VICE screenshot, by its size.
const GEOMETRY = {
    '384x272': { x0: 8, y0: -16 },
    '408x293': { x0: 24, y0: -8 }
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** A line-oriented client for VICE's remote (text) monitor (as seam-latency.js). */
class Monitor {
    constructor(sock) {
        this.sock = sock;
        this.buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (d) => { this.buf += d; });
    }
    static async connect(port, tries = 60) {
        for (let i = 0; i < tries; i++) {
            try {
                const sock = await new Promise((res, rej) => {
                    const s = net.connect(port, '127.0.0.1');
                    s.once('connect', () => res(s));
                    s.once('error', rej);
                });
                return new Monitor(sock);
            } catch (e) { await sleep(500); }
        }
        throw new Error('the remote monitor never came up on port ' + port);
    }
    async cmd(line, timeoutMs = 5000) {
        this.buf = '';
        this.sock.write(line + '\n');
        const end = Date.now() + timeoutMs;
        for (;;) {
            if (/\(C:\$[0-9a-f]{4}\)/i.test(this.buf)) return this.buf;
            if (Date.now() > end) return this.buf;
            await sleep(5);
        }
    }
    close() { this.sock.destroy(); }
}

let failures = 0;
function check(ok, what, detail) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what + (detail ? '  ' + detail : ''));
    if (!ok) failures++;
}

function load(png) {
    const { PNG } = require(path.join(ROOT, 'node_modules', 'pngjs'));
    const img = PNG.sync.read(fs.readFileSync(png));
    const geo = GEOMETRY[img.width + 'x' + img.height];
    if (!geo) throw new Error('unknown screenshot size ' + img.width + 'x' + img.height);
    const bg = (img.data[0] << 16) | (img.data[1] << 8) | img.data[2];
    // Lit pixels of one raster line across the 320-pixel display window.
    const lit = (line) => {
        const y = line + geo.y0;
        const row = [];
        for (let x = 0; x < 320; x++) {
            const p = (y * img.width + geo.x0 + SCREEN_LEFT + x) * 4;
            row.push(((img.data[p] << 16) | (img.data[p + 1] << 8) | img.data[p + 2]) !== bg);
        }
        return row;
    };
    return { lit };
}

(async () => {
    const args = process.argv.slice(2);
    const arg = (n, d) => (args.find(a => a.startsWith('--' + n + '=')) || '=' + d).split('=')[1];
    const opts = {
        sid: arg('sid', 'magnar-lastnight.sid'),
        visualizer: 'Waterfall',
        method: arg('method', ''),
        logo: null
    };
    // The scroll position steps through 21 phases, and the bar screens swap
    // whenever a bar changes: three times round covers both.
    const frames = Number(arg('frames', '64'));
    const keep = arg('keep', '');
    const dir = keep || fs.mkdtempSync(path.join(os.tmpdir(), 'waterfall-'));
    fs.mkdirSync(dir, { recursive: true });

    console.log('exporting Waterfall with ' + opts.sid);
    const prg = await exportPRG(opts);
    const prgPath = path.join(dir, 'waterfall.prg');
    fs.writeFileSync(prgPath, prg);
    console.log('  ' + prg.length + ' bytes -> ' + prgPath);

    const port = 6510 + Math.floor(Math.random() * 200);
    const viceArgs = ['-default', '-directory', romDir(dir) + ':/usr/share/vice',
        '-VICIIfilter', '0', '-VICIIborders', '1',
        '-warp', '-autostart-warp', '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', prgPath];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    let mon;
    const shots = [];
    try {
        // Let it autostart, decompress and play a while before freezing it.
        await sleep(Number(arg('wait', '10')) * 1000);
        mon = await Monitor.connect(port);
        await mon.cmd('', 4000);
        // Every frame is drawn from here on, and the stops are a frame apart:
        // the player's IRQ entry, when the raster IRQ on the frame line is taken.
        await mon.cmd('warp off');
        const vector = /fffe\s+([0-9a-f]{2})\s+([0-9a-f]{2})/i.exec(await mon.cmd('m fffe ffff'));
        if (!vector) throw new Error('could not read the IRQ vector');
        await mon.cmd('break exec ' + vector[2] + vector[1] + ' if RL == $' + FRAME_LINE.toString(16));
        for (let i = 0; i < frames; i++) {
            const out = await mon.cmd('x', 15000);
            if (!new RegExp('\\s' + FRAME_LINE + '/\\$').test(out)) throw new Error('the frame IRQ was not reached: ' + out.trim());
            const png = path.join(dir, 'frame-' + String(i).padStart(3, '0') + '.png');
            if (fs.existsSync(png)) fs.unlinkSync(png);
            await mon.cmd('screenshot "' + png + '" 2');
            shots.push(load(png));
        }
    } finally {
        if (mon) { try { await mon.cmd('quit', 2000); } catch (e) { /* gone */ } mon.close(); }
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
    }

    let seamInk = 0, compared = 0, wrongPairs = [];
    for (let i = 0; i < shots.length; i++) {
        if (shots[i].lit(SEAM_LINE).some(Boolean)) seamInk++;
        if (i === 0) continue;
        let wrong = 0, litPixels = 0;
        for (let line = BAND_TOP; line < BAND_BOTTOM; line++) {
            const now = shots[i].lit(line), before = shots[i - 1].lit(line + 1);
            for (let x = 0; x < 320; x++) {
                if (now[x] !== before[x]) wrong++;
                if (now[x]) litPixels++;
            }
        }
        if (!litPixels) continue;
        compared++;
        if (wrong) wrongPairs.push((i - 1) + '-' + i + ' (' + wrong + ' pixels)');
    }
    check(seamInk === 0, 'the curtain covers the line above the song name',
        seamInk ? 'lit pixels on line ' + SEAM_LINE + ' in ' + seamInk + ' of ' + shots.length + ' frames' : shots.length + ' frames');
    check(wrongPairs.length === 0, 'the band above the bars moves up one line a frame, intact',
        wrongPairs.length ? 'frames ' + wrongPairs.slice(0, 8).join(', ') : compared + ' pairs');
    check(compared >= frames / 2, 'enough frames had a trail above the bars to compare',
        compared + ' of ' + (frames - 1));

    console.log(failures ? '\n' + failures + ' check(s) failed' : '\nthe waterfall scrolls intact');
    console.log('(PNGs in ' + dir + ')');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e.stack || e.message); process.exit(2); });
