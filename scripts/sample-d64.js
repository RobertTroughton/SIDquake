#!/usr/bin/env node
/**
 * sample-d64.js - export a visualiser with a few tunes and put the .prg files
 * on one .d64, for trying a player on a real machine or in an emulator.
 *
 * Each tune goes through the real page, the way seam-check.js exports, so the
 * disk holds what a user would download.
 *
 * Needs Playwright and VICE's c1541 (neither is a dependency):
 *   npm install --no-save playwright
 *   apt-get install -y vice
 *
 *   node scripts/sample-d64.js <visualizer> <out.d64> <tune.sid>[:method] ...
 *   node scripts/sample-d64.js RaistlinMirrorBarsFire fire.d64 \
 *       Flex-Lundia.sid drax-twine.sid:shadow drax-twine.sid:fft
 *
 * Tunes are file names under SID/. method is realtime, shadow or fft; without
 * one the export uses whatever picking the card selects. A file on the disk is
 * named after its tune and method, cut to the 16 characters a 1541 allows.
 * A tune that will not export is reported and left off.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { exportPRG } = require('./lib/seam-lib.js');

async function main() {
    const [visualizer, out, ...tunes] = process.argv.slice(2);
    if (!visualizer || !out || !tunes.length) {
        console.error('usage: sample-d64.js <visualizer> <out.d64> <tune.sid>[:method] ...');
        process.exit(1);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd64-'));
    const files = [];
    const used = new Set();
    for (const tune of tunes) {
        const [sid, method] = tune.split(':');
        console.log(sid + (method ? ', ' + method : ''));
        const stem = sid.replace(/\.sid$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const suffix = method ? ' ' + method.slice(0, 2) : '';
        let name = stem.slice(0, 16 - suffix.length).trim() + suffix;
        for (let n = 2; used.has(name); n++) name = name.slice(0, 15) + n;
        const prg = path.join(dir, files.length + '.prg');
        // A tune the player cannot take (no room for its FFT data, a multi-speed
        // tune with the shadow method) is left off the disk.
        try {
            fs.writeFileSync(prg, await exportPRG({ sid, visualizer, method }));
        } catch (e) {
            console.log('  skipped: ' + String(e.message).split(' | ')[0]);
            continue;
        }
        used.add(name);
        console.log('  ' + fs.statSync(prg).size + ' bytes as "' + name + '"');
        files.push({ prg, name });
    }
    if (!files.length) throw new Error('nothing exported');

    if (fs.existsSync(out)) fs.unlinkSync(out);
    const args = ['-format', visualizer.toLowerCase().slice(0, 16) + ',sq', 'd64', out];
    for (const f of files) args.push('-write', f.prg, f.name);
    execFileSync('c1541', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(execFileSync('c1541', [out, '-list']).toString());
    fs.rmSync(dir, { recursive: true, force: true });
}

main().catch(e => { console.error(e); process.exit(1); });
