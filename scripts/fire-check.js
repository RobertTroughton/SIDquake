#!/usr/bin/env node
/**
 * fire-check.js - render a real export of the fire player in VICE and measure
 * the frame.
 *
 * RaistlinMirrorBarsFire draws outside the screen: it opens the top and bottom
 * borders and shows a sprite logo in one and the song text in the other. Both
 * depend on a `$d011` write landing between raster lines 247 and 251 every
 * frame, whatever the tune's play routine is doing at the time. Miss it once
 * and the border closes over the text for that frame and over the logo for the
 * next. Nothing in `npm test` can see that: the WASM 6510 emulator has no VIC.
 *
 * So this drives the real page to export a .prg, runs it in VICE to a set of
 * frames, and checks each screenshot:
 *
 *   - the logo band is in the top border and the text band in the bottom one,
 *     each inside the 192 pixels its eight sprites cover
 *   - nothing else is drawn in the borders
 *   - the lower half of the screen mirrors the upper half
 *   - the logo is the same in every frame, and the clock has moved on
 *   - some frame has flames in the rows no bar can reach
 *
 * Needs Playwright and VICE (neither is a dependency):
 *   npm install --no-save playwright
 *   apt-get install -y vice          # x64sc
 *
 *   node scripts/fire-check.js                              # realtime, default tune
 *   node scripts/fire-check.js --method=fft --sid=drax-twine.sid
 *   node scripts/fire-check.js --keep=/tmp/fire             # keep .prg and PNGs
 *   node scripts/fire-check.js --frames=700,701,1300
 *
 * --method (realtime | shadow | fft) picks the bar data the export uses. The
 * default tune is multi-speed, which is the hard case for the border: a second
 * play call lands in the middle of every frame. The shadow method only takes
 * single-speed tunes, so give it --sid.
 *
 * The C64 ROMs VICE needs are the ones committed under roms/.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { exportPRG, renderInVice } = require('./lib/seam-lib.js');

let failures = 0;
function check(ok, what, detail) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what + (detail ? '  ' + detail : ''));
    if (!ok) failures++;
}

// Where things land in the 408x293 picture VICE writes with full borders:
// picture row = raster line - 8, and the 320-pixel screen starts at x = 48.
const SHOT_W = 408, SHOT_H = 293;
const row = (rasterLine) => rasterLine - 8;
const SCREEN_X0 = 48, SCREEN_X1 = SCREEN_X0 + 320;
const SCREEN_TOP = row(51), SCREEN_BOTTOM = row(250);       // the 25-row window, inclusive
// The eight sprites of either band sit at X = 88 + 24n; sprite X 24 is screen x 0.
const BAND_X0 = SCREEN_X0 + (88 - 24), BAND_X1 = BAND_X0 + 192;
// A sprite at Y shows on raster lines Y + 1 .. Y + 21.
const LOGO_TOP = row(29 + 1), LOGO_BOTTOM = LOGO_TOP + 20;
const TEXT_TOP = row(254 + 1);
const TITLE_ROWS = [TEXT_TOP, TEXT_TOP + 7];                // sprite rows 0-7
const INFO_ROWS = [TEXT_TOP + 13, TEXT_TOP + 20];           // sprite rows 13-20
const CLOCK_X0 = BAND_X0 + 19 * 8;                          // text columns 19-23
// The 24 char rows in use: 12 above the centre line, 12 below.
const HALF_TOP = row(55), HALF_LINES = 96;
// Bars stop 9 rows from the centre, so only flames reach the top 3 rows.
const FLAME_ONLY_LINES = 24;

function load(file) {
    const { PNG } = require(path.join(ROOT, 'node_modules', 'pngjs'));
    const img = PNG.sync.read(fs.readFileSync(file));
    // The border colour: the top-left pixel is border in every frame.
    const bg = (img.data[0] << 16) | (img.data[1] << 8) | img.data[2];
    const at = (x, y) => {
        const p = (y * img.width + x) * 4;
        return (img.data[p] << 16) | (img.data[p + 1] << 8) | img.data[p + 2];
    };
    return { w: img.width, h: img.height, at, ink: (x, y) => at(x, y) !== bg };
}

// Count lit pixels in a rectangle (bounds inclusive-exclusive on x, inclusive on y).
function ink(img, x0, x1, y0, y1) {
    let n = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x < x1; x++) if (img.ink(x, y)) n++;
    return n;
}

// Rows of a rectangle that hold any lit pixel.
function litRows(img, x0, x1, y0, y1) {
    let n = 0;
    for (let y = y0; y <= y1; y++) if (ink(img, x0, x1, y, y)) n++;
    return n;
}

function sameRegion(a, b, x0, x1, y0, y1) {
    for (let y = y0; y <= y1; y++) for (let x = x0; x < x1; x++) if (a.at(x, y) !== b.at(x, y)) return false;
    return true;
}

function frameReport(img, label) {
    check(litRows(img, BAND_X0, BAND_X1, LOGO_TOP, LOGO_BOTTOM) >= 15,
        label + ': the logo shows in the top border',
        litRows(img, BAND_X0, BAND_X1, LOGO_TOP, LOGO_BOTTOM) + ' of 21 lines lit');
    check(ink(img, BAND_X0, BAND_X1, TITLE_ROWS[0], TITLE_ROWS[1]) > 0
        && ink(img, BAND_X0, BAND_X1, INFO_ROWS[0], INFO_ROWS[1]) > 0,
        label + ': both text lines show in the bottom border');
    check(ink(img, CLOCK_X0, BAND_X1, INFO_ROWS[0], INFO_ROWS[1]) > 0,
        label + ': the clock shows at the right of the second line');

    // Everything in the borders that is not one of the two bands.
    const stray =
        ink(img, 0, img.w, 0, LOGO_TOP - 1) +
        ink(img, 0, BAND_X0, LOGO_TOP, LOGO_BOTTOM) + ink(img, BAND_X1, img.w, LOGO_TOP, LOGO_BOTTOM) +
        ink(img, 0, img.w, LOGO_BOTTOM + 1, SCREEN_TOP - 1) +
        ink(img, 0, SCREEN_X0, SCREEN_TOP, SCREEN_BOTTOM) + ink(img, SCREEN_X1, img.w, SCREEN_TOP, SCREEN_BOTTOM) +
        ink(img, 0, BAND_X0, SCREEN_BOTTOM + 1, img.h - 1) + ink(img, BAND_X1, img.w, SCREEN_BOTTOM + 1, img.h - 1) +
        ink(img, BAND_X0, BAND_X1, TITLE_ROWS[1] + 1, INFO_ROWS[0] - 1) +
        ink(img, BAND_X0, BAND_X1, INFO_ROWS[1] + 1, img.h - 1);
    check(stray === 0, label + ': nothing else is drawn in the borders', stray + ' stray pixels');

    // The screen is redrawn while it is being shown, a column at a time, so a
    // frame can show a column's upper cells from before a change and its lower
    // cells from after it.
    let differ = 0;
    for (let k = 0; k < HALF_LINES; k++) {
        for (let x = SCREEN_X0; x < SCREEN_X1; x++) {
            if (img.at(x, HALF_TOP + k) !== img.at(x, HALF_TOP + 2 * HALF_LINES - 1 - k)) differ++;
        }
    }
    const allowed = 3 * 8 * HALF_LINES;                     // three columns' worth
    check(differ <= allowed, label + ': the lower half mirrors the upper half',
        differ + ' pixels differ (up to ' + allowed + ' allowed)');
}

async function main() {
    const args = process.argv.slice(2);
    const opt = (name, fallback) => {
        const a = args.find(x => x.startsWith('--' + name + '='));
        return a ? a.slice(name.length + 3) : fallback;
    };
    const keep = opt('keep', null);
    const dir = keep || fs.mkdtempSync(path.join(os.tmpdir(), 'fire-'));
    fs.mkdirSync(dir, { recursive: true });

    const sid = opt('sid', 'Flex-Lundia.sid');
    const method = opt('method', 'realtime');
    const frames = opt('frames', '700,701,702,950,951,1200,1201,1450').split(',').map(Number);

    console.log('fire-check: ' + sid + ', ' + method);
    const prg = path.join(dir, 'fire.prg');
    fs.writeFileSync(prg, await exportPRG({ sid, visualizer: 'RaistlinMirrorBarsFire', method }));
    console.log('  exported ' + fs.statSync(prg).size + ' bytes');

    const shots = [];
    for (const frame of frames) {
        const png = path.join(dir, 'fire-' + frame + '.png');
        renderInVice(prg, png, frame);
        const img = load(png);
        if (img.w !== SHOT_W || img.h !== SHOT_H) {
            throw new Error('expected a ' + SHOT_W + 'x' + SHOT_H + ' screenshot, got ' + img.w + 'x' + img.h);
        }
        frameReport(img, 'frame ' + frame);
        shots.push(img);
    }

    const first = shots[0], last = shots[shots.length - 1];
    check(shots.every(s => sameRegion(first, s, BAND_X0, BAND_X1, LOGO_TOP, LOGO_BOTTOM)),
        'the logo is the same in every frame');
    check(shots.every(s => sameRegion(first, s, BAND_X0, BAND_X1, TITLE_ROWS[0], TITLE_ROWS[1])),
        'the song name is the same in every frame');
    check(!sameRegion(first, last, CLOCK_X0, BAND_X1, INFO_ROWS[0], INFO_ROWS[1]),
        'the clock moved between frame ' + frames[0] + ' and frame ' + frames[frames.length - 1]);
    const flames = shots.map(s => ink(s, SCREEN_X0, SCREEN_X1, HALF_TOP, HALF_TOP + FLAME_ONLY_LINES - 1));
    check(flames.some(n => n > 0), 'flames reach the rows above the tallest bar in some frame',
        'lit pixels per frame: ' + flames.join(', '));

    if (keep) console.log('\nkept in ' + dir);
    else fs.rmSync(dir, { recursive: true, force: true });

    if (failures) { console.log('\n' + failures + ' check(s) failed'); process.exit(1); }
    console.log('\nAll fire checks passed.');
}

main().catch(e => { console.error(e); process.exit(1); });
