#!/usr/bin/env node
/**
 * bar-colour-timing.js - where on the screen a bar player writes its colour
 * RAM, measured in VICE.
 *
 * Colour RAM is shared between a bar player's two screen buffers, so a colour
 * written while the VIC is drawing that column shows the old colour above the
 * beam and the new one below it: a tear. This boots an exported .prg in VICE,
 * puts a watchpoint on every write to the spectrum's colour RAM rows, and
 * records the raster line each lands on (the monitor's stop line carries the
 * beam position). Writes on the spectrum's own lines fail it.
 *
 * Needs VICE (`apt-get install -y vice xvfb`; ROMs from roms/). Rows are the
 * player's SPECTRUM_START_LINE and its row count:
 *
 *   node scripts/bar-colour-timing.js export.prg --rows=5-21          RaistlinBars
 *   node scripts/bar-colour-timing.js export.prg --rows=5-18          RaistlinMirrorBars
 *   node scripts/bar-colour-timing.js export.prg --rows=12-22         RaistlinBarsWithLogo
 *   node scripts/bar-colour-timing.js export.prg --rows=12-21         RaistlinMirrorBarsWithLogo
 *
 * --writes (default 3000) is how many writes to record, after --wait seconds
 * (default 25) of play.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { romDir } = require('./lib/seam-lib.js');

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

(async () => {
    const args = process.argv.slice(2);
    const arg = (n, d) => (args.find(a => a.startsWith('--' + n + '=')) || '=' + d).split('=')[1];
    const prg = args.find(a => !a.startsWith('--'));
    const rows = arg('rows', '').split('-').map(Number);
    if (!prg || rows.length !== 2 || rows.some(isNaN)) {
        console.error('usage: bar-colour-timing.js export.prg --rows=FIRST-LAST [--writes=3000] [--wait=25]');
        process.exit(1);
    }
    const [FIRST_ROW, LAST_ROW] = rows;
    // The VIC draws text row r on raster lines 51 + r*8 to 58 + r*8.
    const FIRST_LINE = 51 + FIRST_ROW * 8, LAST_LINE = 51 + LAST_ROW * 8 + 7;
    const writes = Number(arg('writes', '3000'));
    const wait = Number(arg('wait', '25'));
    const port = 6510 + Math.floor(Math.random() * 200);

    const dir = romDir(path.dirname(path.resolve(prg)));
    const viceArgs = ['-default', '-directory', dir + ':/usr/share/vice',
        '-warp', '-autostart-warp', '-sounddev', 'dummy', '-autostartprgmode', '1',
        '-remotemonitor', '-remotemonitoraddress', 'ip4://127.0.0.1:' + port, '-autostart', path.resolve(prg)];
    const headless = !process.env.DISPLAY;
    const vice = spawn(headless ? 'xvfb-run' : 'x64sc', headless ? ['-a', 'x64sc', ...viceArgs] : viceArgs,
        { stdio: 'ignore', detached: true });
    let mon;
    try {
        // Let it autostart, decompress and play a while before freezing it.
        await sleep(wait * 1000);
        mon = await Monitor.connect(port);
        await mon.cmd('', 4000);
        const hex = (n) => n.toString(16).padStart(4, '0');
        await mon.cmd(`watch store ${hex(0xD800 + FIRST_ROW * 40)} ${hex(0xD800 + LAST_ROW * 40 + 39)}`);
        const lines = [];
        for (let i = 0; i < writes; i++) {
            const out = await mon.cmd('x', 15000);
            const m = /\)\s+(\d+)\/\$[0-9a-f]+,\s+(\d+)\//i.exec(out);
            if (!m) break;
            lines.push(Number(m[1]));
        }
        if (!lines.length) throw new Error('no write to the spectrum colour rows was seen');
        const open = lines.filter(l => l >= FIRST_LINE && l <= LAST_LINE);
        const lo = Math.min(...lines), hi = Math.max(...lines);
        console.log(`${lines.length} colour writes, raster lines ${lo}-${hi}`);
        console.log(`${open.length} landed on lines ${FIRST_LINE}-${LAST_LINE}, while the spectrum was being drawn`
            + (open.length ? ` (${[...new Set(open)].slice(0, 12).join(', ')}${open.length > 12 ? ', ...' : ''})` : ''));
        process.exitCode = open.length ? 1 : 0;
    } finally {
        if (mon) { try { await mon.cmd('quit', 2000); } catch (e) { /* gone */ } mon.close(); }
        try { process.kill(-vice.pid); } catch (e) { /* gone */ }
    }
})().catch(e => { console.error(e); process.exit(1); });
